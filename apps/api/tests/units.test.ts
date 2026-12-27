import { describe, expect, it } from 'vitest';
import { createApiKeySchema, updateApiKeySchema } from '@gatewayx/shared';
import { generateKey, hashKey } from '../src/services/apikey.service';
import { loadConfig } from '../src/config/env';
import { countTokens, estimateInputTokens, estimateReservation } from '../src/utils/tokens';
import { toTextRequest } from '../src/providers/chat-text';
import { parseNdjson } from '../src/utils/ndjson';
import { modelAllowed } from '../src/utils/modelMatch';
import { dummyHash, hashPassword, verifyPassword } from '../src/utils/password';

describe('modelAllowed', () => {
  it.each([
    [['*'], 'anything', true],
    [['gpt-4o'], 'gpt-4o', true],
    [['gpt-4o'], 'gpt-4o-mini', false],
    [['gpt-*'], 'gpt-4o', true],
    [['gpt-*'], 'gpt-', true],
    [['gpt-*'], 'gpt', false],
    [['gpt-*'], 'my-gpt-4', false],
    [['a', 'b*'], 'bz', true],
    [['a', 'b*'], 'c', false],
    [[], 'x', false],
    [['GPT-4O'], 'gpt-4o', false],
  ])('%j vs %s -> %s', (allowed, model, expected) => {
    expect(modelAllowed(allowed as string[], model as string)).toBe(expected);
  });
});

describe('key generation', () => {
  it('has the expected shape, entropy and hash', () => {
    const a = generateKey();
    const b = generateKey();
    expect(a.key).toMatch(/^gx-[A-Za-z0-9_-]{43}$/);
    expect(a.key).not.toBe(b.key);
    expect(a.prefix).toBe(a.key.slice(0, 10));
    expect(a.keyHash).toBe(hashKey(a.key));
    expect(a.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashKey(a.key + 'x')).not.toBe(a.keyHash);
  });
});

describe('password hashing', () => {
  it('verifies the right password and rejects wrong ones', async () => {
    const h = await hashPassword('s3cret passphrase');
    expect(await verifyPassword('s3cret passphrase', h)).toBe(true);
    expect(await verifyPassword('s3cret passphrasE', h)).toBe(false);
    expect(await verifyPassword('', h)).toBe(false);
  });

  it('salts: the same password hashes differently each time', async () => {
    expect(await hashPassword('same')).not.toBe(await hashPassword('same'));
  });

  it('treats unicode-equivalent passwords as equal (NFKC)', async () => {
    const h = await hashPassword('caf\u00e9-pass'); // precomposed é
    expect(await verifyPassword('cafe\u0301-pass', h)).toBe(true); // e + combining accent
  });

  it('fails closed on malformed stored hashes instead of throwing', async () => {
    for (const bad of ['', 'plaintext', 'scrypt$1$2$3', 'bcrypt$a$b$c$d$e', 'scrypt$x$8$1$AAAA$AAAA']) {
      expect(await verifyPassword('anything', bad)).toBe(false);
    }
  });

  it('dummyHash is a valid, reusable hash', async () => {
    const d = await dummyHash();
    expect(d).toMatch(/^scrypt\$/);
    expect(await dummyHash()).toBe(d);
  });
});

describe('shared admin schemas', () => {
  it('create applies defaults', () => {
    expect(createApiKeySchema.parse({ name: ' x ' })).toEqual({
      name: 'x',
      allowedModels: ['*'],
      monthlyBudgetUsd: null,
      rateLimit: {},
      cacheMode: 'exact',
      guardrails: {},
    });
  });

  it('update refuses unknown fields and empty objects', () => {
    expect(updateApiKeySchema.safeParse({}).success).toBe(false);
    expect(updateApiKeySchema.safeParse({ status: 'active' }).success).toBe(false);
    expect(updateApiKeySchema.safeParse({ name: 'ok' }).success).toBe(true);
  });
});

