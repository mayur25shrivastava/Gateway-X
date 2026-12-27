import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from '@gatewayx/shared';
import { GatewayError } from '../errors/gateway-error';
import type { CallCtx, ProviderAdapter } from '../providers/provider.interface';
import { BreakerRegistry, type Permit } from './circuit-breaker';

export interface Target {
  provider: string;
  model: string;
}

export interface ResilienceOptions {
  /** Attempts per target (1 = never retry the same target). */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** No new attempt starts after the request has run this long. */
  totalTimeoutMs: number;
  breakers: BreakerRegistry;
  /** Injectable for tests. */
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  /** Observability hook: called once per upstream attempt that ended (not for aborted ones). */
  onAttempt?: (provider: string, result: 'ok' | 'error') => void;
}

export interface Served {
  provider: string;
  model: string;
}

const NEXT_CODES = new Set(['upstream_auth_error', 'upstream_quota_exceeded', 'provider_not_configured']);

type FailureKind = 'retry' | 'next' | 'fatal';

/**
 * What a failure means for routing:
 *  - retry: transient (5xx, timeout, connection, rate limit): retry the same target, then move on
 *  - next:  this target cannot serve it (unsupported feature, unknown model, bad gateway credentials,
 *           exhausted quota): do not retry, but another target may
 *  - fatal: the caller's request is wrong (400, 422...): no other provider will fix that
 */
export function failureKind(e: GatewayError): FailureKind {
  if (e.retryable) return 'retry';
  if (e.fallback || (e.code !== null && NEXT_CODES.has(e.code))) return 'next';
  return 'fatal';
}

/** Does this failure say something about the PROVIDER's health? (A caller's 400 or a missing config does not.) */
export const countsAgainstBreaker = (e: GatewayError): boolean =>
  e.retryable || e.code === 'upstream_auth_error' || e.code === 'upstream_quota_exceeded';

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

interface Attempted<T> {
  value: T;
  target: Target;
  adapter: ProviderAdapter;
  attempts: number;
  permit: Permit;
}

export interface StreamHandle {
  stream: AsyncGenerator<ChatCompletionChunk, void, void>;
  /** Valid once the first chunk has been produced. */
  served(): Served | null;
  attempts(): number;
}

/**
 * Runs a request against an ordered chain of targets with retries, jittered backoff, per-provider
 * circuit breakers and an overall time budget.
 */
export class Resilience {
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly random: () => number;

  constructor(
    private readonly opts: ResilienceOptions,
    private readonly getAdapter: (provider: string) => ProviderAdapter,
  ) {
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
    this.random = opts.random ?? Math.random;
  }

  async chat(targets: Target[], req: ChatCompletionRequest, ctx: CallCtx): Promise<Served & { attempts: number; body: ChatCompletionResponse }> {
    const r = await this.run(targets, ctx, true, (t, adapter) => adapter.chat({ ...req, model: t.model }, ctx));
    return { provider: r.target.provider, model: r.target.model, attempts: r.attempts, body: r.value };
  }

  /**
   * Streaming. Fallback is only possible BEFORE the first chunk: after that, bytes are on the wire and
   * switching provider would splice two different completions together, so a later failure surfaces
   * as a normal mid-stream error. The upstream request is not made until the first `next()`.
   */
  chatStream(targets: Target[], req: ChatCompletionRequest, ctx: CallCtx): StreamHandle {
    let served: Served | null = null;
    let attempts = 0;
    const self = this;

    async function* generate(): AsyncGenerator<ChatCompletionChunk, void, void> {
      const opened = await self.run(targets, ctx, false, async (t, adapter) => {
        const it = adapter.chatStream({ ...req, model: t.model }, ctx)[Symbol.asyncIterator]();
        try {
          return { it, first: await it.next() };
        } catch (err) {
          await it.return?.(undefined).catch(() => undefined);
          throw err;
        }
      });
      const { it, first } = opened.value;
      served = { provider: opened.target.provider, model: opened.target.model };
      attempts = opened.attempts;

      let settled = false;
      try {
        let r = first;
        while (!r.done) {
          yield r.value;
          r = await it.next();
        }
        opened.permit.success();
        settled = true;
      } catch (err) {
        settled = true;
        if (ctx.signal.aborted) opened.permit.neutral();
        else {
          const gerr = opened.adapter.normalizeError(err);
          if (countsAgainstBreaker(gerr)) opened.permit.failure(gerr.code);
          else opened.permit.neutral();
        }
        throw err;
      } finally {
        if (!settled) opened.permit.neutral(); // the consumer stopped early (client left)
        await it.return?.(undefined).catch(() => undefined);
      }
    }

    return { stream: generate(), served: () => served, attempts: () => attempts };
  }

