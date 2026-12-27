import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { admin, chatBody, createHarness, makeKey, setPrice, type Harness } from './helpers/harness';
import { monthOf } from '../src/services/budget.service';

const post = (h: Harness, bearer: string, body: Record<string, unknown> = chatBody()) =>
  request(h.app).post('/v1/chat/completions').set('Authorization', bearer).send(body);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const upstreamCalls = (h: Harness) => h.upstream.requests.length;

describe('requests per minute (HTTP)', () => {
  it('serves rpm requests, then 429 with Retry-After and an OpenAI-style error; the provider is not called', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { rpm: 3 } });
      for (let i = 0; i < 3; i++) expect((await post(h, k.bearer)).status).toBe(200);
      const before = upstreamCalls(h);

      const res = await post(h, k.bearer);
      expect(res.status).toBe(429);
      expect(res.body.error).toMatchObject({ type: 'rate_limit_error', code: 'rate_limit_requests', param: null });
      expect(res.body.error.message).toContain('3 requests per minute');
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(upstreamCalls(h)).toBe(before); // rejected before any provider call
    } finally {
      await h.close();
    }
  });

  it('exposes OpenAI-style x-ratelimit-* headers on every admitted response', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { rpm: 10, tpm: 100000 } });
      const a = await post(h, k.bearer);
      expect(a.headers['x-ratelimit-limit-requests']).toBe('10');
      expect(a.headers['x-ratelimit-remaining-requests']).toBe('9');
      expect(a.headers['x-ratelimit-limit-tokens']).toBe('100000');
      expect(a.headers['x-ratelimit-reset-requests']).toMatch(/^\d+s$/);
      expect((await post(h, k.bearer)).headers['x-ratelimit-remaining-requests']).toBe('8');

      const noLimits = await post(h, h.bearer);
      expect(noLimits.headers['x-ratelimit-limit-requests']).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it('is exact under concurrency: 40 simultaneous requests against rpm=10 -> exactly 10 served, 30 rejected', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { rpm: 10 } });
      const results = await Promise.all(Array.from({ length: 40 }, () => post(h, k.bearer)));
      expect(results.filter((r) => r.status === 200)).toHaveLength(10);
      expect(results.filter((r) => r.status === 429)).toHaveLength(30);
      expect(h.upstream.requests.filter((r) => r.body?.model === 'gpt-4o-mini')).toHaveLength(10); // only admitted ones hit the provider
    } finally {
      await h.close();
    }
  });

  it('limits are per key', async () => {
    const h = await createHarness();
    try {
      const [a, b] = [await makeKey(h, { rateLimit: { rpm: 1 } }), await makeKey(h, { rateLimit: { rpm: 1 } })];
      expect((await post(h, a.bearer)).status).toBe(200);
      expect((await post(h, a.bearer)).status).toBe(429);
      expect((await post(h, b.bearer)).status).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('a limit changed through PATCH applies on the next request', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { rpm: 1 } });
      await post(h, k.bearer);
      expect((await post(h, k.bearer)).status).toBe(429);
      await admin(h).patch(`/admin/keys/${k.id}`).send({ rateLimit: { rpm: 5 } });
      expect((await post(h, k.bearer)).status).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('capacity returns once the window has passed', async () => {
    const h = await createHarness({}, {}, { windowMs: 1500 });
    try {
      const k = await makeKey(h, { rateLimit: { rpm: 1 } });
      expect((await post(h, k.bearer)).status).toBe(200);
      expect((await post(h, k.bearer)).status).toBe(429);
      await sleep(1600);
      expect((await post(h, k.bearer)).status).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('streaming requests get a JSON 429 (never a half-open stream)', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { rpm: 1 } });
      await post(h, k.bearer);
      const res = await post(h, k.bearer, chatBody({ stream: true }));
      expect(res.status).toBe(429);
      expect(res.headers['content-type']).toMatch(/json/);
    } finally {
      await h.close();
    }
  });

  it('rejections are recorded (outcome rate_limited, status 429, free) for the log explorer', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { rpm: 1 } });
      await post(h, k.bearer);
      await post(h, k.bearer);
      await h.drain();
      expect(h.repos.usage.logs.map((l) => l.outcome)).toEqual(['ok', 'rate_limited']);
      expect(h.repos.usage.logs[1]).toMatchObject({ status: 429, errorCode: 'rate_limit_requests', inputTokens: 0, outputTokens: 0, costMicros: 0, provider: null });
      expect((await admin(h).get('/admin/logs?outcome=rate_limited')).body.data).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it('keys with no limits and no budget cost zero Redis traffic', async () => {
    const h = await createHarness();
    try {
      for (let i = 0; i < 3; i++) await post(h, h.bearer);
      await h.drain();
      expect(await h.redis.keys(`${h.redisPrefix}:*`)).toEqual([]);
    } finally {
      await h.close();
    }
  });
});

