import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { admin, chatBody, createHarness, makeKey, parseSseText, setPrice, ADMIN_PASSWORD, type Harness } from './helpers/harness';

const RES = { RETRY_MAX_ATTEMPTS: '2', RETRY_BASE_DELAY_MS: '1', RETRY_MAX_DELAY_MS: '50', BREAKER_FAILURE_THRESHOLD: '1000' };
const ALL = ['anthropic', 'gemini', 'ollama'] as const;

const post = (h: Harness, body: Record<string, unknown> = chatBody(), bearer = h.bearer) =>
  request(h.app).post('/v1/chat/completions').set('Authorization', bearer).send(body);
const putRoute = (h: Harness, alias: string, targets: Array<[string, string]>) =>
  admin(h).put(`/admin/routes/${alias}`).send({ targets: targets.map(([provider, model]) => ({ provider, model })) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const upstreamModels = (m: { requests: Array<{ body: any }> }) => m.requests.map((r) => r.body?.model);

describe('direct routing (no alias)', () => {
  it.each([
    ['claude-x', 'anthropic', '/v1/messages'],
    ['gemini-x', 'gemini', ':generateContent'],
    ['llama-x', 'ollama', '/api/chat'],
  ] as const)('%s goes to %s, answered in OpenAI format', async (model, provider, urlPart) => {
    const h = await createHarness({ ...RES }, {}, { providers: [...ALL] });
    try {
      const res = await post(h, chatBody({ model }));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'Hello from mock' }, finish_reason: 'stop' }] });
      expect(res.headers['x-gatewayx-provider']).toBe(provider);
      expect(h.mocks[provider]!.requests.at(-1)!.url).toContain(urlPart);
      expect(h.upstream.requests).toHaveLength(0); // the OpenAI mock was never involved
    } finally {
      await h.close();
    }
  });

  it('an unlisted model still goes to OpenAI unchanged (backward compatible with Phase 1)', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      expect((await post(h, chatBody({ model: 'some-unlisted-model' }))).status).toBe(200);
      expect(upstreamModels(h.upstream)).toEqual(['some-unlisted-model']);
      expect(h.mocks.anthropic!.requests).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it("uses each provider's own credential and never forwards the client's key", async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic', 'gemini'] });
    try {
      await post(h, chatBody({ model: 'claude-x' }));
      await post(h, chatBody({ model: 'gemini-x' }));
      const a = h.mocks.anthropic!.requests[0]!.headers;
      const g = h.mocks.gemini!.requests[0]!;
      expect(a['x-api-key']).toBe('sk-ant-test-SECRET');
      expect(a['anthropic-version']).toBe('2023-06-01');
      expect(a.authorization).toBeUndefined();
      expect(g.headers['x-goog-api-key']).toBe('gem-test-SECRET');
      expect(g.url).not.toContain('SECRET'); // key is a header, never part of the URL
      expect(JSON.stringify([a, g.headers])).not.toContain(h.key);
    } finally {
      await h.close();
    }
  });

  it('GET /v1/models lists every configured provider\'s models and the aliases, filtered by the key\'s allow-list', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: [...ALL] });
    try {
      await putRoute(h, 'smart', [['anthropic', 'claude-x']]);
      const all = (await request(h.app).get('/v1/models').set('Authorization', h.bearer)).body.data;
      expect(all.map((m: any) => [m.id, m.owned_by]).sort()).toEqual(
        [['claude-x', 'anthropic'], ['gemini-x', 'gemini'], ['gpt-4o', 'openai'], ['gpt-4o-mini', 'openai'], ['llama-x', 'ollama'], ['o1-mini', 'openai'], ['smart', 'gatewayx']].sort(),
      );
      const k = await makeKey(h, { allowedModels: ['smart', 'gemini-*'] });
      const some = (await request(h.app).get('/v1/models').set('Authorization', k.bearer)).body.data;
      expect(some.map((m: any) => m.id).sort()).toEqual(['gemini-x', 'smart']);
    } finally {
      await h.close();
    }
  });

  it('unconfigured providers never claim models', async () => {
    const h = await createHarness({ ...RES });
    try {
      const ids = (await request(h.app).get('/v1/models').set('Authorization', h.bearer)).body.data.map((m: any) => m.id);
      expect(ids).not.toContain('claude-x');
      expect((await admin(h).get('/admin/providers')).body.data.map((p: any) => p.name)).toEqual(['openai']);
    } finally {
      await h.close();
    }
  });
});

