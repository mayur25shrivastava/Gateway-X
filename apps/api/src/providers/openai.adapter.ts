import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from '@gatewayx/shared';
import { GatewayError } from '../errors/gateway-error';
import { parseSse } from '../utils/sse';
import { createDeadline, type Deadline } from './deadline';
import type { CallCtx, ProviderAdapter } from './provider.interface';

export interface OpenAIAdapterOptions {
  apiKey?: string;
  /** e.g. https://api.openai.com/v1 (no trailing slash) */
  baseUrl: string;
  models: string[];
  /** Max wait for response headers (streaming) or the whole response (non-streaming). */
  timeoutMs: number;
  /** Max silence between streamed chunks. */
  streamIdleTimeoutMs: number;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
}

interface UpstreamErrorDetail {
  message?: string;
  type?: string;
  code?: string | null;
  param?: string | null;
}

export class OpenAIAdapter implements ProviderAdapter {
  readonly name = 'openai';
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: OpenAIAdapterOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  listModels(): string[] {
    return [...this.opts.models];
  }

  isConfigured(): boolean {
    return !!this.opts.apiKey;
  }

  async chat(req: ChatCompletionRequest, ctx: CallCtx): Promise<ChatCompletionResponse> {
    this.assertConfigured();
    const deadline = createDeadline(ctx.signal);
    try {
      deadline.arm(this.opts.timeoutMs);
      const res = await this.post(req, ctx, deadline, false);
      if (!res.ok) throw await this.errorFromResponse(res, ctx);

      const text = await res.text(); // the same deadline covers the body download
      try {
        return JSON.parse(text) as ChatCompletionResponse;
      } catch (cause) {
        throw new GatewayError(502, 'api_error', 'Upstream provider returned an invalid response', {
          code: 'upstream_invalid_response',
          retryable: true,
          cause,
        });
      }
    } catch (err) {
      throw this.classify(err, ctx, deadline);
    } finally {
      deadline.dispose();
    }
  }

  async *chatStream(req: ChatCompletionRequest, ctx: CallCtx): AsyncGenerator<ChatCompletionChunk, void, void> {
    this.assertConfigured();
    const deadline = createDeadline(ctx.signal);
    try {
      deadline.arm(this.opts.timeoutMs); // time to response headers
      const res = await this.post(req, ctx, deadline, true);
      if (!res.ok) throw await this.errorFromResponse(res, ctx);
      if (!res.body) {
        throw new GatewayError(502, 'api_error', 'Upstream provider returned an empty stream', {
          code: 'upstream_invalid_response',
          retryable: true,
        });
      }

      let sawDone = false;
      deadline.arm(this.opts.streamIdleTimeoutMs);
      for await (const evt of parseSse(res.body as unknown as AsyncIterable<Uint8Array>)) {
        if (evt.data === '[DONE]') {
          sawDone = true;
          break;
        }
        let chunk: ChatCompletionChunk;
        try {
          chunk = JSON.parse(evt.data) as ChatCompletionChunk;
        } catch (cause) {
          throw new GatewayError(502, 'api_error', 'Upstream provider sent a malformed stream chunk', {
            code: 'upstream_invalid_response',
            cause,
          });
        }
        if (chunk && typeof chunk === 'object' && 'error' in chunk && chunk.error) {
          throw new GatewayError(502, 'api_error', 'Upstream provider reported an error mid-stream', {
            code: 'upstream_stream_error',
            retryable: true,
          });
        }
        // Pause the idle timer while the consumer holds the chunk: a slow client (backpressure)
        // must not be mistaken for a stalled upstream.
        deadline.clear();
        yield chunk;
        deadline.arm(this.opts.streamIdleTimeoutMs);
      }

      if (!sawDone) {
        throw new GatewayError(502, 'api_error', 'Upstream stream ended unexpectedly', {
          code: 'upstream_stream_truncated',
          retryable: true,
        });
      }
    } catch (err) {
      throw this.classify(err, ctx, deadline);
    } finally {
      deadline.dispose();
    }
  }

