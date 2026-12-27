# Resume and interview summary

Every number below comes from `loadtests/results/latest.md` (five full runs; ranges quoted) or from
the test suites. **Measured on one 2-vCPU machine, with fake 50 ms providers and in-memory persistence instead of
MongoDB**: say so when asked, and re-measure on your own setup before you quote anything stronger.

## Project line

**GatewayX: OpenAI-compatible LLM gateway** (Node.js, Express, TypeScript, MongoDB, Redis, React) | github.com/&lt;you&gt;/gatewayx

## Bullets (pick 3-4)

- Built an OpenAI-compatible proxy for OpenAI, Anthropic, Gemini and Ollama with per-key auth, model allow-lists, monthly budgets, cost tracking in micro-USD, and an admin dashboard (React/Vite) with show-once key handling.
- Implemented a Redis Lua sliding-window rate limiter (RPM and TPM): a burst of 200 requests against a 60/min key admitted exactly 60 and rejected 140 with `429` + `Retry-After`, in every run; 100 concurrent requests against `rpm=10` admit exactly 10 in the test suite, also across 5 simulated instances.
- Added exact and opt-in semantic response caching: on a 50-prompt temperature-0 workload the hit rate was 98.4-99% and a cache hit took about 1 ms (p50) against about 52 ms for a miss.
- Built retry, circuit-breaker and fallback routing with live-editable aliases: with a primary failing 30% of calls, 100% of 2,000 requests were still served (5-9% needed more than one attempt before the breaker opened).
- Load-tested with k6: 400 req/s sustained on 2 shared vCPUs in every run with p95 of 57-70 ms against a 50 ms provider (about 1.6-2.7 ms p50 gateway overhead), zero errors, with the knee at about 600 req/s; found and documented that the per-provider circuit breaker lets one bad model degrade its siblings.
- Shipped guardrails (PII redaction, prompt-injection flagging, output-token caps), Prometheus metrics with a Grafana dashboard, a 600+ test suite, and CI with a real Redis and MongoDB.

## What not to claim

- Not "production-proven": no real traffic, no real-provider load test, no multi-instance deployment.
- Not "X req/s in production": the figures are an upper bound from a shared 2-vCPU box with free persistence.
- Do not claim the semantic cache is accurate in general (it is opt-in; thresholds are heuristics), that PII/injection detection is a security boundary (it is pattern-based), or that the Mongo repositories are proven until CI's `mongo-contract` job has gone green.

## Numbers and where they come from

| claim | value | source |
| --- | --- | --- |
| p95 at 100 / 200 / 400 / 600 req/s | 54.3-55.8 / 54.7-58.7 / 57.3-69.7 / 70.5-240.8 ms (the 240.8 was a slower, noisier run) | `latest.md`, throughput table (5 runs) |
| saturation probe at 800 req/s | p95 180-453 ms, iterations dropped in every run | same |
| cache hit rate / hit p50 / miss p50 | 98.4-99.0% / 0.9-1.1 ms / 51.6-52.6 ms | `latest.md`, cache |
| fallback under 30% primary failures | 2,000 of 2,000 served in all 5 runs | `latest.md`, fallback |
| rate limit burst | 60 allowed, 140 rejected, in all 5 runs | `latest.md`, ratelimit |
| streaming time to first byte (p95) | about 54 ms (provider sleeps 50 ms) | `latest.md`, stream |
| soak | 32,409 requests in 120 s, 0 errors, RSS spread under 1 MB | `latest.md`, soak (3 runs) |
| tests | 591 API + 34 dashboard, 18-step real-browser run | `npm test`, `apps/dashboard/e2e` |
