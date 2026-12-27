import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chatBody, createHarness, gw, PROVIDER_KEY, type Harness } from './helpers/harness';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.close());

describe('POST /v1/chat/completions (non-streaming)', () => {
  it('proxies the request and returns the upstream completion unchanged', async () => {
    const res = await gw(h)
      .post('/v1/chat/completions')
      .send(chatBody({ temperature: 0.2, seed: 42, response_format: { type: 'json_object' } }));

    expect(res.status).toBe(200);
    expect(res.body.object).toBe('chat.completion');
    expect(res.body.choices[0].message.content).toBe('Hello from mock');
    expect(res.body.usage.total_tokens).toBe(7);
    expect(res.headers['x-gatewayx-provider']).toBe('openai');
    expect(res.headers['x-request-id']).toBeTruthy();
  });

  it('forwards unknown parameters untouched (OpenAI SDK compatibility)', async () => {
    h.upstream.requests.length = 0;
    await gw(h)
      .post('/v1/chat/completions')
      .send(chatBody({ seed: 42, tools: [{ type: 'function', function: { name: 'f' } }], user: 'u-1' }));

    const sent = h.upstream.requests.at(-1)!;
    expect(sent.body.seed).toBe(42);
    expect(sent.body.tools).toHaveLength(1);
    expect(sent.body.user).toBe('u-1');
  });

  it("authenticates upstream with the gateway's provider key and never forwards the client's gateway key", async () => {
    h.upstream.requests.length = 0;
    await gw(h).post('/v1/chat/completions').send(chatBody());

    const sent = h.upstream.requests.at(-1)!;
    expect(sent.headers.authorization).toBe(`Bearer ${PROVIDER_KEY}`);
    expect(JSON.stringify(sent.headers)).not.toContain(h.key);
    expect(sent.headers['x-client-request-id']).toBeTruthy();
  });

  it('works through the GET /v1/models list', async () => {
    const res = await gw(h).get('/v1/models');
    expect(res.status).toBe(200);
    expect(res.body.object).toBe('list');
    expect(res.body.data.map((m: { id: string }) => m.id)).toEqual(['gpt-4o-mini', 'gpt-4o', 'o1-mini']);
    expect(res.body.data[0]).toMatchObject({ object: 'model', owned_by: 'openai' });
  });
});

describe('request validation', () => {
  it.each([
    ['missing model', { messages: [{ role: 'user', content: 'x' }] }, 'model', 'missing_required_parameter'],
    ['empty messages', { model: 'm', messages: [] }, 'messages', 'invalid_value'],
    ['bad role', { model: 'm', messages: [{ role: 'wizard', content: 'x' }] }, 'messages.0.role', 'invalid_value'],
    ['bad temperature', chatBody({ temperature: 9 }), 'temperature', 'invalid_value'],
    ['non-boolean stream', chatBody({ stream: 'yes' }), 'stream', 'invalid_value'],
  ])('rejects %s with an OpenAI-style 400', async (_name, body, param, code) => {
    const res = await gw(h).post('/v1/chat/completions').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ type: 'invalid_request_error', param, code });
    expect(typeof res.body.error.message).toBe('string');
  });

  it('rejects malformed JSON with 400 invalid_json', async () => {
    const res = await gw(h)
      .post('/v1/chat/completions')
      .set('Content-Type', 'application/json')
      .send('{"model": "x", ');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ type: 'invalid_request_error', code: 'invalid_json' });
  });

  it('does not call the upstream for invalid requests', async () => {
    h.upstream.requests.length = 0;
    await gw(h).post('/v1/chat/completions').send({ nope: true });
    expect(h.upstream.requests).toHaveLength(0);
  });
});

describe('upstream error mapping (non-streaming)', () => {
  const post = (model: string) => gw(h).post('/v1/chat/completions').send(chatBody({ model }));

  it('400 from upstream -> 400 invalid_request_error, preserving param and message', async () => {
    const res = await post('err-400');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ type: 'invalid_request_error', param: 'temperature', code: 'upstream_code' });
  });

  it('401 from upstream -> 502 api_error without leaking upstream details', async () => {
    const res = await post('err-401');
    expect(res.status).toBe(502);
    expect(res.body.error).toMatchObject({ type: 'api_error', code: 'upstream_auth_error' });
    expect(JSON.stringify(res.body)).not.toMatch(/SECRET123|sk-live|abcd/);
  });

  it('429 from upstream -> 429 rate_limit_error with Retry-After, generic message', async () => {
    const res = await post('err-429');
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('7');
    expect(res.body.error).toMatchObject({ type: 'rate_limit_error', code: 'upstream_rate_limit' });
    expect(JSON.stringify(res.body)).not.toContain('SECRET123');
  });

  it('insufficient_quota 429 is flagged distinctly', async () => {
    const res = await post('err-429-quota');
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('upstream_quota_exceeded');
  });

  it('500 from upstream -> 502 api_error', async () => {
    const res = await post('err-500');
    expect(res.status).toBe(502);
    expect(res.body.error).toMatchObject({ type: 'api_error', code: 'upstream_error' });
  });

  it('non-JSON 200 from upstream -> 502 upstream_invalid_response', async () => {
    const res = await post('bad-json');
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('upstream_invalid_response');
  });
});

describe('timeouts and misconfiguration', () => {
  it('returns 504 upstream_timeout when the upstream never answers', async () => {
    const t = await createHarness({ UPSTREAM_TIMEOUT_MS: '150' });
    try {
      const res = await gw(t).post('/v1/chat/completions').send(chatBody({ model: 'hang' }));
      expect(res.status).toBe(504);
      expect(res.body.error).toMatchObject({ type: 'api_error', code: 'upstream_timeout' });
      // ...and the gateway cancelled the hung upstream request instead of leaking it
      await new Promise((r) => setTimeout(r, 100));
      expect(t.upstream.state.hangClosed).toBe(true);
    } finally {
      await t.close();
    }
  });

  it('returns 502 upstream_connection_error when the upstream is unreachable', async () => {
    const t = await createHarness({ OPENAI_BASE_URL: 'http://127.0.0.1:1/v1' });
    try {
      const res = await gw(t).post('/v1/chat/completions').send(chatBody());
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('upstream_connection_error');
    } finally {
      await t.close();
    }
  });

  it('returns 503 provider_not_configured when no OpenAI key is set', async () => {
    const t = await createHarness({ OPENAI_API_KEY: '' });
    try {
      const res = await gw(t).post('/v1/chat/completions').send(chatBody());
      expect(res.status).toBe(503);
      expect(res.body.error).toMatchObject({ type: 'provider_unavailable', code: 'provider_not_configured' });
      expect(t.upstream.requests).toHaveLength(0);
    } finally {
      await t.close();
    }
  });
});
