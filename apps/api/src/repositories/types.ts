import type { ApiKeyStatus, UserRole } from '@gatewayx/shared';
import type { PricingRepository, UsageRepository } from './usage-types';
import type { RouteRepository } from './route-types';

/**
 * Persistence contracts. Services depend on these interfaces, never on Mongoose, so the HTTP and
 * service layers can be tested without a database and the storage engine stays swappable.
 * Records use plain objects with string ids.
 */

/** Thrown by a repository when a unique constraint is violated. */
export class DuplicateError extends Error {
  constructor(readonly field: string) {
    super(`duplicate value for ${field}`);
    this.name = 'DuplicateError';
  }
}

/** MongoDB duplicate-key errors carry code 11000. */
export function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;
}

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
  role: UserRole;
  createdAt: Date;
}

export interface NewUser {
  email: string;
  passwordHash: string;
  role: UserRole;
}

export interface UserRepository {
  /** Throws DuplicateError('email') if the email exists. */
  create(input: NewUser): Promise<UserRecord>;
  findByEmail(email: string): Promise<UserRecord | null>;
  findById(id: string): Promise<UserRecord | null>;
  count(): Promise<number>;
  list(): Promise<UserRecord[]>;
}

export interface RateLimitSettings {
  rpm: number | null;
  tpm: number | null;
}

/** Per-key guardrail overrides; null = use the gateway default. */
export interface KeyGuardrails {
  pii: 'off' | 'redact' | 'block' | null;
  injection: 'off' | 'flag' | 'block' | null;
  maxOutputTokens: number | null;
}
export const NO_GUARDRAILS: KeyGuardrails = { pii: null, injection: null, maxOutputTokens: null };

export type CacheMode = 'off' | 'exact' | 'semantic';

export interface ApiKeyRecord {
  id: string;
  userId: string;
  name: string;
  /** Display-only prefix of the key. */
  prefix: string;
  /** SHA-256 (hex) of the full key. The key itself is never stored. */
  keyHash: string;
  status: Exclude<ApiKeyStatus, 'expired'>;
  allowedModels: string[];
  monthlyBudgetUsd: number | null;
  rateLimit: RateLimitSettings;
  cacheMode: CacheMode;
  guardrails: KeyGuardrails;
  lastUsedAt: Date | null;
  /** Set when a rotation grants the old key a grace period. */
  expiresAt: Date | null;
  rotatedFromId: string | null;
  createdAt: Date;
  revokedAt: Date | null;
}

export interface NewApiKey {
  userId: string;
  name: string;
  prefix: string;
  keyHash: string;
  allowedModels: string[];
  monthlyBudgetUsd: number | null;
  rateLimit: RateLimitSettings;
  cacheMode: CacheMode;
  guardrails: KeyGuardrails;
  rotatedFromId: string | null;
}

export interface ApiKeyPatch {
  name?: string;
  allowedModels?: string[];
  monthlyBudgetUsd?: number | null;
  rateLimit?: RateLimitSettings;
  cacheMode?: CacheMode;
  guardrails?: KeyGuardrails;
}

export interface ApiKeyRepository {
  /** Throws DuplicateError('keyHash') on a hash collision. */
  create(input: NewApiKey): Promise<ApiKeyRecord>;
  findById(id: string): Promise<ApiKeyRecord | null>;
  findByHash(keyHash: string): Promise<ApiKeyRecord | null>;
  /** Newest first. */
  listByUser(userId: string): Promise<ApiKeyRecord[]>;
  /** All mutations are scoped to the owner: returns null if the key does not exist OR is not theirs. */
  update(id: string, userId: string, patch: ApiKeyPatch): Promise<ApiKeyRecord | null>;
  /** Idempotent: revoking an already revoked key returns it unchanged (revokedAt is not overwritten). */
  revoke(id: string, userId: string, at: Date): Promise<ApiKeyRecord | null>;
  setExpiry(id: string, userId: string, expiresAt: Date): Promise<ApiKeyRecord | null>;
  touchLastUsed(id: string, at: Date): Promise<void>;
}

export interface Repositories {
  users: UserRepository;
  apiKeys: ApiKeyRepository;
  pricing: PricingRepository;
  usage: UsageRepository;
  routes: RouteRepository;
}
