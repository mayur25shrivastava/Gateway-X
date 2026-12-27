import type { CacheStatus, RequestOutcome } from '@gatewayx/shared';

/**
 * Persistence contracts for pricing, request logs and daily usage rollups.
 *
 * Money is stored as integer MICRO-USD (1 USD = 1,000,000). Floats drift when summed millions of
 * times; integers don't. Prices are USD per 1M tokens, which conveniently means
 *   costMicros = inputTokens * inputPer1M + outputTokens * outputPer1M
 * (the 1e6 in "per 1M tokens" cancels the 1e6 in "micro").
 */

export interface PricingRecord {
  id: string;
  provider: string;
  model: string;
  inputPer1MTokensUsd: number;
  outputPer1MTokensUsd: number;
  effectiveFrom: Date;
  createdAt: Date;
}

export type NewPricing = Omit<PricingRecord, 'id' | 'createdAt'>;

export interface PricingRepository {
  /** Append a price row (history is kept). */
  add(input: NewPricing): Promise<PricingRecord>;
  /** All rows, newest effectiveFrom first. */
  listAll(): Promise<PricingRecord[]>;
  /** The row with the greatest effectiveFrom <= `at` for this provider+model, or null. */
  findEffective(provider: string, model: string, at: Date): Promise<PricingRecord | null>;
}

export interface UsageEntry {
  requestId: string;
  apiKeyId: string;
  userId: string;
  provider: string | null;
  /** The model the client asked for. */
  model: string;
  /** The model the provider reports having served (often a dated snapshot). */
  upstreamModel: string | null;
  /** Upstream calls made for this request: retries and fallbacks included (0 = rejected before any call). */
  attempts: number;
  /** null = rejected before the cache stage (rate limit, budget). */
  cacheStatus: CacheStatus | null;
  stream: boolean;
  status: number;
  outcome: RequestOutcome;
  errorCode: string | null;
  latencyMs: number;
  ttfbMs: number | null;
  inputTokens: number;
  outputTokens: number;
  usageSource: 'provider' | 'estimated' | 'cache' | 'none';
  /** null = no price row for this model (request counted, cost unknown). */
  costMicros: number | null;
  createdAt: Date;
}

export interface RequestLogRecord extends UsageEntry {
  id: string;
}

export interface DailyUsageRow {
  apiKeyId: string;
  userId: string;
  model: string;
  /** UTC day, YYYY-MM-DD. */
  day: string;
  requests: number;
  errorCount: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  unpricedRequests: number;
  cacheHits: number;
  cacheMisses: number;
}

export interface UsageFilter {
  userId: string;
  fromDay: string;
  toDay: string;
  apiKeyId?: string;
}

export interface LogFilter {
  userId: string;
  apiKeyId?: string;
  model?: string;
  outcome?: RequestOutcome;
  cacheStatus?: CacheStatus;
  from?: Date;
  to?: Date;
  limit: number;
  /** Opaque: the `nextCursor` of a previous page. */
  cursor?: string;
}

export interface UsageRepository {
  /**
   * Insert the request log AND bump the (apiKey, model, day) rollup. Two writes, deliberately not
   * a transaction (Mongo transactions need a replica set): the rollup is written first because
   * budgets read it, so a crash in between loses a log line, never money.
   */
  record(entry: UsageEntry): Promise<void>;
  /** Rollup rows within [fromDay, toDay], for one user's keys. */
  queryDaily(filter: UsageFilter): Promise<DailyUsageRow[]>;
  /** Total spend (micro-USD) of one key during a UTC month (yyyymm), summed from rollups. */
  monthCostMicros(apiKeyId: string, yyyymm: string): Promise<number>;
  /** Newest first, with a cursor for the next page (null when exhausted). */
  listLogs(filter: LogFilter): Promise<{ items: RequestLogRecord[]; nextCursor: string | null }>;
}
