import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { MockUpstream, RecordedRequest } from './mockOpenAI';

/**
 * Fakes of the Anthropic, Gemini and Ollama chat APIs, in each provider's NATIVE wire format.
 * They share the model-name conventions of mockOpenAI.ts so one contract suite can drive all four:
 *
 *   err-<status>   -> that HTTP status with the provider's native error body (+ Retry-After on 429)
 *   flaky-<N>      -> HTTP 500 for the first N calls of that model, then normal (retry / breaker tests)
 *   bad-json       -> 200 with a non-JSON body
 *   hang           -> never responds
 *   stream-trunc   -> some content, then the connection ends without the provider's terminator
 *   stream-embedded-error -> some content, then an in-band error event
 *   stream-early-error    -> an in-band error as the FIRST event (before any content)
 *   stream-hang    -> some content, then silence
 *   stream-slow    -> a chunk every 20ms for ~4s
 *   usage-<P>-<C>  -> normal reply reporting P prompt / C completion tokens
 */

const usageFor = (model: string): { p: number; c: number } => {
  const m = /^usage-(\d+)-(\d+)/.exec(model);
  return m ? { p: Number(m[1]), c: Number(m[2]) } : { p: 3, c: 4 };
};

interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  body: any;
  model: string;
  stream: boolean;
  state: MockUpstream['state'];
  /** 1-based call number for this model on this mock. */
  call: number;
}

async function serve(handle: (c: Ctx) => boolean | void, parseModel: (url: string, body: any) => string | null, parseStream: (url: string, body: any) => boolean): Promise<MockUpstream> {
  const requests: RecordedRequest[] = [];
  const state = { slowStreamClosed: false, hangClosed: false };
  const calls = new Map<string, number>();

  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      let body: any;
      try {
        body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      } catch {
        /* ignore */
      }
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, headers: req.headers, body });
      const model = parseModel(url, body);
      if (req.method !== 'POST' || !model) return void res.writeHead(404).end();
      const call = (calls.get(model) ?? 0) + 1;
      calls.set(model, call);
      handle({ req, res, body, model, stream: parseStream(url, body), state, call });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    state,
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}

/** Shared error / hang / flaky handling. Returns true when the request was fully handled. */
function commonFailure(c: Ctx, errorBody: (status: number) => unknown): boolean {
  const { res, model } = c;
  const e = /^err-(\d{3})$/.exec(model);
  const flaky = /^flaky-(\d+)$/.exec(model);
  if (e || (flaky && c.call <= Number(flaky[1]))) {
    const status = e ? Number(e[1]) : 500;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (status === 429) headers['Retry-After'] = '7';
    res.writeHead(status, headers).end(JSON.stringify(errorBody(status)));
    return true;
  }
  if (model === 'hang') {
    res.on('close', () => (c.state.hangClosed = true));
    return true;
  }
  if (model === 'bad-json') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('this is not json');
    return true;
  }
  return false;
}

const SECRET_MSG = 'upstream says no (org-SECRET123, key sk-live-abcd)';

// ------------------------------------------------------------------------------------------------ Anthropic
export function startMockAnthropic(): Promise<MockUpstream> {
  const typeFor = (s: number) =>
    ({ 400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 429: 'rate_limit_error', 529: 'overloaded_error' } as Record<number, string>)[s] ?? 'api_error';
  const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

  return serve(
    (c) => {
      const { res, model, stream } = c;
      if (commonFailure(c, (s) => ({ type: 'error', error: { type: typeFor(s), message: SECRET_MSG } }))) return;
      const { p, c: out } = usageFor(model);

      if (!stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            id: 'msg_mock', type: 'message', role: 'assistant', model,
            content: [{ type: 'text', text: 'Hello from mock' }], stop_reason: 'end_turn', stop_sequence: null,
            usage: { input_tokens: p, output_tokens: out },
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const start = ev('message_start', { message: { id: 'msg_mock', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: p, output_tokens: 1 } } });
      const delta = (t: string) => ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: t } });
      if (model === 'stream-early-error') return void res.end(start + ev('error', { error: { type: 'overloaded_error', message: 'Overloaded' } }));
      res.write(start + ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) + ev('ping', {}));
      switch (model) {
        case 'stream-trunc':
          res.write(delta('Hel'));
          return void setTimeout(() => res.end(), 10);
        case 'stream-embedded-error':
          return void res.write(delta('Hel') + ev('error', { error: { type: 'overloaded_error', message: 'Overloaded' } }));
        case 'stream-hang':
          res.write(delta('Hel'));
          return void res.on('close', () => (c.state.hangClosed = true));
        case 'stream-slow': {
          res.on('close', () => ((c.state.slowStreamClosed = true), clearInterval(timer)));
          let i = 0;
          const timer = setInterval(() => res.write(delta(`tok${i++} `)), 20);
          return;
        }
        default:
          res.write(delta('Hello') + delta(' world') + ev('content_block_stop', { index: 0 }));
          res.write(ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: out } }));
          res.end(ev('message_stop', {}));
      }
    },
    (url, body) => (url === '/v1/messages' ? (body?.model ?? null) : null),
    (_u, body) => body?.stream === true,
  );
}