describe('tokens per minute (HTTP)', () => {
  it('reserves prompt + max_tokens, then settles to the provider-reported usage', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { tpm: 1000 } });
      // each request reserves ~408 but actually uses 600 (provider-reported)
      expect((await post(h, k.bearer, chatBody({ model: 'usage-300-300', max_tokens: 400 }))).status).toBe(200);
      const res = await post(h, k.bearer, chatBody({ model: 'usage-300-300', max_tokens: 400 })); // 600 used + 408 > 1000
      expect(res.status).toBe(429);
      expect(res.body.error).toMatchObject({ type: 'rate_limit_error', code: 'rate_limit_tokens' });
      expect(res.body.error.message).toContain('1000 tokens per minute');
    } finally {
      await h.close();
    }
  });

  it('an over-reservation is corrected down: a small real response does not lock the key out', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { tpm: 1000 } });
      // reserves 908 each, uses 7: unsettled, the second call (1816 > 1000) would be rejected
      expect((await post(h, k.bearer, chatBody({ max_tokens: 900 }))).status).toBe(200);
      expect((await post(h, k.bearer, chatBody({ max_tokens: 900 }))).status).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('streaming settles too (usage arrives in the final chunk)', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { tpm: 1000 } });
      expect((await post(h, k.bearer, chatBody({ model: 'usage-300-300', max_tokens: 400, stream: true }))).status).toBe(200);
      expect((await post(h, k.bearer, chatBody({ model: 'usage-300-300', max_tokens: 400, stream: true }))).status).toBe(429);
    } finally {
      await h.close();
    }
  });

  it('a failed upstream call gives its reserved tokens back', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { tpm: 1000 } });
      expect((await post(h, k.bearer, chatBody({ model: 'err-500', max_tokens: 900 }))).status).toBe(502);
      expect((await post(h, k.bearer, chatBody({ max_tokens: 900 }))).status).toBe(200); // not 429
    } finally {
      await h.close();
    }
  });

  it('a request that can never fit gets a 400 (not a retryable 429) and never reaches the provider', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { tpm: 1000 } });
      const res = await post(h, k.bearer, chatBody({ max_tokens: 5000 }));
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ type: 'invalid_request_error', param: 'max_tokens', code: 'request_exceeds_tpm_limit' });
      expect(res.headers['retry-after']).toBeUndefined();
      expect(upstreamCalls(h)).toBe(0);
    } finally {
      await h.close();
    }
  });

  it('without max_tokens, the configured default output estimate is reserved', async () => {
    const h = await createHarness({ DEFAULT_OUTPUT_TOKENS_ESTIMATE: '100' });
    try {
      const k = await makeKey(h, { rateLimit: { tpm: 100 } });
      expect((await post(h, k.bearer)).status).toBe(400); // 8 prompt + 100 default output = 108 > 100
    } finally {
      await h.close();
    }
  });

  it('n > 1 multiplies the reserved output', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { tpm: 500 } });
      expect((await post(h, k.bearer, chatBody({ max_tokens: 100, n: 5 }))).status).toBe(400); // 8 + 5*100 > 500
      expect((await post(h, k.bearer, chatBody({ max_tokens: 100, n: 4 }))).status).toBe(200); // 8 + 400 <= 500
    } finally {
      await h.close();
    }
  });
});

