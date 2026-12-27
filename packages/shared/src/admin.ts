import { z } from 'zod';

/** Admin (control-plane) DTOs shared by the API and the Phase 7 dashboard. */

const email = z.string().trim().toLowerCase().email().max(254);

export const signupSchema = z.object({
  email,
  // Upper bound stops absurdly long inputs from being fed to the (deliberately slow) KDF.
  password: z.string().min(8, 'password must be at least 8 characters').max(128),
});

export const loginSchema = z.object({
  email,
  password: z.string().min(1).max(128),
});

/** Model allow-list entry: exact id ("gpt-4o"), prefix wildcard ("gpt-*") or everything ("*"). */
const modelPattern = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._:/-]*\*?$/, 'only letters, digits, . _ : / - and an optional trailing * are allowed');

const positiveInt = z.number().int().positive();

const keyFields = {
  name: z.string().trim().min(1).max(80),
  allowedModels: z.array(modelPattern).min(1).max(100),
  monthlyBudgetUsd: z.number().min(0).max(1_000_000).nullable(),
  rateLimit: z.object({
    rpm: positiveInt.nullable().optional(),
    tpm: positiveInt.nullable().optional(),
  }),
  // off: never read or write the cache. exact: identical requests (temperature 0). semantic: also near-identical
  // last questions (needs the semantic cache enabled on the gateway; otherwise behaves like "exact").
  cacheMode: z.enum(['off', 'exact', 'semantic']),
  // Per-key guardrail overrides. null / missing = use the gateway default (env).
  guardrails: z
    .object({
      pii: z.enum(['off', 'redact', 'block']).nullable().optional(),
      injection: z.enum(['off', 'flag', 'block']).nullable().optional(),
      maxOutputTokens: z.number().int().min(1).max(10_000_000).nullable().optional(),
    })
    .strict(),
};

export const createApiKeySchema = z
  .object({
    name: keyFields.name,
    allowedModels: keyFields.allowedModels.default(['*']),
    monthlyBudgetUsd: keyFields.monthlyBudgetUsd.default(null),
    rateLimit: keyFields.rateLimit.default({}),
    cacheMode: keyFields.cacheMode.default('exact'),
    guardrails: keyFields.guardrails.default({}),
  })
  .strict();

/** All optional; `.strict()` so clients cannot smuggle in `status`, `keyHash`, ... */
export const updateApiKeySchema = z
  .object({
    name: keyFields.name.optional(),
    allowedModels: keyFields.allowedModels.optional(),
    monthlyBudgetUsd: keyFields.monthlyBudgetUsd.optional(),
    rateLimit: keyFields.rateLimit.optional(),
    cacheMode: keyFields.cacheMode.optional(),
    guardrails: keyFields.guardrails.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'provide at least one field to update' });

export const rotateApiKeySchema = z
  .object({
    /** Keep the old key working for this long (seconds) so clients can switch over. 0 = revoke now. */
    gracePeriodSeconds: z.number().int().min(0).max(7 * 24 * 3600).default(0),
  })
  .strict();

export type SignupInput = z.infer<typeof signupSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type CreateApiKeyInput = z.infer<typeof createApiKeySchema>;
export type UpdateApiKeyInput = z.infer<typeof updateApiKeySchema>;
export type RotateApiKeyInput = z.infer<typeof rotateApiKeySchema>;

export type UserRole = 'admin' | 'member';

export interface UserDto {
  id: string;
  email: string;
  role: UserRole;
  createdAt: string;
}

export interface AuthResponse {
  token: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
  user: UserDto;
}

export type ApiKeyStatus = 'active' | 'revoked' | 'expired';

/** What the API ever returns about a key. Never contains the secret or its hash. */
export interface KeyGuardrailsDto {
  pii: 'off' | 'redact' | 'block' | null;
  injection: 'off' | 'flag' | 'block' | null;
  maxOutputTokens: number | null;
}

export interface ApiKeyDto {
  id: string;
  name: string;
  /** First characters of the key, for recognising it in lists. Not secret. */
  prefix: string;
  status: ApiKeyStatus;
  allowedModels: string[];
  monthlyBudgetUsd: number | null;
  rateLimit: { rpm: number | null; tpm: number | null };
  cacheMode: 'off' | 'exact' | 'semantic';
  guardrails: KeyGuardrailsDto;
  lastUsedAt: string | null;
  expiresAt: string | null;
  rotatedFromId: string | null;
  createdAt: string;
  revokedAt: string | null;
}

/** Returned exactly once, by create and rotate. */
export interface ApiKeyWithSecret extends ApiKeyDto {
  key: string;
}

// ---------------------------------------------------------------------------------------------
// Phase 3: pricing, usage and request logs
// ---------------------------------------------------------------------------------------------

const price = z.number().min(0).max(1_000_000);

/** A price row is appended, never edited: old rows keep pricing historical requests correctly. */
export const putPricingSchema = z
  .object({
    provider: z.string().trim().min(1).max(40),
    model: z.string().trim().min(1).max(100),
    /** USD per 1,000,000 input (prompt) tokens. */
    inputPer1MTokensUsd: price,
    /** USD per 1,000,000 output (completion) tokens. */
    outputPer1MTokensUsd: price,
    /** When this price starts to apply. Defaults to now. */
    effectiveFrom: z.string().datetime().optional(),
  })
  .strict();

