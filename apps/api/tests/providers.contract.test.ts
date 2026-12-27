import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatCompletionChunk, ChatCompletionRequest } from '@gatewayx/shared';
import { GatewayError } from '../src/errors/gateway-error';
import { AnthropicAdapter } from '../src/providers/anthropic.adapter';
import { GeminiAdapter } from '../src/providers/gemini.adapter';
import { OllamaAdapter } from '../src/providers/ollama.adapter';
import { OpenAIAdapter } from '../src/providers/openai.adapter';
import type { CallCtx, ProviderAdapter } from '../src/providers/provider.interface';
import { startMockOpenAI, type MockUpstream, type RecordedRequest } from './helpers/mockOpenAI';
import { startMockAnthropic, startMockGemini, startMockOllama } from './helpers/mockProviders';

/**
 * One contract, four providers. Every adapter must turn its provider's native API into the same
 * OpenAI-shaped behaviour: same response shapes, same chunk sequence, same error classification.
 * The mocks speak each provider's real wire format, so the translation code is genuinely exercised.
 */

const KEY = 'secret-provider-key-123';

interface Normalised {
  system?: string;
  messages: Array<{ role: string; text: string }>;
  maxTokens?: number;
  temperature?: number;
  stop?: string[];
}

interface Fixture {
  name: string;
  start: () => Promise<MockUpstream>;
  make: (url: string, o?: { configured?: boolean; timeoutMs?: number; idleMs?: number }) => ProviderAdapter;
  /** The provider-native request the mock recorded, in a provider-neutral shape. */
  inspect: (r: RecordedRequest) => Normalised;
  /** The credential header the provider expects (null: none, e.g. a local Ollama). */
  credentialHeader: ((r: RecordedRequest) => string | undefined) | null;
  supportsTools: boolean;
}

const timing = (o: { timeoutMs?: number; idleMs?: number } = {}) => ({ timeoutMs: o.timeoutMs ?? 2000, streamIdleTimeoutMs: o.idleMs ?? 2000 });

const fixtures: Fixture[] = [
  {
    name: 'openai',
    start: startMockOpenAI,
    make: (url, o) => new OpenAIAdapter({ apiKey: o?.configured === false ? undefined : KEY, baseUrl: url, models: ['m'], ...timing(o) }),
    inspect: (r) => {
      const msgs = r.body.messages as Array<{ role: string; content: string }>;
      return {
        system: msgs.find((m) => m.role === 'system')?.content,
        messages: msgs.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, text: m.content })),
        maxTokens: r.body.max_tokens, temperature: r.body.temperature, stop: r.body.stop,
      };
    },
    credentialHeader: (r) => r.headers.authorization as string,
    supportsTools: true,
  },
  {
    name: 'anthropic',
    start: startMockAnthropic,
    make: (url, o) => new AnthropicAdapter({ apiKey: o?.configured === false ? undefined : KEY, baseUrl: url, models: ['m'], defaultMaxTokens: 4096, ...timing(o) }),
    inspect: (r) => ({
      system: r.body.system,
      messages: r.body.messages.map((m: any) => ({ role: m.role, text: m.content })),
      maxTokens: r.body.max_tokens, temperature: r.body.temperature, stop: r.body.stop_sequences,
    }),
    credentialHeader: (r) => r.headers['x-api-key'] as string,
    supportsTools: false,
  },
  {
    name: 'gemini',
    start: startMockGemini,
    make: (url, o) => new GeminiAdapter({ apiKey: o?.configured === false ? undefined : KEY, baseUrl: url, models: ['m'], ...timing(o) }),
    inspect: (r) => ({
      system: r.body.systemInstruction?.parts?.[0]?.text,
      messages: r.body.contents.map((c: any) => ({ role: c.role === 'model' ? 'assistant' : c.role, text: c.parts[0].text })),
      maxTokens: r.body.generationConfig?.maxOutputTokens, temperature: r.body.generationConfig?.temperature, stop: r.body.generationConfig?.stopSequences,
    }),
    credentialHeader: (r) => r.headers['x-goog-api-key'] as string,
    supportsTools: false,
  },
  {
    name: 'ollama',
    start: startMockOllama,
    make: (url, o) => new OllamaAdapter({ baseUrl: o?.configured === false ? undefined : url, models: ['m'], ...timing(o) }),
    inspect: (r) => ({
      system: r.body.messages.find((m: any) => m.role === 'system')?.content,
      messages: r.body.messages.filter((m: any) => m.role !== 'system').map((m: any) => ({ role: m.role, text: m.content })),
      maxTokens: r.body.options?.num_predict, temperature: r.body.options?.temperature, stop: r.body.options?.stop,
    }),
    credentialHeader: null,
    supportsTools: false,
  },
];

