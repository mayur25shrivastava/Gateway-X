/**
 * Lightweight fake providers for load tests. Unlike the test helpers it keeps NO per-request history (that would
 * grow without bound under load) and has a configurable latency, so the gateway's own overhead can be told apart
 * from the provider's time.
 *
 * Model names select behaviour:
 *   lt-fast        normal reply after LATENCY_MS
 *   lt-flaky       HTTP 500 with probability FAIL_PCT/100 (OpenAI mock only), otherwise as lt-fast
 *   lt-down        always HTTP 500 (OpenAI mock only)
 *   lt-stream      SSE: 8 content chunks, one every STREAM_CHUNK_MS, after LATENCY_MS (OpenAI mock only)
 * Replies report 12 prompt + 24 completion tokens.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockOptions {
  latencyMs: number;
  failPct: number;
  streamChunkMs: number;
}

export interface Mock {
  url: string;
  /** Number of requests served, by model (for sanity checks, not history). */
  counts: Map<string, number>;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const USAGE = { p: 12, c: 24 };

function listen(handler: http.RequestListener): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(handler);
  server.keepAliveTimeout = 65_000;
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })));
}

function readJson(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));
      } catch {
        resolve(null);
      }
    });
  });
}

export async function startOpenAIMock(o: MockOptions): Promise<Mock> {
  const counts = new Map<string, number>();
  const { server, url } = await listen(async (req, res) => {
    const body = await readJson(req);
    if (req.method !== 'POST' || req.url !== '/chat/completions' || !body) return void res.writeHead(404).end();
    const model: string = body.model;
    counts.set(model, (counts.get(model) ?? 0) + 1);
    await sleep(o.latencyMs);
    if (model === 'lt-down' || (model === 'lt-flaky' && Math.random() * 100 < o.failPct)) {
      return void res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'injected failure', type: 'server_error', code: null } }));
    }
    const base = { id: 'chatcmpl-lt', created: 1_700_000_000, model };
    if (body.stream === true) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const write = (delta: object, finish: string | null = null) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      write({ role: 'assistant' });
      for (let i = 0; i < 8; i++) {
        await sleep(o.streamChunkMs);
        write({ content: `tok${i} ` });
      }
      write({}, 'stop');
      if (body.stream_options?.include_usage === true) res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: USAGE.p, completion_tokens: USAGE.c, total_tokens: USAGE.p + USAGE.c } })}\n\n`);
      return void res.end('data: [DONE]\n\n');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(
      JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'Hello from the load-test mock' }, finish_reason: 'stop' }], usage: { prompt_tokens: USAGE.p, completion_tokens: USAGE.c, total_tokens: USAGE.p + USAGE.c } }),
    );
  });
  return { url, counts, close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

/** Anthropic native format (POST /v1/messages), non-streaming only. */
export async function startAnthropicMock(o: MockOptions): Promise<Mock> {
  const counts = new Map<string, number>();
  const { server, url } = await listen(async (req, res) => {
    const body = await readJson(req);
    if (req.method !== 'POST' || req.url !== '/v1/messages' || !body) return void res.writeHead(404).end();
    counts.set(body.model, (counts.get(body.model) ?? 0) + 1);
    await sleep(o.latencyMs);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(
      JSON.stringify({ id: 'msg_lt', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'Hello from the load-test mock' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: USAGE.p, output_tokens: USAGE.c } }),
    );
  });
  return { url, counts, close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))) };
}
