import { Types, type FlattenMaps } from 'mongoose';
import { PricingModel, type PricingDoc } from '../models/pricing.model';
import { RequestLogModel, type RequestLogDoc } from '../models/requestlog.model';
import { UsageDailyModel, type UsageDailyDoc } from '../models/usagedaily.model';
import { isDuplicateKeyError } from './types';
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
} from './usage-types';

type Lean<T> = FlattenMaps<T> & { _id: Types.ObjectId };
const isValidId = (id: string) => /^[a-f0-9]{24}$/i.test(id);

const toPricing = (d: Lean<PricingDoc>): PricingRecord => ({
  id: String(d._id),
  provider: d.provider,
  model: d.model,
  inputPer1MTokensUsd: d.inputPer1MTokensUsd,
  outputPer1MTokensUsd: d.outputPer1MTokensUsd,
  effectiveFrom: d.effectiveFrom,
  createdAt: d.createdAt,
});

export class MongoPricingRepository implements PricingRepository {
  async add(input: NewPricing): Promise<PricingRecord> {
    const doc = await PricingModel.create(input);
    return toPricing(doc.toObject() as Lean<PricingDoc>);
  }

  async listAll(): Promise<PricingRecord[]> {
    const docs = await PricingModel.find().sort({ effectiveFrom: -1, _id: -1 }).lean<Lean<PricingDoc>[]>();
    return docs.map(toPricing);
  }

  async findEffective(provider: string, model: string, at: Date): Promise<PricingRecord | null> {
    const d = await PricingModel.findOne({ provider, model, effectiveFrom: { $lte: at } })
      .sort({ effectiveFrom: -1, _id: -1 })
      .lean<Lean<PricingDoc>>();
    return d ? toPricing(d) : null;
  }
}

const toLog = (d: Lean<RequestLogDoc>): RequestLogRecord => ({
  id: String(d._id),
  requestId: d.requestId,
  apiKeyId: String(d.apiKeyId),
  userId: String(d.userId),
  provider: d.provider ?? null,
  model: d.model,
  upstreamModel: d.upstreamModel ?? null,
  attempts: d.attempts ?? 0,
  cacheStatus: d.cacheStatus ?? null,
  stream: d.stream,
  status: d.status,
  outcome: d.outcome,
  errorCode: d.errorCode ?? null,
  latencyMs: d.latencyMs,
  ttfbMs: d.ttfbMs ?? null,
  inputTokens: d.inputTokens,
  outputTokens: d.outputTokens,
  usageSource: d.usageSource,
  costMicros: d.costMicros ?? null,
  createdAt: d.createdAt,
});

const toDaily = (d: Lean<UsageDailyDoc>): DailyUsageRow => ({
  apiKeyId: String(d.apiKeyId),
  userId: String(d.userId),
  model: d.model,
  day: d.day,
  requests: d.requests,
  errorCount: d.errorCount,
  inputTokens: d.inputTokens,
  outputTokens: d.outputTokens,
  costMicros: d.costMicros,
  unpricedRequests: d.unpricedRequests,
  cacheHits: d.cacheHits ?? 0,
  cacheMisses: d.cacheMisses ?? 0,
});

export class MongoUsageRepository implements UsageRepository {
  async record(entry: UsageEntry): Promise<void> {
    await this.bumpRollup(entry);
    await RequestLogModel.create({
      ...entry,
      apiKeyId: new Types.ObjectId(entry.apiKeyId),
      userId: new Types.ObjectId(entry.userId),
    });
  }

  private async bumpRollup(entry: UsageEntry): Promise<void> {
    const apiKeyId = new Types.ObjectId(entry.apiKeyId);
    const day = entry.createdAt.toISOString().slice(0, 10);
    const run = () =>
      UsageDailyModel.updateOne(
        { apiKeyId, model: entry.model, day },
        {
          $inc: {
            requests: 1,
            errorCount: entry.outcome === 'ok' ? 0 : 1,
            inputTokens: entry.inputTokens,
            outputTokens: entry.outputTokens,
            costMicros: entry.costMicros ?? 0,
            unpricedRequests: entry.costMicros === null ? 1 : 0,
            cacheHits: entry.cacheStatus === 'HIT_EXACT' || entry.cacheStatus === 'HIT_SEMANTIC' ? 1 : 0,
            cacheMisses: entry.cacheStatus === 'MISS' ? 1 : 0,
          },
          $setOnInsert: { userId: new Types.ObjectId(entry.userId) },
        },
        { upsert: true },
      );
    try {
      await run();
    } catch (err) {
      // Two concurrent first requests of the day can both try to insert the row: the loser gets a
      // duplicate-key error and simply retries as a plain update.
      if (!isDuplicateKeyError(err)) throw err;
      await run();
    }
  }

  async queryDaily(f: UsageFilter): Promise<DailyUsageRow[]> {
    if (!isValidId(f.userId)) return [];
    const query: Record<string, unknown> = { userId: f.userId, day: { $gte: f.fromDay, $lte: f.toDay } };
    if (f.apiKeyId) {
      if (!isValidId(f.apiKeyId)) return [];
      query.apiKeyId = f.apiKeyId;
    }
    const docs = await UsageDailyModel.find(query).sort({ day: 1 }).lean<Lean<UsageDailyDoc>[]>();
    return docs.map(toDaily);
  }

  async monthCostMicros(apiKeyId: string, yyyymm: string): Promise<number> {
    if (!isValidId(apiKeyId) || !/^\d{6}$/.test(yyyymm)) return 0;
    const prefix = `${yyyymm.slice(0, 4)}-${yyyymm.slice(4)}`;
    const res = await UsageDailyModel.aggregate<{ total: number }>([
      { $match: { apiKeyId: new Types.ObjectId(apiKeyId), day: { $gte: `${prefix}-01`, $lte: `${prefix}-31` } } },
      { $group: { _id: null, total: { $sum: '$costMicros' } } },
    ]);
    return res[0]?.total ?? 0;
  }

  async listLogs(f: LogFilter): Promise<{ items: RequestLogRecord[]; nextCursor: string | null }> {
    if (!isValidId(f.userId)) return { items: [], nextCursor: null };
    const query: Record<string, unknown> = { userId: new Types.ObjectId(f.userId) };
    if (f.apiKeyId) query.apiKeyId = new Types.ObjectId(f.apiKeyId);
    if (f.model) query.model = f.model;
    if (f.outcome) query.outcome = f.outcome;
    if (f.cacheStatus) query.cacheStatus = f.cacheStatus;
    if (f.from || f.to) {
      query.createdAt = { ...(f.from ? { $gte: f.from } : {}), ...(f.to ? { $lte: f.to } : {}) };
    }
    if (f.cursor) query._id = { $lt: new Types.ObjectId(f.cursor) };

    const docs = await RequestLogModel.find(query)
      .sort({ _id: -1 })
      .limit(f.limit + 1) // one extra row tells us whether another page exists
      .lean<Lean<RequestLogDoc>[]>();
    const page = docs.slice(0, f.limit).map(toLog);
    return { items: page, nextCursor: docs.length > f.limit ? page[page.length - 1]!.id : null };
  }
}
