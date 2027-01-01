# Rate Limiting — Design

## Context

The previous run identified several missing rate-limiting and concurrency controls across the three services.
It was cancelled before any code was written. This document captures the root cause, the plan, and the regression tests.

## What is missing

### 1. Proxy — no per-IP or per-route rate limiting

`proxy/src/api/index.ts` registers all routes with Fastify but never registers `@fastify/rate-limit`.
`proxy/package.json` does not list `@fastify/rate-limit` at all.
Any caller can spam `/v1/assess` or `/v1/sessions` at full CPU speed.
`/v1/policy/replay` re-runs every stored decision on each call; an attacker can flood it to pin the event loop.
`/v1/decisions/stream` opens a PG notification listener per connection with no cap, so thousands of connections would exhaust both the event loop and the DB connection pool.

### 2. Decision service — no concurrency guard on `/decide`

`decision/src/app.py` runs one synchronous `model.predict()` call per HTTP request with no queue or semaphore.
FastAPI/uvicorn will happily accept a burst of concurrent requests and try to run them all at once, which can OOM or stall.

### 3. Dashboard — fixed 5 s polling interval

`dashboard/src/lib/api.ts`, `usePendingApprovalsCount`, uses a hard-coded `refetchInterval: 5000`.
When the server is slow or returns errors the poll interval does not back off, producing a steady drip of failing requests that amplifies load.

## Proposed fixes

### Proxy

Add `@fastify/rate-limit` (Fastify v4-compatible, no install scripts needed) as a production dependency.

Register it globally in `proxy/src/api/index.ts` with a permissive default, then tighten it per-route:

| Route | Limit | Window | Error code |
|---|---|---|---|
| `POST /v1/assess` | 60 req | 1 min per IP | 429 |
| `POST /v1/sessions` | 20 req | 1 min per IP | 429 |
| `POST /v1/policy/replay` | 10 req | 1 min per IP | 429 |
| `GET /v1/decisions/stream` | 5 concurrent per IP | plugin max | 429 |

The key is `connection` on the `@fastify/rate-limit` plugin: `keyGenerator` defaults to `request.ip`.
Add a `max` option per route via the `config` property. Keep all other routes at the global default (200 req/min).

### Decision service

Add an `asyncio.Semaphore` with a configurable concurrency cap (default 4, env var `AG_DECIDE_CONCURRENCY`) in `decision/src/app.py`.
Requests that cannot acquire the semaphore immediately receive 503 so the proxy circuit-breaker sees it as a failure and can trip.

### Dashboard

Replace the fixed `refetchInterval: 5000` in `usePendingApprovalsCount` with exponential back-off: start at 5 s, double on each consecutive error, cap at 60 s, and reset to 5 s on the next success.
TanStack Query v5 does not have built-in back-off for `refetchInterval`; implement it with a `useRef` counter inside the hook.

## Files touched

| File | Change |
|---|---|
| `proxy/package.json` | add `@fastify/rate-limit` dependency |
| `proxy/src/api/index.ts` | register plugin globally, apply per-route limits |
| `decision/src/app.py` | add `asyncio.Semaphore` with 503 on overload |
| `dashboard/src/lib/api.ts` | exponential back-off in `usePendingApprovalsCount` |
| `proxy/test/ratelimit.test.ts` | new — verifies 429 is returned after limit is exceeded |
| `decision/tests/test_app.py` | add concurrency test that confirms 503 under load |

## Regression tests

- **Proxy**: send 61 `POST /v1/assess` requests from the same IP in under 1 minute; the 61st must return 429.
- **Proxy**: send 11 `POST /v1/policy/replay` requests; the 11th must return 429.
- **Decision**: send `AG_DECIDE_CONCURRENCY+1` concurrent `/decide` requests; at least one must return 503.
- **Dashboard**: `usePendingApprovalsCount` must increase its interval after consecutive errors (unit test with mocked fetch).

## Assumptions

- `@fastify/rate-limit` v9 is the correct version for Fastify 4.
- A per-IP in-memory store (the plugin's default) is fine for single-instance deployments; the ADR for Postgres-for-everything does not mandate a shared store for rate limiting.
- The decision service concurrency limit is read from `AG_DECIDE_CONCURRENCY` and defaults to 4.
- The dashboard back-off resets on any successful fetch, not only on HTTP 200.