describe('aliases', () => {
  it('an alias is translated to its target: the provider sees the target model, the log keeps the alias', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'cheap', [['anthropic', 'usage-1000-500']]);
      await setPrice(h, 'usage-1000-500', 0.15, 0.6, '2026-01-01T00:00:00Z', 'anthropic'); // priced by provider + TARGET model
      const res = await post(h, chatBody({ model: 'cheap' }));
      expect(res.status).toBe(200);
      expect(upstreamModels(h.mocks.anthropic!)).toEqual(['usage-1000-500']);
      expect(res.headers['x-gatewayx-model']).toBe('usage-1000-500');
      expect(res.headers['x-gatewayx-attempts']).toBe('1');

      await h.drain();
      expect(h.repos.usage.logs.at(-1)).toMatchObject({ model: 'cheap', provider: 'anthropic', attempts: 1, outcome: 'ok', inputTokens: 1000, outputTokens: 500, costMicros: 450 });
    } finally {
      await h.close();
    }
  });

  it('an alias shadows a real model of the same name (that is how a normal model gets a fallback)', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'gpt-4o-mini', [['anthropic', 'claude-x']]);
      const res = await post(h, chatBody({ model: 'gpt-4o-mini' }));
      expect(res.headers['x-gatewayx-provider']).toBe('anthropic');
      expect(h.upstream.requests).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it('edits take effect immediately, without a restart; deleting restores direct handling', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic', 'gemini'] });
    try {
      await putRoute(h, 'smart', [['anthropic', 'claude-x']]);
      expect((await post(h, chatBody({ model: 'smart' }))).headers['x-gatewayx-provider']).toBe('anthropic');
      await putRoute(h, 'smart', [['gemini', 'gemini-x']]);
      expect((await post(h, chatBody({ model: 'smart' }))).headers['x-gatewayx-provider']).toBe('gemini');
      expect((await admin(h).delete('/admin/routes/smart')).status).toBe(204);
      const res = await post(h, chatBody({ model: 'smart' }));
      expect(res.headers['x-gatewayx-provider']).toBe('openai'); // plain unlisted model again
      expect(upstreamModels(h.upstream)).toEqual(['smart']);
    } finally {
      await h.close();
    }
  });

  it("a key's allow-list is matched against the name the client uses (the alias), not the target", async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'smart', [['anthropic', 'claude-x']]);
      const k = await makeKey(h, { allowedModels: ['smart'] });
      expect((await post(h, chatBody({ model: 'smart' }), k.bearer)).status).toBe(200);
      const denied = await post(h, chatBody({ model: 'claude-x' }), k.bearer);
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe('model_not_allowed');
    } finally {
      await h.close();
    }
  });
});

