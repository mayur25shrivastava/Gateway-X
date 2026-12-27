import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from '@gatewayx/shared';
import type { Config } from '../config/env';
import type { Logger } from '../observability/logger';
import type { Embedder } from '../providers/embedding';
import type { ApiKeyRecord } from '../repositories/types';
import { hashCanonical } from '../utils/canonical';

/**
 * Response cache.
 *
 *  - Exact: sha256 of the canonical request (per owner), only for `temperature: 0`.
 *  - Semantic (opt-in): nearest previous prompt by embedding cosine similarity, inside a partition
 *    of requests that are identical except for the final user message. Stored in plain Redis
 *    (a bounded list per partition, scanned linearly in Node). RediSearch/vector indexes are NOT used.
 *
 * Every cache failure fails OPEN: the request is simply served by the provider.
 * Invalidation is by generation number (O(1), no key scans): an entry remembers the global and
 * per-user generation it was written under, and is ignored once either has moved on.
 */

/** Request fields that do not change what the model answers, so they are not part of the key. */
export const KEY_IGNORED_FIELDS = ['stream', 'stream_options', 'user', 'metadata', 'store'] as const;

export type CacheHeader = 'HIT' | 'MISS' | 'BYPASS';
export type BypassReason = 'disabled' | 'key_cache_off' | 'client_no_cache' | 'temperature_not_zero' | 'guardrail_flagged';

export interface CacheEntry {
  v: 1;
  gen: string;
  /** Model id the upstream reported. */
  model: string;
  provider: string;
  servedModel: string;
  created: number;
  /** Raw OpenAI choice objects (message + finish_reason ...). */
  choices: unknown[];
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
  /** True when every choice is plain assistant text, i.e. it can be replayed as an SSE stream. */
  replayable: boolean;
}

export interface CachePlan {
  mode: 'bypass' | 'cache';
  reason?: BypassReason;
  userId: string;
  exactKey?: string;
  semantic?: { partition: string; text: string };
  // Filled in by lookup():
  gen?: string;
  vector?: number[];
  /** False once lookup failed: nothing may be stored (we do not know the generation). */
  storable?: boolean;
}

export type LookupResult =
  | { kind: 'hit'; source: 'exact' | 'semantic'; entry: CacheEntry; similarity?: number }
  | { kind: 'miss' }
  | { kind: 'error' };

export interface CacheStats {
  hitsExact: number;
  hitsSemantic: number;
  misses: number;
  stores: number;
  errors: number;
  embedCalls: number;
  hitRate: number | null;
}

export interface CacheOptions {
  prefix?: string;
  embedder?: Embedder | null;
  log: Logger;
  clock?: () => Date;
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

const normalize = (v: number[]): number[] => {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
};

const encodeVec = (v: number[]): string => Buffer.from(new Float32Array(v).buffer).toString('base64');
function decodeVec(b64: string): Float32Array {
  const b = Buffer.from(b64, 'base64');
  const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
  return new Float32Array(ab);
}

/** The text of a plain-text user message, else null (images, tool results ... are never semantically matched). */
export function plainUserText(msg: { role?: unknown; content?: unknown } | undefined): string | null {
  if (!msg || msg.role !== 'user') return null;
  if (typeof msg.content === 'string') return msg.content.trim() === '' ? null : msg.content;
  if (Array.isArray(msg.content) && msg.content.length > 0) {
    const parts: string[] = [];
    for (const p of msg.content as Array<{ type?: unknown; text?: unknown }>) {
      if (p?.type !== 'text' || typeof p.text !== 'string') return null;
      parts.push(p.text);
    }
    const t = parts.join('\n');
    return t.trim() === '' ? null : t;
  }
  return null;
}

const PLAIN_MESSAGE_KEYS = new Set(['role', 'content', 'refusal', 'annotations', 'audio']);
function isPlainMessage(m: unknown): boolean {
  if (!m || typeof m !== 'object') return false;
  const o = m as Record<string, unknown>;
  if (o.role !== 'assistant' || typeof o.content !== 'string') return false;
  for (const k of Object.keys(o)) {
    if (!PLAIN_MESSAGE_KEYS.has(k)) return false;
  }
  if (o.refusal != null || o.audio != null) return false;
  if (Array.isArray(o.annotations) && o.annotations.length > 0) return false;
  return true;
}

export interface ReplayableChoice {
  index: number;
  content: string;
  finish: string | null;
}

/** Choices of a replayable entry in the shape the stream replay needs. */
export function replayChoices(entry: CacheEntry): ReplayableChoice[] {
  return (entry.choices as Array<{ index?: number; message?: { content?: string }; finish_reason?: string | null }>).map((c, i) => ({
    index: typeof c.index === 'number' ? c.index : i,
    content: c.message?.content ?? '',
    finish: c.finish_reason ?? 'stop',
  }));
}

/**
 * Rebuilds the choices of a stream from its chunks. Returns null when the stream carried anything
 * other than plain assistant text (tool calls, refusals, ...): those are not cached.
 */
export class StreamAssembler {
  private readonly by = new Map<number, { content: string; finish: string | null; role: boolean }>();
  private ok = true;
  private model: string | null = null;
  usage: ChatCompletionResponse['usage'] | null = null;

