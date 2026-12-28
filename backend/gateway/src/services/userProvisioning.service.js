import crypto from 'node:crypto';
import { withTransaction, queryWithTimeout } from '../config/db.js';
import { AppError } from '../middleware/errorHandler.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

export function formatWorkspaceDisplayName(workspaceName, fullName = null) {
  if (workspaceName === 'prod-core') return 'Core Engineering';
  if (workspaceName === 'payments-ops') return 'Payments Ops';
  if (typeof workspaceName === 'string' && /^ws-[0-9a-f]{6,}$/i.test(workspaceName)) {
    const first = typeof fullName === 'string' ? fullName.trim().split(/\s+/)[0] : '';
    if (first) {
      return `${first}'s Workspace`;
    }
    return 'Personal Workspace';
  }
  return workspaceName;
}

export function scopesForRole(role) {
  if (role === 'reviewer') {
    return ['public', 'internal', 'restricted'];
  }
  return ['public', 'internal'];
}

function generatePersonalWorkspaceName(userId, attempt = 0) {
  if (attempt === 0 && typeof userId === 'string') {
    const shortId = userId.replace(/-/g, '').slice(0, 8).toLowerCase();
    if (shortId.length === 8) {
      return `ws-${shortId}`;
    }
  }
  return `ws-${crypto.randomBytes(4).toString('hex')}`;
}

function mapUserRow(row) {
  return {
    id: row.id,
    email: row.email,
    full_name: row.full_name ?? null,
    avatar_url: row.avatar_url ?? null,
    auth_provider: row.auth_provider ?? null,
    default_workspace_id: row.default_workspace_id ?? null,
    created_at: row.created_at,
    last_login_at: row.last_login_at,
  };
}

function mapWorkspaceRow(row, fullName = null) {
  return {
    id: row.id,
    name: row.name,
    display_name: formatWorkspaceDisplayName(row.name, fullName),
    role: row.role,
    created_at: row.created_at,
  };
}

/**
 * Idempotently upserts a verified Supabase user and guarantees they have
 * at least one isolated personal workspace (role: 'reviewer').
 * Uses a transaction-scoped advisory lock per user ID so concurrent
 * OAuth/StrictMode bootstrap calls never provision duplicate workspaces.
 */
export async function provisionOrUpdateUser(supabaseUser, { runInTransaction = withTransaction } = {}) {
  return runInTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [supabaseUser.id]);

    let userResult;
    try {
      userResult = await client.query(
        `INSERT INTO users (id, email, full_name, avatar_url, auth_provider, last_login_at)
         VALUES ($1::uuid, $2, $3, $4, $5, NOW())
         ON CONFLICT (id) DO UPDATE
           SET email         = EXCLUDED.email,
               full_name     = COALESCE(EXCLUDED.full_name, users.full_name),
               avatar_url    = COALESCE(EXCLUDED.avatar_url, users.avatar_url),
               auth_provider = COALESCE(EXCLUDED.auth_provider, users.auth_provider),
               last_login_at = NOW()
         RETURNING id, email, full_name, avatar_url, auth_provider, default_workspace_id, created_at, last_login_at`,
        [
          supabaseUser.id,
          supabaseUser.email,
          supabaseUser.fullName ?? null,
          supabaseUser.avatarUrl ?? null,
          supabaseUser.authProvider ?? 'email',
        ]
      );
    } catch (err) {
      if (err?.code === '23505') {
        throw new AppError(
          409,
          'EMAIL_ALREADY_LINKED',
          'An account with this email is already linked to a different login identity.'
        );
      }
      throw err;
    }

    let userRow = userResult.rows[0];

    const membershipResult = await client.query(
      `SELECT w.id, w.name, w.created_at, wm.role
         FROM workspace_members wm
         JOIN workspaces w ON w.id = wm.workspace_id
        WHERE wm.user_id = $1::uuid
        ORDER BY wm.created_at ASC, w.created_at ASC`,
      [userRow.id]
    );

    let workspaces = membershipResult.rows;

    if (workspaces.length === 0) {
      let createdWorkspace = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const wsName = generatePersonalWorkspaceName(userRow.id, attempt);
        const insertWs = await client.query(
          `INSERT INTO workspaces (name)
           VALUES ($1)
           ON CONFLICT (name) DO NOTHING
           RETURNING id, name, created_at`,
          [wsName]
        );
        if (insertWs.rowCount > 0) {
          createdWorkspace = insertWs.rows[0];
          break;
        }
      }

      if (!createdWorkspace) {
        throw new AppError(500, 'WORKSPACE_PROVISION_FAILED', 'Unable to provision a unique personal workspace.');
      }

      await client.query(
        `INSERT INTO workspace_members (workspace_id, user_id, role)
         VALUES ($1::uuid, $2::uuid, 'reviewer')
         ON CONFLICT (workspace_id, user_id) DO NOTHING`,
        [createdWorkspace.id, userRow.id]
      );

      const updatedUser = await client.query(
        `UPDATE users
            SET default_workspace_id = $1::uuid
          WHERE id = $2::uuid
          RETURNING id, email, full_name, avatar_url, auth_provider, default_workspace_id, created_at, last_login_at`,
        [createdWorkspace.id, userRow.id]
      );
      userRow = updatedUser.rows[0];
      workspaces = [{ ...createdWorkspace, role: 'reviewer' }];
    } else {
      const hasDefaultMembership =
        userRow.default_workspace_id &&
        workspaces.some((ws) => ws.id === userRow.default_workspace_id);

      if (!hasDefaultMembership) {
        const updatedUser = await client.query(
          `UPDATE users
              SET default_workspace_id = $1::uuid
            WHERE id = $2::uuid
            RETURNING id, email, full_name, avatar_url, auth_provider, default_workspace_id, created_at, last_login_at`,
          [workspaces[0].id, userRow.id]
        );
        userRow = updatedUser.rows[0];
      }
    }

    const mappedUser = mapUserRow(userRow);
    const mappedWorkspaces = workspaces.map((row) => mapWorkspaceRow(row, mappedUser.full_name));

    return {
      user: mappedUser,
      workspaces: mappedWorkspaces,
      active_workspace_id: mappedUser.default_workspace_id || mappedWorkspaces[0]?.id || null,
    };
  });
}

