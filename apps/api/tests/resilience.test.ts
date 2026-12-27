import { describe, expect, it } from 'vitest';
import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from '@gatewayx/shared';
import { GatewayError } from '../src/errors/gateway-error';
import type { CallCtx, ProviderAdapter } from '../src/providers/provider.interface';
import { BreakerRegistry, CircuitBreaker } from '../src/services/circuit-breaker';
import { Resilience, countsAgainstBreaker, failureKind, type ResilienceOptions, type Target } from '../src/services/resilience';

// ---------------------------------------------------------------------------------------------- helpers
const transient = (code = 'upstream_error', headers: Record<string, string> = {}) => new GatewayError(502, 'api_error', 'boom', { code, retryable: true, headers });
const rateLimited = (retryAfter: string) => transient('upstream_rate_limit', { 'Retry-After': retryAfter });
const badRequest = () => new GatewayError(400, 'invalid_request_error', 'bad', { code: 'invalid_value' });
const authFail = () => new GatewayError(502, 'api_error', 'creds', { code: 'upstream_auth_error' });
const unsupported = () => new GatewayError(400, 'invalid_request_error', 'no tools', { code: 'unsupported_by_provider', fallback: true });

type Step = 'ok' | GatewayError;

/** A provider whose n-th call follows a script (the last step repeats). */
class Fake implements ProviderAdapter {
  calls: string[] = []; // models it was asked for
  constructor(readonly name: string, private readonly script: Step[]) {}
  private step(model: string): Step {
    this.calls.push(model);
    return this.script[Math.min(this.calls.length - 1, this.script.length - 1)]!;
  }
  async chat(req: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    const s = this.step(req.model);
    if (s !== 'ok') throw s;
    return { id: 'x', object: 'chat.completion', created: 1, model: req.model, choices: [] };
  }
  async *chatStream(req: ChatCompletionRequest): AsyncGenerator<ChatCompletionChunk, void, void> {
    const s = this.step(req.model);
    if (s !== 'ok') throw s;
    yield { id: 'x', object: 'chat.completion.chunk', created: 1, model: req.model, choices: [{ delta: { content: 'a' } }] };
    yield { id: 'x', object: 'chat.completion.chunk', created: 1, model: req.model, choices: [{ delta: { content: 'b' } }] };
  }
  listModels = () => [];
  isConfigured = () => true;
  normalizeError = (e: unknown) => (e instanceof GatewayError ? e : transient('upstream_connection_error'));
}

function setup(adapters: Fake[], over: Partial<ResilienceOptions> = {}, breaker = { failureThreshold: 5, cooldownMs: 1000 }) {
  const clock = { t: 0 };
  const sleeps: number[] = [];
  const breakers = new BreakerRegistry(breaker, () => clock.t);
  const r = new Resilience(
    {
      maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 1000, totalTimeoutMs: 10_000, breakers,
      now: () => clock.t,
      sleep: async (ms) => void (sleeps.push(ms), (clock.t += ms)),
      random: () => 1, // delay = the full cap: deterministic
      ...over,
    },
    (name) => {
      const a = adapters.find((x) => x.name === name);
      if (!a) throw new GatewayError(503, 'provider_unavailable', 'nope', { code: 'provider_not_configured' });
      return a;
    },
  );
  const ctx = (signal = new AbortController().signal): CallCtx => ({ requestId: 'r', signal });
  return { r, clock, sleeps, breakers, ctx };
}

const req = { model: 'alias', messages: [{ role: 'user', content: 'hi' }] } as ChatCompletionRequest;
const T = (provider: string, model = `${provider}-model`): Target => ({ provider, model });
const rejection = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as GatewayError;
  }
  throw new Error('expected rejection');
};

