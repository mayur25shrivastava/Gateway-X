import { randomUUID } from 'node:crypto';
import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from '@gatewayx/shared';
import { GatewayError, invalidRequest } from '../errors/gateway-error';
import { toTextRequest } from './chat-text';
import { HttpProviderAdapter, isObj, tryJson, type ErrorDetail, type HttpOptions } from './http-adapter';
import type { CallCtx } from './provider.interface';

export interface GeminiAdapterOptions extends HttpOptions {
  apiKey?: string;
  /** e.g. https://generativelanguage.googleapis.com (no trailing slash) */
  baseUrl: string;
  models: string[];
}

const SAFE_MODEL = /^[A-Za-z0-9._-]+$/;

const FILTERED = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'LANGUAGE']);
function finishReason(r: string): string {
  if (r === 'MAX_TOKENS') return 'length';
  if (FILTERED.has(r)) return 'content_filter';
  return 'stop';
}

function readUsage(u: unknown): { prompt: number; completion: number } | null {
  if (!isObj(u) || typeof u.promptTokenCount !== 'number') return null;
  // Reasoning ("thinking") tokens are billed as output but reported separately: count them as output.
  const thoughts = typeof u.thoughtsTokenCount === 'number' ? u.thoughtsTokenCount : 0;
  const cand = typeof u.candidatesTokenCount === 'number' ? u.candidatesTokenCount : 0;
  return { prompt: u.promptTokenCount, completion: cand + thoughts };
}

function candidateText(c: unknown): string {
  const parts = isObj(c) && isObj(c.content) && Array.isArray(c.content.parts) ? c.content.parts : [];
  return parts.map((p) => (isObj(p) && typeof p.text === 'string' && p.thought !== true ? p.text : '')).join('');
}

const blocked = (reason: string) =>
  new GatewayError(400, 'invalid_request_error', `The Gemini provider blocked the prompt (${reason}).`, { code: 'provider_content_blocked', fallback: true });

/** Gemini generateContent API <-> OpenAI chat completions (text only). */
export class GeminiAdapter extends HttpProviderAdapter {
  readonly name = 'gemini';

  constructor(private readonly opts: GeminiAdapterOptions) {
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
    const details = Array.isArray(err.details) ? err.details : [];
    const badKey = details.some((d) => isObj(d) && d.reason === 'API_KEY_INVALID') || (typeof err.message === 'string' && /API key not valid/i.test(err.message));
    return {
      message: typeof err.message === 'string' ? err.message : undefined,
      code: typeof err.status === 'string' ? err.status : null,
      authFailure: badKey, // Gemini reports a bad key as HTTP 400, not 401
    };
  }

  private build(req: ChatCompletionRequest): Record<string, unknown> {
    const t = toTextRequest(this.name, req);
    const gen: Record<string, unknown> = {};
    if (t.maxTokens !== null) gen.maxOutputTokens = t.maxTokens;
    if (t.temperature !== null) gen.temperature = t.temperature;
    if (t.topP !== null) gen.topP = t.topP;
    if (t.stop.length > 0) gen.stopSequences = t.stop;
    return {
      contents: t.turns.map((x) => ({ role: x.role === 'assistant' ? 'model' : 'user', parts: [{ text: x.text }] })),
      ...(t.system !== null ? { systemInstruction: { parts: [{ text: t.system }] } } : {}),
      ...(Object.keys(gen).length > 0 ? { generationConfig: gen } : {}),
    };
  }

  private url(model: string, method: 'generateContent' | 'streamGenerateContent'): string {
    // The model name goes into the URL path: refuse anything that is not a plain identifier.
    if (!SAFE_MODEL.test(model)) throw invalidRequest(`Invalid model name '${model}'.`, 'model', 'invalid_value');
    return `${this.opts.baseUrl}/v1beta/models/${model}:${method}${method === 'streamGenerateContent' ? '?alt=sse' : ''}`;
  }

