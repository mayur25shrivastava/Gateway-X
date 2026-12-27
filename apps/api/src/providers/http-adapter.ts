import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from '@gatewayx/shared';
import { GatewayError } from '../errors/gateway-error';
import { parseNdjson } from '../utils/ndjson';
import { parseSse, type SseEvent } from '../utils/sse';
import { createDeadline, type Deadline } from './deadline';
import type { CallCtx, ProviderAdapter } from './provider.interface';

export interface HttpOptions {
  timeoutMs: number;
  streamIdleTimeoutMs: number;
  fetchImpl?: typeof fetch;
}

/** What a provider-specific error body told us. Only `message` of caller-fault errors is ever echoed. */
export interface ErrorDetail {
  message?: string;
  code?: string | null;
  /** The provider says OUR credential is bad (some providers use 400 for that). */
  authFailure?: boolean;
  /** Hard quota / billing exhaustion: retrying will not help. */
  quota?: boolean;
}

/**
 * Shared plumbing for the JSON-over-HTTP providers (Anthropic, Gemini, Ollama): timeouts, abort
 * propagation, status -> GatewayError mapping, and a frame reader for SSE / NDJSON streams.
 * Subclasses only translate request and response shapes.
 */
export abstract class HttpProviderAdapter implements ProviderAdapter {
  abstract readonly name: string;
  protected readonly fetchImpl: typeof fetch;

  protected constructor(protected readonly http: HttpOptions) {
    this.fetchImpl = http.fetchImpl ?? fetch;
  }

  abstract chat(req: ChatCompletionRequest, ctx: CallCtx): Promise<ChatCompletionResponse>;
  abstract chatStream(req: ChatCompletionRequest, ctx: CallCtx): AsyncGenerator<ChatCompletionChunk, void, void>;
  abstract listModels(): string[];
  abstract isConfigured(): boolean;
  /** Parse this provider's error body. Must never throw. */
  protected abstract describeError(status: number, raw: string): ErrorDetail;

  normalizeError(err: unknown): GatewayError {
    if (err instanceof GatewayError) return err;
    return new GatewayError(502, 'api_error', 'Could not reach the upstream provider', {
      code: 'upstream_connection_error',
      retryable: true,
      cause: err,
    });
  }

