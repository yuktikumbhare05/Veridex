import crypto from 'node:crypto';
import { pool } from '../config/db.js';
import { AppError } from './errorHandler.js';

export function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey), 'utf8').digest('hex');
}

export function extractApiKey(req) {
  const headerKey = req.get('X-API-Key');
  if (headerKey && headerKey.trim().length > 0) {
    return headerKey.trim();
  }
  const authHeader = req.get('Authorization');
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (token.length > 0) {
      return token;
    }
  }
  return null;
}

/**
 * Authenticates requests via SHA-256 hashed api_keys lookup.
 * Attaches req.auth = { apiKeyId, workspaceId, allowedScopes, role }.
 * Enforces workspace match (403) if caller supplies workspace_id in body, query, or params.
 */
export function createAuthMiddleware(dbPool = pool) {
  return async function authenticate(req, _res, next) {
    try {
      const rawKey = extractApiKey(req);
      if (!rawKey) {
        return next(new AppError(401, 'MISSING_API_KEY', 'Missing X-API-Key authentication header.'));
      }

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
    } catch (err) {
      return next(err);
    }
  };
}

export const authenticate = createAuthMiddleware(pool);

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
