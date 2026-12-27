import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from '@gatewayx/shared';
import { GatewayError } from '../errors/gateway-error';
import { toTextRequest } from './chat-text';
import { HttpProviderAdapter, isObj, tryJson, type ErrorDetail, type HttpOptions } from './http-adapter';
import type { CallCtx } from './provider.interface';

export interface AnthropicAdapterOptions extends HttpOptions {
  apiKey?: string;
  /** e.g. https://api.anthropic.com (no trailing slash) */
  baseUrl: string;
  models: string[];
  /** Anthropic requires max_tokens; used when the OpenAI request sets none. */
  defaultMaxTokens: number;
}

const ANTHROPIC_VERSION = '2023-06-01';

const FINISH: Record<string, string> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  pause_turn: 'stop',
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  tool_use: 'tool_calls',
  refusal: 'content_filter',
};
const finishReason = (r: unknown): string => (typeof r === 'string' ? (FINISH[r] ?? 'stop') : 'stop');

interface Usage {
  prompt: number;
  completion: number;
}

/** Cached input tokens are counted as input tokens (priced at the normal input rate: documented). */
function readUsage(u: unknown): Usage | null {
  if (!isObj(u)) return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  if (typeof u.input_tokens !== 'number' && typeof u.output_tokens !== 'number') return null;
  return { prompt: n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens), completion: n(u.output_tokens) };
}

/** Anthropic Messages API <-> OpenAI chat completions (text only). */
export class AnthropicAdapter extends HttpProviderAdapter {
  readonly name = 'anthropic';

  constructor(private readonly opts: AnthropicAdapterOptions) {
    super(opts);
  }

  listModels(): string[] {
    return [...this.opts.models];
  }
  isConfigured(): boolean {
    return !!this.opts.apiKey;
  }

  protected describeError(_status: number, raw: string): ErrorDetail {
    const body = tryJson(raw);
    const err = isObj(body) && isObj(body.error) ? body.error : {};
    const type = typeof err.type === 'string' ? err.type : undefined;
    return {
      message: typeof err.message === 'string' ? err.message : undefined,
      code: type ?? null,
      authFailure: type === 'authentication_error' || type === 'permission_error',
      quota: typeof err.message === 'string' && /credit balance|billing/i.test(err.message),
    };
  }

  private build(req: ChatCompletionRequest, stream: boolean): Record<string, unknown> {
    const t = toTextRequest(this.name, req);
    return {
      model: req.model,
      max_tokens: t.maxTokens ?? this.opts.defaultMaxTokens,
      messages: t.turns.map((x) => ({ role: x.role, content: x.text })),
      ...(t.system !== null ? { system: t.system } : {}),
      // OpenAI allows 0..2, Anthropic 0..1 (clamped). Newer Claude models reject temperature AND top_p
      // together, so top_p is only sent when temperature is not.
      ...(t.temperature !== null ? { temperature: Math.min(1, t.temperature) } : t.topP !== null ? { top_p: t.topP } : {}),
      ...(t.stop.length > 0 ? { stop_sequences: t.stop } : {}),
      ...(stream ? { stream: true } : {}),
    };
  }

  private headers(): Record<string, string> {
    // The gateway's own credential; the client's Authorization header is never forwarded.
    return { 'x-api-key': this.opts.apiKey ?? '', 'anthropic-version': ANTHROPIC_VERSION };
  }

  async chat(req: ChatCompletionRequest, ctx: CallCtx): Promise<ChatCompletionResponse> {
    const payload = this.build(req, false); // translate first: unsupported input fails before any network call
    const body = await this.postJson(`${this.opts.baseUrl}/v1/messages`, this.headers(), payload, ctx);
    if (!isObj(body) || !Array.isArray(body.content)) throw this.invalidResponse('Upstream provider returned an unexpected response shape');
    const text = body.content.map((b) => (isObj(b) && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('');
    const usage = readUsage(body.usage);
    return {
      id: `chatcmpl-${String(body.id ?? 'anthropic')}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: typeof body.model === 'string' ? body.model : req.model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: finishReason(body.stop_reason) }],
      ...(usage ? { usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.prompt + usage.completion } } : {}),
    };
  }

  async *chatStream(req: ChatCompletionRequest, ctx: CallCtx): AsyncGenerator<ChatCompletionChunk, void, void> {
    const payload = this.build(req, true);
    let id = 'anthropic';
    let model = req.model;
    const created = Math.floor(Date.now() / 1000);
    const usage: Usage = { prompt: 0, completion: 0 };
    let stopReason: unknown = null;
    let sawUsage = false;
    let roleSent = false;
    let finished = false;

    const chunk = (delta: object, finish: string | null = null): ChatCompletionChunk => ({
      id: `chatcmpl-${id}`,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    // The role chunk is held back until there is real content (or the end): an upstream `error` event
    // right after `message_start` then still happens BEFORE the gateway commits its 200, so fallback applies.
    const role = (): ChatCompletionChunk[] => (roleSent ? [] : ((roleSent = true), [chunk({ role: 'assistant', content: '' })]));

    for await (const frame of this.frames(`${this.opts.baseUrl}/v1/messages`, this.headers(), payload, ctx, 'sse')) {
      const evt = tryJson(frame.data);
      if (!isObj(evt) || typeof evt.type !== 'string') throw this.invalidResponse('Upstream provider sent a malformed stream event', undefined, false);

      switch (evt.type) {
        case 'message_start': {
          const m = isObj(evt.message) ? evt.message : {};
          if (typeof m.id === 'string') id = m.id;
          if (typeof m.model === 'string') model = m.model;
          const u = readUsage(m.usage);
          if (u) ((usage.prompt = u.prompt), (usage.completion = u.completion), (sawUsage = true));
          break;
        }
        case 'content_block_delta': {
          const d = isObj(evt.delta) ? evt.delta : {};
          if (d.type === 'text_delta' && typeof d.text === 'string' && d.text !== '') {
            yield* role();
            yield chunk({ content: d.text });
          }
          break;
        }
        case 'message_delta': {
          const d = isObj(evt.delta) ? evt.delta : {};
          if (d.stop_reason !== undefined) stopReason = d.stop_reason;
          const u = isObj(evt.usage) ? evt.usage : {};
          if (typeof u.output_tokens === 'number') ((usage.completion = u.output_tokens), (sawUsage = true));
          if (typeof u.input_tokens === 'number' && u.input_tokens > 0) usage.prompt = u.input_tokens;
          break;
        }
        case 'message_stop': {
          yield* role();
          yield chunk({}, finishReason(stopReason));
          if (sawUsage) {
            yield { ...chunk({}), choices: [], usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.prompt + usage.completion } };
          }
          finished = true;
          return;
        }
        case 'error': {
          const e = isObj(evt.error) ? evt.error : {};
          throw this.streamError(typeof e.type === 'string' ? e.type : '');
        }
        default:
          break; // ping, content_block_start/stop, thinking and tool deltas we do not translate
      }
    }
    if (!finished) throw this.truncated();
  }

  private streamError(type: string): GatewayError {
    if (type === 'authentication_error' || type === 'permission_error') {
      return new GatewayError(502, 'api_error', 'The upstream provider rejected the gateway credentials', { code: 'upstream_auth_error' });
    }
    if (type === 'invalid_request_error') {
      return new GatewayError(502, 'api_error', 'The upstream provider rejected the request mid-stream', { code: 'upstream_stream_error' });
    }
    // overloaded_error, api_error, rate_limit_error, ...: transient
    return new GatewayError(502, 'api_error', 'Upstream provider reported an error mid-stream', { code: 'upstream_stream_error', retryable: true });
  }
}