describe('retries and fallback chains', () => {
  it('retries a transient failure on the same provider', async () => {
    const h = await createHarness({ ...RES });
    try {
      await putRoute(h, 'svc', [['openai', 'flaky-1']]);
      const res = await post(h, chatBody({ model: 'svc' }));
      expect(res.status).toBe(200);
      expect(res.headers['x-gatewayx-attempts']).toBe('2');
      expect(upstreamModels(h.upstream)).toEqual(['flaky-1', 'flaky-1']);
      await h.drain();
      expect(h.repos.usage.logs.at(-1)).toMatchObject({ attempts: 2, outcome: 'ok' });
    } finally {
      await h.close();
    }
  });

  it('falls back to the next provider after the retries are exhausted; the client just sees a 200', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'svc', [['openai', 'err-500'], ['anthropic', 'claude-x']]);
      const res = await post(h, chatBody({ model: 'svc' }));
      expect(res.status).toBe(200);
      expect(res.headers['x-gatewayx-provider']).toBe('anthropic');
      expect(res.headers['x-gatewayx-attempts']).toBe('3'); // openai x2 + anthropic x1
      expect(h.upstream.requests).toHaveLength(2);
      await h.drain();
      expect(h.repos.usage.logs.at(-1)).toMatchObject({ provider: 'anthropic', attempts: 3, outcome: 'ok', status: 200 });
    } finally {
      await h.close();
    }
  });

  it('does not retry or fall back on a caller error (400): another provider would not fix it', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'svc', [['openai', 'err-400'], ['anthropic', 'claude-x']]);
      const res = await post(h, chatBody({ model: 'svc' }));
      expect(res.status).toBe(400);
      expect(res.body.error.type).toBe('invalid_request_error');
      expect(h.upstream.requests).toHaveLength(1);
      expect(h.mocks.anthropic!.requests).toHaveLength(0);
      await h.drain();
      expect(h.repos.usage.logs.at(-1)).toMatchObject({ outcome: 'error', status: 400, attempts: 1 });
    } finally {
      await h.close();
    }
  });

  it('a request the first provider cannot translate (tools) skips to a provider that can, without a network call', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'svc', [['anthropic', 'claude-x'], ['openai', 'gpt-4o-mini']]);
      const res = await post(h, chatBody({ model: 'svc', tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] }));
      expect(res.status).toBe(200);
      expect(res.headers['x-gatewayx-provider']).toBe('openai');
      expect(h.mocks.anthropic!.requests).toHaveLength(0);
      expect(h.upstream.requests[0]!.body.tools).toHaveLength(1); // OpenAI received the tools untouched
    } finally {
      await h.close();
    }
  });

  it('with no capable provider left, the client gets the clear 400 (never a silently dropped feature)', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      const res = await post(h, chatBody({ model: 'claude-x', tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] }));
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ type: 'invalid_request_error', code: 'unsupported_by_provider' });
      expect(h.mocks.anthropic!.requests).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it("the gateway's own bad credentials at one provider (401) are hidden from the client when another provider can serve", async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'svc', [['anthropic', 'err-401'], ['openai', 'gpt-4o-mini']]);
      const res = await post(h, chatBody({ model: 'svc' }));
      expect(res.status).toBe(200);
      expect(h.mocks.anthropic!.requests).toHaveLength(1); // credentials errors are not retried
      expect(h.logs.join('')).not.toMatch(/sk-ant-test-SECRET|org-SECRET123/);
    } finally {
      await h.close();
    }
  });

  it('an unknown model at one provider (404) falls through to the next', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['ollama'] });
    try {
      await putRoute(h, 'svc', [['ollama', 'missing-model'], ['openai', 'gpt-4o-mini']]);
      const res = await post(h, chatBody({ model: 'svc' }));
      expect(res.status).toBe(200);
      expect(res.headers['x-gatewayx-provider']).toBe('openai');
    } finally {
      await h.close();
    }
  });

  it('a 429 whose Retry-After exceeds the max retry delay is not waited out: straight to the next provider', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'svc', [['openai', 'err-429'], ['anthropic', 'claude-x']]); // mock sends Retry-After: 7
      const t0 = Date.now();
      const res = await post(h, chatBody({ model: 'svc' }));
      expect(res.status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(1500);
      expect(h.upstream.requests).toHaveLength(1);
      expect(res.headers['x-gatewayx-attempts']).toBe('2');
    } finally {
      await h.close();
    }
  });

  it('when every target fails: OpenAI-shaped 502, nothing secret in the body or the logs, attempts recorded', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'svc', [['openai', 'err-500'], ['anthropic', 'err-500']]);
      const res = await post(h, chatBody({ model: 'svc' }));
      expect(res.status).toBe(502);
      expect(res.body.error).toMatchObject({ type: 'api_error', code: 'upstream_error' });
      expect(JSON.stringify(res.body) + h.logs.join('')).not.toMatch(/SECRET|sk-live|sk-ant/);
      await h.drain();
      expect(h.repos.usage.logs.at(-1)).toMatchObject({ outcome: 'error', status: 502, attempts: 4, costMicros: 0 });
      expect((await admin(h).get('/admin/logs')).body.data[0]).toMatchObject({ attempts: 4 });
    } finally {
      await h.close();
    }
  });

  it('a request rejected before any provider call (rate limit) records 0 attempts', async () => {
    const h = await createHarness({ ...RES });
    try {
      const k = await makeKey(h, { rateLimit: { rpm: 1 } });
      await post(h, chatBody(), k.bearer);
      await post(h, chatBody(), k.bearer);
      await h.drain();
      expect(h.repos.usage.logs.at(-1)).toMatchObject({ outcome: 'rate_limited', attempts: 0 });
    } finally {
      await h.close();
    }
  });
});

