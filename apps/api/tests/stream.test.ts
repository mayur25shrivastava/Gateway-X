import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chatBody, createHarness, gw, parseSseText, type Harness } from './helpers/harness';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.close());

const stream = (model: string, body: Record<string, unknown> = {}) =>
  gw(h)
    .post('/v1/chat/completions')
    .send(chatBody({ model, stream: true, ...body }));

describe('POST /v1/chat/completions (streaming)', () => {
  it('streams OpenAI-format SSE chunks and terminates with [DONE]', async () => {
    const res = await stream('gpt-4o-mini');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
    expect(res.headers['cache-control']).toContain('no-cache');
    expect(res.headers['x-gatewayx-provider']).toBe('openai');
    expect(res.headers['x-request-id']).toBeTruthy();

    const events = parseSseText(res.text);
    expect(events.at(-1)).toBe('[DONE]');
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
    expect(chunks).toHaveLength(4);
    expect(chunks.every((c) => c.object === 'chat.completion.chunk')).toBe(true);
    const text = chunks.map((c) => c.choices[0].delta.content ?? '').join('');
    expect(text).toBe('Hello world');
    expect(chunks.at(-1).choices[0].finish_reason).toBe('stop');
  });

  it('reassembles an upstream event that arrived split across TCP writes', async () => {
    // The default mock stream splits its first event mid-JSON; the first chunk must still parse.
    const res = await stream('gpt-4o-mini');
    const first = JSON.parse(parseSseText(res.text)[0]!);
    expect(first.choices[0].delta.role).toBe('assistant');
  });

  it('forwards stream_options and sets Accept: text/event-stream upstream', async () => {
    h.upstream.requests.length = 0;
    await stream('gpt-4o-mini', { stream_options: { include_usage: true } });
    const sent = h.upstream.requests.at(-1)!;
    expect(sent.body.stream).toBe(true);
    expect(sent.body.stream_options).toEqual({ include_usage: true });
    expect(sent.headers.accept).toBe('text/event-stream');
  });
});

describe('streaming: failures BEFORE the first chunk', () => {
  it('returns a normal JSON error with the right status (not a 200 stream)', async () => {
    const res = await stream('err-429');
    expect(res.status).toBe(429);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers['retry-after']).toBe('7');
    expect(res.body.error).toMatchObject({ type: 'rate_limit_error' });
  });

  it('maps upstream 500 to 502 JSON', async () => {
    const res = await stream('err-500');
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('upstream_error');
  });

  it('times out waiting for upstream headers with 504', async () => {
    const t = await createHarness({ UPSTREAM_TIMEOUT_MS: '150' });
    try {
      const res = await gw(t)
        .post('/v1/chat/completions')
        .send(chatBody({ model: 'hang', stream: true }));
      expect(res.status).toBe(504);
      expect(res.body.error.code).toBe('upstream_timeout');
    } finally {
      await t.close();
    }
  });
});

describe('streaming: failures AFTER the first chunk (mid-stream)', () => {
  it('upstream drops without [DONE]: client gets an error event then [DONE]', async () => {
    const res = await stream('stream-trunc');

    expect(res.status).toBe(200); // headers were already committed
    const events = parseSseText(res.text);
    expect(events.at(-1)).toBe('[DONE]');
    const err = JSON.parse(events.at(-2)!);
    expect(err.error).toMatchObject({ type: 'api_error', code: 'upstream_stream_truncated' });
    // the chunks that did arrive were delivered before the error
    expect(JSON.parse(events[0]!).object).toBe('chat.completion.chunk');
  });

  it('upstream sends an error event mid-stream: surfaced as an OpenAI-style error event', async () => {
    const res = await stream('stream-embedded-error');
    const events = parseSseText(res.text);
    expect(events.at(-1)).toBe('[DONE]');
    expect(JSON.parse(events.at(-2)!).error.code).toBe('upstream_stream_error');
  });

  it('upstream goes silent: idle timeout fires, client gets error event, upstream is aborted', async () => {
    const t = await createHarness({ STREAM_IDLE_TIMEOUT_MS: '150' });
    try {
      const res = await gw(t)
        .post('/v1/chat/completions')
        .send(chatBody({ model: 'stream-hang', stream: true }));
      const events = parseSseText(res.text);
      expect(events.at(-1)).toBe('[DONE]');
      expect(JSON.parse(events.at(-2)!).error.code).toBe('upstream_timeout');
      await vi.waitFor(() => expect(t.upstream.state.hangClosed).toBe(true), { timeout: 1000 });
    } finally {
      await t.close();
    }
  });

  it('logs the mid-stream failure with the request id', async () => {
    h.logs.length = 0;
    const res = await stream('stream-trunc');
    const line = h.logs.map((l) => JSON.parse(l)).find((l) => l.msg === 'stream failed mid-response');
    expect(line).toBeTruthy();
    expect(line.requestId).toBe(res.headers['x-request-id']);
    expect(line.code).toBe('upstream_stream_truncated');
  });
});

describe('streaming: client disconnect', () => {
  it('aborts the upstream request when the client hangs up mid-stream', async () => {
    const server = http.createServer(h.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    h.upstream.state.slowStreamClosed = false;

    try {
      await new Promise<void>((resolve, reject) => {
        const body = JSON.stringify(chatBody({ model: 'stream-slow', stream: true }));
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: '/v1/chat/completions',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
              Authorization: h.bearer,
            },
          },
          (res) => {
            expect(res.statusCode).toBe(200);
            res.once('data', () => {
              req.destroy(); // client disconnects after receiving the first bytes
              resolve();
            });
          },
        );
        req.on('error', () => {
          /* expected: we destroyed it */
        });
        req.setTimeout(3000, () => reject(new Error('no data received')));
        req.end(body);
      });

      // The mock upstream would otherwise keep producing chunks for ~4s.
      await vi.waitFor(() => expect(h.upstream.state.slowStreamClosed).toBe(true), { timeout: 1500 });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('also aborts an in-flight NON-streaming upstream call on disconnect', async () => {
    const server = http.createServer(h.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    h.upstream.state.hangClosed = false;

    try {
      const body = JSON.stringify(chatBody({ model: 'hang' }));
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
              Authorization: h.bearer,
            },
      });
      req.on('error', () => {
        /* expected */
      });
      req.end(body);
      await vi.waitFor(() => expect(h.upstream.requests.some((r) => r.body?.model === 'hang')).toBe(true), {
        timeout: 1000,
      });
      req.destroy();
      await vi.waitFor(() => expect(h.upstream.state.hangClosed).toBe(true), { timeout: 1500 });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