// ---------------------------------------------------------------------------------------------- breaker
describe('CircuitBreaker', () => {
  const mk = (threshold = 3, cooldownMs = 1000) => {
    const clock = { t: 0 };
    return { clock, b: new CircuitBreaker({ failureThreshold: threshold, cooldownMs }, () => clock.t) };
  };

  it('stays closed below the threshold and a success resets the streak (failures must be CONSECUTIVE)', () => {
    const { b } = mk();
    b.acquire()!.failure();
    b.acquire()!.failure();
    b.acquire()!.success();
    b.acquire()!.failure();
    b.acquire()!.failure();
    expect(b.snapshot()).toMatchObject({ state: 'closed', consecutiveFailures: 2 });
    expect(b.acquire()).not.toBeNull();
  });

  it('opens after N consecutive failures and rejects calls until the cooldown passes', () => {
    const { b, clock } = mk(3, 1000);
    for (let i = 0; i < 3; i++) b.acquire()!.failure('upstream_error');
    expect(b.snapshot()).toMatchObject({ state: 'open', opens: 1, lastErrorCode: 'upstream_error', retryAfterMs: 1000 });
    expect(b.acquire()).toBeNull();
    clock.t = 999;
    expect(b.acquire()).toBeNull();
    expect(b.retryAfterMs()).toBe(1);
    clock.t = 1000;
    expect(b.acquire()).not.toBeNull();
  });

  it('half-open admits exactly ONE probe at a time', () => {
    const { b, clock } = mk(1, 1000);
    b.acquire()!.failure();
    clock.t = 1000;
    expect(b.snapshot().state).toBe('half_open'); // "would admit a probe now"
    const probe = b.acquire()!;
    expect(probe.probe).toBe(true);
    expect(b.acquire()).toBeNull();
    expect(b.acquire()).toBeNull();
    probe.success();
    expect(b.snapshot()).toMatchObject({ state: 'closed', consecutiveFailures: 0 });
    expect(b.acquire()!.probe).toBe(false);
  });

  it('a failed probe re-opens the circuit for a full new cooldown', () => {
    const { b, clock } = mk(1, 1000);
    b.acquire()!.failure();
    clock.t = 1000;
    b.acquire()!.failure();
    expect(b.snapshot()).toMatchObject({ state: 'open', opens: 2 });
    clock.t = 1999;
    expect(b.acquire()).toBeNull();
    clock.t = 2000;
    expect(b.acquire()!.probe).toBe(true);
  });

  it('a neutral probe (caller error / client abort) releases the slot without changing state', () => {
    const { b, clock } = mk(1, 1000);
    b.acquire()!.failure();
    clock.t = 1000;
    b.acquire()!.neutral();
    expect(b.snapshot().state).toBe('half_open');
    expect(b.acquire()!.probe).toBe(true); // the next request becomes the probe
  });

  it('permits are single-use: settling twice does nothing', () => {
    const { b } = mk(2);
    const p = b.acquire()!;
    p.failure();
    p.failure();
    expect(b.snapshot().consecutiveFailures).toBe(1);
  });

  it('a slow success that started BEFORE the circuit opened does not close it', () => {
    const { b } = mk(2);
    const slow = b.acquire()!;
    b.acquire()!.failure();
    b.acquire()!.failure(); // opens
    slow.success();
    expect(b.snapshot().state).toBe('open');
    expect(b.acquire()).toBeNull();
  });

  it('counts successes and failures for the health endpoint', () => {
    const { b } = mk(10);
    b.acquire()!.success();
    b.acquire()!.failure();
    expect(b.snapshot()).toMatchObject({ successes: 1, failures: 1 });
    expect(b.snapshot().lastFailureAt).toMatch(/^1970-/); // fake clock epoch
  });
});

