import type { Redis } from 'ioredis';
import { GatewayError, budgetExceeded } from '../errors/gateway-error';
import type { Logger } from '../observability/logger';
import type { ApiKeyRecord } from '../repositories/types';
import type { UsageRepository } from '../repositories/usage-types';

const MICROS_PER_USD = 1_000_000;
const COUNTER_TTL_SECONDS = 40 * 24 * 3600; // outlives the month it counts

/** UTC month as "yyyymm". Budgets reset at 00:00 UTC on the 1st. */
export const monthOf = (d: Date): string =>
  `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

/** Increment only if the counter exists (otherwise the next read rebuilds it from MongoDB). */
const ADD_IF_EXISTS_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
redis.call('INCRBY', KEYS[1], ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[2])
return 1
`;

type ScriptedRedis = Redis & { gxBudgetAdd(key: string, ...args: Array<string | number>): Promise<number> };

export interface BudgetOptions {
  prefix?: string;
  failMode: 'open' | 'closed';
  log: Logger;
}

/**
 * Monthly spend caps per API key.
 *
 * MongoDB (the daily usage rollups) is the source of truth for what a key has spent; Redis holds a
 * fast mirror in integer micro-USD so the hot path is a single GET. If the mirror is missing (first
 * request of the month, or Redis was restarted) it is rebuilt from MongoDB with SET NX.
 *
 * Known, documented trade-offs:
 *  - Enforcement is "check before, charge after": requests already in flight when the cap is
 *    crossed still complete and are charged, so a key can overshoot by up to (concurrency x
 *    request cost). A hard cap would need to reserve the worst-case cost up front.
 *  - After a Redis restart the counter is rebuilt from MongoDB; a request finishing in that same
 *    instant can be counted twice (over-count, never under-count: the safe direction for money).
 */
export class BudgetService {
  private readonly redis: ScriptedRedis;
  private readonly prefix: string;

  constructor(
    redis: Redis,
    private readonly usage: UsageRepository,
    private readonly opts: BudgetOptions,
  ) {
    this.redis = redis as ScriptedRedis;
    this.prefix = opts.prefix ?? 'gx';
    redis.defineCommand('gxBudgetAdd', { numberOfKeys: 1, lua: ADD_IF_EXISTS_LUA });
  }

  private counterKey(keyId: string, yyyymm: string) {
    return `${this.prefix}:budget:{${keyId}}:${yyyymm}`;
  }

  /** Throws 429 insufficient_quota if the key has already spent its monthly budget. */
  async assertWithin(key: ApiKeyRecord, now: Date): Promise<void> {
    if (key.monthlyBudgetUsd === null) return;
    const limitMicros = Math.round(key.monthlyBudgetUsd * MICROS_PER_USD);

    let spent: number;
    try {
      spent = await this.spentMicros(key.id, now);
    } catch (err) {
      this.opts.log.error({ err, failMode: this.opts.failMode }, 'budget check unavailable');
      if (this.opts.failMode === 'closed') {
        throw new GatewayError(503, 'api_error', 'Budget enforcement is unavailable. Please retry shortly.', {
          code: 'rate_limiter_unavailable',
          retryable: true,
          headers: { 'Retry-After': '5' },
          cause: err,
        });
      }
      return; // fail open
    }

    if (spent >= limitMicros) {
      throw budgetExceeded(
        `This API key has reached its monthly budget of $${key.monthlyBudgetUsd.toFixed(2)}. It resets on the 1st (UTC).`,
      );
    }
  }

  /** Current month's spend in micro-USD (Redis mirror, rebuilt from MongoDB if absent). */
  async spentMicros(keyId: string, now: Date): Promise<number> {
    const month = monthOf(now);
    const k = this.counterKey(keyId, month);
    const cached = await this.redis.get(k);
    if (cached !== null) return Number(cached);

    const fromDb = await this.usage.monthCostMicros(keyId, month);
    // NX: if a concurrent request already seeded it, keep theirs.
    await this.redis.set(k, String(fromDb), 'EX', COUNTER_TTL_SECONDS, 'NX');
    return Number(await this.redis.get(k));
  }

  /** Charge a finished request to the mirror. Never throws: money already spent must not 500. */
  async charge(keyId: string, micros: number, now: Date): Promise<void> {
    if (micros <= 0) return;
    try {
      await this.redis.gxBudgetAdd(this.counterKey(keyId, monthOf(now)), Math.round(micros), COUNTER_TTL_SECONDS);
    } catch (err) {
      this.opts.log.error({ err, keyId, micros }, 'could not update budget counter (it will be rebuilt from MongoDB)');
    }
  }
}
