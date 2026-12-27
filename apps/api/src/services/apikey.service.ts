import { createHash, randomBytes } from 'node:crypto';
import type {
  ApiKeyDto,
  ApiKeyWithSecret,
  CreateApiKeyInput,
  RotateApiKeyInput,
  UpdateApiKeyInput,
} from '@gatewayx/shared';
import { authenticationError, conflict, notFound } from '../errors/gateway-error';
import {
  DuplicateError,
  type ApiKeyRecord,
  type ApiKeyRepository,
} from '../repositories/types';

export const KEY_PREFIX = 'gx-';
const PREFIX_DISPLAY_LEN = 10; // "gx-" + 7 chars: enough to recognise a key, useless to guess it
const LAST_USED_THROTTLE_MS = 60_000;

/** Keys are 256-bit random values, so a plain SHA-256 is sufficient (no need for a slow KDF). */
export const hashKey = (key: string): string => createHash('sha256').update(key).digest('hex');

export function generateKey(): { key: string; prefix: string; keyHash: string } {
  const key = KEY_PREFIX + randomBytes(32).toString('base64url');
  return { key, prefix: key.slice(0, PREFIX_DISPLAY_LEN), keyHash: hashKey(key) };
}

/** Effective state: a key whose grace period has run out reads as "expired". */
export function effectiveStatus(k: ApiKeyRecord, now: Date): ApiKeyDto['status'] {
  if (k.status === 'revoked') return 'revoked';
  if (k.expiresAt && k.expiresAt.getTime() <= now.getTime()) return 'expired';
  return 'active';
}

export function toApiKeyDto(k: ApiKeyRecord, now = new Date()): ApiKeyDto {
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    status: effectiveStatus(k, now),
    allowedModels: k.allowedModels,
    monthlyBudgetUsd: k.monthlyBudgetUsd,
    rateLimit: k.rateLimit,
    cacheMode: k.cacheMode,
    guardrails: k.guardrails,
    lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
    expiresAt: k.expiresAt?.toISOString() ?? null,
    rotatedFromId: k.rotatedFromId,
    createdAt: k.createdAt.toISOString(),
    revokedAt: k.revokedAt?.toISOString() ?? null,
  };
}

export class ApiKeyService {
  constructor(
    private readonly keys: ApiKeyRepository,
    private readonly clock: () => Date = () => new Date(),
    private readonly onError: (err: unknown) => void = () => undefined,
  ) {}

  async create(userId: string, input: CreateApiKeyInput): Promise<ApiKeyWithSecret> {
    return this.insert(userId, input, null);
  }

  async list(userId: string): Promise<ApiKeyDto[]> {
    const now = this.clock();
    return (await this.keys.listByUser(userId)).map((k) => toApiKeyDto(k, now));
  }

  async get(userId: string, id: string): Promise<ApiKeyDto> {
    const k = await this.keys.findById(id);
    // Someone else's key is reported as "not found": never confirm that an id exists.
    if (!k || k.userId !== userId) throw this.missing();
    return toApiKeyDto(k, this.clock());
  }

  async update(userId: string, id: string, patch: UpdateApiKeyInput): Promise<ApiKeyDto> {
    const current = await this.keys.findById(id);
    if (!current || current.userId !== userId) throw this.missing();
    const updated = await this.keys.update(id, userId, {
      name: patch.name,
      allowedModels: patch.allowedModels,
      monthlyBudgetUsd: patch.monthlyBudgetUsd,
      cacheMode: patch.cacheMode,
      // a partial object changes only the fields it names (null = back to the gateway default)
      guardrails: patch.guardrails ? { ...current.guardrails, ...stripUndefined(patch.guardrails) } : undefined,
      rateLimit: patch.rateLimit
        ? { rpm: patch.rateLimit.rpm ?? null, tpm: patch.rateLimit.tpm ?? null }
        : undefined,
    });
    if (!updated) throw this.missing();
    return toApiKeyDto(updated, this.clock());
  }

  async revoke(userId: string, id: string): Promise<ApiKeyDto> {
    const k = await this.keys.revoke(id, userId, this.clock());
    if (!k) throw this.missing();
    return toApiKeyDto(k, this.clock());
  }

  /**
   * Issue a replacement key with the same settings. The old key is revoked immediately, or keeps
   * working for `gracePeriodSeconds` so clients can switch over without downtime.
   */
  async rotate(userId: string, id: string, input: RotateApiKeyInput): Promise<ApiKeyWithSecret> {
    const old = await this.keys.findById(id);
    if (!old || old.userId !== userId) throw this.missing();
    const now = this.clock();
    if (effectiveStatus(old, now) !== 'active') {
      throw conflict('Only an active key can be rotated.', 'key_not_active');
    }

    const fresh = await this.insert(
      userId,
      {
        name: old.name,
        allowedModels: old.allowedModels,
        monthlyBudgetUsd: old.monthlyBudgetUsd,
        rateLimit: old.rateLimit,
        cacheMode: old.cacheMode,
        guardrails: old.guardrails,
      },
      old.id,
    );

    if (input.gracePeriodSeconds === 0) {
      await this.keys.revoke(old.id, userId, now);
    } else {
      await this.keys.setExpiry(old.id, userId, new Date(now.getTime() + input.gracePeriodSeconds * 1000));
    }
    return fresh;
  }

  /**
   * Gateway authentication. Every failure is the same 401 for the client (no oracle for "this
   * key existed once"), but the reason is available to logs through `code`.
   */
  async authenticate(rawKey: string): Promise<ApiKeyRecord> {
    if (!rawKey.startsWith(KEY_PREFIX) || rawKey.length > 200) throw authenticationError('Invalid API key.');
    const record = await this.keys.findByHash(hashKey(rawKey));
    if (!record) throw authenticationError('Invalid API key.');

    const now = this.clock();
    const status = effectiveStatus(record, now);
    if (status === 'revoked') throw authenticationError('This API key has been revoked.', 'api_key_revoked');
    if (status === 'expired') throw authenticationError('This API key has expired.', 'api_key_expired');

    // Best-effort and throttled: auth must not fail, or slow down, because of bookkeeping.
    if (!record.lastUsedAt || now.getTime() - record.lastUsedAt.getTime() > LAST_USED_THROTTLE_MS) {
      this.keys.touchLastUsed(record.id, now).catch(this.onError);
    }
    return record;
  }

  private async insert(userId: string, input: CreateApiKeyInput, rotatedFromId: string | null): Promise<ApiKeyWithSecret> {
    // A collision of 256 random bits is not going to happen, but a retry costs nothing.
    for (let attempt = 0; attempt < 3; attempt++) {
      const { key, prefix, keyHash } = generateKey();
      try {
        const record = await this.keys.create({
          userId,
          name: input.name,
          prefix,
          keyHash,
          allowedModels: input.allowedModels,
          monthlyBudgetUsd: input.monthlyBudgetUsd,
          rateLimit: { rpm: input.rateLimit.rpm ?? null, tpm: input.rateLimit.tpm ?? null },
          cacheMode: input.cacheMode,
          guardrails: { pii: input.guardrails.pii ?? null, injection: input.guardrails.injection ?? null, maxOutputTokens: input.guardrails.maxOutputTokens ?? null },
          rotatedFromId,
        });
        return { ...toApiKeyDto(record, this.clock()), key };
      } catch (err) {
        if (!(err instanceof DuplicateError)) throw err;
      }
    }
    throw new Error('could not generate a unique API key');
  }

  private missing() {
    return notFound('API key not found.', 'api_key_not_found');
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