describe('failure classification', () => {
  it('retryable -> retry; fallback flag / credential / quota / unconfigured -> next target; caller errors -> fatal', () => {
    expect(failureKind(transient())).toBe('retry');
    expect(failureKind(unsupported())).toBe('next');
    expect(failureKind(authFail())).toBe('next');
    expect(failureKind(new GatewayError(429, 'rate_limit_error', 'q', { code: 'upstream_quota_exceeded' }))).toBe('next');
    expect(failureKind(new GatewayError(503, 'provider_unavailable', 'x', { code: 'provider_not_configured' }))).toBe('next');
    expect(failureKind(badRequest())).toBe('fatal');
  });

  it('only provider-health failures count toward the breaker', () => {
    expect(countsAgainstBreaker(transient())).toBe(true);
    expect(countsAgainstBreaker(authFail())).toBe(true);
    expect(countsAgainstBreaker(unsupported())).toBe(false);
    expect(countsAgainstBreaker(badRequest())).toBe(false);
    expect(countsAgainstBreaker(new GatewayError(503, 'provider_unavailable', 'x', { code: 'provider_not_configured' }))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------- retries / fallback (non-streaming)
describe('Resilience.chat', () => {
  it('first try success: one attempt, no sleeping, model rewritten to the target model', async () => {
    const a = new Fake('a', ['ok']);
    const { r, sleeps, ctx } = setup([a]);
    const res = await r.chat([T('a', 'real-model')], req, ctx());
    expect(res).toMatchObject({ provider: 'a', model: 'real-model', attempts: 1 });
    expect(a.calls).toEqual(['real-model']);
    expect(sleeps).toEqual([]);
  });

  it('retries a transient failure on the same target, with exponential backoff (full jitter, capped)', async () => {
    const a = new Fake('a', [transient(), transient(), 'ok']);
    const { r, sleeps, ctx } = setup([a], { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 150 });
    const res = await r.chat([T('a')], req, ctx());
    expect(res.attempts).toBe(3);
    expect(sleeps).toEqual([100, 150]); // random=1: 100*2^0, then min(150, 100*2^1)
  });

  it('jitter spreads the delay between 0 and the cap', async () => {
    const a = new Fake('a', [transient(), 'ok']);
    const { r, sleeps, ctx } = setup([a], { random: () => 0.25, baseDelayMs: 400 });
    await r.chat([T('a')], req, ctx());
    expect(sleeps).toEqual([100]);
  });

  it('after the last retry it falls through to the next target', async () => {
    const a = new Fake('a', [transient()]);
    const b = new Fake('b', ['ok']);
    const { r, ctx } = setup([a, b]);
    const res = await r.chat([T('a'), T('b', 'bm')], req, ctx());
    expect(res).toMatchObject({ provider: 'b', model: 'bm', attempts: 3 });
    expect(a.calls).toHaveLength(2);
  });

  it('does not retry or fall back on a caller error (400): that would only repeat the same mistake', async () => {
    const a = new Fake('a', [badRequest()]);
    const b = new Fake('b', ['ok']);
    const { r, sleeps, ctx } = setup([a, b]);
    const err = await rejection(r.chat([T('a'), T('b')], req, ctx()));
    expect({ status: err.status, attempts: err.attempts }).toEqual({ status: 400, attempts: 1 });
    expect(b.calls).toEqual([]);
    expect(sleeps).toEqual([]);
  });

  it('credential failures and unsupported features skip to the next target WITHOUT retrying the first', async () => {
    const a = new Fake('a', [authFail()]);
    const b = new Fake('b', [unsupported()]);
    const c = new Fake('c', ['ok']);
    const { r, sleeps, ctx } = setup([a, b, c]);
    const res = await r.chat([T('a'), T('b'), T('c')], req, ctx());
    expect(res).toMatchObject({ provider: 'c', attempts: 3 });
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('an unsupported-feature skip does not count against the provider\'s circuit, a credential failure does', async () => {
    const a = new Fake('a', [unsupported()]);
    const b = new Fake('b', [authFail()]);
    const c = new Fake('c', ['ok']);
    const { r, breakers, ctx } = setup([a, b, c]);
    await r.chat([T('a'), T('b'), T('c')], req, ctx());
    expect(breakers.get('a').snapshot()).toMatchObject({ failures: 0, consecutiveFailures: 0 });
    expect(breakers.get('b').snapshot()).toMatchObject({ failures: 1 });
    expect(breakers.get('c').snapshot()).toMatchObject({ successes: 1 });
  });

  it('when everything fails it reports the real provider failure, not a trailing "unsupported"', async () => {
    const a = new Fake('a', [transient('upstream_timeout')]);
    const b = new Fake('b', [unsupported()]);
    const { r, ctx } = setup([a, b], { maxAttempts: 1 });
    const err = await rejection(r.chat([T('a'), T('b')], req, ctx()));
    expect({ status: err.status, code: err.code, attempts: err.attempts }).toEqual({ status: 502, code: 'upstream_timeout', attempts: 2 });
  });

  it('honours Retry-After when it is within the max delay', async () => {
    const a = new Fake('a', [rateLimited('2'), 'ok']);
    const { r, sleeps, ctx } = setup([a], { maxDelayMs: 3000, baseDelayMs: 10 });
    await r.chat([T('a')], req, ctx());
    expect(sleeps).toEqual([2000]);
  });

  it('does not wait for a Retry-After longer than the max delay: it moves on to the next target at once', async () => {
    const a = new Fake('a', [rateLimited('30')]);
    const b = new Fake('b', ['ok']);
    const { r, sleeps, ctx } = setup([a, b], { maxDelayMs: 3000 });
    const res = await r.chat([T('a'), T('b')], req, ctx());
    expect(res.provider).toBe('b');
    expect(a.calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('stops starting new attempts once the total time budget is spent (a slow failing call eats the budget)', async () => {
    const b = new Fake('b', ['ok']);
    const a = new Fake('a', [transient()]);
    const { r, clock, ctx } = setup([a, b], { maxAttempts: 5, totalTimeoutMs: 500 });
    a.chat = async () => { a.calls.push('x'); clock.t += 600; throw transient(); }; // one attempt takes 600ms
    const err = await rejection(r.chat([T('a'), T('b')], req, ctx()));
    expect({ code: err.code, attempts: err.attempts }).toEqual({ code: 'upstream_error', attempts: 1 });
    expect(a.calls).toHaveLength(1); // no retry
    expect(b.calls).toEqual([]); // no fallback either: the budget is gone
  });

  it('a backoff that would overrun the budget is skipped, but the next target is still tried while time remains', async () => {
    const a = new Fake('a', [transient()]);
    const b = new Fake('b', ['ok']);
    const { r, sleeps, ctx } = setup([a, b], { maxAttempts: 5, baseDelayMs: 400, maxDelayMs: 400, totalTimeoutMs: 500 });
    const res = await r.chat([T('a'), T('b')], req, ctx());
    expect(res.provider).toBe('b');
    expect(sleeps).toEqual([400]); // a's first retry fit (400 < 500); its second would end at 800
    expect(a.calls).toHaveLength(2);
  });

  it('skips a provider that is not registered and uses the next one', async () => {
    const b = new Fake('b', ['ok']);
    const { r, ctx } = setup([b]);
    expect((await r.chat([T('ghost'), T('b')], req, ctx())).provider).toBe('b');
  });

  it('a client abort during the backoff sleep stops everything immediately', async () => {
    const a = new Fake('a', [transient()]);
    const ac = new AbortController();
    const { r, ctx } = setup([a], { sleep: async (_ms, signal) => { ac.abort(new Error('client left')); if (signal.aborted) throw signal.reason; } });
    const err = await rejection(r.chat([T('a')], req, ctx(ac.signal)));
    expect(err.message).toBe('client left');
    expect(a.calls).toHaveLength(1);
  });

  it('an abort is neutral for the breaker (the provider did nothing wrong)', async () => {
    const ac = new AbortController();
    const a = new Fake('a', ['ok']);
    a.chat = async () => { ac.abort(new Error('gone')); throw new Error('aborted'); };
    const { r, breakers, ctx } = setup([a]);
    await rejection(r.chat([T('a')], req, ctx(ac.signal)));
    expect(breakers.get('a').snapshot()).toMatchObject({ failures: 0, successes: 0 });
  });

  it('an unexpected non-GatewayError is normalised via the adapter (treated as a transient connection error)', async () => {
    const a = new Fake('a', ['ok']);
    let n = 0;
    a.chat = async (q) => { if (n++ === 0) throw new TypeError('socket hang up'); return { id: 'x', object: 'chat.completion', created: 1, model: q.model, choices: [] }; };
    const { r, ctx } = setup([a]);
    expect((await r.chat([T('a')], req, ctx())).attempts).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------- breaker integration
describe('Resilience + circuit breaker', () => {
  it('opens after N failed attempts, then skips the provider without calling it', async () => {
    const a = new Fake('a', [transient()]);
    const b = new Fake('b', ['ok']);
    const { r, ctx } = setup([a, b], { maxAttempts: 1 }, { failureThreshold: 2, cooldownMs: 1000 });
    await r.chat([T('a'), T('b')], req, ctx()); // a fails (1)
    await r.chat([T('a'), T('b')], req, ctx()); // a fails (2) -> open
    expect(a.calls).toHaveLength(2);
    const res = await r.chat([T('a'), T('b')], req, ctx());
    expect(res).toMatchObject({ provider: 'b', attempts: 1 });
    expect(a.calls).toHaveLength(2); // not called
  });

  it('retries count toward the breaker too: one request can open it', async () => {
    const a = new Fake('a', [transient()]);
    const { r, breakers, ctx } = setup([a], { maxAttempts: 3 }, { failureThreshold: 2, cooldownMs: 1000 });
    const err = await rejection(r.chat([T('a')], req, ctx()));
    expect(a.calls).toHaveLength(2); // the 3rd attempt was refused by the now-open circuit
    expect(err.attempts).toBe(2);
    expect(breakers.get('a').snapshot().state).toBe('open');
  });

  it('with every circuit open and nothing else to try: 503 circuit_open with Retry-After', async () => {
    const a = new Fake('a', [transient()]);
    const { r, clock, ctx } = setup([a], { maxAttempts: 1 }, { failureThreshold: 1, cooldownMs: 5000 });
    await rejection(r.chat([T('a')], req, ctx()));
    clock.t = 1000;
    const err = await rejection(r.chat([T('a')], req, ctx()));
    expect({ status: err.status, code: err.code, retryAfter: err.headers['Retry-After'], attempts: err.attempts }).toEqual({ status: 503, code: 'circuit_open', retryAfter: '4', attempts: 0 });
    expect(a.calls).toHaveLength(1);
  });

  it('half-open probe: success closes the circuit and traffic flows again', async () => {
    const a = new Fake('a', [transient(), transient(), 'ok']);
    const { r, clock, breakers, ctx } = setup([a], { maxAttempts: 1 }, { failureThreshold: 2, cooldownMs: 1000 });
    await rejection(r.chat([T('a')], req, ctx()));
    await rejection(r.chat([T('a')], req, ctx()));
    expect(breakers.get('a').snapshot().state).toBe('open');
    clock.t = 1000;
    expect((await r.chat([T('a')], req, ctx())).provider).toBe('a'); // the probe
    expect(breakers.get('a').snapshot().state).toBe('closed');
  });

  it('half-open probe: failure re-opens it', async () => {
    const a = new Fake('a', [transient()]);
    const { r, clock, breakers, ctx } = setup([a], { maxAttempts: 1 }, { failureThreshold: 1, cooldownMs: 1000 });
    await rejection(r.chat([T('a')], req, ctx()));
    clock.t = 1000;
    await rejection(r.chat([T('a')], req, ctx())); // probe fails
    expect(breakers.get('a').snapshot()).toMatchObject({ state: 'open', opens: 2 });
    expect(a.calls).toHaveLength(2);
  });

  it('a caller error (400) from the probe does not re-open the circuit and frees the probe slot', async () => {
    const a = new Fake('a', [transient(), badRequest(), 'ok']);
    const { r, clock, breakers, ctx } = setup([a], { maxAttempts: 1 }, { failureThreshold: 1, cooldownMs: 1000 });
    await rejection(r.chat([T('a')], req, ctx()));
    clock.t = 1000;
    await rejection(r.chat([T('a')], req, ctx())); // probe gets a 400
    expect(breakers.get('a').snapshot().state).toBe('half_open');
    expect((await r.chat([T('a')], req, ctx())).provider).toBe('a'); // next request probes again
    expect(breakers.get('a').snapshot().state).toBe('closed');
  });
});

// ---------------------------------------------------------------------------------------------- streaming
describe('Resilience.chatStream', () => {
  const drain = async (h: ReturnType<Resilience['chatStream']>) => {
    const out: string[] = [];
    let error: GatewayError | null = null;
    try {
      for await (const c of h.stream) out.push(String((c.choices[0] as any).delta.content));
    } catch (e) {
      error = e as GatewayError;
    }
    return { out, error };
  };

  it('is lazy: nothing is called until the first pull; then served() and attempts() are known', async () => {
    const a = new Fake('a', ['ok']);
    const { r, ctx } = setup([a]);
    const h = r.chatStream([T('a', 'am')], req, ctx());
    expect(a.calls).toEqual([]);
    expect(h.served()).toBeNull();
    await h.stream.next();
    expect(h.served()).toEqual({ provider: 'a', model: 'am' });
    expect(h.attempts()).toBe(1);
    await h.stream.return(undefined);
  });

  it('falls back to the next target when the failure happens BEFORE the first chunk', async () => {
    const a = new Fake('a', [transient()]);
    const b = new Fake('b', ['ok']);
    const { r, ctx } = setup([a, b]);
    const h = r.chatStream([T('a'), T('b')], req, ctx());
    expect((await drain(h)).out).toEqual(['a', 'b']);
    expect(h.served()!.provider).toBe('b');
    expect(h.attempts()).toBe(3);
  });

  it('never switches provider AFTER the first chunk: the failure surfaces to the consumer', async () => {
    const a = new Fake('a', ['ok']);
    a.chatStream = async function* (q) {
      yield { id: 'x', object: 'chat.completion.chunk', created: 1, model: q.model, choices: [{ delta: { content: 'a' } }] };
      throw transient('upstream_stream_truncated');
    };
    const b = new Fake('b', ['ok']);
    const { r, breakers, ctx } = setup([a, b]);
    const { out, error } = await drain(r.chatStream([T('a'), T('b')], req, ctx()));
    expect(out).toEqual(['a']);
    expect(error!.code).toBe('upstream_stream_truncated');
    expect(b.calls).toEqual([]);
    expect(breakers.get('a').snapshot().failures).toBe(1); // a mid-stream failure still says the provider is unhealthy
  });

  it('a stream that completes cleanly counts as a success; one the consumer abandons is neutral', async () => {
    const a = new Fake('a', ['ok']);
    const { r, breakers, ctx } = setup([a], {}, { failureThreshold: 5, cooldownMs: 1000 });
    await drain(r.chatStream([T('a')], req, ctx()));
    expect(breakers.get('a').snapshot().successes).toBe(1);
    const h = r.chatStream([T('a')], req, ctx());
    await h.stream.next();
    await h.stream.return(undefined);
    expect(breakers.get('a').snapshot()).toMatchObject({ successes: 1, failures: 0 });
  });

  it('holds the half-open probe slot until the stream ends, then closes the circuit', async () => {
    const a = new Fake('a', [transient(), 'ok']);
    const { r, clock, breakers, ctx } = setup([a, new Fake('b', ['ok'])], { maxAttempts: 1 }, { failureThreshold: 1, cooldownMs: 1000 });
    await drain(r.chatStream([T('a'), T('b')], req, ctx())); // a fails -> open, b serves
    clock.t = 1000;
    const probe = r.chatStream([T('a'), T('b')], req, ctx());
    await probe.stream.next(); // a is the probe, stream in flight
    const other = r.chatStream([T('a'), T('b')], req, ctx());
    await other.stream.next();
    expect(other.served()!.provider).toBe('b'); // a is busy with its probe
    await drain({ ...probe, stream: probe.stream });
    expect(breakers.get('a').snapshot().state).toBe('closed');
    await other.stream.return(undefined);
  });

  it('every target failing before the first chunk throws the real error with the attempt count', async () => {
    const a = new Fake('a', [transient('upstream_timeout')]);
    const b = new Fake('b', [transient('upstream_error')]);
    const { r, ctx } = setup([a, b], { maxAttempts: 1 });
    const { error } = await drain(r.chatStream([T('a'), T('b')], req, ctx()));
    expect({ code: error!.code, attempts: error!.attempts }).toEqual({ code: 'upstream_error', attempts: 2 });
  });
});
