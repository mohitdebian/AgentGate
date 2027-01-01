# Tasks

Add rate limiting to the AgentGate proxy and decision service so that no single client can exhaust the model service, the Postgres pool, or the Node.js event loop with unlimited concurrent requests.

0 of 9 tasks done. GitMinion keeps this list up to date while it works.

## 1. Proxy rate limiting

Milestone: Every proxy endpoint returns 429 when its per-IP limit is exceeded, verified by a new test file.

- [ ] **t1** Add @fastify/rate-limit dependency to proxy _(in progress)_
  - Files: `proxy/package.json`
  - Done when: pnpm install succeeds and @fastify/rate-limit appears in proxy/package.json dependencies
- [ ] **t2** Register global rate-limit plugin in the Fastify server
  - Import @fastify/rate-limit and call fastify.register() at the top of the routes function, before any route is registered. Set global default to 60 req / 60 s per IP with a 429 response and a Retry-After header.
  - Files: `proxy/src/api/index.ts`
  - Depends on: t1
  - Done when: Server starts without error; a curl loop returns 429 after the 60th request in 60 s
- [ ] **t3** Apply tight per-route limits to /v1/assess and /v1/sessions
  - /v1/assess: 20 req / 10 s per IP. /v1/sessions: 10 req / 60 s per IP. Pass a route-level config object in the route options.
  - Files: `proxy/src/api/index.ts`
  - Depends on: t2
  - Done when: 21st assess in 10 s returns 429; 11th sessions in 60 s returns 429
- [ ] **t4** Apply per-route limit to /v1/policy/replay
  - 5 req / 60 s per IP. The replay endpoint is CPU-intensive (policy eval loop over 100 rows).
  - Files: `proxy/src/api/index.ts`
  - Depends on: t2
  - Done when: 6th replay in 60 s returns 429
- [ ] **t5** Limit concurrent SSE connections per IP
  - Maintain a Map<ip, count> in module scope. At the start of the /v1/decisions/stream handler, read request.ip; if count >= 5 return 429. Decrement on request.raw.on('close').
  - Files: `proxy/src/api/index.ts`
  - Depends on: t2
  - Done when: 6th SSE connection from same IP is rejected with 429; first 5 are accepted
- [ ] **t6** Write proxy rate-limit tests
  - Use the existing Vitest + Fastify test pattern seen in proxy/test/*.test.ts. Create an isolated Fastify instance with the routes registered, fire requests in a loop, and assert 429 + Retry-After header for each over-limit scenario (assess, sessions, replay, SSE).
  - Files: `proxy/test/rateLimit.test.ts`
  - Depends on: t3, t4, t5
  - Done when: pnpm test in proxy passes with all new test cases green

## 2. Decision service concurrency guard

Milestone: The Python decision server rejects requests beyond its concurrency limit with 503, so the proxy circuit breaker opens correctly under overload.

- [ ] **t7** Add asyncio.Semaphore to /decide in decision/src/app.py
  - Create a module-level asyncio.Semaphore(4) (one slot per expected GPU worker). In the decide endpoint, acquire the semaphore with a try/finally; if it cannot be acquired immediately return HTTP 503 with {"detail": "Model at capacity"}. Use asyncio.wait_for or acquire(timeout=0) to avoid blocking.
  - Files: `decision/src/app.py`
  - Done when: Sending 5 simultaneous requests to /decide returns 503 for the 5th; pytest test passes
- [ ] **t8** Write decision service concurrency test
  - Use pytest-asyncio and httpx AsyncClient to fire 5 concurrent /decide requests and assert at least one returns 503.
  - Files: `decision/tests/test_rate.py`
  - Depends on: t7
  - Done when: pytest decision/tests/test_rate.py passes

## 3. Dashboard polling back-off

Milestone: The dashboard no longer hammers the proxy at a fixed 5-second interval when the proxy is returning errors.

- [ ] **t9** Replace fixed refetchInterval with exponential back-off in usePendingApprovalsCount
  - Use TanStack Query's retryDelay option with exponential back-off (1 s, 2 s, 4 s … capped at 60 s). Keep refetchInterval at 5000 for the happy path; set retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 60000) and retry: 3.
  - Files: `dashboard/src/lib/api.ts`
  - Done when: On network error the query retries with increasing delay instead of every 5 s; no visual regression in existing dashboard tests

## Done when

- [ ] pnpm test in proxy/ passes, including the new proxy/test/rateLimit.test.ts with 4+ test cases
- [ ] pytest in decision/ passes, including decision/tests/test_rate.py
- [ ] curl loop to /v1/assess (21 requests in 10 s) returns HTTP 429 on the 21st
- [ ] curl loop to /v1/sessions (11 requests in 60 s) returns HTTP 429 on the 11th
- [ ] 6th SSE connection to /v1/decisions/stream from same IP returns 429
- [ ] 5 concurrent /decide POSTs to the decision service return 503 on the 5th

## Risks

- **low**: Per-IP limits break tests that share a loopback address _(In test mode, pass {allowList: ['127.0.0.1', '::1']} to @fastify/rate-limit, or use the plugin's keyGenerator to key on a test header.)_
- **low**: SSE connection counter leaks if the close event fires before the counter is incremented (race) _(Increment before the async generator yields, decrement in the close handler. Add a comment explaining the ordering requirement.)_
- **low**: asyncio.Semaphore(4) is too low for CPU-only (stub) deployments that have no GPU bottleneck _(Read the cap from an AG_DECISION_CONCURRENCY env var, defaulting to 4. The stub model is fast enough that 4 concurrent requests will rarely hit the limit in development.)_
