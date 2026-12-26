import { AppError } from '../middleware/errorHandler.js';
import {
  getChunkWithNeighbors,
  getConflicts as fetchConflicts,
  verifyEdge,
  createHumanFact,
} from '../services/retrieval.service.js';

/**
 * GET /api/v1/chunks/:chunkId
 * Returns sanitized chunk text, document metadata, and +/-1 active neighbor previews.
 */
export async function getChunk(req, res, next) {
  try {
    const chunk = await getChunkWithNeighbors({
      workspaceId: req.auth.workspaceId,
      allowedScopes: req.auth.allowedScopes,
      chunkId: req.params.chunkId,
    });

    if (!chunk) {
      return next(new AppError(404, 'CHUNK_NOT_FOUND', 'Chunk not found or not accessible in workspace.'));
    }

    return res.status(200).json({
      chunk_id: chunk.chunk_id,
      document_id: chunk.document_id,
      source_uri: chunk.source_uri,
      title: chunk.title,
      version: chunk.version,
      access_scope: chunk.access_scope,
      event_timestamp: chunk.event_timestamp,
      document_status: chunk.document_status,
      chunk_index: chunk.chunk_index,
      content: chunk.content,
      is_active: chunk.is_active,
      metadata_json: chunk.metadata_json,
      created_at: chunk.created_at,
      neighbors: {
        prev: chunk.prev_chunk_id
          ? {
              chunk_id: chunk.prev_chunk_id,
              chunk_index: chunk.prev_chunk_index,
              content: chunk.prev_content,
            }
          : null,
        next: chunk.next_chunk_id
          ? {
              chunk_id: chunk.next_chunk_id,
              chunk_index: chunk.next_chunk_index,
              content: chunk.next_content,
            }
          : null,
      },
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /api/v1/conflicts
 * Surfaces contradicting active SINGLE-cardinality pairs and SUPERSEDES overrides.
 */
export async function getConflicts(req, res, next) {
  try {
    const asOf = req.query.as_of ?? new Date().toISOString();
    const conflicts = await fetchConflicts({
      workspaceId: req.auth.workspaceId,
      asOf,
    });

    return res.status(200).json({
      workspace_id: req.auth.workspaceId,
      as_of: asOf,
      count: conflicts.length,
      conflicts,
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * PATCH /api/v1/edges/:edgeId (reviewer role required)
 * Human-in-the-loop edge invalidation or verification.
 */
export async function patchEdge(req, res, next) {
  try {
    const updated = await verifyEdge({
      workspaceId: req.auth.workspaceId,
      edgeId: req.params.edgeId,
      action: req.body.action,
      reason: req.body.reason,
    });

    if (!updated) {
      return next(new AppError(404, 'EDGE_NOT_FOUND', 'Edge not found in workspace.'));
    }

    return res.status(200).json({
      action: req.body.action,
      edge: updated,
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /api/v1/facts
 * Inserts a human-verified fact edge (`evidence_chunk_id = NULL`, `source_kind = 'HUMAN_VERIFIED'`).
 */
export async function createFact(req, res, next) {
  try {
    const edge = await createHumanFact({
      workspaceId: req.auth.workspaceId,
      sourceEntityId: req.body.source_entity_id,
      targetEntityId: req.body.target_entity_id,
      relationType: req.body.relation_type,
      validFrom: req.body.valid_from,
      temporalConfidence: req.body.temporal_confidence,
      rationale: req.body.reason ?? null,
    });

    return res.status(201).json({ edge });
  } catch (err) {
    return next(err);
  }
}
