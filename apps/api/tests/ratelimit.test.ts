import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../src/observability/logger';
import { rateLimitHeaders, RateLimiter } from '../src/services/ratelimit.service';
import { BudgetService, monthOf } from '../src/services/budget.service';
import type { ApiKeyRecord } from '../src/repositories/types';
import { MemoryUsageRepository } from './helpers/memoryRepos';

/** All of these run against a REAL Redis: the limiter is Lua executed inside Redis. */
const URL = process.env.REDIS_TEST_URL!;
const logs: string[] = [];
const log = createLogger({ level: 'info' }, new Writable({ write: (c, _e, cb) => (logs.push(String(c)), cb()) }));

const clients: Redis[] = [];
const newClient = (opts = {}) => {
  const c = new Redis(URL, { maxRetriesPerRequest: 1, ...opts });
  c.on('error', () => undefined);
  clients.push(c);
  return c;
};
/** A client whose Redis is truly unreachable (nothing listens on port 1). */
const deadClient = () => {
  const c = new Redis('redis://127.0.0.1:1', { maxRetriesPerRequest: 0, enableOfflineQueue: false, retryStrategy: () => null, lazyConnect: true });
  c.on('error', () => undefined);
  clients.push(c);
  return c;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const keyId = () => randomUUID().replace(/-/g, '').slice(0, 24);

let redis: Redis;
beforeAll(() => {
  redis = newClient();
});
afterAll(() => clients.forEach((c) => c.disconnect()));

const limiter = (over: Partial<ConstructorParameters<typeof RateLimiter>[1]> = {}, client = redis) =>
  new RateLimiter(client, { prefix: `t:${randomUUID()}`, windowMs: 60_000, failMode: 'open', log, ...over });

const catchErr = async (p: Promise<unknown>) => p.then(() => null, (e) => e as { status: number; code: string; type: string; message: string; headers: Record<string, string> });

describe('requests per minute', () => {
  it('admits exactly `rpm` requests, then rejects with 429 + Retry-After', async () => {
    const rl = limiter();
    const k = keyId();
    for (let i = 0; i < 3; i++) expect(await rl.admit(k, { rpm: 3, tpm: null }, 10)).not.toBeNull();
    const err = await catchErr(rl.admit(k, { rpm: 3, tpm: null }, 10));
    expect(err).toMatchObject({ status: 429, type: 'rate_limit_error', code: 'rate_limit_requests' });
    expect(Number(err!.headers['Retry-After'])).toBeGreaterThanOrEqual(1);
    expect(Number(err!.headers['Retry-After'])).toBeLessThanOrEqual(60);
  });

  it('reports remaining capacity and reset time', async () => {
    const rl = limiter();
    const k = keyId();
    const a = await rl.admit(k, { rpm: 5, tpm: null }, 10);
    expect(a!.requests).toMatchObject({ limit: 5, remaining: 4 });
    expect(a!.requests!.resetMs).toBeGreaterThan(59_000);
    const b = await rl.admit(k, { rpm: 5, tpm: null }, 10);
    expect(b!.requests!.remaining).toBe(3);
    expect(b!.tokens).toBeNull();
  });

  it('is ATOMIC: 100 concurrent requests against rpm=10 admit exactly 10', async () => {
    const rl = limiter();
    const k = keyId();
    const results = await Promise.all(Array.from({ length: 100 }, () => catchErr(rl.admit(k, { rpm: 10, tpm: null }, 1))));
    expect(results.filter((r) => r === null || !(r as any).status)).toHaveLength(10);
    expect(results.filter((r) => (r as any)?.status === 429)).toHaveLength(90);
  });

  it('is atomic across SEPARATE gateway instances (separate Redis connections) sharing one window', async () => {
    const prefix = `t:${randomUUID()}`;
    const instances = Array.from({ length: 5 }, () => limiter({ prefix }, newClient()));
    const k = keyId();
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) => catchErr(instances[i % 5]!.admit(k, { rpm: 25, tpm: null }, 1))),
    );
    expect(results.filter((r) => (r as any)?.status === 429)).toHaveLength(75);
  });

  it('is a SLIDING window: capacity returns as individual requests age out (not all at once)', async () => {
    const rl = limiter({ windowMs: 1000 });
    const k = keyId();
    await rl.admit(k, { rpm: 2, tpm: null }, 1); // t=0
    await sleep(600);
    await rl.admit(k, { rpm: 2, tpm: null }, 1); // t=0.6
    expect(await catchErr(rl.admit(k, { rpm: 2, tpm: null }, 1))).toMatchObject({ status: 429 });
    await sleep(500); // t=1.1: the first request aged out, the second has not
    expect(await rl.admit(k, { rpm: 2, tpm: null }, 1)).not.toBeNull(); // one slot is free
    expect(await catchErr(rl.admit(k, { rpm: 2, tpm: null }, 1))).toMatchObject({ status: 429 }); // and only one
  });

  it('keys are isolated from each other', async () => {
    const rl = limiter();
    const [a, b] = [keyId(), keyId()];
    await rl.admit(a, { rpm: 1, tpm: null }, 1);
    expect(await catchErr(rl.admit(a, { rpm: 1, tpm: null }, 1))).toMatchObject({ status: 429 });
    expect(await rl.admit(b, { rpm: 1, tpm: null }, 1)).not.toBeNull();
  });

  it('retry-after tells the truth: waiting that long really does get you in', async () => {
    const rl = limiter({ windowMs: 1200 });
    const k = keyId();
    await rl.admit(k, { rpm: 1, tpm: null }, 1);
    const err = await catchErr(rl.admit(k, { rpm: 1, tpm: null }, 1));
    expect(err!.headers['Retry-After']).toBe('2'); // ceil(<=1.2s), min 1
    await sleep(1250);
    expect(await rl.admit(k, { rpm: 1, tpm: null }, 1)).not.toBeNull();
  });
});

