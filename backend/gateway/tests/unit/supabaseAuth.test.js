import { describe, it, expect, vi } from 'vitest';
import {
  createSupabaseAuthVerifier,
  isSupabaseJwt,
  normalizeSupabaseUser,
} from '../../src/services/supabaseAuth.service.js';
import {
  provisionOrUpdateUser,
  resolveUserWorkspace,
} from '../../src/services/userProvisioning.service.js';
import {
  createAuthMiddleware,
  createSupabaseAuthMiddleware,
  hashApiKey,
} from '../../src/middleware/auth.js';
import { createPersonalApiKey } from '../../src/controllers/auth.controller.js';

function makeJwt(payload = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(
    JSON.stringify({
      sub: '11111111-1111-4111-8111-111111111199',
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...payload,
    })
  ).toString('base64url');
  return `${header}.${body}.signaturePart_01`;
}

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

describe('supabaseAuth.service — JWT detection, verification, and caching', () => {
  it('distinguishes Supabase JWTs from raw API keys', () => {
    expect(isSupabaseJwt(makeJwt())).toBe(true);
    expect(isSupabaseJwt('vx-dev-prod-core-reviewer')).toBe(false);
    expect(isSupabaseJwt('vdx_abc123def456')).toBe(false);
    expect(isSupabaseJwt('')).toBe(false);
  });

  it('normalizes Supabase user metadata safely', () => {
    const normalized = normalizeSupabaseUser({
      id: '11111111-1111-4111-8111-111111111199',
      email: '  Alice@Example.COM  ',
      user_metadata: {
        full_name: 'Alice Rivera',
        avatar_url: 'https://lh3.googleusercontent.com/avatar.png',
      },
      app_metadata: { provider: 'google' },
    });

    expect(normalized).toEqual({
      id: '11111111-1111-4111-8111-111111111199',
      email: 'alice@example.com',
      fullName: 'Alice Rivera',
      avatarUrl: 'https://lh3.googleusercontent.com/avatar.png',
      authProvider: 'google',
    });
  });

  it('verifies token against /auth/v1/user and serves repeat calls from TTL cache', async () => {
    const token = makeJwt();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: '11111111-1111-4111-8111-111111111199',
          email: 'alice@example.com',
          user_metadata: { full_name: 'Alice' },
          app_metadata: { provider: 'email' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const verifier = createSupabaseAuthVerifier({
      supabaseUrl: 'https://proj.supabase.co',
      supabaseAnonKey: 'anon-test-key',
      fetchImpl: fetchMock,
      ttlMs: 60_000,
    });

    const first = await verifier.verifyAccessToken(token);
    const second = await verifier.verifyAccessToken(token);

    expect(first.email).toBe('alice@example.com');
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://proj.supabase.co/auth/v1/user');
    expect(fetchMock.mock.calls[0][1].headers.apikey).toBe('anon-test-key');
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${token}`);
  });

  it('rejects expired JWT without hitting Supabase Auth', async () => {
    const expiredToken = makeJwt({ exp: Math.floor(Date.now() / 1000) - 60 });
    const fetchMock = vi.fn();
    const verifier = createSupabaseAuthVerifier({
      supabaseUrl: 'https://proj.supabase.co',
      supabaseAnonKey: 'anon-test-key',
      fetchImpl: fetchMock,
    });

    await expect(verifier.verifyAccessToken(expiredToken)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_AUTH_TOKEN',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 503 when SUPABASE_URL or SUPABASE_ANON_KEY is missing', async () => {
    const verifier = createSupabaseAuthVerifier({
      supabaseUrl: '',
      supabaseAnonKey: '',
      fetchImpl: vi.fn(),
    });

    await expect(verifier.verifyAccessToken(makeJwt())).rejects.toMatchObject({
      statusCode: 503,
      code: 'AUTH_PROVIDER_NOT_CONFIGURED',
    });
  });

  it('returns 401 when Supabase Auth rejects the token', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    const verifier = createSupabaseAuthVerifier({
      supabaseUrl: 'https://proj.supabase.co',
      supabaseAnonKey: 'anon-test-key',
      fetchImpl: fetchMock,
    });

    await expect(verifier.verifyAccessToken(makeJwt())).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_AUTH_TOKEN',
    });
  });
});

describe('dual-auth middleware — X-API-Key backwards compatibility & Supabase JWT', () => {
  const USER_ID = '99999999-9999-4999-8999-999999999999';
  const WS_1 = '11111111-1111-4111-8111-111111111111';
  const WS_2 = '22222222-2222-4222-8222-222222222222';
  const KEY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  it('still prioritizes X-API-Key over Authorization Bearer and keeps existing auth shape', async () => {
    const db = {
      query: vi.fn().mockResolvedValue({
        rowCount: 1,
        rows: [
          {
            id: KEY_ID,
            workspace_id: WS_1,
            allowed_scopes: ['public', 'internal', 'restricted'],
            role: 'reviewer',
          },
        ],
      }),
    };
    const supabaseVerifier = vi.fn();
    const mw = createAuthMiddleware(db, { supabaseVerifier });

    const req = createMockReq({
      headers: {
        'X-API-Key': 'vx-dev-prod-core-reviewer',
        Authorization: `Bearer ${makeJwt()}`,
      },
    });
    const err = await runMiddleware(mw, req);

    expect(err).toBeNull();
    expect(supabaseVerifier).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenCalledWith(expect.any(String), [
      hashApiKey('vx-dev-prod-core-reviewer'),
    ]);
    expect(req.auth).toEqual({
      apiKeyId: KEY_ID,
      workspaceId: WS_1,
      allowedScopes: ['public', 'internal', 'restricted'],
      role: 'reviewer',
    });
  });

  it('authenticates Supabase Bearer JWT and resolves workspace_members into req.auth', async () => {
    const db = {
      query: vi.fn().mockResolvedValue({
        rowCount: 1,
        rows: [{ workspace_id: WS_1, role: 'reviewer' }],
      }),
    };
    const supabaseVerifier = vi.fn().mockResolvedValue({
      id: USER_ID,
      email: 'alice@example.com',
      fullName: 'Alice',
      avatarUrl: null,
      authProvider: 'google',
    });
    const mw = createAuthMiddleware(db, { supabaseVerifier });

    const req = createMockReq({
      headers: {
        Authorization: `Bearer ${makeJwt({ sub: USER_ID })}`,
        'X-Workspace-Id': WS_1,
      },
    });
    const err = await runMiddleware(mw, req);

    expect(err).toBeNull();
    expect(req.auth).toEqual({
      apiKeyId: null,
      userId: USER_ID,
      userEmail: 'alice@example.com',
      workspaceId: WS_1,
      allowedScopes: ['public', 'internal', 'restricted'],
      role: 'reviewer',
      authType: 'supabase',
    });
  });

  it('rejects mismatched X-Workspace-Id and body workspace_id with 403', async () => {
    const db = { query: vi.fn() };
    const supabaseVerifier = vi.fn().mockResolvedValue({
      id: USER_ID,
      email: 'alice@example.com',
    });
    const mw = createAuthMiddleware(db, { supabaseVerifier });

    const req = createMockReq({
      headers: {
        Authorization: `Bearer ${makeJwt({ sub: USER_ID })}`,
        'X-Workspace-Id': WS_1,
      },
      body: { workspace_id: WS_2 },
    });
    const err = await runMiddleware(mw, req);

    expect(err).toBeTruthy();
    expect(err.statusCode).toBe(403);
    expect(err.code).toBe('WORKSPACE_FORBIDDEN');
    expect(db.query).not.toHaveBeenCalled();
  });

  it('rejects access to a workspace where user is not a member with 403', async () => {
    const db = {
      query: vi.fn().mockResolvedValue({ rowCount: 0, rows: [] }),
    };
    await expect(resolveUserWorkspace(db, USER_ID, WS_2)).rejects.toMatchObject({
      statusCode: 403,
      code: 'WORKSPACE_FORBIDDEN',
    });
  });

  it('rejects missing bearer token on authenticateSupabase middleware', async () => {
    const mw = createSupabaseAuthMiddleware({ supabaseVerifier: vi.fn() });
    const err = await runMiddleware(mw, createMockReq());
    expect(err.statusCode).toBe(401);
    expect(err.code).toBe('MISSING_AUTH_TOKEN');
  });
});

describe('userProvisioning.service — idempotent first-signup workspace creation', () => {
  it('acquires advisory lock, upserts user, and provisions a personal reviewer workspace on first login', async () => {
    const USER_ID = '12345678-1111-4111-8111-111111111111';
    const WS_ID = '87654321-2222-4222-8222-222222222222';
    const now = new Date().toISOString();

    const calls = [];
    const client = {
      query: vi.fn(async (sql) => {
        calls.push(sql);
        if (sql.includes('pg_advisory_xact_lock')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('INSERT INTO users')) {
          return {
            rowCount: 1,
            rows: [
              {
                id: USER_ID,
                email: 'new@veridex.dev',
                full_name: 'New Engineer',
                avatar_url: null,
                auth_provider: 'email',
                default_workspace_id: null,
                created_at: now,
                last_login_at: now,
              },
            ],
          };
        }
        if (sql.includes('FROM workspace_members wm')) {
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('INSERT INTO workspaces')) {
          return {
            rowCount: 1,
            rows: [{ id: WS_ID, name: 'ws-12345678', created_at: now }],
          };
        }
        if (sql.includes('INSERT INTO workspace_members')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('UPDATE users')) {
          return {
            rowCount: 1,
            rows: [
              {
                id: USER_ID,
                email: 'new@veridex.dev',
                full_name: 'New Engineer',
                avatar_url: null,
                auth_provider: 'email',
                default_workspace_id: WS_ID,
                created_at: now,
                last_login_at: now,
              },
            ],
          };
        }
        throw new Error(`Unexpected query: ${sql}`);
      }),
    };

    const result = await provisionOrUpdateUser(
      {
        id: USER_ID,
        email: 'new@veridex.dev',
        fullName: 'New Engineer',
        avatarUrl: null,
        authProvider: 'email',
      },
      { runInTransaction: async (fn) => fn(client) }
    );

    expect(calls[0]).toContain('pg_advisory_xact_lock');
    expect(result.active_workspace_id).toBe(WS_ID);
    expect(result.workspaces).toHaveLength(1);
    expect(result.workspaces[0]).toMatchObject({
      id: WS_ID,
      name: 'ws-12345678',
      display_name: "New's Workspace",
      role: 'reviewer',
    });
  });

  it('prevents minting an API key with scopes beyond caller permissions', async () => {
    const req = createMockReq({
      body: { label: 'ci-bot', role: 'reviewer', allowed_scopes: ['public', 'restricted'] },
      auth: {
        workspaceId: '11111111-1111-4111-8111-111111111111',
        allowedScopes: ['public', 'internal'],
        role: 'reviewer',
      },
    });
    const next = vi.fn();
    await createPersonalApiKey(req, { status: vi.fn().mockReturnThis(), json: vi.fn() }, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toMatchObject({
      statusCode: 403,
      code: 'SCOPE_FORBIDDEN',
    });
  });
});
