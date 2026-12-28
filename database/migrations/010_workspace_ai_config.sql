-- Veridex Migration 010: Per-Workspace BYOK AI Provider & Model Configuration
-- Stores AES-256-GCM encrypted API keys (never plaintext) and optional model overrides.
-- Purely idempotent DDL: safe to re-run repeatedly.

CREATE TABLE IF NOT EXISTS workspace_ai_configs (
    workspace_id          UUID        PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    mode                  TEXT        NOT NULL DEFAULT 'platform_default'
                                      CHECK (mode IN ('platform_default', 'custom')),
    llm_provider          TEXT        NOT NULL DEFAULT 'auto'
                                      CHECK (llm_provider IN ('auto', 'gemini', 'groq')),
    gemini_model          TEXT,
    groq_model            TEXT,
    embedding_model       TEXT,
    gemini_api_key_enc    TEXT,
    gemini_key_hint       TEXT,
    groq_api_key_enc      TEXT,
    groq_key_hint         TEXT,
    embedding_api_key_enc TEXT,
    embedding_key_hint    TEXT,
    updated_by            UUID,
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Lock down direct PostgREST access via Supabase anon key; Express Gateway
-- connects as the PostgreSQL table owner / privileged pooler role.
ALTER TABLE workspace_ai_configs ENABLE ROW LEVEL SECURITY;