  // The key travels in a header, never in the query string (URLs end up in proxy and access logs).
  private headers = (): Record<string, string> => ({ 'x-goog-api-key': this.opts.apiKey ?? '' });

  async chat(req: ChatCompletionRequest, ctx: CallCtx): Promise<ChatCompletionResponse> {
    const payload = this.build(req);
    const body = await this.postJson(this.url(req.model, 'generateContent'), this.headers(), payload, ctx);
    if (!isObj(body)) throw this.invalidResponse('Upstream provider returned an unexpected response shape');
    const cand = Array.isArray(body.candidates) ? body.candidates[0] : undefined;
    if (!cand) {
      const reason = isObj(body.promptFeedback) && typeof body.promptFeedback.blockReason === 'string' ? body.promptFeedback.blockReason : null;
      if (reason) throw blocked(reason);
      throw this.invalidResponse('Upstream provider returned no candidates');
    }
    const usage = readUsage(body.usageMetadata);
    const fr = isObj(cand) && typeof cand.finishReason === 'string' ? cand.finishReason : 'STOP';
    return {
      id: `chatcmpl-${typeof body.responseId === 'string' ? body.responseId : randomUUID()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: typeof body.modelVersion === 'string' ? body.modelVersion : req.model,
      choices: [{ index: 0, message: { role: 'assistant', content: candidateText(cand) }, finish_reason: finishReason(fr) }],
      ...(usage ? { usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.prompt + usage.completion } } : {}),
    };
  }

  async *chatStream(req: ChatCompletionRequest, ctx: CallCtx): AsyncGenerator<ChatCompletionChunk, void, void> {
    const payload = this.build(req);
    const url = this.url(req.model, 'streamGenerateContent');
    let id: string = randomUUID();
    let model = req.model;
    const created = Math.floor(Date.now() / 1000);
    let usage: { prompt: number; completion: number } | null = null;
    let finish: string | null = null;
    let roleSent = false;

    const chunk = (delta: object, fin: string | null = null): ChatCompletionChunk => ({
      id: `chatcmpl-${id}`,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: fin }],
    });
    const role = (): ChatCompletionChunk[] => (roleSent ? [] : ((roleSent = true), [chunk({ role: 'assistant', content: '' })]));

    for await (const frame of this.frames(url, this.headers(), payload, ctx, 'sse')) {
      const evt = tryJson(frame.data);
      if (!isObj(evt)) throw this.invalidResponse('Upstream provider sent a malformed stream event', undefined, false);
      if (isObj(evt.error)) {
        const code = typeof evt.error.code === 'number' ? evt.error.code : 500;
        throw new GatewayError(502, 'api_error', 'Upstream provider reported an error mid-stream', { code: 'upstream_stream_error', retryable: code >= 429 });
      }
      if (typeof evt.responseId === 'string') id = evt.responseId;
      if (typeof evt.modelVersion === 'string') model = evt.modelVersion;
      usage = readUsage(evt.usageMetadata) ?? usage;

      const cand = Array.isArray(evt.candidates) ? evt.candidates[0] : undefined;
      if (!cand) {
        const reason = isObj(evt.promptFeedback) && typeof evt.promptFeedback.blockReason === 'string' ? evt.promptFeedback.blockReason : null;
        if (reason) throw blocked(reason);
        continue;
      }
      const text = candidateText(cand);
      if (text !== '') {
        yield* role();
        yield chunk({ content: text });
      }
      if (isObj(cand) && typeof cand.finishReason === 'string' && cand.finishReason !== 'FINISH_REASON_UNSPECIFIED') finish = finishReason(cand.finishReason);
    }

    // Gemini has no [DONE]: a stream that never reported a finishReason was cut off.
    if (finish === null) throw this.truncated();
    yield* role();
    yield chunk({}, finish);
    if (usage) yield { ...chunk({}), choices: [], usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.prompt + usage.completion } };
  }
}
