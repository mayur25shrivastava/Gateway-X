# Demo script (about 7 minutes)

Setup (do this before the call): `cp .env.example .env`, set `OPENAI_API_KEY` and `JWT_SECRET`
(`openssl rand -hex 32`), `ALLOW_SIGNUP=false`, then `docker compose up --build` and wait for
`curl localhost:3000/health`. Open http://localhost:8080. Have a second provider key (`ANTHROPIC_API_KEY`) if you
want the fallback step to use two real providers; otherwise use the load-test fixture (see "No second key").

## 1. The pitch (30 s)
"GatewayX is an OpenAI-compatible proxy that sits in front of OpenAI, Anthropic, Gemini and Ollama. Clients change
one base URL and get auth, rate limits, budgets, caching, fallback and observability without code changes."

## 2. Create the admin and a key (60 s)
- Dashboard -> *Create the admin account* (the first signup is the admin).
- **API keys -> New key**: name `demo`, monthly budget `$1`, 20 requests/minute, PII `redact`.
- Point out the **show-once modal**: the secret appears once, cannot be dismissed without ticking the box, and is
  stored only as a SHA-256 hash.

## 3. It is just the OpenAI API (45 s)
```bash
export GW=http://localhost:3000 KEY=gx-...        # the key you just copied
curl -s $GW/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Say hi in five words"}]}'
```
Or with the OpenAI SDK: `new OpenAI({ baseURL: 'http://localhost:3000/v1', apiKey: KEY })`. Show streaming with `"stream":true`.

## 4. Cache (45 s)
Run this twice and compare the `X-Cache` header (`MISS` then `HIT_EXACT`); the second call has no provider call and costs $0:
```bash
curl -si $GW/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"gpt-4o-mini","temperature":0,"messages":[{"role":"user","content":"What is 2+2?"}]}' | grep -i -E 'x-cache|HTTP/'
```
Say why only `temperature: 0` is cached (anything else is non-deterministic) and that the cache is namespaced per user.

## 5. Guardrails (45 s)
```bash
curl -si $GW/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Email me at jane@corp.com"}]}' | grep -i -E 'x-gatewayx-redacted|HTTP/'
```
`X-GatewayX-Redacted: email=1`: the provider only ever saw `[REDACTED_EMAIL]`. Be upfront that the detectors are heuristics.

## 6. Rate limit (30 s)
```bash
for i in $(seq 1 25); do curl -s -o /dev/null -w '%{http_code} ' $GW/v1/chat/completions -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'; done; echo
```
The 21st request onward returns `429` with `Retry-After`. Mention the Redis Lua sliding window and that the load test
shows exactly 60 of 200 requests admitted for a 60/min key.

## 7. Routing and fallback, live (90 s)
- Dashboard -> **Routing -> New alias** `smart`: target 1 = a model that will fail (e.g. `openai` / `no-such-model`),
  target 2 = `anthropic` / `claude-haiku-5-5` (or any working target). Save.
- `curl -si ... -d '{"model":"smart", ...}' | grep -i x-gatewayx` -> `X-GatewayX-Provider: anthropic`, `X-GatewayX-Attempts: 2`.
- **Edit the alias in the UI** (swap the order) and call again: the change is live with no restart.
- No second key? `npm run e2e:dashboard` starts the fixture with working fake providers and `err-500` / `claude-x` models;
  the same flow is automated in `apps/dashboard/e2e/run.mjs`.

## 8. Visibility (60 s)
- Dashboard -> **Usage and cost**: requests/day, cost/day, by model, cache hit rate; **Request logs**: filter by outcome and cache status (metadata only, never prompts).
- **Providers and cache**: live circuit state per provider.
- Optional: `docker compose --profile observability up` -> Grafana on :3001 (12 panels).

## 9. Proof (30 s)
Show `loadtests/results/latest.md` and say what it is and is not (see `loadtests/README.md`): measured on one
2-vCPU box, fake 50 ms providers, in-memory persistence.

## Questions to expect, and honest answers
- *Why per-provider breaker?* Outages are usually provider-wide; the cost is that one bad model can open the circuit for its siblings (found by the load test).
- *Why not retry/fallback mid-stream?* It would splice two different completions together; the client gets a terminal error event instead.
- *What is untested?* Real providers beyond mocks, `docker compose up` (never run in the build sandbox), the Mongo repositories until CI's `mongo-contract` job has run, the Grafana dashboard in a real Grafana.
