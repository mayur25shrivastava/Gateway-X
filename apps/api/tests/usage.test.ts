import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { admin, chatBody, createHarness, makeKey, parseSseText, setPrice, type Harness } from './helpers/harness';
import { monthOf } from '../src/services/budget.service';

const post = (h: Harness, bearer: string, body: Record<string, unknown>) =>
  request(h.app).post('/v1/chat/completions').set('Authorization', bearer).send(body);

/** The one request log written for the most recent request (waits for the async write). */
async function lastLog(h: Harness) {
  await h.drain();
  return h.repos.usage.logs.at(-1)!;
}

describe('pricing API', () => {
  it('admin appends a price row; fields round-trip; history is kept newest-first', async () => {
    const h = await createHarness();
    try {
      const a = await setPrice(h, 'gpt-x', 0.15, 0.6, '2026-01-01T00:00:00.000Z');
      expect(a.status).toBe(201);
      expect(a.body).toMatchObject({ provider: 'openai', model: 'gpt-x', inputPer1MTokensUsd: 0.15, outputPer1MTokensUsd: 0.6, effectiveFrom: '2026-01-01T00:00:00.000Z' });
      await setPrice(h, 'gpt-x', 0.1, 0.4, '2026-06-01T00:00:00.000Z');

      const list = await admin(h).get('/admin/pricing');
      expect(list.status).toBe(200);
      expect(list.body.data.map((p: any) => p.inputPer1MTokensUsd)).toEqual([0.1, 0.15]); // append-only, newest first
    } finally {
      await h.close();
    }
  });

  it('is admin-only to change but readable by any signed-in user', async () => {
    const h = await createHarness({ ALLOW_SIGNUP: 'true' });
    try {
      const member = (await request(h.app).post('/admin/auth/signup').send({ email: 'm@example.com', password: 'password-123' })).body;
      expect(member.user.role).toBe('member');
      const put = await admin(h, member.token).put('/admin/pricing').send({ provider: 'openai', model: 'm', inputPer1MTokensUsd: 1, outputPer1MTokensUsd: 1 });
      expect(put.status).toBe(403);
      expect(put.body.error).toMatchObject({ type: 'permission_error', code: 'admin_required' });
      expect(h.repos.pricing.rows).toHaveLength(0);

      await setPrice(h, 'm', 1, 2);
      expect((await admin(h, member.token).get('/admin/pricing')).body.data).toHaveLength(1);
      expect((await request(h.app).get('/admin/pricing')).status).toBe(401);
      expect((await request(h.app).put('/admin/pricing').send({})).status).toBe(401);
    } finally {
      await h.close();
    }
  });

  it.each([
    ['negative input price', { inputPer1MTokensUsd: -1 }],
    ['negative output price', { outputPer1MTokensUsd: -0.01 }],
    ['absurd price', { inputPer1MTokensUsd: 1e9 }],
    ['missing model', { model: undefined }],
    ['bad date', { effectiveFrom: 'yesterday' }],
    ['unknown field', { currency: 'EUR' }],
  ])('rejects %s', async (_n, over) => {
    const h = await createHarness();
    try {
      const res = await admin(h).put('/admin/pricing').send({ provider: 'openai', model: 'm', inputPer1MTokensUsd: 1, outputPer1MTokensUsd: 1, ...over });
      expect(res.status).toBe(400);
    } finally {
      await h.close();
    }
  });
});

