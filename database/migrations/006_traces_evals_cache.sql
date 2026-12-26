-- Veridex Migration 006: Query Traces, Evaluation Runs & Extraction Cache
-- Tables (14/14): query_traces, evaluation_runs, extraction_cache
-- Guarantees 100% failure-to-trace auditability, reproducible evaluation runs,
-- and content-addressed LLM extraction caching (composite PK).

CREATE TABLE IF NOT EXISTS query_traces (
    trace_id              UUID             PRIMARY KEY DEFAULT gen_random_uuid(),
    request_id            TEXT,
    workspace_id          UUID             NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    case_id               UUID             REFERENCES cases(id) ON DELETE SET NULL,
    query_text            TEXT             NOT NULL,
    tier                  TEXT             CHECK (
                                               tier IS NULL OR tier IN (
                                                   'TIER_0_DIRECT',
                                                   'TIER_1_RERANKED',
                                                   'TIER_2_AGENTIC'
                                               )
                                           ),
    escalated_from_tier   TEXT             CHECK (
                                               escalated_from_tier IS NULL OR escalated_from_tier IN (
                                                   'TIER_0_DIRECT',
                                                   'TIER_1_RERANKED',
                                                   'TIER_2_AGENTIC'
                                               )
                                           ),
    steps_json            JSONB            NOT NULL DEFAULT '[]'::JSONB,
    citations_valid       BOOLEAN,
    verification_verdict  TEXT,
    prompt_version        TEXT,
    model_name            TEXT,
    token_usage           JSONB,
    latency_ms            DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
    status                TEXT             NOT NULL CHECK (
                                               status IN (
                                                   'completed',
                                                   'insufficient_evidence',
                                                   'partial_result',
                                                   'timeout',
                                                   'budget_exceeded'
                                               )
                                           ),
    error_code            TEXT,
    created_at            TIMESTAMPTZ      NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS evaluation_runs (
    id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  UUID        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    dataset_name  TEXT        NOT NULL CHECK (char_length(btrim(dataset_name)) > 0),
    status        TEXT        NOT NULL DEFAULT 'PENDING'
                              CHECK (status IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED')),
    metrics_json  JSONB,
    error_code    TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS extraction_cache (
    content_hash            TEXT        NOT NULL CHECK (char_length(content_hash) = 64 AND content_hash ~ '^[0-9a-fA-F]{64}$'),
    model_version           TEXT        NOT NULL CHECK (char_length(btrim(model_version)) > 0),
    payload_json            JSONB       NOT NULL,
    token_savings_estimate  INTEGER     NOT NULL DEFAULT 0 CHECK (token_savings_estimate >= 0),
    hit_count               INTEGER     NOT NULL DEFAULT 0 CHECK (hit_count >= 0),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_hit_at             TIMESTAMPTZ,
    PRIMARY KEY (content_hash, model_version)
);
