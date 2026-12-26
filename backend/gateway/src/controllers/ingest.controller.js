import { randomUUID } from 'node:crypto';
import { AppError } from '../middleware/errorHandler.js';
import { assertScopeAllowed } from '../middleware/auth.js';
import { triageSignal } from '../services/signalTriage.service.js';
import {
  createOrReuseIngestionJob,
  getIngestionJob,
  resetDeadLetterJobForRetry,
} from '../services/documents.service.js';
import { workerClient } from '../services/workerClient.js';

function parseMetadataJson(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new AppError(400, 'INVALID_METADATA', 'metadata must be a valid JSON object string.');
  }
}

async function persistAndEnqueue(req, res, next, payload) {
  try {
    const workspaceId = req.auth.workspaceId;
    assertScopeAllowed(req, payload.accessScope);

    const record = await createOrReuseIngestionJob({
      workspaceId,
      sourceUri: payload.sourceUri,
      title: payload.title ?? null,
      contentType: payload.contentType,
      rawContent: payload.content,
      accessScope: payload.accessScope,
      eventTimestamp: payload.eventTimestamp ?? null,
      metadata: payload.metadata ?? {},
    });

    req.jobId = record.jobId;

    if (!record.reused) {
      await workerClient.enqueueIngest({
        job_id: record.jobId,
        workspace_id: workspaceId,
        document_id: record.documentId,
        source_uri: payload.sourceUri,
        title: payload.title ?? null,
        content_type: payload.contentType,
        content_hash: record.contentHash,
        access_scope: payload.accessScope,
        event_timestamp: payload.eventTimestamp ?? null,
        raw_content: payload.content,
        metadata: payload.metadata ?? {},
        request_id: req.requestId,
      });
    }

    return res.status(202).json({
      job_id: record.jobId,
      document_id: record.documentId,
      status: record.status,
      stage: record.stage,
      version: record.version,
      content_hash: record.contentHash,
      reused: record.reused,
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /api/v1/ingest (multipart file upload)
 */
export async function ingestFile(req, res, next) {
  if (!req.file) {
    return next(new AppError(400, 'MISSING_FILE', 'Multipart field "file" is required.'));
  }

  const ext = req.file.originalname.split('.').pop()?.toLowerCase();
  const contentTypeMap = {
    md: 'text/markdown',
    txt: 'text/plain',
    json: 'application/json',
    pdf: 'application/pdf',
  };
  const isBinaryPdf = ext === 'pdf' || req.file.mimetype === 'application/pdf';

  let contentForWorker;
  let collapsedLines = 0;
  if (isBinaryPdf) {
    contentForWorker = req.file.buffer.toString('base64');
  } else {
    const rawContent = req.file.buffer.toString('utf8');
    const triage = triageSignal(rawContent);
    if (triage.dropped) {
      return res.status(200).json({
        dropped: true,
        reason: triage.reason,
        original_chars: triage.originalChars,
        cleaned_chars: triage.cleanedChars,
        collapsed_lines: triage.collapsedLines,
      });
    }
    contentForWorker = triage.cleanedText;
    collapsedLines = triage.collapsedLines;
  }

  let metadata;
  try {
    metadata = parseMetadataJson(req.body?.metadata);
  } catch (err) {
    return next(err);
  }

  return persistAndEnqueue(req, res, next, {
    sourceUri: req.body?.source_uri || `upload://${req.file.originalname}`,
    title: req.body?.title || req.file.originalname,
    contentType: contentTypeMap[ext] || req.file.mimetype || 'text/plain',
    content: contentForWorker,
    accessScope: req.body?.access_scope || 'internal',
    eventTimestamp: req.body?.event_timestamp || null,
    metadata: {
      ...metadata,
      original_filename: req.file.originalname,
      collapsed_lines: collapsedLines,
    },
  });
}

/**
 * POST /api/v1/ingest/paste (Quick Paste JSON body)
 */
export async function ingestPaste(req, res, next) {
  const { source_uri, title, content, content_type, access_scope, event_timestamp, metadata } =
    req.body;

  const triage = triageSignal(content);
  if (triage.dropped) {
    return res.status(200).json({
      dropped: true,
      reason: triage.reason,
      original_chars: triage.originalChars,
      cleaned_chars: triage.cleanedChars,
      collapsed_lines: triage.collapsedLines,
    });
  }

  return persistAndEnqueue(req, res, next, {
    sourceUri: source_uri || `paste://${randomUUID()}`,
    title: title ?? 'Quick Paste Note',
    contentType: content_type || 'text/markdown',
    content: triage.cleanedText,
    accessScope: access_scope || 'internal',
    eventTimestamp: event_timestamp ?? null,
    metadata: {
      ...(metadata ?? {}),
      ingest_mode: 'paste',
      collapsed_lines: triage.collapsedLines,
    },
  });
}

/**
 * POST /api/v1/ingest/webhook (runs Red-Line #6 Signal Triage before DB persistence)
 */
export async function ingestWebhook(req, res, next) {
  const { source, event_id, source_uri, title, payload, access_scope, event_timestamp, metadata } =
    req.body;

  const triage = triageSignal(payload);
  if (triage.dropped) {
    return res.status(200).json({
      dropped: true,
      reason: triage.reason,
      source,
      event_id: event_id ?? null,
      original_chars: triage.originalChars,
      cleaned_chars: triage.cleanedChars,
      collapsed_lines: triage.collapsedLines,
    });
  }

  return persistAndEnqueue(req, res, next, {
    sourceUri: source_uri || `webhook://${source}/${event_id || randomUUID()}`,
    title: title ?? `Webhook event from ${source}`,
    contentType: 'text/plain',
    content: triage.cleanedText,
    accessScope: access_scope || 'internal',
    eventTimestamp: event_timestamp ?? null,
    metadata: {
      ...(metadata ?? {}),
      ingest_mode: 'webhook',
      webhook_source: source,
      webhook_event_id: event_id ?? null,
      collapsed_lines: triage.collapsedLines,
    },
  });
}

/**
 * GET /api/v1/ingest/:jobId
 */
export async function getJobStatus(req, res, next) {
  try {
    const job = await getIngestionJob({
      workspaceId: req.auth.workspaceId,
      jobId: req.params.jobId,
    });
    if (!job) {
      return next(new AppError(404, 'JOB_NOT_FOUND', 'Ingestion job not found in workspace.'));
    }
    req.jobId = job.job_id;
    return res.status(200).json(job);
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /api/v1/ingest/:jobId/retry
 */
export async function retryJob(req, res, next) {
  try {
    const workspaceId = req.auth.workspaceId;
    const { jobId } = req.params;

    const reset = await resetDeadLetterJobForRetry({ workspaceId, jobId });
    if (reset.notFound) {
      return next(new AppError(404, 'JOB_NOT_FOUND', 'Ingestion job not found in workspace.'));
    }
    if (reset.conflict) {
      return next(
        new AppError(
          409,
          'JOB_NOT_RETRYABLE',
          `Job in status '${reset.job.status}' (stage '${reset.job.stage}') cannot be retried.`
        )
      );
    }

    req.jobId = jobId;
    await workerClient.retryIngest(jobId, {
      workspace_id: workspaceId,
      request_id: req.requestId,
    });

    return res.status(202).json({
      job_id: reset.job.job_id,
      document_id: reset.job.document_id,
      status: reset.job.status,
      stage: reset.job.stage,
      attempts: reset.job.attempts,
    });
  } catch (err) {
    return next(err);
  }
}
