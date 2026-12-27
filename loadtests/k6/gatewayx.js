// k6 load tests for GatewayX. One scenario per run, chosen with  -e SCENARIO=<name>:
//   throughput  constant arrival rate of uncached chat completions (-e RATE=200 -e DURATION=20s)
//   cache       temperature-0 traffic over a small prompt pool: hit rate and HIT vs MISS latency
//   fallback    an alias whose primary fails ~30% of the time: every request must still be served
//   stream      SSE streaming: time to first byte and total time
//   ratelimit   one key limited to 60 requests/minute hit with 200 requests: exactly 60 must pass
// SCENARIO may be a comma list (e.g. throughput,stream) to run them in parallel; -e STREAM_RATE sets the stream rate.
// Environment: BASE_URL (default http://127.0.0.1:3000). setup() creates its own admin, keys and routes through
// the admin API, so the same script works against any GatewayX that has ALLOW_SIGNUP=true (or a fresh database).
import http from 'k6/http';
import { check, fail } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://127.0.0.1:3000';
const NAMES = (__ENV.SCENARIO || 'throughput').split(',').map((x) => x.trim()).filter(Boolean); // several run in parallel (soak)
const RATE = Number(__ENV.RATE || 200);
const DURATION = __ENV.DURATION || '20s';
const UPSTREAM_MS = Number(__ENV.UPSTREAM_MS || 50);

const cacheHit = new Rate('lt_cache_hit');
const hitLatency = new Trend('lt_latency_hit', true);
const missLatency = new Trend('lt_latency_miss', true);
const served = new Rate('lt_served');
const attempts1 = new Counter('lt_attempts_1');
const attempts2plus = new Counter('lt_attempts_2plus');
const viaFallback = new Counter('lt_via_fallback');
const streamTtfb = new Trend('lt_stream_ttfb', true);
const streamOk = new Rate('lt_stream_complete');
const rlAllowed = new Counter('lt_rl_allowed');
const rlLimited = new Counter('lt_rl_limited');
const rlRetryAfter = new Rate('lt_rl_retry_after_present');

const arrival = (rate, duration, extra = {}) => ({
  executor: 'constant-arrival-rate',
  rate,
  timeUnit: '1s',
  duration,
  preAllocatedVUs: Math.max(20, Math.ceil(rate * 0.3)),
  maxVUs: Math.max(200, rate * 2),
  ...extra,
});

const SCENARIOS = {
  throughput: { exec: 'throughput', ...arrival(RATE, DURATION) },
  cache: { exec: 'cache', ...arrival(RATE, DURATION) },
  fallback: { exec: 'fallback', ...arrival(RATE, DURATION) },
  stream: { exec: 'stream', ...arrival(Number(__ENV.STREAM_RATE || RATE), DURATION) },
  ratelimit: { exec: 'ratelimit', executor: 'shared-iterations', vus: 10, iterations: 200, maxDuration: '50s' },
};
for (const n of NAMES) if (!SCENARIOS[n]) fail(`unknown SCENARIO ${n}`);

// A shared 2-vCPU VM is noisy: tolerate up to 1% of the scheduled iterations being dropped (a real overload drops far more).
const secs = /^(\d+)s$/.test(DURATION) ? Number(DURATION.slice(0, -1)) : 20;
const DROP_BUDGET = Math.max(1, Math.ceil(RATE * secs * 0.01));
// PROBE=1 marks a deliberate push past the sustainable rate: it is reported, but only errors fail it.
const PROBE = __ENV.PROBE === '1';
const THRESHOLDS = {
  throughput: PROBE ? { http_req_failed: ['rate<0.01'] } : { http_req_failed: ['rate<0.001'], dropped_iterations: [`count<${DROP_BUDGET}`] },
  cache: { http_req_failed: ['rate<0.001'], lt_cache_hit: ['rate>0.95'], dropped_iterations: [`count<${DROP_BUDGET}`] },
  fallback: { lt_served: ['rate==1'], dropped_iterations: [`count<${DROP_BUDGET}`] },
  stream: { lt_stream_complete: ['rate==1'], dropped_iterations: [`count<${DROP_BUDGET}`] },
  ratelimit: { lt_rl_allowed: ['count==60'], lt_rl_limited: ['count==140'], lt_rl_retry_after_present: ['rate==1'] },
};

export const options = {
  scenarios: Object.fromEntries(NAMES.map((n) => [n, SCENARIOS[n]])),
  thresholds: Object.assign({}, ...NAMES.map((n) => THRESHOLDS[n])),
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  discardResponseBodies: false,
};

