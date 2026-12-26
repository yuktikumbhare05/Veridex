-- Veridex Migration 002: Auth & Workspaces
-- Tables (2/14): workspaces, api_keys
-- Enforces strict workspace isolation, SHA-256 key hashing (no raw secrets),
-- controlled access scopes, and RBAC roles.

CREATE TABLE IF NOT EXISTS workspaces (
    id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    name        TEXT        NOT NULL UNIQUE
                            CHECK (char_length(btrim(name)) > 0),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS api_keys (
    id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    key_hash        TEXT        NOT NULL UNIQUE
                                CHECK (char_length(key_hash) = 64 AND key_hash ~ '^[0-9a-fA-F]{64}$'),
    workspace_id    UUID        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    label           TEXT,
    allowed_scopes  TEXT[]      NOT NULL DEFAULT ARRAY['public']::TEXT[]
                                CHECK (
                                    cardinality(allowed_scopes) >= 1
                                    AND allowed_scopes <@ ARRAY['public', 'internal', 'restricted']::TEXT[]
                                ),
    role            TEXT        NOT NULL DEFAULT 'user'
                                CHECK (role IN ('user', 'reviewer')),
    is_active       BOOLEAN     NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
