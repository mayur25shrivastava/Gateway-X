import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { ProviderHealthDto } from '@gatewayx/shared';

/**
 * Prometheus metrics. One registry per app instance (tests get isolated ones).
 *
 * Label cardinality is bounded on purpose: no label ever carries a client-chosen string. `model` is the
 * model actually served, and only if a provider advertises it (anything else is "other"); `route` is the
 * Express route template, not the URL. Keys, users and request ids are never labels.
 */
export interface RequestObservation {
  provider: string | null;
  model: string | null;
  stream: boolean;
  outcome: string;
  cacheStatus: string | null;
  latencyMs: number;
  ttfbMs: number | null;
  inputTokens: number;
  outputTokens: number;
  /** null = no price known (counted in unpriced_requests). */
  costUsd: number | null;
}

export interface MetricsDeps {
  enabled: boolean;
  /** Models any configured provider advertises: the only model names allowed as a label. */
  knownModels: () => Set<string>;
  providerHealth: () => ProviderHealthDto[];
}

const CIRCUIT_VALUE: Record<string, number> = { closed: 0, half_open: 1, 'half-open': 1, open: 2 };

export class MetricsService {
  readonly registry = new Registry();
  readonly enabled: boolean;

  private readonly requests: Counter;
  private readonly duration: Histogram;
  private readonly ttfb: Histogram;
  private readonly tokens: Counter;
  private readonly cost: Counter;
  private readonly unpriced: Counter;
  private readonly guardrails: Counter;
  private readonly attempts: Counter;
  private readonly http: Counter;

  constructor(private readonly deps: MetricsDeps) {
    this.enabled = deps.enabled;
    const r = this.registry;
    collectDefaultMetrics({ register: r, prefix: 'gatewayx_' });

    this.requests = new Counter({ name: 'gatewayx_chat_requests_total', help: 'Chat completion requests that reached the gateway pipeline, by result.', labelNames: ['provider', 'model', 'stream', 'outcome', 'cache'], registers: [r] });
    this.duration = new Histogram({ name: 'gatewayx_chat_request_duration_seconds', help: 'End-to-end latency of chat completion requests (streams: until the stream ended).', labelNames: ['provider', 'stream'], buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120], registers: [r] });
    this.ttfb = new Histogram({ name: 'gatewayx_chat_ttfb_seconds', help: 'Time to the first response byte of the provider.', labelNames: ['provider'], buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30], registers: [r] });
    this.tokens = new Counter({ name: 'gatewayx_tokens_total', help: 'Tokens processed (provider-reported, or estimated when none was reported).', labelNames: ['provider', 'model', 'type'], registers: [r] });
    this.cost = new Counter({ name: 'gatewayx_cost_usd_total', help: 'Estimated spend in USD, from the pricing table.', labelNames: ['provider', 'model'], registers: [r] });
    this.unpriced = new Counter({ name: 'gatewayx_unpriced_requests_total', help: 'Requests that used tokens but had no price row (their cost is unknown, not zero).', labelNames: ['provider', 'model'], registers: [r] });
    this.guardrails = new Counter({ name: 'gatewayx_guardrail_events_total', help: 'Guardrail detections and actions.', labelNames: ['type', 'action'], registers: [r] });
    this.attempts = new Counter({ name: 'gatewayx_upstream_attempts_total', help: 'Upstream attempts (retries and fallbacks included) by provider and result.', labelNames: ['provider', 'result'], registers: [r] });
    this.http = new Counter({ name: 'gatewayx_http_requests_total', help: 'HTTP responses by route template, method and status.', labelNames: ['route', 'method', 'status'], registers: [r] });

    new Gauge({
      name: 'gatewayx_circuit_state',
      help: 'Circuit breaker state per provider: 0 closed, 1 half-open, 2 open.',
      labelNames: ['provider'],
      registers: [r],
      collect() {
        this.reset();
        for (const p of deps.providerHealth()) {
          if (p.configured) this.set({ provider: p.name }, CIRCUIT_VALUE[String((p.circuit as { state?: string }).state)] ?? 0);
        }
      },
    });
  }

  private modelLabel(model: string | null): string {
    if (!model) return 'none';
    return this.deps.knownModels().has(model) ? model : 'other';
  }

  observeRequest(o: RequestObservation): void {
    if (!this.enabled) return;
    const provider = o.provider ?? 'none';
    const model = this.modelLabel(o.model);
    this.requests.inc({ provider, model, stream: String(o.stream), outcome: o.outcome, cache: o.cacheStatus ?? 'none' });
    this.duration.observe({ provider, stream: String(o.stream) }, o.latencyMs / 1000);
    if (o.ttfbMs !== null) this.ttfb.observe({ provider }, o.ttfbMs / 1000);
    if (o.inputTokens > 0) this.tokens.inc({ provider, model, type: 'input' }, o.inputTokens);
    if (o.outputTokens > 0) this.tokens.inc({ provider, model, type: 'output' }, o.outputTokens);
    if (o.costUsd === null) this.unpriced.inc({ provider, model });
    else if (o.costUsd > 0) this.cost.inc({ provider, model }, o.costUsd);
  }

  guardrail(type: string, action: 'redacted' | 'blocked' | 'flagged' | 'capped', n = 1): void {
    if (this.enabled) this.guardrails.inc({ type, action }, n);
  }

  upstreamAttempt(provider: string, result: 'ok' | 'error'): void {
    if (this.enabled) this.attempts.inc({ provider, result });
  }

  httpResponse(route: string, method: string, status: number): void {
    if (this.enabled) this.http.inc({ route, method, status: String(status) });
  }

  async render(): Promise<{ contentType: string; body: string }> {
    return { contentType: this.registry.contentType, body: await this.registry.metrics() };
  }
}
