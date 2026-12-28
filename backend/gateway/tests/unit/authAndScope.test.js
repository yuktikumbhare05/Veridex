import crypto from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import {
  hashApiKey,
  extractApiKey,
  createAuthMiddleware,
  requireRole,
  assertScopeAllowed,
} from '../../src/middleware/auth.js';

function createMockReq({ headers = {}, body = {}, query = {}, params = {}, auth = undefined } = {}) {
  const lower = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
  );
  return {
    get: (name) => lower[String(name).toLowerCase()],
    body,
    query,
    params,
    auth,
  };
}

function runMiddleware(mw, req) {
  return new Promise((resolve) => {
    mw(req, {}, (err) => resolve(err ?? null));
  });
}

describe('auth middleware — SHA-256 hashing, workspace isolation & RBAC', () => {
  const WS_A = '11111111-1111-4111-8111-111111111111';
  const WS_B = '22222222-2222-4222-8222-222222222222';
  const KEY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const RAW_KEY = 'vdx_test_unit_key_001';

  it('hashes API keys deterministically with SHA-256', () => {
    const expected = crypto.createHash('sha256').update(RAW_KEY, 'utf8').digest('hex');
    expect(hashApiKey(RAW_KEY)).toBe(expected);
    expect(hashApiKey(RAW_KEY)).not.toBe(RAW_KEY);
  });

  it('extracts API key from X-API-Key or Authorization Bearer', () => {
    expect(extractApiKey(createMockReq({ headers: { 'X-API-Key': ' key-1 ' } }))).toBe('key-1');
    expect(extractApiKey(createMockReq({ headers: { Authorization: 'Bearer key-2' } }))).toBe('key-2');
    expect(extractApiKey(createMockReq())).toBeNull();
  });

  it('returns 401 when API key header is missing', async () => {
    const db = { query: vi.fn() };
    const mw = createAuthMiddleware(db);
    const err = await runMiddleware(mw, createMockReq());

    expect(err).toBeTruthy();
    expect(err.statusCode).toBe(401);
    expect(err.code).toBe('MISSING_API_KEY');
    expect(db.query).not.toHaveBeenCalled();
  });

  it('returns 401 when API key hash is not found or inactive', async () => {
    const db = { query: vi.fn().mockResolvedValue({ rowCount: 0, rows: [] }) };
    const mw = createAuthMiddleware(db);
    const err = await runMiddleware(mw, createMockReq({ headers: { 'X-API-Key': 'bad-key' } }));

    expect(db.query).toHaveBeenCalledWith(expect.any(String), [hashApiKey('bad-key')]);
    expect(err).toBeTruthy();
    expect(err.statusCode).toBe(401);
    expect(err.code).toBe('INVALID_API_KEY');
  });

  it('attaches req.auth with workspaceId, allowedScopes, and role for a valid key', async () => {
    const db = {
      query: vi.fn().mockResolvedValue({
        rowCount: 1,
        rows: [
          {
            id: KEY_ID,
            workspace_id: WS_A,
            allowed_scopes: ['public', 'internal'],
            role: 'user',
          },
        ],
      }),
    };
    const mw = createAuthMiddleware(db);
    const req = createMockReq({
      headers: { 'X-API-Key': RAW_KEY },
      body: { workspace_id: WS_A },
    });

    const err = await runMiddleware(mw, req);
    expect(err).toBeNull();
    expect(req.auth).toEqual({
      apiKeyId: KEY_ID,
      workspaceId: WS_A,
      allowedScopes: ['public', 'internal'],
      role: 'user',
    });
  });

  it('returns 403 on cross-workspace access attempt via body, query, or params', async () => {
    const db = {
      query: vi.fn().mockResolvedValue({
        rowCount: 1,
        rows: [
          {
            id: KEY_ID,
            workspace_id: WS_A,
            allowed_scopes: ['public'],
            role: 'reviewer',
          },
        ],
      }),
    };
    const mw = createAuthMiddleware(db);

    for (const loc of [
      { body: { workspace_id: WS_B } },
      { query: { workspace_id: WS_B } },
      { params: { workspaceId: WS_B } },
    ]) {
      const req = createMockReq({ headers: { 'X-API-Key': RAW_KEY }, ...loc });
      const err = await runMiddleware(mw, req);
      expect(err).toBeTruthy();
      expect(err.statusCode).toBe(403);
      expect(err.code).toBe('WORKSPACE_FORBIDDEN');
    }
  });

  it('enforces requireRole("reviewer") -> 403 for user and pass for reviewer', async () => {
    const guard = requireRole('reviewer');

    const unauthErr = await runMiddleware(guard, createMockReq());
    expect(unauthErr.statusCode).toBe(401);

    const userErr = await runMiddleware(guard, createMockReq({ auth: { role: 'user' } }));
    expect(userErr.statusCode).toBe(403);
    expect(userErr.code).toBe('INSUFFICIENT_ROLE');

    const reviewerErr = await runMiddleware(guard, createMockReq({ auth: { role: 'reviewer' } }));
    expect(reviewerErr).toBeNull();
  });

  it('checks access_scope authorization via assertScopeAllowed', () => {
    const req = createMockReq({ auth: { allowedScopes: ['public', 'internal'] } });
    expect(() => assertScopeAllowed(req, 'internal')).not.toThrow();
    expect(() => assertScopeAllowed(req, 'restricted')).toThrowError(/restricted/);
  });
});

describe('workerClient.wakeWorker — non-blocking 60s throttled wake-up', () => {
  it('fires GET /internal/health with service token, throttles for 60s, and swallows errors', async () => {
    const { wakeWorker, _resetWakeWorkerThrottleForTest } = await import(
      '../../src/services/workerClient.js'
    );
    _resetWakeWorkerThrottleForTest();

    const fetchMock = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const first = wakeWorker();
      const second = wakeWorker();

      expect(first).toBe(true);
      expect(second).toBe(false);

      await Promise.resolve();
      await Promise.resolve();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, options] = fetchMock.mock.calls[0];
      expect(url).toMatch(/\/internal\/health$/);
      expect(options.method).toBe('GET');
      expect(options.headers['X-Internal-Service-Token']).toBeTruthy();
    } finally {
      _resetWakeWorkerThrottleForTest();
      vi.unstubAllGlobals();
    }
  });
});
