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
const DOC_ID = '33333333-3333-4333-8333-333333333333';
const JOB_ID = '44444444-4444-4444-8444-444444444444';
const RAW_KEY = 'vdx_integration_test_key';
const KEY_HASH = crypto.createHash('sha256').update(RAW_KEY, 'utf8').digest('hex');

const mockQuery = vi.fn();
const mockClientQuery = vi.fn();
const mockRelease = vi.fn();

vi.mock('../../src/config/db.js', () => ({
  pool: {
    query: (...args) => mockQuery(...args),
    connect: async () => ({ query: mockClientQuery, release: mockRelease }),
    end: async () => {},
  },
  queryWithTimeout: (...args) => mockQuery(...args),
  withTransaction: async (fn) => {
    const client = { query: mockClientQuery, release: mockRelease };
    return fn(client);
  },
  closePool: async () => {},
}));

const { createApp } = await import('../../src/app.js');
const app = createApp();

function setupAuthQuery(extraHandler) {
  mockQuery.mockImplementation(async (sql, params) => {
    if (String(sql).includes('FROM api_keys')) {
      if (params?.[0] === KEY_HASH) {
        return {
          rowCount: 1,
          rows: [
            {
              id: KEY_ID,
              workspace_id: WS_ID,
              allowed_scopes: ['public', 'internal', 'restricted'],
              role: 'reviewer',
            },
          ],
        };
      }
      return { rowCount: 0, rows: [] };
    }
    if (extraHandler) return extraHandler(sql, params);
    return { rowCount: 0, rows: [] };
  });
}

describe('Integration: ingest & documents endpoints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClientQuery.mockReset();
  });

  it('drops noisy webhook payload (LGTM) via Signal Triage before DB persistence', async () => {
    setupAuthQuery();

    const res = await request(app)
      .post('/api/v1/ingest/webhook')
      .set('X-API-Key', RAW_KEY)
      .send({
        source: 'github-pr',
        payload: 'LGTM',
      });

    expect(res.status).toBe(200);
    expect(res.body.dropped).toBe(true);
    expect(res.body.reason).toBe('LOW_SIGNAL_ACK');
    expect(mockClientQuery).not.toHaveBeenCalled();
  });

  it('accepts Quick Paste ingestion and returns 202 with job_id and content_hash', async () => {
    setupAuthQuery();
    mockClientQuery.mockImplementation(async (sql) => {
      const s = String(sql);
      if (s.includes('FROM documents') && s.includes('content_hash')) {
        return { rowCount: 0, rows: [] };
      }
      if (s.includes('MAX(version)')) {
        return { rowCount: 1, rows: [{ max_version: 0 }] };
      }
      if (s.includes('INSERT INTO documents')) {
        return { rowCount: 1, rows: [{ id: DOC_ID, version: 1, content_hash: 'a'.repeat(64) }] };
      }
      if (s.includes('INSERT INTO ingestion_jobs')) {
        return {
          rowCount: 1,
          rows: [{ job_id: JOB_ID, status: 'PENDING', stage: 'PENDING' }],
        };
      }
      return { rowCount: 0, rows: [] };
    });

    const res = await request(app)
      .post('/api/v1/ingest/paste')
      .set('X-API-Key', RAW_KEY)
      .send({
        title: 'PaymentsAPI Runbook',
        content: '# PaymentsAPI\nUses RedisPool for idempotency keys with 2500ms timeout.',
        access_scope: 'internal',
      });

    expect(res.status).toBe(202);
    expect(res.body.job_id).toBe(JOB_ID);
    expect(res.body.document_id).toBe(DOC_ID);
    expect(res.body.status).toBe('PENDING');
    expect(res.body.content_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('accepts multipart .md file upload and returns 202', async () => {
    setupAuthQuery();
    mockClientQuery.mockImplementation(async (sql) => {
      const s = String(sql);
      if (s.includes('FROM documents') && s.includes('content_hash')) return { rowCount: 0, rows: [] };
      if (s.includes('MAX(version)')) return { rowCount: 1, rows: [{ max_version: 0 }] };
      if (s.includes('INSERT INTO documents')) {
        return { rowCount: 1, rows: [{ id: DOC_ID, version: 1, content_hash: 'def456' }] };
      }
      if (s.includes('INSERT INTO ingestion_jobs')) {
        return { rowCount: 1, rows: [{ job_id: JOB_ID, status: 'PENDING', stage: 'PENDING' }] };
      }
      return { rowCount: 0, rows: [] };
    });

    const res = await request(app)
      .post('/api/v1/ingest')
      .set('X-API-Key', RAW_KEY)
      .attach('file', Buffer.from('# Architecture\nAuthService calls PgBouncer on port 6543.'), {
        filename: 'arch.md',
        contentType: 'text/markdown',
      });

    expect(res.status).toBe(202);
    expect(res.body.job_id).toBe(JOB_ID);
  });

  it('polls GET /api/v1/ingest/:jobId and returns 404 when missing', async () => {
    setupAuthQuery(async (sql) => {
      if (String(sql).includes('FROM ingestion_jobs')) {
        return { rowCount: 0, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    });

    const res = await request(app)
      .get(`/api/v1/ingest/${JOB_ID}`)
      .set('X-API-Key', RAW_KEY);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('JOB_NOT_FOUND');
  });

  it('soft-deletes a document via DELETE /api/v1/documents/:docId', async () => {
    setupAuthQuery();
    mockClientQuery.mockImplementation(async (sql) => {
      const s = String(sql);
      if (s.includes('UPDATE documents')) {
        return { rowCount: 1, rows: [{ id: DOC_ID, status: 'DELETED' }] };
      }
      if (s.includes('UPDATE chunks')) {
        return { rowCount: 4, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    });

    const res = await request(app)
      .delete(`/api/v1/documents/${DOC_ID}`)
      .set('X-API-Key', RAW_KEY);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        id: DOC_ID,
        status: 'DELETED',
        deactivated_chunks: 4,
      })
    );
  });

  it('returns 401 when X-API-Key is missing on /api/v1/documents', async () => {
    const res = await request(app).get('/api/v1/documents');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('MISSING_API_KEY');
  });

  it('serves public GET / and HEAD / with 200 status for platform probes', async () => {
    const getRes = await request(app).get('/');
    expect(getRes.status).toBe(200);
    expect(getRes.body).toEqual({
      service: 'veridex-gateway',
      status: 'ok',
      health: '/api/v1/health',
    });

    const headRes = await request(app).head('/');
    expect(headRes.status).toBe(200);
    expect(headRes.text).toBeUndefined();
  });

  it('keeps unknown routes returning 404 NOT_FOUND', async () => {
    const res = await request(app).get('/nonexistent-route');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});
