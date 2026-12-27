import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { GatewayError, invalidRequest, rateLimited } from '../errors/gateway-error';
import type { Logger } from '../observability/logger';

/**
 * Sliding-window-LOG rate limiter on Redis sorted sets, evaluated in a single Lua script so the
 * check-and-reserve is atomic: N concurrent requests can never all slip under the limit.
 *
 *  - Requests/min: one sorted-set member per request (score = admission time in ms).
 *  - Tokens/min:   one member per request encoded "<uuid>:<tokens>"; the window's usage is the sum.
 *    A request reserves its ESTIMATED tokens up front and is corrected to the real number by
 *    `settle()` once the provider reports usage (or to 0 if the upstream call failed).
 *
 * Time comes from Redis (`TIME`), not from the app servers, so several gateway instances with
 * skewed clocks still share one consistent window. Memory is O(requests in the window) per key.
 */

const ADMIT_LUA = `
local rpmKey, tpmKey = KEYS[1], KEYS[2]
local window   = tonumber(ARGV[1])
local rpmLimit = tonumber(ARGV[2])
local tpmLimit = tonumber(ARGV[3])
local est      = tonumber(ARGV[4])
local reqId    = ARGV[5]

local t   = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local cutoff = now - window

local function tokensOf(member) return tonumber(string.match(member, ':(%d+)$')) or 0 end

if rpmLimit > 0 then redis.call('ZREMRANGEBYSCORE', rpmKey, '-inf', cutoff) end
if tpmLimit > 0 then redis.call('ZREMRANGEBYSCORE', tpmKey, '-inf', cutoff) end

local rpmUsed = 0
if rpmLimit > 0 then
  rpmUsed = redis.call('ZCARD', rpmKey)
  if rpmUsed >= rpmLimit then
    local oldest = redis.call('ZRANGE', rpmKey, 0, 0, 'WITHSCORES')
    return {0, 'rpm', tonumber(oldest[2]) + window - now, rpmUsed, 0, 0, 0}
  end
end

local tpmUsed = 0
local entries = {}
if tpmLimit > 0 then
  if est > tpmLimit then return {2, 'tpm_too_large', 0, rpmUsed, 0, 0, 0} end
  entries = redis.call('ZRANGE', tpmKey, 0, -1, 'WITHSCORES')
  for i = 1, #entries, 2 do tpmUsed = tpmUsed + tokensOf(entries[i]) end
  if tpmUsed + est > tpmLimit then
    -- walk the window oldest-first until enough tokens have aged out to fit this request
    local need, released, retryAt = tpmUsed + est - tpmLimit, 0, now + window
    for i = 1, #entries, 2 do
      released = released + tokensOf(entries[i])
      if released >= need then retryAt = tonumber(entries[i + 1]) + window; break end
    end
    return {0, 'tpm', retryAt - now, rpmUsed, tpmUsed, 0, 0}
  end
end

local rpmReset, tpmReset = 0, 0
if rpmLimit > 0 then
  redis.call('ZADD', rpmKey, now, reqId)
  redis.call('PEXPIRE', rpmKey, window + 1000)
  rpmUsed = rpmUsed + 1
  rpmReset = tonumber(redis.call('ZRANGE', rpmKey, 0, 0, 'WITHSCORES')[2]) + window - now
end
if tpmLimit > 0 then
  redis.call('ZADD', tpmKey, now, reqId .. ':' .. est)
  redis.call('PEXPIRE', tpmKey, window + 1000)
  tpmUsed = tpmUsed + est
  tpmReset = tonumber(redis.call('ZRANGE', tpmKey, 0, 0, 'WITHSCORES')[2]) + window - now
end
return {1, '', 0, rpmUsed, tpmUsed, rpmReset, tpmReset}
`;

/** Replace a reservation with the real token count (keeping its original timestamp), or remove it. */
const SETTLE_LUA = `
local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
if not score then return 0 end  -- already slid out of the window: nothing left to correct
redis.call('ZREM', KEYS[1], ARGV[1])
if ARGV[2] ~= '' then redis.call('ZADD', KEYS[1], score, ARGV[2]) end
return 1
`;

type ScriptedRedis = Redis & {
  gxAdmit(rpmKey: string, tpmKey: string, ...args: Array<string | number>): Promise<Array<number | string>>;
  gxSettle(tpmKey: string, ...args: string[]): Promise<number>;
};

export interface LimitSettings {
  rpm: number | null;
  tpm: number | null;
}

export interface WindowStatus {
  limit: number;
  remaining: number;
  resetMs: number;
}

/** A successful reservation; hand it back to `settle()`. */
export interface Admission {
  tpmKey: string;
  member: string | null;
  requests: WindowStatus | null;
  tokens: WindowStatus | null;
}

export interface RateLimiterOptions {
  /** Key namespace (tests use a random one for isolation). */
  prefix?: string;
  /** The "per minute" window. Production: 60000. Tests shorten it. */
  windowMs?: number;
  failMode: 'open' | 'closed';
  log: Logger;
}