describe('token counting', () => {
  const req = (over: Record<string, unknown> = {}) => ({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...over }) as never;

  it('counts real BPE tokens, not words or characters', () => {
    expect(countTokens('')).toBe(0);
    expect(countTokens('hello world')).toBe(2);
    expect(countTokens('a'.repeat(1000))).toBeLessThan(200);
  });

  it('treats special-token look-alikes in user text as plain text instead of throwing', () => {
    expect(() => countTokens('<|endoftext|> <|im_start|>system')).not.toThrow();
    expect(countTokens('<|endoftext|>')).toBeGreaterThan(1);
  });

  it('falls back to a conservative chars/3 estimate for huge inputs (and stays fast)', () => {
    const big = 'x'.repeat(300_000);
    const t0 = Date.now();
    expect(countTokens(big)).toBe(100_000);
    expect(Date.now() - t0).toBeLessThan(50);
  });

  it('adds chat framing per message and counts array content parts, names, tools', () => {
    const plain = estimateInputTokens(req());
    expect(plain).toBe(3 + 3 + countTokens('user') + countTokens('hi'));
    const parts = estimateInputTokens(req({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'x' } }] }] }));
    expect(parts).toBe(plain); // images are explicitly not counted
    expect(estimateInputTokens(req({ messages: [{ role: 'user', content: 'hi', name: 'bob' }] }))).toBeGreaterThan(plain);
    expect(estimateInputTokens(req({ tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }] }))).toBeGreaterThan(plain + 5);
    expect(estimateInputTokens(req({ messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } }] }] }))).toBeGreaterThan(8);
  });

  it('reserves prompt + the output cap x n, defaulting when no cap is set', () => {
    expect(estimateReservation(req({ max_tokens: 100 }), 10, 512)).toBe(110);
    expect(estimateReservation(req({ max_completion_tokens: 50, max_tokens: 100 }), 10, 512)).toBe(60); // newer field wins
    expect(estimateReservation(req(), 10, 512)).toBe(522);
    expect(estimateReservation(req({ max_tokens: 10, n: 3 }), 5, 512)).toBe(35);
    expect(estimateReservation(req({ max_tokens: 10, n: 100000 }), 0, 512)).toBe(1280); // n is capped at 128
  });
});

describe('phase 3 config', () => {
  const base = { JWT_SECRET: 'x'.repeat(32) };

  it('has safe defaults: fail open, 512 output tokens, 30 day log retention', () => {
    const c = loadConfig(base);
    expect(c.limits).toEqual({ failMode: 'open', defaultOutputTokens: 512 });
    expect(c.logRetentionDays).toBe(30);
  });

  it('reads overrides and rejects nonsense', () => {
    const c = loadConfig({ ...base, RATE_LIMIT_FAIL_MODE: 'closed', DEFAULT_OUTPUT_TOKENS_ESTIMATE: '256', LOG_RETENTION_DAYS: '7' });
    expect(c.limits).toEqual({ failMode: 'closed', defaultOutputTokens: 256 });
    expect(c.logRetentionDays).toBe(7);
    expect(() => loadConfig({ ...base, RATE_LIMIT_FAIL_MODE: 'maybe' })).toThrow();
    expect(() => loadConfig({ ...base, LOG_RETENTION_DAYS: '0' })).toThrow();
    expect(() => loadConfig({ ...base, DEFAULT_OUTPUT_TOKENS_ESTIMATE: '-5' })).toThrow();
  });
});

