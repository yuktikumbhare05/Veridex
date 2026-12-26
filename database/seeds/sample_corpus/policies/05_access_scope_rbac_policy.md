# Access Scope & RBAC Handling Policy

- event_timestamp: 2026-02-15T10:00:00Z
- access_scope: restricted
- owner: Security Engineering Team

## Mandatory Controls

- Every workspace isolates documents, chunks, entities, edges, cases, and query traces via `workspace_id`.
- `access_scope` levels: `public`, `internal`, `restricted`.
- Only `reviewer` role keys may call `PATCH /api/v1/edges/{edgeId}` to verify or invalidate graph edges.
- Raw API keys, JWTs, AWS credentials, and DB connection strings must NEVER be logged or persisted.
