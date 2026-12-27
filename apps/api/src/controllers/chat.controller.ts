import type { Request, Response } from 'express';
import type { ZodError } from 'zod';
import { randomUUID } from 'node:crypto';
import {
  chatCompletionRequestSchema,
  type CacheStatus,
  type ChatCompletionChunk,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
} from '@gatewayx/shared';
import type { Config } from '../config/env';
import {
  GatewayError,
  authenticationError,
  forbidden,
  invalidRequest,
  toErrorBody,
  toGatewayError,
} from '../errors/gateway-error';
import type { CallCtx } from '../providers/provider.interface';
import type { ApiKeyRecord } from '../repositories/types';
import type { BudgetService } from '../services/budget.service';
import { GuardrailService, piiSummary } from '../services/guardrails.service';
import type { MetricsService } from '../observability/metrics';
import { StreamAssembler, replayChoices, type CacheEntry, type CachePlan, type CacheService } from '../services/cache.service';
import { rateLimitHeaders, type Admission, type RateLimiter } from '../services/ratelimit.service';
import type { ProxyService } from '../services/proxy.service';
import type { RequestReport, UsageService } from '../services/usage.service';
import { modelAllowed } from '../utils/modelMatch';
import { SSE_DONE, sseData, writeWithBackpressure } from '../utils/sse';
import { countTokens, estimateInputTokens, estimateReservation } from '../utils/tokens';

function zodToGatewayError(error: ZodError): GatewayError {
  const issue = error.issues[0]!;
  const param = issue.path.length > 0 ? issue.path.join('.') : null;
  const missing = issue.code === 'invalid_type' && 'received' in issue && issue.received === 'undefined';
  return invalidRequest(
    param ? `Invalid value for '${param}': ${issue.message}` : `Invalid request body: ${issue.message}`,
    param,
    missing ? 'missing_required_parameter' : 'invalid_value',
  );
}

/** Codes thrown by the admission stage, mapped to the outcome stored in the request log. */
function admissionOutcome(err: GatewayError): RequestReport['outcome'] {
  if (err.code === 'budget_exceeded') return 'over_budget';
  if (err.code === 'rate_limit_requests' || err.code === 'rate_limit_tokens' || err.code === 'request_exceeds_tpm_limit') return 'rate_limited';
  return 'error';
}

const STATUS_CLIENT_CLOSED = 499; // nginx convention: the client went away before we finished

const MAX_TRACKED_CHARS = 2_000_000;

/** Accumulates what the model produced so output tokens can be ESTIMATED if no usage is reported. */
class OutputMeter {
  private text = '';
  private chars = 0;

  add(piece: unknown): void {
    if (typeof piece !== 'string' || piece === '') return;
    this.chars += piece.length;
    if (this.text.length < MAX_TRACKED_CHARS) this.text += piece;
  }

  addDelta(chunk: ChatCompletionChunk): void {
    for (const c of chunk.choices as Array<{ delta?: { content?: unknown; tool_calls?: unknown } }>) {
      this.add(c?.delta?.content);
      if (Array.isArray(c?.delta?.tool_calls)) this.add(JSON.stringify(c.delta!.tool_calls));
    }
  }

  addMessages(res: ChatCompletionResponse): void {
    for (const c of res.choices as Array<{ message?: { content?: unknown; tool_calls?: unknown } }>) {
      this.add(c?.message?.content);
      if (c?.message?.tool_calls !== undefined) this.add(JSON.stringify(c.message.tool_calls));
    }
  }

  tokens(): number {
    const tracked = countTokens(this.text);
    return this.chars > this.text.length ? tracked + Math.ceil((this.chars - this.text.length) / 3) : tracked;
  }
}

interface ProviderUsage {
  prompt: number;
  completion: number;
}

function readUsage(u: unknown): ProviderUsage | null {
  const x = u as { prompt_tokens?: unknown; completion_tokens?: unknown } | null | undefined;
  if (x && typeof x.prompt_tokens === 'number' && typeof x.completion_tokens === 'number') {
    return { prompt: x.prompt_tokens, completion: x.completion_tokens };
  }
  return null;
}

