import { getTelemetryStats } from '../services/retrieval.service.js';

/**
 * GET /api/v1/stats/telemetry
 * Returns workspace-scoped queue depth, DEAD_LETTER count, tier distribution,
 * and estimated token savings (zero secrets).
 */
export async function getTelemetry(req, res, next) {
  try {
    const stats = await getTelemetryStats({
      workspaceId: req.auth.workspaceId,
    });

    return res.status(200).json(stats);
  } catch (err) {
    return next(err);
  }
}
