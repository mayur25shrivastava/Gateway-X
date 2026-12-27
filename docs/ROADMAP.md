# GatewayX — Phase 0 Roadmap

Status: DRAFT, awaiting approval. No code has been written.

## 1. Scope and design principles

GatewayX is an OpenAI-compatible LLM proxy (OpenAI, Anthropic, Gemini, Ollama) adding auth, rate limiting, caching, cost tracking, fallback and observability.

Principles:
- OpenAI wire format is the canonical internal format. Adapters translate to and from it.
- One file per provider. Adding a provider = one adapter file + one registry line.
- Redis is for fast, disposable state (limits, cache, counters, breaker state). MongoDB is the source of truth (users, keys, logs, pricing, routing config).
- Gateway data plane (`/v1/*`) and admin control plane (`/admin/*`) are separate routers with separate auth (API key vs JWT).
- Fail closed on auth, fail open on cache (a Redis cache outage must not take the gateway down). Rate limiter failure mode is configurable (default: fail open with a metric and a log).

## 2. Monorepo structure

```
gatewayx/
├── apps/
│   ├── api/
│   │   ├── src/
│   │   │   ├── server.ts, app.ts
│   │   │   ├── config/            # zod-validated env
│   │   │   ├── routes/            # gateway.routes, admin.routes, health.routes
│   │   │   ├── controllers/
│   │   │   ├── services/
│   │   │   │   ├── proxy.service.ts        # orchestrates the request pipeline
│   │   │   │   ├── routing.service.ts      # alias -> ordered provider chain
│   │   │   │   ├── ratelimit.service.ts
│   │   │   │   ├── cache.service.ts        # exact + semantic
│   │   │   │   ├── usage.service.ts        # tokens, cost, aggregation
│   │   │   │   ├── guardrails.service.ts
│   │   │   │   ├── auth.service.ts, apikey.service.ts
│   │   │   │   └── resilience/             # retry, circuit-breaker, timeout
│   │   │   ├── repositories/      # mongoose access only
│   │   │   ├── models/            # mongoose schemas
│   │   │   ├── providers/         # isolated adapters
│   │   │   │   ├── provider.interface.ts
│   │   │   │   ├── openai.adapter.ts, anthropic.adapter.ts
│   │   │   │   ├── gemini.adapter.ts, ollama.adapter.ts
│   │   │   │   └── registry.ts
│   │   │   ├── middleware/        # requestId, auth, rateLimit, errorHandler
│   │   │   ├── observability/     # pino logger, prom metrics
│   │   │   ├── errors/            # OpenAI-style error classes
│   │   │   └── utils/             # sse, hashing, token counting
│   │   ├── tests/ (unit, integration, mocks)
│   │   └── Dockerfile
│   └── dashboard/                 # React + Vite + TS + Tailwind + Recharts
├── packages/shared/               # zod schemas + TS types (OpenAI format, admin DTOs)
├── infra/                         # docker-compose.yml, grafana/, prometheus.yml
├── docs/                          # architecture, ADRs, this roadmap
├── loadtests/                     # k6 scripts + mock-provider server
├── .github/workflows/ci.yml
├── .env.example
└── package.json (npm workspaces)
```

Request pipeline (data plane), in order:
`requestId -> auth -> model allow-list -> guardrails(in) -> rate limit -> cache lookup -> router -> resilience(adapter) -> guardrails(out) -> usage/cost log -> cache store`

## 3. Data models

MongoDB (Mongoose):

- **User**: `email (unique)`, `passwordHash (argon2/bcrypt)`, `role (admin|member)`, `createdAt`.
- **ApiKey**: `userId`, `name`, `prefix` (first 8 chars, for display), `keyHash` (SHA-256, unique index), `status (active|revoked)`, `allowedModels[]` (aliases, `*` allowed), `monthlyBudgetUsd`, `rateLimit {rpm, tpm}`, `lastUsedAt`, `rotatedFromId`, `createdAt`, `revokedAt`.
- **ModelAlias / Route**: `alias (unique, e.g. "smart")`, `chain[] {provider, model, timeoutMs, maxRetries}`, `enabled`, `updatedAt`.
- **Pricing**: `provider`, `model`, `inputPer1MTokensUsd`, `outputPer1MTokensUsd`, `effectiveFrom`. Cost is computed against the price effective at request time.
- **RequestLog**: `requestId`, `apiKeyId`, `userId`, `alias`, `provider`, `model`, `stream`, `status`, `errorType`, `latencyMs`, `ttfbMs`, `inputTokens`, `outputTokens`, `costUsd`, `cacheStatus (HIT_EXACT|HIT_SEMANTIC|MISS|BYPASS)`, `fallbackPath[]`, `guardrailFlags[]`, `createdAt`. Prompt/response bodies are NOT stored by default (privacy); optional redacted sampling behind a flag. TTL index (default 30 days).
- **UsageDaily** (rollup): `{apiKeyId, model, day}` unique, `requests`, `inputTokens`, `outputTokens`, `costUsd`, `cacheHits`. Updated with `$inc` upserts so dashboards never scan RequestLog.