describe('monthly budgets (HTTP)', () => {
  const PRICE = ['usage-1000-500', 0.15, 0.6] as const; // 450 micro-USD per request

  it('blocks with 429 insufficient_quota once spend reaches the budget (checked before, charged after)', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, ...PRICE);
      const k = await makeKey(h, { monthlyBudgetUsd: 0.001 }); // 1000 micro-USD
      const model = 'usage-1000-500';

      // spend: 0 -> 450 -> 900 -> 1350. The third request starts at 900 < 1000, so it is allowed and
      // overshoots: this is the documented "check before, charge after" behaviour.
      for (let i = 0; i < 3; i++) {
        expect((await post(h, k.bearer, chatBody({ model }))).status).toBe(200);
        await h.drain();
      }
      const before = upstreamCalls(h);
      const res = await post(h, k.bearer, chatBody({ model }));
      expect(res.status).toBe(429);
      expect(res.body.error).toMatchObject({ type: 'insufficient_quota', code: 'budget_exceeded' });
      expect(res.body.error.message).toContain('$0.00');
      expect(upstreamCalls(h)).toBe(before);

      await h.drain();
      expect(h.repos.usage.logs.at(-1)).toMatchObject({ outcome: 'over_budget', status: 429, costMicros: 0 });
    } finally {
      await h.close();
    }
  });

  it('streaming over budget gets a JSON 429', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, ...PRICE);
      const k = await makeKey(h, { monthlyBudgetUsd: 0.0004 });
      await post(h, k.bearer, chatBody({ model: 'usage-1000-500' }));
      await h.drain();
      const res = await post(h, k.bearer, chatBody({ model: 'usage-1000-500', stream: true }));
      expect(res.status).toBe(429);
      expect(res.headers['content-type']).toMatch(/json/);
    } finally {
      await h.close();
    }
  });

  it('raising or removing the budget unblocks the key immediately', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, ...PRICE);
      const k = await makeKey(h, { monthlyBudgetUsd: 0.0004 });
      await post(h, k.bearer, chatBody({ model: 'usage-1000-500' }));
      await h.drain();
      expect((await post(h, k.bearer)).status).toBe(429);
      await admin(h).patch(`/admin/keys/${k.id}`).send({ monthlyBudgetUsd: 5 });
      expect((await post(h, k.bearer)).status).toBe(200);
      await admin(h).patch(`/admin/keys/${k.id}`).send({ monthlyBudgetUsd: 0.0000001 });
      expect((await post(h, k.bearer)).status).toBe(429);
      await admin(h).patch(`/admin/keys/${k.id}`).send({ monthlyBudgetUsd: null });
      expect((await post(h, k.bearer)).status).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('survives a Redis restart: the counter is rebuilt from the stored usage, so the key stays blocked', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, ...PRICE);
      const k = await makeKey(h, { monthlyBudgetUsd: 0.0004 });
      await post(h, k.bearer, chatBody({ model: 'usage-1000-500' }));
      await h.drain();
      expect(await h.redis.get(`${h.redisPrefix}:budget:{${k.id}}:${monthOf(h.clock.now)}`)).toBe('450');

      await h.redis.del(`${h.redisPrefix}:budget:{${k.id}}:${monthOf(h.clock.now)}`); // "Redis lost its data"
      expect((await post(h, k.bearer)).status).toBe(429);
      expect(await h.redis.get(`${h.redisPrefix}:budget:{${k.id}}:${monthOf(h.clock.now)}`)).toBe('450'); // rebuilt exactly
    } finally {
      await h.close();
    }
  });

  it('resets on the 1st of the next UTC month', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, ...PRICE, '2026-01-01T00:00:00Z'); // effective before the back-dated clock below
      const k = await makeKey(h, { monthlyBudgetUsd: 0.0004 });
      h.clock.now = new Date('2026-12-20T10:00:00Z');
      await post(h, k.bearer, chatBody({ model: 'usage-1000-500' }));
      await h.drain();
      expect((await post(h, k.bearer)).status).toBe(429);
      h.clock.now = new Date('2027-01-01T00:00:01Z');
      expect((await post(h, k.bearer)).status).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('budgets are per key, and failed or rejected requests cost nothing', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, ...PRICE);
      const [a, b] = [await makeKey(h, { monthlyBudgetUsd: 0.0004 }), await makeKey(h, { monthlyBudgetUsd: 0.0004 })];
      await post(h, a.bearer, chatBody({ model: 'usage-1000-500' }));
      await h.drain();
      expect((await post(h, a.bearer)).status).toBe(429);
      expect((await post(h, b.bearer, chatBody({ model: 'err-500' }))).status).toBe(502); // free
      await h.drain();
      expect((await post(h, b.bearer)).status).toBe(200); // b still has its whole budget
    } finally {
      await h.close();
    }
  });

  it('KNOWN LIMITATION: requests to unpriced models cost "unknown", so they never consume a budget', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { monthlyBudgetUsd: 0.000001 });
      for (let i = 0; i < 5; i++) {
        expect((await post(h, k.bearer, chatBody({ model: 'gpt-4o-mini' }))).status).toBe(200);
        await h.drain();
      }
      // The log makes the gap visible: every one of them is flagged as unpriced.
      expect((await admin(h).get('/admin/usage')).body.totals).toMatchObject({ requests: 5, unpricedRequests: 5, costUsd: 0 });
    } finally {
      await h.close();
    }
  });
});

