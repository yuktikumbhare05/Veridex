import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { queryWithTimeout, withTransaction } from '../config/db.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const constants = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../contracts/constants.json'), 'utf8')
);

const DEFAULT_RRF_K = constants.retrieval?.rrf_k ?? 60;
const MAX_DEPTH = constants.graph_and_agent?.max_depth ?? 3;
const MAX_FAN_OUT = constants.graph_and_agent?.max_fan_out ?? 10;
const DB_TIMEOUT_MS = constants.timeouts_ms?.db ?? 2500;
const CARDINALITY_MAP = constants.relations?.cardinality_map ?? {
  HOSTED_ON: 'SINGLE',
  CURRENT_VERSION: 'SINGLE',
  HAS_BUDGET: 'SINGLE',
  OWNED_BY: 'SINGLE',
  DEPENDS_ON: 'MULTI',
  MODIFIED_BY: 'MULTI',
  CAUSED: 'MULTI',
  SUPERSEDES: 'OVERRIDE',
};

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.trunc(num), min), max);
}

function formatPgVector(embedding) {
  if (!embedding) return null;
  if (typeof embedding === 'string') return embedding;
  if (!Array.isArray(embedding) || embedding.length !== 768) {
    throw new Error('queryEmbedding must be an array of 768 finite numbers');
  }
  return `[${embedding.map((n) => Number(n)).join(',')}]`;
}

/**
 * Parameterized wrapper around SQL `hybrid_rrf_search` (RRF k=60, +/-1 neighbor expansion).
 */
export async function hybridSearch({
  workspaceId,
  queryText = '',
  queryEmbedding = null,
  allowedScopes,
  limit = 10,
  rrfK = DEFAULT_RRF_K,
}) {
  if (!workspaceId || !Array.isArray(allowedScopes) || allowedScopes.length === 0) {
    return [];
  }
  const boundedLimit = clampInt(limit, 10, 1, 50);
  const boundedK = Math.max(1, clampInt(rrfK, DEFAULT_RRF_K, 1, 500));
  const vecLiteral = formatPgVector(queryEmbedding);

  const res = await queryWithTimeout(
    `SELECT chunk_id, document_id, source_uri, title, access_scope, chunk_index,
            content, metadata_json, lexical_rank, vector_rank, lexical_score,
            vector_similarity, rrf_score, prev_chunk_id, prev_content,
            next_chunk_id, next_content
     FROM hybrid_rrf_search($1::uuid, $2::text, $3::vector(768), $4::text[], $5::int, $6::int)`,
    [workspaceId, queryText ?? '', vecLiteral, allowedScopes, boundedLimit, boundedK],
    DB_TIMEOUT_MS
  );
  return res.rows;
}

/**
 * Cycle-safe bounded forward bi-temporal graph traversal (depth <= 3, fan-out <= 10).
 */
export async function traverseGraph({
  workspaceId,
  startEntityId,
  asOf = null,
  maxDepth = MAX_DEPTH,
  fanOut = MAX_FAN_OUT,
}) {
  if (!workspaceId || !startEntityId) return [];
  const boundedDepth = clampInt(maxDepth, MAX_DEPTH, 1, MAX_DEPTH);
  const boundedFanOut = clampInt(fanOut, MAX_FAN_OUT, 1, MAX_FAN_OUT);

  return withTransaction(async (client) => {
    const res = await client.query(
      `SELECT depth, edge_id, source_entity_id, source_entity_name, source_entity_type,
              target_entity_id, target_entity_name, target_entity_type,
              relation_type, cardinality, valid_from, invalid_at,
              temporal_confidence, source_kind, evidence_chunk_id,
              confidence, verified_by_human, visited_path
       FROM traverse_temporal_graph($1::uuid, $2::uuid, $3::timestamptz, $4::int, $5::int)`,
      [workspaceId, startEntityId, asOf ?? new Date().toISOString(), boundedDepth, boundedFanOut]
    );
    return res.rows;
  }, DB_TIMEOUT_MS);
}

/**
 * Reverse-dependency Blast-Radius CTE (target -> source, depth <= 3, fan-out <= 10).
 */
