import { z } from 'zod';

/**
 * Environment is validated once at startup. A bad value fails fast with a readable message
 * instead of surfacing later as a confusing runtime error.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  MONGO_URL: z.string().min(1).default('mongodb://localhost:27017/gatewayx'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

  OPENAI_API_KEY: z.string().min(1).optional(),
  OPENAI_BASE_URL: z.string().url().default('https://api.openai.com/v1'),
  OPENAI_MODELS: z.string().default('gpt-4o-mini'),

  // Other providers. Each is enabled only when configured: ANTHROPIC_API_KEY / GEMINI_API_KEY / OLLAMA_BASE_URL.
  // Model ids change often: list the ones you actually use (they decide which provider a bare model name routes to).
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  ANTHROPIC_BASE_URL: z.string().url().default('https://api.anthropic.com'),
  ANTHROPIC_MODELS: z.string().default('claude-sonnet-5-5,claude-haiku-5-5'),
  // Anthropic requires max_tokens on every call; used when the client sends none.
  ANTHROPIC_DEFAULT_MAX_TOKENS: z.coerce.number().int().min(1).max(200_000).default(4096),
  GEMINI_API_KEY: z.string().min(1).optional(),
  GEMINI_BASE_URL: z.string().url().default('https://generativelanguage.googleapis.com'),
  GEMINI_MODELS: z.string().default('gemini-2.5-flash'),
  OLLAMA_BASE_URL: z.string().url().optional(),
  OLLAMA_MODELS: z.string().default('llama3.2'),

  // Resilience. Retries are per target; after the last one the next target of the chain is tried.
  RETRY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(2),
  RETRY_BASE_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(250),
  RETRY_MAX_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(3000),
  // No NEW attempt is started once a request has been running this long (an attempt in flight is bounded by UPSTREAM_TIMEOUT_MS).
  TOTAL_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(1000).default(5),
  BREAKER_COOLDOWN_MS: z.coerce.number().int().min(1).default(30_000),

  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  STREAM_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  MAX_BODY_BYTES: z.coerce.number().int().positive().default(5 * 1024 * 1024),

  // What to do when Redis is unreachable. "open": keep serving (rate limits and budgets are not
  // enforced while Redis is down, loudly logged). "closed": refuse requests with 503.
  RATE_LIMIT_FAIL_MODE: z.enum(['open', 'closed']).default('open'),
  // TPM reservation when a request sets no max_tokens: assumed output size (corrected after the response).
  DEFAULT_OUTPUT_TOKENS_ESTIMATE: z.coerce.number().int().min(1).max(100_000).default(512),
  // Request-log retention (MongoDB TTL index). Daily usage rollups are kept indefinitely.
  LOG_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),

  // Response cache. Exact-match caching is on by default but only ever applies to requests with temperature 0.
  CACHE_ENABLED: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  CACHE_TTL_SECONDS: z.coerce.number().int().min(1).max(30 * 24 * 3600).default(3600),
  CACHE_MAX_ENTRY_BYTES: z.coerce.number().int().min(1024).max(10 * 1024 * 1024).default(262_144),
  // Semantic cache: opt-in globally AND per API key (cacheMode "semantic"). Needs an embeddings provider.
  SEMANTIC_CACHE_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  // Cosine similarity needed for a semantic hit. NOT calibrated against real traffic: tune it on yours.
  SEMANTIC_CACHE_THRESHOLD: z.coerce.number().min(0.5).max(1).default(0.95),
  SEMANTIC_CACHE_MAX_ENTRIES: z.coerce.number().int().min(1).max(5000).default(200),
  EMBEDDING_PROVIDER: z.enum(['openai', 'ollama']).default('openai'),
  EMBEDDING_MODEL: z.string().min(1).optional(),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().min(1).max(8192).optional(),
  EMBEDDING_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(3000),

  // Guardrails (defaults for every key; a key can override them). PII: off | redact | block. Injection: off | flag | block.
  PII_MODE: z.enum(['off', 'redact', 'block']).default('off'),
  INJECTION_MODE: z.enum(['off', 'flag', 'block']).default('flag'),
  // Largest max_tokens a request may ask for (also applied when the client sends none). Unset = no gateway-wide cap.
  MAX_OUTPUT_TOKENS_LIMIT: z.coerce.number().int().min(1).max(10_000_000).optional(),

  // Prometheus /metrics. With METRICS_TOKEN set, scrapers must send "Authorization: Bearer <token>".
  METRICS_ENABLED: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  METRICS_TOKEN: z.string().min(16, 'METRICS_TOKEN must be at least 16 characters').optional(),

  // No default on purpose: a guessable default signing secret would be a silent vulnerability.
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters (try: openssl rand -hex 32)'),
  JWT_TTL_SECONDS: z.coerce.number().int().min(60).max(30 * 24 * 3600).default(8 * 3600),
  // The very first signup always works (it becomes the admin); later signups need this flag.
  ALLOW_SIGNUP: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

export interface Config {
  env: 'development' | 'test' | 'production';
  port: number;
  logLevel: string;
  mongoUrl: string;
  redisUrl: string;
  openai: {
    apiKey?: string;
    baseUrl: string;
    models: string[];
  };
  anthropic: { apiKey?: string; baseUrl: string; models: string[]; defaultMaxTokens: number };
  gemini: { apiKey?: string; baseUrl: string; models: string[] };
  ollama: { baseUrl?: string; models: string[] };
  resilience: {
    maxAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
    totalTimeoutMs: number;
    breakerFailureThreshold: number;
    breakerCooldownMs: number;
  };
  timeouts: {
    upstreamMs: number;
    streamIdleMs: number;
  };
  maxBodyBytes: number;
  limits: {
    failMode: 'open' | 'closed';
    defaultOutputTokens: number;
  };
  logRetentionDays: number;
  guardrails: {
    pii: 'off' | 'redact' | 'block';
    injection: 'off' | 'flag' | 'block';
    maxOutputTokens: number | null;
  };
  metrics: { enabled: boolean; token?: string };
  cache: {
    enabled: boolean;
    ttlSeconds: number;
    maxEntryBytes: number;
    semantic: {
      enabled: boolean;
      threshold: number;
      maxEntries: number;
      provider: 'openai' | 'ollama';
      model: string;
      dimensions?: number;
      timeoutMs: number;
    };
  };
  auth: {
    jwtSecret: string;
    jwtTtlSeconds: number;
    allowSignup: boolean;
  };
}

/** `KEY=` in a .env / compose file yields an empty string; treat that as "unset". */
function dropEmpty(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && v.trim() !== '') out[k] = v.trim();
  }
  return out;
}

