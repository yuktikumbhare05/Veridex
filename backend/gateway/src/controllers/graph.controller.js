import { getBlastRadius, getGraphSnapshot } from '../services/retrieval.service.js';

/**
 * POST /api/v1/blast-radius
 * Reverse-dependency Recursive CTE (target -> source) with cycle, depth <= 3,
 * fan-out <= 10, bi-temporal, and 2500ms timeout guards.
 */
export async function postBlastRadius(req, res, next) {
  try {
    const asOf = req.body.as_of ?? new Date().toISOString();
    const maxDepth = req.body.max_depth ?? 3;
    const fanOut = req.body.fan_out ?? 10;

    const impacted = await getBlastRadius({
      workspaceId: req.auth.workspaceId,
      targetEntityId: req.body.entity_id,
      asOf,
      maxDepth,
      fanOut,
    });

    return res.status(200).json({
      workspace_id: req.auth.workspaceId,
      entity_id: req.body.entity_id,
      as_of: asOf,
      max_depth: maxDepth,
      fan_out: fanOut,
      count: impacted.length,
      impacted,
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /api/v1/graph?workspace_id&as_of&entity&include_inactive
 * Returns active & expired nodes/edges formatted for Cytoscape.js rendering.
 */
export async function getGraph(req, res, next) {
  try {
    const asOf = req.query.as_of ?? new Date().toISOString();
    const includeInactive = req.query.include_inactive !== false;

    const snapshot = await getGraphSnapshot({
      workspaceId: req.auth.workspaceId,
      asOf,
      entityName: req.query.entity ?? null,
    });

    const filteredEdges = includeInactive
      ? snapshot.edges
      : snapshot.edges.filter((edge) => edge.is_active_at_as_of);

    const cyNodes = snapshot.nodes.map((node) => ({
      data: {
        id: node.id,
        label: node.canonical_name,
        entity_type: node.entity_type,
        aliases: node.aliases_json ?? [],
        description: node.description ?? null,
      },
    }));

    const cyEdges = filteredEdges.map((edge) => ({
      data: {
        id: edge.id,
        source: edge.source_entity_id,
        target: edge.target_entity_id,
        label: edge.relation_type,
        cardinality: edge.cardinality,
        valid_from: edge.valid_from,
        invalid_at: edge.invalid_at,
        temporal_confidence: edge.temporal_confidence,
        source_kind: edge.source_kind,
        evidence_chunk_id: edge.evidence_chunk_id,
        confidence: edge.confidence,
        verified_by_human: edge.verified_by_human,
        is_active: edge.is_active_at_as_of,
      },
    }));

    return res.status(200).json({
      workspace_id: req.auth.workspaceId,
      as_of: snapshot.as_of ?? asOf,
      include_inactive: includeInactive,
      nodes: snapshot.nodes,
      edges: filteredEdges,
      elements: {
        nodes: cyNodes,
        edges: cyEdges,
      },
    });
  } catch (err) {
    return next(err);
  }
}