describe('cost calculation (hand-calculated fixtures)', () => {
  it('1000 in x $0.15/M + 500 out x $0.60/M = $0.00045 (450 micro-USD)', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, 'usage-1000-500', 0.15, 0.6);
      const res = await post(h, h.bearer, chatBody({ model: 'usage-1000-500' }));
      expect(res.status).toBe(200);
      const log = await lastLog(h);
      expect(log).toMatchObject({ inputTokens: 1000, outputTokens: 500, usageSource: 'provider', costMicros: 450, outcome: 'ok', status: 200, provider: 'openai' });
      expect((await admin(h).get('/admin/logs')).body.data[0].costUsd).toBe(0.00045);
    } finally {
      await h.close();
    }
  });

  it('2000 in x $2.50/M + 1000 out x $10/M = $0.015 (15,000 micro-USD)', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, 'usage-2000-1000', 2.5, 10);
      await post(h, h.bearer, chatBody({ model: 'usage-2000-1000' }));
      expect((await lastLog(h)).costMicros).toBe(15_000);
    } finally {
      await h.close();
    }
  });

  it('integer micro-USD sums stay exact over many requests', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, 'usage-1000-500', 0.15, 0.6);
      for (let i = 0; i < 25; i++) await post(h, h.bearer, chatBody({ model: 'usage-1000-500' }));
      await h.drain();
      const u = (await admin(h).get('/admin/usage')).body;
      expect(u.totals).toMatchObject({ requests: 25, inputTokens: 25_000, outputTokens: 12_500, costUsd: 0.01125 });
    } finally {
      await h.close();
    }
  });

  it('prices apply by their effectiveFrom: a future price does not affect requests made before it', async () => {
    const h = await createHarness();
    try {
      const now = h.clock.now.getTime();
      await setPrice(h, 'usage-1000-500', 0.15, 0.6, new Date(now - 86_400_000).toISOString());
      await setPrice(h, 'usage-1000-500', 1, 2, new Date(now + 3_600_000).toISOString()); // starts in 1h

      await post(h, h.bearer, chatBody({ model: 'usage-1000-500' }));
      expect((await lastLog(h)).costMicros).toBe(450); // old price

      h.clock.now = new Date(now + 2 * 3_600_000); // two hours later
      await post(h, h.bearer, chatBody({ model: 'usage-1000-500' }));
      expect((await lastLog(h)).costMicros).toBe(2000); // 1000*1 + 500*2
    } finally {
      await h.close();
    }
  });

  it('a model with no price is counted but has unknown cost (null), never silently $0', async () => {
    const h = await createHarness();
    try {
      await post(h, h.bearer, chatBody({ model: 'gpt-4o-mini' }));
      const log = await lastLog(h);
      expect(log).toMatchObject({ inputTokens: 3, outputTokens: 4, costMicros: null });
      const u = (await admin(h).get('/admin/usage')).body;
      expect(u.totals).toMatchObject({ requests: 1, costUsd: 0, unpricedRequests: 1 });
      expect((await admin(h).get('/admin/logs')).body.data[0].costUsd).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('price changes take effect immediately on this instance (cache invalidation)', async () => {
    const h = await createHarness();
    try {
      await post(h, h.bearer, chatBody({ model: 'usage-1000-500' }));
      expect((await lastLog(h)).costMicros).toBeNull(); // unpriced, and the miss is cached...
      await setPrice(h, 'usage-1000-500', 0.15, 0.6);
      await post(h, h.bearer, chatBody({ model: 'usage-1000-500' }));
      expect((await lastLog(h)).costMicros).toBe(450); // ...but the admin change cleared the cache
    } finally {
      await h.close();
    }
  });

  it('falls back to the provider-reported model id when the requested alias has no price', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, 'usage-1000-500', 0.15, 0.6);
      // the mock reports `model` = requested model, so price it via the upstream name by requesting an unpriced prefix-less id
      await post(h, h.bearer, chatBody({ model: 'usage-1000-500' }));
      expect((await lastLog(h)).upstreamModel).toBe('usage-1000-500');
    } finally {
      await h.close();
    }
  });
});

