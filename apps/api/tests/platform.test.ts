import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env';
import { createLogger } from '../src/observability/logger';
import { Writable } from 'node:stream';
import { chatBody, createHarness, gw, PROVIDER_KEY } from './helpers/harness';

describe('health endpoints', () => {
  it('/health/live is always 200 and touches no dependencies', async () => {
    const h = await createHarness({}, { mongo: async () => Promise.reject(new Error('down')) });
    try {
      const res = await request(h.app).get('/health/live');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
    } finally {
      await h.close();
    }
  });

  it('/health is 200 when all dependencies are up', async () => {
    const h = await createHarness({}, { mongo: async () => {}, redis: async () => {} });
    try {
      const res = await request(h.app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.checks.mongo.status).toBe('up');
      expect(res.body.checks.redis.status).toBe('up');
    } finally {
      await h.close();
    }
  });

  it('/health is 503 and opaque when a dependency is down', async () => {
    const h = await createHarness(
      {},
      { mongo: async () => {}, redis: async () => Promise.reject(new Error('ECONNREFUSED 10.0.0.5:6379')) },
    );
    try {
      const res = await request(h.app).get('/health');
      expect(res.status).toBe(503);
      expect(res.body.status).toBe('degraded');
      expect(res.body.checks.redis.status).toBe('down');
      expect(res.body.checks.mongo.status).toBe('up');
      expect(JSON.stringify(res.body)).not.toContain('10.0.0.5'); // internals stay out of the response
    } finally {
      await h.close();
    }
  });

  it('/health is 503 when a dependency check hangs (probe timeout)', async () => {
    const h = await createHarness({}, { redis: () => new Promise<void>(() => {}) });
    try {
      const res = await request(h.app).get('/health');
      expect(res.status).toBe(503);
    } finally {
      await h.close();
    }
  }, 6000);
});

describe('request id', () => {
  it('generates one when absent', async () => {
    const h = await createHarness();
    try {
      const res = await request(h.app).get('/health/live');
      expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      await h.close();
    }
  });

  it('echoes a valid client-supplied id and propagates it upstream', async () => {
    const h = await createHarness();
    try {
      const res = await gw(h)
        .post('/v1/chat/completions')
        .set('X-Request-Id', 'client-req-12345')
        .send(chatBody());
      expect(res.headers['x-request-id']).toBe('client-req-12345');
      expect(h.upstream.requests.at(-1)!.headers['x-client-request-id']).toBe('client-req-12345');
    } finally {
      await h.close();
    }
  });

  it('replaces a malformed id (log-injection guard)', async () => {
    const h = await createHarness();
    try {
      const res = await request(h.app).get('/health/live').set('X-Request-Id', 'bad id with spaces');
      expect(res.headers['x-request-id']).not.toBe('bad id with spaces');
      expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      await h.close();
    }
  });

  it('puts the request id on every log line for that request', async () => {
    const h = await createHarness();
    try {
      const res = await gw(h).post('/v1/chat/completions').send(chatBody());
      const id = res.headers['x-request-id'];
      const lines = h.logs.map((l) => JSON.parse(l));
      const completed = lines.find((l) => l.msg === 'request completed');
      expect(completed).toMatchObject({ requestId: id, method: 'POST', path: '/v1/chat/completions', status: 200 });
    } finally {
      await h.close();
    }
  });
});

describe('error format', () => {
  it('unknown routes return an OpenAI-style 404', async () => {
    const h = await createHarness();
    try {
      const res = await gw(h).get('/v1/nope');
      expect(res.status).toBe(404);
      expect(res.body).toEqual({
        error: {
          message: 'Unknown endpoint: GET /v1/nope',
          type: 'not_found_error',
          param: null,
          code: 'unknown_endpoint',
        },
      });
    } finally {
      await h.close();
    }
  });

  it('oversized bodies are rejected with 413', async () => {
    const h = await createHarness({ MAX_BODY_BYTES: '1024' });
    try {
      const res = await gw(h)
        .post('/v1/chat/completions')
        .send(chatBody({ messages: [{ role: 'user', content: 'x'.repeat(5000) }] }));
      expect(res.status).toBe(413);
      expect(res.body.error).toMatchObject({ type: 'invalid_request_error', code: 'request_too_large' });
      expect(h.upstream.requests).toHaveLength(0);
    } finally {
      await h.close();
    }
  });
});

