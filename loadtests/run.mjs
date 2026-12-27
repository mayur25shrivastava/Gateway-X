#!/usr/bin/env node
// Reproducible load test: starts the fixture (real GatewayX app + real Redis + fake providers), runs the k6
// scenarios one after another, writes loadtests/results/latest.{json,md} and exits non-zero if a k6 threshold failed.
//
//   npm run loadtest                 # the standard plan (about 3 minutes)
//   npm run loadtest -- --soak       # additionally 2 minutes of mixed traffic while sampling the server's memory
//   K6_BIN=/path/to/k6  LATENCY_MS=50  FAIL_PCT=30  SOAK_SECONDS=120  npm run loadtest
//
// Needs: k6 (https://grafana.com/docs/k6/latest/set-up/install-k6/) and redis-server on the PATH.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const RESULTS = join(HERE, 'results');
const K6 = process.env.K6_BIN || 'k6';
const LATENCY_MS = Number(process.env.LATENCY_MS || 50);
const FAIL_PCT = Number(process.env.FAIL_PCT || 30);
const SOAK = process.argv.includes('--soak');
const SOAK_SECONDS = Number(process.env.SOAK_SECONDS || 120);

const have = (bin, args) => spawnSync(bin, args, { encoding: 'utf8' });
const k6v = have(K6, ['version']);
if (k6v.error || k6v.status !== 0) {
  console.error('k6 not found. Install it (https://grafana.com/docs/k6/latest/set-up/install-k6/) or set K6_BIN=/path/to/k6');
  process.exit(2);
}
if (have('redis-server', ['--version']).error) {
  console.error('redis-server not found on the PATH (the fixture starts a throwaway instance).');
  process.exit(2);
}

mkdirSync(join(RESULTS, 'raw'), { recursive: true });