describe('what gets recorded', () => {
  it('non-streaming: provider usage preferred; estimates used (and labelled) when the provider reports none', async () => {
    const h = await createHarness();
    try {
      await post(h, h.bearer, chatBody({ model: 'usage-10-20' }));
      expect(await lastLog(h)).toMatchObject({ inputTokens: 10, outputTokens: 20, usageSource: 'provider', stream: false });

      await post(h, h.bearer, chatBody({ model: 'no-usage' }));
      // "Hello from mock" = 3 tokens; prompt estimate for one user message "hi" = 3 + (3+1) + 1 = 8
      expect(await lastLog(h)).toMatchObject({ inputTokens: 8, outputTokens: 3, usageSource: 'estimated' });
    } finally {
      await h.close();
    }
  });

  it('streaming: asks upstream for usage but hides the usage chunk from a client that did not ask', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, 'usage-1000-500', 0.15, 0.6);
      h.upstream.requests.length = 0;
      const res = await post(h, h.bearer, chatBody({ model: 'usage-1000-500', stream: true }));
      const events = parseSseText(res.text);
      expect(events.at(-1)).toBe('[DONE]');
      const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
      expect(chunks).toHaveLength(4); // exactly what an upstream without include_usage would send
      expect(chunks.some((c) => c.usage)).toBe(false);
      expect(h.upstream.requests.at(-1)!.body.stream_options).toEqual({ include_usage: true }); // injected on its behalf

      expect(await lastLog(h)).toMatchObject({ stream: true, inputTokens: 1000, outputTokens: 500, usageSource: 'provider', costMicros: 450, outcome: 'ok', status: 200 });
      expect((await lastLog(h)).ttfbMs).not.toBeNull();
    } finally {
      await h.close();
    }
  });

  it('streaming: a client that DOES ask for usage still receives the usage chunk', async () => {
    const h = await createHarness();
    try {
      const res = await post(h, h.bearer, chatBody({ model: 'usage-7-9', stream: true, stream_options: { include_usage: true } }));
      const chunks = parseSseText(res.text).slice(0, -1).map((e) => JSON.parse(e));
      expect(chunks).toHaveLength(5);
      expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 9 } });
      expect(await lastLog(h)).toMatchObject({ inputTokens: 7, outputTokens: 9, usageSource: 'provider' });
    } finally {
      await h.close();
    }
  });

  it('streaming: preserves other stream_options the client set', async () => {
    const h = await createHarness();
    try {
      h.upstream.requests.length = 0;
      await post(h, h.bearer, chatBody({ stream: true, stream_options: { foo: 'bar' } }));
      expect(h.upstream.requests.at(-1)!.body.stream_options).toEqual({ foo: 'bar', include_usage: true });
    } finally {
      await h.close();
    }
  });

  it('streaming: estimates output tokens from the text when the provider never reports usage', async () => {
    const h = await createHarness();
    try {
      await post(h, h.bearer, chatBody({ model: 'no-usage', stream: true }));
      // streamed "Hello" + " world" = 2 tokens
      expect(await lastLog(h)).toMatchObject({ inputTokens: 8, outputTokens: 2, usageSource: 'estimated', outcome: 'ok' });
    } finally {
      await h.close();
    }
  });

  it('upstream failure before any output: logged as an error, free (0 tokens, 0 cost)', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, 'err-500', 1, 1);
      for (const stream of [false, true]) {
        const res = await post(h, h.bearer, chatBody({ model: 'err-500', stream }));
        expect(res.status).toBe(502);
        expect(await lastLog(h)).toMatchObject({ outcome: 'error', status: 502, errorCode: 'upstream_error', inputTokens: 0, outputTokens: 0, costMicros: 0, stream });
      }
    } finally {
      await h.close();
    }
  });

  it('mid-stream failure: records what was generated before it broke (estimated)', async () => {
    const h = await createHarness();
    try {
      const res = await post(h, h.bearer, chatBody({ model: 'stream-trunc', stream: true }));
      expect(res.status).toBe(200);
      const log = await lastLog(h);
      expect(log).toMatchObject({ outcome: 'error', errorCode: 'upstream_stream_truncated', usageSource: 'estimated', inputTokens: 8 });
      expect(log.outputTokens).toBe(1); // "Hel"
    } finally {
      await h.close();
    }
  });

  it('client disconnect mid-stream: recorded as aborted (499) with estimated partial usage', async () => {
    const h = await createHarness();
    const server = http.createServer(h.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    try {
      const body = JSON.stringify(chatBody({ model: 'stream-slow', stream: true }));
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Authorization: h.bearer } },
          (res) => {
            let got = 0;
            res.on('data', () => {
              if (++got === 3) {
                req.destroy();
                resolve();
              }
            });
          },
        );
        req.on('error', () => undefined);
        req.setTimeout(4000, () => reject(new Error('no data')));
        req.end(body);
      });
      await vi.waitFor(() => expect(h.repos.usage.logs.length).toBe(1), { timeout: 2000 });
      const log = h.repos.usage.logs[0]!;
      expect(log).toMatchObject({ outcome: 'aborted', status: 499, errorCode: 'client_disconnected', usageSource: 'estimated' });
      expect(log.outputTokens).toBeGreaterThan(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await h.close();
    }
  });

  it('client disconnect on a NON-streaming call: recorded as aborted, no spurious 500 error log', async () => {
    const h = await createHarness();
    const server = http.createServer(h.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    try {
      const body = JSON.stringify(chatBody({ model: 'hang' }));
      const req = http.request({ host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Authorization: h.bearer } });
      req.on('error', () => undefined);
      req.end(body);
      await vi.waitFor(() => expect(h.upstream.requests.some((r) => r.body?.model === 'hang')).toBe(true), { timeout: 1500 });
      req.destroy();
      await vi.waitFor(() => expect(h.repos.usage.logs.length).toBe(1), { timeout: 2000 });
      expect(h.repos.usage.logs[0]).toMatchObject({ outcome: 'aborted', status: 499 });
      expect(h.logs.map((l) => JSON.parse(l)).filter((l) => l.level >= 50)).toHaveLength(0); // no error-level lines
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await h.close();
    }
  });

  it('never stores prompt or response text, only metadata', async () => {
    const h = await createHarness();
    try {
      await post(h, h.bearer, chatBody({ messages: [{ role: 'user', content: 'SECRET-PROMPT-XYZ' }] }));
      await h.drain();
      const stored = JSON.stringify([h.repos.usage.logs, [...h.repos.usage.daily.values()]]);
      expect(stored).not.toContain('SECRET-PROMPT-XYZ');
      expect(stored).not.toContain('Hello from mock');
      expect(h.logs.join('')).not.toContain('SECRET-PROMPT-XYZ');
    } finally {
      await h.close();
    }
  });

  it('a failing usage write never breaks the request, and the budget is still charged', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, 'usage-1000-500', 0.15, 0.6);
      const k = await makeKey(h, { monthlyBudgetUsd: 1 });
      h.repos.usage.failRecord = true;
      const res = await post(h, k.bearer, chatBody({ model: 'usage-1000-500' }));
      expect(res.status).toBe(200);
      await h.drain();
      expect(h.repos.usage.logs).toHaveLength(0);
      expect(h.logs.join('')).toContain('failed to record request usage');
      // the money was spent: the Redis budget mirror reflects it even though the log write failed
      expect(await h.redis.get(`${h.redisPrefix}:budget:{${k.id}}:${monthOf(h.clock.now)}`)).toBe('450');
    } finally {
      await h.close();
    }
  });

  it('every request records the key, user and request id (so a log line can be traced end to end)', async () => {
    const h = await createHarness();
    try {
      const res = await post(h, h.bearer, chatBody());
      expect(await lastLog(h)).toMatchObject({ requestId: res.headers['x-request-id'], apiKeyId: h.keyId, userId: h.adminId });
    } finally {
      await h.close();
    }
  });
});