const trimSlash = (u: string) => u.replace(/\/+$/, '');
const list = (v: string) => v.split(',').map((m) => m.trim()).filter(Boolean);

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = envSchema.safeParse(dropEmpty(env));
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  const e = parsed.data;
  if (e.CACHE_ENABLED && e.SEMANTIC_CACHE_ENABLED) {
    if (e.EMBEDDING_PROVIDER === 'openai' && !e.OPENAI_API_KEY) {
      throw new Error('Invalid environment configuration:\n  - SEMANTIC_CACHE_ENABLED=true with EMBEDDING_PROVIDER=openai requires OPENAI_API_KEY');
    }
    if (e.EMBEDDING_PROVIDER === 'ollama' && !e.OLLAMA_BASE_URL) {
      throw new Error('Invalid environment configuration:\n  - SEMANTIC_CACHE_ENABLED=true with EMBEDDING_PROVIDER=ollama requires OLLAMA_BASE_URL');
    }
  }
  return {
    env: e.NODE_ENV,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    mongoUrl: e.MONGO_URL,
    redisUrl: e.REDIS_URL,
    openai: {
      apiKey: e.OPENAI_API_KEY,
      baseUrl: e.OPENAI_BASE_URL.replace(/\/+$/, ''),
      models: e.OPENAI_MODELS.split(',')
        .map((m) => m.trim())
        .filter(Boolean),
    },
    anthropic: { apiKey: e.ANTHROPIC_API_KEY, baseUrl: trimSlash(e.ANTHROPIC_BASE_URL), models: list(e.ANTHROPIC_MODELS), defaultMaxTokens: e.ANTHROPIC_DEFAULT_MAX_TOKENS },
    gemini: { apiKey: e.GEMINI_API_KEY, baseUrl: trimSlash(e.GEMINI_BASE_URL), models: list(e.GEMINI_MODELS) },
    ollama: { baseUrl: e.OLLAMA_BASE_URL ? trimSlash(e.OLLAMA_BASE_URL) : undefined, models: list(e.OLLAMA_MODELS) },
    resilience: {
      maxAttempts: e.RETRY_MAX_ATTEMPTS,
      baseDelayMs: e.RETRY_BASE_DELAY_MS,
      maxDelayMs: Math.max(e.RETRY_MAX_DELAY_MS, e.RETRY_BASE_DELAY_MS),
      totalTimeoutMs: e.TOTAL_TIMEOUT_MS,
      breakerFailureThreshold: e.BREAKER_FAILURE_THRESHOLD,
      breakerCooldownMs: e.BREAKER_COOLDOWN_MS,
    },
    timeouts: { upstreamMs: e.UPSTREAM_TIMEOUT_MS, streamIdleMs: e.STREAM_IDLE_TIMEOUT_MS },
    maxBodyBytes: e.MAX_BODY_BYTES,
    limits: { failMode: e.RATE_LIMIT_FAIL_MODE, defaultOutputTokens: e.DEFAULT_OUTPUT_TOKENS_ESTIMATE },
    logRetentionDays: e.LOG_RETENTION_DAYS,
    guardrails: { pii: e.PII_MODE, injection: e.INJECTION_MODE, maxOutputTokens: e.MAX_OUTPUT_TOKENS_LIMIT ?? null },
    metrics: { enabled: e.METRICS_ENABLED, token: e.METRICS_TOKEN },
    cache: {
      enabled: e.CACHE_ENABLED,
      ttlSeconds: e.CACHE_TTL_SECONDS,
      maxEntryBytes: e.CACHE_MAX_ENTRY_BYTES,
      semantic: {
        enabled: e.CACHE_ENABLED && e.SEMANTIC_CACHE_ENABLED,
        threshold: e.SEMANTIC_CACHE_THRESHOLD,
        maxEntries: e.SEMANTIC_CACHE_MAX_ENTRIES,
        provider: e.EMBEDDING_PROVIDER,
        model: e.EMBEDDING_MODEL ?? (e.EMBEDDING_PROVIDER === 'openai' ? 'text-embedding-3-small' : 'nomic-embed-text'),
        dimensions: e.EMBEDDING_DIMENSIONS,
        timeoutMs: e.EMBEDDING_TIMEOUT_MS,
      },
    },
    auth: { jwtSecret: e.JWT_SECRET, jwtTtlSeconds: e.JWT_TTL_SECONDS, allowSignup: e.ALLOW_SIGNUP },
  };
}
