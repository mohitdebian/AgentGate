# Rate Limiting Issues in AgentGate

## Overview

AgentGate has **no rate limiting anywhere in the system**. Any caller — authenticated or not — can send an unlimited number of requests to every endpoint. This is a correctness and availability problem for a security firewall that is meant to protect AI agents in production.

---

## Issues Found

### Issue 1 — `/v1/assess` has no request cap (critical)

**File:** `proxy/src/api/index.ts`, line 202  
**Symptom:** An agent (or attacker with a leaked key) can flood `/v1/assess` with hundreds of concurrent requests. Each assess call:
1. Runs a Zod validation pass.
2. Queries Postgres for the session goal.
3. Calls the decision model service (HTTP, 500 ms deadline).
4. Writes a decision row and emits a `pg_notify`.

100 simultaneous assess calls = 100 simultaneous model requests + 100 Postgres connections. The test script `test_scripts/load_test.js` already does this (TOTAL = 100, no sleep, no throttle). The Postgres pool cap is 20 connections (`proxy/src/db/index.ts`, line 4). Any burst larger than 20 starves the pool.

**Root cause:** No rate-limit middleware or plugin is imported or registered anywhere in `proxy/src/api/index.ts`. There is no `@fastify/rate-limit` or equivalent.

---

### Issue 2 — `/v1/sessions` has no cap per agent or per IP

**File:** `proxy/src/api/index.ts`, line 189  
An agent can open millions of sessions with a single API key. Each session is an unbounded INSERT into `sessions`. There is no per-agent or per-IP session creation limit. A rogue agent could pre-create sessions to exhaust Postgres table space or row count.

---

### Issue 3 — `AG_AGENT_KEY` is optional; unauthenticated callers get no rate limit at all

**File:** `proxy/src/api/index.ts`, lines 168–187  
`requireAgentAuth` returns immediately (no error) if `AG_AGENT_KEY` is not set in the environment. That is explicitly documented as "permissive for local development." The consequence is that in any deployment where the operator has not set `AG_AGENT_KEY`, both `/v1/assess` and `/v1/sessions` are unauthenticated **and** unlimited.

---

### Issue 4 — `/v1/decisions/stream` SSE has no connection limit beyond a soft `setMaxListeners`

**File:** `proxy/src/api/index.ts`, lines 18–19, 346–373  
`streamEmitter.setMaxListeners(100)` silences Node.js's memory-leak warning but does **not** reject new SSE connections after 100. Any client can open a new SSE connection at `/v1/decisions/stream`. Each connection holds a Postgres client from the notification pool open for its lifetime (the `LISTEN` client, line 141). Flooding SSE connections can exhaust the connection pool.

---

### Issue 5 — Decision service (`/decide`) has no rate limiting

**File:** `decision/src/app.py`, lines 16–35  
The FastAPI decision service accepts unlimited `/decide` POST requests. The proxy's circuit breaker (`proxy/src/decision/client.ts`, lines 23–43) only opens after 5 **consecutive failures** — a slow flood of slightly-over-deadline requests would never open the breaker. The decision server processes requests sequentially (line 27: "Process synchronously for the stub"). Heavy load will make every call time out at the proxy's 500 ms deadline but never trigger the breaker.

---

### Issue 6 — `/v1/decisions` query limit cap is unenforced for cursored pages

**File:** `proxy/src/api/index.ts`, line 377–378  
The `limit` query parameter is capped at 100 per page (`Math.min(parsedLimit, 100)`). However, a caller can paginate through the entire `decisions` table with no back-pressure — issuing thousands of sequential requests, each reading 100 rows, in an automated loop. There is no cooldown, no cursor expiry, and no per-key page budget.

---

### Issue 7 — `/v1/policy/replay` reads up to 100 rows and runs CPU-bound policy evaluation for every one

**File:** `proxy/src/api/index.ts`, lines 580–625  
The replay endpoint pulls up to 100 decisions from Postgres and evaluates the draft policy against each one in a synchronous loop. An attacker with a valid dashboard key can spam this endpoint to peg the Node.js event loop CPU. There is no debounce and no rate limit on this endpoint.

---

### Issue 8 — Dashboard frontend polls every 5 seconds with no back-off

**File:** `dashboard/src/lib/api.ts`, lines 53–66  
`usePendingApprovalsCount` fetches `/v1/decisions?status=pending&limit=100` every 5 seconds via `refetchInterval: 5000`. This is not a rate limiting failure in the proxy, but it means every open browser tab adds one persistent polling connection. The proxy has no way to signal "slow down" (no `Retry-After` header, no 429 response).

---

## How to Reproduce

1. Start the proxy with `AG_AGENT_KEY` unset (permissive default).
2. Run `node test_scripts/load_test.js` — it fires 100 concurrent `/v1/assess` requests.
3. Observe that all 100 are accepted and processed. No 429 is ever returned.

---

## Proposed Fixes

### 1. Add `@fastify/rate-limit` as a global Fastify plugin

Register it at server startup with sensible defaults:
- Global default: **60 requests / 60 seconds per IP**.
- Override for `/v1/assess`: **20 requests / 10 seconds per source IP** (tight, because each call is expensive).
- Override for `/v1/sessions`: **10 requests / 60 seconds per source IP**.
- Override for `/v1/policy/replay`: **5 requests / 60 seconds per source IP** (CPU-intensive).

All rate-limited responses must return HTTP 429 with a `Retry-After` header.

### 2. Enforce an SSE connection limit per IP

After accepting `N` SSE connections from a single IP (suggested: 5), return 429 on the next request. Track open connections in a simple in-process `Map<ip, count>` and decrement on `request.raw.on('close')`.

### 3. Add per-session assess limits

When `AG_AGENT_KEY` is set, also enforce a per-session cap (e.g. 100 assess calls / 60 seconds per `session_id`) stored in Postgres or an in-process LRU, to prevent a single rogue session from saturating the model service.

### 4. Guard the decision service with a concurrency semaphore

In `decision/src/app.py`, add a `asyncio.Semaphore` limiting simultaneous `/decide` requests (suggested: 4, matching the model's GPU parallelism). Return HTTP 503 when the semaphore is exhausted so the proxy circuit breaker can open correctly.

### 5. Add exponential back-off to the dashboard polling

In `dashboard/src/lib/api.ts`, replace the fixed `refetchInterval: 5000` with a dynamic value that doubles on consecutive errors (max 60 seconds), using TanStack Query's `retry` and `retryDelay` options.

---

## Regression Tests to Add

| Test | Location | How it passes |
|---|---|---|
| POST `/v1/assess` 21 times in 10 s from same IP → 21st gets 429 | `proxy/test/rateLimit.test.ts` | `@fastify/rate-limit` plugin is registered |
| POST `/v1/sessions` 11 times in 60 s → 11th gets 429 | `proxy/test/rateLimit.test.ts` | sessions route config |
| POST `/v1/policy/replay` 6 times rapidly → 6th gets 429 | `proxy/test/rateLimit.test.ts` | replay route config |
| Open 6 SSE connections from same IP → 6th gets 429 | `proxy/test/rateLimit.test.ts` | in-process counter |
| Decision server: 5 concurrent `/decide` → 5th returns 503 | `decision/tests/test_rate.py` | asyncio semaphore |