Redis keys:
- `rl:{keyId}:rpm` sorted set (sliding window), `rl:{keyId}:tpm` (sliding window with token weights)
- `budget:{keyId}:{yyyymm}` float counter (mirrors Mongo, reconciled)
- `cache:exact:{sha256}` JSON + TTL
- `cache:sem:*` vector index (RediSearch if available, otherwise in-process fallback — see risks)
- `cb:{provider}` breaker state (shared across instances)

## 4. API contracts

Data plane (API key via `Authorization: Bearer gx-...`):
- `POST /v1/chat/completions` — OpenAI schema. `stream:true` returns SSE `data: {chunk}\n\n` ending in `data: [DONE]`. Response headers: `X-Request-Id`, `X-Cache: HIT|MISS|BYPASS`, `X-GatewayX-Provider`, `X-RateLimit-*`. Request header `Cache-Control: no-cache` (or `X-GatewayX-No-Cache: 1`) bypasses cache.
- `GET /v1/models` — aliases the key is allowed to use, OpenAI list format.
- Errors: `{ "error": { "message", "type", "param", "code" } }` with OpenAI-compatible types (`invalid_request_error`, `authentication_error`, `rate_limit_error`, `insufficient_quota`, `api_error`, `provider_unavailable`). 429 includes `Retry-After`.

Control plane (JWT):
- `POST /admin/auth/signup`, `POST /admin/auth/login`, `GET /admin/auth/me`
- `GET/POST /admin/keys`, `PATCH /admin/keys/:id`, `POST /admin/keys/:id/revoke`, `POST /admin/keys/:id/rotate` (full key returned once, on create/rotate only)
- `GET /admin/usage?from&to&groupBy=day|model|key`, `GET /admin/logs?filters&cursor`
- `GET/PUT /admin/routes`, `GET/PUT /admin/pricing`
- `GET /admin/providers/health`
- `POST /admin/cache/invalidate`

Ops: `GET /health` (liveness + mongo/redis readiness), `GET /metrics` (Prometheus, protected by optional bearer token or internal network).

Provider adapter interface:
```
interface ProviderAdapter {
  name: string;
  chat(req: OpenAIChatRequest, ctx: CallCtx): Promise<OpenAIChatResponse>;
  chatStream(req, ctx): AsyncIterable<OpenAIChunk>;   // abort via ctx.signal
  embed?(input: string[], ctx): Promise<number[][]>;
  listModels(): string[];
  normalizeError(e: unknown): GatewayError;           // retryable flag included
}
```

## 5. Sequence diagrams

### 5.1 Non-streaming request with cache and fallback
```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant R as Redis
  participant P1 as Provider A
  participant P2 as Provider B
  participant M as MongoDB
  C->>G: POST /v1/chat/completions
  G->>G: requestId, auth, allow-list, guardrails
  G->>R: rate limit check
  alt over limit
    G-->>C: 429 + Retry-After
  end
  G->>R: exact cache lookup
  alt hit
    G-->>C: 200 X-Cache HIT
  else miss
    G->>R: semantic lookup (if enabled)
    G->>P1: call (timeout, retries)
    alt P1 fails / breaker open
      G->>P2: fallback call
      P2-->>G: response
    else ok
      P1-->>G: response
    end
    G->>R: store cache (temp==0 only)
    G-)M: async log + usage rollup
    G-->>C: 200 X-Cache MISS
  end
```

### 5.2 Streaming with disconnect and mid-stream failure
```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant P as Provider
  C->>G: POST stream=true
  G->>P: open stream (AbortController)
  P-->>G: chunks
  G-->>C: SSE chunks (respect res.write backpressure / drain)
  alt client disconnects
    C--xG: socket close
    G->>P: abort upstream
    G->>G: log partial usage
  else provider fails before first chunk
    G->>G: fallback to next provider (safe, nothing sent)
  else provider fails mid-stream
    G-->>C: SSE error event + [DONE] (cannot switch provider without corrupting output)
    G->>G: log partial usage, record breaker failure
  end
```

### 5.3 Key creation and auth
```mermaid
sequenceDiagram
  participant U as Admin user
  participant G as Gateway
  participant M as MongoDB
  U->>G: POST /admin/keys (JWT)
  G->>G: generate gx-random, SHA-256 hash
  G->>M: store hash + prefix
  G-->>U: full key (shown once)
  Note over G: Later: client sends key, gateway hashes it, looks up keyHash (cached in Redis briefly), checks status
```

## 6. Key design decisions (please confirm or change)

1. **Mid-stream failure**: no provider switch once bytes were sent. Fallback only before the first chunk. Client gets a terminal SSE error.
2. **Cache policy**: cache only when `temperature == 0` (or unset-as-default is NOT cached) and no `no-cache` header. Streaming requests can hit the cache by replaying stored chunks. Semantic cache is opt-in per key/alias to avoid wrong answers.
3. **Token counting**: prefer provider `usage` fields; use tiktoken for pre-flight TPM estimation and as fallback; reconcile TPM after the response.
4. **Budgets**: checked pre-request against a Redis counter (hard stop with 429 `insufficient_quota`), with a small overshoot tolerance for concurrent in-flight requests. Documented as a known tradeoff.
5. **Semantic cache storage**: Redis Stack (RediSearch vector index) in docker-compose; in-process cosine fallback only for dev/tests, clearly labeled.
6. **Embeddings provider** for the semantic cache: OpenAI `text-embedding-3-small` by default, Ollama local model as a free alternative.
7. **Password hashing**: argon2 (or bcrypt if native build issues).
8. **Provider keys**: gateway-level env vars only (no per-user provider keys) in v1.
9. **Testing**: Vitest + Supertest, a local mock-provider server (also reused by k6 so load tests do not burn money).

