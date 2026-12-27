import type { MetricsService } from '../observability/metrics';
import type {
  LogsQuery,
  LogsResponse,
  RequestLogDto,
  UsageQuery,
  UsageResponse,
  UsageRowDto,
} from '@gatewayx/shared';
import { invalidRequest } from '../errors/gateway-error';
import type { Logger } from '../observability/logger';
import type { ApiKeyRecord } from '../repositories/types';
import type { DailyUsageRow, RequestLogRecord, UsageEntry, UsageRepository } from '../repositories/usage-types';
import type { BudgetService } from './budget.service';
import { costMicros, type PricingService } from './pricing.service';

const usd = (micros: number) => Number((micros / 1_000_000).toFixed(6));
const MAX_RANGE_DAYS = 366;
const DAY_MS = 24 * 3600 * 1000;

/** What the chat controller reports about one finished (or rejected) request. */
export interface RequestReport {
  apiKey: ApiKeyRecord;
  requestId: string;
  provider: string | null;
  model: string;
  upstreamModel: string | null;
  /** The model sent to the provider (differs from `model` when an alias was used). Prices are looked up by it first. */
  servedModel?: string | null;
  /** Upstream calls made, retries and fallbacks included. */
  attempts: number;
  /** null when the request was rejected before the cache stage. */
  cacheStatus?: UsageEntry['cacheStatus'];
  stream: boolean;
  status: number;
  outcome: UsageEntry['outcome'];
  errorCode: string | null;
  latencyMs: number;
  ttfbMs: number | null;
  inputTokens: number;
  outputTokens: number;
  usageSource: UsageEntry['usageSource'];
}

export class UsageService {
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly repo: UsageRepository,
    private readonly pricing: PricingService,
    private readonly budget: BudgetService,
    private readonly log: Logger,
    private readonly clock: () => Date = () => new Date(),
    private readonly metrics?: MetricsService,
  ) {}

  /**
   * Record a request without making the client wait for MongoDB. Failures are logged, never thrown
   * (a logging problem must not turn a successful completion into an error).
   */
  record(report: RequestReport): void {
    const task = this.write(report)
      .catch((err) => this.log.error({ err, requestId: report.requestId }, 'failed to record request usage'))
      .finally(() => this.pending.delete(task));
    this.pending.add(task);
  }

  /** Resolves when every in-flight `record()` has finished (graceful shutdown, tests). */
  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  private async write(r: RequestReport): Promise<void> {
    const now = this.clock();
    // Only requests that actually used tokens have a cost. A rejected or failed request is free.
    let cost: number | null = 0;
    if (r.inputTokens > 0 || r.outputTokens > 0) {
      const price = r.provider ? await this.pricing.find(r.provider, [r.servedModel ?? null, r.model, r.upstreamModel], now) : null;
      cost = price ? costMicros(price, r.inputTokens, r.outputTokens) : null;
    }

    this.metrics?.observeRequest({
      provider: r.provider, model: r.servedModel ?? r.model, stream: r.stream, outcome: r.outcome, cacheStatus: r.cacheStatus ?? null,
      latencyMs: r.latencyMs, ttfbMs: r.ttfbMs, inputTokens: r.inputTokens, outputTokens: r.outputTokens,
      costUsd: cost === null ? null : cost / 1_000_000,
    });

    const entry: UsageEntry = {
      requestId: r.requestId,
      apiKeyId: r.apiKey.id,
      userId: r.apiKey.userId,
      provider: r.provider,
      model: r.model,
      upstreamModel: r.upstreamModel,
      attempts: r.attempts,
      cacheStatus: r.cacheStatus ?? null,
      stream: r.stream,
      status: r.status,
      outcome: r.outcome,
      errorCode: r.errorCode,
      latencyMs: Math.round(r.latencyMs),
      ttfbMs: r.ttfbMs === null ? null : Math.round(r.ttfbMs),
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      usageSource: r.usageSource,
      costMicros: cost,
      createdAt: now,
    };

    try {
      await this.repo.record(entry);
    } finally {
      // The money was spent whether or not the log write succeeded, so always charge the budget.
      if (cost) await this.budget.charge(r.apiKey.id, cost, now);
    }
  }

  // --- reporting ------------------------------------------------------------------------------

  async summary(userId: string, q: UsageQuery): Promise<UsageResponse> {
    const today = this.clock().toISOString().slice(0, 10);
    const to = q.to ?? today;
    const from = q.from ?? new Date(Date.parse(`${to}T00:00:00Z`) - 29 * DAY_MS).toISOString().slice(0, 10);

    const fromMs = Date.parse(`${from}T00:00:00Z`);
    const toMs = Date.parse(`${to}T00:00:00Z`);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) throw invalidRequest('from/to must be valid dates (YYYY-MM-DD).', 'from', 'invalid_value');
    if (fromMs > toMs) throw invalidRequest("'from' must not be after 'to'.", 'from', 'invalid_value');
    if ((toMs - fromMs) / DAY_MS + 1 > MAX_RANGE_DAYS) {
      throw invalidRequest(`The date range is limited to ${MAX_RANGE_DAYS} days.`, 'from', 'range_too_large');
    }

    const rows = await this.repo.queryDaily({ userId, fromDay: from, toDay: to, apiKeyId: q.keyId });
    const groups = new Map<string, DailyUsageRow[]>();
    for (const row of rows) {
      const g = q.groupBy === 'day' ? row.day : q.groupBy === 'model' ? row.model : row.apiKeyId;
      groups.set(g, [...(groups.get(g) ?? []), row]);
    }

    const data = [...groups.entries()]
      .map(([group, rs]) => ({ group, ...sum(rs) }))
      .sort((a, b) => a.group.localeCompare(b.group));
    return { from, to, groupBy: q.groupBy, data, totals: sum(rows) };
  }

  async logs(userId: string, q: LogsQuery): Promise<LogsResponse> {
    const { items, nextCursor } = await this.repo.listLogs({
      userId,
      apiKeyId: q.keyId,
      model: q.model,
      outcome: q.outcome,
      cacheStatus: q.cacheStatus,
      from: q.from ? new Date(q.from) : undefined,
      to: q.to ? new Date(q.to) : undefined,
      limit: q.limit,
      cursor: q.cursor,
    });
    return { data: items.map(toLogDto), nextCursor };
  }
}

