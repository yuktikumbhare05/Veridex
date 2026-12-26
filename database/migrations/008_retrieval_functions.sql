-- Veridex Migration 008: Retrieval, Temporal Graph, Blast-Radius & Conflict Functions
-- All functions enforce:
--   1. Strict workspace_id isolation (and access_scope + is_active for chunks)
--   2. SET LOCAL statement_timeout = '2500ms' (2.5s DB timeout budget)
--   3. Pure idempotency via CREATE OR REPLACE FUNCTION (zero extra tables)
--   4. Locked PRD v3.1 bounds: RRF k=60, +/-1 neighbor expand, depth <= 3, fan-out <= 10

-- ============================================================================
-- 1. Hybrid RRF Search (Lexical tsvector + Cosine pgvector, k=60, +/-1 expand)
-- ============================================================================
CREATE OR REPLACE FUNCTION hybrid_rrf_search(
    p_workspace_id    UUID,
    p_query_text      TEXT,
    p_query_embedding vector(768),
    p_allowed_scopes  TEXT[],
    p_limit           INT DEFAULT 10,
    p_rrf_k           INT DEFAULT 60
)
RETURNS TABLE (
    chunk_id           UUID,
    document_id        UUID,
    source_uri         TEXT,
    title              TEXT,
    access_scope       TEXT,
    chunk_index        INT,
    content            TEXT,
    metadata_json      JSONB,
    lexical_rank       INT,
    vector_rank        INT,
    lexical_score      DOUBLE PRECISION,
    vector_similarity  DOUBLE PRECISION,
    rrf_score          DOUBLE PRECISION,
    prev_chunk_id      UUID,
    prev_content       TEXT,
    next_chunk_id      UUID,
    next_content       TEXT
)
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
    v_limit            INT;
    v_rrf_k            INT;
    v_candidate_limit  INT;
    v_tsquery          TSQUERY;
