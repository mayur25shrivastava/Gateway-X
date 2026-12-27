import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMongoRepositories, ensureIndexes } from '../src/repositories/mongo';
import { DuplicateError, type NewApiKey, type Repositories } from '../src/repositories/types';
import type { UsageEntry } from '../src/repositories/usage-types';
import { createMemoryRepositories } from './helpers/memoryRepos';

/**
 * One contract, two implementations. The in-memory repos (used by the other suites) must behave
 * exactly like the Mongo ones, and the Mongo ones are only trustworthy if they pass the same
 * assertions against a real server. Set MONGO_TEST_URL (e.g. mongodb://localhost:27017) to run
 * the Mongo variant; without it that variant is skipped (and reported as skipped).
 */
const MONGO_URL = process.env.MONGO_TEST_URL;

const entry = (apiKeyId: string, userId: string, over: Partial<UsageEntry> = {}): UsageEntry => ({
  requestId: `req_${Math.random().toString(16).slice(2)}`,
  apiKeyId,
  userId,
  provider: 'openai',
  model: 'gpt-4o-mini',
  upstreamModel: 'gpt-4o-mini-2024-07-18',
  attempts: 1,
  cacheStatus: null,
  stream: false,
  status: 200,
  outcome: 'ok',
  errorCode: null,
  latencyMs: 120,
  ttfbMs: null,
  inputTokens: 100,
  outputTokens: 50,
  usageSource: 'provider',
  costMicros: 450,
  createdAt: new Date('2026-12-05T10:00:00Z'),
  ...over,
});

const key = (userId: string, over: Partial<NewApiKey> = {}): NewApiKey => ({
  userId,
  name: 'k',
  prefix: 'gx-abcdefg',
  keyHash: Math.random().toString(16).slice(2).padEnd(64, '0'),
  allowedModels: ['*'],
  monthlyBudgetUsd: null,
  rateLimit: { rpm: null, tpm: null },
  cacheMode: 'exact',
  guardrails: { pii: null, injection: null, maxOutputTokens: null },
  rotatedFromId: null,
  ...over,
});

