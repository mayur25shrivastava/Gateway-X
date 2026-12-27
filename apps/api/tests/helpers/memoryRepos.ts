import type { RouteTarget } from '@gatewayx/shared';
import type { RouteRecord, RouteRepository } from '../../src/repositories/route-types';
import { randomBytes } from 'node:crypto';
import type {
  DailyUsageRow,
  LogFilter,
  NewPricing,
  PricingRecord,
  PricingRepository,
  RequestLogRecord,
  UsageEntry,
  UsageFilter,
  UsageRepository,
} from '../../src/repositories/usage-types';
import {
  DuplicateError,
  type ApiKeyPatch,
  type ApiKeyRecord,
  type ApiKeyRepository,
  type NewApiKey,
  type NewUser,
  type Repositories,
  type UserRecord,
  type UserRepository,
} from '../../src/repositories/types';

/** 24-hex ids, shaped like Mongo ObjectIds so id-validation behaves the same. */
const newId = () => randomBytes(12).toString('hex');

export class MemoryUserRepository implements UserRepository {
  readonly rows = new Map<string, UserRecord>();

  async create(input: NewUser): Promise<UserRecord> {
    const email = input.email.toLowerCase();
    if ([...this.rows.values()].some((u) => u.email === email)) throw new DuplicateError('email');
    const rec: UserRecord = { id: newId(), ...input, email, createdAt: new Date() };
    this.rows.set(rec.id, rec);
    return { ...rec };
  }
  async findByEmail(email: string) {
    const u = [...this.rows.values()].find((r) => r.email === email.toLowerCase());
    return u ? { ...u } : null;
  }
  async findById(id: string) {
    const u = this.rows.get(id);
    return u ? { ...u } : null;
  }
  async count() {
    return this.rows.size;
  }
  async list() {
    return [...this.rows.values()].map((u) => ({ ...u }));
  }
}

export class MemoryApiKeyRepository implements ApiKeyRepository {
  readonly rows = new Map<string, ApiKeyRecord>();
  private seq = 0;

  async create(input: NewApiKey): Promise<ApiKeyRecord> {
    if ([...this.rows.values()].some((k) => k.keyHash === input.keyHash)) throw new DuplicateError('keyHash');
    const rec: ApiKeyRecord = {
      id: newId(),
      ...input,
      status: 'active',
      lastUsedAt: null,
      expiresAt: null,
      // strictly increasing so "newest first" is deterministic even within one millisecond
      createdAt: new Date(Date.now() + this.seq++),
      revokedAt: null,
    };
    this.rows.set(rec.id, rec);
    return structuredClone(rec);
  }
  async findById(id: string) {
    const k = this.rows.get(id);
    return k ? structuredClone(k) : null;
  }
  async findByHash(keyHash: string) {
    const k = [...this.rows.values()].find((r) => r.keyHash === keyHash);
    return k ? structuredClone(k) : null;
  }
  async listByUser(userId: string) {
    return [...this.rows.values()]
      .filter((k) => k.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((k) => structuredClone(k));
  }
  private owned(id: string, userId: string) {
    const k = this.rows.get(id);
    return k && k.userId === userId ? k : null;
  }
  async update(id: string, userId: string, patch: ApiKeyPatch) {
    const k = this.owned(id, userId);
    if (!k) return null;
    for (const [field, value] of Object.entries(patch)) {
      if (value !== undefined) (k as any)[field] = value;
    }
    return structuredClone(k);
  }
  async revoke(id: string, userId: string, at: Date) {
    const k = this.owned(id, userId);
    if (!k) return null;
    if (k.status === 'active') {
      k.status = 'revoked';
      k.revokedAt = at;
    }
    return structuredClone(k);
  }
  async setExpiry(id: string, userId: string, expiresAt: Date) {
    const k = this.owned(id, userId);
    if (!k) return null;
    k.expiresAt = expiresAt;
    return structuredClone(k);
  }
  async touchLastUsed(id: string, at: Date) {
    const k = this.rows.get(id);
    if (k) k.lastUsedAt = at;
  }
}

export class MemoryRouteRepository implements RouteRepository {
  private readonly rows = new Map<string, RouteRecord>();
  async listAll() {
    return [...this.rows.values()].sort((a, b) => a.alias.localeCompare(b.alias)).map((r) => structuredClone(r));
  }
  async upsert(input: { alias: string; description: string | null; targets: RouteTarget[] }, at: Date) {
    const prev = this.rows.get(input.alias);
    const rec: RouteRecord = { alias: input.alias, description: input.description, targets: structuredClone(input.targets), createdAt: prev?.createdAt ?? at, updatedAt: at };
    this.rows.set(input.alias, rec);
    return { record: structuredClone(rec), created: !prev };
  }
  async remove(alias: string) {
    return this.rows.delete(alias);
  }
}

export class MemoryPricingRepository implements PricingRepository {
  readonly rows: PricingRecord[] = [];
  private seq = 0;

