import { createHash } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ADMIN_EMAIL, admin, chatBody, createHarness, gw } from './helpers/harness';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

describe('POST /admin/keys', () => {
  it('creates a key, returns the secret exactly once, and stores only its hash', async () => {
    const h = await createHarness();
    try {
      const res = await admin(h).post('/admin/keys').send({
        name: 'Production app',
        allowedModels: ['gpt-4o-mini', 'o1-*'],
        monthlyBudgetUsd: 25.5,
        rateLimit: { rpm: 60, tpm: 90000 },
      });
      expect(res.status).toBe(201);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.key).toMatch(/^gx-[A-Za-z0-9_-]{43}$/); // 256 bits, base64url
      expect(res.body).toMatchObject({
        name: 'Production app',
        status: 'active',
        allowedModels: ['gpt-4o-mini', 'o1-*'],
        monthlyBudgetUsd: 25.5,
        rateLimit: { rpm: 60, tpm: 90000 },
        lastUsedAt: null,
        rotatedFromId: null,
      });
      expect(res.body.prefix).toBe(res.body.key.slice(0, 10));
      expect(res.body).not.toHaveProperty('keyHash');

      // what is at rest: the hash, the display prefix -- never the key
      const rec = await h.repos.apiKeys.findById(res.body.id);
      expect(rec!.keyHash).toBe(sha256(res.body.key));
      expect(JSON.stringify(rec)).not.toContain(res.body.key);
      expect(JSON.stringify([...h.repos.apiKeys.rows.values()])).not.toContain(res.body.key);
    } finally {
      await h.close();
    }
  });

  it('applies defaults: all models, no budget, no limits', async () => {
    const h = await createHarness();
    try {
      const res = await admin(h).post('/admin/keys').send({ name: 'defaults' });
      expect(res.body).toMatchObject({
        allowedModels: ['*'],
        monthlyBudgetUsd: null,
        rateLimit: { rpm: null, tpm: null },
      });
    } finally {
      await h.close();
    }
  });

  it('generates distinct keys', async () => {
    const h = await createHarness();
    try {
      const keys = new Set<string>();
      for (let i = 0; i < 20; i++) keys.add((await admin(h).post('/admin/keys').send({ name: `k${i}` })).body.key);
      expect(keys.size).toBe(20);
    } finally {
      await h.close();
    }
  });

  it.each([
    ['empty name', { name: '  ' }, 'name'],
    ['missing name', {}, 'name'],
    ['negative budget', { name: 'x', monthlyBudgetUsd: -1 }, 'monthlyBudgetUsd'],
    ['zero rpm', { name: 'x', rateLimit: { rpm: 0 } }, 'rateLimit.rpm'],
    ['non-integer tpm', { name: 'x', rateLimit: { tpm: 1.5 } }, 'rateLimit.tpm'],
    ['empty allow-list', { name: 'x', allowedModels: [] }, 'allowedModels'],
    ['bad pattern', { name: 'x', allowedModels: ['gp*t'] }, 'allowedModels.0'],
    ['mass assignment: status', { name: 'x', status: 'revoked' }, null],
    ['mass assignment: keyHash', { name: 'x', keyHash: 'abc' }, null],
  ])('validates input: %s', async (_n, body, param) => {
    const h = await createHarness();
    try {
      const res = await admin(h).post('/admin/keys').send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.type).toBe('invalid_request_error');
      if (param) expect(res.body.error.param).toBe(param);
    } finally {
      await h.close();
    }
  });

  it('requires a valid admin token', async () => {
    const h = await createHarness();
    try {
      expect((await request(h.app).post('/admin/keys').send({ name: 'x' })).status).toBe(401);
    } finally {
      await h.close();
    }
  });
});