describe('secrets are never logged', () => {
  it('request handling logs contain no keys, tokens, passwords or provider secrets', async () => {
    const h = await createHarness();
    try {
      // (the harness bootstrap already did signup + key creation; capture those logs too)
      h.logs.length = 0;
      await gw(h).post('/v1/chat/completions').set('X-Api-Key', 'x-api-key-secret-value').send(chatBody());
      await request(h.app)
        .post('/v1/chat/completions')
        .set('Authorization', 'Bearer gx-WRONG-KEY-SHOULD-NOT-APPEAR')
        .send(chatBody());
      await gw(h).post('/v1/chat/completions').send(chatBody({ model: 'err-401' })); // upstream auth failure path
      await request(h.app).post('/admin/auth/login').send({ email: 'admin@example.com', password: 'WRONG-PASSWORD-xyz' });
      const created = await request(h.app)
        .post('/admin/keys')
        .set('Authorization', `Bearer ${h.adminToken}`)
        .send({ name: 'another' });

      const all = h.logs.join('');
      expect(all.length).toBeGreaterThan(0);
      for (const secret of [
        PROVIDER_KEY,
        h.key,
        created.body.key,
        h.adminToken,
        'gx-WRONG-KEY-SHOULD-NOT-APPEAR',
        'x-api-key-secret-value',
        'WRONG-PASSWORD-xyz',
        'sk-live-abcd', // masked key fragment echoed by the mock upstream's 401 body
        'org-SECRET123',
      ]) {
        expect(all).not.toContain(secret);
      }
    } finally {
      await h.close();
    }
  });

  it('logger redacts credential-bearing fields even if someone logs them by mistake', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(c, _e, cb) {
        lines.push(c.toString());
        cb();
      },
    });
    const log = createLogger({ level: 'info' }, sink);
    log.info({ req: { headers: { authorization: 'Bearer TOPSECRET', cookie: 'sid=TOPSECRET' } } }, 'a');
    log.info({ headers: { authorization: 'Bearer TOPSECRET', 'x-api-key': 'TOPSECRET' } }, 'b');
    log.info({ openai: { apiKey: 'TOPSECRET' } }, 'c');
    log.info({ config: { openai: { apiKey: 'TOPSECRET' } } }, 'd');
    log.info({ OPENAI_API_KEY: 'TOPSECRET' }, 'e');
    log.info({ JWT_SECRET: 'TOPSECRET', auth: { jwtSecret: 'TOPSECRET' } }, 'f');
    log.info({ user: { passwordHash: 'TOPSECRET' }, rec: { keyHash: 'TOPSECRET' }, created: { key: 'TOPSECRET' } }, 'g');
    const out = lines.join('');
    expect(out).not.toContain('TOPSECRET');
    expect(out).toContain('[Redacted]');
  });
});

const JWT_SECRET_OK = 'x'.repeat(40);

describe('config', () => {
  it('applies defaults and treats empty strings as unset', () => {
    const c = loadConfig({ OPENAI_API_KEY: '', JWT_SECRET: JWT_SECRET_OK, ALLOW_SIGNUP: '', PORT: '' });
    expect(c.port).toBe(3000);
    expect(c.openai.apiKey).toBeUndefined();
    expect(c.auth.allowSignup).toBe(false);
    expect(c.auth.jwtTtlSeconds).toBe(8 * 3600);
    expect(c.openai.models).toEqual(['gpt-4o-mini']);
  });

  it('trims trailing slashes and parses the model list', () => {
    const c = loadConfig({ JWT_SECRET: JWT_SECRET_OK, OPENAI_BASE_URL: 'http://x.test/v1///', OPENAI_MODELS: ' a , b,,c ' });
    expect(c.openai.baseUrl).toBe('http://x.test/v1');
    expect(c.openai.models).toEqual(['a', 'b', 'c']);
  });

  it('fails fast with a readable message on invalid values', () => {
    expect(() => loadConfig({ JWT_SECRET: JWT_SECRET_OK, PORT: 'abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ JWT_SECRET: JWT_SECRET_OK, OPENAI_BASE_URL: 'not a url' })).toThrow(/OPENAI_BASE_URL/);
  });

  it('refuses to start without a strong JWT_SECRET (no insecure default)', () => {
    expect(() => loadConfig({})).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ JWT_SECRET: 'too-short' })).toThrow(/at least 32/);
  });
});