function sum(rows: DailyUsageRow[]): Omit<UsageRowDto, 'group'> {
  const t = rows.reduce(
    (a, r) => ({
      requests: a.requests + r.requests,
      errorCount: a.errorCount + r.errorCount,
      inputTokens: a.inputTokens + r.inputTokens,
      outputTokens: a.outputTokens + r.outputTokens,
      costMicros: a.costMicros + r.costMicros,
      unpricedRequests: a.unpricedRequests + r.unpricedRequests,
      cacheHits: a.cacheHits + (r.cacheHits ?? 0),
      cacheMisses: a.cacheMisses + (r.cacheMisses ?? 0),
    }),
    { requests: 0, errorCount: 0, inputTokens: 0, outputTokens: 0, costMicros: 0, unpricedRequests: 0, cacheHits: 0, cacheMisses: 0 },
  );
  return {
    requests: t.requests,
    errors: t.errorCount,
    inputTokens: t.inputTokens,
    outputTokens: t.outputTokens,
    costUsd: usd(t.costMicros),
    unpricedRequests: t.unpricedRequests,
    cacheHits: t.cacheHits,
    cacheMisses: t.cacheMisses,
    cacheHitRate: t.cacheHits + t.cacheMisses > 0 ? t.cacheHits / (t.cacheHits + t.cacheMisses) : null,
  };
}

function toLogDto(l: RequestLogRecord): RequestLogDto {
  return {
    id: l.id,
    requestId: l.requestId,
    apiKeyId: l.apiKeyId,
    provider: l.provider,
    model: l.model,
    stream: l.stream,
    status: l.status,
    outcome: l.outcome,
    errorCode: l.errorCode,
    latencyMs: l.latencyMs,
    ttfbMs: l.ttfbMs,
    inputTokens: l.inputTokens,
    outputTokens: l.outputTokens,
    usageSource: l.usageSource,
    costUsd: l.costMicros === null ? null : usd(l.costMicros),
    attempts: l.attempts,
    cacheStatus: l.cacheStatus,
    createdAt: l.createdAt.toISOString(),
  };
}
