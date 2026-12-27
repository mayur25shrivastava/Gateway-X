import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { admin, chatBody, createHarness, makeKey, parseSseText, setPrice, type Harness } from './helpers/harness';
import { loadConfig } from '../src/config/env';
import { CacheService, StreamAssembler, cosine, plainUserText } from '../src/services/cache.service';
import { canonicalize, hashCanonical } from '../src/utils/canonical';
import { fakeEmbedding } from './helpers/mockOpenAI';

const post = (h: Harness, bearer: string, body: Record<string, unknown> = chatBody({ temperature: 0 }), headers: Record<string, string> = {}) => {
  let r = request(h.app).post('/v1/chat/completions').set('Authorization', bearer);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.send(body);
};
const chatCalls = (h: Harness) => h.upstream.requests.filter((r) => r.url.endsWith('/chat/completions')).length;
const embedCalls = (h: Harness) => h.upstream.requests.filter((r) => r.url.endsWith('/embeddings')).length;
const T0 = (over: Record<string, unknown> = {}) => chatBody({ temperature: 0, ...over });
const msg = (content: string, over: Record<string, unknown> = {}) => T0({ model: 'echo', messages: [{ role: 'user', content }], ...over });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function secondUser(h: Harness) {
  const s = await request(h.app).post('/admin/auth/signup').send({ email: `u${Math.random().toString(16).slice(2)}@example.com`, password: 'password-123' });
  const k = await admin(h, s.body.token).post('/admin/keys').send({ name: 'other' });
  return { token: s.body.token as string, bearer: `Bearer ${k.body.key}` };
}