export interface ChatControllerDeps {
  proxy: ProxyService;
  limiter: RateLimiter;
  budget: BudgetService;
  usage: UsageService;
  cache: CacheService;
  guardrails: GuardrailService;
  metrics: MetricsService;
  limits: Config['limits'];
  clock?: () => Date;
}

export function createChatController({ proxy, limiter, budget, usage, cache, guardrails, metrics, limits, clock = () => new Date() }: ChatControllerDeps) {
  return {
    /** POST /v1/chat/completions */
    async create(req: Request, res: Response): Promise<void> {
      const parsed = chatCompletionRequestSchema.safeParse(req.body);
      if (!parsed.success) throw zodToGatewayError(parsed.error);
      let body = parsed.data; // may be replaced below by a redacted / capped copy

      const key = req.apiKey;
      if (!key) throw authenticationError('Missing API key.', 'missing_api_key'); // unreachable behind apiKeyAuth
      if (!modelAllowed(key.allowedModels, body.model)) {
        throw forbidden(`This API key is not allowed to use the model '${body.model}'.`, 'model_not_allowed');
      }

      const startedAt = performance.now();
      const stream = body.stream === true;
      let cacheStatus: CacheStatus | null = null; // null until the request reaches the cache stage
      const report = (r: Pick<RequestReport, 'status' | 'outcome' | 'errorCode' | 'inputTokens' | 'outputTokens' | 'usageSource'> & Partial<RequestReport>) =>
        usage.record({
          apiKey: key,
          requestId: req.id,
          provider: null,
          model: body.model,
          upstreamModel: null,
          attempts: 0,
          cacheStatus,
          stream,
          latencyMs: performance.now() - startedAt,
          ttfbMs: null,
          ...r,
        });

      // ---- guardrails: output-token cap, injection heuristics, PII (before anything leaves the gateway) -------
      const policy = guardrails.policy(key.guardrails);
      const reject = (code: string, message: string, param: string | null): never => {
        const gerr = invalidRequest(message, param, code);
        report({ status: gerr.status, outcome: 'error', errorCode: code, inputTokens: 0, outputTokens: 0, usageSource: 'none' });
        throw gerr;
      };
      if (policy.maxOutputTokens !== null) {
        const asked = body.max_completion_tokens ?? body.max_tokens;
        if (typeof asked === 'number' && asked > policy.maxOutputTokens) {
          metrics.guardrail('max_tokens', 'blocked');
          reject('max_tokens_exceeded', `max_tokens ${asked} exceeds the limit of ${policy.maxOutputTokens} for this key.`, body.max_completion_tokens != null ? 'max_completion_tokens' : 'max_tokens');
        }
        if (typeof asked !== 'number') {
          // No cap requested = unbounded output, so the gateway applies its own (as max_tokens; o-series models
          // that only accept max_completion_tokens should send one explicitly).
          body = { ...body, max_tokens: policy.maxOutputTokens };
          metrics.guardrail('max_tokens', 'capped');
        }
      }
      const guarded = guardrails.inspect(body, policy);
      const piiFound = Object.entries(guarded.pii) as Array<['email' | 'card' | 'phone', number]>;
      if (guarded.injection.length > 0) metrics.guardrail('injection', guarded.block?.code === 'guardrail_injection_blocked' ? 'blocked' : 'flagged');
      for (const [type, n] of piiFound) metrics.guardrail(`pii_${type}`, guarded.block?.code === 'guardrail_pii_blocked' ? 'blocked' : 'redacted', n);
      if (guarded.injection.length > 0 || piiFound.length > 0) {
        // Rule names and counts only: the matched text is never logged.
        req.log.warn({ event: 'guardrail', injection: guarded.injection, pii: guarded.pii, blocked: guarded.block?.code ?? null }, 'guardrail triggered');
      }
      if (guarded.block) reject(guarded.block.code, guarded.block.message, 'messages');
      body = guarded.body;
      if (piiFound.length > 0) res.setHeader('X-GatewayX-Redacted', piiSummary(guarded.pii));
      if (guarded.injection.length > 0) res.setHeader('X-GatewayX-Injection', 'flagged');

      // ---- admission: budget, then rate limits (reserving tokens) -------------------------------
      const inputEstimate = estimateInputTokens(body);
      let admission: Admission | null = null;
      try {
        await budget.assertWithin(key, clock());
        admission = await limiter.admit(key.id, key.rateLimit, estimateReservation(body, inputEstimate, limits.defaultOutputTokens));
      } catch (err) {
        const gerr = toGatewayError(err);
        report({ status: gerr.status, outcome: admissionOutcome(gerr), errorCode: gerr.code, inputTokens: 0, outputTokens: 0, usageSource: 'none' });
        throw gerr;
      }
      res.set(rateLimitHeaders(admission));

      // Abort the upstream call if the client goes away before we have finished responding.
      const abort = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished && !abort.signal.aborted) {
          req.log.info({ event: 'client_disconnected' }, 'client disconnected; aborting upstream request');
          abort.abort(new Error('client disconnected'));
        }
      });
      const ctx: CallCtx = { requestId: req.id, signal: abort.signal, log: req.log };

      // ---- cache ----------------------------------------------------------------------------------
      const plan = cache.plan(key, body, { cacheControl: req.get('cache-control') ?? undefined, noCache: req.get('x-gatewayx-no-cache') ?? undefined, flagged: guarded.injection.length > 0 });
      const clientWantsUsage = (body.stream_options as { include_usage?: unknown } | null | undefined)?.include_usage === true;
      let xCache: 'HIT' | 'MISS' | 'BYPASS' = 'BYPASS';
      cacheStatus = 'BYPASS';
      if (plan.mode === 'cache') {
        const found = await cache.lookup(plan, abort.signal);
        if (found.kind === 'hit' && (!stream || found.entry.replayable)) {
          return serveHit(found.entry, found.source, found.similarity);
        }
        if (found.kind === 'error') {
          cache.record('error'); // cache trouble must never fail the request: BYPASS, serve from the provider
        } else {
          xCache = 'MISS';
          cacheStatus = 'MISS';
          cache.record('miss');
        }
      } // BYPASS is visible per request (header, log cacheStatus) but costs no Redis write
      if (cache.enabled) res.setHeader('X-Cache', xCache);

      if (!stream) return nonStreaming();
      return streaming();

      // ---- cache hit: no provider call, no tokens, no cost -------------------------------------
      async function serveHit(entry: CacheEntry, source: 'exact' | 'semantic', similarity: number | undefined): Promise<void> {
        cacheStatus = source === 'exact' ? 'HIT_EXACT' : 'HIT_SEMANTIC';
        cache.record(source === 'exact' ? 'hit_exact' : 'hit_semantic');
        await limiter.settle(admission, 0); // RPM was spent, the reserved tokens were not
        res.setHeader('X-Cache', 'HIT');
        if (similarity !== undefined) res.setHeader('X-GatewayX-Cache-Similarity', similarity.toFixed(4));
        res.setHeader('Age', String(Math.max(0, Math.floor(clock().getTime() / 1000) - entry.created)));
        res.setHeader('X-GatewayX-Provider', 'cache');
        res.setHeader('X-GatewayX-Model', entry.servedModel);
        res.setHeader('X-GatewayX-Attempts', '0');
        const id = `chatcmpl-${randomUUID().replace(/-/g, '')}`;
        const created = Math.floor(clock().getTime() / 1000);
        const done = (status: number, outcome: RequestReport['outcome'], errorCode: string | null) =>
          report({
            status, outcome, errorCode, provider: 'cache', upstreamModel: entry.model, servedModel: entry.servedModel, attempts: 0,
            inputTokens: 0, outputTokens: 0, usageSource: status === 200 ? 'cache' : 'none', ttfbMs: performance.now() - startedAt,
          });

        if (!stream) {
          const out: ChatCompletionResponse = { id, object: 'chat.completion', created, model: entry.model, choices: entry.choices, ...(entry.usage ? { usage: entry.usage } : {}) };
          res.status(200).json(out);
          done(200, 'ok', null);
          return;
        }

        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();
        const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) => ({ id, object: 'chat.completion.chunk', created, model: entry.model, choices, ...extra });
        try {
          for (const c of replayChoices(entry)) {
            await writeWithBackpressure(res, sseData(chunk([{ index: c.index, delta: { role: 'assistant', content: '' }, finish_reason: null }])));
            if (c.content !== '') await writeWithBackpressure(res, sseData(chunk([{ index: c.index, delta: { content: c.content }, finish_reason: null }])));
            await writeWithBackpressure(res, sseData(chunk([{ index: c.index, delta: {}, finish_reason: c.finish }])));
          }
          if (clientWantsUsage && entry.usage) await writeWithBackpressure(res, sseData(chunk([], { usage: entry.usage })));
          await writeWithBackpressure(res, SSE_DONE);
          done(abort.signal.aborted ? STATUS_CLIENT_CLOSED : 200, abort.signal.aborted ? 'aborted' : 'ok', abort.signal.aborted ? 'client_disconnected' : null);
        } catch {
          done(STATUS_CLIENT_CLOSED, 'aborted', 'client_disconnected');
        }
        res.end();
      }

      function storeMiss(p: CachePlan, s: { model: string | null; provider: string | null; servedModel: string | null; choices: unknown[]; usage: ChatCompletionResponse['usage'] | null }): void {
        if (cacheStatus !== 'MISS') return; // only requests that really missed write (BYPASS never does)
        cache.store(p, {
          model: s.model ?? body.model, provider: s.provider ?? 'unknown', servedModel: s.servedModel ?? body.model, choices: s.choices,
          usage: s.usage ? { prompt_tokens: s.usage.prompt_tokens, completion_tokens: s.usage.completion_tokens, total_tokens: s.usage.total_tokens ?? s.usage.prompt_tokens + s.usage.completion_tokens } : null,
        });
      }

      // ---- non-streaming ---------------------------------------------------------------------
      async function nonStreaming(): Promise<void> {
        try {
          const { provider, model: servedModel, attempts, body: out } = await proxy.chat(body, ctx);
          const provided = readUsage(out.usage);
          let input = inputEstimate;
          let output: number;
          if (provided) {
            input = provided.prompt;
            output = provided.completion;
          } else {
            const m = new OutputMeter();
            m.addMessages(out);
            output = m.tokens();
          }
          await limiter.settle(admission, input + output);
          report({
            status: 200, outcome: 'ok', errorCode: null, provider, upstreamModel: typeof out.model === 'string' ? out.model : null,
            servedModel, attempts,
            inputTokens: input, outputTokens: output, usageSource: provided ? 'provider' : 'estimated',
            ttfbMs: performance.now() - startedAt,
          });
          res.setHeader('X-GatewayX-Provider', provider);
          res.setHeader('X-GatewayX-Model', servedModel);
          res.setHeader('X-GatewayX-Attempts', String(attempts));
          res.status(200).json(out);
          storeMiss(plan, { model: typeof out.model === 'string' ? out.model : null, provider, servedModel, choices: out.choices, usage: provided ? out.usage! : null });
        } catch (err) {
          await limiter.settle(admission, 0); // nothing was delivered: give the tokens back
          if (abort.signal.aborted) {
            // The client left. Not an error worth a 500 log line; we cannot know what the provider billed.
            report({ status: STATUS_CLIENT_CLOSED, outcome: 'aborted', errorCode: 'client_disconnected', inputTokens: 0, outputTokens: 0, usageSource: 'none' });
            return;
          }
          const gerr = toGatewayError(err);
          report({ status: gerr.status, outcome: 'error', errorCode: gerr.code, attempts: gerr.attempts ?? 0, inputTokens: 0, outputTokens: 0, usageSource: 'none' });
          throw gerr;
        }
      }

      // ---- streaming -------------------------------------------------------------------------
      async function streaming(): Promise<void> {
        // We need the provider's usage numbers, which only arrive in a final chunk when
        // include_usage is set. If the client did not ask for it, ask on its behalf and hide that
        // chunk from the client so the stream looks exactly like what it requested.
        const upstreamReq: ChatCompletionRequest = clientWantsUsage
          ? body
          : { ...body, stream_options: { ...(body.stream_options ?? {}), include_usage: true } };

        const { stream: chunks, served, attempts } = proxy.chatStream(upstreamReq, ctx);
        let provider: string | null = null;
        let servedModel: string | null = null;
        const iterator = chunks[Symbol.asyncIterator]();
        const meter = new OutputMeter();
        const assembler = new StreamAssembler();
        let providerUsage: ProviderUsage | null = null;
        let upstreamModel: string | null = null;
        let ttfbMs: number | null = null;

        const finish = async (status: number, outcome: RequestReport['outcome'], errorCode: string | null) => {
          const input = providerUsage?.prompt ?? inputEstimate;
          const output = providerUsage?.completion ?? meter.tokens();
          await limiter.settle(admission, input + output);
          report({
            status, outcome, errorCode, provider, upstreamModel, servedModel, attempts: attempts(), ttfbMs,
            inputTokens: input, outputTokens: output, usageSource: providerUsage ? 'provider' : 'estimated',
          });
        };

        const absorb = (chunk: ChatCompletionChunk): boolean /* forward to the client? */ => {
          if (typeof chunk.model === 'string') upstreamModel ??= chunk.model;
          const u = readUsage(chunk.usage);
          if (u) providerUsage = u;
          assembler.add(chunk);
          if (Array.isArray(chunk.choices) && chunk.choices.length === 0 && u && !clientWantsUsage) return false;
          meter.addDelta(chunk);
          return true;
        };

        try {
          // Pull the first chunk BEFORE committing to a 200 SSE response: if the upstream call fails
          // (auth, 429, timeout, ...) the client still gets a proper status code and JSON error.
          let result: IteratorResult<ChatCompletionChunk, void>;
          try {
            result = await iterator.next();
          } catch (err) {
            await limiter.settle(admission, 0);
            if (abort.signal.aborted) {
              report({ status: STATUS_CLIENT_CLOSED, outcome: 'aborted', errorCode: 'client_disconnected', inputTokens: 0, outputTokens: 0, usageSource: 'none' });
              return;
            }
            const gerr = toGatewayError(err);
            report({ status: gerr.status, outcome: 'error', errorCode: gerr.code, attempts: gerr.attempts ?? 0, inputTokens: 0, outputTokens: 0, usageSource: 'none' });
            throw gerr;
          }
          ttfbMs = performance.now() - startedAt;
          const winner = served(); // known now: the first chunk came from this target
          provider = winner?.provider ?? null;
          servedModel = winner?.model ?? null;

          res.status(200);
          res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache, no-transform');
          res.setHeader('Connection', 'keep-alive');
          res.setHeader('X-Accel-Buffering', 'no'); // stop nginx-style proxies from buffering SSE
          if (provider) res.setHeader('X-GatewayX-Provider', provider);
          if (servedModel) res.setHeader('X-GatewayX-Model', servedModel);
          res.setHeader('X-GatewayX-Attempts', String(attempts()));
          res.socket?.setNoDelay(true);
          res.flushHeaders();

          try {
            while (!result.done) {
              if (absorb(result.value)) await writeWithBackpressure(res, sseData(result.value));
              if (abort.signal.aborted) break;
              result = await iterator.next();
            }
            if (abort.signal.aborted) {
              await finish(STATUS_CLIENT_CLOSED, 'aborted', 'client_disconnected');
            } else {
              await writeWithBackpressure(res, SSE_DONE);
              await finish(200, 'ok', null);
              const assembled = assembler.result(); // null for tool calls etc.: those are not cached
              if (assembled) storeMiss(plan, { model: upstreamModel, provider, servedModel, choices: assembled.choices, usage: assembler.usage ?? null });
            }
          } catch (err) {
            if (abort.signal.aborted) {
              await finish(STATUS_CLIENT_CLOSED, 'aborted', 'client_disconnected');
            } else {
              // Mid-stream failure: bytes are already on the wire so we cannot change the status code
              // (or switch provider without corrupting the output). Emit an OpenAI-style error event,
              // terminate the stream cleanly, and record what was generated so far.
              const gerr = toGatewayError(err);
              req.log.error({ err: gerr, cause: gerr.cause, code: gerr.code }, 'stream failed mid-response');
              await finish(gerr.status, 'error', gerr.code);
              await writeWithBackpressure(res, sseData(toErrorBody(gerr)));
              await writeWithBackpressure(res, SSE_DONE);
            }
          }
          res.end();
        } finally {
          // Releases the upstream connection and timers even on early exit.
          await iterator.return(undefined).catch(() => undefined);
        }
      }
    },
  };
}
