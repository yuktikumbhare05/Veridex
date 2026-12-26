-- Veridex Migration 005: Ingestion Jobs & Case Board
-- Tables (11/14): ingestion_jobs, cases, case_pins, case_messages
-- Tracks staged ingestion pipeline (PENDING -> READY | DEAD_LETTER) and
-- multi-turn investigation case boards with pinned chunk/edge evidence.
-- Note: FK case_messages.trace_id -> query_traces.trace_id is added
-- idempotently in 007_indexes_and_constraints.sql after 006 creates query_traces.

CREATE TABLE IF NOT EXISTS ingestion_jobs (
    job_id        UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  UUID        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    document_id   UUID        NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    status        TEXT        NOT NULL DEFAULT 'PENDING'
                              CHECK (status IN ('PENDING', 'PROCESSING', 'READY', 'FAILED', 'DEAD_LETTER')),
    stage         TEXT        NOT NULL DEFAULT 'PENDING'
                              CHECK (
                                  stage IN (
                                      'PENDING',
                                      'PARSED',
                                      'CHUNKED',
                                      'EMBEDDED',
                                      'GRAPH_EXTRACTED',
                                      'READY',
                                      'DEAD_LETTER'
                                  )
                              ),
    attempts      INTEGER     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts  INTEGER     NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
    error_code    TEXT,
    last_error    TEXT,
    locked_at     TIMESTAMPTZ,
    started_at    TIMESTAMPTZ,
    completed_at  TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cases (
    id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  UUID        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    title         TEXT        NOT NULL CHECK (char_length(btrim(title)) >= 3),
    status        TEXT        NOT NULL DEFAULT 'OPEN'
                              CHECK (status IN ('OPEN', 'INVESTIGATING', 'RESOLVED', 'CLOSED')),
    notes         TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS case_pins (
    id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    case_id     UUID        NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    item_type   TEXT        NOT NULL CHECK (item_type IN ('chunk', 'edge')),
    item_id     UUID        NOT NULL,
    label       TEXT,
    note        TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS case_messages (
    id                      UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    case_id                 UUID        NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    role                    TEXT        NOT NULL CHECK (role IN ('user', 'assistant')),
    content                 TEXT        NOT NULL CHECK (char_length(content) > 0),
    trace_id                UUID,
    resolved_entities_json  JSONB       NOT NULL DEFAULT '[]'::JSONB,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