  // ------------------------------------------------------------------------------------------

  private backoffMs(attempt: number, err: GatewayError): number | null {
    const { baseDelayMs, maxDelayMs } = this.opts;
    const jittered = this.random() * Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)); // "full jitter"
    const header = Number(err.headers['Retry-After']);
    if (Number.isFinite(header) && header > 0) {
      const ms = header * 1000;
      if (ms > maxDelayMs) return null; // the provider wants longer than we are willing to wait: use another target
      return Math.max(jittered, ms);
    }
    return jittered;
  }

  /**
   * The shared attempt loop. `settleOnSuccess=false` (streams) hands the breaker permit to the caller,
   * which settles it when the stream ends.
   */
  private async run<T>(
    targets: Target[],
    ctx: CallCtx,
    settleOnSuccess: boolean,
    call: (target: Target, adapter: ProviderAdapter) => Promise<T>,
  ): Promise<Attempted<T>> {
    const started = this.now();
    const outOfTime = (extra = 0) => this.now() - started + extra >= this.opts.totalTimeoutMs;
    let attempts = 0;
    let failure: GatewayError | null = null; // last error that said something about a provider's health
    let lastAny: GatewayError | null = null;
    let circuitWait = 0;

    for (const target of targets) {
      let adapter: ProviderAdapter;
      try {
        adapter = this.getAdapter(target.provider);
      } catch (e) {
        lastAny = e as GatewayError; // provider not registered / configured: skip it
        continue;
      }

      for (let attempt = 1; attempt <= this.opts.maxAttempts; attempt++) {
        if (ctx.signal.aborted) throw ctx.signal.reason ?? new Error('aborted');
        if (attempts > 0 && outOfTime()) break;

        const breaker = this.opts.breakers.get(target.provider);
        const permit = breaker.acquire();
        if (!permit) {
          circuitWait = Math.max(circuitWait, breaker.retryAfterMs());
          ctx.log?.warn({ provider: target.provider, event: 'circuit_open' }, 'circuit open: skipping provider');
          break;
        }

        attempts += 1;
        try {
          const value = await call(target, adapter);
          this.opts.onAttempt?.(target.provider, 'ok');
          if (settleOnSuccess) permit.success();
          return { value, target, adapter, attempts, permit };
        } catch (err) {
          if (ctx.signal.aborted) {
            permit.neutral();
            throw err;
          }
          const gerr = adapter.normalizeError(err);
          this.opts.onAttempt?.(target.provider, 'error');
          const kind = failureKind(gerr);
          if (countsAgainstBreaker(gerr)) {
            permit.failure(gerr.code);
            failure = gerr;
          } else permit.neutral();
          lastAny = gerr;

          if (kind === 'fatal') {
            gerr.attempts = attempts;
            throw gerr;
          }
          const delay = kind === 'retry' && attempt < this.opts.maxAttempts ? this.backoffMs(attempt, gerr) : null;
          ctx.log?.warn(
            { provider: target.provider, model: target.model, attempt, code: gerr.code, status: gerr.status, next: delay !== null ? 'retry' : 'fallback' },
            'upstream attempt failed',
          );
          if (delay === null || outOfTime(delay)) break; // give up on this target
          await this.sleep(delay, ctx.signal);
        }
      }
    }

    const err =
      failure ??
      lastAny ??
      new GatewayError(503, 'provider_unavailable', 'All providers for this model are temporarily unavailable (circuit open).', {
        code: 'circuit_open',
        headers: { 'Retry-After': String(Math.max(1, Math.ceil(circuitWait / 1000))) },
      });
    err.attempts = attempts;
    throw err;
  }
}
