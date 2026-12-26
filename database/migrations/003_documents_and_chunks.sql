-- Veridex Migration 003: Documents & Chunks
-- Tables (4/14): documents, chunks
-- Supports versioned ingestion, soft-delete tombstones (is_active = FALSE),
-- stored full-text tsvector ('english'), and 768-dim pgvector embeddings.
-- Note: Unique constraints and HNSW/GIN indexes are created in 007_indexes_and_constraints.sql.

CREATE TABLE IF NOT EXISTS documents (
    id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id     UUID        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    source_uri       TEXT        NOT NULL CHECK (char_length(btrim(source_uri)) > 0),
    title            TEXT,
    content_type     TEXT        NOT NULL DEFAULT 'text/markdown',
    version          INTEGER     NOT NULL DEFAULT 1 CHECK (version >= 1),
    content_hash     TEXT        NOT NULL CHECK (char_length(content_hash) = 64 AND content_hash ~ '^[0-9a-fA-F]{64}$'),
    event_timestamp  TIMESTAMPTZ,
    access_scope     TEXT        NOT NULL DEFAULT 'internal'
                                 CHECK (access_scope IN ('public', 'internal', 'restricted')),
    status           TEXT        NOT NULL DEFAULT 'PENDING'
                                 CHECK (status IN ('PENDING', 'PROCESSING', 'READY', 'FAILED', 'DEAD_LETTER', 'DELETED')),
    metadata_json    JSONB       NOT NULL DEFAULT '{}'::JSONB,
    ingested_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS chunks (
    id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id   UUID        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    document_id    UUID        NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    chunk_index    INTEGER     NOT NULL CHECK (chunk_index >= 0 AND chunk_index < 300),
    content        TEXT        NOT NULL CHECK (char_length(content) > 0),
    content_hash   TEXT        NOT NULL CHECK (char_length(content_hash) = 64 AND content_hash ~ '^[0-9a-fA-F]{64}$'),
    token_count    INTEGER     CHECK (token_count IS NULL OR token_count >= 0),
    is_active      BOOLEAN     NOT NULL DEFAULT TRUE,
    tsv            TSVECTOR    GENERATED ALWAYS AS (to_tsvector('english', coalesce(content, ''))) STORED,
    embedding      vector(768),
    metadata_json  JSONB       NOT NULL DEFAULT '{}'::JSONB,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