export async function getBlastRadius({
  workspaceId,
  targetEntityId,
  asOf = null,
  maxDepth = MAX_DEPTH,
  fanOut = MAX_FAN_OUT,
}) {
  if (!workspaceId || !targetEntityId) return [];
  const boundedDepth = clampInt(maxDepth, MAX_DEPTH, 1, MAX_DEPTH);
  const boundedFanOut = clampInt(fanOut, MAX_FAN_OUT, 1, MAX_FAN_OUT);

  return withTransaction(async (client) => {
    const res = await client.query(
      `SELECT depth, edge_id, entity_id, canonical_name, entity_type,
              downstream_entity_id, relation_type, cardinality,
              valid_from, invalid_at, temporal_confidence, source_kind,
              evidence_chunk_id, confidence, verified_by_human, visited_path
       FROM compute_blast_radius($1::uuid, $2::uuid, $3::timestamptz, $4::int, $5::int)`,
      [workspaceId, targetEntityId, asOf ?? new Date().toISOString(), boundedDepth, boundedFanOut]
    );
    return res.rows;
  }, DB_TIMEOUT_MS);
}

/**
 * Active SINGLE-cardinality contradictions and SUPERSEDES override pairs.
 */
export async function getConflicts({ workspaceId, asOf = null }) {
  if (!workspaceId) return [];
  const res = await queryWithTimeout(
    `SELECT conflict_kind, relation_type, source_entity_id, source_entity_name,
            edge_a_id, edge_b_id, edge_a_target_id, edge_b_target_id,
            edge_a_target, edge_b_target, edge_a_valid_from, edge_b_valid_from,
            edge_a_invalid_at, edge_b_invalid_at, edge_a_confidence, edge_b_confidence
     FROM find_graph_conflicts($1::uuid, $2::timestamptz)`,
    [workspaceId, asOf ?? new Date().toISOString()],
    DB_TIMEOUT_MS
  );
  return res.rows;
}

/**
 * Fetch a single chunk with +/-1 active neighbor previews, enforcing workspace_id + access_scope.
 */
export async function getChunkWithNeighbors({ workspaceId, allowedScopes, chunkId }) {
  if (!workspaceId || !Array.isArray(allowedScopes) || allowedScopes.length === 0) {
    return null;
  }

  const res = await queryWithTimeout(
    `SELECT c.id AS chunk_id, c.document_id, c.chunk_index, c.content,
            c.is_active, c.metadata_json, c.created_at,
            d.source_uri, d.title, d.version, d.access_scope,
            d.event_timestamp, d.status AS document_status,
            prev_c.id AS prev_chunk_id, prev_c.chunk_index AS prev_chunk_index, prev_c.content AS prev_content,
            next_c.id AS next_chunk_id, next_c.chunk_index AS next_chunk_index, next_c.content AS next_content
     FROM chunks c
     INNER JOIN documents d
       ON d.id = c.document_id
      AND d.workspace_id = $1
     LEFT JOIN LATERAL (
       SELECT p.id, p.chunk_index, p.content
       FROM chunks p
       WHERE p.workspace_id = $1
         AND p.document_id = c.document_id
         AND p.chunk_index = c.chunk_index - 1
         AND p.is_active = TRUE
       ORDER BY p.created_at DESC
       LIMIT 1
     ) prev_c ON TRUE
     LEFT JOIN LATERAL (
       SELECT n.id, n.chunk_index, n.content
       FROM chunks n
       WHERE n.workspace_id = $1
         AND n.document_id = c.document_id
         AND n.chunk_index = c.chunk_index + 1
         AND n.is_active = TRUE
       ORDER BY n.created_at DESC
       LIMIT 1
     ) next_c ON TRUE
     WHERE c.id = $2
       AND c.workspace_id = $1
       AND d.access_scope = ANY($3::text[])`,
    [workspaceId, chunkId, allowedScopes],
    DB_TIMEOUT_MS
  );

  return res.rows[0] ?? null;
}

/**
 * Snapshot of entities and active/expired edges for Cytoscape.js graph exploration.
 */