  protected assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new GatewayError(503, 'provider_unavailable', `The ${this.name} provider is not configured on this gateway`, {
        code: 'provider_not_configured',
      });
    }
  }

  protected invalidResponse(message: string, cause?: unknown, retryable = true): GatewayError {
    return new GatewayError(502, 'api_error', message, { code: 'upstream_invalid_response', retryable, cause });
  }

  protected truncated(): GatewayError {
    return new GatewayError(502, 'api_error', 'Upstream stream ended unexpectedly', { code: 'upstream_stream_truncated', retryable: true });
  }

  /** POST JSON, return the parsed 200 body. The deadline covers headers AND body download. */
  protected async postJson(url: string, headers: Record<string, string>, payload: unknown, ctx: CallCtx): Promise<unknown> {
    this.assertConfigured();
    const deadline = createDeadline(ctx.signal);
    try {
      deadline.arm(this.http.timeoutMs);
      const res = await this.send(url, { ...headers, 'X-Request-Id': ctx.requestId }, payload, deadline, 'application/json');
      if (!res.ok) throw await this.errorFromResponse(res, ctx);
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch (cause) {
        throw this.invalidResponse('Upstream provider returned an invalid response', cause);
      }
    } catch (err) {
      throw this.classify(err, ctx, deadline);
    } finally {
      deadline.dispose();
    }
  }

  /**
   * POST and yield raw frames (SSE events or NDJSON lines). The idle timer runs only while WE wait
   * for the upstream: it is paused while the consumer holds a frame, so a slow client (backpressure)
   * is never mistaken for a stalled provider. Ending normally says nothing about whether the stream was
   * complete: the caller checks for its provider's terminator.
   */
  protected async *frames(
    url: string,
    headers: Record<string, string>,
    payload: unknown,
    ctx: CallCtx,
    framing: 'sse' | 'ndjson',
  ): AsyncGenerator<SseEvent, void, void> {
    this.assertConfigured();
    const deadline = createDeadline(ctx.signal);
    try {
      deadline.arm(this.http.timeoutMs); // time to response headers
      const res = await this.send(url, { ...headers, 'X-Request-Id': ctx.requestId }, payload, deadline, framing === 'sse' ? 'text/event-stream' : 'application/x-ndjson');
      if (!res.ok) throw await this.errorFromResponse(res, ctx);
      if (!res.body) throw this.invalidResponse('Upstream provider returned an empty stream');

      deadline.arm(this.http.streamIdleTimeoutMs);
      const body = res.body as unknown as AsyncIterable<Uint8Array>;
      const source: AsyncIterable<SseEvent> = framing === 'sse' ? parseSse(body) : mapLines(parseNdjson(body));
      for await (const frame of source) {
        deadline.clear();
        yield frame;
        deadline.arm(this.http.streamIdleTimeoutMs);
      }
    } catch (err) {
      throw this.classify(err, ctx, deadline);
    } finally {
      deadline.dispose();
    }
  }

  private send(url: string, headers: Record<string, string>, payload: unknown, deadline: Deadline, accept: string): Promise<Response> {
    return this.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: accept, ...headers },
      body: JSON.stringify(payload),
      signal: deadline.signal,
    });
  }

  /** Timeout, client disconnect (left as-is: the caller swallows it) or upstream trouble. */
  private classify(err: unknown, ctx: CallCtx, deadline: Deadline): unknown {
    if (err instanceof GatewayError) return err;
    if (deadline.timedOut) {
      return new GatewayError(504, 'api_error', 'The upstream provider timed out', { code: 'upstream_timeout', retryable: true, cause: err });
    }
    if (ctx.signal.aborted) return err;
    return this.normalizeError(err);
  }

  /**
   * HTTP status -> gateway error. Upstream text is echoed only for errors that are the CALLER's
   * fault (400/413/422); auth, quota, rate-limit and server errors get generic text because provider
   * bodies can mention org ids or key fragments.
   */
  protected async errorFromResponse(res: Response, ctx: CallCtx): Promise<GatewayError> {
    let raw = '';
    try {
      raw = (await res.text()).slice(0, 4000);
    } catch {
      /* unreadable body: generic handling */
    }
    const status = res.status;
    const detail = this.describeError(status, raw);
    const auth = status === 401 || status === 403 || detail.authFailure === true;
    ctx.log?.warn(
      { provider: this.name, upstreamStatus: status, upstreamCode: detail.code ?? undefined, upstreamMessage: callerFault(status) && !auth ? (detail.message ?? raw.slice(0, 200)) : undefined },
      'upstream provider returned an error',
    );

    if (auth) {
      return new GatewayError(502, 'api_error', 'The upstream provider rejected the gateway credentials', { code: 'upstream_auth_error' });
    }
    if (status === 404) {
      return new GatewayError(404, 'invalid_request_error', detail.message ?? 'The model does not exist on the upstream provider', {
        code: 'model_not_found',
        param: 'model',
        fallback: true, // an unknown model on THIS provider: the next target may have it
      });
    }
    if (status === 400 || status === 413 || status === 422) {
      return new GatewayError(status, 'invalid_request_error', detail.message ?? 'The upstream provider rejected the request', { code: 'upstream_rejected_request' });
    }
    if (status === 429) {
      const quota = detail.quota === true;
      const retryAfter = res.headers.get('retry-after');
      return new GatewayError(429, 'rate_limit_error', 'The upstream provider rate limit was exceeded', {
        code: quota ? 'upstream_quota_exceeded' : 'upstream_rate_limit',
        retryable: !quota,
        headers: retryAfter && /^\d+$/.test(retryAfter) ? { 'Retry-After': retryAfter } : {},
      });
    }
    return new GatewayError(502, 'api_error', 'The upstream provider returned an error', {
      code: 'upstream_error',
      retryable: status >= 500 || status === 408 || status === 409,
    });
  }
}

async function* mapLines(lines: AsyncIterable<string>): AsyncGenerator<SseEvent> {
  for await (const data of lines) yield { data };
}

/** JSON.parse that yields undefined instead of throwing. */
export function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Statuses whose upstream message is echoed to the client anyway; for everything else the message stays out of logs too. */
export const callerFault = (status: number): boolean => status === 400 || status === 404 || status === 413 || status === 422;

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