function contract(name: string, setup: () => Promise<{ repos: Repositories; cleanup: () => Promise<void> }>, skip = false) {
  (skip ? describe.skip : describe)(`repository contract: ${name}`, () => {
    let repos: Repositories;
    let cleanup: () => Promise<void>;
    beforeAll(async () => ({ repos, cleanup } = await setup()));
    afterAll(async () => cleanup?.());

    it('users: create / find / count, emails are case-insensitive and unique', async () => {
      const before = await repos.users.count();
      const u = await repos.users.create({ email: 'Case@Example.com', passwordHash: 'h', role: 'admin' });
      expect(u).toMatchObject({ email: 'case@example.com', role: 'admin' });
      expect(u.id).toMatch(/^[a-f0-9]{24}$/);
      expect(u.createdAt).toBeInstanceOf(Date);
      expect(await repos.users.count()).toBe(before + 1);
      expect((await repos.users.findByEmail('CASE@example.com'))!.id).toBe(u.id);
      expect((await repos.users.findById(u.id))!.email).toBe('case@example.com');
      await expect(repos.users.create({ email: 'case@example.com', passwordHash: 'h2', role: 'member' })).rejects.toBeInstanceOf(DuplicateError);
    });

    it('users: unknown and malformed ids return null instead of throwing', async () => {
      expect(await repos.users.findById('a'.repeat(24))).toBeNull();
      expect(await repos.users.findById('not-an-id')).toBeNull();
      expect(await repos.users.findByEmail('nobody@example.com')).toBeNull();
    });

    it('apiKeys: create / findByHash / findById round-trip with defaults', async () => {
      const u = await repos.users.create({ email: 'rt@example.com', passwordHash: 'h', role: 'member' });
      const input = key(u.id, { name: 'round trip', allowedModels: ['gpt-*'], monthlyBudgetUsd: 12.5, rateLimit: { rpm: 10, tpm: null } });
      const k = await repos.apiKeys.create(input);
      expect(k).toMatchObject({
        userId: u.id,
        name: 'round trip',
        status: 'active',
        allowedModels: ['gpt-*'],
        monthlyBudgetUsd: 12.5,
        rateLimit: { rpm: 10, tpm: null },
        lastUsedAt: null,
        expiresAt: null,
        rotatedFromId: null,
        revokedAt: null,
      });
      expect((await repos.apiKeys.findByHash(input.keyHash))!.id).toBe(k.id);
      expect((await repos.apiKeys.findById(k.id))!.keyHash).toBe(input.keyHash);
      expect(await repos.apiKeys.findByHash('f'.repeat(64))).toBeNull();
      expect(await repos.apiKeys.findById('not-an-id')).toBeNull();
    });

    it('apiKeys: keyHash is unique', async () => {
      const u = await repos.users.create({ email: 'dup@example.com', passwordHash: 'h', role: 'member' });
      const a = key(u.id);
      await repos.apiKeys.create(a);
      await expect(repos.apiKeys.create({ ...key(u.id), keyHash: a.keyHash })).rejects.toBeInstanceOf(DuplicateError);
    });

    it('apiKeys: listByUser is newest first and scoped to the user', async () => {
      const u1 = await repos.users.create({ email: 'l1@example.com', passwordHash: 'h', role: 'member' });
      const u2 = await repos.users.create({ email: 'l2@example.com', passwordHash: 'h', role: 'member' });
      await repos.apiKeys.create(key(u1.id, { name: 'one' }));
      await new Promise((r) => setTimeout(r, 5));
      await repos.apiKeys.create(key(u1.id, { name: 'two' }));
      await repos.apiKeys.create(key(u2.id, { name: 'other' }));
      expect((await repos.apiKeys.listByUser(u1.id)).map((k) => k.name)).toEqual(['two', 'one']);
      expect((await repos.apiKeys.listByUser(u2.id)).map((k) => k.name)).toEqual(['other']);
      expect(await repos.apiKeys.listByUser('not-an-id')).toEqual([]);
    });

    it('apiKeys: update is partial and owner-scoped', async () => {
      const owner = await repos.users.create({ email: 'o@example.com', passwordHash: 'h', role: 'member' });
      const other = await repos.users.create({ email: 'x@example.com', passwordHash: 'h', role: 'member' });
      const k = await repos.apiKeys.create(key(owner.id, { name: 'orig', monthlyBudgetUsd: 5 }));

      const up = await repos.apiKeys.update(k.id, owner.id, { name: 'renamed', rateLimit: { rpm: 7, tpm: 9 } });
      expect(up).toMatchObject({ name: 'renamed', monthlyBudgetUsd: 5, rateLimit: { rpm: 7, tpm: 9 } });

      const cleared = await repos.apiKeys.update(k.id, owner.id, { monthlyBudgetUsd: null });
      expect(cleared!.monthlyBudgetUsd).toBeNull(); // null means "remove the budget", not "leave unchanged"

      expect(await repos.apiKeys.update(k.id, other.id, { name: 'hijack' })).toBeNull();
      expect((await repos.apiKeys.findById(k.id))!.name).toBe('renamed');
    });

    it('apiKeys: revoke is owner-scoped and idempotent (keeps first revokedAt)', async () => {
      const owner = await repos.users.create({ email: 'r1@example.com', passwordHash: 'h', role: 'member' });
      const other = await repos.users.create({ email: 'r2@example.com', passwordHash: 'h', role: 'member' });
      const k = await repos.apiKeys.create(key(owner.id));

      expect(await repos.apiKeys.revoke(k.id, other.id, new Date())).toBeNull();
      expect((await repos.apiKeys.findById(k.id))!.status).toBe('active');

      const t1 = new Date('2026-01-01T00:00:00Z');
      const first = await repos.apiKeys.revoke(k.id, owner.id, t1);
      expect(first).toMatchObject({ status: 'revoked', revokedAt: t1 });
      const second = await repos.apiKeys.revoke(k.id, owner.id, new Date('2026-06-01T00:00:00Z'));
      expect(second!.revokedAt).toEqual(t1);
      expect(await repos.apiKeys.revoke('a'.repeat(24), owner.id, t1)).toBeNull();
    });

    it('apiKeys: setExpiry and touchLastUsed', async () => {
      const owner = await repos.users.create({ email: 'e@example.com', passwordHash: 'h', role: 'member' });
      const other = await repos.users.create({ email: 'e2@example.com', passwordHash: 'h', role: 'member' });
      const k = await repos.apiKeys.create(key(owner.id));
      const at = new Date('2027-01-01T00:00:00Z');
      expect((await repos.apiKeys.setExpiry(k.id, owner.id, at))!.expiresAt).toEqual(at);
      expect(await repos.apiKeys.setExpiry(k.id, other.id, new Date())).toBeNull();

      const used = new Date('2026-12-01T00:00:00Z');
      await repos.apiKeys.touchLastUsed(k.id, used);
      expect((await repos.apiKeys.findById(k.id))!.lastUsedAt).toEqual(used);
      await expect(repos.apiKeys.touchLastUsed('not-an-id', used)).resolves.toBeUndefined();
    });

    it('apiKeys: rotatedFromId survives a round trip', async () => {
      const owner = await repos.users.create({ email: 'rot@example.com', passwordHash: 'h', role: 'member' });
      const a = await repos.apiKeys.create(key(owner.id));
      const b = await repos.apiKeys.create(key(owner.id, { rotatedFromId: a.id }));
      expect((await repos.apiKeys.findById(b.id))!.rotatedFromId).toBe(a.id);
    });

    it('pricing: add / listAll / findEffective honour effectiveFrom and keep history', async () => {
      const p = (model: string, i: number, o: number, from: string) =>
        repos.pricing.add({ provider: 'openai', model, inputPer1MTokensUsd: i, outputPer1MTokensUsd: o, effectiveFrom: new Date(from) });
      const a = await p('contract-m', 1, 2, '2026-01-01T00:00:00Z');
      expect(a.id).toMatch(/^[a-f0-9]{24}$/);
      expect(a.createdAt).toBeInstanceOf(Date);
      await p('contract-m', 3, 4, '2026-06-01T00:00:00Z');
      await p('contract-other', 9, 9, '2026-01-01T00:00:00Z');

      const at = (d: string) => repos.pricing.findEffective('openai', 'contract-m', new Date(d));
      expect(await at('2025-12-31T23:59:59Z')).toBeNull(); // before any row
      expect((await at('2026-01-01T00:00:00Z'))!.inputPer1MTokensUsd).toBe(1); // boundary is inclusive
      expect((await at('2026-05-31T00:00:00Z'))!.outputPer1MTokensUsd).toBe(2);
      expect((await at('2026-06-01T00:00:00Z'))!.inputPer1MTokensUsd).toBe(3);
      expect(await repos.pricing.findEffective('anthropic', 'contract-m', new Date('2026-07-01'))).toBeNull(); // provider-scoped

      const all = (await repos.pricing.listAll()).filter((r) => r.model === 'contract-m');
      expect(all.map((r) => r.inputPer1MTokensUsd)).toEqual([3, 1]); // newest effectiveFrom first, nothing overwritten
    });

    it('routes: upsert creates then replaces (keeping createdAt); listAll is sorted; remove reports whether it deleted', async () => {
      const t1 = new Date('2026-12-01T00:00:00Z');
      const t2 = new Date('2026-12-02T00:00:00Z');
      const a = await repos.routes.upsert({ alias: 'contract-b', description: 'first', targets: [{ provider: 'openai', model: 'gpt-4o' }] }, t1);
      expect(a.created).toBe(true);
      expect(a.record).toMatchObject({ alias: 'contract-b', description: 'first', createdAt: t1, updatedAt: t1, targets: [{ provider: 'openai', model: 'gpt-4o' }] });

      const b = await repos.routes.upsert(
        { alias: 'contract-b', description: null, targets: [{ provider: 'anthropic', model: 'c1' }, { provider: 'openai', model: 'gpt-4o' }] },
        t2,
      );
      expect(b.created).toBe(false);
      expect(b.record).toMatchObject({ description: null, createdAt: t1, updatedAt: t2 });
      expect(b.record.targets.map((t) => t.provider)).toEqual(['anthropic', 'openai']); // order is the fallback order

      await repos.routes.upsert({ alias: 'contract-a', description: null, targets: [{ provider: 'openai', model: 'm' }] }, t2);
      const mine = (await repos.routes.listAll()).filter((r) => r.alias.startsWith('contract-'));
      expect(mine.map((r) => r.alias)).toEqual(['contract-a', 'contract-b']);

      expect(await repos.routes.remove('contract-a')).toBe(true);
      expect(await repos.routes.remove('contract-a')).toBe(false);
      expect((await repos.routes.listAll()).some((r) => r.alias === 'contract-a')).toBe(false);
    });

    it('routes: concurrent upserts of one alias leave exactly one row', async () => {
      const at = new Date('2026-12-03T00:00:00Z');
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => repos.routes.upsert({ alias: 'contract-race', description: `w${i}`, targets: [{ provider: 'openai', model: 'm' }] }, at)),
      );
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect((await repos.routes.listAll()).filter((r) => r.alias === 'contract-race')).toHaveLength(1);
    });

    it('usage: attempts round-trips through the request log', async () => {
      const u = await repos.users.create({ email: 'attempts@example.com', passwordHash: 'h', role: 'member' });
      const k = await repos.apiKeys.create(key(u.id));
      await repos.usage.record(entry(k.id, u.id, { requestId: 'req_attempts', attempts: 3 }));
      const [log] = (await repos.usage.listLogs({ userId: u.id, limit: 5 })).items;
      expect(log!.attempts).toBe(3);
    });

    it('apiKeys: cacheMode round-trips and can be updated', async () => {
      const u = await repos.users.create({ email: 'cachemode@example.com', passwordHash: 'h', role: 'member' });
      const k = await repos.apiKeys.create(key(u.id, { cacheMode: 'semantic' }));
      expect((await repos.apiKeys.findById(k.id))!.cacheMode).toBe('semantic');
      expect((await repos.apiKeys.update(k.id, u.id, { cacheMode: 'off' }))!.cacheMode).toBe('off');
      expect((await repos.apiKeys.update(k.id, u.id, { name: 'x' }))!.cacheMode).toBe('off'); // untouched by other patches
    });

    it('apiKeys: guardrails round-trip, default to null (inherit) and are replaced as a whole by update', async () => {
      const u = await repos.users.create({ email: 'guard@example.com', passwordHash: 'h', role: 'member' });
      const plain = await repos.apiKeys.create(key(u.id));
      expect((await repos.apiKeys.findById(plain.id))!.guardrails).toEqual({ pii: null, injection: null, maxOutputTokens: null });
      const k = await repos.apiKeys.create(key(u.id, { guardrails: { pii: 'redact', injection: 'block', maxOutputTokens: 64 } }));
      expect((await repos.apiKeys.findById(k.id))!.guardrails).toEqual({ pii: 'redact', injection: 'block', maxOutputTokens: 64 });
      const up = await repos.apiKeys.update(k.id, u.id, { guardrails: { pii: null, injection: 'off', maxOutputTokens: null } });
      expect(up!.guardrails).toEqual({ pii: null, injection: 'off', maxOutputTokens: null });
      expect((await repos.apiKeys.update(k.id, u.id, { name: 'z' }))!.guardrails).toEqual(up!.guardrails);
    });

    it('usage: cacheStatus is logged, filterable, and hits/misses accumulate in the rollup (BYPASS and null count as neither)', async () => {
      const u = await repos.users.create({ email: 'cachestat@example.com', passwordHash: 'h', role: 'member' });
      const k = await repos.apiKeys.create(key(u.id));
      const statuses = ['HIT_EXACT', 'HIT_SEMANTIC', 'MISS', 'MISS', 'MISS', 'BYPASS', null] as const;
      for (const [i, cacheStatus] of statuses.entries()) {
        await repos.usage.record(entry(k.id, u.id, { requestId: `req_cs_${i}`, cacheStatus, model: 'cache-model' }));
      }
      const [row] = await repos.usage.queryDaily({ userId: u.id, fromDay: '2026-12-01', toDay: '2026-12-31' });
      expect(row).toMatchObject({ requests: 7, cacheHits: 2, cacheMisses: 3 });
      const misses = await repos.usage.listLogs({ userId: u.id, limit: 20, cacheStatus: 'MISS' });
      expect(misses.items).toHaveLength(3);
      const all = (await repos.usage.listLogs({ userId: u.id, limit: 20 })).items;
      expect(all.map((l) => l.cacheStatus).sort()).toEqual([null, 'BYPASS', 'HIT_EXACT', 'HIT_SEMANTIC', 'MISS', 'MISS', 'MISS'].sort());
    });

    it('usage: record bumps the rollup and stores the log; same (key, model, day) accumulates', async () => {
      const u = await repos.users.create({ email: 'usage1@example.com', passwordHash: 'h', role: 'member' });
      const k = await repos.apiKeys.create(key(u.id));
      await repos.usage.record(entry(k.id, u.id));
      await repos.usage.record(entry(k.id, u.id, { inputTokens: 10, outputTokens: 5, costMicros: 45 }));
      await repos.usage.record(entry(k.id, u.id, { status: 502, outcome: 'error', errorCode: 'upstream_error', inputTokens: 0, outputTokens: 0, costMicros: 0 }));
      await repos.usage.record(entry(k.id, u.id, { costMicros: null })); // unpriced
      await repos.usage.record(entry(k.id, u.id, { model: 'other-model', createdAt: new Date('2026-12-06T23:59:59Z') }));

      const rows = await repos.usage.queryDaily({ userId: u.id, fromDay: '2026-12-01', toDay: '2026-12-31' });
      const mini = rows.find((r) => r.model === 'gpt-4o-mini')!;
      expect(mini).toMatchObject({ day: '2026-12-05', requests: 4, errorCount: 1, inputTokens: 210, outputTokens: 105, costMicros: 495, unpricedRequests: 1 });
      expect(rows.find((r) => r.model === 'other-model')!.day).toBe('2026-12-06'); // UTC day boundary
      expect(rows).toHaveLength(2);
    });

    it('usage: concurrent records for one bucket lose no increments (upsert race)', async () => {
      const u = await repos.users.create({ email: 'usage2@example.com', passwordHash: 'h', role: 'member' });
      const k = await repos.apiKeys.create(key(u.id));
      await Promise.all(Array.from({ length: 25 }, () => repos.usage.record(entry(k.id, u.id, { model: 'race-model', costMicros: 10 }))));
      const [row] = await repos.usage.queryDaily({ userId: u.id, fromDay: '2026-12-05', toDay: '2026-12-05' });
      expect(row).toMatchObject({ requests: 25, costMicros: 250, inputTokens: 2500 });
    });

    it('usage: queryDaily is scoped to the user, the day range and optionally one key', async () => {
      const u = await repos.users.create({ email: 'usage3@example.com', passwordHash: 'h', role: 'member' });
      const v = await repos.users.create({ email: 'usage4@example.com', passwordHash: 'h', role: 'member' });
      const k1 = await repos.apiKeys.create(key(u.id));
      const k2 = await repos.apiKeys.create(key(u.id));
      const kv = await repos.apiKeys.create(key(v.id));
      await repos.usage.record(entry(k1.id, u.id, { createdAt: new Date('2026-11-30T23:59:59Z') }));
      await repos.usage.record(entry(k1.id, u.id, { createdAt: new Date('2026-12-01T00:00:00Z') }));
      await repos.usage.record(entry(k2.id, u.id, { createdAt: new Date('2026-12-02T00:00:00Z') }));
      await repos.usage.record(entry(kv.id, v.id, { createdAt: new Date('2026-12-02T00:00:00Z') }));

      const range = await repos.usage.queryDaily({ userId: u.id, fromDay: '2026-12-01', toDay: '2026-12-31' });
      expect(range.map((r) => r.day).sort()).toEqual(['2026-12-01', '2026-12-02']); // inclusive start, excludes Nov 30
      expect(range.every((r) => r.userId === u.id)).toBe(true);
      const one = await repos.usage.queryDaily({ userId: u.id, fromDay: '2026-11-01', toDay: '2026-12-31', apiKeyId: k2.id });
      expect(one).toHaveLength(1);
      expect(one[0]!.apiKeyId).toBe(k2.id);
    });

    it('usage: monthCostMicros sums only that key and that UTC month', async () => {
      const u = await repos.users.create({ email: 'usage5@example.com', passwordHash: 'h', role: 'member' });
      const k = await repos.apiKeys.create(key(u.id));
      const k2 = await repos.apiKeys.create(key(u.id));
      await repos.usage.record(entry(k.id, u.id, { createdAt: new Date('2026-12-31T23:59:59Z'), costMicros: 100 }));
      await repos.usage.record(entry(k.id, u.id, { createdAt: new Date('2026-12-01T00:00:00Z'), model: 'm2', costMicros: 200 }));
      await repos.usage.record(entry(k.id, u.id, { createdAt: new Date('2027-01-01T00:00:00Z'), costMicros: 999 }));
      await repos.usage.record(entry(k2.id, u.id, { createdAt: new Date('2026-12-15T00:00:00Z'), costMicros: 7 }));
      await repos.usage.record(entry(k.id, u.id, { createdAt: new Date('2026-12-15T00:00:00Z'), costMicros: null }));
      expect(await repos.usage.monthCostMicros(k.id, '202612')).toBe(300);
      expect(await repos.usage.monthCostMicros(k.id, '202701')).toBe(999);
      expect(await repos.usage.monthCostMicros(k.id, '202501')).toBe(0);
    });

    it('usage: listLogs is newest first, filterable, user-scoped and cursor-paginated without gaps or repeats', async () => {
      const u = await repos.users.create({ email: 'logs1@example.com', passwordHash: 'h', role: 'member' });
      const v = await repos.users.create({ email: 'logs2@example.com', passwordHash: 'h', role: 'member' });
      const k = await repos.apiKeys.create(key(u.id));
      const kv = await repos.apiKeys.create(key(v.id));
      for (let i = 0; i < 7; i++) {
        await repos.usage.record(
          entry(k.id, u.id, { requestId: `req_page_${i}`, model: i % 2 ? 'odd' : 'even', outcome: i === 3 ? 'rate_limited' : 'ok', createdAt: new Date(Date.UTC(2026, 11, 10, 0, i)) }),
        );
      }
      await repos.usage.record(entry(kv.id, v.id, { requestId: 'req_foreign' }));

      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await repos.usage.listLogs({ userId: u.id, limit: 3, cursor });
        seen.push(...page.items.map((l) => l.requestId));
        cursor = page.nextCursor ?? undefined;
        pages++;
      } while (cursor && pages < 10);
      expect(pages).toBe(3);
      expect(seen).toEqual([6, 5, 4, 3, 2, 1, 0].map((i) => `req_page_${i}`)); // newest first, complete, no foreign rows

      const limited = await repos.usage.listLogs({ userId: u.id, limit: 50, outcome: 'rate_limited' });
      expect(limited.items.map((l) => l.requestId)).toEqual(['req_page_3']);
      expect(limited.nextCursor).toBeNull();
      expect((await repos.usage.listLogs({ userId: u.id, limit: 50, model: 'odd' })).items).toHaveLength(3);
      expect((await repos.usage.listLogs({ userId: u.id, limit: 50, apiKeyId: kv.id })).items).toHaveLength(0); // someone else's key
      const win = await repos.usage.listLogs({ userId: u.id, limit: 50, from: new Date(Date.UTC(2026, 11, 10, 0, 2)), to: new Date(Date.UTC(2026, 11, 10, 0, 4)) });
      expect(win.items.map((l) => l.requestId).sort()).toEqual(['req_page_2', 'req_page_3', 'req_page_4']);
      expect(win.items[0]).toMatchObject({ provider: 'openai', usageSource: 'provider', ttfbMs: null, errorCode: null });
      expect(win.items[0]!.createdAt).toBeInstanceOf(Date);
    });
  });
}

contract('in-memory', async () => ({ repos: createMemoryRepositories(), cleanup: async () => {} }));

contract(
  'MongoDB (real server)',
  async () => {
    const dbName = `gatewayx_test_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    await mongoose.connect(MONGO_URL!, { dbName, serverSelectionTimeoutMS: 5000 });
    await ensureIndexes();
    return {
      repos: createMongoRepositories(),
      cleanup: async () => {
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
      },
    };
  },
  !MONGO_URL,
);
