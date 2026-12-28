import { queryWithTimeout } from '../config/db.js';
import { AppError } from '../middleware/errorHandler.js';
import { workerClient } from '../services/workerClient.js';

/**
 * GET /api/v1/workspaces
 * Returns the workspace scoped to the authenticated API key.
 */
export async function listWorkspaces(req, res, next) {
  workerClient.wakeWorker?.();
  try {
    const result = await queryWithTimeout(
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
 */
export async function createWorkspace(req, res, next) {
  try {
    const { name } = req.body;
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
