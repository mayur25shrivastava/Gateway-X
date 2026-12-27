import mongoose, { Types, type FlattenMaps } from 'mongoose';
import { ApiKeyModel, type ApiKeyDoc } from '../models/apikey.model';
import { PricingModel } from '../models/pricing.model';
import { RouteModel, type RouteDoc } from '../models/route.model';
import type { RouteRecord, RouteRepository } from './route-types';
import type { RouteTarget } from '@gatewayx/shared';
import { RequestLogModel } from '../models/requestlog.model';
import { UsageDailyModel } from '../models/usagedaily.model';
import { MongoPricingRepository, MongoUsageRepository } from './mongo-usage';
import { UserModel, type UserDoc } from '../models/user.model';
import {
  DuplicateError,
  isDuplicateKeyError,
  type ApiKeyPatch,
  type ApiKeyRecord,
  type ApiKeyRepository,
  type NewApiKey,
  type NewUser,
  type Repositories,
  type UserRecord,
  type UserRepository,
} from './types';

type Lean<T> = FlattenMaps<T> & { _id: Types.ObjectId };

const isValidId = (id: string) => Types.ObjectId.isValid(id) && /^[a-f0-9]{24}$/i.test(id);

function toUser(d: Lean<UserDoc>): UserRecord {
  return { id: String(d._id), email: d.email, passwordHash: d.passwordHash, role: d.role, createdAt: d.createdAt };
}

function toApiKey(d: Lean<ApiKeyDoc>): ApiKeyRecord {
  return {
    id: String(d._id),
    userId: String(d.userId),
    name: d.name,
    prefix: d.prefix,
    keyHash: d.keyHash,
    status: d.status,
    allowedModels: [...d.allowedModels],
    monthlyBudgetUsd: d.monthlyBudgetUsd ?? null,
    rateLimit: { rpm: d.rateLimit?.rpm ?? null, tpm: d.rateLimit?.tpm ?? null },
    cacheMode: d.cacheMode ?? 'exact',
    guardrails: { pii: d.guardrails?.pii ?? null, injection: d.guardrails?.injection ?? null, maxOutputTokens: d.guardrails?.maxOutputTokens ?? null },
    lastUsedAt: d.lastUsedAt ?? null,
    expiresAt: d.expiresAt ?? null,
    rotatedFromId: d.rotatedFromId ? String(d.rotatedFromId) : null,
    createdAt: d.createdAt,
    revokedAt: d.revokedAt ?? null,
  };
}

export class MongoUserRepository implements UserRepository {
  async create(input: NewUser): Promise<UserRecord> {
    try {
      const doc = await UserModel.create(input);
      return toUser(doc.toObject() as Lean<UserDoc>);
    } catch (err) {
      if (isDuplicateKeyError(err)) throw new DuplicateError('email');
      throw err;
    }
  }

  async findByEmail(email: string): Promise<UserRecord | null> {
    const d = await UserModel.findOne({ email: email.toLowerCase() }).lean<Lean<UserDoc>>();
    return d ? toUser(d) : null;
  }

  async findById(id: string): Promise<UserRecord | null> {
    if (!isValidId(id)) return null;
    const d = await UserModel.findById(id).lean<Lean<UserDoc>>();
    return d ? toUser(d) : null;
  }

  count(): Promise<number> {
    return UserModel.estimatedDocumentCount();
  }

  async list(): Promise<UserRecord[]> {
    const docs = await UserModel.find().sort({ createdAt: 1 }).lean<Lean<UserDoc>[]>();
    return docs.map(toUser);
  }
}

export class MongoApiKeyRepository implements ApiKeyRepository {
  async create(input: NewApiKey): Promise<ApiKeyRecord> {
    try {
      const doc = await ApiKeyModel.create({
        ...input,
        userId: new Types.ObjectId(input.userId),
        rotatedFromId: input.rotatedFromId ? new Types.ObjectId(input.rotatedFromId) : null,
      });
      return toApiKey(doc.toObject() as Lean<ApiKeyDoc>);
    } catch (err) {
      if (isDuplicateKeyError(err)) throw new DuplicateError('keyHash');
      throw err;
    }
  }

  async findById(id: string): Promise<ApiKeyRecord | null> {
    if (!isValidId(id)) return null;
    const d = await ApiKeyModel.findById(id).lean<Lean<ApiKeyDoc>>();
    return d ? toApiKey(d) : null;
  }

