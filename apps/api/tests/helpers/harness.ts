import { Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { Redis, type RedisOptions } from 'ioredis';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../../src/app';
import { loadConfig, type Config } from '../../src/config/env';
import type { HealthChecks } from '../../src/controllers/health.controller';
import { createLogger } from '../../src/observability/logger';
import { createMemoryRepositories } from './memoryRepos';
import { startMockOpenAI, type MockUpstream } from './mockOpenAI';
import { startMockAnthropic, startMockGemini, startMockOllama } from './mockProviders';

export const PROVIDER_KEY = 'sk-test-PROVIDER-SECRET-1234567890';
export const JWT_SECRET = 'test-jwt-secret-0123456789abcdef0123456789';
export const ADMIN_EMAIL = 'admin@example.com';
export const ADMIN_PASSWORD = 'correct horse battery';

export interface Harness {
  app: Express;
  config: Config;
  upstream: MockUpstream;
  /** Fake Anthropic / Gemini / Ollama servers, present when requested via `opts.providers`. */
  mocks: Partial<Record<'anthropic' | 'gemini' | 'ollama', MockUpstream>>;
  repos: ReturnType<typeof createMemoryRepositories>;
  /** Raw log lines captured from the app logger. */
  logs: string[];
  /** Admin JWT (the first signup is the admin). */
  adminToken: string;
  adminId: string;
  /** A full-access gateway key (shown once at creation, like a real client would hold it). */
  key: string;
  keyId: string;
  /** "Bearer <key>" for gateway calls. */
  bearer: string;
  /** Mutable clock used by the app (key expiry tests). */
  clock: { now: Date };
  /** The Redis client the app uses, and this harness' private key namespace in it. */
  redis: Redis;
  redisPrefix: string;
  /** Wait for in-flight usage/cost writes (they are deliberately not awaited by requests). */
  drain(): Promise<void>;
  close(): Promise<void>;
}

export async function createHarness(
  env: Record<string, string | undefined> = {},
  healthChecks: HealthChecks = {},
  opts: { skipBootstrap?: boolean; embedder?: import('../../src/providers/embedding').Embedder | null; windowMs?: number; redisUrl?: string; redisOptions?: RedisOptions; providers?: Array<'anthropic' | 'gemini' | 'ollama'> } = {},
): Promise<Harness> {
  const upstream = await startMockOpenAI();
  const mocks: Harness['mocks'] = {};
  const providerEnv: Record<string, string> = {};
  for (const name of opts.providers ?? []) {
    if (name === 'anthropic') {
      mocks.anthropic = await startMockAnthropic();
      Object.assign(providerEnv, { ANTHROPIC_API_KEY: 'sk-ant-test-SECRET', ANTHROPIC_BASE_URL: mocks.anthropic.url, ANTHROPIC_MODELS: 'claude-x' });
    } else if (name === 'gemini') {
      mocks.gemini = await startMockGemini();
      Object.assign(providerEnv, { GEMINI_API_KEY: 'gem-test-SECRET', GEMINI_BASE_URL: mocks.gemini.url, GEMINI_MODELS: 'gemini-x' });
    } else {
      mocks.ollama = await startMockOllama();
      Object.assign(providerEnv, { OLLAMA_BASE_URL: mocks.ollama.url, OLLAMA_MODELS: 'llama-x' });
    }
  }

  const logs: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      logs.push(chunk.toString('utf8'));
      cb();
    },
  });

  const config = loadConfig({
    NODE_ENV: 'test',
    OPENAI_API_KEY: PROVIDER_KEY,
    OPENAI_BASE_URL: upstream.url,
    OPENAI_MODELS: 'gpt-4o-mini,gpt-4o,o1-mini',
    UPSTREAM_TIMEOUT_MS: '2000',
    STREAM_IDLE_TIMEOUT_MS: '2000',
    // Neutral resilience defaults: the older suites assert single-attempt behaviour against one provider
    // that they deliberately make fail. Resilience tests (routing.test.ts) override these.
    RETRY_MAX_ATTEMPTS: '1',
    RETRY_BASE_DELAY_MS: '1',
    BREAKER_FAILURE_THRESHOLD: '1000',
    JWT_SECRET,
    ...providerEnv,
    ...env,
  });
  const logger = createLogger({ level: 'info' }, sink);
  const repos = createMemoryRepositories();
  const clock = { now: new Date() };
  const redisPrefix = `t:${randomUUID()}`; // each harness owns an isolated slice of the shared test Redis
  const redis = new Redis(opts.redisUrl ?? process.env.REDIS_TEST_URL!, { maxRetriesPerRequest: 1, ...opts.redisOptions });
  redis.on('error', () => undefined);
  const app = createApp({
    config, logger, repositories: repos, healthChecks, clock: () => clock.now,
    redis, redisPrefix, rateLimitWindowMs: opts.windowMs,
    ...(opts.embedder !== undefined ? { embedder: opts.embedder } : {}),
  });

  const h: Harness = {
    app,
    config,
    upstream,
    mocks,
    repos,
    logs,
    adminToken: '',
    adminId: '',
    key: '',
    keyId: '',
    bearer: '',
    clock,
    redis,
    redisPrefix,
    drain: () => (app.locals.drain as () => Promise<void>)(),
    close: async () => {
      await (app.locals.drain as () => Promise<void>)().catch(() => undefined);
      redis.disconnect();
      await upstream.close();
      await Promise.all(Object.values(mocks).map((m) => m!.close()));
    },
  };

  if (!opts.skipBootstrap) {
    const signup = await request(app).post('/admin/auth/signup').send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
    h.adminToken = signup.body.token;
    h.adminId = signup.body.user.id;
    const created = await request(app)
      .post('/admin/keys')
      .set('Authorization', `Bearer ${h.adminToken}`)
      .send({ name: 'test-key' });
    h.key = created.body.key;
    h.keyId = created.body.id;
    h.bearer = `Bearer ${h.key}`;
    logs.length = 0; // tests assert on log lines produced by *their* requests only
  }
  return h;
}

