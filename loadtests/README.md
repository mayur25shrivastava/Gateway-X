# Load tests

Reproducible k6 load tests for GatewayX.

```bash
# prerequisites: k6 (https://grafana.com/docs/k6/latest/set-up/install-k6/) and redis-server on the PATH
npm install
npm run loadtest                  # about 3 minutes; writes loadtests/results/latest.{md,json}
npm run loadtest -- --soak        # + 2 minutes of mixed traffic while sampling the server's memory
K6_BIN=/path/to/k6 LATENCY_MS=100 FAIL_PCT=50 npm run loadtest      # knobs
```

The command exits non-zero if any k6 threshold fails, so it can gate a pipeline (the CI workflow has a manual
`loadtest` job for it).

## What runs

`run.mjs` starts a fixture (`server.ts`) and drives it with `k6/gatewayx.js`, one scenario per k6 run:

| scenario | what it proves | thresholds that fail the run |
| --- | --- | --- |
| `throughput` at 100, 200, 400, 600 req/s (+ an 800 req/s saturation probe) | latency percentiles and gateway overhead on uncached, non-streaming requests | errors < 0.1%, fewer than 1% of scheduled iterations dropped (the probe only fails on errors) |
| `cache` | temperature-0 traffic over 50 distinct prompts: hit rate, HIT vs MISS latency | hit rate > 95% |
| `stream` | SSE: time to first byte, total time, every stream completes with `[DONE]` | 100% complete |
| `ratelimit` | a key limited to 60 req/min receives 200 requests in a burst | exactly 60 allowed, exactly 140 rejected with 429 + `Retry-After` |
| `fallback` | an alias whose primary fails ~30% of calls: every request must still be served | 100% served |
| `--soak` | `throughput` + `cache` + `stream` together for 120 s, server RSS sampled every 5 s | fewer than 1% dropped iterations, errors < 0.1% |

`k6/gatewayx.js` creates its own admin, keys, price and route through the admin API in `setup()`, so it can also be
pointed at any other GatewayX (`k6 run -e BASE_URL=http://host:3000 -e SCENARIO=throughput -e RATE=100 k6/gatewayx.js`),
provided signup is allowed and the models `lt-fast`, `lt-flaky` and `lt-stream` exist.

## The fixture, and why the numbers are not a capacity claim

`server.ts` runs the **real** GatewayX app (the same `createApp`, middleware, limiter, cache, guardrails, retries,
breaker, metrics and info-level JSON logging as production) with:

- a real throwaway `redis-server`;
- **fake providers** (`mock-upstream.ts`) that sleep a fixed `LATENCY_MS` (default 50) and inject failures. No real
  provider is called, so no money is spent, and "overhead" = measured latency minus that fixed sleep;
- **in-memory repositories instead of MongoDB** (none is available in the build sandbox). Key lookups, usage rollups
  and request-log writes are therefore much cheaper than with Mongo: the gateway's cost on this path is understated.
  The in-memory request log is trimmed to the latest ~1000 entries so it does not distort the memory curve;
- **everything on one machine**: k6, the gateway (one Node process), Redis and the fake providers share the same CPUs.

Read the results as "what this code does on this box with a free database", not as production capacity. Re-run it
on your own hardware, ideally against the docker-compose stack with real MongoDB, before quoting a number.

## Findings from building these tests

- **The circuit breaker is per provider, not per model.** A single failing model (here the deliberately flaky primary)
  trips the breaker for its whole provider, and healthy models on that provider then answer
  `503 circuit_open` until the cooldown ends. This is the documented Phase 4 design (an outage usually affects a
  whole provider) but it surprised the first version of these tests, which is why `fallback` runs last on a fresh
  fixture. If you route a known-bad model through a provider, you pay for it everywhere.
- **Memory:** after the high-rate scenarios the process sits near 700 MB RSS (V8 keeps its peak heap) and then moves
  by under 1 MB over a 120 s soak. That is a plateau, not a leak, but 120 s is a short soak: it would not reveal a slow leak.
- **Saturation and run-to-run noise:** on this shared 2-vCPU VM one Node process held 400 req/s in every run
  (p95 57-70 ms against the 50 ms provider). 600 req/s is the edge: three runs gave p95 70-82 ms, a fourth, slower run
  gave p95 241 ms with 37 dropped iterations. At 800 req/s p95 was 180-453 ms with iterations dropped every time.
  Because the VM's capacity varied by roughly a quarter between runs, the drop threshold tolerates 1% instead of zero.
  The load generator competes for the same CPUs, so the gateway alone can sustain somewhat more.