export type PutPricingInput = z.infer<typeof putPricingSchema>;

export interface PricingDto {
  id: string;
  provider: string;
  model: string;
  inputPer1MTokensUsd: number;
  outputPer1MTokensUsd: number;
  effectiveFrom: string;
  createdAt: string;
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD (UTC)');

export const usageQuerySchema = z
  .object({
    from: day.optional(),
    to: day.optional(),
    groupBy: z.enum(['day', 'model', 'key']).default('day'),
    keyId: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
  })
  .strict();

export type UsageQuery = z.infer<typeof usageQuerySchema>;

export interface UsageRowDto {
  /** The group value: a UTC day, a model id, or an API key id, depending on `groupBy`. */
  group: string;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  /** Sum of the cost of requests whose model had a price. */
  costUsd: number;
  /** Requests that could not be priced (no price row for the model); not included in costUsd. */
  unpricedRequests: number;
  /** Requests answered from the cache (exact + semantic). Their cost is 0. */
  cacheHits: number;
  /** Requests that consulted the cache and found nothing. (BYPASS requests are in neither count.) */
  cacheMisses: number;
  /** hits / (hits + misses); null when no request consulted the cache. */
  cacheHitRate: number | null;
}

export interface UsageResponse {
  from: string;
  to: string;
  groupBy: 'day' | 'model' | 'key';
  data: UsageRowDto[];
  totals: Omit<UsageRowDto, 'group'>;
}

export const logsQuerySchema = z
  .object({
    keyId: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
    model: z.string().max(100).optional(),
    outcome: z.enum(['ok', 'error', 'aborted', 'rate_limited', 'over_budget']).optional(),
    cacheStatus: z.enum(['HIT_EXACT', 'HIT_SEMANTIC', 'MISS', 'BYPASS']).optional(),
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().regex(/^[a-f0-9]{24}$/i, 'invalid cursor').optional(),
  })
  .strict();

export type LogsQuery = z.infer<typeof logsQuerySchema>;

/** Cache result of a request: HIT_* served from cache, MISS looked and found nothing, BYPASS never consulted. null = rejected before the cache stage. */
export type CacheStatus = 'HIT_EXACT' | 'HIT_SEMANTIC' | 'MISS' | 'BYPASS';
export const CACHE_STATUSES = ['HIT_EXACT', 'HIT_SEMANTIC', 'MISS', 'BYPASS'] as const;

export type RequestOutcome = 'ok' | 'error' | 'aborted' | 'rate_limited' | 'over_budget';

export interface RequestLogDto {
  id: string;
  requestId: string;
  apiKeyId: string;
  provider: string | null;
  model: string;
  stream: boolean;
  status: number;
  outcome: RequestOutcome;
  errorCode: string | null;
  latencyMs: number;
  ttfbMs: number | null;
  inputTokens: number;
  outputTokens: number;
  /** "provider" = reported by the provider, "estimated" = counted by the gateway. */
  usageSource: 'provider' | 'estimated' | 'cache' | 'none';
  /** null when the model has no price row. */
  costUsd: number | null;
  /** Attempts started for this request: each retry and each fallback target tried (0 = rejected before any provider call). */
  attempts: number;
  cacheStatus: CacheStatus | null;
  createdAt: string;
}

export interface LogsResponse {
  data: RequestLogDto[];
  nextCursor: string | null;
}

// ---------------------------------------------------------------------------------------------
// Routing (Phase 4): aliases -> ordered fallback chains, and provider health.
// ---------------------------------------------------------------------------------------------

export const ROUTE_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export const routeAliasSchema = z.string().regex(ROUTE_ALIAS_PATTERN, 'alias must be 1-64 characters: letters, digits, . _ : - (starting with a letter or digit)');

export const routeTargetSchema = z
  .object({
    provider: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, 'provider must be a lowercase provider name, e.g. "openai"'),
    model: z.string().min(1).max(200),
  })
  .strict();

export const putRouteSchema = z
  .object({
    // Tried in order: the first is the primary, the rest are fallbacks.
    targets: z.array(routeTargetSchema).min(1).max(5),
    description: z.string().max(200).nullable().optional(),
  })
  .strict();

export const invalidateCacheSchema = z
  .object({ scope: z.enum(['mine', 'all']).default('mine') })
  .strict();

export type InvalidateCacheInput = z.infer<typeof invalidateCacheSchema>;

export type RouteTarget = z.infer<typeof routeTargetSchema>;
export type PutRouteInput = z.infer<typeof putRouteSchema>;

export interface RouteDto {
  alias: string;
  description: string | null;
  targets: RouteTarget[];
  createdAt: string;
  updatedAt: string;
}

export interface ProviderHealthDto {
  name: string;
  configured: boolean;
  models: string[];
  circuit: {
    state: 'closed' | 'open' | 'half_open';
    consecutiveFailures: number;
    retryAfterMs: number;
    opens: number;
    successes: number;
    failures: number;
    lastFailureAt: string | null;
    lastErrorCode: string | null;
  };
}