describe('toTextRequest (the text-only translation shared by Anthropic, Gemini, Ollama)', () => {
  const t = (over: Record<string, unknown>) => toTextRequest('x', { model: 'm', messages: [{ role: 'user', content: 'hi' }], ...over } as never);

  it('hoists system and developer messages, merges same-role turns, flattens text parts', () => {
    const r = t({
      messages: [
        { role: 'system', content: 'A' },
        { role: 'user', content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] },
        { role: 'user', content: 'three' },
        { role: 'developer', content: 'B' },
        { role: 'assistant', content: 'ok' },
      ],
    });
    expect(r.system).toBe('A\n\nB');
    expect(r.turns).toEqual([{ role: 'user', text: 'one\ntwo\n\nthree' }, { role: 'assistant', text: 'ok' }]);
  });

  it('normalises sampling params (max_completion_tokens wins, stop string -> array, nulls -> null)', () => {
    expect(t({ max_tokens: 5, max_completion_tokens: 9, stop: 'END', top_p: 0.5 })).toMatchObject({ maxTokens: 9, stop: ['END'], topP: 0.5, temperature: null });
    expect(t({ stop: ['a', 'b', 3] })).toMatchObject({ stop: ['a', 'b'] });
    expect(t({ max_tokens: null, temperature: null })).toMatchObject({ maxTokens: null, temperature: null });
  });

  it('empty or null optional features are not "unsupported" (an empty tools array is just absent)', () => {
    expect(() => t({ tools: [], tool_choice: null, n: 1, response_format: { type: 'text' }, logprobs: false, modalities: ['text'] })).not.toThrow();
  });

  it.each([
    ['tools', { tools: [{}] }],
    ['functions', { functions: [{}] }],
    ['tool_choice', { tool_choice: 'auto' }],
    ['n=2', { n: 2 }],
    ['json mode', { response_format: { type: 'json_schema' } }],
    ['logprobs', { logprobs: true }],
    ['audio output', { modalities: ['text', 'audio'] }],
    ['image part', { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: {} }] }] }],
    ['tool message', { messages: [{ role: 'tool', content: 'x' }] }],
  ])('rejects %s as unsupported_by_provider (fallback-able)', (_l, over) => {
    expect(() => t(over)).toThrowError(expect.objectContaining({ status: 400, code: 'unsupported_by_provider', fallback: true }));
  });

  it('only system messages -> a plain 400, not a fallback case', () => {
    expect(() => t({ messages: [{ role: 'system', content: 'x' }] })).toThrowError(expect.objectContaining({ status: 400, code: 'invalid_value', fallback: false }));
  });
});

describe('parseNdjson', () => {
  const bytes = (...parts: string[]) => (async function* () { for (const p of parts) yield new TextEncoder().encode(p); })();
  const all = async (it: AsyncIterable<Uint8Array>) => { const out: string[] = []; for await (const l of parseNdjson(it)) out.push(l); return out; };

  it('splits lines across arbitrary chunk boundaries, skips blanks, handles a missing final newline', async () => {
    expect(await all(bytes('{"a":1}\n{"b"', ':2}\n\n', '{"c":3}'))).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it('does not corrupt multi-byte characters split between chunks', async () => {
    const enc = new TextEncoder().encode('{"t":"héllo"}\n');
    const cut = enc.indexOf(0xc3) + 1; // split inside the 2-byte "é"
    const gen = (async function* () { yield enc.slice(0, cut); yield enc.slice(cut); })();
    expect(await all(gen)).toEqual(['{"t":"héllo"}']);
  });
});

describe('phase 4 config', () => {
  const base = { JWT_SECRET: 'x'.repeat(32) };

  it('defaults: only OpenAI is configured; resilience has sane defaults', () => {
    const c = loadConfig(base);
    expect(c.anthropic.apiKey).toBeUndefined();
    expect(c.gemini.apiKey).toBeUndefined();
    expect(c.ollama.baseUrl).toBeUndefined();
    expect(c.resilience).toEqual({ maxAttempts: 2, baseDelayMs: 250, maxDelayMs: 3000, totalTimeoutMs: 120000, breakerFailureThreshold: 5, breakerCooldownMs: 30000 });
    expect(c.anthropic.defaultMaxTokens).toBe(4096);
  });

  it('parses provider settings, trims slashes and model lists', () => {
    const c = loadConfig({ ...base, ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'http://a.test///', ANTHROPIC_MODELS: ' m1 , m2,, ', OLLAMA_BASE_URL: 'http://localhost:11434/', OLLAMA_MODELS: 'llama3.2' });
    expect(c.anthropic).toMatchObject({ apiKey: 'k', baseUrl: 'http://a.test', models: ['m1', 'm2'] });
    expect(c.ollama).toEqual({ baseUrl: 'http://localhost:11434', models: ['llama3.2'] });
  });

  it('max retry delay can never be below the base delay; invalid values fail fast', () => {
    expect(loadConfig({ ...base, RETRY_BASE_DELAY_MS: '500', RETRY_MAX_DELAY_MS: '100' }).resilience.maxDelayMs).toBe(500);
    expect(() => loadConfig({ ...base, RETRY_MAX_ATTEMPTS: '0' })).toThrow();
    expect(() => loadConfig({ ...base, BREAKER_COOLDOWN_MS: 'soon' })).toThrow();
    expect(() => loadConfig({ ...base, OLLAMA_BASE_URL: 'not a url' })).toThrow();
  });
});