const json = { 'Content-Type': 'application/json' };
const adminHeaders = (token) => ({ ...json, Authorization: `Bearer ${token}` });
const EMAIL = 'loadtest@example.com';
const PASSWORD = 'loadtest-password-1';

export function setup() {
  // 403/409 on re-runs against the same instance is expected: fall through to login (and don't count it as a failure).
  const expectedSignup = http.expectedStatuses(200, 201, 403, 409);
  let res = http.post(`${BASE}/admin/auth/signup`, JSON.stringify({ email: EMAIL, password: PASSWORD }), { headers: json, responseCallback: expectedSignup });
  if (res.status !== 201 && res.status !== 200) res = http.post(`${BASE}/admin/auth/login`, JSON.stringify({ email: EMAIL, password: PASSWORD }), { headers: json });
  if (res.status !== 200 && res.status !== 201) fail(`cannot sign up or log in: ${res.status} ${res.body}`);
  const token = res.json('token');

  const mkKey = (name, extra) => {
    const r = http.post(`${BASE}/admin/keys`, JSON.stringify({ name, allowedModels: ['*'], cacheMode: 'exact', ...extra }), { headers: adminHeaders(token) });
    if (r.status !== 201 && r.status !== 200) fail(`create key ${name}: ${r.status} ${r.body}`);
    return r.json('key');
  };
  const stamp = Date.now();
  const keys = {
    main: mkKey(`lt-main-${stamp}`, { rateLimit: { rpm: null, tpm: null } }),
    limited: mkKey(`lt-limited-${stamp}`, { rateLimit: { rpm: 60, tpm: null } }),
  };

  const price = http.put(`${BASE}/admin/pricing`, JSON.stringify({ provider: 'openai', model: 'lt-fast', inputPer1MTokensUsd: 0.15, outputPer1MTokensUsd: 0.6 }), { headers: adminHeaders(token) });
  if (price.status >= 300) fail(`pricing: ${price.status} ${price.body}`);
  const route = http.put(
    `${BASE}/admin/routes/lt-fallback`,
    JSON.stringify({ description: 'flaky primary, healthy fallback', targets: [{ provider: 'openai', model: 'lt-flaky' }, { provider: 'anthropic', model: 'lt-fast' }] }),
    { headers: adminHeaders(token) },
  );
  if (route.status >= 300) fail(`route: ${route.status} ${route.body}`);
  return { keys };
}

const chat = (key, body, tags) =>
  http.post(`${BASE}/v1/chat/completions`, JSON.stringify(body), { headers: { ...json, Authorization: `Bearer ${key}` }, tags });

const rand = () => Math.random().toString(36).slice(2, 10);

// Uncached traffic: no temperature=0, so the exact cache is bypassed and every request reaches the (mock) provider.
export function throughput(data) {
  const res = chat(data.keys.main, { model: 'lt-fast', messages: [{ role: 'user', content: `summarise ${rand()}` }] });
  check(res, { 'status 200': (r) => r.status === 200 });
}

const POOL = 50;
export function cache(data) {
  const i = Math.floor(Math.random() * POOL);
  const res = chat(data.keys.main, { model: 'lt-fast', temperature: 0, messages: [{ role: 'user', content: `what is fact number ${i}?` }] });
  const status = res.headers['X-Cache'] || '';
  const hit = status.startsWith('HIT');
  cacheHit.add(hit);
  (hit ? hitLatency : missLatency).add(res.timings.duration);
  check(res, { 'status 200': (r) => r.status === 200 });
}

export function fallback(data) {
  const res = chat(data.keys.main, { model: 'lt-fallback', messages: [{ role: 'user', content: `fallback ${rand()}` }] });
  const ok = res.status === 200;
  served.add(ok);
  if (ok) {
    if (Number(res.headers['X-Gatewayx-Attempts'] || 1) > 1) attempts2plus.add(1);
    else attempts1.add(1);
    if (res.headers['X-Gatewayx-Provider'] === 'anthropic') viaFallback.add(1);
  }
}

export function stream(data) {
  const res = chat(data.keys.main, { model: 'lt-stream', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: `stream ${rand()}` }] });
  streamTtfb.add(res.timings.waiting);
  streamOk.add(res.status === 200 && typeof res.body === 'string' && res.body.includes('[DONE]') && !res.body.includes('"error"'));
}

export function ratelimit(data) {
  const res = chat(data.keys.limited, { model: 'lt-fast', messages: [{ role: 'user', content: `rl ${rand()}` }] });
  if (res.status === 200) rlAllowed.add(1);
  else if (res.status === 429) {
    rlLimited.add(1);
    rlRetryAfter.add(!!res.headers['Retry-After']);
  }
}