export async function getGraphSnapshot({
  workspaceId,
  asOf = null,
  entityName = null,
  limit = 150,
}) {
  if (!workspaceId) return { nodes: [], edges: [] };
  const boundedLimit = clampInt(limit, 150, 1, 500);
  const asOfTs = asOf ?? new Date().toISOString();

  return withTransaction(async (client) => {
    const nodeParams = [workspaceId];
    let entityFilter = '';
    if (entityName && String(entityName).trim().length > 0) {
      nodeParams.push(`%${String(entityName).trim()}%`);
      entityFilter = `AND (e.canonical_name ILIKE $2 OR e.aliases_json::text ILIKE $2)`;
    }
    nodeParams.push(boundedLimit);
    const limitPlaceholder = `$${nodeParams.length}`;

    const nodesRes = await client.query(
      `SELECT e.id, e.canonical_name, e.entity_type, e.aliases_json, e.description
       FROM entities e
       WHERE e.workspace_id = $1 ${entityFilter}
       ORDER BY e.updated_at DESC, e.canonical_name ASC
       LIMIT ${limitPlaceholder}`,
      nodeParams
    );

    const nodeIds = nodesRes.rows.map((n) => n.id);
    if (nodeIds.length === 0) {
      return { nodes: [], edges: [], as_of: asOfTs };
    }

    const edgesRes = await client.query(
      `SELECT id, source_entity_id, target_entity_id, relation_type, cardinality,
              valid_from, invalid_at, recorded_at, expired_at, temporal_confidence,
              source_kind, evidence_chunk_id, confidence, verified_by_human,
              superseded_edge_id,
              (valid_from <= $3::timestamptz
               AND (invalid_at IS NULL OR invalid_at > $3::timestamptz)
               AND (expired_at IS NULL OR expired_at > $3::timestamptz)) AS is_active_at_as_of
       FROM edges
       WHERE workspace_id = $1
         AND (source_entity_id = ANY($2::uuid[]) OR target_entity_id = ANY($2::uuid[]))
       ORDER BY is_active_at_as_of DESC, confidence DESC, valid_from DESC
       LIMIT 500`,
      [workspaceId, nodeIds, asOfTs]
    );

    return {
      nodes: nodesRes.rows,
      edges: edgesRes.rows,
      as_of: asOfTs,
    };
  }, DB_TIMEOUT_MS);
}

/**
 * Workspace-scoped telemetry stats (queue depth, DEAD_LETTER count, tier distribution,
 * and estimated token savings from Tier 0/1 routing). Zero secrets.
 */
