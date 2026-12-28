import crypto from 'node:crypto';
import { pool } from '../config/db.js';
import { AppError } from './errorHandler.js';
import { isSupabaseJwt, verifySupabaseAccessToken } from '../services/supabaseAuth.service.js';
import { resolveUserWorkspace } from '../services/userProvisioning.service.js';

export function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey), 'utf8').digest('hex');
}

export function extractHeaderApiKey(req) {
  const headerKey = req.get('X-API-Key');
  if (headerKey && headerKey.trim().length > 0) {
    return headerKey.trim();
  }
  return null;
}

export function extractBearerToken(req) {
  const authHeader = req.get('Authorization');
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (token.length > 0) {
      return token;
    }
  }
  return null;
}

export function extractApiKey(req) {
  return extractHeaderApiKey(req) ?? extractBearerToken(req);
}

async function authenticateWithApiKey(dbPool, rawKey, req, next) {
  const keyHash = hashApiKey(rawKey);
  const result = await dbPool.query(
    `SELECT id, workspace_id, allowed_scopes, role
       FROM api_keys
      WHERE key_hash = $1
        AND is_active = TRUE
      LIMIT 1`,
    [keyHash]
  );

  if (result.rowCount === 0) {
    return next(new AppError(401, 'INVALID_API_KEY', 'Invalid or inactive API key.'));
  }

  const row = result.rows[0];
  const authContext = {
    apiKeyId: row.id,
    workspaceId: row.workspace_id,
    allowedScopes: Array.isArray(row.allowed_scopes) ? row.allowed_scopes : ['public'],
    role: row.role,
  };

  const requestedWorkspaceId =
    req.body?.workspace_id ?? req.query?.workspace_id ?? req.params?.workspaceId ?? null;

  if (requestedWorkspaceId && requestedWorkspaceId !== authContext.workspaceId) {
    return next(
      new AppError(
        403,
        'WORKSPACE_FORBIDDEN',
        'API key is not authorized to access the requested workspace.'
      )
    );
  }

  req.auth = authContext;
  return next();
}

/**
 * Dual authentication middleware supporting:
 *   1. X-API-Key (existing SHA-256 api_keys lookup — 100% backwards compatible)
 *   2. Authorization: Bearer <supabase_jwt> (Supabase Auth + workspace_members lookup)
 *   3. Authorization: Bearer <api_key> (legacy fallback when token is not a JWT)
 *
 * Attaches req.auth = { apiKeyId, workspaceId, allowedScopes, role, [userId, authType] }.
 * Enforces workspace isolation (403) across X-Workspace-Id, body, query, and params.
 */
export function createAuthMiddleware(dbPool = pool, options = {}) {
  const supabaseVerifier = options.supabaseVerifier ?? verifySupabaseAccessToken;

  return async function authenticate(req, _res, next) {
    try {
      const headerApiKey = extractHeaderApiKey(req);
      if (headerApiKey) {
        return await authenticateWithApiKey(dbPool, headerApiKey, req, next);
      }

      const bearerToken = extractBearerToken(req);
      if (!bearerToken) {
        return next(new AppError(401, 'MISSING_API_KEY', 'Missing X-API-Key authentication header.'));
      }

      if (!isSupabaseJwt(bearerToken)) {
        return await authenticateWithApiKey(dbPool, bearerToken, req, next);
      }

      const supabaseUser = await supabaseVerifier(bearerToken);

      const headerWorkspaceId = req.get('X-Workspace-Id')?.trim() || null;
      const bodyOrQueryWorkspaceId =
        req.body?.workspace_id ?? req.query?.workspace_id ?? req.params?.workspaceId ?? null;

      if (
        headerWorkspaceId &&
        bodyOrQueryWorkspaceId &&
        String(bodyOrQueryWorkspaceId).trim() !== headerWorkspaceId
      ) {
        return next(
          new AppError(
            403,
            'WORKSPACE_FORBIDDEN',
            'Requested workspace does not match the active X-Workspace-Id header.'
          )
        );
      }

      const targetWorkspaceId = bodyOrQueryWorkspaceId || headerWorkspaceId || null;
      const resolved = await resolveUserWorkspace(dbPool, supabaseUser.id, targetWorkspaceId);

      req.supabaseUser = supabaseUser;
      req.auth = {
        apiKeyId: null,
        userId: supabaseUser.id,
        userEmail: supabaseUser.email,
        workspaceId: resolved.workspaceId,
        allowedScopes: resolved.allowedScopes,
        role: resolved.role,
        authType: 'supabase',
      };
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Verifies a Supabase Bearer JWT without requiring an already-provisioned workspace.
 * Used by POST /api/v1/auth/bootstrap and GET /api/v1/auth/me.
 */
export function createSupabaseAuthMiddleware(options = {}) {
  const supabaseVerifier = options.supabaseVerifier ?? verifySupabaseAccessToken;

  return async function authenticateSupabase(req, _res, next) {
    try {
      const bearerToken = extractBearerToken(req);
      if (!bearerToken) {
        return next(
          new AppError(401, 'MISSING_AUTH_TOKEN', 'Missing Authorization Bearer token.')
        );
      }
      const supabaseUser = await supabaseVerifier(bearerToken);
      req.supabaseUser = supabaseUser;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export const authenticate = createAuthMiddleware(pool);
export const authenticateSupabase = createSupabaseAuthMiddleware();

export function requireRole(...allowedRoles) {
  const roleSet = new Set(allowedRoles);
  return function roleGuard(req, _res, next) {
    if (!req.auth) {
      return next(new AppError(401, 'UNAUTHENTICATED', 'Authentication required.'));
    }
    if (!roleSet.has(req.auth.role)) {
      return next(
        new AppError(
          403,
          'INSUFFICIENT_ROLE',
          `This action requires role: ${allowedRoles.join(' or ')}.`
        )
      );
    }
    return next();
  };
}

export function assertScopeAllowed(req, scope) {
  if (!req.auth?.allowedScopes?.includes(scope)) {
    throw new AppError(
      403,
      'SCOPE_FORBIDDEN',
      `API key is not authorized for access_scope '${scope}'.`
    );
  }
}
