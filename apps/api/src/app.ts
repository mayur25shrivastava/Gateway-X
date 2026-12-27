import express, { type Express } from 'express';
import type { Redis } from 'ioredis';
import type { Config } from './config/env';
import { createAdminController } from './controllers/admin.controller';
import { createChatController } from './controllers/chat.controller';
import { createHealthController, type HealthChecks } from './controllers/health.controller';
import { createModelsController } from './controllers/models.controller';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { requestId } from './middleware/requestId';
import { requestLogger } from './middleware/requestLogger';
import type { Logger } from './observability/logger';
import { createProviderRegistry, type ProviderRegistry } from './providers/registry';
import type { Repositories } from './repositories/types';
import { adminRoutes } from './routes/admin.routes';
import { gatewayRoutes } from './routes/gateway.routes';
import { metricsRoutes } from './routes/metrics.routes';
import { healthRoutes } from './routes/health.routes';
import { ApiKeyService } from './services/apikey.service';
import { BudgetService } from './services/budget.service';
import { PricingService } from './services/pricing.service';
import { RateLimiter } from './services/ratelimit.service';
import { UsageService } from './services/usage.service';
import { AuthService } from './services/auth.service';
import { ProxyService } from './services/proxy.service';
import { BreakerRegistry } from './services/circuit-breaker';
import { Resilience } from './services/resilience';
import { RouteService } from './services/route.service';
import { GuardrailService } from './services/guardrails.service';
import { MetricsService } from './observability/metrics';
import { CacheService } from './services/cache.service';
import { createEmbedder, type Embedder } from './providers/embedding';

export interface AppDeps {
  config: Config;
  logger: Logger;
  /** Persistence (Mongo in production, in-memory in unit tests). */
  repositories: Repositories;
  /** Readiness probes (mongo, redis). Injected so tests don't need real infrastructure. */
  healthChecks?: HealthChecks;
  /** Override the provider registry (tests). */
  registry?: ProviderRegistry;
  /** Override the clock (tests of key expiry). */
  clock?: () => Date;
  /** Redis: rate-limit windows and budget counters. */
  redis: Redis;
  /** Redis key namespace (tests use a random one for isolation). */
  redisPrefix?: string;
  /** The "per minute" window of the limiter in ms (default 60000; tests shorten it). */
  rateLimitWindowMs?: number;
  /** Override the embeddings client of the semantic cache (tests). */
  embedder?: Embedder | null;
}

/** Composition root: wires routes -> controllers -> services -> repositories / provider adapters. */
export function createApp({ config, logger, repositories, healthChecks = {}, registry, clock, redis, redisPrefix, rateLimitWindowMs, embedder }: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');

  const providers = registry ?? createProviderRegistry(config);
  const breakers = new BreakerRegistry({ failureThreshold: config.resilience.breakerFailureThreshold, cooldownMs: config.resilience.breakerCooldownMs });
  // Metrics are created first (the resilience layer reports into them); the closures below are only called at scrape time.
  const metrics = new MetricsService({
    enabled: config.metrics.enabled,
    knownModels: () => new Set(providers.all().flatMap((a) => a.listModels())),
    providerHealth: () => proxy.health(),
  });
  const resilience = new Resilience(
    {
      maxAttempts: config.resilience.maxAttempts,
      baseDelayMs: config.resilience.baseDelayMs,
      maxDelayMs: config.resilience.maxDelayMs,
      totalTimeoutMs: config.resilience.totalTimeoutMs,
      breakers,
      onAttempt: (provider, result) => metrics.upstreamAttempt(provider, result),
    },
    (name) => providers.get(name),
  );
  const routes = new RouteService(repositories.routes, () => providers.names(), clock);
  const proxy = new ProxyService(providers, routes, resilience, breakers);
  const authService = new AuthService(repositories.users, config.auth);
  const apiKeys = new ApiKeyService(repositories.apiKeys, clock, (err) =>
    logger.warn({ err }, 'failed to record API key last-used time'),
  );

  const limiter = new RateLimiter(redis, { prefix: redisPrefix, windowMs: rateLimitWindowMs, failMode: config.limits.failMode, log: logger });
  const budget = new BudgetService(redis, repositories.usage, { prefix: redisPrefix, failMode: config.limits.failMode, log: logger });
  const pricing = new PricingService(repositories.pricing, clock);
  const usage = new UsageService(repositories.usage, pricing, budget, logger, clock, metrics);
  const guardrails = new GuardrailService(config.guardrails);
  // Lets the server (graceful shutdown) and tests wait for in-flight usage writes.
  const cache = new CacheService(redis, config, { prefix: redisPrefix, embedder: embedder === undefined ? createEmbedder(config) : embedder, log: logger, clock });
  app.locals.drain = async () => {
    await usage.drain();
    await cache.drain();
  };

  app.use(requestId(logger));
  app.use(requestLogger);
  app.use((req, res, next) => {
    // Counted when the response is finished. `route` is the matched template, never the raw URL (bounded cardinality).
    res.on('finish', () => metrics.httpResponse(req.route ? `${req.baseUrl}${String(req.route.path)}` : 'unmatched', req.method, res.statusCode));
    next();
  });
  if (config.metrics.enabled) app.use(metricsRoutes(metrics, config.metrics.token));

  app.use(healthRoutes(createHealthController(healthChecks, logger)));
  app.use('/admin', adminRoutes({ controller: createAdminController(authService, apiKeys, usage, pricing, routes, proxy, cache), auth: authService }));
  app.use(
    '/v1',
    gatewayRoutes({
      config,
      apiKeys,
      chat: createChatController({ proxy, limiter, budget, usage, cache, guardrails, metrics, limits: config.limits, clock }),
      models: createModelsController(proxy),
    }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