BEGIN
    SET LOCAL statement_timeout = '2500ms';

    IF p_workspace_id IS NULL
       OR p_allowed_scopes IS NULL
       OR cardinality(p_allowed_scopes) = 0 THEN
        RETURN;
    END IF;

    v_limit := LEAST(GREATEST(COALESCE(p_limit, 10), 1), 50);
    v_rrf_k := GREATEST(COALESCE(p_rrf_k, 60), 1);
    v_candidate_limit := LEAST(v_limit * 4, 200);

    IF btrim(COALESCE(p_query_text, '')) <> '' THEN
        v_tsquery := plainto_tsquery('english', p_query_text);
        IF numnode(v_tsquery) = 0 THEN
            v_tsquery := NULL;
        END IF;
    ELSE
        v_tsquery := NULL;
    END IF;

    IF v_tsquery IS NULL AND p_query_embedding IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    WITH lexical_hits AS (
        SELECT
            c.id AS hit_chunk_id,
            ts_rank_cd(c.tsv, v_tsquery)::DOUBLE PRECISION AS lex_score,
            ROW_NUMBER() OVER (
                ORDER BY ts_rank_cd(c.tsv, v_tsquery) DESC, c.chunk_index ASC, c.id ASC
            )::INT AS lex_rank
        FROM chunks c
        INNER JOIN documents d ON d.id = c.document_id
        WHERE v_tsquery IS NOT NULL
          AND c.workspace_id = p_workspace_id
          AND d.workspace_id = p_workspace_id
          AND d.access_scope = ANY(p_allowed_scopes)
          AND c.is_active = TRUE
          AND d.status = 'READY'
          AND c.tsv @@ v_tsquery
        ORDER BY lex_rank ASC
        LIMIT v_candidate_limit
    ),
    vector_hits AS (
        SELECT
            c.id AS hit_chunk_id,
            (1.0 - (c.embedding <=> p_query_embedding))::DOUBLE PRECISION AS vec_sim,
            ROW_NUMBER() OVER (
                ORDER BY c.embedding <=> p_query_embedding ASC, c.chunk_index ASC, c.id ASC
            )::INT AS vec_rank
        FROM chunks c
        INNER JOIN documents d ON d.id = c.document_id
        WHERE p_query_embedding IS NOT NULL
          AND c.workspace_id = p_workspace_id
          AND d.workspace_id = p_workspace_id
          AND d.access_scope = ANY(p_allowed_scopes)
          AND c.is_active = TRUE
          AND d.status = 'READY'
          AND c.embedding IS NOT NULL
        ORDER BY c.embedding <=> p_query_embedding ASC
        LIMIT v_candidate_limit
    ),
    fused AS (
        SELECT
            COALESCE(l.hit_chunk_id, v.hit_chunk_id) AS hit_chunk_id,
            l.lex_rank,
            v.vec_rank,
            l.lex_score,
            v.vec_sim,
            (
                COALESCE(1.0::DOUBLE PRECISION / (v_rrf_k + l.lex_rank), 0.0::DOUBLE PRECISION)
                + COALESCE(1.0::DOUBLE PRECISION / (v_rrf_k + v.vec_rank), 0.0::DOUBLE PRECISION)
            ) AS fused_rrf_score
        FROM lexical_hits l
        FULL OUTER JOIN vector_hits v
            ON v.hit_chunk_id = l.hit_chunk_id
        ORDER BY
            fused_rrf_score DESC,
            COALESCE(l.lex_score, 0.0::DOUBLE PRECISION) DESC,
            COALESCE(v.vec_sim, 0.0::DOUBLE PRECISION) DESC,
            hit_chunk_id ASC
        LIMIT v_limit
    )
    SELECT
        cur.id AS chunk_id,
        cur.document_id AS document_id,
        doc.source_uri AS source_uri,
        doc.title AS title,
        doc.access_scope AS access_scope,
        cur.chunk_index AS chunk_index,
        cur.content AS content,
        cur.metadata_json AS metadata_json,
        f.lex_rank AS lexical_rank,
        f.vec_rank AS vector_rank,
        f.lex_score AS lexical_score,
        f.vec_sim AS vector_similarity,
        f.fused_rrf_score AS rrf_score,
        prev_n.id AS prev_chunk_id,
        prev_n.content AS prev_content,
        next_n.id AS next_chunk_id,
        next_n.content AS next_content
    FROM fused f
    INNER JOIN chunks cur
        ON cur.id = f.hit_chunk_id
       AND cur.workspace_id = p_workspace_id
       AND cur.is_active = TRUE
    INNER JOIN documents doc
        ON doc.id = cur.document_id
       AND doc.workspace_id = p_workspace_id
       AND doc.access_scope = ANY(p_allowed_scopes)
       AND doc.status = 'READY'
    LEFT JOIN LATERAL (
        SELECT p.id, p.content
        FROM chunks p
        WHERE p.workspace_id = p_workspace_id
          AND p.document_id = cur.document_id
          AND p.chunk_index = cur.chunk_index - 1
          AND p.is_active = TRUE
        ORDER BY p.created_at DESC
        LIMIT 1
    ) prev_n ON TRUE
    LEFT JOIN LATERAL (
        SELECT n.id, n.content
        FROM chunks n
        WHERE n.workspace_id = p_workspace_id
          AND n.document_id = cur.document_id
          AND n.chunk_index = cur.chunk_index + 1
          AND n.is_active = TRUE
        ORDER BY n.created_at DESC
        LIMIT 1
    ) next_n ON TRUE
    ORDER BY
        f.fused_rrf_score DESC,
        COALESCE(f.lex_score, 0.0::DOUBLE PRECISION) DESC,
        COALESCE(f.vec_sim, 0.0::DOUBLE PRECISION) DESC,
        cur.chunk_index ASC;
END;
$$;

-- ============================================================================
-- 2. Cycle-Safe Bounded Bi-Temporal Graph Traversal (depth <= 3, fan-out <= 10)
-- ============================================================================
CREATE OR REPLACE FUNCTION traverse_temporal_graph(
    p_workspace_id     UUID,
    p_start_entity_id  UUID,
    p_as_of            TIMESTAMPTZ DEFAULT NOW(),
    p_max_depth        INT DEFAULT 3,
    p_fan_out          INT DEFAULT 10
)
RETURNS TABLE (
    depth                INT,
    edge_id              UUID,
    source_entity_id     UUID,
    source_entity_name   TEXT,
    source_entity_type   TEXT,
    target_entity_id     UUID,
    target_entity_name   TEXT,
    target_entity_type   TEXT,
    relation_type        TEXT,
    cardinality          TEXT,
    valid_from           TIMESTAMPTZ,
    invalid_at           TIMESTAMPTZ,
    temporal_confidence  TEXT,
    source_kind          TEXT,
    evidence_chunk_id    UUID,
    confidence           DOUBLE PRECISION,
    verified_by_human    BOOLEAN,
    visited_path         UUID[]
)
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
    v_as_of      TIMESTAMPTZ;
    v_max_depth  INT;
    v_fan_out    INT;
