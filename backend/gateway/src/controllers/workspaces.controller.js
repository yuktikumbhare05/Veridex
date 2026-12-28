import { queryWithTimeout, withTransaction } from '../config/db.js';
import { AppError } from '../middleware/errorHandler.js';
import { workerClient } from '../services/workerClient.js';

/**
 * GET /api/v1/workspaces
 * Returns workspaces scoped to the authenticated API key or Supabase user.
 */
export async function listWorkspaces(req, res, next) {
  workerClient.wakeWorker?.();
  try {
    const result = req.auth.userId
      ? await queryWithTimeout(
          `SELECT w.id, w.name, w.created_at, wm.role
           FROM workspaces w
           INNER JOIN workspace_members wm ON wm.workspace_id = w.id
           WHERE wm.user_id = $1::uuid
           ORDER BY wm.created_at ASC, w.created_at DESC`,
          [req.auth.userId]
        )
      : await queryWithTimeout(
          `SELECT id, name, created_at
           FROM workspaces
           WHERE id = $1
           ORDER BY created_at DESC`,
          [req.auth.workspaceId]
        );
    return res.status(200).json({ workspaces: result.rows });
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /api/v1/workspaces
 * Creates a new isolated workspace (returns 409 on duplicate name).
 * Links authenticated Supabase users as 'reviewer' members automatically.
 */
export async function createWorkspace(req, res, next) {
  try {
    const { name } = req.body;
    if (req.auth.userId) {
      const created = await withTransaction(async (client) => {
        const result = await client.query(
          `INSERT INTO workspaces (name)
           VALUES ($1)
           RETURNING id, name, created_at`,
          [name]
        );
        const workspace = result.rows[0];
        await client.query(
          `INSERT INTO workspace_members (workspace_id, user_id, role)
           VALUES ($1::uuid, $2::uuid, 'reviewer')
           ON CONFLICT (workspace_id, user_id) DO NOTHING`,
          [workspace.id, req.auth.userId]
        );
        return { ...workspace, role: 'reviewer' };
      });
      return res.status(201).json(created);
    }

    const result = await queryWithTimeout(
      `INSERT INTO workspaces (name)
       VALUES ($1)
       RETURNING id, name, created_at`,
      [name]
    );
    return res.status(201).json(result.rows[0]);
  } catch (err) {
    if (err?.code === '23505') {
      return next(new AppError(409, 'WORKSPACE_EXISTS', 'A workspace with this name already exists.'));
    }
    return next(err);
  }
}