describe('listing, reading and updating keys', () => {
  it('lists newest first and never exposes secrets or hashes', async () => {
    const h = await createHarness();
    try {
      await admin(h).post('/admin/keys').send({ name: 'second' });
      await admin(h).post('/admin/keys').send({ name: 'third' });
      const res = await admin(h).get('/admin/keys');
      expect(res.status).toBe(200);
      expect(res.body.data.map((k: any) => k.name)).toEqual(['third', 'second', 'test-key']);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain('keyHash');
      expect(text).not.toContain(h.key);
      expect(res.body.data.every((k: any) => !('key' in k))).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('PATCH updates only the given fields, and a changed allow-list takes effect immediately', async () => {
    const h = await createHarness();
    try {
      expect((await gw(h).post('/v1/chat/completions').send(chatBody({ model: 'gpt-4o' }))).status).toBe(200);

      const res = await admin(h).patch(`/admin/keys/${h.keyId}`).send({ allowedModels: ['gpt-4o-mini'], rateLimit: { rpm: 5 } });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ name: 'test-key', allowedModels: ['gpt-4o-mini'], rateLimit: { rpm: 5, tpm: null } });

      const blocked = await gw(h).post('/v1/chat/completions').send(chatBody({ model: 'gpt-4o' }));
      expect(blocked.status).toBe(403);
    } finally {
      await h.close();
    }
  });

  it.each([
    ['empty body', {}],
    ['unknown field', { color: 'red' }],
    ['attempt to un-revoke', { status: 'active' }],
    ['attempt to change owner', { userId: 'a'.repeat(24) }],
  ])('PATCH rejects %s', async (_n, body) => {
    const h = await createHarness();
    try {
      const res = await admin(h).patch(`/admin/keys/${h.keyId}`).send(body);
      expect(res.status).toBe(400);
    } finally {
      await h.close();
    }
  });

  it('unknown and malformed ids give the same 404', async () => {
    const h = await createHarness();
    try {
      for (const id of ['a'.repeat(24), 'not-an-id', '12345']) {
        const res = await admin(h).get(`/admin/keys/${id}`);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('api_key_not_found');
      }
    } finally {
      await h.close();
    }
  });
});

describe('ownership isolation', () => {
  it("a user cannot see, change, revoke or rotate someone else's key (404, not 403)", async () => {
    const h = await createHarness({ ALLOW_SIGNUP: 'true' });
    try {
      const other = await request(h.app).post('/admin/auth/signup').send({ email: 'mallory@example.com', password: 'password-123' });
      const mallory = other.body.token;

      expect((await admin(h, mallory).get('/admin/keys')).body.data).toEqual([]);
      for (const [method, path, body] of [
        ['get', `/admin/keys/${h.keyId}`, undefined],
        ['patch', `/admin/keys/${h.keyId}`, { name: 'pwned' }],
        ['post', `/admin/keys/${h.keyId}/revoke`, {}],
        ['post', `/admin/keys/${h.keyId}/rotate`, {}],
      ] as const) {
        const res = await (admin(h, mallory) as any)[method](path).send(body);
        expect(res.status, `${method} ${path}`).toBe(404);
      }

      // ...and the owner's key is untouched and still works
      const rec = await h.repos.apiKeys.findById(h.keyId);
      expect(rec).toMatchObject({ name: 'test-key', status: 'active' });
      expect((await gw(h).get('/v1/models')).status).toBe(200);
    } finally {
      await h.close();
    }
  });
});

describe('revoke', () => {
  it('stops the key working immediately, is idempotent, and keeps the original revokedAt', async () => {
    const h = await createHarness();
    try {
      expect((await gw(h).get('/v1/models')).status).toBe(200);

      const first = await admin(h).post(`/admin/keys/${h.keyId}/revoke`).send({});
      expect(first.status).toBe(200);
      expect(first.body.status).toBe('revoked');
      expect(first.body.revokedAt).toBeTruthy();

      const after = await gw(h).get('/v1/models');
      expect(after.status).toBe(401);
      expect(after.body.error).toMatchObject({ type: 'authentication_error', code: 'api_key_revoked' });

      h.clock.now = new Date(h.clock.now.getTime() + 60_000);
      const second = await admin(h).post(`/admin/keys/${h.keyId}/revoke`).send({});
      expect(second.status).toBe(200);
      expect(second.body.revokedAt).toBe(first.body.revokedAt);
    } finally {
      await h.close();
    }
  });
});

describe('rotate', () => {
  it('issues a new key with the same settings and revokes the old one immediately by default', async () => {
    const h = await createHarness();
    try {
      await admin(h).patch(`/admin/keys/${h.keyId}`).send({ allowedModels: ['gpt-4o-mini'], monthlyBudgetUsd: 10, rateLimit: { rpm: 30 } });

      const res = await admin(h).post(`/admin/keys/${h.keyId}/rotate`).send({});
      expect(res.status).toBe(201);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.key).toMatch(/^gx-/);
      expect(res.body.key).not.toBe(h.key);
      expect(res.body).toMatchObject({
        name: 'test-key',
        allowedModels: ['gpt-4o-mini'],
        monthlyBudgetUsd: 10,
        rateLimit: { rpm: 30, tpm: null },
        rotatedFromId: h.keyId,
        status: 'active',
      });

      expect((await gw(h).get('/v1/models')).status).toBe(401); // old key dead
      const viaNew = await request(h.app).get('/v1/models').set('Authorization', `Bearer ${res.body.key}`);
      expect(viaNew.status).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('with a grace period both keys work, then the old one expires', async () => {
    const h = await createHarness();
    try {
      const res = await admin(h).post(`/admin/keys/${h.keyId}/rotate`).send({ gracePeriodSeconds: 3600 });
      expect(res.status).toBe(201);

      expect((await gw(h).get('/v1/models')).status).toBe(200); // old key still works
      const listed = (await admin(h).get('/admin/keys')).body.data;
      expect(listed.find((k: any) => k.id === h.keyId)).toMatchObject({ status: 'active' });
      expect(listed.find((k: any) => k.id === h.keyId).expiresAt).toBeTruthy();

      h.clock.now = new Date(h.clock.now.getTime() + 3600_000 + 1000); // an hour and a second later
      const old = await gw(h).get('/v1/models');
      expect(old.status).toBe(401);
      expect(old.body.error.code).toBe('api_key_expired');
      expect((await admin(h).get('/admin/keys')).body.data.find((k: any) => k.id === h.keyId).status).toBe('expired');
      expect((await request(h.app).get('/v1/models').set('Authorization', `Bearer ${res.body.key}`)).status).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('cannot rotate a revoked or expired key (409), and validates the grace period', async () => {
    const h = await createHarness();
    try {
      await admin(h).post(`/admin/keys/${h.keyId}/revoke`).send({});
      const res = await admin(h).post(`/admin/keys/${h.keyId}/rotate`).send({});
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('key_not_active');
      expect(await h.repos.apiKeys.listByUser(h.adminId)).toHaveLength(1); // no stray key was created

      const fresh = await admin(h).post('/admin/keys').send({ name: 'x' });
      expect((await admin(h).post(`/admin/keys/${fresh.body.id}/rotate`).send({ gracePeriodSeconds: -5 })).status).toBe(400);
      expect((await admin(h).post(`/admin/keys/${fresh.body.id}/rotate`).send({ gracePeriodSeconds: 99999999 })).status).toBe(400);
    } finally {
      await h.close();
    }
  });
});

describe('admin routes do not leak the account list or other users', () => {
  it('there is no endpoint that returns other users', async () => {
    const h = await createHarness();
    try {
      expect((await admin(h).get('/admin/users')).status).toBe(404);
    } finally {
      await h.close();
    }
  });
  void ADMIN_EMAIL;
});