BEGIN
    SET LOCAL statement_timeout = '2500ms';

    IF p_workspace_id IS NULL OR p_start_entity_id IS NULL THEN
        RETURN;
    END IF;

    v_as_of := COALESCE(p_as_of, NOW());
    v_max_depth := LEAST(GREATEST(COALESCE(p_max_depth, 3), 1), 3);
    v_fan_out := LEAST(GREATEST(COALESCE(p_fan_out, 10), 1), 10);

    RETURN QUERY
    WITH RECURSIVE active_edges AS (
        -- Pre-rank outgoing edges per source node once to keep recursive CTE
        -- 100% PG16-legal (no window functions or lateral recursion needed).
        SELECT
            e.id,
            e.source_entity_id,
            e.target_entity_id,
            e.relation_type,
            e.cardinality,
            e.valid_from,
            e.invalid_at,
            e.temporal_confidence,
            e.source_kind,
            e.evidence_chunk_id,
            e.confidence,
            e.verified_by_human,
            ROW_NUMBER() OVER (
                PARTITION BY e.source_entity_id
                ORDER BY e.confidence DESC, e.valid_from DESC, e.id ASC
            ) AS fan_rank
        FROM edges e
        WHERE e.workspace_id = p_workspace_id
          AND e.valid_from <= v_as_of
          AND (e.invalid_at IS NULL OR e.invalid_at > v_as_of)
          AND (e.expired_at IS NULL OR e.expired_at > v_as_of)
    ),
    graph_walk AS (
        SELECT
            1 AS hop_depth,
            ae.id AS walk_edge_id,
            ae.source_entity_id AS walk_source_id,
            ae.target_entity_id AS walk_target_id,
            ae.relation_type AS walk_relation_type,
            ae.cardinality AS walk_cardinality,
            ae.valid_from AS walk_valid_from,
            ae.invalid_at AS walk_invalid_at,
            ae.temporal_confidence AS walk_temporal_confidence,
            ae.source_kind AS walk_source_kind,
            ae.evidence_chunk_id AS walk_evidence_chunk_id,
            ae.confidence AS walk_confidence,
            ae.verified_by_human AS walk_verified_by_human,
            ARRAY[p_start_entity_id, ae.target_entity_id] AS walk_visited_path
        FROM active_edges ae
        WHERE ae.source_entity_id = p_start_entity_id
          AND ae.fan_rank <= v_fan_out
          AND ae.target_entity_id <> p_start_entity_id

        UNION ALL

        SELECT
            g.hop_depth + 1 AS hop_depth,
            ae.id AS walk_edge_id,
            ae.source_entity_id AS walk_source_id,
            ae.target_entity_id AS walk_target_id,
            ae.relation_type AS walk_relation_type,
            ae.cardinality AS walk_cardinality,
            ae.valid_from AS walk_valid_from,
            ae.invalid_at AS walk_invalid_at,
            ae.temporal_confidence AS walk_temporal_confidence,
            ae.source_kind AS walk_source_kind,
            ae.evidence_chunk_id AS walk_evidence_chunk_id,
            ae.confidence AS walk_confidence,
            ae.verified_by_human AS walk_verified_by_human,
            g.walk_visited_path || ae.target_entity_id AS walk_visited_path
        FROM graph_walk g
        INNER JOIN active_edges ae
            ON ae.source_entity_id = g.walk_target_id
        WHERE g.hop_depth < v_max_depth
          AND ae.fan_rank <= v_fan_out
          AND NOT (ae.target_entity_id = ANY(g.walk_visited_path))
    )
    SELECT
        gw.hop_depth AS depth,
        gw.walk_edge_id AS edge_id,
        gw.walk_source_id AS source_entity_id,
        se.canonical_name AS source_entity_name,
        se.entity_type AS source_entity_type,
        gw.walk_target_id AS target_entity_id,
        te.canonical_name AS target_entity_name,
        te.entity_type AS target_entity_type,
        gw.walk_relation_type AS relation_type,
        gw.walk_cardinality AS cardinality,
        gw.walk_valid_from AS valid_from,
        gw.walk_invalid_at AS invalid_at,
        gw.walk_temporal_confidence AS temporal_confidence,
        gw.walk_source_kind AS source_kind,
        gw.walk_evidence_chunk_id AS evidence_chunk_id,
        gw.walk_confidence AS confidence,
        gw.walk_verified_by_human AS verified_by_human,
        gw.walk_visited_path AS visited_path
    FROM graph_walk gw
    INNER JOIN entities se
        ON se.id = gw.walk_source_id
       AND se.workspace_id = p_workspace_id
    INNER JOIN entities te
        ON te.id = gw.walk_target_id
       AND te.workspace_id = p_workspace_id
    ORDER BY gw.hop_depth ASC, gw.walk_confidence DESC, gw.walk_edge_id ASC;