describe('tokens per minute', () => {
  const lim = { rpm: null, tpm: 1000 };

  it('reserves tokens and rejects when the window would overflow', async () => {
    const rl = limiter();
    const k = keyId();
    const a = await rl.admit(k, lim, 400);
    expect(a!.tokens).toMatchObject({ limit: 1000, remaining: 600 });
    await rl.admit(k, lim, 400);
    const err = await catchErr(rl.admit(k, lim, 400)); // 1200 > 1000
    expect(err).toMatchObject({ status: 429, code: 'rate_limit_tokens' });
    expect(await rl.admit(k, lim, 200)).not.toBeNull(); // but a smaller request still fits (exactly 1000)
  });

  it('a request that can NEVER fit the limit is a 400, not a retryable 429', async () => {
    const rl = limiter();
    const err = await catchErr(rl.admit(keyId(), lim, 1001));
    expect(err).toMatchObject({ status: 400, type: 'invalid_request_error', code: 'request_exceeds_tpm_limit' });
    expect(err!.headers['Retry-After']).toBeUndefined();
  });

  it('is ATOMIC: 50 concurrent reservations of 100 against tpm=1000 admit exactly 10', async () => {
    const rl = limiter();
    const k = keyId();
    const results = await Promise.all(Array.from({ length: 50 }, () => catchErr(rl.admit(k, lim, 100))));
    expect(results.filter((r) => (r as any)?.status === 429)).toHaveLength(40);
  });

  it('retry-after waits only until ENOUGH tokens have aged out', async () => {
    const rl = limiter({ windowMs: 2000 });
    const k = keyId();
    await rl.admit(k, lim, 300); // t=0
    await sleep(900);
    await rl.admit(k, lim, 600); // t=0.9   (900 used)
    // needs 500 free: freeing the first 300 is not enough (only 400 free); must wait for the 600 too
    const err = await catchErr(rl.admit(k, lim, 500));
    expect(err!.code).toBe('rate_limit_tokens');
    // the 600 expires at ~t=2.9s, i.e. ~2s from now
    expect(Number(err!.headers['Retry-After'])).toBe(2);
    // a 100-token request only needs the first 300 to leave: allowed now (900+100 = 1000)
    expect(await rl.admit(k, lim, 100)).not.toBeNull();
  });

  it('settle() corrects the reservation to the real usage', async () => {
    const rl = limiter();
    const k = keyId();
    const a = await rl.admit(k, lim, 900);
    expect(await catchErr(rl.admit(k, lim, 500))).toMatchObject({ status: 429 });
    await rl.settle(a, 100); // the response actually used 100
    const b = await rl.admit(k, lim, 500);
    expect(b!.tokens!.remaining).toBe(400); // 100 + 500 used
  });

  it('settle(0) releases the reservation completely (failed upstream call)', async () => {
    const rl = limiter();
    const k = keyId();
    const a = await rl.admit(k, lim, 1000);
    await rl.settle(a, 0);
    expect((await rl.admit(k, lim, 1000))!.tokens!.remaining).toBe(0); // fits again
  });

  it('settle() can also correct UPWARDS (the model produced more than estimated)', async () => {
    const rl = limiter();
    const k = keyId();
    const a = await rl.admit(k, lim, 100);
    await rl.settle(a, 950);
    expect(await catchErr(rl.admit(k, lim, 100))).toMatchObject({ status: 429 });
  });

  it('settle() is idempotent and never resurrects an entry that already left the window', async () => {
    const rl = limiter({ windowMs: 500 });
    const k = keyId();
    const a = await rl.admit(k, lim, 800);
    await rl.settle(a, 100);
    await rl.settle(a, 999); // second settle: member no longer exists -> no-op
    expect((await rl.admit(k, lim, 100))!.tokens!.remaining).toBe(800);

    // An entry that has aged out of the window (but has not been pruned yet: pruning happens on the
    // next admit) keeps its ORIGINAL timestamp when settled, so it can never count against the window.
    const k2 = keyId();
    const b = await rl.admit(k2, lim, 800);
    await sleep(600);
    await rl.settle(b, 900);
    expect((await rl.admit(k2, lim, 1000))!.tokens!.remaining).toBe(0); // full capacity available
  });

  it('rpm and tpm are enforced together, and a rejection by one reserves nothing in the other', async () => {
    const rl = limiter();
    const k = keyId();
    await rl.admit(k, { rpm: 1, tpm: 1000 }, 100);
    const err = await catchErr(rl.admit(k, { rpm: 1, tpm: 1000 }, 100));
    expect(err!.code).toBe('rate_limit_requests');
    // the rejected request must not have consumed token budget: only 100 is in the token window
    const k2 = keyId();
    await rl.admit(k2, { rpm: 5, tpm: 1000 }, 100);
    await catchErr(rl.admit(k2, { rpm: 5, tpm: 150 }, 100)); // rejected on tokens (100 + 100 > 150)
    expect((await rl.admit(k2, { rpm: 5, tpm: 1000 }, 100))!.requests!.remaining).toBe(3); // only 2 admitted so far + this
  });
});

