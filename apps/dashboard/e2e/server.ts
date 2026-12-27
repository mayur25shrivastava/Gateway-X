/**
 * Real-browser e2e fixture: the REAL API (all routes, auth, limiter, cache, guardrails, metrics, Redis) with
 * in-memory repositories (no MongoDB in the sandbox) and fake OpenAI/Anthropic upstreams, plus the BUILT
 * dashboard served from the same origin, like the nginx setup in docker-compose.
 *
 *   npm run build -w @gatewayx/dashboard && npx tsx apps/dashboard/e2e/server.ts   (from the repo root)
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
import { createApp } from '../../api/src/app';
import { loadConfig } from '../../api/src/config/env';
import { createLogger } from '../../api/src/observability/logger';
import { createMemoryRepositories } from '../../api/tests/helpers/memoryRepos';
import { startMockOpenAI } from '../../api/tests/helpers/mockOpenAI';
import { startMockAnthropic } from '../../api/tests/helpers/mockProviders';

const Redis = createRequire(resolve(HERE, '../../api/package.json'))('ioredis') as typeof import('ioredis').Redis;
const DIST = resolve(HERE, '../dist');
const REDIS_PORT = 46000 + Math.floor(Math.random() * 900);
const API_PREFIXES = ['/admin', '/v1', '/health', '/metrics'];
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };

async function main() {
  if (!existsSync(join(DIST, 'index.html'))) throw new Error('build the dashboard first: npm run build -w @gatewayx/dashboard');
  const redisServer = spawn('redis-server', ['--port', String(REDIS_PORT), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 600));
  const redis = new Redis(`redis://127.0.0.1:${REDIS_PORT}`);
  const openai = await startMockOpenAI();
  const anthropic = await startMockAnthropic();

  const config = loadConfig({
    NODE_ENV: 'test',
    JWT_SECRET: 'e2e-secret-'.padEnd(40, 'x'),
    ALLOW_SIGNUP: 'true',
    OPENAI_API_KEY: 'sk-e2e-openai',
    OPENAI_BASE_URL: openai.url,
    OPENAI_MODELS: 'gpt-4o-mini,gpt-4o',
    ANTHROPIC_API_KEY: 'sk-e2e-anthropic',
    ANTHROPIC_BASE_URL: anthropic.url,
    ANTHROPIC_MODELS: 'claude-x',
    RETRY_MAX_ATTEMPTS: '1',
    RETRY_BASE_DELAY_MS: '1',
    BREAKER_FAILURE_THRESHOLD: '1000',
  });
  const api = createApp({ config, logger: createLogger({ level: 'silent' }), repositories: createMemoryRepositories(), redis, redisPrefix: 'e2e' });

  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    if (API_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) return void api(req, res);
    // static files with SPA fallback to index.html (deep links like /keys must load the app)
    const file = resolve(DIST, `.${path}`);
    const ok = file.startsWith(DIST) && existsSync(file) && extname(file) !== '';
    res.writeHead(200, { 'Content-Type': TYPES[extname(ok ? file : 'x.html')] ?? 'application/octet-stream' });
    res.end(readFileSync(ok ? file : join(DIST, 'index.html')));
  });
  await new Promise<void>((r) => server.listen(Number(process.env.E2E_PORT ?? 0), '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  console.log(`READY http://127.0.0.1:${port}`);

  const stop = async () => {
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
