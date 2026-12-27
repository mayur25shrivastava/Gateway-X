import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { admin, chatBody, createHarness, gw } from './helpers/harness';

const call = (h: { app: any }, authorization?: string, body = chatBody()) => {
  const r = request(h.app).post('/v1/chat/completions');
  return (authorization ? r.set('Authorization', authorization) : r).send(body);
};

describe('gateway API-key authentication', () => {
  it('rejects a missing Authorization header with 401 and never contacts the provider', async () => {
    const h = await createHarness();
    try {
      const res = await call(h);
      expect(res.status).toBe(401);
      expect(res.body.error).toMatchObject({ type: 'authentication_error', code: 'missing_api_key' });
      expect(h.upstream.requests).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it.each([
    ['unknown gx key', 'Bearer gx-' + 'A'.repeat(43)],
    ['no gx prefix', 'Bearer sk-not-a-gateway-key'],
    ['JWT-looking value', 'Bearer eyJhbGciOiJIUzI1NiJ9.e30.abc'],
    ['empty bearer', 'Bearer '],
    ['wrong scheme', 'Basic Z3g6a2V5'],
    ['overlong key', 'Bearer gx-' + 'A'.repeat(5000)],
  ])('rejects %s with 401', async (_n, header) => {
    const h = await createHarness();
    try {
      const res = await call(h, header);
      expect(res.status).toBe(401);
      expect(res.body.error.type).toBe('authentication_error');
      expect(h.upstream.requests).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it('unknown keys all read the same as each other (no key-existence oracle)', async () => {
    const h = await createHarness();
    try {
      const a = await call(h, 'Bearer gx-' + 'A'.repeat(43));
      const b = await call(h, 'Bearer gx-' + 'B'.repeat(43));
      expect(a.body).toEqual(b.body);
    } finally {
      await h.close();
    }
  });

  it('accepts a valid key, and is case-insensitive about the "Bearer" scheme', async () => {
    const h = await createHarness();
    try {
      expect((await call(h, `bearer ${h.key}`)).status).toBe(200);
      expect((await call(h, h.bearer)).status).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('protects /v1/models too, and leaves /health open', async () => {
    const h = await createHarness();
    try {
      expect((await request(h.app).get('/v1/models')).status).toBe(401);
      expect((await request(h.app).get('/health/live')).status).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('does not parse the body of unauthenticated callers (auth runs before body parsing)', async () => {
    const h = await createHarness();
    try {
      const res = await request(h.app)
        .post('/v1/chat/completions')
        .set('Content-Type', 'application/json')
        .send('{"this is": not json');
      expect(res.status).toBe(401); // not 400 invalid_json
    } finally {
      await h.close();
    }
  });

  it('records lastUsedAt, throttled to once a minute', async () => {
    const h = await createHarness();
    try {
      expect((await h.repos.apiKeys.findById(h.keyId))!.lastUsedAt).toBeNull();
      await gw(h).get('/v1/models');
      await new Promise((r) => setTimeout(r, 20));
      const first = (await h.repos.apiKeys.findById(h.keyId))!.lastUsedAt!;
      expect(first).toBeInstanceOf(Date);

      h.clock.now = new Date(h.clock.now.getTime() + 10_000);
      await gw(h).get('/v1/models');
      await new Promise((r) => setTimeout(r, 20));
      expect((await h.repos.apiKeys.findById(h.keyId))!.lastUsedAt).toEqual(first); // within the window: no write

      h.clock.now = new Date(h.clock.now.getTime() + 120_000);
      await gw(h).get('/v1/models');
      await new Promise((r) => setTimeout(r, 20));
      expect((await h.repos.apiKeys.findById(h.keyId))!.lastUsedAt!.getTime()).toBeGreaterThan(first.getTime());
    } finally {
      await h.close();
    }
  });

  it('a failing lastUsedAt write never breaks the request', async () => {
    const h = await createHarness();
    try {
      h.repos.apiKeys.touchLastUsed = async () => {
        throw new Error('db hiccup');
      };
      const res = await gw(h).post('/v1/chat/completions').send(chatBody());
      expect(res.status).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('puts keyId (never the key) on the request logs', async () => {
    const h = await createHarness();
    try {
      await gw(h).post('/v1/chat/completions').send(chatBody());
      const scoped = (await admin(h).post('/admin/keys').send({ name: 'scoped', allowedModels: ['gpt-4o-mini'] })).body;
      h.logs.length = 0;
      const denied = await request(h.app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${scoped.key}`)
        .send(chatBody({ model: 'gpt-4o' }));
      expect(denied.status).toBe(403);

      const lines = h.logs.map((l) => JSON.parse(l));
      expect(lines.find((l) => l.msg === 'request rejected' && l.code === 'model_not_allowed').keyId).toBe(scoped.id);
      expect(lines.find((l) => l.msg === 'request completed').keyId).toBe(scoped.id);
      expect(h.logs.join('')).not.toContain(scoped.key);
    } finally {
      await h.close();
    }
  });
});

describe('model allow-lists', () => {
  const keyWith = async (h: Awaited<ReturnType<typeof createHarness>>, allowedModels: string[]) => {
    const res = await admin(h).post('/admin/keys').send({ name: 'scoped', allowedModels });
    return `Bearer ${res.body.key}`;
  };

  it('exact entries allow only that model; others get 403 model_not_allowed before any upstream call', async () => {
    const h = await createHarness();
    try {
      const auth = await keyWith(h, ['gpt-4o-mini']);
      expect((await call(h, auth, chatBody({ model: 'gpt-4o-mini' }))).status).toBe(200);
      h.upstream.requests.length = 0;
      const res = await call(h, auth, chatBody({ model: 'gpt-4o' }));
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({ type: 'permission_error', code: 'model_not_allowed' });
      expect(h.upstream.requests).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it('prefix wildcards match by prefix only; "*" matches everything', async () => {
    const h = await createHarness();
    try {
      const auth = await keyWith(h, ['gpt-*']);
      expect((await call(h, auth, chatBody({ model: 'gpt-4o' }))).status).toBe(200);
      expect((await call(h, auth, chatBody({ model: 'gpt-anything-else' }))).status).toBe(200);
      expect((await call(h, auth, chatBody({ model: 'o1-mini' }))).status).toBe(403);
      expect((await call(h, auth, chatBody({ model: 'xgpt-4o' }))).status).toBe(403);
      expect((await call(h, h.bearer, chatBody({ model: 'o1-mini' }))).status).toBe(200); // default key: "*"
    } finally {
      await h.close();
    }
  });

  it('applies to streaming requests as well, with a JSON 403 (not a stream)', async () => {
    const h = await createHarness();
    try {
      const auth = await keyWith(h, ['gpt-4o-mini']);
      const res = await call(h, auth, chatBody({ model: 'gpt-4o', stream: true }));
      expect(res.status).toBe(403);
      expect(res.headers['content-type']).toMatch(/json/);
    } finally {
      await h.close();
    }
  });

  it('is case-sensitive, like upstream model ids', async () => {
    const h = await createHarness();
    try {
      const auth = await keyWith(h, ['gpt-4o-mini']);
      expect((await call(h, auth, chatBody({ model: 'GPT-4O-MINI' }))).status).toBe(403);
    } finally {
      await h.close();
    }
  });

  it('GET /v1/models lists only what the key may use', async () => {
    const h = await createHarness();
    try {
      const only = await request(h.app).get('/v1/models').set('Authorization', await keyWith(h, ['gpt-4o-mini']));
      expect(only.body.data.map((m: any) => m.id)).toEqual(['gpt-4o-mini']);

      const prefix = await request(h.app).get('/v1/models').set('Authorization', await keyWith(h, ['gpt-*']));
      expect(prefix.body.data.map((m: any) => m.id)).toEqual(['gpt-4o-mini', 'gpt-4o']);

      const all = await gw(h).get('/v1/models');
      expect(all.body.data.map((m: any) => m.id)).toEqual(['gpt-4o-mini', 'gpt-4o', 'o1-mini']);

      const none = await request(h.app).get('/v1/models').set('Authorization', await keyWith(h, ['claude-*']));
      expect(none.body).toEqual({ object: 'list', data: [] });
    } finally {
      await h.close();
    }
  });

  it('an invalid request is still rejected as 400 before the allow-list is consulted (no model echo-probing)', async () => {
    const h = await createHarness();
    try {
      const auth = await keyWith(h, ['gpt-4o-mini']);
      const res = await call(h, auth, { model: 'gpt-4o', messages: [] } as any);
      expect(res.status).toBe(400);
    } finally {
      await h.close();
    }
  });
});