  async add(input: NewPricing): Promise<PricingRecord> {
    const rec: PricingRecord = { id: newId(), ...input, createdAt: new Date(Date.now() + this.seq++) };
    this.rows.push(rec);
    return { ...rec };
  }
  async listAll() {
    return [...this.rows]
      .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime() || b.createdAt.getTime() - a.createdAt.getTime())
      .map((r) => ({ ...r }));
  }
  async findEffective(provider: string, model: string, at: Date) {
    const hit = (await this.listAll()).find(
      (r) => r.provider === provider && r.model === model && r.effectiveFrom.getTime() <= at.getTime(),
    );
    return hit ?? null;
  }
}

export class MemoryUsageRepository implements UsageRepository {
  readonly logs: RequestLogRecord[] = [];
  readonly daily = new Map<string, DailyUsageRow>();
  private seq = 0;
  /** Test hook: make the next record() calls fail. */
  failRecord = false;

  async record(e: UsageEntry): Promise<void> {
    if (this.failRecord) throw new Error('db down');
    const day = e.createdAt.toISOString().slice(0, 10);
    const k = `${e.apiKeyId}|${e.model}|${day}`;
    const row =
      this.daily.get(k) ??
      ({ apiKeyId: e.apiKeyId, userId: e.userId, model: e.model, day, requests: 0, errorCount: 0, inputTokens: 0, outputTokens: 0, costMicros: 0, unpricedRequests: 0, cacheHits: 0, cacheMisses: 0 } as DailyUsageRow);
    row.requests += 1;
    row.errorCount += e.outcome === 'ok' ? 0 : 1;
    row.inputTokens += e.inputTokens;
    row.outputTokens += e.outputTokens;
    row.costMicros += e.costMicros ?? 0;
    row.unpricedRequests += e.costMicros === null ? 1 : 0;
    row.cacheHits += e.cacheStatus === 'HIT_EXACT' || e.cacheStatus === 'HIT_SEMANTIC' ? 1 : 0;
    row.cacheMisses += e.cacheStatus === 'MISS' ? 1 : 0;
    this.daily.set(k, row);
    // sequential, sortable 24-hex ids so "newest first" and cursors behave like ObjectIds
    this.logs.push({ id: (++this.seq).toString(16).padStart(24, '0'), ...e });
  }

  async queryDaily(f: UsageFilter): Promise<DailyUsageRow[]> {
    return [...this.daily.values()]
      .filter((r) => r.userId === f.userId && r.day >= f.fromDay && r.day <= f.toDay && (!f.apiKeyId || r.apiKeyId === f.apiKeyId))
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((r) => ({ ...r }));
  }

  async monthCostMicros(apiKeyId: string, yyyymm: string): Promise<number> {
    const prefix = `${yyyymm.slice(0, 4)}-${yyyymm.slice(4)}`;
    return [...this.daily.values()]
      .filter((r) => r.apiKeyId === apiKeyId && r.day.startsWith(prefix))
      .reduce((sum, r) => sum + r.costMicros, 0);
  }

  async listLogs(f: LogFilter) {
    const matching = this.logs
      .filter(
        (l) =>
          l.userId === f.userId &&
          (!f.apiKeyId || l.apiKeyId === f.apiKeyId) &&
          (!f.model || l.model === f.model) &&
          (!f.outcome || l.outcome === f.outcome) &&
          (!f.cacheStatus || l.cacheStatus === f.cacheStatus) &&
          (!f.from || l.createdAt >= f.from) &&
          (!f.to || l.createdAt <= f.to) &&
          (!f.cursor || l.id < f.cursor),
      )
      .sort((a, b) => (a.id < b.id ? 1 : -1));
    const page = matching.slice(0, f.limit).map((l) => ({ ...l }));
    return { items: page, nextCursor: matching.length > f.limit ? page[page.length - 1]!.id : null };
  }
}

export function createMemoryRepositories() {
  return {
    users: new MemoryUserRepository(),
    apiKeys: new MemoryApiKeyRepository(),
    pricing: new MemoryPricingRepository(),
    usage: new MemoryUsageRepository(),
    routes: new MemoryRouteRepository(),
  } satisfies Repositories;
}