describe('Redis unavailable (HTTP)', () => {
  const deadRedis = { redisUrl: 'redis://127.0.0.1:1', redisOptions: { maxRetriesPerRequest: 0, enableOfflineQueue: false, retryStrategy: () => null, lazyConnect: true } };

  it('fail-OPEN (default): requests are still served, with a loud error log', async () => {
    const h = await createHarness({}, {}, deadRedis);
    try {
      const k = await makeKey(h, { rateLimit: { rpm: 1 }, monthlyBudgetUsd: 1 });
      for (let i = 0; i < 3; i++) expect((await post(h, k.bearer)).status).toBe(200); // limits NOT enforced while Redis is down
      const msgs = h.logs.map((l) => JSON.parse(l)).filter((l) => l.level >= 50).map((l) => l.msg);
      expect(msgs).toContain('rate limiter unavailable');
      expect(msgs).toContain('budget check unavailable');
    } finally {
      await h.close();
    }
  });

  it('fail-CLOSED: limited keys get 503 + Retry-After and the provider is not called', async () => {
    const h = await createHarness({ RATE_LIMIT_FAIL_MODE: 'closed' }, {}, deadRedis);
    try {
      const k = await makeKey(h, { rateLimit: { rpm: 5 } });
      const res = await post(h, k.bearer);
      expect(res.status).toBe(503);
      expect(res.body.error).toMatchObject({ type: 'api_error', code: 'rate_limiter_unavailable' });
      expect(res.headers['retry-after']).toBe('5');
      expect(upstreamCalls(h)).toBe(0);
      await h.drain();
      expect(h.repos.usage.logs.at(-1)).toMatchObject({ outcome: 'error', status: 503 });

      const budgeted = await makeKey(h, { monthlyBudgetUsd: 5 });
      expect((await post(h, budgeted.bearer)).status).toBe(503);
    } finally {
      await h.close();
    }
  });

  it('fail-CLOSED does not affect keys that have no limits and no budget (they never need Redis)', async () => {
    const h = await createHarness({ RATE_LIMIT_FAIL_MODE: 'closed' }, {}, deadRedis);
    try {
      expect((await post(h, h.bearer)).status).toBe(200);
    } finally {
      await h.close();
    }
  });
});