  add(chunk: ChatCompletionChunk): void {
    if (typeof chunk.model === 'string') this.model ??= chunk.model;
    if (chunk.usage && typeof chunk.usage === 'object') this.usage = chunk.usage;
    for (const c of (chunk.choices ?? []) as Array<{ index?: number; delta?: Record<string, unknown>; finish_reason?: string | null }>) {
      const idx = typeof c?.index === 'number' ? c.index : 0;
      const slot = this.by.get(idx) ?? { content: '', finish: null, role: false };
      this.by.set(idx, slot);
      const d = c?.delta ?? {};
      for (const k of Object.keys(d)) {
        if (k === 'role') {
          if (d.role === 'assistant') slot.role = true;
          else this.ok = false;
        } else if (k === 'content') {
          if (typeof d.content === 'string') slot.content += d.content;
          else if (d.content !== null) this.ok = false;
        } else if (k === 'refusal') {
          if (d.refusal != null) this.ok = false;
        } else this.ok = false;
      }
      if (c?.finish_reason) slot.finish = c.finish_reason;
    }
  }

  /** `complete` = the stream ended with [DONE] and every choice finished. */
  result(): { model: string | null; choices: unknown[] } | null {
    if (!this.ok || this.by.size === 0) return null;
    const out: unknown[] = [];
    for (const [index, s] of [...this.by.entries()].sort((a, b) => a[0] - b[0])) {
      if (s.finish === null) return null;
      out.push({ index, message: { role: 'assistant', content: s.content }, finish_reason: s.finish });
    }
    return { model: this.model, choices: out };
  }
}

export class CacheService {
  private readonly prefix: string;
  private readonly embedder: Embedder | null;
  private readonly pending = new Set<Promise<void>>();
  private readonly cfg: Config['cache'];