  async findByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    const d = await ApiKeyModel.findOne({ keyHash }).lean<Lean<ApiKeyDoc>>();
    return d ? toApiKey(d) : null;
  }

  async listByUser(userId: string): Promise<ApiKeyRecord[]> {
    if (!isValidId(userId)) return [];
    const docs = await ApiKeyModel.find({ userId }).sort({ createdAt: -1, _id: -1 }).lean<Lean<ApiKeyDoc>[]>();
    return docs.map(toApiKey);
  }

  async update(id: string, userId: string, patch: ApiKeyPatch): Promise<ApiKeyRecord | null> {
    if (!isValidId(id) || !isValidId(userId)) return null;
    const set: Record<string, unknown> = {};
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.allowedModels !== undefined) set.allowedModels = patch.allowedModels;
    if (patch.monthlyBudgetUsd !== undefined) set.monthlyBudgetUsd = patch.monthlyBudgetUsd;
    if (patch.rateLimit !== undefined) set.rateLimit = patch.rateLimit;
    if (patch.cacheMode !== undefined) set.cacheMode = patch.cacheMode;
    if (patch.guardrails !== undefined) set.guardrails = patch.guardrails;
    const d = await ApiKeyModel.findOneAndUpdate({ _id: id, userId }, { $set: set }, { new: true }).lean<
      Lean<ApiKeyDoc>
    >();
    return d ? toApiKey(d) : null;
  }

  async revoke(id: string, userId: string, at: Date): Promise<ApiKeyRecord | null> {
    if (!isValidId(id) || !isValidId(userId)) return null;
    // Only flips active -> revoked, so an already revoked key keeps its original revokedAt.
    const updated = await ApiKeyModel.findOneAndUpdate(
      { _id: id, userId, status: 'active' },
      { $set: { status: 'revoked', revokedAt: at } },
      { new: true },
    ).lean<Lean<ApiKeyDoc>>();
    if (updated) return toApiKey(updated);
    const existing = await ApiKeyModel.findOne({ _id: id, userId }).lean<Lean<ApiKeyDoc>>();
    return existing ? toApiKey(existing) : null;
  }

  async setExpiry(id: string, userId: string, expiresAt: Date): Promise<ApiKeyRecord | null> {
    if (!isValidId(id) || !isValidId(userId)) return null;
    const d = await ApiKeyModel.findOneAndUpdate({ _id: id, userId }, { $set: { expiresAt } }, { new: true }).lean<
      Lean<ApiKeyDoc>
    >();
    return d ? toApiKey(d) : null;
  }

  async touchLastUsed(id: string, at: Date): Promise<void> {
    if (!isValidId(id)) return;
    await ApiKeyModel.updateOne({ _id: id }, { $set: { lastUsedAt: at } });
  }
}

export function createMongoRepositories(): Repositories {
  return {
    users: new MongoUserRepository(),
    apiKeys: new MongoApiKeyRepository(),
    pricing: new MongoPricingRepository(),
    usage: new MongoUsageRepository(),
    routes: new MongoRouteRepository(),
  };
}

const LOG_TTL_INDEX = 'createdAt_ttl';

/**
 * Build indexes before serving traffic (otherwise uniqueness is not enforced yet). The request-log
 * TTL index is managed here because its lifetime is configuration, not schema: if it already exists
 * with a different lifetime, `collMod` updates it in place (re-creating it would conflict).
 */
export class MongoRouteRepository implements RouteRepository {
  private static toRecord(d: Lean<RouteDoc>): RouteRecord {
    return {
      alias: d.alias,
      description: d.description ?? null,
      targets: d.targets.map((t) => ({ provider: t.provider, model: t.model })),
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    };
  }

  async listAll(): Promise<RouteRecord[]> {
    const docs = await RouteModel.find().sort({ alias: 1 }).lean<Lean<RouteDoc>[]>();
    return docs.map(MongoRouteRepository.toRecord);
  }

  async upsert(input: { alias: string; description: string | null; targets: RouteTarget[] }, at: Date) {
    const run = () =>
      RouteModel.findOneAndUpdate(
        { alias: input.alias },
        { $set: { description: input.description, targets: input.targets, updatedAt: at }, $setOnInsert: { createdAt: at } },
        { upsert: true, new: true, includeResultMetadata: true },
      ).lean() as unknown as Promise<{ value: Lean<RouteDoc> | null; lastErrorObject?: { updatedExisting?: boolean } }>;
    let res: Awaited<ReturnType<typeof run>>;
    try {
      res = await run();
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      res = await run(); // two admins created the same alias at once: the loser now updates the winner's row
    }
    return { record: MongoRouteRepository.toRecord(res.value as Lean<RouteDoc>), created: res.lastErrorObject?.updatedExisting === false };
  }

  async remove(alias: string): Promise<boolean> {
    const r = await RouteModel.deleteOne({ alias });
    return r.deletedCount > 0;
  }
}

export async function ensureIndexes(opts: { logRetentionDays?: number } = {}): Promise<void> {
  await Promise.all([UserModel.init(), ApiKeyModel.init(), PricingModel.init(), UsageDailyModel.init(), RequestLogModel.init(), RouteModel.init()]);

  const expireAfterSeconds = Math.round((opts.logRetentionDays ?? 30) * 24 * 3600);
  try {
    await RequestLogModel.collection.createIndex({ createdAt: 1 }, { name: LOG_TTL_INDEX, expireAfterSeconds });
  } catch (err) {
    const code = (err as { code?: number }).code;
    // 85 = IndexOptionsConflict, 86 = IndexKeySpecsConflict: same index, different lifetime.
    if (code !== 85 && code !== 86) throw err;
    await mongoose.connection.db!.command({
      collMod: RequestLogModel.collection.collectionName,
      index: { name: LOG_TTL_INDEX, expireAfterSeconds },
    });
  }
}