describe('circuit breaker (HTTP)', () => {
  const CB = { ...RES, RETRY_MAX_ATTEMPTS: '1', BREAKER_FAILURE_THRESHOLD: '2', BREAKER_COOLDOWN_MS: '400' };

  it('opens after repeated failures, shields the failing provider, then half-opens and recovers', async () => {
    const h = await createHarness(CB, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'svc', [['openai', 'flaky-2'], ['anthropic', 'claude-x']]);
      const providerOf = async () => (await post(h, chatBody({ model: 'svc' }))).headers['x-gatewayx-provider'];

      expect(await providerOf()).toBe('anthropic'); // openai failure 1
      expect(await providerOf()).toBe('anthropic'); // openai failure 2 -> circuit opens
      expect(h.upstream.requests).toHaveLength(2);

      expect(await providerOf()).toBe('anthropic'); // openai is skipped, not called
      expect(h.upstream.requests).toHaveLength(2);
      const open = (await admin(h).get('/admin/providers')).body.data.find((p: any) => p.name === 'openai');
      expect(open.circuit).toMatchObject({ state: 'open', opens: 1, failures: 2, lastErrorCode: 'upstream_error' });
      expect(open.circuit.retryAfterMs).toBeGreaterThan(0);

      await sleep(450); // cooldown over: the next request is the probe, and flaky-2 now succeeds
      expect(await providerOf()).toBe('openai');
      expect(h.upstream.requests).toHaveLength(3);
      const closed = (await admin(h).get('/admin/providers')).body.data.find((p: any) => p.name === 'openai');
      expect(closed.circuit.state).toBe('closed');
      expect(await providerOf()).toBe('openai');
    } finally {
      await h.close();
    }
  });

  it('with nothing else to try, an open circuit answers 503 circuit_open + Retry-After and does not touch the provider', async () => {
    const h = await createHarness(CB);
    try {
      await putRoute(h, 'solo', [['openai', 'err-500']]);
      expect((await post(h, chatBody({ model: 'solo' }))).status).toBe(502);
      expect((await post(h, chatBody({ model: 'solo' }))).status).toBe(502);
      const res = await post(h, chatBody({ model: 'solo' }));
      expect(res.status).toBe(503);
      expect(res.body.error).toMatchObject({ type: 'provider_unavailable', code: 'circuit_open' });
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(h.upstream.requests).toHaveLength(2);
      await h.drain();
      expect(h.repos.usage.logs.at(-1)).toMatchObject({ status: 503, errorCode: 'circuit_open', attempts: 0 });
    } finally {
      await h.close();
    }
  });

  it("a caller's 400s never open the circuit", async () => {
    const h = await createHarness(CB);
    try {
      for (let i = 0; i < 5; i++) expect((await post(h, chatBody({ model: 'err-400' }))).status).toBe(400);
      expect((await post(h, chatBody({ model: 'gpt-4o-mini' }))).status).toBe(200);
      expect((await admin(h).get('/admin/providers')).body.data[0].circuit.state).toBe('closed');
    } finally {
      await h.close();
    }
  });
});

