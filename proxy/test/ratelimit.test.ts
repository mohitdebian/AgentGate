/**
 * Rate-limit regression tests.
 *
 * The Fastify app is built once per describe block so that the in-memory
 * rate-limit store persists across injected requests and the burst can
 * actually trip the limiter.
 *
 * These tests do NOT require a running database.  The routes that are
 * exercised here all hit the rate-limit check before they touch the DB,
 * so we mock the DB pool and the decision client.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fastify, { FastifyInstance } from 'fastify';
import routes from '../src/api';

// ---------------------------------------------------------------------------
// Minimal mocks so the route module loads without a real DB or model service
// ---------------------------------------------------------------------------
vi.mock('../src/db', () => ({
  pool: {
    query: vi.fn().mockResolvedValue({ rows: [] }),
    connect: vi.fn().mockResolvedValue({
      query: vi.fn().mockResolvedValue({ rows: [] }),
      release: vi.fn(),
      on: vi.fn(),
    }),
  },
}));

vi.mock('../src/decision/client', () => ({
  DecisionClient: vi.fn().mockImplementation(() => ({
    decide: vi.fn().mockResolvedValue({ answers: {}, model_version: 'stub', latency_ms: 1 }),
  })),
}));

vi.mock('../src/checkpoint', () => ({
  createCheckpoint: vi.fn(),
  revertCheckpoint: vi.fn(),
  getCheckpoint: vi.fn(),
  listCheckpoints: vi.fn().mockResolvedValue([]),
  isPathWithinWorkspace: vi.fn(),
  isGitRepository: vi.fn(),
}));

vi.mock('../src/audit', () => ({
  writeDecisionRecord: vi.fn().mockResolvedValue(undefined),
  redactArguments: vi.fn((a: unknown) => a),
}));

vi.mock('../src/context', () => ({
  buildContext: vi.fn().mockReturnValue({ prompt: 'p', actionTruncated: false, promptTokens: 1 }),
}));

vi.mock('../src/policy', () => ({
  evaluatePolicy: vi.fn().mockReturnValue({ verdict: 'allow', reason_codes: [], effects: [] }),
  PolicySchema: { parse: vi.fn((x: unknown) => x), safeParse: vi.fn(() => ({ success: false })) },
  resolveToolConfig: vi.fn().mockReturnValue({ send_raw_to_model: false }),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function buildApp(): FastifyInstance {
  const app = fastify({ logger: false });
  app.register(routes);
  return app;
}

async function inject(
  app: FastifyInstance,
  method: 'GET' | 'POST',
  url: string,
  body?: object
) {
  return app.inject({
    method,
    url,
    headers: {
      authorization: 'Bearer dev-key-123',
      'content-type': 'application/json',
      'x-forwarded-for': '1.2.3.4',
    },
    payload: body ? JSON.stringify(body) : undefined,
  });
}

// ---------------------------------------------------------------------------
// POST /v1/assess — limit 60 req/min
// ---------------------------------------------------------------------------
describe('Rate limit: POST /v1/assess (max 60)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
  });

  afterAll(() => app.close());

  it('returns 429 on the 61st request within the window', async () => {
    const body = {
      session_id: 's_test',
      action: { tool: 'bash', arguments: { command: 'ls' } },
    };

    let last429 = false;
    for (let i = 0; i < 61; i++) {
      const res = await inject(app, 'POST', '/v1/assess', body);
      if (res.statusCode === 429) {
        last429 = true;
        break;
      }
    }

    expect(last429).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// POST /v1/policy/replay — limit 10 req/min
// ---------------------------------------------------------------------------
describe('Rate limit: POST /v1/policy/replay (max 10)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
  });

  afterAll(() => app.close());

  it('returns 429 on the 11th request within the window', async () => {
    const body = { yaml: 'version: 1\ntools:\n  "*":\n    default: ask\n' };

    let got429 = false;
    for (let i = 0; i < 11; i++) {
      const res = await inject(app, 'POST', '/v1/policy/replay', body);
      if (res.statusCode === 429) {
        got429 = true;
        break;
      }
    }

    expect(got429).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// GET /v1/decisions/stream — limit 5 req/min
// ---------------------------------------------------------------------------
describe('Rate limit: GET /v1/decisions/stream (max 5)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
  });

  afterAll(() => app.close());

  it('returns 429 on the 6th request within the window', async () => {
    let got429 = false;
    for (let i = 0; i < 6; i++) {
      const res = await inject(app, 'GET', '/v1/decisions/stream');
      if (res.statusCode === 429) {
        got429 = true;
        break;
      }
    }

    expect(got429).toBe(true);
  });
});