/**
 * Fetches an already-provisioned user and their workspace memberships.
 */
export async function getUserProfile(userId, { query = queryWithTimeout } = {}) {
  const userResult = await query(
    `SELECT id, email, full_name, avatar_url, auth_provider, default_workspace_id, created_at, last_login_at
       FROM users
      WHERE id = $1::uuid
      LIMIT 1`,
    [userId]
  );

  if (userResult.rowCount === 0) {
    throw new AppError(
      404,
      'USER_NOT_PROVISIONED',
      'User profile has not been provisioned yet. Call POST /api/v1/auth/bootstrap first.'
    );
  }

  const userRow = userResult.rows[0];
  const membershipResult = await query(
    `SELECT w.id, w.name, w.created_at, wm.role
       FROM workspace_members wm
       JOIN workspaces w ON w.id = wm.workspace_id
      WHERE wm.user_id = $1::uuid
      ORDER BY wm.created_at ASC, w.created_at ASC`,
    [userRow.id]
  );

  const mappedUser = mapUserRow(userRow);
  const mappedWorkspaces = membershipResult.rows.map((row) =>
    mapWorkspaceRow(row, mappedUser.full_name)
  );
  const defaultMatches = mappedWorkspaces.some((ws) => ws.id === mappedUser.default_workspace_id);

  return {
    user: mappedUser,
    workspaces: mappedWorkspaces,
    active_workspace_id: defaultMatches
      ? mappedUser.default_workspace_id
      : mappedWorkspaces[0]?.id || null,
  };
}

/**
 * Resolves a Supabase user's active workspace and role from workspace_members.
 */
export async function resolveUserWorkspace(dbPool, userId, requestedWorkspaceId = null) {
  if (requestedWorkspaceId !== null && requestedWorkspaceId !== undefined && requestedWorkspaceId !== '') {
    const targetId = String(requestedWorkspaceId).trim();
    if (!isValidUuid(targetId)) {
      throw new AppError(400, 'INVALID_IDENTIFIER', 'Invalid workspace identifier.');
    }

    const memberRes = await dbPool.query(
      `SELECT wm.workspace_id, wm.role
         FROM workspace_members wm
        WHERE wm.user_id = $1::uuid
          AND wm.workspace_id = $2::uuid
        LIMIT 1`,
      [userId, targetId]
    );

    if (memberRes.rowCount === 0) {
      throw new AppError(
        403,
        'WORKSPACE_FORBIDDEN',
        'You are not authorized to access the requested workspace.'
      );
    }

    const row = memberRes.rows[0];
    return {
      workspaceId: row.workspace_id,
      role: row.role,
      allowedScopes: scopesForRole(row.role),
    };
  }

  const defaultRes = await dbPool.query(
    `SELECT wm.workspace_id, wm.role
       FROM workspace_members wm
       LEFT JOIN users u ON u.id = wm.user_id
      WHERE wm.user_id = $1::uuid
      ORDER BY (wm.workspace_id = u.default_workspace_id) DESC NULLS LAST,
               wm.created_at ASC
      LIMIT 1`,
    [userId]
  );

  if (defaultRes.rowCount === 0) {
    throw new AppError(
      403,
      'WORKSPACE_NOT_PROVISIONED',
      'No workspace is provisioned for this account. Call POST /api/v1/auth/bootstrap first.'
    );
  }

  const row = defaultRes.rows[0];
  return {
    workspaceId: row.workspace_id,
    role: row.role,
    allowedScopes: scopesForRole(row.role),
  };
}
