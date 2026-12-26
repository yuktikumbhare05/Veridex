import { createHash } from 'node:crypto';
import { queryWithTimeout, withTransaction } from '../config/db.js';

export function computeContentHash(content) {
  return createHash('sha256').update(String(content ?? ''), 'utf8').digest('hex');
}

/**
 * Idempotent document + ingestion job creation inside a single transaction.
 * - Identical (workspace_id, source_uri, content_hash) returns existing doc/job without duplicating.
 * - Updated content for an existing source_uri increments `version` and flags prior chunks `is_active = FALSE`
 *   (Red-Line #2: zero zombie chunks).
 */
export async function createOrReuseIngestionJob({
  workspaceId,
  sourceUri,
  title = null,
  contentType = 'text/markdown',
  rawContent,
  accessScope = 'internal',
  eventTimestamp = null,
  metadata = {},
}) {
  const contentHash = computeContentHash(rawContent);

  return withTransaction(async (client) => {
    const existingExact = await client.query(
      `SELECT d.id AS document_id, d.version, d.status, d.content_hash,
              j.job_id, j.status AS job_status, j.stage
       FROM documents d
       LEFT JOIN LATERAL (
         SELECT job_id, status, stage
         FROM ingestion_jobs
         WHERE document_id = d.id AND workspace_id = $1
         ORDER BY started_at DESC NULLS LAST, job_id DESC
         LIMIT 1
       ) j ON TRUE
       WHERE d.workspace_id = $1
         AND d.source_uri = $2
         AND d.content_hash = $3
         AND d.status <> 'DELETED'
       ORDER BY d.version DESC
       LIMIT 1`,
      [workspaceId, sourceUri, contentHash]
    );

    if (existingExact.rows.length > 0 && existingExact.rows[0].job_id) {
      const row = existingExact.rows[0];
      return {
        reused: true,
        documentId: row.document_id,
        jobId: row.job_id,
        version: row.version,
        contentHash: row.content_hash,
        status: row.job_status || row.status,
        stage: row.stage || 'PENDING',
      };
    }

    const versionRes = await client.query(
      `SELECT COALESCE(MAX(version), 0) AS max_version
       FROM documents
       WHERE workspace_id = $1 AND source_uri = $2`,
      [workspaceId, sourceUri]
    );
    const nextVersion = Number(versionRes.rows[0].max_version) + 1;

    // Deactivate prior active chunks for this source_uri before inserting the new version.
    if (nextVersion > 1) {
      await client.query(
        `UPDATE chunks c
         SET is_active = FALSE
         FROM documents d
         WHERE c.document_id = d.id
           AND d.workspace_id = $1
           AND d.source_uri = $2
           AND c.is_active = TRUE`,
        [workspaceId, sourceUri]
      );
    }

    const docRes = await client.query(
      `INSERT INTO documents (
         workspace_id, source_uri, title, version, content_hash,
         event_timestamp, access_scope, status, metadata_json
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8::jsonb)
       RETURNING id, version, status, content_hash`,
      [
        workspaceId,
        sourceUri,
        title,
        nextVersion,
        contentHash,
        eventTimestamp,
        accessScope,
        JSON.stringify({ ...metadata, content_type: contentType }),
      ]
    );

    const doc = docRes.rows[0];
    const jobRes = await client.query(
      `INSERT INTO ingestion_jobs (
         workspace_id, document_id, status, stage, attempts, max_attempts
       )
       VALUES ($1, $2, 'PENDING', 'PENDING', 0, 3)
       RETURNING job_id, status, stage`,
      [workspaceId, doc.id]
    );

    const job = jobRes.rows[0];
    return {
      reused: false,
      documentId: doc.id,
      jobId: job.job_id,
      version: doc.version,
      contentHash: doc.content_hash,
      status: job.status,
      stage: job.stage,
    };
  });
}

