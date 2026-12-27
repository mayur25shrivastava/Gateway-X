import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ADMIN_EMAIL, ADMIN_PASSWORD, JWT_SECRET, admin, createHarness } from './helpers/harness';

const signup = (h: { app: any }, email: string, password = 'password-123') =>
  request(h.app).post('/admin/auth/signup').send({ email, password });

describe('POST /admin/auth/signup', () => {
  it('the first account becomes admin and gets a token', async () => {
    const h = await createHarness({}, {}, { skipBootstrap: true });
    try {
      const res = await signup(h, 'First@Example.com');
      expect(res.status).toBe(201);
      expect(res.body.user).toMatchObject({ email: 'first@example.com', role: 'admin' }); // email normalised
      expect(res.body.tokenType).toBe('Bearer');
      expect(res.body.expiresInSeconds).toBe(8 * 3600);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|scrypt/);
    } finally {
      await h.close();
    }
  });

  it('later signups are refused unless ALLOW_SIGNUP=true', async () => {
    const h = await createHarness();
    try {
      const res = await signup(h, 'second@example.com');
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({ type: 'permission_error', code: 'signup_disabled' });
      expect(await h.repos.users.count()).toBe(1);
    } finally {
      await h.close();
    }
  });

  it('with ALLOW_SIGNUP=true later accounts are plain members', async () => {
    const h = await createHarness({ ALLOW_SIGNUP: 'true' });
    try {
      const res = await signup(h, 'second@example.com');
      expect(res.status).toBe(201);
      expect(res.body.user.role).toBe('member');
    } finally {
      await h.close();
    }
  });

  it('rejects a duplicate email (case-insensitively) with 409', async () => {
    const h = await createHarness({ ALLOW_SIGNUP: 'true' });
    try {
      const res = await signup(h, ADMIN_EMAIL.toUpperCase());
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('email_taken');
    } finally {
      await h.close();
    }
  });

  it.each([
    ['short password', { email: 'a@b.co', password: 'short' }, 'password'],
    ['huge password', { email: 'a@b.co', password: 'x'.repeat(500) }, 'password'],
    ['bad email', { email: 'not-an-email', password: 'password-123' }, 'email'],
    ['missing fields', {}, 'email'],
  ])('validates input: %s', async (_n, body, param) => {
    const h = await createHarness({ ALLOW_SIGNUP: 'true' });
    try {
      const res = await request(h.app).post('/admin/auth/signup').send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ type: 'invalid_request_error', param });
    } finally {
      await h.close();
    }
  });

  it('stores a salted scrypt hash, never the password', async () => {
    const h = await createHarness();
    try {
      const user = await h.repos.users.findByEmail(ADMIN_EMAIL);
      expect(user!.passwordHash).toMatch(/^scrypt\$32768\$8\$1\$/);
      expect(user!.passwordHash).not.toContain(ADMIN_PASSWORD);
      // two users with the same password get different hashes (random salt)
      const h2 = await createHarness();
      const other = await h2.repos.users.findByEmail(ADMIN_EMAIL);
      expect(other!.passwordHash).not.toBe(user!.passwordHash);
      await h2.close();
    } finally {
      await h.close();
    }
  });
});

describe('POST /admin/auth/login', () => {
  it('returns a token for valid credentials (case-insensitive email)', async () => {
    const h = await createHarness();
    try {
      const res = await request(h.app).post('/admin/auth/login').send({ email: 'ADMIN@example.com', password: ADMIN_PASSWORD });
      expect(res.status).toBe(200);
      expect(res.body.token).toBeTruthy();
      expect(res.body.user.email).toBe(ADMIN_EMAIL);
    } finally {
      await h.close();
    }
  });

  it('gives the same 401 for a wrong password and an unknown email (no user enumeration)', async () => {
    const h = await createHarness();
    try {
      const wrongPw = await request(h.app).post('/admin/auth/login').send({ email: ADMIN_EMAIL, password: 'wrong-password' });
      const noUser = await request(h.app).post('/admin/auth/login').send({ email: 'ghost@example.com', password: 'whatever-123' });
      expect(wrongPw.status).toBe(401);
      expect(noUser.status).toBe(401);
      expect(noUser.body).toEqual(wrongPw.body);
      expect(wrongPw.body.error).toMatchObject({ type: 'authentication_error', code: 'invalid_credentials' });
    } finally {
      await h.close();
    }
  });

  it('does a password verification even for unknown emails (timing parity)', async () => {
    const h = await createHarness();
    try {
      await request(h.app).post('/admin/auth/login').send({ email: ADMIN_EMAIL, password: 'wrong-password' }); // warm up
      const time = async (email: string) => {
        const t = process.hrtime.bigint();
        await request(h.app).post('/admin/auth/login').send({ email, password: 'wrong-password' });
        return Number(process.hrtime.bigint() - t) / 1e6;
      };
      const known = await time(ADMIN_EMAIL);
      const unknown = await time('ghost@example.com');
      // scrypt dominates: an unknown email must not return meaningfully faster than a known one.
      expect(unknown).toBeGreaterThan(known * 0.4);
    } finally {
      await h.close();
    }
  });
});

describe('JWT handling on /admin', () => {
  it('GET /admin/auth/me returns the caller (no secrets)', async () => {
    const h = await createHarness();
    try {
      const res = await admin(h).get('/admin/auth/me');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ email: ADMIN_EMAIL, role: 'admin' });
      expect(res.body).not.toHaveProperty('passwordHash');
    } finally {
      await h.close();
    }
  });

  it('rejects missing, malformed, wrongly-signed, alg=none and expired tokens', async () => {
    const h = await createHarness();
    try {
      const sub = h.adminId;
      const forged = jwt.sign({ role: 'admin' }, 'a-different-secret-0123456789abcdef0123', { algorithm: 'HS256', issuer: 'gatewayx', subject: sub });
      const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub, iss: 'gatewayx' })).toString('base64url')}.`;
      const expired = jwt.sign({ role: 'admin' }, JWT_SECRET, { algorithm: 'HS256', issuer: 'gatewayx', subject: sub, expiresIn: -10 });
      const wrongIssuer = jwt.sign({ role: 'admin' }, JWT_SECRET, { algorithm: 'HS256', issuer: 'someone-else', subject: sub });
      const ghost = jwt.sign({ role: 'admin' }, JWT_SECRET, { algorithm: 'HS256', issuer: 'gatewayx', subject: 'a'.repeat(24) });

      const noHeader = await request(h.app).get('/admin/auth/me');
      expect(noHeader.status).toBe(401);
      expect(noHeader.body.error.code).toBe('missing_token');

      for (const bad of ['garbage', forged, none, wrongIssuer, ghost]) {
        const res = await admin(h, bad).get('/admin/auth/me');
        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe('invalid_token');
      }
      const exp = await admin(h, expired).get('/admin/auth/me');
      expect(exp.status).toBe(401);
      expect(exp.body.error.code).toBe('token_expired');
    } finally {
      await h.close();
    }
  });

  it('a gateway API key is not accepted as an admin token, and vice versa', async () => {
    const h = await createHarness();
    try {
      expect((await admin(h, h.key).get('/admin/keys')).status).toBe(401);
      const res = await request(h.app).get('/v1/models').set('Authorization', `Bearer ${h.adminToken}`);
      expect(res.status).toBe(401);
    } finally {
      await h.close();
    }
  });
});