  constructor(
    private readonly redis: Redis,
    config: Pick<Config, 'cache'>,
    private readonly opts: CacheOptions,
  ) {
    this.cfg = config.cache;
    this.prefix = `${opts.prefix ?? 'gx'}:cache`;
    this.embedder = this.cfg.semantic.enabled ? (opts.embedder ?? null) : null;
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  // --- planning -------------------------------------------------------------------------------

  /** Decides, without any I/O, whether and how this request may use the cache. */
  plan(key: ApiKeyRecord, body: ChatCompletionRequest, headers: { cacheControl?: string; noCache?: string; flagged?: boolean }): CachePlan {
    const userId = key.userId;
    const bypass = (reason: BypassReason): CachePlan => ({ mode: 'bypass', reason, userId });
    if (!this.cfg.enabled) return bypass('disabled');
    if (key.cacheMode === 'off') return bypass('key_cache_off');
    const cc = (headers.cacheControl ?? '').toLowerCase();
    if (/(^|[\s,])(no-cache|no-store)([\s,=]|$)/.test(cc) || (headers.noCache ?? '').trim() === '1') return bypass('client_no_cache');
    if (body.temperature !== 0) return bypass('temperature_not_zero');
    // A request flagged as a possible injection is never served from, or written to, the cache: one poisoned
    // answer must not be replayed to others, and a flagged prompt must not pollute the semantic index.
    if (headers.flagged) return bypass('guardrail_flagged');

    const rest: Record<string, unknown> = { ...body };
    for (const f of KEY_IGNORED_FIELDS) delete rest[f];
    const plan: CachePlan = { mode: 'cache', userId, exactKey: `${this.prefix}:x:${userId}:${hashCanonical(rest)}` };

    if (key.cacheMode === 'semantic' && this.embedder) {
      const msgs = body.messages;
      const text = plainUserText(msgs[msgs.length - 1] as { role?: unknown; content?: unknown });
      if (text !== null) {
        const { messages: _m, ...params } = rest as { messages: unknown[] } & Record<string, unknown>;
        const partition = hashCanonical({ params, context: msgs.slice(0, -1), embedder: this.embedder.model });
        plan.semantic = { partition, text };
      }
    }
    return plan;
  }

  // --- lookup ---------------------------------------------------------------------------------

  async lookup(plan: CachePlan, signal?: AbortSignal): Promise<LookupResult> {
    if (plan.mode !== 'cache' || !plan.exactKey) return { kind: 'miss' };
    let gen: string;
    try {
      const r = await this.redis
        .pipeline()
        .get(plan.exactKey)
        .get(`${this.prefix}:gen`)
        .get(`${this.prefix}:gen:${plan.userId}`)
        .exec();
      const err = r?.find(([e]) => e)?.[0];
      if (!r || err) throw err ?? new Error('empty pipeline result');
      gen = `${(r[1]![1] as string | null) ?? '0'}.${(r[2]![1] as string | null) ?? '0'}`;
      plan.gen = gen;
      plan.storable = true;
      const raw = r[0]![1] as string | null;
      if (raw) {
        const entry = parseEntry(raw);
        if (entry && entry.gen === gen) return { kind: 'hit', source: 'exact', entry };
      }
    } catch (err) {
      this.opts.log.warn({ err }, 'cache lookup failed; serving without cache');
      plan.storable = false;
      return { kind: 'error' };
    }

    if (plan.semantic && this.embedder) {
      try {
        const hit = await this.semanticLookup(plan, gen, signal);
        if (hit) return hit;
      } catch (err) {
        // Embedding or Redis trouble: no semantic hit, and no semantic store for this request.
        plan.vector = undefined;
        this.bump('error');
        this.opts.log.warn({ err: (err as Error).message }, 'semantic cache lookup failed; continuing as a miss');
      }
    }
    return { kind: 'miss' };
  }

  private async semanticLookup(plan: CachePlan, gen: string, signal?: AbortSignal): Promise<LookupResult | null> {
    const sem = plan.semantic!;
    this.bump('embed_calls');
    const vec = normalize(await this.embedder!.embed(sem.text, signal));
    plan.vector = vec;

    const listKey = `${this.prefix}:s:${plan.userId}:${sem.partition}`;
    const elems = await this.redis.lrange(listKey, 0, this.cfg.semantic.maxEntries - 1);
    const now = (this.opts.clock?.() ?? new Date()).getTime();
    let best: { id: string; sim: number; raw: string } | null = null;
    const dead: string[] = [];
    for (const el of elems) {
      const [id, exp, g, b64] = el.split('|');
      if (!id || !b64 || Number(exp) <= now || g !== gen) {
        dead.push(el);
        continue;
      }
      const v = decodeVec(b64);
      if (v.length !== vec.length) continue;
      const sim = cosine(vec, v);
      if (!best || sim > best.sim) best = { id, sim, raw: el };
    }
    if (dead.length > 0) this.prune(listKey, dead);
    if (!best || best.sim < this.cfg.semantic.threshold) return null;

    const raw = await this.redis.get(`${this.prefix}:sr:${plan.userId}:${best.id}`);
    const entry = raw ? parseEntry(raw) : null;
    if (!entry || entry.gen !== gen) {
      this.prune(listKey, [best.raw]);
      return null;
    }
    return { kind: 'hit', source: 'semantic', entry, similarity: best.sim };
  }

  private prune(listKey: string, elems: string[]): void {
    this.track(
      (async () => {
        const p = this.redis.pipeline();
        for (const e of elems) p.lrem(listKey, 0, e);
        await p.exec();
      })().catch(() => undefined),
    );
  }

  // --- store ----------------------------------------------------------------------------------

  /** Whether a finished response may be cached. */
  cacheable(entry: Omit<CacheEntry, 'gen' | 'v'>): boolean {
    if (entry.choices.length === 0) return false;
    for (const c of entry.choices as Array<{ finish_reason?: string | null }>) {
      if (c?.finish_reason === 'content_filter' || !c?.finish_reason) return false;
    }
    return true;
  }

  /** Fire-and-forget (tracked for drain()). Never throws. */
  store(plan: CachePlan, data: Omit<CacheEntry, 'gen' | 'v' | 'replayable' | 'created'>): void {
    if (plan.mode !== 'cache' || !plan.exactKey || !plan.gen || plan.storable === false) return;
    const full: Omit<CacheEntry, 'gen' | 'v'> = { ...data, created: Math.floor(Date.now() / 1000), replayable: data.choices.every((c) => isPlainMessage((c as { message?: unknown }).message)) };
    if (!this.cacheable(full)) return;
    const entry: CacheEntry = { v: 1, gen: plan.gen, ...full };
    const json = JSON.stringify(entry);
    if (Buffer.byteLength(json) > this.cfg.maxEntryBytes) return;

    this.track(
      (async () => {
        const ttl = this.cfg.ttlSeconds;
        const p = this.redis.pipeline().set(plan.exactKey!, json, 'EX', ttl);
        if (plan.vector && plan.semantic) {
          const id = randomUUID();
          const listKey = `${this.prefix}:s:${plan.userId}:${plan.semantic.partition}`;
          const expiresAt = (this.opts.clock?.() ?? new Date()).getTime() + ttl * 1000;
          p.set(`${this.prefix}:sr:${plan.userId}:${id}`, json, 'EX', ttl)
            .lpush(listKey, `${id}|${expiresAt}|${plan.gen}|${encodeVec(plan.vector)}`)
            .ltrim(listKey, 0, this.cfg.semantic.maxEntries - 1)
            .pexpire(listKey, ttl * 1000);
        }
        const r = await p.exec();
        const err = r?.find(([e]) => e)?.[0];
        if (err) throw err;
        this.bump('store');
      })().catch((err) => {
        this.opts.log.warn({ err }, 'cache store failed');
        this.bump('error');
      }),
    );
  }

  // --- invalidation & stats -------------------------------------------------------------------

  /** Makes every entry of this user (or of everyone) unreadable. O(1): entries expire by TTL. */
  async invalidate(scope: 'mine' | 'all', userId: string): Promise<void> {
    await this.redis.incr(scope === 'all' ? `${this.prefix}:gen` : `${this.prefix}:gen:${userId}`);
  }

  /** Counts one request's cache outcome (fire-and-forget). */
  record(kind: 'hit_exact' | 'hit_semantic' | 'miss' | 'error'): void {
    this.bump(kind);
  }

  async stats(): Promise<CacheStats> {
    const h = await this.redis.hgetall(`${this.prefix}:stats`);
    const n = (k: string) => Number(h[k] ?? 0);
    const hits = n('hit_exact') + n('hit_semantic');
    const misses = n('miss');
    return {
      hitsExact: n('hit_exact'),
      hitsSemantic: n('hit_semantic'),
      misses,
      stores: n('store'),
      errors: n('error'),
      embedCalls: n('embed_calls'),
      hitRate: hits + misses > 0 ? hits / (hits + misses) : null,
    };
  }

  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  private bump(field: string): void {
    this.track(
      this.redis
        .hincrby(`${this.prefix}:stats`, field, 1)
        .then(() => undefined)
        .catch(() => undefined),
    );
  }

  private track(p: Promise<void>): void {
    const t = p.finally(() => this.pending.delete(t));
    this.pending.add(t);
  }
}

function parseEntry(raw: string): CacheEntry | null {
  try {
    const e = JSON.parse(raw) as CacheEntry;
    return e && e.v === 1 && Array.isArray(e.choices) ? e : null;
  } catch {
    return null;
  }
}
