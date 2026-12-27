import http from 'node:http';
import { Redis } from 'ioredis';
import mongoose from 'mongoose';
import { createApp } from './app';
import { createMongoRepositories, ensureIndexes } from './repositories/mongo';
import { loadConfig } from './config/env';
import { createLogger } from './observability/logger';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel });

  if (!config.openai.apiKey) {
    logger.warn('OPENAI_API_KEY is not set: /v1/chat/completions will return 503 provider_not_configured');
  }

  // --- Infrastructure -------------------------------------------------------------------
  await mongoose.connect(config.mongoUrl, { serverSelectionTimeoutMS: 5000 });
  await ensureIndexes({ logRetentionDays: config.logRetentionDays }); // unique indexes (email, keyHash) must exist before we serve traffic
  logger.info('connected to MongoDB');

  // commandTimeout: when Redis is down a request must fail over to the fail-open/closed policy
  // within ~1.5s instead of hanging on the client's connection.
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1, commandTimeout: 1500 });
  // Without a listener, an 'error' event would crash the process.
  redis.on('error', (err) => logger.error({ err }, 'redis error'));

  const app = createApp({
    config,
    logger,
    repositories: createMongoRepositories(),
    redis,
    healthChecks: {
      mongo: async () => {
        if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) throw new Error('mongo not connected');
        await mongoose.connection.db.admin().ping();
      },
      redis: async () => {
        await redis.ping();
      },
    },
  });

  const server = http.createServer(app);
  // Longer than typical load-balancer idle timeouts (avoids spurious 502s from reused connections).
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.listen(config.port, () => logger.info({ port: config.port }, 'GatewayX API listening'));

  // --- Graceful shutdown ----------------------------------------------------------------
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    // Stop accepting new connections; let in-flight requests (incl. SSE streams) finish briefly.
    server.close(async () => {
      // Let in-flight usage/cost writes finish before the connections they need are closed.
      await (app.locals.drain as () => Promise<void>)().catch(() => undefined);
      await Promise.allSettled([redis.quit(), mongoose.disconnect()]);
      process.exit(0);
    });
    server.closeIdleConnections();
    setTimeout(() => {
      logger.warn('forcing shutdown after timeout');
      server.closeAllConnections();
      process.exit(1);
    }, 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('fatal startup error:', err);
  process.exit(1);
});