END;
$$;

-- ============================================================================
-- 3. Reverse-Dependency Blast Radius (target -> source, cycle-safe, <= 3 hops)
-- ============================================================================
CREATE OR REPLACE FUNCTION compute_blast_radius(
    p_workspace_id     UUID,
    p_target_entity_id UUID,
    p_as_of            TIMESTAMPTZ DEFAULT NOW(),
    p_max_depth        INT DEFAULT 3,
    p_fan_out          INT DEFAULT 10
)
RETURNS TABLE (
    depth                 INT,
    edge_id               UUID,
    entity_id             UUID,
    canonical_name        TEXT,
    entity_type           TEXT,
    downstream_entity_id  UUID,
    relation_type         TEXT,
    cardinality           TEXT,
    valid_from            TIMESTAMPTZ,
    invalid_at            TIMESTAMPTZ,
    temporal_confidence   TEXT,
    source_kind           TEXT,
    evidence_chunk_id     UUID,
    confidence            DOUBLE PRECISION,
    verified_by_human     BOOLEAN,
    visited_path          UUID[]
)
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
    v_as_of      TIMESTAMPTZ;
    v_max_depth  INT;
    v_fan_out    INT;
BEGIN
    SET LOCAL statement_timeout = '2500ms';

    IF p_workspace_id IS NULL OR p_target_entity_id IS NULL THEN
        RETURN;
    END IF;

    v_as_of := COALESCE(p_as_of, NOW());
    v_max_depth := LEAST(GREATEST(COALESCE(p_max_depth, 3), 1), 3);
    v_fan_out := LEAST(GREATEST(COALESCE(p_fan_out, 10), 1), 10);

    RETURN QUERY
    WITH RECURSIVE active_reverse_edges AS (
        SELECT
            e.id,
            e.source_entity_id,
            e.target_entity_id,
            e.relation_type,
            e.cardinality,
            e.valid_from,
            e.invalid_at,
            e.temporal_confidence,
            e.source_kind,
            e.evidence_chunk_id,
            e.confidence,
            e.verified_by_human,
            ROW_NUMBER() OVER (
                PARTITION BY e.target_entity_id
                ORDER BY e.confidence DESC, e.valid_from DESC, e.id ASC
            ) AS fan_rank
        FROM edges e
        WHERE e.workspace_id = p_workspace_id
          AND e.valid_from <= v_as_of
          AND (e.invalid_at IS NULL OR e.invalid_at > v_as_of)
          AND (e.expired_at IS NULL OR e.expired_at > v_as_of)
    ),
    blast_walk AS (
        SELECT
            1 AS hop_depth,
            ae.id AS walk_edge_id,
            ae.source_entity_id AS impacted_entity_id,
            ae.target_entity_id AS walk_downstream_id,
            ae.relation_type AS walk_relation_type,
            ae.cardinality AS walk_cardinality,
            ae.valid_from AS walk_valid_from,
            ae.invalid_at AS walk_invalid_at,
            ae.temporal_confidence AS walk_temporal_confidence,
            ae.source_kind AS walk_source_kind,
            ae.evidence_chunk_id AS walk_evidence_chunk_id,
            ae.confidence AS walk_confidence,
            ae.verified_by_human AS walk_verified_by_human,
            ARRAY[p_target_entity_id, ae.source_entity_id] AS walk_visited_path
        FROM active_reverse_edges ae
        WHERE ae.target_entity_id = p_target_entity_id
          AND ae.fan_rank <= v_fan_out
          AND ae.source_entity_id <> p_target_entity_id

        UNION ALL

        SELECT
            bw.hop_depth + 1 AS hop_depth,
            ae.id AS walk_edge_id,
            ae.source_entity_id AS impacted_entity_id,
            ae.target_entity_id AS walk_downstream_id,
            ae.relation_type AS walk_relation_type,
            ae.cardinality AS walk_cardinality,
            ae.valid_from AS walk_valid_from,
            ae.invalid_at AS walk_invalid_at,
            ae.temporal_confidence AS walk_temporal_confidence,
            ae.source_kind AS walk_source_kind,
            ae.evidence_chunk_id AS walk_evidence_chunk_id,
            ae.confidence AS walk_confidence,
            ae.verified_by_human AS walk_verified_by_human,
            bw.walk_visited_path || ae.source_entity_id AS walk_visited_path
        FROM blast_walk bw
        INNER JOIN active_reverse_edges ae
            ON ae.target_entity_id = bw.impacted_entity_id
        WHERE bw.hop_depth < v_max_depth
          AND ae.fan_rank <= v_fan_out
          AND NOT (ae.source_entity_id = ANY(bw.walk_visited_path))
    )
    SELECT
        bw.hop_depth AS depth,
        bw.walk_edge_id AS edge_id,
        bw.impacted_entity_id AS entity_id,
        ent.canonical_name AS canonical_name,
        ent.entity_type AS entity_type,
        bw.walk_downstream_id AS downstream_entity_id,
        bw.walk_relation_type AS relation_type,
        bw.walk_cardinality AS cardinality,
        bw.walk_valid_from AS valid_from,
        bw.walk_invalid_at AS invalid_at,
        bw.walk_temporal_confidence AS temporal_confidence,
        bw.walk_source_kind AS source_kind,
        bw.walk_evidence_chunk_id AS evidence_chunk_id,
        bw.walk_confidence AS confidence,
        bw.walk_verified_by_human AS verified_by_human,
        bw.walk_visited_path AS visited_path
    FROM blast_walk bw
    INNER JOIN entities ent
        ON ent.id = bw.impacted_entity_id
       AND ent.workspace_id = p_workspace_id
    ORDER BY bw.hop_depth ASC, bw.walk_confidence DESC, bw.walk_edge_id ASC;