const ctx = (signal: AbortSignal = new AbortController().signal): CallCtx => ({ requestId: 'req_test', signal });
const msg = (model: string, extra: Record<string, unknown> = {}): ChatCompletionRequest => ({ model, messages: [{ role: 'user', content: 'hi' }], ...extra }) as ChatCompletionRequest;

async function collect(gen: AsyncGenerator<ChatCompletionChunk, void, void>) {
  const chunks: ChatCompletionChunk[] = [];
  for await (const c of gen) chunks.push(c);
  return chunks;
}

/** Drain a stream; return what arrived and the error that ended it (if any). */
async function drain(gen: AsyncGenerator<ChatCompletionChunk, void, void>) {
  const chunks: ChatCompletionChunk[] = [];
  try {
    for await (const c of gen) chunks.push(c);
    return { chunks, error: null as GatewayError | null };
  } catch (e) {
    return { chunks, error: e as GatewayError };
  }
}

const rejection = async (p: Promise<unknown>): Promise<GatewayError> => {
  try {
    await p;
  } catch (e) {
    return e as GatewayError;
  }
  throw new Error('expected a rejection');
};

const waitFor = async (cond: () => boolean, ms = 1500) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return cond();
};

describe.each(fixtures)('provider contract: $name', (fx) => {
  let mock: MockUpstream;
  beforeAll(async () => void (mock = await fx.start()));
  afterAll(async () => mock.close());
  const adapter = (o?: Parameters<Fixture['make']>[1]) => fx.make(mock.url, o);
  const last = () => mock.requests[mock.requests.length - 1]!;

  describe('non-streaming', () => {
    it('returns an OpenAI chat.completion with the provider-reported usage', async () => {
      const res = await adapter().chat(msg('usage-10-20'), ctx());
      expect(res.object).toBe('chat.completion');
      expect(typeof res.id).toBe('string');
      expect(typeof res.created).toBe('number');
      expect(res.choices).toEqual([{ index: 0, message: { role: 'assistant', content: 'Hello from mock' }, finish_reason: 'stop' }]);
      expect(res.usage).toMatchObject({ prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 });
    });

    it('translates the system prompt, turns, max_tokens, temperature and stop sequences', async () => {
      await adapter().chat(
        {
          model: 'm-translate',
          messages: [
            { role: 'system', content: 'Be brief' },
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'yo' },
            { role: 'user', content: 'again' },
          ],
          max_tokens: 50, temperature: 0.5, stop: ['END'],
        } as ChatCompletionRequest,
        ctx(),
      );
      expect(fx.inspect(last())).toEqual({
        system: 'Be brief',
        messages: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'yo' }, { role: 'user', text: 'again' }],
        maxTokens: 50, temperature: 0.5, stop: ['END'],
      });
    });

    it("authenticates with the gateway's own credential and never leaks it into the URL", async () => {
      await adapter().chat(msg('m-auth'), ctx());
      if (fx.credentialHeader) expect(fx.credentialHeader(last())).toContain(KEY);
      expect(last().url).not.toContain(KEY);
    });

    it.each([
      ['err-400', 400, 'invalid_request_error', false, false],
      ['err-404', 404, 'invalid_request_error', false, true], // unknown model: the next target may know it
      ['err-429', 429, 'rate_limit_error', true, false],
      ['err-500', 502, 'api_error', true, false],
      ['bad-json', 502, 'api_error', true, false],
    ])('maps %s to status %i / %s (retryable=%s, fallback=%s)', async (model, status, type, retryable, fallback) => {
      const err = await rejection(adapter().chat(msg(model), ctx()));
      expect(err).toBeInstanceOf(GatewayError);
      expect({ status: err.status, type: err.type, retryable: err.retryable, fallback: err.fallback }).toEqual({ status, type, retryable, fallback });
      if (model === 'err-429') expect(err.headers['Retry-After']).toBe('7');
    });

    it.each(['err-401', 'err-403'])('maps %s to an auth failure of the GATEWAY (502 upstream_auth_error), without leaking upstream text', async (model) => {
      const err = await rejection(adapter().chat(msg(model), ctx()));
      expect({ status: err.status, code: err.code, retryable: err.retryable }).toEqual({ status: 502, code: 'upstream_auth_error', retryable: false });
      expect(err.message).not.toMatch(/SECRET|sk-live/);
    });

    it('does not leak upstream error text for rate-limit and server errors', async () => {
      for (const model of ['err-429', 'err-500']) {
        expect((await rejection(adapter().chat(msg(model), ctx()))).message).not.toMatch(/SECRET|sk-live/);
      }
    });

    it('times out with 504 upstream_timeout (retryable)', async () => {
      const err = await rejection(adapter({ timeoutMs: 150 }).chat(msg('hang'), ctx()));
      expect({ status: err.status, code: err.code, retryable: err.retryable }).toEqual({ status: 504, code: 'upstream_timeout', retryable: true });
    });

    it('a connection failure is a retryable 502', async () => {
      const err = await rejection(fx.make('http://127.0.0.1:1').chat(msg('x'), ctx()));
      expect({ status: err.status, code: err.code, retryable: err.retryable }).toEqual({ status: 502, code: 'upstream_connection_error', retryable: true });
    });

    it('cancels the upstream request when the client aborts', async () => {
      mock.state.hangClosed = false;
      const ac = new AbortController();
      const p = rejection(adapter().chat(msg('hang'), ctx(ac.signal)));
      setTimeout(() => ac.abort(new Error('client left')), 100);
      await p;
      expect(await waitFor(() => mock.state.hangClosed)).toBe(true);
    });
  });

  describe('streaming', () => {
    const streamReq = (model: string) => msg(model, { stream: true, stream_options: { include_usage: true } });

    it('yields role, content deltas, a finish chunk, then a usage chunk, all sharing one id', async () => {
      const chunks = await collect(adapter().chatStream(streamReq('usage-7-9'), ctx()));
      const withChoices = chunks.filter((c) => c.choices.length > 0) as Array<ChatCompletionChunk & { choices: Array<{ delta: any; finish_reason: string | null }> }>;

      expect(chunks.every((c) => c.object === 'chat.completion.chunk')).toBe(true);
      expect(new Set(chunks.map((c) => c.id)).size).toBe(1);
      expect(withChoices[0]!.choices[0]!.delta.role).toBe('assistant');
      expect(withChoices.map((c) => c.choices[0]!.delta.content ?? '').join('')).toBe('Hello world');
      expect(withChoices[withChoices.length - 1]!.choices[0]!.finish_reason).toBe('stop');
      expect(withChoices.slice(0, -1).every((c) => c.choices[0]!.finish_reason === null)).toBe(true);

      const usage = chunks[chunks.length - 1]!;
      expect(usage.choices).toEqual([]);
      expect(usage.usage).toMatchObject({ prompt_tokens: 7, completion_tokens: 9, total_tokens: 16 });
    });

    it('makes no upstream request until the first chunk is pulled', async () => {
      const before = mock.requests.length;
      const gen = adapter().chatStream(streamReq('m-lazy'), ctx());
      await new Promise((r) => setTimeout(r, 60));
      expect(mock.requests.length).toBe(before);
      await gen.next();
      expect(mock.requests.length).toBe(before + 1);
      await gen.return(undefined);
    });

    it('requests a streamed response upstream', async () => {
      await collect(adapter().chatStream(streamReq('m-stream-flag'), ctx()));
      const r = last();
      expect(r.body?.stream === true || r.url.includes('streamGenerateContent')).toBe(true);
    });

    it.each(['err-500', 'stream-early-error'])('%s before any content fails on the FIRST pull (so the gateway can still fall back)', async (model) => {
      const { chunks, error } = await drain(adapter().chatStream(streamReq(model), ctx()));
      expect(chunks).toEqual([]);
      expect(error).toBeInstanceOf(GatewayError);
      expect(error!.retryable).toBe(true);
    });

    it('a stream that ends without its terminator throws upstream_stream_truncated after the partial output', async () => {
      const { chunks, error } = await drain(adapter().chatStream(streamReq('stream-trunc'), ctx()));
      expect(chunks.length).toBeGreaterThan(0);
      expect({ code: error!.code, retryable: error!.retryable }).toEqual({ code: 'upstream_stream_truncated', retryable: true });
    });

    it('an in-band error after content throws a retryable stream error', async () => {
      const { chunks, error } = await drain(adapter().chatStream(streamReq('stream-embedded-error'), ctx()));
      expect(chunks.length).toBeGreaterThan(0);
      expect({ code: error!.code, retryable: error!.retryable }).toEqual({ code: 'upstream_stream_error', retryable: true });
    });

    it('a stalled stream hits the idle timeout (504) once the consumer is waiting', async () => {
      const { chunks, error } = await drain(adapter({ idleMs: 150 }).chatStream(streamReq('stream-hang'), ctx()));
      expect(chunks.length).toBeGreaterThan(0);
      expect({ status: error!.status, code: error!.code }).toEqual({ status: 504, code: 'upstream_timeout' });
    });

    it('a slow CONSUMER is not mistaken for a stalled provider (idle timer pauses while the consumer holds a chunk)', async () => {
      const gen = adapter({ idleMs: 150 }).chatStream(streamReq('usage-1-1'), ctx());
      const out: ChatCompletionChunk[] = [];
      for await (const c of gen) {
        out.push(c);
        await new Promise((r) => setTimeout(r, 200)); // slower than the idle timeout
      }
      expect(out.length).toBeGreaterThan(2);
    });

    it('cancels the upstream stream when the client aborts', async () => {
      mock.state.slowStreamClosed = false;
      const ac = new AbortController();
      const gen = adapter().chatStream(streamReq('stream-slow'), ctx(ac.signal));
      await gen.next();
      ac.abort(new Error('client left'));
      await drain(gen);
      expect(await waitFor(() => mock.state.slowStreamClosed)).toBe(true);
    });
  });

  describe('configuration and capabilities', () => {
    it('refuses to call out when the provider is not configured (503 provider_not_configured, no request)', async () => {
      const before = mock.requests.length;
      const a = adapter({ configured: false });
      expect(a.isConfigured()).toBe(false);
      const err = await rejection(a.chat(msg('x'), ctx()));
      expect({ status: err.status, code: err.code }).toEqual({ status: 503, code: 'provider_not_configured' });
      expect(mock.requests.length).toBe(before);
    });

    it('lists its models', () => {
      expect(adapter().isConfigured()).toBe(true);
      expect(adapter().listModels()).toEqual(['m']);
    });

    if (!fx.supportsTools) {
      const unsupportedCases: Array<[string, Record<string, unknown>]> = [
        ['tools', { tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] }],
        ['tool_choice', { tool_choice: 'auto' }],
        ['n > 1', { n: 2 }],
        ['response_format json', { response_format: { type: 'json_object' } }],
        ['image content parts', { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://x/y.png' } }] }] }],
        ['tool messages', { messages: [{ role: 'user', content: 'hi' }, { role: 'tool', content: '42', tool_call_id: 'c1' }] }],
        ['assistant tool_calls', { messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] }] }],
      ];
      it.each(unsupportedCases)('rejects %s explicitly (never silently drops it), BEFORE any network call, and marks it fallback-able', async (_label, extra) => {
        const before = mock.requests.length;
        const err = await rejection(adapter().chat(msg('m-unsupported', extra), ctx()));
        expect({ status: err.status, type: err.type, code: err.code, fallback: err.fallback, retryable: err.retryable }).toEqual({
          status: 400, type: 'invalid_request_error', code: 'unsupported_by_provider', fallback: true, retryable: false,
        });
        const streamErr = (await drain(adapter().chatStream(msg('m-unsupported', { ...extra, stream: true }), ctx()))).error;
        expect(streamErr!.code).toBe('unsupported_by_provider');
        expect(mock.requests.length).toBe(before);
      });
    }
  });
});