export async function getIngestionJob({ workspaceId, jobId }) {
  const res = await queryWithTimeout(
    `SELECT j.job_id, j.workspace_id, j.document_id, j.status, j.stage,
            j.attempts, j.max_attempts, j.error_code, j.last_error,
            j.locked_at, j.started_at, j.completed_at,
            d.source_uri, d.title, d.content_hash, d.version, d.access_scope
     FROM ingestion_jobs j
     JOIN documents d ON d.id = j.document_id AND d.workspace_id = j.workspace_id
     WHERE j.job_id = $1 AND j.workspace_id = $2`,
    [jobId, workspaceId]
  );
  return res.rows[0] ?? null;
}

export async function resetDeadLetterJobForRetry({ workspaceId, jobId }) {
  return withTransaction(async (client) => {
    const existing = await client.query(
      `SELECT job_id, document_id, status, stage, attempts, max_attempts
       FROM ingestion_jobs
       WHERE job_id = $1 AND workspace_id = $2
       FOR UPDATE`,
      [jobId, workspaceId]
    );
    if (existing.rows.length === 0) return { notFound: true };

    const job = existing.rows[0];
    if (!['DEAD_LETTER', 'FAILED'].includes(job.status) && job.stage !== 'DEAD_LETTER') {
      return { conflict: true, job };
    }

    const resumeStage = job.stage && job.stage !== 'DEAD_LETTER' ? job.stage : 'PENDING';
    const updated = await client.query(
      `UPDATE ingestion_jobs
       SET status = 'PENDING',
           stage = $3,
           attempts = 0,
           error_code = NULL,
           last_error = NULL,
           locked_at = NULL,
           completed_at = NULL
       WHERE job_id = $1 AND workspace_id = $2
       RETURNING job_id, document_id, status, stage, attempts, max_attempts`,
      [jobId, workspaceId, resumeStage]
    );

    await client.query(
      `UPDATE documents
       SET status = 'PENDING'
       WHERE id = $1 AND workspace_id = $2`,
      [job.document_id, workspaceId]
    );

    return { job: updated.rows[0] };
  });
}

export async function listDocuments({
  workspaceId,
  allowedScopes,
  status = null,
  limit = 50,
  offset = 0,
}) {
  const boundedLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
  const boundedOffset = Math.max(0, Number(offset) || 0);

  const params = [workspaceId, allowedScopes];
  const conditions = ['d.workspace_id = $1', 'd.access_scope = ANY($2::text[])'];

  if (status) {
    params.push(status);
    conditions.push(`d.status = $${params.length}`);
  } else {
    conditions.push(`d.status <> 'DELETED'`);
  }

  params.push(boundedLimit, boundedOffset);
  const limitParam = `$${params.length - 1}`;
  const offsetParam = `$${params.length}`;

  const res = await queryWithTimeout(
    `SELECT d.id, d.workspace_id, d.source_uri, d.title, d.version, d.content_hash,
            d.event_timestamp, d.access_scope, d.status, d.ingested_at,
            COUNT(c.id) FILTER (WHERE c.is_active = TRUE)::int AS active_chunk_count
     FROM documents d
     LEFT JOIN chunks c ON c.document_id = d.id AND c.workspace_id = d.workspace_id
     WHERE ${conditions.join(' AND ')}
     GROUP BY d.id
     ORDER BY d.ingested_at DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    params
  );

  return res.rows;
}

/**
 * Soft-delete tombstone: marks document status = 'DELETED' and sets all its chunks is_active = FALSE.
 */
export async function softDeleteDocument({ workspaceId, documentId }) {
  return withTransaction(async (client) => {
    const docRes = await client.query(
      `UPDATE documents
       SET status = 'DELETED'
       WHERE id = $1 AND workspace_id = $2 AND status <> 'DELETED'
       RETURNING id, source_uri, version, status`,
      [documentId, workspaceId]
    );
    if (docRes.rows.length === 0) return null;

    const chunkRes = await client.query(
      `UPDATE chunks
       SET is_active = FALSE
       WHERE document_id = $1 AND workspace_id = $2 AND is_active = TRUE`,
      [documentId, workspaceId]
    );

    return {
      ...docRes.rows[0],
      deactivated_chunks: chunkRes.rowCount ?? 0,
    };
  });
}