END;
$$;

-- ============================================================================
-- 4. Conflict Radar (Active SINGLE-cardinality contradictions & SUPERSEDES)
-- ============================================================================
CREATE OR REPLACE FUNCTION find_graph_conflicts(
    p_workspace_id  UUID,
    p_as_of         TIMESTAMPTZ DEFAULT NOW()
)
RETURNS TABLE (
    conflict_kind       TEXT,
    relation_type       TEXT,
    source_entity_id    UUID,
    source_entity_name  TEXT,
    edge_a_id           UUID,
    edge_b_id           UUID,
    edge_a_target_id    UUID,
    edge_b_target_id    UUID,
    edge_a_target       TEXT,
    edge_b_target       TEXT,
    edge_a_valid_from   TIMESTAMPTZ,
    edge_b_valid_from   TIMESTAMPTZ,
    edge_a_invalid_at   TIMESTAMPTZ,
    edge_b_invalid_at   TIMESTAMPTZ,
    edge_a_confidence   DOUBLE PRECISION,
    edge_b_confidence   DOUBLE PRECISION
)
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
    v_as_of  TIMESTAMPTZ;
BEGIN
    SET LOCAL statement_timeout = '2500ms';

    IF p_workspace_id IS NULL THEN
        RETURN;
    END IF;

    v_as_of := COALESCE(p_as_of, NOW());

    RETURN QUERY
    -- Branch A: Two distinct active SINGLE-cardinality edges pointing to
    -- different targets at the same as_of instant.
    SELECT
        'SINGLE_CARDINALITY_CONFLICT'::TEXT AS conflict_kind,
        e1.relation_type AS relation_type,
        e1.source_entity_id AS source_entity_id,
        se.canonical_name AS source_entity_name,
        e1.id AS edge_a_id,
        e2.id AS edge_b_id,
        e1.target_entity_id AS edge_a_target_id,
        e2.target_entity_id AS edge_b_target_id,
        ta.canonical_name AS edge_a_target,
        tb.canonical_name AS edge_b_target,
        e1.valid_from AS edge_a_valid_from,
        e2.valid_from AS edge_b_valid_from,
        e1.invalid_at AS edge_a_invalid_at,
        e2.invalid_at AS edge_b_invalid_at,
        e1.confidence AS edge_a_confidence,
        e2.confidence AS edge_b_confidence
    FROM edges e1
    INNER JOIN edges e2
        ON e2.workspace_id = e1.workspace_id
       AND e2.source_entity_id = e1.source_entity_id
       AND e2.relation_type = e1.relation_type
       AND e2.target_entity_id <> e1.target_entity_id
       AND e1.id < e2.id
    INNER JOIN entities se
        ON se.id = e1.source_entity_id
       AND se.workspace_id = p_workspace_id
    INNER JOIN entities ta
        ON ta.id = e1.target_entity_id
       AND ta.workspace_id = p_workspace_id
    INNER JOIN entities tb
        ON tb.id = e2.target_entity_id
       AND tb.workspace_id = p_workspace_id
    WHERE e1.workspace_id = p_workspace_id
      AND e1.cardinality = 'SINGLE'
      AND e2.cardinality = 'SINGLE'
      AND e1.valid_from <= v_as_of
      AND (e1.invalid_at IS NULL OR e1.invalid_at > v_as_of)
      AND (e1.expired_at IS NULL OR e1.expired_at > v_as_of)
      AND e2.valid_from <= v_as_of
      AND (e2.invalid_at IS NULL OR e2.invalid_at > v_as_of)
      AND (e2.expired_at IS NULL OR e2.expired_at > v_as_of)

    UNION ALL

    -- Branch B: Explicit SUPERSEDES override pairs linking the new edge to the
    -- superseded edge it closed or overrode.
    SELECT
        'SUPERSEDES_OVERRIDE'::TEXT AS conflict_kind,
        e_new.relation_type AS relation_type,
        e_new.source_entity_id AS source_entity_id,
        se.canonical_name AS source_entity_name,
        e_old.id AS edge_a_id,
        e_new.id AS edge_b_id,
        e_old.target_entity_id AS edge_a_target_id,
        e_new.target_entity_id AS edge_b_target_id,
        ta.canonical_name AS edge_a_target,
        tb.canonical_name AS edge_b_target,
        e_old.valid_from AS edge_a_valid_from,
        e_new.valid_from AS edge_b_valid_from,
        e_old.invalid_at AS edge_a_invalid_at,
        e_new.invalid_at AS edge_b_invalid_at,
        e_old.confidence AS edge_a_confidence,
        e_new.confidence AS edge_b_confidence
    FROM edges e_new
    INNER JOIN edges e_old
        ON e_old.id = e_new.superseded_edge_id
       AND e_old.workspace_id = p_workspace_id
    INNER JOIN entities se
        ON se.id = e_new.source_entity_id
       AND se.workspace_id = p_workspace_id
    INNER JOIN entities ta
        ON ta.id = e_old.target_entity_id
       AND ta.workspace_id = p_workspace_id
    INNER JOIN entities tb
        ON tb.id = e_new.target_entity_id
       AND tb.workspace_id = p_workspace_id
    WHERE e_new.workspace_id = p_workspace_id
      AND e_new.relation_type = 'SUPERSEDES'
      AND e_new.valid_from <= v_as_of
      AND (e_new.invalid_at IS NULL OR e_new.invalid_at > v_as_of)
      AND (e_new.expired_at IS NULL OR e_new.expired_at > v_as_of)

    ORDER BY conflict_kind ASC, edge_b_valid_from DESC, edge_a_id ASC;
END;
$$;