export async function getTelemetryStats({ workspaceId }) {
  if (!workspaceId) return null;

  return withTransaction(async (client) => {
    const queueRes = await client.query(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('PENDING', 'PROCESSING'))::int AS queue_depth,
         COUNT(*) FILTER (WHERE status = 'DEAD_LETTER' OR stage = 'DEAD_LETTER')::int AS dead_letter_count,
         COUNT(*) FILTER (WHERE stage = 'READY' OR status = 'READY')::int AS ready_jobs
       FROM ingestion_jobs
       WHERE workspace_id = $1`,
      [workspaceId]
    );

    const traceRes = await client.query(
      `SELECT
         COALESCE(tier, 'UNKNOWN') AS tier,
         COUNT(*)::int AS count,
         ROUND(AVG(latency_ms)::numeric, 2)::float AS avg_latency_ms
       FROM query_traces
       WHERE workspace_id = $1
       GROUP BY tier`,
      [workspaceId]
    );

    const totalsRes = await client.query(
      `SELECT
         COUNT(*)::int AS total_queries,
         COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_queries,
         COUNT(*) FILTER (WHERE tier IN ('TIER_0_DIRECT', 'TIER_1_RERANKED'))::int AS fast_tier_queries,
         COALESCE(SUM((token_usage->>'total_tokens')::int), 0)::int AS total_tokens_used
       FROM query_traces
       WHERE workspace_id = $1`,
      [workspaceId]
    );

    const totals = totalsRes.rows[0] ?? {
      total_queries: 0,
      completed_queries: 0,
      fast_tier_queries: 0,
      total_tokens_used: 0,
    };

    // Rough savings estimate vs. always running Tier 2 agentic synthesis (~2400 tokens saved/fast query).
    const estimatedTokensSaved = Number(totals.fast_tier_queries || 0) * 2400;

    return {
      workspace_id: workspaceId,
      queue: queueRes.rows[0] ?? { queue_depth: 0, dead_letter_count: 0, ready_jobs: 0 },
      tier_distribution: traceRes.rows,
      total_queries: totals.total_queries,
      completed_queries: totals.completed_queries,
      total_tokens_used: totals.total_tokens_used,
      estimated_tokens_saved: estimatedTokensSaved,
    };
  }, DB_TIMEOUT_MS);
}

/**
 * Human-in-the-loop edge review: invalidate or verify an existing edge within the workspace.
 */
export async function verifyEdge({ workspaceId, edgeId, action, reason = null }) {
  return withTransaction(async (client) => {
    const existing = await client.query(
      `SELECT id, workspace_id, relation_type, invalid_at, verified_by_human
       FROM edges
       WHERE id = $1 AND workspace_id = $2
       FOR UPDATE`,
      [edgeId, workspaceId]
    );
    if (existing.rows.length === 0) return null;

    if (action === 'invalidate') {
      const updated = await client.query(
        `UPDATE edges
         SET invalid_at = COALESCE(invalid_at, NOW()),
             expired_at = COALESCE(expired_at, NOW()),
             verified_by_human = TRUE,
             rationale = COALESCE($3, rationale)
         WHERE id = $1 AND workspace_id = $2
         RETURNING id, source_entity_id, target_entity_id, relation_type, cardinality,
                   valid_from, invalid_at, temporal_confidence, source_kind,
                   evidence_chunk_id, confidence, verified_by_human, rationale`,
        [edgeId, workspaceId, reason]
      );
      return updated.rows[0];
    }

    const updated = await client.query(
      `UPDATE edges
       SET verified_by_human = TRUE,
           confidence = 1.0,
           temporal_confidence = 'HIGH',
           rationale = COALESCE($3, rationale)
       WHERE id = $1 AND workspace_id = $2
       RETURNING id, source_entity_id, target_entity_id, relation_type, cardinality,
                 valid_from, invalid_at, temporal_confidence, source_kind,
                 evidence_chunk_id, confidence, verified_by_human, rationale`,
      [edgeId, workspaceId, reason]
    );
    return updated.rows[0];
  }, DB_TIMEOUT_MS);
}

/**
 * Insert a human-verified fact edge (`evidence_chunk_id = NULL`, `source_kind = 'HUMAN_VERIFIED'`).
 * Closes conflicting active SINGLE-cardinality edges automatically when applicable.
 */
export async function createHumanFact({
  workspaceId,
  sourceEntityId,
  targetEntityId,
  relationType,
  validFrom = null,
  temporalConfidence = 'HIGH',
  rationale = null,
}) {
  const cardinality = CARDINALITY_MAP[relationType];
  if (!cardinality) {
    const err = new Error(`Unsupported relation_type: ${relationType}`);
    err.statusCode = 422;
    err.code = 'INVALID_RELATION_TYPE';
    throw err;
  }

  return withTransaction(async (client) => {
    const entitiesRes = await client.query(
      `SELECT id FROM entities WHERE workspace_id = $1 AND id = ANY($2::uuid[])`,
      [workspaceId, [sourceEntityId, targetEntityId]]
    );
    if (entitiesRes.rows.length < (sourceEntityId === targetEntityId ? 1 : 2)) {
      const err = new Error('Source or target entity not found in workspace');
      err.statusCode = 404;
      err.code = 'ENTITY_NOT_FOUND';
      throw err;
    }

    const effectiveValidFrom = validFrom ?? new Date().toISOString();

    if (cardinality === 'SINGLE') {
      await client.query(
        `UPDATE edges
         SET invalid_at = $4::timestamptz
         WHERE workspace_id = $1
           AND source_entity_id = $2
           AND relation_type = $3
           AND invalid_at IS NULL`,
        [workspaceId, sourceEntityId, relationType, effectiveValidFrom]
      );
    }

    const insertRes = await client.query(
      `INSERT INTO edges (
         workspace_id, source_entity_id, target_entity_id, relation_type, cardinality,
         valid_from, invalid_at, temporal_confidence, evidence_chunk_id,
         source_kind, confidence, verified_by_human, rationale
       )
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz, NULL, $7, NULL, 'HUMAN_VERIFIED', 1.0, TRUE, $8)
       RETURNING id, source_entity_id, target_entity_id, relation_type, cardinality,
                 valid_from, invalid_at, recorded_at, temporal_confidence,
                 evidence_chunk_id, source_kind, confidence, verified_by_human, rationale`,
      [
        workspaceId,
        sourceEntityId,
        targetEntityId,
        relationType,
        cardinality,
        effectiveValidFrom,
        temporalConfidence,
        rationale,
      ]
    );

    return insertRes.rows[0];
  }, DB_TIMEOUT_MS);
}
