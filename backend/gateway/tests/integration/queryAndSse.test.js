import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

process.env.WORKER_MOCK_MODE = 'true';
process.env.NODE_ENV = 'test';
process.env.CORS_ORIGINS = 'http://localhost:5173';
process.env.DATABASE_URL = 'postgresql://veridex:veridex@localhost:5432/veridex_test';
process.env.INTERNAL_SERVICE_TOKEN = 'test-internal-token-123456';

const WS_ID = '11111111-1111-4111-8111-111111111111';
const KEY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RAW_KEY = 'vdx_query_sse_test_key';
const KEY_HASH = crypto.createHash('sha256').update(RAW_KEY, 'utf8').digest('hex');

const mockQuery = vi.fn();
const mockTraceInserts = [];

vi.mock('../../src/config/db.js', () => ({
  pool: {
    query: (...args) => mockQuery(...args),
    connect: async () => ({ query: mockQuery, release: () => {} }),
    end: async () => {},
  },
  queryWithTimeout: async (sql, params) => {
    if (String(sql).includes('INSERT INTO query_traces')) {
      mockTraceInserts.push({ sql, params });
    }
    return mockQuery(sql, params);
  },
  withTransaction: async (fn) => fn({ query: mockQuery, release: () => {} }),
  closePool: async () => {},
}));

const { createApp } = await import('../../src/app.js');
const { AppError } = await import('../../src/middleware/errorHandler.js');
const { workerClient } = await import('../../src/services/workerClient.js');
const app = createApp();

function setupAuth() {
  mockQuery.mockImplementation(async (sql, params) => {
    if (String(sql).includes('FROM api_keys')) {
      if (params?.[0] === KEY_HASH) {
        return {
          rowCount: 1,
          rows: [
            {
              id: KEY_ID,
              workspace_id: WS_ID,
              allowed_scopes: ['public', 'internal'],
              role: 'user',
            },
          ],
        };
      }
      return { rowCount: 0, rows: [] };
    }
    return { rowCount: 1, rows: [] };
  });
}

function parseSseFrames(rawText) {
  return rawText
    .split(/\n\n+/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      let event = 'message';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      return { event, data: data ? JSON.parse(data) : null };
    });
}

describe('Integration: query, SSE headers/events, CORS, and failure-to-trace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockTraceInserts.length = 0;
    setupAuth();
  });

  it('streams typed SSE events with strict headers and CORS allowlist', async () => {
    const res = await request(app)
      .post('/api/v1/query')
      .set('Origin', 'http://localhost:5173')
      .set('X-API-Key', RAW_KEY)
      .set('Accept', 'text/event-stream')
      .send({ query: 'What depends on RedisPool?' });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.headers['x-accel-buffering']).toBe('no');
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');

    const frames = parseSseFrames(res.text);
    const eventTypes = new Set(frames.map((f) => f.event));
    expect(eventTypes.has('status')).toBe(true);
    expect(eventTypes.has('token')).toBe(true);
    expect(eventTypes.has('done')).toBe(true);

    const doneFrame = frames.find((f) => f.event === 'done');
    expect(doneFrame.data.trace_id).toBeTruthy();
    expect(typeof doneFrame.data.latency_ms).toBe('number');
    expect(mockTraceInserts.length).toBeGreaterThanOrEqual(1);
  });

  it('returns JSON response and persists query_traces on standard query', async () => {
    const res = await request(app)
      .post('/api/v1/query')
      .set('X-API-Key', RAW_KEY)
      .send({ query: 'Summarize the PaymentsAPI failover policy.' });

    expect(res.status).toBe(200);
    expect(res.body.trace_id).toBeTruthy();
    expect(mockTraceInserts.length).toBe(1);
  });

  it('persists failure to query_traces when workerClient.executeQuery rejects', async () => {
    const spy = vi
      .spyOn(workerClient, 'executeQuery')
      .mockRejectedValueOnce(new AppError(504, 'WORKER_TIMEOUT', 'Upstream timeout'));

    const res = await request(app)
      .post('/api/v1/query')
      .set('X-API-Key', RAW_KEY)
      .send({ query: 'Trigger timeout trace check' });

    spy.mockRestore();

    expect(res.status).toBe(504);
    expect(mockTraceInserts.length).toBe(1);
    const traceParams = mockTraceInserts[0].params;
    expect(traceParams).toContain('timeout');
    expect(traceParams).toContain('WORKER_TIMEOUT');
  });

  it('rejects disallowed CORS origins cleanly', async () => {
    const res = await request(app)
      .post('/api/v1/query')
      .set('Origin', 'https://evil.example.com')
      .set('X-API-Key', RAW_KEY)
      .send({ query: 'Should be rejected by CORS' });

    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});