describe('streaming through the router (HTTP)', () => {
  const stream = (h: Harness, model: string, extra: Record<string, unknown> = {}) => post(h, chatBody({ model, stream: true, ...extra }));
  const contents = (events: string[]) =>
    events.filter((e) => e !== '[DONE]').map((e) => JSON.parse(e)).flatMap((j) => (j.choices ?? []).map((c: any) => c.delta?.content ?? '')).join('');

  it.each([['claude-x', 'anthropic'], ['gemini-x', 'gemini'], ['llama-x', 'ollama']] as const)('%s streams as OpenAI SSE, ends with [DONE], and hides the usage chunk the client did not ask for', async (model, provider) => {
    const h = await createHarness({ ...RES }, {}, { providers: [...ALL] });
    try {
      const res = await stream(h, model);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/text\/event-stream/);
      expect(res.headers['x-gatewayx-provider']).toBe(provider);
      const events = parseSseText(res.text);
      expect(events.at(-1)).toBe('[DONE]');
      expect(contents(events)).toBe('Hello world');
      expect(events.some((e) => e !== '[DONE]' && JSON.parse(e).usage)).toBe(false);
      await h.drain();
      expect(h.repos.usage.logs.at(-1)).toMatchObject({ provider, stream: true, outcome: 'ok', usageSource: 'provider', inputTokens: 3, outputTokens: 4 });
    } finally {
      await h.close();
    }
  });

  it('a client that asks for include_usage gets the usage chunk', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'cheap', [['anthropic', 'usage-11-22']]);
      const events = parseSseText((await stream(h, 'cheap', { stream_options: { include_usage: true } })).text).filter((e) => e !== '[DONE]').map((e) => JSON.parse(e));
      expect(events.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 } });
    } finally {
      await h.close();
    }
  });

  it('falls back when the first provider fails BEFORE any output: the client still gets a clean 200 stream', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'svc', [['openai', 'stream-early-error'], ['anthropic', 'claude-x']]);
      const res = await stream(h, 'svc');
      expect(res.status).toBe(200);
      expect(res.headers['x-gatewayx-provider']).toBe('anthropic');
      expect(res.headers['x-gatewayx-attempts']).toBe('3');
      expect(contents(parseSseText(res.text))).toBe('Hello world');
    } finally {
      await h.close();
    }
  });

  it('does NOT switch provider after output has started: partial text, one error event, [DONE]; the second provider is never called', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'svc', [['anthropic', 'stream-embedded-error'], ['openai', 'gpt-4o-mini']]);
      const res = await stream(h, 'svc');
      expect(res.status).toBe(200);
      const events = parseSseText(res.text);
      expect(contents(events.slice(0, -2))).toBe('Hel');
      expect(JSON.parse(events.at(-2)!)).toMatchObject({ error: { type: 'api_error', code: 'upstream_stream_error' } });
      expect(events.at(-1)).toBe('[DONE]');
      expect(h.upstream.requests).toHaveLength(0);
      await h.drain();
      expect(h.repos.usage.logs.at(-1)).toMatchObject({ provider: 'anthropic', outcome: 'error', errorCode: 'upstream_stream_error', attempts: 1 });
    } finally {
      await h.close();
    }
  });

  it('every target failing before output gives a normal JSON error status (not an SSE body)', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'svc', [['openai', 'err-500'], ['anthropic', 'err-500']]);
      const res = await stream(h, 'svc');
      expect(res.status).toBe(502);
      expect(res.headers['content-type']).toMatch(/json/);
    } finally {
      await h.close();
    }
  });

  it('streams tool requests to a provider that supports them when the first one cannot', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      await putRoute(h, 'svc', [['anthropic', 'claude-x'], ['openai', 'gpt-4o-mini']]);
      const res = await stream(h, 'svc', { tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] });
      expect(res.status).toBe(200);
      expect(res.headers['x-gatewayx-provider']).toBe('openai');
      expect(h.mocks.anthropic!.requests).toHaveLength(0);
    } finally {
      await h.close();
    }
  });
});