describe('no limits / Redis down', () => {
  it('keys without limits never touch Redis', async () => {
    const rl = limiter({ failMode: 'closed' }, deadClient());
    expect(await rl.admit(keyId(), { rpm: null, tpm: null }, 100)).toBeNull(); // would throw if it tried
  });

  it('fail-OPEN: admits (without a reservation) and logs loudly', async () => {
    logs.length = 0;
    const rl = limiter({ failMode: 'open' }, deadClient());
    expect(await rl.admit(keyId(), { rpm: 1, tpm: null }, 1)).toBeNull();
    expect(logs.join('')).toContain('rate limiter unavailable');
    await expect(rl.settle(null, 5)).resolves.toBeUndefined(); // nothing to settle
  });

  it('fail-CLOSED: refuses with 503 rate_limiter_unavailable + Retry-After', async () => {
    const rl = limiter({ failMode: 'closed' }, deadClient());
    const err = await catchErr(rl.admit(keyId(), { rpm: 1, tpm: null }, 1));
    expect(err).toMatchObject({ status: 503, type: 'api_error', code: 'rate_limiter_unavailable' });
    expect(err!.headers['Retry-After']).toBe('5');
  });
});

describe('rateLimitHeaders', () => {
  it('uses OpenAI-style names, only for the dimensions that are limited', async () => {
    const rl = limiter();
    const a = await rl.admit(keyId(), { rpm: 10, tpm: 1000 }, 100);
    const h = rateLimitHeaders(a);
    expect(h).toMatchObject({
      'x-ratelimit-limit-requests': '10',
      'x-ratelimit-remaining-requests': '9',
      'x-ratelimit-limit-tokens': '1000',
      'x-ratelimit-remaining-tokens': '900',
    });
    expect(h['x-ratelimit-reset-requests']).toMatch(/^\d+s$/);
    expect(rateLimitHeaders(await rl.admit(keyId(), { rpm: 10, tpm: null }, 1))).not.toHaveProperty('x-ratelimit-limit-tokens');
    expect(rateLimitHeaders(null)).toEqual({});
  });
});