## 7. Phase breakdown with acceptance criteria

**Phase 1 — Foundation + basic proxy**
- Monorepo, npm workspaces, TS config, ESLint/Prettier, docker-compose (mongo, redis, api), zod env config, pino, error handler (OpenAI-style), `/health`, OpenAI adapter, streaming and non-streaming `/v1/chat/completions`.
- Accept: `docker compose up` works; official OpenAI SDK with only baseURL changed gets completions (stream and non-stream); client disconnect aborts upstream (tested); tests green.

**Phase 2 — Auth + API keys**
- Signup/login (JWT), key CRUD/rotate/revoke, SHA-256 hashing, auth middleware, model allow-lists.
- Accept: no/invalid/revoked key -> 401; disallowed model -> 403/404 style error; full key returned only once; raw keys absent from logs (tested); `/v1/models` filtered by key.

**Phase 3 — Rate limiting + usage tracking**
- Redis sliding-window RPM and TPM, 429 + Retry-After, token counting, RequestLog, Pricing, UsageDaily rollups, budget enforcement, aggregation endpoints.
- Accept: concurrency test proves limiter is atomic (Lua script); costs match hand-calculated fixtures; budget exceeded -> 429 `insufficient_quota`.

**Phase 4 — Multi-provider + resilience**
- Anthropic, Gemini, Ollama adapters (streaming chunk translation), aliases and chains, retries with backoff + jitter, circuit breaker, timeouts, mid-stream handling.
- Accept: contract test suite runs identically against all adapters (mocked); breaker opens after N failures and half-opens; fallback verified; same OpenAI SDK call works for every provider.

**Phase 5 — Caching**
- Exact cache, semantic cache, TTLs, `X-Cache`, invalidation endpoint, hit-rate metric.
- Accept: identical request -> HIT; temp>0 or no-cache -> BYPASS; semantic hit above threshold, miss below; cached responses cost $0 in logs.

**Phase 6 — Guardrails + observability**
- PII redaction (email/phone/card with Luhn check), injection heuristics (flag or block, configurable), max-token limits, prom-client metrics, Grafana dashboard JSON, request ID propagation.
- Accept: PII fixtures redacted before leaving the gateway; `/metrics` exposes latency histogram, error rate, cache hit rate, tokens, cost; dashboard JSON imports into Grafana.

**Phase 7 — Admin dashboard**
- Login, key management (show-once modal), usage/cost charts, log explorer with filters and cursor pagination, provider health, routing/fallback editor.
- Accept: every dashboard screen works against the real API in docker-compose; route edits take effect without restart.

**Phase 8 — Hardening + proof**
- k6 scripts (throughput, p95, cache hit rate, fallback under injected failures), GitHub Actions CI (lint, test, build), README with architecture diagram, demo script, resume summary using only measured numbers.
- Accept: reproducible `npm run loadtest`; CI green; README lets a stranger run it in under 10 minutes.

## 8. Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| SSE translation differences (Anthropic event types, Gemini chunking, tool calls) | Broken streaming | Per-adapter golden-file tests; start with text-only, tool calling as stretch |
| Token/cost inaccuracy | Wrong budgets | Use provider usage as truth; document estimation error |
| Race conditions in limiter/budget | Over-admission | Lua scripts for atomicity; concurrency tests |
| Redis vector search availability | Semantic cache blocked | Redis Stack image in compose; labeled in-process fallback |
| Mid-stream failures | Corrupt output | Fail-forward policy (decision 1) |
| Cache poisoning / wrong semantic hits | Wrong answers | High default threshold, opt-in, per-key namespace, never cache flagged requests |
| Streaming backpressure and leaks | Memory growth | Honor `drain`, abort on close, soak test in Phase 8 |
| Scope creep (tool calls, vision, embeddings endpoint) | Never finishes | Explicit out-of-scope list below |
| Real provider costs during tests/load tests | Money | Mock provider server for CI and k6; real-provider smoke tests are manual and opt-in |

## 9. Explicit out of scope (v1)

Tool/function calling translation, vision inputs, `/v1/embeddings` and `/v1/completions` public endpoints, multi-tenant orgs/teams, per-user provider keys, horizontal-scale deployment manifests (Kubernetes). Each can be a labeled stretch goal.

## 10. Assumptions

- You have API keys for at least OpenAI; Anthropic/Gemini keys are optional because Phase 4 tests use mocks. Ollama requires a local install for manual testing.
- Node 20+, Docker available locally.
- Single-region, single-instance deployment, but Redis-backed state keeps the design multi-instance-safe.