describe('admin: routes and providers', () => {
  it('require an admin (401 without a token, 403 for members)', async () => {
    const h = await createHarness({ ...RES, ALLOW_SIGNUP: 'true' });
    try {
      expect((await request(h.app).get('/admin/routes')).status).toBe(401);
      const member = await request(h.app).post('/admin/auth/signup').send({ email: 'm@example.com', password: ADMIN_PASSWORD });
      const as = admin(h, member.body.token);
      for (const res of [
        await as.get('/admin/routes'),
        await as.put('/admin/routes/x').send({ targets: [{ provider: 'openai', model: 'm' }] }),
        await as.delete('/admin/routes/x'),
        await as.get('/admin/providers'),
      ]) {
        expect(res.status).toBe(403);
      }
    } finally {
      await h.close();
    }
  });

  it('PUT creates (201) then replaces (200); GET lists them sorted with timestamps', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: ['anthropic'] });
    try {
      const first = await admin(h).put('/admin/routes/zeta').send({ description: 'v1', targets: [{ provider: 'openai', model: 'gpt-4o' }] });
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({ alias: 'zeta', description: 'v1', targets: [{ provider: 'openai', model: 'gpt-4o' }] });
      const second = await admin(h).put('/admin/routes/zeta').send({ targets: [{ provider: 'anthropic', model: 'claude-x' }, { provider: 'openai', model: 'gpt-4o' }] });
      expect(second.status).toBe(200);
      expect(second.body.description).toBeNull();
      expect(second.body.createdAt).toBe(first.body.createdAt);
      await putRoute(h, 'alpha', [['openai', 'gpt-4o']]);
      const list = (await admin(h).get('/admin/routes')).body.data;
      expect(list.map((r: any) => r.alias)).toEqual(['alpha', 'zeta']);
      expect(list[1].targets).toHaveLength(2);
    } finally {
      await h.close();
    }
  });

  it.each([
    ['unknown provider', 'x', { targets: [{ provider: 'nope', model: 'm' }] }, 'provider_not_configured', 'targets.0.provider'],
    ['provider that is not configured', 'x', { targets: [{ provider: 'anthropic', model: 'm' }] }, 'provider_not_configured', 'targets.0.provider'],
    ['no targets', 'x', { targets: [] }, 'invalid_value', 'targets'],
    ['too many targets', 'x', { targets: Array.from({ length: 6 }, () => ({ provider: 'openai', model: 'm' })) }, 'invalid_value', 'targets'],
    ['empty model', 'x', { targets: [{ provider: 'openai', model: '' }] }, 'invalid_value', 'targets.0.model'],
    ['unexpected field', 'x', { targets: [{ provider: 'openai', model: 'm' }], enabled: true }, 'invalid_value', null],
    ['bad alias', 'bad%20alias!', { targets: [{ provider: 'openai', model: 'm' }] }, 'invalid_value', null],
  ])('rejects %s with 400', async (_label, alias, body, code, param) => {
    const h = await createHarness({ ...RES });
    try {
      const res = await admin(h).put(`/admin/routes/${alias}`).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ type: 'invalid_request_error', code, param });
    } finally {
      await h.close();
    }
  });

  it('DELETE returns 204, then 404 route_not_found', async () => {
    const h = await createHarness({ ...RES });
    try {
      await putRoute(h, 'gone', [['openai', 'gpt-4o']]);
      expect((await admin(h).delete('/admin/routes/gone')).status).toBe(204);
      const again = await admin(h).delete('/admin/routes/gone');
      expect(again.status).toBe(404);
      expect(again.body.error.code).toBe('route_not_found');
    } finally {
      await h.close();
    }
  });

  it('GET /admin/providers reports configuration, models and circuit state', async () => {
    const h = await createHarness({ ...RES }, {}, { providers: [...ALL] });
    try {
      const data = (await admin(h).get('/admin/providers')).body.data;
      expect(data.map((p: any) => p.name)).toEqual(['openai', 'anthropic', 'gemini', 'ollama']);
      expect(data.find((p: any) => p.name === 'anthropic')).toMatchObject({ configured: true, models: ['claude-x'], circuit: { state: 'closed', consecutiveFailures: 0 } });
      expect(JSON.stringify(data)).not.toMatch(/SECRET/);
    } finally {
      await h.close();
    }
  });
});