/** supertest against the app, pre-authenticated with the harness' gateway key. */
export const gw = (h: Pick<Harness, 'app' | 'bearer'>) => {
  const r = request(h.app);
  return {
    get: (url: string) => r.get(url).set('Authorization', h.bearer),
    post: (url: string) => r.post(url).set('Authorization', h.bearer),
  };
};

/** supertest against /admin, pre-authenticated with the admin JWT. */
export const admin = (h: Pick<Harness, 'app' | 'adminToken'>, token = h.adminToken) => {
  const r = request(h.app);
  const auth = `Bearer ${token}`;
  return {
    get: (url: string) => r.get(url).set('Authorization', auth),
    post: (url: string) => r.post(url).set('Authorization', auth),
    patch: (url: string) => r.patch(url).set('Authorization', auth),
    put: (url: string) => r.put(url).set('Authorization', auth),
    delete: (url: string) => r.delete(url).set('Authorization', auth),
  };
};

/** Create a gateway key through the admin API and return it with its ready-to-use Authorization header. */
export async function makeKey(h: Pick<Harness, 'app' | 'adminToken'>, body: Record<string, unknown> = {}) {
  const res = await admin(h).post('/admin/keys').send({ name: 'k', ...body });
  return { id: res.body.id as string, key: res.body.key as string, bearer: `Bearer ${res.body.key}` };
}

/** Append a price row (USD per 1M tokens) through the admin API. */
export function setPrice(h: Pick<Harness, 'app' | 'adminToken'>, model: string, input: number, output: number, effectiveFrom?: string, provider = 'openai') {
  return admin(h).put('/admin/pricing').send({ provider, model, inputPer1MTokensUsd: input, outputPer1MTokensUsd: output, ...(effectiveFrom ? { effectiveFrom } : {}) });
}

export const chatBody = (over: Record<string, unknown> = {}) => ({
  model: 'gpt-4o-mini',
  messages: [{ role: 'user', content: 'hi' }],
  ...over,
});

/** Parse an SSE response body into its `data:` payloads. */
export function parseSseText(text: string): string[] {
  return text
    .split('\n\n')
    .map((b) => b.trim())
    .filter((b) => b.startsWith('data:'))
    .map((b) => b.slice(5).trim());
}