  normalizeError(err: unknown): GatewayError {
    if (err instanceof GatewayError) return err;
    return new GatewayError(502, 'api_error', 'Could not reach the upstream provider', {
      code: 'upstream_connection_error',
      retryable: true,
      cause: err,
    });
  }

  // ---------------------------------------------------------------------------------------

  private assertConfigured(): void {
    if (!this.opts.apiKey) {
      throw new GatewayError(503, 'provider_unavailable', 'The OpenAI provider is not configured on this gateway', {
        code: 'provider_not_configured',
      });
    }
  }

  private post(req: ChatCompletionRequest, ctx: CallCtx, deadline: Deadline, stream: boolean): Promise<Response> {
    return this.fetchImpl(`${this.opts.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        // The *gateway's* provider credential; the client's own Authorization header is never forwarded.
        Authorization: `Bearer ${this.opts.apiKey}`,
        'Content-Type': 'application/json',
        Accept: stream ? 'text/event-stream' : 'application/json',
        'X-Client-Request-Id': ctx.requestId,
      },
      body: JSON.stringify(req),
      signal: deadline.signal,
    });
  }

  /** Decide what a failure means: timeout, client disconnect (left as-is for the caller), or upstream trouble. */
  private classify(err: unknown, ctx: CallCtx, deadline: Deadline): unknown {
    if (err instanceof GatewayError) return err;
    if (deadline.timedOut) {
      return new GatewayError(504, 'api_error', 'The upstream provider timed out', {
        code: 'upstream_timeout',
        retryable: true,
        cause: err,
      });
    }
    if (ctx.signal.aborted) return err; // client disconnected; the caller swallows this
    return this.normalizeError(err);
  }

  /**
   * Map an upstream HTTP error to the gateway's own error. Upstream messages are only echoed for
   * errors that are the *caller's* fault (bad params / unknown model). For auth, rate-limit and
   * server errors we return generic text: upstream bodies can mention org ids or key fragments.
   */
  private async errorFromResponse(res: Response, ctx: CallCtx): Promise<GatewayError> {
    let detail: UpstreamErrorDetail = {};
    let raw = '';
    try {
      raw = (await res.text()).slice(0, 4000);
      const parsed = JSON.parse(raw) as { error?: UpstreamErrorDetail };
      if (parsed && typeof parsed.error === 'object' && parsed.error !== null) detail = parsed.error;
    } catch {
      /* non-JSON error body: fall through with generic handling */
    }

    const status = res.status;
    const authFailure = status === 401 || status === 403;
    ctx.log?.warn(
      {
        provider: this.name,
        upstreamStatus: status,
        upstreamCode: detail.code ?? undefined,
        // Auth failures can echo a (masked) key; never log their message.
        // Only caller-fault messages are logged (they are echoed to the client anyway). 429 / 5xx bodies can carry
        // org ids or key fragments, so just the status and code are kept.
        upstreamMessage: !authFailure && (status === 400 || status === 404 || status === 413 || status === 422) ? (detail.message ?? raw.slice(0, 200)) : undefined,
      },
      'upstream provider returned an error',
    );

    if (status === 400 || status === 404 || status === 413 || status === 422) {
      return new GatewayError(status, 'invalid_request_error', detail.message ?? 'The upstream provider rejected the request', {
        code: detail.code ?? 'upstream_rejected_request',
        param: detail.param ?? null,
        // An unknown model on THIS provider is a routing problem, not the caller's: try the next target.
        fallback: status === 404,
      });
    }
    if (authFailure) {
      return new GatewayError(502, 'api_error', 'The upstream provider rejected the gateway credentials', {
        code: 'upstream_auth_error',
      });
    }
    if (status === 429) {
      const quota = detail.code === 'insufficient_quota';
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