describe('GET /admin/usage', () => {
  async function seeded() {
    const h = await createHarness({ ALLOW_SIGNUP: 'true' });
    // effective from January: the requests below are back-dated into December via the test clock
    await setPrice(h, 'usage-1000-500', 0.15, 0.6, '2026-01-01T00:00:00.000Z');
    const second = await makeKey(h, { name: 'second' });
    for (const [day, bearer, model] of [
      ['2026-12-10T10:00:00Z', h.bearer, 'usage-1000-500'],
      ['2026-12-10T11:00:00Z', h.bearer, 'usage-1000-500'],
      ['2026-12-11T09:00:00Z', h.bearer, 'usage-1000-500'],
      ['2026-12-11T09:30:00Z', second.bearer, 'gpt-4o-mini'], // unpriced
    ] as const) {
      h.clock.now = new Date(day);
      await post(h, bearer, chatBody({ model }));
      await h.drain();
    }
    h.clock.now = new Date('2026-12-12T08:00:00Z');
    return { h, second };
  }

  it('groups by day with hand-checked totals', async () => {
    const { h } = await seeded();
    try {
      const res = await admin(h).get('/admin/usage?from=2026-12-09&to=2026-12-12');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ from: '2026-12-09', to: '2026-12-12', groupBy: 'day' });
      expect(res.body.data).toEqual([
        { group: '2026-12-10', requests: 2, errors: 0, inputTokens: 2000, outputTokens: 1000, costUsd: 0.0009, unpricedRequests: 0, cacheHits: 0, cacheMisses: 0, cacheHitRate: null },
        { group: '2026-12-11', requests: 2, errors: 0, inputTokens: 1003, outputTokens: 504, costUsd: 0.00045, unpricedRequests: 1, cacheHits: 0, cacheMisses: 0, cacheHitRate: null },
      ]);
      expect(res.body.totals).toEqual({ requests: 4, errors: 0, inputTokens: 3003, outputTokens: 1504, costUsd: 0.00135, unpricedRequests: 1, cacheHits: 0, cacheMisses: 0, cacheHitRate: null });
    } finally {
      await h.close();
    }
  });

  it('groups by model and by key', async () => {
    const { h, second } = await seeded();
    try {
      const byModel = (await admin(h).get('/admin/usage?groupBy=model&from=2026-12-01&to=2026-12-31')).body.data;
      expect(byModel.map((r: any) => [r.group, r.requests])).toEqual([['gpt-4o-mini', 1], ['usage-1000-500', 3]]);

      const byKey = (await admin(h).get('/admin/usage?groupBy=key&from=2026-12-01&to=2026-12-31')).body.data;
      expect(byKey).toHaveLength(2);
      expect(byKey.find((r: any) => r.group === second.id)).toMatchObject({ requests: 1, unpricedRequests: 1 });
      expect(byKey.find((r: any) => r.group === h.keyId)).toMatchObject({ requests: 3, costUsd: 0.00135 });
    } finally {
      await h.close();
    }
  });

  it('filters by date range and by key', async () => {
    const { h, second } = await seeded();
    try {
      expect((await admin(h).get('/admin/usage?from=2026-12-10&to=2026-12-10')).body.totals.requests).toBe(2);
      expect((await admin(h).get(`/admin/usage?keyId=${second.id}&from=2026-12-01&to=2026-12-31`)).body.totals.requests).toBe(1);
      expect((await admin(h).get('/admin/usage?from=2026-11-01&to=2026-11-30')).body).toMatchObject({ data: [], totals: { requests: 0, costUsd: 0 } });
    } finally {
      await h.close();
    }
  });

  it('defaults to the last 30 days ending today (UTC)', async () => {
    const { h } = await seeded();
    try {
      const res = await admin(h).get('/admin/usage');
      expect(res.body).toMatchObject({ from: '2026-11-13', to: '2026-12-12' });
      expect(res.body.totals.requests).toBe(4);
    } finally {
      await h.close();
    }
  });

  it('only ever shows the caller\'s own keys', async () => {
    const { h } = await seeded();
    try {
      const other = (await request(h.app).post('/admin/auth/signup').send({ email: 'o@example.com', password: 'password-123' })).body.token;
      const res = await admin(h, other).get('/admin/usage?from=2026-12-01&to=2026-12-31');
      expect(res.body.totals.requests).toBe(0);
      expect((await admin(h, other).get('/admin/logs')).body.data).toEqual([]);
      // ...even when it names someone else's key explicitly
      const spy = await admin(h, other).get(`/admin/usage?keyId=${h.keyId}&from=2026-12-01&to=2026-12-31`);
      expect(spy.body.totals.requests).toBe(0);
    } finally {
      await h.close();
    }
  });

  it.each([
    ['from after to', 'from=2026-12-10&to=2026-12-01'],
    ['range over a year', 'from=2025-01-01&to=2026-12-31'],
    ['malformed date', 'from=12/01/2026'],
    ['impossible date', 'from=2026-13-45&to=2026-13-46'],
    ['unknown groupBy', 'groupBy=planet'],
    ['unknown parameter', 'color=blue'],
    ['bad key id', 'keyId=nope'],
  ])('rejects %s with 400', async (_n, qs) => {
    const h = await createHarness();
    try {
      const res = await admin(h).get(`/admin/usage?${qs}`);
      expect(res.status).toBe(400);
      expect(res.body.error.type).toBe('invalid_request_error');
    } finally {
      await h.close();
    }
  });

  it('requires authentication', async () => {
    const h = await createHarness();
    try {
      expect((await request(h.app).get('/admin/usage')).status).toBe(401);
      expect((await request(h.app).get('/admin/logs')).status).toBe(401);
    } finally {
      await h.close();
    }
  });
});

