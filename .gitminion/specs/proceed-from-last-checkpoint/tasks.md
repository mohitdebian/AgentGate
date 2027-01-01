# Tasks

Add rate limiting to the proxy's hot routes, concurrency protection to the decision service, and exponential back-off to the dashboard's approval poll so no single client can overload the system.

6 of 10 tasks done. GitMinion keeps this list up to date while it works.

## 1. Add @fastify/rate-limit to proxy

Milestone: The dependency is installed and the plugin is registered with a global default; the proxy still starts cleanly.

- [x] **t1** Add @fastify/rate-limit@9 to proxy/package.json dependencies
  - Add `"@fastify/rate-limit": "^9.0.0"` to the dependencies section of proxy/package.json. Version 9 is compatible with Fastify 4.
  - Files: `proxy/package.json`
  - Done when: proxy/package.json lists the package; pnpm install succeeds in the proxy directory.
- [x] **t2** Register @fastify/rate-limit globally in proxy/src/api/index.ts
  - Import @fastify/rate-limit and call `fastify.register(rateLimit, { max: 200, timeWindow: '1 minute', keyGenerator: (req) => req.ip })` at the top of the routes function, before any route registration. This sets a permissive default for routes that don't need tighter limits.
  - Files: `proxy/src/api/index.ts`
  - Depends on: t1
  - Done when: The plugin is registered and the proxy compiles (tsc) without errors.

## 2. Apply per-route rate limits to hot endpoints

Milestone: POST /v1/assess, /v1/sessions, /v1/policy/replay, and GET /v1/decisions/stream each enforce their own tighter limit.

- [x] **t3** Limit POST /v1/assess to 60 req/min per IP
  - Add `config: { rateLimit: { max: 60, timeWindow: '1 minute' } }` to the route options object of `fastify.post('/v1/assess', ...)`. The 429 response body from the plugin is already JSON-compatible.
  - Files: `proxy/src/api/index.ts`
  - Depends on: t2
  - Done when: Route option is in place and tsc compiles cleanly.
- [x] **t4** Limit POST /v1/sessions to 20 req/min and POST /v1/policy/replay to 10 req/min per IP
  - Same pattern as t3. /v1/sessions: max 20. /v1/policy/replay: max 10 (it reruns all stored decisions on each call, so it is cheap to cap it hard).
  - Files: `proxy/src/api/index.ts`
  - Depends on: t2
  - Done when: Both route options are in place and tsc compiles cleanly.
- [x] **t5** Limit GET /v1/decisions/stream to 5 concurrent connections per IP
  - Apply `config: { rateLimit: { max: 5, timeWindow: '1 minute' } }` to the SSE stream route. This is not a true concurrency limiter but it prevents a single IP from opening a large number of long-lived SSE connections in quick succession.
  - Files: `proxy/src/api/index.ts`
  - Depends on: t2
  - Done when: Route option is in place and tsc compiles cleanly.

## 3. Add concurrency guard to the decision service

Milestone: The /decide endpoint returns 503 immediately when the configured concurrency limit is reached.

- [x] **t6** Add asyncio.Semaphore to decision/src/app.py
  - At module level, read `AG_DECIDE_CONCURRENCY` env var (default 4) and create a `semaphore = asyncio.Semaphore(n)`. In the `decide` endpoint, wrap the `await model.predict(...)` call with `async with semaphore:`. If the semaphore cannot be acquired (use `asyncio.wait_for` with timeout=0 or `semaph...
  - Files: `decision/src/app.py`
  - Done when: decision/src/app.py imports asyncio, creates the semaphore, and the existing pytest tests still pass.

## 4. Add exponential back-off to the dashboard approval poll

Milestone: usePendingApprovalsCount doubles its poll interval on each consecutive error, caps at 60 s, and resets to 5 s on success.

- [ ] **t7** Replace fixed refetchInterval with error-driven back-off in usePendingApprovalsCount _(in progress)_
  - In dashboard/src/lib/api.ts, add a `useRef<number>` counter for consecutive errors. Pass a `refetchInterval` function (TanStack Query v5 supports a function here) that returns `Math.min(5000 * 2 ** errorCount, 60000)`. Increment the counter in the queryFn catch block; reset it to 0 on success. Ke...
  - Files: `dashboard/src/lib/api.ts`
  - Done when: The hook compiles; a unit test verifies the interval increases after injected errors.

## 5. Write regression tests

Milestone: All new behaviour is covered by tests that can be run without a live database or model.

- [ ] **t8** Write proxy rate-limit tests in proxy/test/ratelimit.test.ts
  - Use Fastify's inject() method (no real network) to create a test app instance with the routes registered and the rate-limit plugin active. Send max+1 requests to /v1/assess, /v1/sessions, and /v1/policy/replay. Assert the last response is 429. Mock all database and model calls so tests run withou...
  - Files: `proxy/test/ratelimit.test.ts`
  - Depends on: t3, t4, t5
  - Done when: proxy/test/ratelimit.test.ts passes with `vitest run`.
- [ ] **t9** Add concurrency test for /decide to decision/tests/test_app.py
  - Use `asyncio.gather` or `ThreadPoolExecutor` to fire `AG_DECIDE_CONCURRENCY + 1` concurrent requests at the TestClient. Assert that at least one response has status 503. The test must set `AG_DECIDE_CONCURRENCY=2` so it runs fast.
  - Files: `decision/tests/test_app.py`
  - Depends on: t6
  - Done when: pytest decision/tests/test_app.py passes and includes the new concurrency test.
- [ ] **t10** Add back-off unit test for usePendingApprovalsCount
  - In dashboard/test/, add a test that mounts the hook with a mocked fetcher that rejects once, twice, and then resolves. Assert that after N rejections the returned refetchInterval is at least 5000 * 2^N and that it resets to 5000 after a success. Use Testing Library's renderHook.
  - Files: `dashboard/test/api.test.ts`
  - Depends on: t7
  - Done when: vitest run in dashboard/ passes including the new test.

## Done when

- [ ] proxy/test/ratelimit.test.ts passes: 61st POST /v1/assess returns 429, 11th POST /v1/policy/replay returns 429
- [ ] decision/tests/test_app.py passes including the new concurrency test where one of AG_DECIDE_CONCURRENCY+1 concurrent requests receives 503
- [ ] dashboard/test/api.test.ts passes and shows the poll interval doubles after consecutive errors and resets on success
- [ ] `tsc --noEmit` in proxy/ produces no errors after the rate-limit changes
- [ ] All pre-existing proxy and dashboard tests continue to pass

## Risks

- **medium**: @fastify/rate-limit v9 may have a different plugin registration API than expected for Fastify 4 _(Check the package README for the exact Fastify 4 integration before writing the import. The per-route config key changed between v8 and v9.)_
- **low**: asyncio.Semaphore with timeout=0 may not behave as a non-blocking tryacquire in all Python versions _(Use semaphore.locked() as a pre-check before async with, or catch asyncio.TimeoutError from asyncio.wait_for with a 0-second timeout.)_
- **medium**: The Fastify inject() test helper may not honour the in-memory rate-limit store between injected requests if each test re-creates the app _(Create the Fastify app once per describe block (beforeAll), not per test, so the store persists across the burst of injected calls.)_
