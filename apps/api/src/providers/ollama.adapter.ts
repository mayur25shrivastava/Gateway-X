import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from '@gatewayx/shared';
import { GatewayError } from '../errors/gateway-error';
import { toTextRequest } from './chat-text';
import { HttpProviderAdapter, isObj, tryJson, type ErrorDetail, type HttpOptions } from './http-adapter';
import type { CallCtx } from './provider.interface';

export interface OllamaAdapterOptions extends HttpOptions {
  /** e.g. http://localhost:11434 (no trailing slash). Its presence is what enables the provider. */
  baseUrl?: string;
  models: string[];
}

const finishReason = (r: unknown): string => (r === 'length' ? 'length' : 'stop');

/** Usage is only trusted when Ollama reports BOTH counts (a cached prompt can omit prompt_eval_count). */
function readUsage(o: Record<string, unknown>): { prompt: number; completion: number } | null {
  return typeof o.prompt_eval_count === 'number' && typeof o.eval_count === 'number' ? { prompt: o.prompt_eval_count, completion: o.eval_count } : null;
}

/** Ollama native /api/chat <-> OpenAI chat completions (text only). Needs no API key. */
export class OllamaAdapter extends HttpProviderAdapter {
  readonly name = 'ollama';

  constructor(private readonly opts: OllamaAdapterOptions) {
    super(opts);
  }

  listModels(): string[] {
    return [...this.opts.models];
  }
  isConfigured(): boolean {
    return !!this.opts.baseUrl;
  }

  protected describeError(_status: number, raw: string): ErrorDetail {
    const body = tryJson(raw);
    return { message: isObj(body) && typeof body.error === 'string' ? body.error : undefined };
  }

  private build(req: ChatCompletionRequest, stream: boolean): Record<string, unknown> {
    const t = toTextRequest(this.name, req);
    const options: Record<string, unknown> = {};
    if (t.maxTokens !== null) options.num_predict = t.maxTokens;
    if (t.temperature !== null) options.temperature = t.temperature;
    if (t.topP !== null) options.top_p = t.topP;
    if (t.stop.length > 0) options.stop = t.stop;
    const seed = (req as Record<string, unknown>).seed;
    if (typeof seed === 'number') options.seed = seed;
    return {
      model: req.model,
      stream,
      messages: [...(t.system !== null ? [{ role: 'system', content: t.system }] : []), ...t.turns.map((x) => ({ role: x.role, content: x.text }))],
      ...(Object.keys(options).length > 0 ? { options } : {}),
    };
  }

  async chat(req: ChatCompletionRequest, ctx: CallCtx): Promise<ChatCompletionResponse> {
    const payload = this.build(req, false);
    const body = await this.postJson(`${this.opts.baseUrl}/api/chat`, {}, payload, ctx);
    if (!isObj(body) || !isObj(body.message)) throw this.invalidResponse('Upstream provider returned an unexpected response shape');
    const usage = readUsage(body);
    return {
      id: `chatcmpl-ollama-${Date.now().toString(36)}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: typeof body.model === 'string' ? body.model : req.model,
      choices: [{ index: 0, message: { role: 'assistant', content: typeof body.message.content === 'string' ? body.message.content : '' }, finish_reason: finishReason(body.done_reason) }],
      ...(usage ? { usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.prompt + usage.completion } } : {}),
    };
  }

  async *chatStream(req: ChatCompletionRequest, ctx: CallCtx): AsyncGenerator<ChatCompletionChunk, void, void> {
    const payload = this.build(req, true);
    const id = `chatcmpl-ollama-${Date.now().toString(36)}`;
    const created = Math.floor(Date.now() / 1000);
    let model = req.model;
    let roleSent = false;
    let done = false;

    const chunk = (delta: object, fin: string | null = null): ChatCompletionChunk => ({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: fin }],
    });
    const role = (): ChatCompletionChunk[] => (roleSent ? [] : ((roleSent = true), [chunk({ role: 'assistant', content: '' })]));

    for await (const frame of this.frames(`${this.opts.baseUrl}/api/chat`, {}, payload, ctx, 'ndjson')) {
      const line = tryJson(frame.data);
      if (!isObj(line)) throw this.invalidResponse('Upstream provider sent a malformed stream line', undefined, false);
      if (typeof line.error === 'string') {
        throw new GatewayError(502, 'api_error', 'Upstream provider reported an error mid-stream', { code: 'upstream_stream_error', retryable: true });
      }
      if (typeof line.model === 'string') model = line.model;
      const text = isObj(line.message) && typeof line.message.content === 'string' ? line.message.content : '';
      if (text !== '') {
        yield* role();
        yield chunk({ content: text });
      }
      if (line.done === true) {
        done = true;
        yield* role();
        yield chunk({}, finishReason(line.done_reason));
        const usage = readUsage(line);
        if (usage) yield { ...chunk({}), choices: [], usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.prompt + usage.completion } };
        return;
      }
    }
    if (!done) throw this.truncated();
  }
}