describe('BudgetService (Redis mirror + MongoDB-backed rebuild)', () => {
  const NOW = new Date('2026-12-15T12:00:00Z');
  const keyRec = (over: Partial<ApiKeyRecord> = {}): ApiKeyRecord => ({
    id: keyId(), userId: keyId(), name: 'k', prefix: 'gx-xxxxxxx', keyHash: 'h', status: 'active', allowedModels: ['*'],
    monthlyBudgetUsd: 1, rateLimit: { rpm: null, tpm: null }, cacheMode: 'exact', guardrails: { pii: null, injection: null, maxOutputTokens: null }, lastUsedAt: null, expiresAt: null, rotatedFromId: null,
    createdAt: new Date(), revokedAt: null, ...over,
  });
  const mk = (failMode: 'open' | 'closed' = 'open', client = redis) => {
    const usage = new MemoryUsageRepository();
    return { usage, budget: new BudgetService(client, usage, { prefix: `t:${randomUUID()}`, failMode, log }) };
  };
  const seedSpend = (usage: MemoryUsageRepository, k: ApiKeyRecord, micros: number, day = '2026-12-10') =>
    usage.record({
      requestId: 'r', apiKeyId: k.id, userId: k.userId, provider: 'openai', model: 'm', upstreamModel: null, attempts: 1, cacheStatus: null, stream: false, status: 200,
      outcome: 'ok', errorCode: null, latencyMs: 1, ttfbMs: null, inputTokens: 1, outputTokens: 1, usageSource: 'provider',
      costMicros: micros, createdAt: new Date(`${day}T10:00:00Z`),
    });

  it('monthOf is the UTC month', () => {
    expect(monthOf(new Date('2026-12-31T23:59:59Z'))).toBe('202612');
    expect(monthOf(new Date('2027-01-01T00:00:00Z'))).toBe('202701');
  });

  it('a key without a budget is never checked (and never touches Redis)', async () => {
    const { budget } = mk('closed', deadClient());
    await expect(budget.assertWithin(keyRec({ monthlyBudgetUsd: null }), NOW)).resolves.toBeUndefined();
  });

  it('passes under the budget, blocks at and over it with 429 insufficient_quota', async () => {
    const { budget } = mk();
    const k = keyRec({ monthlyBudgetUsd: 1 }); // 1,000,000 micros
    await budget.assertWithin(k, NOW); // seeds the mirror at 0
    await budget.charge(k.id, 999_999, NOW);
    await expect(budget.assertWithin(k, NOW)).resolves.toBeUndefined();
    await budget.charge(k.id, 1, NOW); // exactly at the limit
    const err = await catchErr(budget.assertWithin(k, NOW));
    expect(err).toMatchObject({ status: 429, type: 'insufficient_quota', code: 'budget_exceeded' });
    expect(err!.message).toContain('$1.00');
  });

  it('a budget of $0 blocks immediately', async () => {
    const { budget } = mk();
    expect(await catchErr(budget.assertWithin(keyRec({ monthlyBudgetUsd: 0 }), NOW))).toMatchObject({ code: 'budget_exceeded' });
  });

  it('rebuilds the counter from MongoDB-backed rollups when Redis has no mirror (restart / new month)', async () => {
    const { budget, usage } = mk();
    const k = keyRec({ monthlyBudgetUsd: 1 });
    await seedSpend(usage, k, 1_500_000); // already over, recorded in the database
    expect(await catchErr(budget.assertWithin(k, NOW))).toMatchObject({ code: 'budget_exceeded' });
    expect(await budget.spentMicros(k.id, NOW)).toBe(1_500_000);
  });

  it('charge() does not invent a counter when none exists (the next read rebuilds it from the database)', async () => {
    const { budget, usage } = mk();
    const k = keyRec();
    await budget.charge(k.id, 400_000, NOW); // no mirror yet: no-op
    await seedSpend(usage, k, 400_000); // the rollup (written first in production) has it
    expect(await budget.spentMicros(k.id, NOW)).toBe(400_000); // counted exactly once
  });

  it('concurrent cold reads agree on one seed value (SET NX)', async () => {
    const { budget, usage } = mk();
    const k = keyRec();
    await seedSpend(usage, k, 250_000);
    const values = await Promise.all(Array.from({ length: 30 }, () => budget.spentMicros(k.id, NOW)));
    expect(new Set(values)).toEqual(new Set([250_000]));
  });

  it('spend resets at the start of the next UTC month', async () => {
    const { budget, usage } = mk();
    const k = keyRec({ monthlyBudgetUsd: 1 });
    await seedSpend(usage, k, 2_000_000, '2026-12-10');
    expect(await catchErr(budget.assertWithin(k, new Date('2026-12-31T23:59:59Z')))).toMatchObject({ code: 'budget_exceeded' });
    await expect(budget.assertWithin(k, new Date('2027-01-01T00:00:00Z'))).resolves.toBeUndefined();
  });

  it('concurrent charges are summed exactly (integer micro-USD, no float drift)', async () => {
    const { budget } = mk();
    const k = keyRec({ monthlyBudgetUsd: 1000 });
    await budget.assertWithin(k, NOW);
    await Promise.all(Array.from({ length: 1000 }, () => budget.charge(k.id, 7, NOW)));
    expect(await budget.spentMicros(k.id, NOW)).toBe(7000);
  });

  it('fail-open lets the request through when Redis is down; fail-closed refuses with 503', async () => {
    await expect(mk('open', deadClient()).budget.assertWithin(keyRec(), NOW)).resolves.toBeUndefined();
    const err = await catchErr(mk('closed', deadClient()).budget.assertWithin(keyRec(), NOW));
    expect(err).toMatchObject({ status: 503, code: 'rate_limiter_unavailable' });
    expect(err!.headers['Retry-After']).toBe('5');
  });

  it('charge() never throws even if Redis is down (money was already spent)', async () => {
    await expect(mk('open', deadClient()).budget.charge(keyId(), 100, NOW)).resolves.toBeUndefined();
  });
});