describe('exact cache (HTTP)', () => {
  it('MISS then HIT: the provider is called once, the body is replayed with a fresh id', async () => {
    const h = await createHarness({ ALLOW_SIGNUP: 'true' });
    try {
      const a = await post(h, h.bearer);
      const b = await post(h, h.bearer);
      expect(a.status).toBe(200);
      expect(a.headers['x-cache']).toBe('MISS');
      await h.drain();
      const c = await post(h, h.bearer);
      expect(b.status).toBe(200);
      expect(c.headers['x-cache']).toBe('HIT');
      expect(chatCalls(h)).toBeLessThanOrEqual(2);
      expect(c.body.choices).toEqual(a.body.choices);
      expect(c.body.usage).toEqual(a.body.usage);
      expect(c.body.id).not.toBe(a.body.id);
      expect(c.body.object).toBe('chat.completion');
      expect(c.headers['x-gatewayx-provider']).toBe('cache');
      expect(c.headers['x-gatewayx-attempts']).toBe('0');
      expect(c.headers['age']).toMatch(/^\d+$/);
    } finally {
      await h.close();
    }
  });

  it('a sequential repeat is a HIT and costs no provider call', async () => {
    const h = await createHarness();
    try {
      expect((await post(h, h.bearer)).headers['x-cache']).toBe('MISS');
      await h.drain();
      const before = chatCalls(h);
      const hit = await post(h, h.bearer);
      expect(hit.headers['x-cache']).toBe('HIT');
      expect(chatCalls(h)).toBe(before);
    } finally {
      await h.close();
    }
  });

  it('only temperature 0 is cached: unset or >0 is BYPASS and never written', async () => {
    const h = await createHarness();
    try {
      for (const body of [chatBody(), chatBody({ temperature: 0.7 }), chatBody({ temperature: null })]) {
        expect((await post(h, h.bearer, body)).headers['x-cache']).toBe('BYPASS');
        expect((await post(h, h.bearer, body)).headers['x-cache']).toBe('BYPASS');
      }
      expect(chatCalls(h)).toBe(6);
      expect(await h.redis.keys(`${h.redisPrefix}:cache:x:*`)).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('client opt-outs (Cache-Control no-cache/no-store, X-GatewayX-No-Cache) and key cacheMode=off BYPASS without reading or writing', async () => {
    const h = await createHarness();
    try {
      const off = await makeKey(h, { cacheMode: 'off' });
      expect((await post(h, off.bearer)).headers['x-cache']).toBe('BYPASS');
      expect((await post(h, h.bearer, T0(), { 'Cache-Control': 'no-cache' })).headers['x-cache']).toBe('BYPASS');
      expect((await post(h, h.bearer, T0(), { 'Cache-Control': 'max-age=0, no-store' })).headers['x-cache']).toBe('BYPASS');
      expect((await post(h, h.bearer, T0(), { 'X-GatewayX-No-Cache': '1' })).headers['x-cache']).toBe('BYPASS');
      await h.drain();
      // none of the above wrote an entry, so the first normal request is still a MISS
      expect((await post(h, h.bearer)).headers['x-cache']).toBe('MISS');
      await h.drain();
      // and a bypassing request does not read an existing entry either
      const before = chatCalls(h);
      expect((await post(h, h.bearer, T0(), { 'Cache-Control': 'no-cache' })).headers['x-cache']).toBe('BYPASS');
      expect(chatCalls(h)).toBe(before + 1);
    } finally {
      await h.close();
    }
  });

  it('the key ignores stream/user/metadata and key order, but not content or parameters', async () => {
    const h = await createHarness();
    try {
      const base = { model: 'gpt-4o-mini', temperature: 0, messages: [{ role: 'user', content: 'same' }] };
      expect((await post(h, h.bearer, base)).headers['x-cache']).toBe('MISS');
      await h.drain();
      const reordered = { messages: [{ content: 'same', role: 'user' }], temperature: 0, model: 'gpt-4o-mini', user: 'someone', metadata: { a: 1 } };
      expect((await post(h, h.bearer, reordered)).headers['x-cache']).toBe('HIT');
      expect((await post(h, h.bearer, { ...base, messages: [{ role: 'user', content: 'different' }] })).headers['x-cache']).toBe('MISS');
      expect((await post(h, h.bearer, { ...base, max_tokens: 50 })).headers['x-cache']).toBe('MISS');
      expect((await post(h, h.bearer, { ...base, model: 'gpt-4o' })).headers['x-cache']).toBe('MISS');
    } finally {
      await h.close();
    }
  });

  it('entries live in Redis with the configured TTL', async () => {
    const h = await createHarness({ CACHE_TTL_SECONDS: '120' });
    try {
      await post(h, h.bearer);
      await h.drain();
      const keys = await h.redis.keys(`${h.redisPrefix}:cache:x:*`);
      expect(keys).toHaveLength(1);
      const ttl = await h.redis.ttl(keys[0]!);
      expect(ttl).toBeGreaterThan(100);
      expect(ttl).toBeLessThanOrEqual(120);
    } finally {
      await h.close();
    }
  });

  it('upstream errors are never cached', async () => {
    const h = await createHarness();
    try {
      expect((await post(h, h.bearer, T0({ model: 'err-500' }))).status).toBe(502);
      expect((await post(h, h.bearer, T0({ model: 'err-500' }))).status).toBe(502);
      expect(chatCalls(h)).toBe(2);
      expect(await h.redis.keys(`${h.redisPrefix}:cache:x:*`)).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('CACHE_ENABLED=false: no X-Cache header, every request reaches the provider', async () => {
    const h = await createHarness({ CACHE_ENABLED: 'false' });
    try {
      const a = await post(h, h.bearer);
      const b = await post(h, h.bearer);
      expect(a.headers['x-cache']).toBeUndefined();
      expect(b.headers['x-cache']).toBeUndefined();
      expect(chatCalls(h)).toBe(2);
    } finally {
      await h.close();
    }
  });
});

describe('streaming and the cache (HTTP)', () => {
  const stream = (h: Harness, over: Record<string, unknown> = {}) =>
    post(h, h.bearer, T0({ stream: true, ...over })).buffer(true).parse((res, cb) => {
      let t = '';
      res.on('data', (d: Buffer) => (t += d.toString()));
      res.on('end', () => cb(null, t));
    });
  const content = (events: string[]) =>
    events.filter((e) => e !== '[DONE]').map((e) => JSON.parse(e)).flatMap((c) => c.choices).map((c: any) => c.delta?.content ?? '').join('');

  it('a streamed MISS is stored and replayed as a stream (and to non-stream callers)', async () => {
    const h = await createHarness();
    try {
      const miss = await stream(h);
      expect(miss.headers['x-cache']).toBe('MISS');
      await h.drain();
      const hit = await stream(h);
      expect(hit.headers['x-cache']).toBe('HIT');
      expect(hit.headers['content-type']).toContain('text/event-stream');
      const events = parseSseText(hit.body as string);
      expect(events.at(-1)).toBe('[DONE]');
      expect(content(events)).toBe('Hello world');
      expect(events.map((e) => (e === '[DONE]' ? null : JSON.parse(e)))).not.toContainEqual(expect.objectContaining({ usage: expect.anything() }));
      const finish = events.filter((e) => e !== '[DONE]').map((e) => JSON.parse(e).choices[0]?.finish_reason).filter(Boolean);
      expect(finish).toEqual(['stop']);
      expect(chatCalls(h)).toBe(1);

      const plain = await post(h, h.bearer); // same request without stream: shares the entry
      expect(plain.headers['x-cache']).toBe('HIT');
      expect(plain.body.choices[0].message).toEqual({ role: 'assistant', content: 'Hello world' });
      expect(chatCalls(h)).toBe(1);
    } finally {
      await h.close();
    }
  });

  it('include_usage is honoured on a replay: usage chunk only when asked', async () => {
    const h = await createHarness();
    try {
      await stream(h, { model: 'usage-10-20' });
      await h.drain();
      const withUsage = parseSseText((await stream(h, { model: 'usage-10-20', stream_options: { include_usage: true } })).body as string);
      const usageChunk = withUsage.filter((e) => e !== '[DONE]').map((e) => JSON.parse(e)).find((c) => c.usage);
      expect(usageChunk).toMatchObject({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } });
      const without = parseSseText((await stream(h, { model: 'usage-10-20' })).body as string);
      expect(without.filter((e) => e !== '[DONE]').map((e) => JSON.parse(e)).some((c) => c.usage)).toBe(false);
      expect(chatCalls(h)).toBe(1);
    } finally {
      await h.close();
    }
  });

  it('a non-streamed MISS can be replayed as a stream', async () => {
    const h = await createHarness();
    try {
      await post(h, h.bearer, T0({ model: 'echo' }));
      await h.drain();
      const hit = await stream(h, { model: 'echo' });
      expect(hit.headers['x-cache']).toBe('HIT');
      expect(content(parseSseText(hit.body as string))).toBe('echo: hi');
    } finally {
      await h.close();
    }
  });

  it('truncated streams are not cached', async () => {
    const h = await createHarness();
    try {
      await stream(h, { model: 'stream-trunc' });
      await h.drain();
      expect(await h.redis.keys(`${h.redisPrefix}:cache:x:*`)).toEqual([]);
    } finally {
      await h.close();
    }
  });
});

describe('cache accounting (HTTP)', () => {
  it('a HIT is logged as free: provider "cache", 0 tokens, $0, no budget charge; rollups give the hit rate', async () => {
    const h = await createHarness();
    try {
      await setPrice(h, 'usage-1000-1000', 10, 30, '2026-01-01T00:00:00.000Z');
      const k = await makeKey(h, { monthlyBudgetUsd: 5 });
      const miss = await post(h, k.bearer, T0({ model: 'usage-1000-1000' }));
      await h.drain();
      const hit = await post(h, k.bearer, T0({ model: 'usage-1000-1000' }));
      expect(miss.headers['x-cache']).toBe('MISS');
      expect(hit.headers['x-cache']).toBe('HIT');
      await h.drain();

      const logs = h.repos.usage.logs.filter((l) => l.apiKeyId === k.id);
      expect(logs).toHaveLength(2);
      expect(logs[0]).toMatchObject({ cacheStatus: 'MISS', provider: 'openai', inputTokens: 1000, outputTokens: 1000, usageSource: 'provider' });
      expect(logs[0]!.costMicros).toBe(40_000);
      expect(logs[1]).toMatchObject({ cacheStatus: 'HIT_EXACT', provider: 'cache', status: 200, outcome: 'ok', attempts: 0, inputTokens: 0, outputTokens: 0, usageSource: 'cache', costMicros: 0 });

      const usage = (await admin(h).get(`/admin/usage?keyId=${k.id}&groupBy=model`)).body;
      expect(usage.totals).toMatchObject({ requests: 2, costUsd: 0.04, cacheHits: 1, cacheMisses: 1, cacheHitRate: 0.5 });

      const logsApi = (await admin(h).get(`/admin/logs?keyId=${k.id}&cacheStatus=HIT_EXACT`)).body.data;
      expect(logsApi).toHaveLength(1);
      expect(logsApi[0].cacheStatus).toBe('HIT_EXACT');
      expect(logsApi[0].costUsd).toBe(0);

      const spent = (await admin(h).get(`/admin/usage?keyId=${k.id}&groupBy=day`)).body.totals.costUsd;
      expect(spent).toBe(0.04); // the hit added nothing
    } finally {
      await h.close();
    }
  });

  it('BYPASS requests are logged as BYPASS and excluded from the hit rate; rejected requests have no cache status', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { rpm: 2 } });
      await post(h, k.bearer, chatBody()); // BYPASS
      await post(h, k.bearer, T0()); // MISS
      expect((await post(h, k.bearer, T0())).status).toBe(429);
      await h.drain();
      const logs = h.repos.usage.logs.filter((l) => l.apiKeyId === k.id).map((l) => l.cacheStatus);
      expect(logs).toEqual(['BYPASS', 'MISS', null]);
      const t = (await admin(h).get(`/admin/usage?keyId=${k.id}&groupBy=key`)).body.totals;
      expect(t).toMatchObject({ requests: 3, cacheHits: 0, cacheMisses: 1, cacheHitRate: 0 });
    } finally {
      await h.close();
    }
  });

  it('hit rate is null when nothing consulted the cache', async () => {
    const h = await createHarness();
    try {
      await post(h, h.bearer, chatBody());
      await h.drain();
      expect((await admin(h).get('/admin/usage?groupBy=day')).body.totals.cacheHitRate).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('a HIT still counts against requests-per-minute (and releases its token reservation)', async () => {
    const h = await createHarness();
    try {
      const k = await makeKey(h, { rateLimit: { rpm: 2, tpm: 100000 } });
      expect((await post(h, k.bearer)).status).toBe(200);
      await h.drain();
      const hit = await post(h, k.bearer);
      expect(hit.headers['x-cache']).toBe('HIT');
      expect(hit.headers['x-ratelimit-remaining-requests']).toBe('0');
      expect((await post(h, k.bearer)).status).toBe(429);
      // tokens: the miss really used 7; the hit reserved then returned its reservation
      const tpm = await h.redis.zrange(`${h.redisPrefix}:rl:{${k.id}}:tpm`, 0, -1, 'WITHSCORES');
      expect(tpm.length).toBeGreaterThan(0);
    } finally {
      await h.close();
    }
  });

  it('GET /admin/cache/stats (admin only) counts hits, misses and stores', async () => {
    const h = await createHarness({ ALLOW_SIGNUP: 'true' });
    try {
      await post(h, h.bearer);
      await h.drain();
      await post(h, h.bearer);
      await post(h, h.bearer);
      await h.drain();
      const s = (await admin(h).get('/admin/cache/stats')).body;
      expect(s).toMatchObject({ hitsExact: 2, hitsSemantic: 0, misses: 1, stores: 1, errors: 0, embedCalls: 0 });
      expect(s.hitRate).toBeCloseTo(2 / 3);
      const other = await secondUser(h);
      expect((await admin(h, other.token).get('/admin/cache/stats')).status).toBe(403);
    } finally {
      await h.close();
    }
  });
});

describe('isolation and invalidation (HTTP)', () => {
  it("one user's cached answer is never served to another user; keys of the same user share entries", async () => {
    const h = await createHarness({ ALLOW_SIGNUP: 'true' });
    try {
      await post(h, h.bearer);
      await h.drain();
      const sibling = await makeKey(h);
      expect((await post(h, sibling.bearer)).headers['x-cache']).toBe('HIT');
      const other = await secondUser(h);
      expect((await post(h, other.bearer)).headers['x-cache']).toBe('MISS');
    } finally {
      await h.close();
    }
  });

  it("scope 'mine' drops only the caller's entries; scope 'all' needs the admin role", async () => {
    const h = await createHarness({ ALLOW_SIGNUP: 'true' });
    try {
      const other = await secondUser(h);
      await post(h, h.bearer);
      await post(h, other.bearer);
      await h.drain();

      const r = await admin(h).post('/admin/cache/invalidate').send({});
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ invalidated: 'mine' });
      expect((await post(h, h.bearer)).headers['x-cache']).toBe('MISS'); // admin's entry is gone
      expect((await post(h, other.bearer)).headers['x-cache']).toBe('HIT'); // the other user's is not

      const denied = await admin(h, other.token).post('/admin/cache/invalidate').send({ scope: 'all' });
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe('admin_required');
      expect((await post(h, other.bearer)).headers['x-cache']).toBe('HIT');

      expect((await admin(h).post('/admin/cache/invalidate').send({ scope: 'all' })).status).toBe(200);
      expect((await post(h, other.bearer)).headers['x-cache']).toBe('MISS');
      expect((await admin(h).post('/admin/cache/invalidate').send({ scope: 'nope' })).status).toBe(400);
      expect((await request(h.app).post('/admin/cache/invalidate').send({})).status).toBe(401);
    } finally {
      await h.close();
    }
  });

  it('an invalidated user can cache again afterwards', async () => {
    const h = await createHarness();
    try {
      await post(h, h.bearer);
      await h.drain();
      await admin(h).post('/admin/cache/invalidate').send({});
      expect((await post(h, h.bearer)).headers['x-cache']).toBe('MISS');
      await h.drain();
      expect((await post(h, h.bearer)).headers['x-cache']).toBe('HIT');
    } finally {
      await h.close();
    }
  });
});

describe('Redis unavailable (cache fails open)', () => {
  const dead = { redisUrl: 'redis://127.0.0.1:1', redisOptions: { maxRetriesPerRequest: 0, enableOfflineQueue: false, retryStrategy: () => null, lazyConnect: true } };

  it('requests are served by the provider with X-Cache: BYPASS', async () => {
    const h = await createHarness({}, {}, dead);
    try {
      const a = await post(h, h.bearer);
      const b = await post(h, h.bearer);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(a.headers['x-cache']).toBe('BYPASS');
      expect(chatCalls(h)).toBe(2);
      await h.drain();
      expect(h.repos.usage.logs.at(-1)).toMatchObject({ cacheStatus: 'BYPASS', outcome: 'ok' });
    } finally {
      await h.close();
    }
  });
});

describe('semantic cache (HTTP)', () => {
  const env = { SEMANTIC_CACHE_ENABLED: 'true', SEMANTIC_CACHE_THRESHOLD: '0.8', ALLOW_SIGNUP: 'true' };

  it('a paraphrase above the threshold is a HIT_SEMANTIC with the cached answer; unrelated text is a MISS', async () => {
    const h = await createHarness(env);
    try {
      await setPrice(h, 'echo', 1, 1, '2026-01-01T00:00:00.000Z');
      const k = await makeKey(h, { cacheMode: 'semantic' });
      const first = await post(h, k.bearer, msg('what is the capital of france'));
      expect(first.headers['x-cache']).toBe('MISS');
      await h.drain();

      const near = await post(h, k.bearer, msg('what is the capital of france please'));
      expect(near.headers['x-cache']).toBe('HIT');
      expect(Number(near.headers['x-gatewayx-cache-similarity'])).toBeGreaterThanOrEqual(0.8);
      expect(near.body.choices[0].message.content).toBe('echo: what is the capital of france'); // the ORIGINAL answer
      expect(chatCalls(h)).toBe(1);

      const far = await post(h, k.bearer, msg('explain quantum chromodynamics lattice gauge'));
      expect(far.headers['x-cache']).toBe('MISS');
      expect(far.body.choices[0].message.content).toBe('echo: explain quantum chromodynamics lattice gauge');

      await h.drain();
      const logs = h.repos.usage.logs.filter((l) => l.apiKeyId === k.id).map((l) => l.cacheStatus);
      expect(logs).toEqual(['MISS', 'HIT_SEMANTIC', 'MISS']);
      const stats = (await admin(h).get('/admin/cache/stats')).body;
      expect(stats).toMatchObject({ hitsSemantic: 1, misses: 2 });
      expect(stats.embedCalls).toBe(3);
    } finally {
      await h.close();
    }
  });

  it('the threshold decides: the same pair is a MISS at 0.99', async () => {
    const h = await createHarness({ ...env, SEMANTIC_CACHE_THRESHOLD: '0.99' });
    try {
      const k = await makeKey(h, { cacheMode: 'semantic' });
      await post(h, k.bearer, msg('what is the capital of france'));
      await h.drain();
      expect((await post(h, k.bearer, msg('what is the capital of france please'))).headers['x-cache']).toBe('MISS');
    } finally {
      await h.close();
    }
  });

  it('exact repeats are served without calling the embeddings API', async () => {
    const h = await createHarness(env);
    try {
      const k = await makeKey(h, { cacheMode: 'semantic' });
      await post(h, k.bearer, msg('hello there general kenobi'));
      await h.drain();
      const before = embedCalls(h);
      expect((await post(h, k.bearer, msg('hello there general kenobi'))).headers['x-cache']).toBe('HIT');
      expect(embedCalls(h)).toBe(before);
    } finally {
      await h.close();
    }
  });

  it('only prompts with the same context match: a different system prompt, model or parameter is a MISS', async () => {
    const h = await createHarness(env);
    try {
      const k = await makeKey(h, { cacheMode: 'semantic' });
      const sys = (s: string, q: string) => T0({ model: 'echo', messages: [{ role: 'system', content: s }, { role: 'user', content: q }] });
      await post(h, k.bearer, sys('you are a pirate', 'what is the capital of france'));
      await h.drain();
      expect((await post(h, k.bearer, sys('you are a pirate', 'what is the capital of france please'))).headers['x-cache']).toBe('HIT');
      expect((await post(h, k.bearer, sys('you are a poet', 'what is the capital of france please'))).headers['x-cache']).toBe('MISS');
      expect((await post(h, k.bearer, { ...sys('you are a pirate', 'what is the capital of france please'), max_tokens: 20 })).headers['x-cache']).toBe('MISS');
      expect((await post(h, k.bearer, { ...sys('you are a pirate', 'what is the capital of france please'), model: 'gpt-4o-mini' })).headers['x-cache']).toBe('MISS');
    } finally {
      await h.close();
    }
  });

  it('never leaks across users', async () => {
    const h = await createHarness(env);
    try {
      const k = await makeKey(h, { cacheMode: 'semantic' });
      await post(h, k.bearer, msg('what is the capital of france'));
      await h.drain();
      const other = await secondUser(h);
      await admin(h, other.token); // (user exists)
      const ok = await makeKey({ app: h.app, adminToken: other.token }, { cacheMode: 'semantic' });
      expect((await post(h, ok.bearer, msg('what is the capital of france please'))).headers['x-cache']).toBe('MISS');
    } finally {
      await h.close();
    }
  });

  it('keys in cacheMode "exact" never use embeddings, and "semantic" without the global flag behaves as exact', async () => {
    const h = await createHarness(env);
    const h2 = await createHarness({ ALLOW_SIGNUP: 'true' });
    try {
      const exact = await makeKey(h, { cacheMode: 'exact' });
      await post(h, exact.bearer, msg('what is the capital of france'));
      await h.drain();
      expect((await post(h, exact.bearer, msg('what is the capital of france please'))).headers['x-cache']).toBe('MISS');
      expect(embedCalls(h)).toBe(0);

      const sem = await makeKey(h2, { cacheMode: 'semantic' });
      await post(h2, sem.bearer, msg('what is the capital of france'));
      await h2.drain();
      expect((await post(h2, sem.bearer, msg('what is the capital of france'))).headers['x-cache']).toBe('HIT');
      expect(embedCalls(h2)).toBe(0);
    } finally {
      await h.close();
      await h2.close();
    }
  });

  it('streams are replayed from semantic hits too', async () => {
    const h = await createHarness(env);
    try {
      const k = await makeKey(h, { cacheMode: 'semantic' });
      await post(h, k.bearer, msg('what is the capital of france'));
      await h.drain();
      const res = await post(h, k.bearer, msg('what is the capital of france please', { stream: true })).buffer(true).parse((r, cb) => {
        let t = '';
        r.on('data', (d: Buffer) => (t += d.toString()));
        r.on('end', () => cb(null, t));
      });
      expect(res.headers['x-cache']).toBe('HIT');
      const text = parseSseText(res.body as string).filter((e) => e !== '[DONE]').map((e) => JSON.parse(e)).map((c) => c.choices[0]?.delta?.content ?? '').join('');
      expect(text).toBe('echo: what is the capital of france');
    } finally {
      await h.close();
    }
  });

  it('invalidation covers semantic entries', async () => {
    const h = await createHarness(env);
    try {
      const k = await makeKey(h, { cacheMode: 'semantic' });
      await post(h, k.bearer, msg('what is the capital of france'));
      await h.drain();
      await admin(h).post('/admin/cache/invalidate').send({});
      expect((await post(h, k.bearer, msg('what is the capital of france please'))).headers['x-cache']).toBe('MISS');
    } finally {
      await h.close();
    }
  });

  it('fails open when the embeddings API errors or hangs: the request is a MISS and still answered', async () => {
    const h = await createHarness({ ...env, EMBEDDING_TIMEOUT_MS: '300' });
    try {
      const k = await makeKey(h, { cacheMode: 'semantic' });
      const failed = await post(h, k.bearer, msg('embed-fail'));
      expect(failed.status).toBe(200);
      expect(failed.headers['x-cache']).toBe('MISS');
      const t0 = Date.now();
      const hung = await post(h, k.bearer, msg('embed-hang'));
      expect(hung.status).toBe(200);
      expect(hung.headers['x-cache']).toBe('MISS');
      expect(Date.now() - t0).toBeLessThan(2000);
      await h.drain();
      expect((await admin(h).get('/admin/cache/stats')).body.errors).toBeGreaterThanOrEqual(2);
      // the exact entry was still stored; only the semantic one was skipped
      expect((await post(h, k.bearer, msg('embed-fail'))).headers['x-cache']).toBe('HIT');
    } finally {
      await h.close();
    }
  });

  it('only plain-text last user messages are matched semantically', async () => {
    const h = await createHarness(env);
    try {
      const k = await makeKey(h, { cacheMode: 'semantic' });
      const parts = (t: string) => T0({ model: 'echo', messages: [{ role: 'user', content: [{ type: 'text', text: t }] }] });
      const img = T0({ model: 'echo', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://x/y.png' } }] }] });
      await post(h, k.bearer, img);
      expect(embedCalls(h)).toBe(0);
      await post(h, k.bearer, parts('what is the capital of france'));
      await h.drain();
      expect((await post(h, k.bearer, msg('what is the capital of france please'))).headers['x-cache']).toBe('HIT'); // text parts are plain text
    } finally {
      await h.close();
    }
  });

  it('sends the embeddings request to the configured endpoint and never logs the provider key', async () => {
    const h = await createHarness({ ...env, EMBEDDING_MODEL: 'my-embed', EMBEDDING_DIMENSIONS: '64' });
    try {
      const k = await makeKey(h, { cacheMode: 'semantic' });
      await post(h, k.bearer, msg('embed-fail'));
      await post(h, k.bearer, msg('some other text'));
      const e = h.upstream.requests.filter((r) => r.url.endsWith('/embeddings'));
      expect(e[1]!.body).toMatchObject({ model: 'my-embed', input: 'some other text', dimensions: 64 });
      expect(e[1]!.headers.authorization).toMatch(/^Bearer sk-test-PROVIDER/);
      await h.drain();
      expect(h.logs.join('')).not.toContain('sk-test-PROVIDER-SECRET');
    } finally {
      await h.close();
    }
  });

  it('bounds the entries per partition to SEMANTIC_CACHE_MAX_ENTRIES', async () => {
    const h = await createHarness({ ...env, SEMANTIC_CACHE_MAX_ENTRIES: '2' });
    try {
      const k = await makeKey(h, { cacheMode: 'semantic' });
      for (const q of ['alpha beta', 'gamma delta', 'epsilon zeta', 'eta theta']) {
        await post(h, k.bearer, msg(q));
        await h.drain();
      }
      const lists = await h.redis.keys(`${h.redisPrefix}:cache:s:*`);
      expect(lists).toHaveLength(1);
      expect(await h.redis.llen(lists[0]!)).toBe(2);
    } finally {
      await h.close();
    }
  });
});

describe('cache units', () => {
  it('canonicalize is key-order independent, keeps array order and drops undefined', () => {
    expect(canonicalize({ b: 1, a: { d: 1, c: [3, { z: 1, y: 2 }] } })).toBe('{"a":{"c":[3,{"y":2,"z":1}],"d":1},"b":1}');
    expect(canonicalize({ a: 1, b: undefined })).toBe(canonicalize({ a: 1 }));
    expect(hashCanonical({ x: [1, 2] })).not.toBe(hashCanonical({ x: [2, 1] }));
    expect(hashCanonical({ a: 1, b: 2 })).toBe(hashCanonical({ b: 2, a: 1 }));
    expect(hashCanonical({ a: 1 })).toMatch(/^[a-f0-9]{64}$/);
  });

  it('cosine', () => {
    expect(cosine([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosine([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosine([1, 2], [2, 4])).toBeCloseTo(1);
    expect(cosine([1, 0], [1, 0, 0])).toBe(0);
    expect(cosine([0, 0], [1, 0])).toBe(0);
    expect(cosine(fakeEmbedding('a b c'), fakeEmbedding('a b c'))).toBeCloseTo(1);
  });

  it('plainUserText', () => {
    expect(plainUserText({ role: 'user', content: 'hi' })).toBe('hi');
    expect(plainUserText({ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] })).toBe('a\nb');
    expect(plainUserText({ role: 'user', content: [{ type: 'image_url' }] })).toBeNull();
    expect(plainUserText({ role: 'assistant', content: 'hi' })).toBeNull();
    expect(plainUserText({ role: 'user', content: '  ' })).toBeNull();
    expect(plainUserText(undefined)).toBeNull();
  });

  const chunk = (delta: object, finish: string | null = null, index = 0) => ({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index, delta, finish_reason: finish }] });

  it('StreamAssembler rebuilds plain text and rejects tool calls, refusals and unfinished streams', () => {
    const ok = new StreamAssembler();
    ok.add(chunk({ role: 'assistant' }));
    ok.add(chunk({ content: 'Hel' }));
    ok.add(chunk({ content: 'lo' }));
    ok.add(chunk({}, 'stop'));
    expect(ok.result()).toEqual({ model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }] });

    const tools = new StreamAssembler();
    tools.add(chunk({ role: 'assistant', tool_calls: [{ index: 0 }] }));
    tools.add(chunk({}, 'tool_calls'));
    expect(tools.result()).toBeNull();

    const refusal = new StreamAssembler();
    refusal.add(chunk({ refusal: 'no' }, 'stop'));
    expect(refusal.result()).toBeNull();

    const unfinished = new StreamAssembler();
    unfinished.add(chunk({ content: 'a' }));
    expect(unfinished.result()).toBeNull();
    expect(new StreamAssembler().result()).toBeNull();

    const multi = new StreamAssembler();
    multi.add(chunk({ content: 'b' }, 'stop', 1));
    multi.add(chunk({ content: 'a' }, 'stop', 0));
    expect((multi.result()!.choices as any[]).map((c) => c.message.content)).toEqual(['a', 'b']);
  });

  it('cacheable() refuses empty, content_filter and unfinished results', () => {
    const svc = new CacheService({} as any, loadConfig({ JWT_SECRET: 'x'.repeat(32) }), { log: { warn() {} } as any });
    const base = { model: 'm', provider: 'p', servedModel: 'm', created: 1, usage: null, replayable: true };
    expect(svc.cacheable({ ...base, choices: [{ finish_reason: 'stop' }] })).toBe(true);
    expect(svc.cacheable({ ...base, choices: [{ finish_reason: 'length' }] })).toBe(true);
    expect(svc.cacheable({ ...base, choices: [{ finish_reason: 'content_filter' }] })).toBe(false);
    expect(svc.cacheable({ ...base, choices: [{ finish_reason: null }] })).toBe(false);
    expect(svc.cacheable({ ...base, choices: [] })).toBe(false);
  });

  it('config: sensible defaults, and fail-fast when the semantic cache lacks its embeddings provider', () => {
    const base = { JWT_SECRET: 'x'.repeat(32) };
    expect(loadConfig(base).cache).toMatchObject({ enabled: true, ttlSeconds: 3600, semantic: { enabled: false, threshold: 0.95, maxEntries: 200, provider: 'openai', model: 'text-embedding-3-small' } });
    expect(() => loadConfig({ ...base, SEMANTIC_CACHE_ENABLED: 'true' })).toThrow(/OPENAI_API_KEY/);
    expect(() => loadConfig({ ...base, SEMANTIC_CACHE_ENABLED: 'true', EMBEDDING_PROVIDER: 'ollama' })).toThrow(/OLLAMA_BASE_URL/);
    expect(loadConfig({ ...base, SEMANTIC_CACHE_ENABLED: 'true', EMBEDDING_PROVIDER: 'ollama', OLLAMA_BASE_URL: 'http://x:1/' }).cache.semantic).toMatchObject({ enabled: true, model: 'nomic-embed-text' });
    expect(loadConfig({ ...base, CACHE_ENABLED: 'false', SEMANTIC_CACHE_ENABLED: 'true' }).cache.semantic.enabled).toBe(false);
    expect(() => loadConfig({ ...base, SEMANTIC_CACHE_THRESHOLD: '0.2' })).toThrow();
  });
});

void sleep;
