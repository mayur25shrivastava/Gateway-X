import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

export interface MockUpstream {
  /** Base URL to use as OPENAI_BASE_URL, e.g. http://127.0.0.1:41234/v1 */
  url: string;
  requests: RecordedRequest[];
  /** Flipped to true when a long-running response was closed by the gateway (abort propagated). */
  state: { slowStreamClosed: boolean; hangClosed: boolean };
  close(): Promise<void>;
}

/** Model names of the form `usage-<prompt>-<completion>` make the mock report exactly those token counts. */
function usageFor(model: string): { prompt_tokens: number; completion_tokens: number; total_tokens: number } {
  const m = /^usage-(\d+)-(\d+)/.exec(model);
  const [p, c] = m ? [Number(m[1]), Number(m[2])] : [3, 4];
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
}

const completion = (model: string) => ({
  id: 'chatcmpl-mock',
  object: 'chat.completion',
  created: 1_700_000_000,
  model,
  choices: [{ index: 0, message: { role: 'assistant', content: 'Hello from mock' }, finish_reason: 'stop' }],
  ...(model === 'no-usage' ? {} : { usage: usageFor(model) }),
});

/**
 * Deterministic fake embedding: a hashed bag of words, 64 dimensions, L2-normalised. Texts sharing most words are
 * close (cosine near 1), texts sharing none are near-orthogonal, which is all the semantic-cache tests need.
 */
export function fakeEmbedding(text: string, dims = 64): number[] {
  const v = new Array<number>(dims).fill(0);
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let h = 2166136261;
    for (const ch of w) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    v[h % dims]! += 1;
  }
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
}

const chunk = (model: string, delta: object, finish: string | null = null) => ({
  id: 'chatcmpl-mock',
  object: 'chat.completion.chunk',
  created: 1_700_000_000,
  model,
  choices: [{ index: 0, delta, finish_reason: finish }],
});

const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;

/**
 * A tiny fake of the OpenAI chat-completions API. Behaviour is selected by the `model` name:
 *
 *   err-400 / err-401 / err-429 / err-500  -> that HTTP status with an OpenAI-style error body
 *   err-429-quota                          -> 429 with code insufficient_quota
 *   bad-json                               -> 200 with a non-JSON body
 *   hang                                   -> never responds (timeout / abort tests)
 *   stream-trunc                           -> 2 chunks then the connection ends without [DONE]
 *   stream-embedded-error                  -> 1 chunk then an {"error":...} event
 *   stream-early-error                     -> an {"error":...} event as the very first chunk
 *   flaky-<N>                              -> HTTP 500 for the first N calls of that model, then normal
 *   stream-slow                            -> a chunk every 20ms for ~4s (disconnect test)
 *   stream-hang                            -> 1 chunk, then silence (idle-timeout test)
 *   usage-<P>-<C>                          -> normal completion reporting P prompt / C completion tokens
 *   echo                                   -> non-stream answer is "echo: <last user message>" (tells cached answers apart)
 *   POST .../embeddings                    -> fakeEmbedding(input); input embed-fail -> 500, embed-hang -> no answer
 *   no-usage                               -> normal completion / stream that never reports usage
 *   anything else                          -> normal completion / normal 3-chunk stream
 */
export async function startMockOpenAI(): Promise<MockUpstream> {
  const requests: RecordedRequest[] = [];
  const state = { slowStreamClosed: false, hangClosed: false };
  const calls = new Map<string, number>();

  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      let body: any = undefined;
      try {
        body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      } catch {
        /* ignore */
      }
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });

      if (req.method === 'POST' && req.url?.endsWith('/embeddings')) {
        // input "embed-fail" -> 500, "embed-hang" -> never answers; anything else gets fakeEmbedding(input)
        const input = String(body?.input ?? '');
        if (input === 'embed-fail') return void res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":{"message":"embeddings down"}}');
        if (input === 'embed-hang') return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', model: body?.model, data: [{ object: 'embedding', index: 0, embedding: fakeEmbedding(input, body?.dimensions ?? 64) }], usage: { prompt_tokens: 1, total_tokens: 1 } }));
        return;
      }

      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }

      const model: string = body?.model ?? 'unknown';
      const stream = body?.stream === true;

      const call = (calls.get(model) ?? 0) + 1;
      calls.set(model, call);
      const flaky = /^flaky-(\d+)$/.exec(model);
      const errMatch = /^err-(\d{3})(-quota)?$/.exec(model) ?? (flaky && call <= Number(flaky[1]) ? (['', '500'] as unknown as RegExpExecArray) : null);
      if (errMatch) {
        const status = Number(errMatch[1]);
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (status === 429) headers['Retry-After'] = '7';
        res.writeHead(status, headers);
        res.end(
          JSON.stringify({
            error: {
              message: `upstream says no (org-SECRET123, key sk-live-abcd)`,
              type: 'upstream_type',
              param: model === 'err-400' ? 'temperature' : null,
              code: errMatch[2] ? 'insufficient_quota' : 'upstream_code',
            },
          }),
        );
        return;
      }

      if (model === 'hang') {
        res.on('close', () => {
          state.hangClosed = true;
        });
        return; // never respond
      }

      if (model === 'bad-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('this is not json');
        return;
      }

      if (!stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const out = completion(model);
        if (model === 'echo') {
          const last = body?.messages?.[body.messages.length - 1]?.content;
          out.choices[0]!.message.content = `echo: ${typeof last === 'string' ? last : JSON.stringify(last)}`;
        }
        res.end(JSON.stringify(out));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });

      switch (model) {
        case 'stream-trunc':
          res.write(sse(chunk(model, { role: 'assistant' })));
          res.write(sse(chunk(model, { content: 'Hel' })));
          setTimeout(() => res.end(), 10); // no [DONE]
          return;
        case 'stream-early-error':
          res.write(sse({ error: { message: 'boom', type: 'server_error', code: null } }));
          return;
        case 'stream-embedded-error':
          res.write(sse(chunk(model, { role: 'assistant' })));
          res.write(sse({ error: { message: 'boom', type: 'server_error', code: null } }));
          return;
        case 'stream-hang':
          res.write(sse(chunk(model, { role: 'assistant' })));
          res.on('close', () => {
            state.hangClosed = true;
          });
          return; // then silence
        case 'stream-slow': {
          res.on('close', () => {
            state.slowStreamClosed = true;
            clearInterval(timer);
          });
          let i = 0;
          const timer = setInterval(() => {
            res.write(sse(chunk(model, { content: `tok${i++} ` })));
            if (i > 200) {
              clearInterval(timer);
              res.end('data: [DONE]\n\n');
            }
          }, 20);
          return;
        }
        default: {
          // Split one event across two TCP writes to exercise the SSE parser's buffering.
          const first = sse(chunk(model, { role: 'assistant' }));
          res.write(first.slice(0, 15));
          setTimeout(() => {
            res.write(first.slice(15));
            res.write(sse(chunk(model, { content: 'Hello' })));
            res.write(sse(chunk(model, { content: ' world' })));
            res.write(sse(chunk(model, {}, 'stop')));
            // Like OpenAI: the usage-only chunk (empty choices) is sent only if include_usage was requested.
            if (body?.stream_options?.include_usage === true && model !== 'no-usage') {
              res.write(sse({ ...chunk(model, {}), choices: [], usage: usageFor(model) }));
            }
            res.end('data: [DONE]\n\n');
          }, 10);
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
