-- Veridex — Sample Development Workspaces & SHA-256 Hashed API Keys Seed
-- Strictly idempotent (ON CONFLICT DO NOTHING / DO UPDATE).
-- Contains ONLY precomputed SHA-256 hashes of dev-only test identifiers (zero real secrets).
--
-- Dev-only label mapping (set via local .env / X-API-Key header during local dev only):
--   prod-core user         -> SHA-256('vx-dev-prod-core-user')         scopes: {public,internal}
--   prod-core reviewer     -> SHA-256('vx-dev-prod-core-reviewer')     scopes: {public,internal,restricted}
--   payments-ops user      -> SHA-256('vx-dev-payments-ops-user')      scopes: {public,internal}
--   payments-ops reviewer  -> SHA-256('vx-dev-payments-ops-reviewer')  scopes: {public,internal,restricted}

INSERT INTO workspaces (id, name)
VALUES
    ('11111111-1111-4111-8111-111111111101', 'prod-core'),
    ('22222222-2222-4222-8222-222222222202', 'payments-ops')
ON CONFLICT (name) DO NOTHING;

INSERT INTO api_keys (id, key_hash, workspace_id, label, allowed_scopes, role, is_active)
SELECT
    v.id::UUID,
    v.key_hash,
    w.id,
    v.label,
    v.allowed_scopes,
    v.role,
    TRUE
FROM (
    VALUES
        (
            'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01',
            '70692808a704612f3379cda817e5ee62fce380c733351a7048315f1c4f0eb5dd',
            'prod-core',
            'dev-prod-core-user',
            ARRAY['public', 'internal']::TEXT[],
            'user'
        ),
        (
            'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02',
            '42e65f4ec241481989721fb45cae80353d3af33a379794afae08ce5bb372d064',
            'prod-core',
            'dev-prod-core-reviewer',
            ARRAY['public', 'internal', 'restricted']::TEXT[],
            'reviewer'
        ),
        (
            'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01',
            'e25e2792291ec0479d426bea83c9f6c99548453b5cb2e64a0de9d6b023c3151a',
            'payments-ops',
            'dev-payments-ops-user',
            ARRAY['public', 'internal']::TEXT[],
            'user'
        ),
        (
            'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02',
            '32cb5825ed3cb673040f204883cc24104d825174106679db63b9f75d68822fc9',
            'payments-ops',
            'dev-payments-ops-reviewer',
            ARRAY['public', 'internal', 'restricted']::TEXT[],
            'reviewer'
        )
) AS v(id, key_hash, workspace_name, label, allowed_scopes, role)
INNER JOIN workspaces w
    ON w.name = v.workspace_name
ON CONFLICT (key_hash) DO NOTHING;
