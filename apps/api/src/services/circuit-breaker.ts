export type CircuitState = 'closed' | 'open' | 'half_open';

export interface BreakerOptions {
  /** Consecutive failures that open the circuit. */
  failureThreshold: number;
  /** How long it stays open before ONE probe request is let through. */
  cooldownMs: number;
}

/** Handed out by `acquire()`; the caller MUST settle it exactly once (extra calls are ignored). */
export interface Permit {
  readonly probe: boolean;
  /** The provider worked. */
  success(): void;
  /** The provider is unhealthy (counts toward opening the circuit). */
  failure(errorCode?: string | null): void;
  /** Nothing learned about provider health (caller's fault, client abort, ...). Releases a probe slot. */
  neutral(): void;
}

export interface BreakerSnapshot {
  state: CircuitState;
  consecutiveFailures: number;
  /** While open: ms until a probe is allowed. */
  retryAfterMs: number;
  opens: number;
  successes: number;
  failures: number;
  lastFailureAt: string | null;
  lastErrorCode: string | null;
}

/**
 * Per-provider circuit breaker: closed -> (N consecutive failures) -> open -> (cooldown) ->
 * half-open, where exactly one probe is admitted; its success closes the circuit, its failure
 * re-opens it for another cooldown.
 *
 * State is in-memory per gateway instance: every instance learns about a sick provider from its own
 * traffic (at most N failed requests each), which avoids a Redis round trip on the hot path.
 */
export class CircuitBreaker {
  private state: CircuitState = 'closed';
  private consecutiveFailures = 0;
  private openedAt = 0;
  private probeInFlight = false;
  private opens = 0;
  private successes = 0;
  private failures = 0;
  private lastFailureAt: number | null = null;
  private lastErrorCode: string | null = null;

  constructor(
    private readonly opts: BreakerOptions,
    private readonly now: () => number = Date.now,
  ) {}

  /** A permit to call the provider, or null while the circuit is open (or a probe is already out). */
  acquire(): Permit | null {
    if (this.state === 'open') {
      if (this.now() - this.openedAt < this.opts.cooldownMs) return null;
      this.state = 'half_open';
      this.probeInFlight = false;
    }
    if (this.state === 'half_open') {
      if (this.probeInFlight) return null;
      this.probeInFlight = true;
      return this.permit(true);
    }
    return this.permit(false);
  }

  snapshot(): BreakerSnapshot {
    const open = this.state === 'open';
    return {
      state: open && this.now() - this.openedAt >= this.opts.cooldownMs ? 'half_open' : this.state, // "would admit a probe now"
      consecutiveFailures: this.consecutiveFailures,
      retryAfterMs: open ? Math.max(0, this.opts.cooldownMs - (this.now() - this.openedAt)) : 0,
      opens: this.opens,
      successes: this.successes,
      failures: this.failures,
      lastFailureAt: this.lastFailureAt === null ? null : new Date(this.lastFailureAt).toISOString(),
      lastErrorCode: this.lastErrorCode,
    };
  }

  retryAfterMs(): number {
    return this.state === 'open' ? Math.max(0, this.opts.cooldownMs - (this.now() - this.openedAt)) : 0;
  }

  private open(): void {
    this.state = 'open';
    this.openedAt = this.now();
    this.opens += 1;
  }

  private permit(probe: boolean): Permit {
    let settled = false;
    const once = <A extends unknown[]>(fn: (...a: A) => void) => (...a: A) => {
      if (settled) return;
      settled = true;
      fn(...a);
    };
    return {
      probe,
      success: once(() => {
        this.successes += 1;
        if (probe) {
          this.probeInFlight = false;
          this.state = 'closed';
          this.consecutiveFailures = 0;
        } else if (this.state === 'closed') {
          this.consecutiveFailures = 0;
        } // a late success from before the circuit opened says nothing about its current health
      }),
      failure: once((errorCode?: string | null) => {
        this.failures += 1;
        this.lastFailureAt = this.now();
        this.lastErrorCode = errorCode ?? null;
        if (probe) {
          this.probeInFlight = false;
          this.open();
        } else if (this.state === 'closed' && ++this.consecutiveFailures >= this.opts.failureThreshold) {
          this.open();
        }
      }),
      neutral: once(() => {
        if (probe) this.probeInFlight = false; // state stays half_open: the next request becomes the probe
      }),
    };
  }
}

/** Lazily creates one breaker per provider name. */
export class BreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(
    private readonly opts: BreakerOptions,
    private readonly now: () => number = Date.now,
  ) {}

  get(provider: string): CircuitBreaker {
    let b = this.breakers.get(provider);
    if (!b) this.breakers.set(provider, (b = new CircuitBreaker(this.opts, this.now)));
    return b;
  }
}
