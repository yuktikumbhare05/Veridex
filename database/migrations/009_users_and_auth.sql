-- Veridex Migration 009: User Accounts & Workspace Memberships
-- Bridges Supabase Auth users cleanly with Veridex workspaces and API keys.
-- Purely idempotent DDL: safe to re-run repeatedly.

CREATE TABLE IF NOT EXISTS users (
    id                   UUID        PRIMARY KEY,
    email                TEXT        NOT NULL UNIQUE
                                     CHECK (char_length(btrim(email)) > 0),
    full_name            TEXT,
    avatar_url           TEXT,
    auth_provider        TEXT,
    default_workspace_id UUID        REFERENCES workspaces(id) ON DELETE SET NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_login_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workspace_members (
    workspace_id UUID        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id      UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role         TEXT        NOT NULL DEFAULT 'reviewer'
                             CHECK (role IN ('user', 'reviewer')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_users_default_workspace_id
    ON users (default_workspace_id);

CREATE INDEX IF NOT EXISTS idx_workspace_members_user_id
    ON workspace_members (user_id);

-- Lock down direct PostgREST access via Supabase anon key; Express Gateway
-- connects as the PostgreSQL table owner / privileged pooler role.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_members ENABLE ROW LEVEL SECURITY;
