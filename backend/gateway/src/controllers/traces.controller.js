import { queryWithTimeout } from '../config/db.js';
import { AppError } from '../middleware/errorHandler.js';

/**
 * GET /api/v1/traces
 */
export async function listTraces(req, res, next) {
  try {
    const params = [req.auth.workspaceId];
    const conditions = ['workspace_id = $1'];

    if (req.query.status) {
      params.push(req.query.status);
      conditions.push(`status = $${params.length}`);
    }

    const limit = Math.max(1, Math.min(Number(req.query.limit) || 50, 100));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    params.push(limit, offset);

    const result = await queryWithTimeout(
      `SELECT trace_id, request_id, workspace_id, case_id, query_text,
              tier, escalated_from_tier, citations_valid, verification_verdict,
              prompt_version, model_name, token_usage, latency_ms, status,
              error_code, created_at
       FROM query_traces
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return res.status(200).json({ traces: result.rows });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /api/v1/traces/:traceId
 */
export async function getTraceById(req, res, next) {
  try {
    const result = await queryWithTimeout(
      `SELECT trace_id, request_id, workspace_id, case_id, query_text,
              tier, escalated_from_tier, steps_json, citations_valid,
              verification_verdict, prompt_version, model_name, token_usage,
              latency_ms, status, error_code, created_at
       FROM query_traces
       WHERE trace_id = $1::uuid AND workspace_id = $2::uuid`,
      [req.params.traceId, req.auth.workspaceId]
    );

    if (result.rows.length === 0) {
      return next(new AppError(404, 'TRACE_NOT_FOUND', 'Query trace not found in workspace.'));
    }

    return res.status(200).json(result.rows[0]);
  } catch (err) {
    return next(err);
  }
}
