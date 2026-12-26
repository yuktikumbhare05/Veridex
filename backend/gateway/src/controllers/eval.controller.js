import { queryWithTimeout } from '../config/db.js';
import { workerClient } from '../services/workerClient.js';

/**
 * POST /api/v1/eval/run
 */
export async function runEval(req, res, next) {
  try {
    const workspaceId = req.auth.workspaceId;
    const { dataset_name } = req.body;

    const workerRes = await workerClient.replayEval({
      workspace_id: workspaceId,
      dataset_name,
      request_id: req.requestId,
    });

    const insertRes = await queryWithTimeout(
      `INSERT INTO evaluation_runs (id, workspace_id, dataset_name, status)
       VALUES ($1::uuid, $2::uuid, $3, $4)
       ON CONFLICT (id) DO NOTHING
       RETURNING id, workspace_id, dataset_name, status, metrics_json, created_at, completed_at`,
      [workerRes.run_id, workspaceId, dataset_name, workerRes.status || 'PENDING']
    );

    return res.status(202).json(
      insertRes.rows[0] ?? {
        id: workerRes.run_id,
        workspace_id: workspaceId,
        dataset_name,
        status: workerRes.status || 'PENDING',
        started_at: workerRes.started_at ?? new Date().toISOString(),
      }
    );
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /api/v1/eval/runs
 */
export async function listEvalRuns(req, res, next) {
  try {
    const result = await queryWithTimeout(
      `SELECT id, workspace_id, dataset_name, status, metrics_json,
              error_code, created_at, completed_at
       FROM evaluation_runs
       WHERE workspace_id = $1::uuid
       ORDER BY created_at DESC
       LIMIT 50`,
      [req.auth.workspaceId]
    );
    return res.status(200).json({ runs: result.rows });
  } catch (err) {
    return next(err);
  }
}