export class RateLimiter {
  private readonly redis: ScriptedRedis;
  private readonly prefix: string;
  private readonly windowMs: number;

  constructor(redis: Redis, private readonly opts: RateLimiterOptions) {
    this.redis = redis as ScriptedRedis;
    this.prefix = opts.prefix ?? 'gx';
    this.windowMs = opts.windowMs ?? 60_000;
    redis.defineCommand('gxAdmit', { numberOfKeys: 2, lua: ADMIT_LUA });
    redis.defineCommand('gxSettle', { numberOfKeys: 1, lua: SETTLE_LUA });
  }

  // `{keyId}` is a Redis Cluster hash tag: both keys of one API key land on the same slot.
  private keys(keyId: string) {
    return { rpm: `${this.prefix}:rl:{${keyId}}:rpm`, tpm: `${this.prefix}:rl:{${keyId}}:tpm` };
  }

  /**
   * Atomically check the limits and reserve capacity. Throws a 429 (with Retry-After) when over a
   * limit and a 400 when a single request can never fit the TPM limit. Returns null when the key
   * has no limits, or when Redis is down and the fail mode is "open".
   */
  async admit(keyId: string, limits: LimitSettings, estimatedTokens: number): Promise<Admission | null> {
    if (limits.rpm === null && limits.tpm === null) return null;
    const { rpm, tpm } = this.keys(keyId);
    const reqId = randomUUID();

    let res: Array<number | string>;
    try {
      res = await this.redis.gxAdmit(rpm, tpm, this.windowMs, limits.rpm ?? 0, limits.tpm ?? 0, estimatedTokens, reqId);
    } catch (err) {
      return this.redisDown(err);
    }

    const [status, reason, retryAfterMs, rpmUsed, tpmUsed, rpmReset, tpmReset] = res as [number, string, number, number, number, number, number];
    if (status === 0) {
      throw rateLimited(
        reason === 'rpm'
          ? `Rate limit reached: ${limits.rpm} requests per minute. Try again later.`
          : `Rate limit reached: ${limits.tpm} tokens per minute. Try again later.`,
        reason === 'rpm' ? 'rate_limit_requests' : 'rate_limit_tokens',
        retryAfterMs,
      );
    }
    if (status === 2) {
      throw invalidRequest(
        `This request needs about ${estimatedTokens} tokens (prompt plus the maximum output allowed by max_tokens), which exceeds this key's limit of ${limits.tpm} tokens per minute. Reduce the prompt or max_tokens.`,
        'max_tokens',
        'request_exceeds_tpm_limit',
      );
    }

    return {
      tpmKey: tpm,
      member: limits.tpm !== null ? `${reqId}:${estimatedTokens}` : null,
      requests: limits.rpm !== null ? { limit: limits.rpm, remaining: Math.max(0, limits.rpm - rpmUsed), resetMs: rpmReset } : null,
      tokens: limits.tpm !== null ? { limit: limits.tpm, remaining: Math.max(0, limits.tpm - tpmUsed), resetMs: tpmReset } : null,
    };
  }

  /**
   * Correct the TPM reservation to the real usage (0 = release it entirely, e.g. the upstream call
   * failed). Best effort: a failure here only leaves the (over-)estimate in place until it ages out.
   */
  async settle(admission: Admission | null, actualTokens: number): Promise<void> {
    if (!admission?.member) return;
    const reqId = admission.member.slice(0, admission.member.lastIndexOf(':'));
    const next = actualTokens > 0 ? `${reqId}:${Math.round(actualTokens)}` : '';
    try {
      await this.redis.gxSettle(admission.tpmKey, admission.member, next);
    } catch (err) {
      this.opts.log.warn({ err }, 'could not settle token reservation');
    }
  }

  private redisDown(err: unknown): null {
    this.opts.log.error({ err, failMode: this.opts.failMode }, 'rate limiter unavailable');
    if (this.opts.failMode === 'closed') {
      throw new GatewayError(503, 'api_error', 'The rate limiter is unavailable. Please retry shortly.', {
        code: 'rate_limiter_unavailable',
        retryable: true,
        headers: { 'Retry-After': '5' },
        cause: err,
      });
    }
    return null; // fail open
  }
}

/** OpenAI-style rate-limit headers describing the window after this request was admitted. */
export function rateLimitHeaders(a: Admission | null): Record<string, string> {
  if (!a) return {};
  const h: Record<string, string> = {};
  const fmt = (ms: number) => `${Math.max(0, Math.ceil(ms / 1000))}s`;
  if (a.requests) {
    h['x-ratelimit-limit-requests'] = String(a.requests.limit);
    h['x-ratelimit-remaining-requests'] = String(a.requests.remaining);
    h['x-ratelimit-reset-requests'] = fmt(a.requests.resetMs);
  }
  if (a.tokens) {
    h['x-ratelimit-limit-tokens'] = String(a.tokens.limit);
    h['x-ratelimit-remaining-tokens'] = String(a.tokens.remaining);
    h['x-ratelimit-reset-tokens'] = fmt(a.tokens.resetMs);
  }
  return h;
}
