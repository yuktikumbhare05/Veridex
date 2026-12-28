import { pool } from '../config/db.js';
import { workerClient } from '../services/workerClient.js';

/**
 * GET /api/v1/health
 * Reports PostgreSQL, Worker, and LLM dependency health with zero secrets.
 */
export async function getHealth(_req, res) {
  workerClient.wakeWorker?.();
  let dbStatus = 'ok';
  let workerStatus = 'ok';
  let llmStatus = 'ok';
  let queueDepth = 0;

  try {
    await pool.query('SELECT 1');
  } catch {
    dbStatus = 'error';
  }

  try {
    const workerHealth = await workerClient.getHealth({ timeoutMs: 3000 });
    workerStatus = workerHealth?.worker ?? workerHealth?.status ?? 'ok';
    llmStatus = workerHealth?.llm ?? 'ok';
    if (typeof workerHealth?.queue_depth === 'number') {
      queueDepth = workerHealth.queue_depth;
    }
  } catch {
    workerStatus = 'degraded';
    llmStatus = 'unavailable';
  }

  const overall =
    dbStatus === 'error'
      ? 'error'
      : workerStatus !== 'ok' || llmStatus !== 'ok'
        ? 'degraded'
        : 'ok';

  const statusCode = dbStatus === 'error' ? 503 : 200;

  return res.status(statusCode).json({
    status: overall,
    gateway: 'ok',
    database: dbStatus,
    worker: workerStatus,
    llm: llmStatus,
    queue_depth: queueDepth,
    uptime_seconds: Math.round(process.uptime()),
  });
}
