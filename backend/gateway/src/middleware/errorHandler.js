import { ZodError } from 'zod';
import { pool } from '../config/db.js';
import { redactSensitiveText } from './requestLogger.js';

export class AppError extends Error {
  constructor(statusCode, code, message, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

const PG_ERROR_MAP = {
  '22P02': { status: 400, code: 'INVALID_IDENTIFIER', message: 'Invalid identifier or value syntax.' },
  '23505': { status: 409, code: 'RESOURCE_CONFLICT', message: 'A record with the same unique key already exists.' },
  '23503': { status: 400, code: 'INVALID_REFERENCE', message: 'Referenced resource does not exist.' },
  '23514': { status: 422, code: 'CONSTRAINT_VIOLATION', message: 'Request violates a domain constraint.' },
  '57014': { status: 504, code: 'DB_TIMEOUT', message: 'Database query exceeded the 2500ms timeout budget.' },
};

function normalizeError(err) {
  if (err instanceof AppError) {
    return {
      statusCode: err.statusCode,
      code: err.code,
      message: redactSensitiveText(err.message),
      details: err.details,
    };
  }

  if (err instanceof ZodError) {
    return {
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed.',
      details: err.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    };
  }

  // Multer upload errors
  if (err?.name === 'MulterError') {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return {
        statusCode: 413,
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Uploaded file exceeds the 10 MB maximum size limit.',
      };
    }
    return {
      statusCode: 400,
      code: 'UPLOAD_ERROR',
      message: 'Invalid multipart file upload request.',
    };
  }

  // Express JSON body syntax or payload size errors
  if (err?.type === 'entity.parse.failed') {
    return {
      statusCode: 400,
      code: 'INVALID_JSON',
      message: 'Malformed JSON request body.',
    };
  }
  if (err?.type === 'entity.too.large') {
    return {
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request payload exceeds the maximum allowed size.',
    };
  }

  // Mapped PostgreSQL errors (never leak raw SQL or internal schema strings)
  if (err?.code && PG_ERROR_MAP[err.code]) {
    const mapped = PG_ERROR_MAP[err.code];
    return {
      statusCode: mapped.status,
      code: mapped.code,
      message: mapped.message,
    };
  }

  // Explicit HTTP errors (e.g., CORS origin rejection)
  if (typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
    return {
      statusCode: err.statusCode,
      code: err.code ?? 'BAD_REQUEST',
      message: redactSensitiveText(err.message || 'Request rejected.'),
    };
  }

  return {
    statusCode: 500,
    code: 'INTERNAL_ERROR',
    message: 'An unexpected internal error occurred.',
  };
}

/**
 * Best-effort persistence of request/query failures to query_traces.
 * Never throws or leaks secrets, ensuring a DB outage cannot crash errorHandler.
 */
async function persistFailureTrace(req, normalized) {
  if (!req?.auth?.workspaceId) return;
  if (req.tracePersisted) return;

  const isTimeout = normalized.statusCode === 504 || normalized.code === 'DB_TIMEOUT';
  const traceStatus = isTimeout ? 'timeout' : 'insufficient_evidence';
  const queryText = redactSensitiveText(
    typeof req.body?.query === 'string'
      ? req.body.query.slice(0, 1000)
      : `${req.method} ${req.originalUrl?.split('?')[0] ?? '/'}`
  );

  try {
    const result = await pool.query(
      `INSERT INTO query_traces (
          request_id,
          workspace_id,
          query_text,
          tier,
          steps_json,
          citations_valid,
          verification_verdict,
          latency_ms,
          status,
          error_code
        )
        VALUES ($1, $2, $3, 'TIER_0_DIRECT', $4::jsonb, FALSE, $5, 0, $6, $7)
        RETURNING trace_id`,
      [
        req.requestId ?? null,
        req.auth.workspaceId,
        queryText,
        JSON.stringify([
          {
            event: 'error',
            code: normalized.code,
            status_code: normalized.statusCode,
            request_id: req.requestId ?? null,
          },
        ]),
        normalized.code,
        traceStatus,
        normalized.code,
      ]
    );
    if (result.rows[0]?.trace_id) {
      req.traceId = result.rows[0].trace_id;
    }
  } catch {
    // Best-effort only: do not mask the original HTTP response on DB failure.
  }
}

export function notFoundHandler(req, res) {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: 'Requested endpoint does not exist.',
      request_id: req.requestId ?? null,
    },
  });
}

export async function errorHandler(err, req, res, next) {
  const normalized = normalizeError(err);

  if (normalized.statusCode >= 500 || req.originalUrl?.includes('/api/v1/query')) {
    await persistFailureTrace(req, normalized);
  }

  process.stderr.write(
    `${JSON.stringify({
      level: normalized.statusCode >= 500 ? 'error' : 'warn',
      event: 'http_error',
      timestamp: new Date().toISOString(),
      request_id: req.requestId ?? null,
      job_id: req.jobId ?? null,
      trace_id: req.traceId ?? null,
      code: normalized.code,
      status: normalized.statusCode,
    })}\n`
  );

  if (res.headersSent) {
    return next(err);
  }

  const payload = {
    error: {
      code: normalized.code,
      message: normalized.message,
      request_id: req.requestId ?? null,
    },
  };
  if (normalized.details !== undefined) {
    payload.error.details = normalized.details;
  }
  if (req.traceId) {
    payload.error.trace_id = req.traceId;
  }

  return res.status(normalized.statusCode).json(payload);
}