// ------------------------------------------------------------------------------------------------ Gemini
export function startMockGemini(): Promise<MockUpstream> {
  const statusName = (s: number) => ({ 400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND', 429: 'RESOURCE_EXHAUSTED' } as Record<number, string>)[s] ?? 'INTERNAL';
  const sse = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
  const cand = (text: string, finish?: string) => ({ content: { role: 'model', parts: text ? [{ text }] : [] }, index: 0, ...(finish ? { finishReason: finish } : {}) });

  return serve(
    (c) => {
      const { res, model, stream } = c;
      if (model === 'err-badkey') {
        // Gemini reports a bad API key as HTTP 400, not 401.
        return void res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] } }));
      }
      if (model === 'blocked') {
        return void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 3 } }));
      }
      if (commonFailure(c, (s) => ({ error: { code: s, message: SECRET_MSG, status: statusName(s) } }))) return;
      const { p, c: out } = usageFor(model);
      const meta = { promptTokenCount: p, candidatesTokenCount: out, totalTokenCount: p + out };

      if (!stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ candidates: [cand('Hello from mock', 'STOP')], usageMetadata: meta, modelVersion: model, responseId: 'resp_mock' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const base = { modelVersion: model, responseId: 'resp_mock' };
      switch (model) {
        case 'stream-early-error':
          return void res.end(sse({ error: { code: 503, message: 'overloaded', status: 'UNAVAILABLE' } }));
        case 'stream-trunc':
          res.write(sse({ ...base, candidates: [cand('Hel')] }));
          return void setTimeout(() => res.end(), 10);
        case 'stream-embedded-error':
          return void res.write(sse({ ...base, candidates: [cand('Hel')] }) + sse({ error: { code: 503, message: 'overloaded', status: 'UNAVAILABLE' } }));
        case 'stream-hang':
          res.write(sse({ ...base, candidates: [cand('Hel')] }));
          return void res.on('close', () => (c.state.hangClosed = true));
        case 'stream-slow': {
          res.on('close', () => ((c.state.slowStreamClosed = true), clearInterval(timer)));
          let i = 0;
          const timer = setInterval(() => res.write(sse({ ...base, candidates: [cand(`tok${i++} `)] })), 20);
          return;
        }
        default:
          res.write(sse({ ...base, candidates: [cand('Hello')], usageMetadata: { promptTokenCount: p, totalTokenCount: p } }));
          res.end(sse({ ...base, candidates: [cand(' world', 'STOP')], usageMetadata: meta }));
      }
    },
    (url) => /^\/v1beta\/models\/([^:/]+):(generateContent|streamGenerateContent)/.exec(url)?.[1] ?? null,
    (url) => url.includes(':streamGenerateContent'),
  );
}

// ------------------------------------------------------------------------------------------------ Ollama
export function startMockOllama(): Promise<MockUpstream> {
  const line = (o: object) => `${JSON.stringify(o)}\n`;
  return serve(
    (c) => {
      const { res, model, stream } = c;
      if (model === 'missing-model') {
        return void res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: `model '${model}' not found` }));
      }
      if (commonFailure(c, () => ({ error: SECRET_MSG }))) return;
      const { p, c: out } = usageFor(model);
      const msg = (content: string) => ({ model, created_at: '2026-01-01T00:00:00Z', message: { role: 'assistant', content }, done: false });
      const final = { model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: p, eval_count: out };

      if (!stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...final, message: { role: 'assistant', content: 'Hello from mock' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      switch (model) {
        case 'stream-early-error':
          return void res.end(line({ error: 'model runner crashed' }));
        case 'stream-trunc':
          res.write(line(msg('Hel')));
          return void setTimeout(() => res.end(), 10);
        case 'stream-embedded-error':
          return void res.write(line(msg('Hel')) + line({ error: 'model runner crashed' }));
        case 'stream-hang':
          res.write(line(msg('Hel')));
          return void res.on('close', () => (c.state.hangClosed = true));
        case 'stream-slow': {
          res.on('close', () => ((c.state.slowStreamClosed = true), clearInterval(timer)));
          let i = 0;
          const timer = setInterval(() => res.write(line(msg(`tok${i++} `))), 20);
          return;
        }
        default:
          res.write(line(msg('Hello')));
          res.write(line(msg(' world')));
          res.end(line(final));
      }
    },
    (url, body) => (url === '/api/chat' ? (body?.model ?? null) : null),
    (_u, body) => body?.stream === true,
  );
}