// --- start the fixture ------------------------------------------------------------------
let server = null;
let base = '';
async function startFixture() {
  server = spawn(process.execPath, ['--import', 'tsx', join(HERE, 'server.ts')], {
    cwd: ROOT,
    env: { ...process.env, LATENCY_MS: String(LATENCY_MS), FAIL_PCT: String(FAIL_PCT) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const child = server;
  base = await new Promise((resolveUrl, reject) => {
    const rl = readline.createInterface({ input: child.stdout });
    const t = setTimeout(() => reject(new Error('fixture did not start in 40s')), 40_000);
    rl.on('line', (line) => {
      const m = /^READY (http\S+)/.exec(line);
      if (m) {
        clearTimeout(t);
        resolveUrl(m[1]); // keep draining: the gateway logs one JSON line per request to stdout, as in production
      }
    });
    child.on('exit', (c) => reject(new Error(`fixture exited early (${c})`)));
  });
  console.log(`fixture up at ${base} (upstream latency ${LATENCY_MS} ms, injected failure rate ${FAIL_PCT}%)`);
}
async function stopFixture() {
  if (!server) return;
  const child = server;
  server = null;
  await new Promise((r) => {
    child.once('exit', r);
    child.kill('SIGTERM');
    setTimeout(() => (child.kill('SIGKILL'), r()), 5000).unref();
  });
}
process.on('exit', () => server?.kill('SIGKILL'));
process.on('SIGINT', () => process.exit(130));
await startFixture();

const rssMb = () => {
  try {
    return Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${server.pid}/status`, 'utf8'))[1]) / 1024;
  } catch {
    return null;
  }
};

// --- run k6 -------------------------------------------------------------------------------
function k6run(name, env) {
  const out = join(RESULTS, 'raw', `${name}.json`);
  rmSync(out, { force: true });
  return new Promise((done) => {
    const p = spawn(K6, ['run', '--quiet', '--summary-export', out, join(HERE, 'k6', 'gatewayx.js')], {
      env: { ...process.env, K6_NO_USAGE_REPORT: 'true', BASE_URL: base, UPSTREAM_MS: String(LATENCY_MS), ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('exit', (code) => {
      let summary = null;
      try {
        summary = JSON.parse(readFileSync(out, 'utf8'));
      } catch {
        /* k6 failed before writing */
      }
      done({ name, code, summary, stderr: err.split('\n').filter((l) => /level=(error|fatal)/.test(l)).join('\n') });
    });
  });
}

const m = (r, metric) => r.summary?.metrics?.[metric] ?? {};
const ms = (n) => (typeof n === 'number' ? Math.round(n * 100) / 100 : null);
const results = [];
const record = (kind, label, r, extra) => {
  results.push({ kind, label, passed: r.code === 0, k6ExitCode: r.code, ...extra });
  console.log(`${r.code === 0 ? 'PASS' : 'FAIL'}  ${label}${r.stderr ? `\n      ${r.stderr}` : ''}`);
};
const dur = (r, metric = 'http_req_duration') => ({ p50: ms(m(r, metric).med), p95: ms(m(r, metric)['p(95)']), p99: ms(m(r, metric)['p(99)']), max: ms(m(r, metric).max) });

// Warm-up (JIT, connection pools): discarded.
await k6run('warmup', { SCENARIO: 'throughput', RATE: '100', DURATION: '8s' });

for (const [rate, probe] of [[100, false], [200, false], [400, false], [600, false], [800, true]]) {
  const r = await k6run(`throughput-${rate}`, { SCENARIO: 'throughput', RATE: String(rate), DURATION: '20s', PROBE: probe ? '1' : '0' });
  const lat = dur(r);
  record('throughput', `uncached chat completions at ${rate} req/s for 20 s${probe ? ' (saturation probe)' : ''}`, r, {
    targetRps: rate,
    probe,
    achievedRps: ms(m(r, 'http_reqs').rate),
    requests: m(r, 'http_reqs').count,
    failedRate: m(r, 'http_req_failed').value,
    droppedIterations: m(r, 'dropped_iterations').count ?? 0,
    latencyMs: lat,
    gatewayOverheadMs: { p50: ms(lat.p50 - LATENCY_MS), p95: ms(lat.p95 - LATENCY_MS) },
  });
}

{
  const r = await k6run('cache', { SCENARIO: 'cache', RATE: '200', DURATION: '20s' });
  record('cache', 'temperature-0 traffic over 50 distinct prompts at 200 req/s for 20 s', r, {
    requests: m(r, 'http_reqs').count,
    hitRate: Math.round(m(r, 'lt_cache_hit').value * 10000) / 10000,
    hitLatencyMs: dur(r, 'lt_latency_hit'),
    missLatencyMs: dur(r, 'lt_latency_miss'),
  });
}
{
  const r = await k6run('stream', { SCENARIO: 'stream', RATE: '50', DURATION: '20s' });
  record('stream', 'SSE streaming (8 chunks) at 50 req/s for 20 s', r, {
    requests: m(r, 'http_reqs').count,
    completeRate: m(r, 'lt_stream_complete').value,
    timeToFirstByteMs: dur(r, 'lt_stream_ttfb'),
    totalMs: dur(r),
  });
}
{
  const r = await k6run('ratelimit', { SCENARIO: 'ratelimit' });
  record('ratelimit', 'key limited to 60 req/min, hit with 200 requests in a burst', r, {
    allowed: m(r, 'lt_rl_allowed').count ?? 0,
    limited: m(r, 'lt_rl_limited').count ?? 0,
    retryAfterPresent: m(r, 'lt_rl_retry_after_present').value,
  });
}

if (SOAK) {
  const samples = [];
  const t0 = Date.now();
  const timer = setInterval(() => samples.push({ t: Math.round((Date.now() - t0) / 1000), rssMb: ms(rssMb()) }), 5000);
  const r = await k6run('soak', { SCENARIO: 'throughput,stream,cache', RATE: '120', STREAM_RATE: '30', DURATION: `${SOAK_SECONDS}s` });
  clearInterval(timer);
  samples.push({ t: Math.round((Date.now() - t0) / 1000), rssMb: ms(rssMb()) });
  const half = samples.filter((s) => s.t >= SOAK_SECONDS / 2).map((s) => s.rssMb);
  record('soak', `mixed uncached + cached + streaming traffic for ${SOAK_SECONDS} s`, r, {
    requests: m(r, 'http_reqs').count,
    failedRate: m(r, 'http_req_failed').value,
    latencyMs: dur(r),
    rssMbSamples: samples,
    rssMbSecondHalfMin: Math.min(...half),
    rssMbSecondHalfMax: Math.max(...half),
  });
}

// The fallback scenario deliberately fails a provider's model until the circuit opens. The breaker is per PROVIDER,
// so that would also break every healthy model on it: run it last, on a fresh fixture, so it cannot affect the rest.
await stopFixture();
await startFixture();
await k6run('warmup-2', { SCENARIO: 'throughput', RATE: '100', DURATION: '8s' });
{
  const r = await k6run('fallback', { SCENARIO: 'fallback', RATE: '100', DURATION: '20s' });
  const a1 = m(r, 'lt_attempts_1').count ?? 0;
  const a2 = m(r, 'lt_attempts_2plus').count ?? 0;
  record('fallback', `alias with a primary failing ${FAIL_PCT}% of calls, 100 req/s for 20 s`, r, {
    requests: m(r, 'http_reqs').count,
    servedRate: m(r, 'lt_served').value,
    attemptsOne: a1,
    attemptsTwoPlus: a2,
    servedByFallbackProvider: m(r, 'lt_via_fallback').count ?? 0,
    latencyMs: dur(r),
  });
}

// --- write the report ---------------------------------------------------------------------
const env = {
  date: new Date().toISOString(),
  k6: k6v.stdout.trim(),
  node: process.version,
  os: release(),
  cpu: `${cpus().length} x ${cpus()[0]?.model ?? 'unknown'}`,
  memoryGb: Math.round((totalmem() / 1024 ** 3) * 10) / 10,
  upstreamLatencyMs: LATENCY_MS,
  injectedFailurePct: FAIL_PCT,
  notes: 'k6, the gateway (one Node process), Redis and the fake providers all share this one machine. MongoDB is replaced by in-memory repositories.',
};
writeFileSync(join(RESULTS, 'latest.json'), JSON.stringify({ env, results }, null, 2) + '\n');

const row = (...c) => `| ${c.join(' | ')} |`;
const md = [
  '# Load test results',
  '',
  `Run: ${env.date}. k6 \`${env.k6}\`, Node ${env.node}, ${env.cpu}, ${env.memoryGb} GB RAM.`,
  `Fake provider latency: ${LATENCY_MS} ms per call; injected failure rate on the flaky primary: ${FAIL_PCT}%.`,
  '',
  `> ${env.notes} Treat the numbers as an upper bound for the gateway on this hardware, not as a production capacity figure.`,
  '',
  '## Throughput (uncached, non-streaming)',
  '',
  row('target req/s', 'achieved req/s', 'p50 ms', 'p95 ms', 'p99 ms', 'overhead p50 ms', 'overhead p95 ms', 'errors', 'dropped', 'k6 thresholds'),
  row(...Array(10).fill('---')),
  ...results.filter((x) => x.kind === 'throughput').map((x) => row(x.targetRps + (x.probe ? ' (probe)' : ''), x.achievedRps, x.latencyMs.p50, x.latencyMs.p95, x.latencyMs.p99, x.gatewayOverheadMs.p50, x.gatewayOverheadMs.p95, `${(x.failedRate * 100).toFixed(2)}%`, x.droppedIterations, x.passed ? 'pass' : 'FAIL')),
  '',
  `"Overhead" is the end-to-end latency minus the ${LATENCY_MS} ms the fake provider sleeps, i.e. what the gateway (plus the loopback hop and the load generator sharing the CPU) adds.`,
  '',
];
for (const x of results.filter((y) => y.kind !== 'throughput')) {
  md.push(`## ${x.label}`, '');
  const { kind, label, passed, k6ExitCode, rssMbSamples, ...rest } = x;
  md.push(`k6 thresholds: **${passed ? 'pass' : 'FAIL'}**`, '', '```json', JSON.stringify(rest, null, 2), '```', '');
  if (rssMbSamples) md.push(`RSS samples (s, MB): ${rssMbSamples.map((s) => `${s.t}:${s.rssMb}`).join(' ')}`, '');
}
writeFileSync(join(RESULTS, 'latest.md'), md.join('\n') + '\n');
console.log(`\nwrote loadtests/results/latest.md and latest.json`);
const failed = results.filter((x) => !x.passed);
console.log(failed.length ? `${failed.length} scenario(s) failed their thresholds` : 'all thresholds passed');
process.exit(failed.length ? 1 : 0);