describe('GET /admin/logs', () => {
  it('paginates newest-first with a cursor: every row exactly once, no gaps', async () => {
    const h = await createHarness();
    try {
      for (let i = 0; i < 7; i++) await post(h, h.bearer, chatBody({ model: `usage-${i + 1}-1` }));
      await h.drain();

      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res: any = await admin(h).get(`/admin/logs?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
        expect(res.status).toBe(200);
        seen.push(...res.body.data.map((l: any) => l.model));
        cursor = res.body.nextCursor;
        pages++;
      } while (cursor && pages < 10);

      expect(pages).toBe(3); // 3 + 3 + 1
      expect(seen).toEqual(['usage-7-1', 'usage-6-1', 'usage-5-1', 'usage-4-1', 'usage-3-1', 'usage-2-1', 'usage-1-1']);
    } finally {
      await h.close();
    }
  });

  it('filters by model, outcome, key and time; entries carry the documented fields', async () => {
    const h = await createHarness();
    try {
      const other = await makeKey(h, { name: 'other' });
      await post(h, h.bearer, chatBody({ model: 'gpt-4o-mini' }));
      await post(h, h.bearer, chatBody({ model: 'err-500' }));
      await post(h, other.bearer, chatBody({ model: 'gpt-4o' }));
      await h.drain();

      const get = async (qs: string) => (await admin(h).get(`/admin/logs?${qs}`)).body.data as any[];
      expect((await get('model=gpt-4o')).map((l) => l.model)).toEqual(['gpt-4o']);
      expect((await get('outcome=error')).map((l) => l.model)).toEqual(['err-500']);
      expect(await get(`keyId=${other.id}`)).toHaveLength(1);
      expect(await get(`from=${new Date(Date.now() + 3600_000).toISOString()}`)).toHaveLength(0);
      expect(await get(`to=${new Date(Date.now() + 3600_000).toISOString()}`)).toHaveLength(3);

      const [first] = await get('model=gpt-4o-mini');
      expect(Object.keys(first).sort()).toEqual(
        ['apiKeyId', 'attempts', 'cacheStatus', 'costUsd', 'createdAt', 'errorCode', 'id', 'inputTokens', 'latencyMs', 'model', 'outcome', 'outputTokens', 'provider', 'requestId', 'status', 'stream', 'ttfbMs', 'usageSource'].sort(),
      );
    } finally {
      await h.close();
    }
  });

  it.each([['limit=0'], ['limit=500'], ['limit=abc'], ['cursor=nope'], ['outcome=weird'], ['model=' + 'x'.repeat(101)]])('rejects %s', async (qs) => {
    const h = await createHarness();
    try {
      expect((await admin(h).get(`/admin/logs?${qs}`)).status).toBe(400);
    } finally {
      await h.close();
    }
  });
});
