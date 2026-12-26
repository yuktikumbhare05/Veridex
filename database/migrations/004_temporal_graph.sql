-- Veridex Migration 004: Bi-Temporal Knowledge Graph
-- Tables (7/14): entities, entity_merges, edges
-- Enforces controlled entity_type enum, closed relation_type & cardinality mapping,
-- bi-temporal validity windows (valid_from/invalid_at + recorded_at/expired_at),
-- temporal_confidence, and evidence provenance rules.
-- Note: HNSW, GIN pg_trgm, and composite B-tree indexes are created in 007_indexes_and_constraints.sql.

CREATE TABLE IF NOT EXISTS entities (
    id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id    UUID        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    canonical_name  TEXT        NOT NULL CHECK (char_length(btrim(canonical_name)) > 0),
    entity_type     TEXT        NOT NULL CHECK (
                                    entity_type IN (
                                        'service',
                                        'package',
                                        'person_team',
                                        'configuration',
                                        'incident',
                                        'document_concept'
                                    )
                                ),
    aliases_json    JSONB       NOT NULL DEFAULT '[]'::JSONB
                                CHECK (jsonb_typeof(aliases_json) = 'array'),
    description     TEXT,
    name_embedding  vector(768),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS entity_merges (
    id                UUID             PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id      UUID             NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    merged_alias      TEXT             NOT NULL CHECK (char_length(btrim(merged_alias)) > 0),
    target_entity_id  UUID             NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    similarity_score  DOUBLE PRECISION NOT NULL CHECK (similarity_score >= 0.0 AND similarity_score <= 1.0),
    match_method      TEXT             CHECK (match_method IS NULL OR match_method IN ('pg_trgm', 'cosine', 'manual', 'exact')),
    merged_by         TEXT             NOT NULL DEFAULT 'system',
    created_at        TIMESTAMPTZ      NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS edges (
    id                  UUID             PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id        UUID             NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    source_entity_id    UUID             NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    target_entity_id    UUID             NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    relation_type       TEXT             NOT NULL CHECK (
                                             relation_type IN (
                                                 'HOSTED_ON',
                                                 'CURRENT_VERSION',
                                                 'HAS_BUDGET',
                                                 'OWNED_BY',
                                                 'DEPENDS_ON',
                                                 'MODIFIED_BY',
                                                 'CAUSED',
                                                 'SUPERSEDES'
                                             )
                                         ),
    cardinality         TEXT             NOT NULL CHECK (cardinality IN ('SINGLE', 'MULTI', 'OVERRIDE')),
    valid_from          TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
    invalid_at          TIMESTAMPTZ,
    recorded_at         TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
    expired_at          TIMESTAMPTZ,
    temporal_confidence TEXT             NOT NULL DEFAULT 'LOW'
                                         CHECK (temporal_confidence IN ('HIGH', 'MEDIUM', 'LOW')),
    evidence_chunk_id   UUID             REFERENCES chunks(id) ON DELETE SET NULL,
    source_kind         TEXT             NOT NULL DEFAULT 'DOCUMENT_CHUNK'
                                         CHECK (source_kind IN ('DOCUMENT_CHUNK', 'HUMAN_VERIFIED')),
    confidence          DOUBLE PRECISION NOT NULL DEFAULT 1.0
                                         CHECK (confidence >= 0.0 AND confidence <= 1.0),
    verified_by_human   BOOLEAN          NOT NULL DEFAULT FALSE,
    rationale           TEXT,
    superseded_edge_id  UUID             REFERENCES edges(id) ON DELETE SET NULL,
    properties_json     JSONB            NOT NULL DEFAULT '{}'::JSONB,
    CONSTRAINT chk_edges_evidence_required_for_doc_chunk
        CHECK (source_kind <> 'DOCUMENT_CHUNK' OR evidence_chunk_id IS NOT NULL),
    CONSTRAINT chk_edges_relation_cardinality
        CHECK (
            (relation_type IN ('HOSTED_ON', 'CURRENT_VERSION', 'HAS_BUDGET', 'OWNED_BY') AND cardinality = 'SINGLE')
            OR (relation_type IN ('DEPENDS_ON', 'MODIFIED_BY', 'CAUSED') AND cardinality = 'MULTI')
            OR (relation_type = 'SUPERSEDES' AND cardinality = 'OVERRIDE')
        ),
    CONSTRAINT chk_edges_valid_window
        CHECK (invalid_at IS NULL OR invalid_at >= valid_from),
    CONSTRAINT chk_edges_recorded_window
        CHECK (expired_at IS NULL OR expired_at >= recorded_at)
);
