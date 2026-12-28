import crypto from 'node:crypto';
import { z } from 'zod';
import { queryWithTimeout } from '../config/db.js';
import { hashApiKey } from '../middleware/auth.js';
import { AppError } from '../middleware/errorHandler.js';
import {
  getUserProfile,
  provisionOrUpdateUser,
  scopesForRole,
} from '../services/userProvisioning.service.js';
import { workerClient } from '../services/workerClient.js';

export const createApiKeySchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  role: z.enum(['user', 'reviewer']).default('reviewer'),
  allowed_scopes: z
    .array(z.enum(['public', 'internal', 'restricted']))
    .min(1)
    .max(3)
    .optional(),
});

/**
 * POST /api/v1/auth/bootstrap
 * Verifies Supabase user (via middleware), upserts into users, auto-provisions
 * an isolated personal workspace on first signup, and returns { user, workspaces, active_workspace_id }.
 */
export async function bootstrapAuth(req, res, next) {
  workerClient.wakeWorker?.();
  try {
    const payload = await provisionOrUpdateUser(req.supabaseUser);
    return res.status(200).json(payload);
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /api/v1/auth/me
 * Returns the authenticated Supabase user profile and workspace memberships.
 */
export async function getMe(req, res, next) {
  try {
    const payload = await getUserProfile(req.supabaseUser.id);
    return res.status(200).json(payload);
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /api/v1/auth/api-keys
 * Lists active API key metadata (never hashes) for the active workspace.
 */
export async function listApiKeys(req, res, next) {
  try {
    const result = await queryWithTimeout(
      `SELECT id, workspace_id, label, allowed_scopes, role, is_active, created_at
         FROM api_keys
        WHERE workspace_id = $1::uuid
        ORDER BY created_at DESC`,
      [req.auth.workspaceId]
    );
    return res.status(200).json({ api_keys: result.rows });
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /api/v1/auth/api-keys
 * Generates a personal API key bound to the active workspace for CLI/webhook access.
 * Stores only the SHA-256 hash in PostgreSQL and returns the raw key once.
 */
export async function createPersonalApiKey(req, res, next) {
  try {
    const { label, role = 'reviewer', allowed_scopes } = req.body ?? {};
    const requestedScopes = allowed_scopes
      ? Array.from(new Set(allowed_scopes))
      : scopesForRole(role);

    const callerScopes = new Set(req.auth.allowedScopes || ['public']);
    const disallowed = requestedScopes.find((scope) => !callerScopes.has(scope));
    if (disallowed) {
      return next(
        new AppError(
          403,
          'SCOPE_FORBIDDEN',
          `Cannot mint an API key with access_scope '${disallowed}' outside your current permissions.`
        )
      );
    }

    const rawKey = `vdx_${crypto.randomBytes(24).toString('base64url')}`;
    const keyHash = hashApiKey(rawKey);
    const resolvedLabel =
      label ||
      (req.auth.userEmail ? `cli-${req.auth.userEmail.split('@')[0]}`.slice(0, 80) : 'personal-api-key');

    const result = await queryWithTimeout(
      `INSERT INTO api_keys (key_hash, workspace_id, label, allowed_scopes, role, is_active)
       VALUES ($1, $2::uuid, $3, $4::TEXT[], $5, TRUE)
       RETURNING id, workspace_id, label, allowed_scopes, role, is_active, created_at`,
      [keyHash, req.auth.workspaceId, resolvedLabel, requestedScopes, role]
    );

    return res.status(201).json({
      api_key: result.rows[0],
      raw_key: rawKey,
    });
  } catch (err) {
    return next(err);
  }
}
