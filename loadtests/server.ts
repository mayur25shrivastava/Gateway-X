/**
 * Load-test fixture: the REAL GatewayX app (same createApp, same middleware, limiter, cache, resilience, metrics
 * and info-level JSON logging as production) with
 *   - a real throwaway redis-server,
 *   - fake providers with a fixed latency and injectable failures (mock-upstream.ts), and
 *   - IN-MEMORY repositories (request log trimmed to the latest ~1000 entries) instead of MongoDB (no MongoDB in the build sandbox).
 * The last point matters: Mongo writes (usage rollups, request logs, key lookups) are not in the measured path,
 * so latency/throughput measured here are an upper bound for the gateway itself, not a full-stack number.
 *
 * Environment knobs: LATENCY_MS (default 50), FAIL_PCT (30), STREAM_CHUNK_MS (10), PORT (0 = random).
 * Prints "READY http://127.0.0.1:<port>" on stdout once it is up.
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { Redis } from 'ioredis';
import { createApp } from '../apps/api/src/app';
import { loadConfig } from '../apps/api/src/config/env';
import { createLogger } from '../apps/api/src/observability/logger';
import { createMemoryRepositories } from '../apps/api/tests/helpers/memoryRepos';
import { startAnthropicMock, startOpenAIMock } from './mock-upstream';

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

async function main() {
  const latencyMs = num(process.env.LATENCY_MS, 50);
  const mockOpts = { latencyMs, failPct: num(process.env.FAIL_PCT, 30), streamChunkMs: num(process.env.STREAM_CHUNK_MS, 10) };

  const redisPort = 47000 + Math.floor(Math.random() * 900);
  const redisServer = spawn('redis-server', ['--port', String(redisPort), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 700));
  const redis = new Redis(`redis://127.0.0.1:${redisPort}`, { maxRetriesPerRequest: 1, commandTimeout: 1500 });
  redis.on('error', () => undefined);

  const openai = await startOpenAIMock(mockOpts);
  const anthropic = await startAnthropicMock(mockOpts);

  const config = loadConfig({
    NODE_ENV: 'production',
    LOG_LEVEL: 'info',
    JWT_SECRET: 'loadtest-secret-'.padEnd(48, 'x'),
    ALLOW_SIGNUP: 'true',
    OPENAI_API_KEY: 'sk-loadtest-openai',
    OPENAI_BASE_URL: openai.url,
    OPENAI_MODELS: 'lt-fast,lt-flaky,lt-down,lt-stream',
    ANTHROPIC_API_KEY: 'sk-loadtest-anthropic',
    ANTHROPIC_BASE_URL: anthropic.url,
    ANTHROPIC_MODELS: 'lt-fast',
    // production defaults for everything else (retries, breaker, cache, guardrails ...)
  });
  const repositories = createMemoryRepositories();
  // The in-memory request-log array would otherwise grow with every request (Mongo has a TTL index instead) and
  // swamp the memory curve of a soak test. Keep only the latest entries; usage rollups are tiny and left alone.
  setInterval(() => {
    const logs = repositories.usage.logs;
    if (logs.length > 5000) logs.splice(0, logs.length - 1000);
  }, 1000).unref();
  const app = createApp({ config, logger: createLogger({ level: config.logLevel }), repositories, redis, redisPrefix: 'lt' });

  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  await new Promise<void>((r) => server.listen(num(process.env.PORT, 0), '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  console.log(`READY http://127.0.0.1:${port}`);

  const stop = async () => {
    server.closeAllConnections();
    server.close();
    await Promise.all([openai.close(), anthropic.close()]);
    redis.disconnect();
    redisServer.kill();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