// ================================================================================================
// Provider-specific behaviour that the shared contract cannot express
// ================================================================================================

const stubFetch = (status: number, body: unknown, headers: Record<string, string> = {}): typeof fetch =>
  (async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })) as unknown as typeof fetch;

describe('anthropic specifics', () => {
  let mock: MockUpstream;
  beforeAll(async () => void (mock = await startMockAnthropic()));
  afterAll(async () => mock.close());
  const make = (o: Partial<ConstructorParameters<typeof AnthropicAdapter>[0]> = {}) =>
    new AnthropicAdapter({ apiKey: KEY, baseUrl: mock.url, models: ['m'], defaultMaxTokens: 777, timeoutMs: 2000, streamIdleTimeoutMs: 2000, ...o });
  const last = () => mock.requests[mock.requests.length - 1]!.body;

  it('supplies the required max_tokens from the configured default, and prefers max_completion_tokens when given', async () => {
    await make().chat(msg('m'), ctx());
    expect(last().max_tokens).toBe(777);
    await make().chat(msg('m', { max_tokens: 10, max_completion_tokens: 20 }), ctx());
    expect(last().max_tokens).toBe(20);
  });

  it('clamps temperature to Anthropic range and sends top_p only when temperature is absent', async () => {
    await make().chat(msg('m', { temperature: 1.7, top_p: 0.9 }), ctx());
    expect(last().temperature).toBe(1);
    expect(last().top_p).toBeUndefined();
    await make().chat(msg('m', { top_p: 0.9 }), ctx());
    expect(last().top_p).toBe(0.9);
    expect(last().temperature).toBeUndefined();
  });

  it('merges consecutive same-role turns and hoists several system/developer messages', async () => {
    await make().chat(
      msg('m', { messages: [{ role: 'developer', content: 'A' }, { role: 'system', content: 'B' }, { role: 'user', content: 'x' }, { role: 'user', content: 'y' }] }),
      ctx(),
    );
    expect(last().system).toBe('A\n\nB');
    expect(last().messages).toEqual([{ role: 'user', content: 'x\n\ny' }]);
  });

  it('maps stop reasons and counts cached input tokens as input', async () => {
    const a = make({
      fetchImpl: stubFetch(200, {
        id: 'msg_1', model: 'claude-x', stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: 'ab' }, { type: 'text', text: 'cd' }],
        usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 3 },
      }),
    });
    const res = await a.chat(msg('m'), ctx());
    expect((res.choices[0] as any).finish_reason).toBe('length');
    expect((res.choices[0] as any).message.content).toBe('abcd'); // text blocks only
    expect(res.usage).toMatchObject({ prompt_tokens: 115, completion_tokens: 3, total_tokens: 118 });
    expect(res.model).toBe('claude-x');
  });

  it('treats an authentication_error event mid-stream as a gateway credential problem', async () => {
    const a = make({
      fetchImpl: (async () =>
        new Response('event: error\ndata: {"type":"error","error":{"type":"authentication_error","message":"x"}}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })) as unknown as typeof fetch,
    });
    const { error } = await drain(a.chatStream(msg('m', { stream: true }), ctx()));
    expect(error!.code).toBe('upstream_auth_error');
  });

  it('no usage reported -> no usage in the response (the gateway then estimates)', async () => {
    const res = await make({ fetchImpl: stubFetch(200, { id: 'm', content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn' }) }).chat(msg('m'), ctx());
    expect(res.usage).toBeUndefined();
  });
});

describe('gemini specifics', () => {
  let mock: MockUpstream;
  beforeAll(async () => void (mock = await startMockGemini()));
  afterAll(async () => mock.close());
  const make = (o: Partial<ConstructorParameters<typeof GeminiAdapter>[0]> = {}) =>
    new GeminiAdapter({ apiKey: KEY, baseUrl: mock.url, models: ['m'], timeoutMs: 2000, streamIdleTimeoutMs: 2000, ...o });

  it('a bad API key (reported by Gemini as HTTP 400) is a gateway credential failure, not the caller\'s 400', async () => {
    const err = await rejection(make().chat(msg('err-badkey'), ctx()));
    expect({ status: err.status, code: err.code }).toEqual({ status: 502, code: 'upstream_auth_error' });
  });

  it('a blocked prompt is a fallback-able error, not a crash', async () => {
    const err = await rejection(make().chat(msg('blocked'), ctx()));
    expect({ status: err.status, code: err.code, fallback: err.fallback }).toEqual({ status: 400, code: 'provider_content_blocked', fallback: true });
  });

  it('refuses model names that could alter the request path, before any network call', async () => {
    const before = mock.requests.length;
    for (const bad of ['../../admin', 'a/b', 'm?x=1', 'm:streamGenerateContent']) {
      const err = await rejection(make().chat(msg(bad), ctx()));
      expect(err.status).toBe(400);
    }
    expect(mock.requests.length).toBe(before);
  });

  it('counts thinking tokens as output (they are billed as output) and ignores thought parts in the text', async () => {
    const a = make({
      fetchImpl: stubFetch(200, {
        candidates: [{ content: { parts: [{ text: 'secret reasoning', thought: true }, { text: 'answer' }] }, finishReason: 'MAX_TOKENS' }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 20, totalTokenCount: 35 },
      }),
    });
    const res = await a.chat(msg('m'), ctx());
    expect((res.choices[0] as any).message.content).toBe('answer');
    expect((res.choices[0] as any).finish_reason).toBe('length');
    expect(res.usage).toMatchObject({ prompt_tokens: 10, completion_tokens: 25, total_tokens: 35 });
  });

  it('maps safety finish reasons to content_filter', async () => {
    const a = make({ fetchImpl: stubFetch(200, { candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }], usageMetadata: { promptTokenCount: 1 } }) });
    expect(((await a.chat(msg('m'), ctx())).choices[0] as any).finish_reason).toBe('content_filter');
  });
});

describe('ollama specifics', () => {
  let mock: MockUpstream;
  beforeAll(async () => void (mock = await startMockOllama()));
  afterAll(async () => mock.close());
  const make = (o: Partial<ConstructorParameters<typeof OllamaAdapter>[0]> = {}) =>
    new OllamaAdapter({ baseUrl: mock.url, models: ['m'], timeoutMs: 2000, streamIdleTimeoutMs: 2000, ...o });

  it('a model that is not pulled (404) is a fallback-able model_not_found', async () => {
    const err = await rejection(make().chat(msg('missing-model'), ctx()));
    expect({ status: err.status, code: err.code, fallback: err.fallback }).toEqual({ status: 404, code: 'model_not_found', fallback: true });
  });

  it('passes seed and num_predict through options', async () => {
    await make().chat(msg('m', { seed: 42, max_completion_tokens: 12 }), ctx());
    expect(mock.requests[mock.requests.length - 1]!.body.options).toEqual({ num_predict: 12, seed: 42 });
  });

  it('does not invent usage when Ollama omits the counts (a cached prompt can omit prompt_eval_count)', async () => {
    const res = await make({ fetchImpl: stubFetch(200, { model: 'm', message: { role: 'assistant', content: 'x' }, done: true, eval_count: 5 }) }).chat(msg('m'), ctx());
    expect(res.usage).toBeUndefined();
  });

  it('maps done_reason length to finish_reason length', async () => {
    const res = await make({ fetchImpl: stubFetch(200, { model: 'm', message: { role: 'assistant', content: 'x' }, done: true, done_reason: 'length', prompt_eval_count: 1, eval_count: 1 }) }).chat(msg('m'), ctx());
    expect((res.choices[0] as any).finish_reason).toBe('length');
  });
});
