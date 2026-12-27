# Veridex Public Gateway API Reference

Aligned with `contracts/openapi.yaml` (v3.1.0), `contracts/sse-events.schema.json`, `contracts/constants.json`, and the live Express gateway mounted in `backend/gateway/src/app.js` and `backend/gateway/src/routes/*.routes.js`.

- **Base URL (local):** `http://localhost:4000`
- **Public API Prefix:** `/api/v1` (plus root `GET /` and JSON-RPC 2.0 `POST /mcp`)
- **Timeout Chain:** UI `30s` -> Gateway `25s` -> Worker `20s` -> LLM `10s` -> DB `2.5s` (`2500ms`)
- **Content Types:** `application/json` (default), `multipart/form-data` (`POST /api/v1/ingest`), `text/event-stream` (`POST /api/v1/query`), `text/markdown` (`GET /api/v1/cases/:caseId/export`)

---

## 1. Authentication, Isolation & Rate Limits

Every endpoint **except** `GET /` and `GET /api/v1/health` requires API key authentication via `backend/gateway/src/middleware/auth.js`.

### Headers

| Header | Required | Description |
| --- | --- | --- |
| `X-API-Key` | Yes (protected routes) | Workspace-scoped API key (primary header). Stored exclusively as SHA-256 `key_hash` in `api_keys` — raw keys are never logged or persisted. |
| `Authorization` | Alternative | `Bearer <api-key>` is also accepted as a fallback if `X-API-Key` is absent. |
| `Accept` | Optional | Set to `text/event-stream` on `POST /api/v1/query` to enable typed SSE streaming. |
| `X-Request-Id` | Response / Optional | Returned on every response and included in `error.request_id` for correlation. |

> **Dev Keys Placeholder Note:** Do **not** commit or share raw API keys. During local development, generate or read your local dev key from your untracked `.env` / team vault (corresponding to the SHA-256 hashed rows seeded by `database/seeds/sample_workspaces.sql` for workspaces `prod-core` and `payments-ops` with roles `user` and `reviewer`), and pass it as:
>
> ```http
> X-API-Key: <VERIDEX_DEV_API_KEY>
> ```

### Workspace, Scope & Role Enforcement

Each active `api_keys` record binds the caller to:
- **`workspace_id`** — All reads, writes, vector searches, and recursive graph traversals are isolated to this workspace. Supplying a different `workspace_id` in body, query, or params returns `403 WORKSPACE_FORBIDDEN`.
- **`allowed_scopes[]`** — Subset of `["public", "internal", "restricted"]`. Requests targeting an unauthorized `access_scope` (e.g., ingest or document filter) return `403 SCOPE_FORBIDDEN`. Retrieval and chunk inspection only return chunks within `allowed_scopes`.
- **`role`** — `"user"` or `"reviewer"`. Human-in-the-loop edge review (`PATCH /api/v1/edges/:edgeId`) strictly requires `role = "reviewer"`, otherwise `403 INSUFFICIENT_ROLE`.

### Rate Limits & Upload Caps

| Limiter | Applied To | Default Window | Default Max | Key |
| --- | --- | --- | --- | --- |
| `ingestLimiter` | `POST /api/v1/ingest`, `/ingest/paste`, `/ingest/webhook`, `/ingest/:jobId/retry` | `60000ms` (`RATE_LIMIT_WINDOW_MS`) | `30` (`RATE_LIMIT_INGEST_MAX`) | `apiKeyId` (fallback: IP) |
| `queryLimiter` | `POST /api/v1/query`, `POST /api/v1/eval/run` | `60000ms` (`RATE_LIMIT_WINDOW_MS`) | `60` (`RATE_LIMIT_QUERY_MAX`) | `apiKeyId` (fallback: IP) |

Upload and chunking limits (locked in `contracts/constants.json`):
- Max upload/body size: `10 MB` (`10485760` bytes; Express JSON parser limit `11mb` for metadata headroom)
- Allowed extensions: `.md`, `.txt`, `.json` (plus optional `.pdf`)
- Chunking: `500` tokens/chunk, `50` token overlap, max `300` chunks/document

---

## 2. Error Policy (`4xx` / `5xx`)

All non-streaming errors use a sanitized JSON envelope with zero stack traces, raw SQL strings, secrets, or connection URIs:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed.",
    "request_id": "req-0194b1e2-...",
    "details": [
      { "path": "query", "message": "query is required." }
    ]
  }
}
```

When a failure trace is persisted (on `5xx` or `/api/v1/query` errors), `error.trace_id` is also included.

| Status | Codes | When Returned |
| --- | --- | --- |
| `400` | `INVALID_JSON`, `INVALID_METADATA`, `MISSING_FILE`, `UPLOAD_ERROR`, `INVALID_IDENTIFIER`, `INVALID_REFERENCE`, `BAD_REQUEST` | Malformed JSON/multipart syntax, invalid JSON-RPC envelope, invalid UUID/FK syntax |
| `401` | `MISSING_API_KEY`, `INVALID_API_KEY`, `UNAUTHENTICATED` | Missing, unknown, or inactive `X-API-Key` |
| `403` | `WORKSPACE_FORBIDDEN`, `SCOPE_FORBIDDEN`, `INSUFFICIENT_ROLE` | Cross-workspace access, unauthorized `access_scope`, or non-`reviewer` hitting a reviewer endpoint |
| `404` | `NOT_FOUND`, `JOB_NOT_FOUND`, `DOCUMENT_NOT_FOUND`, `CHUNK_NOT_FOUND`, `EDGE_NOT_FOUND`, `CASE_NOT_FOUND`, `TRACE_NOT_FOUND` | Endpoint or resource not found within the caller's workspace/scope |
| `409` | `WORKSPACE_EXISTS`, `JOB_NOT_RETRYABLE`, `RESOURCE_CONFLICT` | Duplicate unique key or attempting to retry a non-retryable ingestion job |
| `413` | `PAYLOAD_TOO_LARGE` | Uploaded file or JSON body exceeds the `10 MB` cap |
| `415` | `UNSUPPORTED_MEDIA_TYPE` | Disallowed file extension or MIME type on `POST /api/v1/ingest` |
| `422` | `VALIDATION_ERROR`, `CONSTRAINT_VIOLATION` | Payload, query, or params failed Zod schema validation or DB domain check |
| `429` | `RATE_LIMITED` | Ingest or query rate limit exceeded (`standardHeaders: true`) |
| `500` | `INTERNAL_ERROR` | Unexpected server fault (sanitized; logged with `request_id` and persisted to `query_traces`) |
| `503` | *(Health body)* | `GET /api/v1/health` when PostgreSQL connectivity fails |
| `504` | `DB_TIMEOUT`, `WORKER_TIMEOUT` | DB exceeded `2500ms` (`57014`) or Worker exceeded the `25000ms` Gateway timeout budget |

---

## 3. Root Status Route (Public)

### `GET /`

Public gateway liveness banner. Requires no authentication.

**Response `200 OK`**
```json
{
  "service": "veridex-gateway",
  "status": "ok",
  "health": "/api/v1/health"
}
```

---

## 4. Endpoints by Feature Group

> **Summary:** All 21+ `/api/v1/*` endpoint groups from `contracts/openapi.yaml` (25 distinct `/api/v1/*` paths, 28 HTTP operations) plus `GET /` and `POST /mcp`.

### 4.1 Health & Workspaces

#### `GET /api/v1/health`
Public dependency health check for Gateway, PostgreSQL, Worker, and LLM (zero secrets). Returns `503` if PostgreSQL is down; `200` if overall status is `ok` or `degraded` (Worker/LLM unreachable).

**Response `200 OK` (or `503 Service Unavailable`)**
```json
{
  "status": "ok",
  "gateway": "ok",
  "database": "ok",
  "worker": "ok",
  "llm": "ok",
  "queue_depth": 0,
  "uptime_seconds": 142
}
```

#### `GET /api/v1/workspaces`
Auth required. Lists the workspace bound to the caller's API key.

**Response `200 OK`**
```json
{
  "workspaces": [
    {
      "id": "11111111-1111-4111-8111-111111111101",
      "name": "prod-core",
      "created_at": "2026-01-01T00:00:00.000Z"
    }
  ]
}
```

#### `POST /api/v1/workspaces`
Auth required. Creates an isolated workspace. `name` must match `^[a-zA-Z0-9][a-zA-Z0-9_-]*$` (2–80 chars). Returns `409 WORKSPACE_EXISTS` on duplicate name.

**Request**
```json
{ "name": "staging-ops" }
```

**Response `201 Created`**
```json
{
  "id": "33333333-3333-4333-8333-333333333303",
  "name": "staging-ops",
  "created_at": "2026-03-10T10:15:00.000Z"
}
```

---

### 4.2 Ingestion & Jobs

All ingestion routes require auth, enforce `access_scope` authorization, apply `ingestLimiter` on write routes, and run **Signal Triage** (dropping `LGTM`/ack noise and `< 20` char pings; collapsing repeated log lines to `<line> [repeated Nx]`) before job persistence. Dropped payloads return `200 OK` without creating a DB job.

Ingestion job stages: `PENDING -> PARSED -> CHUNKED -> EMBEDDED -> GRAPH_EXTRACTED -> READY` (or `DEAD_LETTER` after `max_attempts = 3`).

#### `POST /api/v1/ingest`
Multipart file upload (`multipart/form-data`, max `10 MB`; allowed: `.md`, `.txt`, `.json`, optional `.pdf`).

**Form Fields**
- `file` *(required)*: Binary file
- `workspace_id` *(optional UUID)*: Must match caller's workspace
- `source_uri` *(optional string, 1–500)*: Defaults to `upload://<originalname>`
- `title` *(optional string, 1–250)*: Defaults to filename
- `access_scope` *(optional enum)*: `public | internal | restricted` (default `internal`)
- `event_timestamp` *(optional ISO-8601 with timezone)*
- `metadata` *(optional JSON object string, max 16000 chars)*

**Response `202 Accepted`**
```json
{
  "job_id": "9f1c2e3a-4b5d-4e6f-8a9b-0c1d2e3f4a5b",
  "document_id": "7a8b9c0d-1e2f-4a3b-9c8d-7e6f5a4b3c2d",
  "status": "PENDING",
  "stage": "PENDING",
  "version": 1,
  "content_hash": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "reused": false
}
```

**Response `200 OK` (dropped by Signal Triage, non-PDF)**
```json
{
  "dropped": true,
  "reason": "NOISE_PING",
  "original_chars": 4,
  "cleaned_chars": 0,
  "collapsed_lines": 0
}
```

#### `POST /api/v1/ingest/paste`
Quick Paste raw text, markdown, or JSON with Signal Triage.

**Request**
```json
{
  "source_uri": "paste://runbook-redis-2026",
  "title": "RedisPool Failover Note",
  "content": "Set close_on_timeout = true on veridex-cache-client 3.1.0 to avoid half-open sockets.",
  "content_type": "text/markdown",
  "access_scope": "internal",
  "event_timestamp": "2026-02-14T20:00:00Z",
  "metadata": { "service": "AuthService" }
}
```
(`content_type` enum: `text/markdown | text/plain | application/json`, default `text/markdown`.)

**Response `202 Accepted`** — Same shape as `POST /api/v1/ingest` (or `200 OK` dropped envelope if triaged out).

#### `POST /api/v1/ingest/webhook`
Ingests external webhook event payloads with Signal Triage noise filtering and duplicate log collapse.

**Request**
```json
{
  "source": "github",
  "event_id": "evt_4299",
  "title": "PR #4299 merged",
  "payload": "PaymentsAPI HAS_BUDGET $55,000/month effective 2026-02-12T17:00:00Z.",
  "access_scope": "internal",
  "event_timestamp": "2026-02-12T17:00:00Z",
  "metadata": { "repo": "veridex/platform" }
}
```

**Response `200 OK` (low-signal dropped)**
```json
{
  "dropped": true,
  "reason": "TOO_SHORT",
  "source": "github",
  "event_id": "evt_4299",
  "original_chars": 4,
  "cleaned_chars": 0,
  "collapsed_lines": 0
}
```

**Response `202 Accepted`** — Same accepted job envelope as `POST /api/v1/ingest`.

#### `GET /api/v1/ingest/:jobId`
Poll ingestion job status and stage within the caller's workspace. Returns `404 JOB_NOT_FOUND` if missing or in another workspace.

**Response `200 OK`**
```json
{
  "job_id": "9f1c2e3a-4b5d-4e6f-8a9b-0c1d2e3f4a5b",
  "workspace_id": "11111111-1111-4111-8111-111111111101",
  "document_id": "7a8b9c0d-1e2f-4a3b-9c8d-7e6f5a4b3c2d",
  "status": "READY",
  "stage": "READY",
  "attempts": 1,
  "max_attempts": 3,
  "error_code": null,
  "last_error": null,
  "started_at": "2026-02-14T20:00:01.000Z",
  "completed_at": "2026-02-14T20:00:08.500Z"
}
```

#### `POST /api/v1/ingest/:jobId/retry`
Retries a `DEAD_LETTER` or `FAILED` ingestion job. Returns `409 JOB_NOT_RETRYABLE` if the job is in another status/stage, or `404 JOB_NOT_FOUND` if absent.

**Response `202 Accepted`**
```json
{
  "job_id": "9f1c2e3a-4b5d-4e6f-8a9b-0c1d2e3f4a5b",
  "document_id": "7a8b9c0d-1e2f-4a3b-9c8d-7e6f5a4b3c2d",
  "status": "PENDING",
  "stage": "PENDING",
  "attempts": 0
}
```

---

### 4.3 Documents

#### `GET /api/v1/documents`
Lists documents filtered by `workspace_id` and caller `allowed_scopes`.

**Query Parameters**
- `workspace_id` *(optional UUID)* — Must match caller workspace
- `status` *(optional enum)* — `PENDING | PROCESSING | READY | FAILED | DEAD_LETTER | DELETED`
- `access_scope` *(optional enum)* — `public | internal | restricted` (must be in caller's `allowed_scopes`, else `403 SCOPE_FORBIDDEN`)
- `limit` *(optional int, 1–100, default `50` in live validator / `25` in OpenAPI)*
- `offset` *(optional int, >= 0, default `0`)*

**Response `200 OK`**
```json
{
  "documents": [
    {
      "id": "7a8b9c0d-1e2f-4a3b-9c8d-7e6f5a4b3c2d",
      "workspace_id": "11111111-1111-4111-8111-111111111101",
      "source_uri": "sample_corpus/architecture/02_auth_service.md",
      "title": "AuthService Internals and Token Lifecycle",
      "version": 1,
      "content_hash": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "access_scope": "internal",
      "event_timestamp": "2026-01-15T11:30:00.000Z",
      "status": "READY",
      "ingested_at": "2026-01-15T11:31:00.000Z",
      "active_chunks": 2
    }
  ]
}
```

#### `DELETE /api/v1/documents/:docId`
Soft-deletes a document (tombstone): sets document `status = 'DELETED'` and marks all associated chunks `is_active = false` so zombie chunks never appear in retrieval. Returns `404 DOCUMENT_NOT_FOUND` if missing or already deleted.

**Response `200 OK`**
```json
{
  "document_id": "7a8b9c0d-1e2f-4a3b-9c8d-7e6f5a4b3c2d",
  "status": "DELETED",
  "deactivated_chunks": 4
}
```

---

### 4.4 Query & SSE Streaming

#### `POST /api/v1/query`
Runs hybrid RRF (`k = 60`) + bi-temporal GraphRAG query execution via the Worker. Guaranteed failure-to-trace persistence in `query_traces`.

- Rate limit: `queryLimiter` (`60 req/min` default)
- Timeout: `25000ms` Gateway ceiling (`timeout_ms: Math.min(GATEWAY_TIMEOUT_MS, 20000)` sent to Worker)
- Guardrails: `max_steps = 5`, `depth <= 3`, `fan_out <= 10`
- Response mode controlled by `Accept` header (`application/json` or `text/event-stream`)

**Request**
```json
{
  "query": "Why did INC-2026-041 cause OrderGateway 503 errors?",
  "case_id": null,
  "as_of": "2026-02-15T00:00:00Z",
  "tier_override": null
}
```
(`tier_override` optional enum: `TIER_0_DIRECT | TIER_1_RERANKED | TIER_2_AGENTIC | null`.)

**Response `200 OK` (`Accept: application/json`)**
```json
{
  "trace_id": "5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e",
  "status": "completed",
  "answer": "PR #4182 bumped veridex-cache-client to 3.1.0, changing close_on_timeout to false and leaking half-open sockets into RedisPool...",
  "citations": [
    {
      "type": "chunk",
      "id": "12345678-1234-4123-8123-1234567890ab",
      "verified": true,
      "document_id": "7a8b9c0d-1e2f-4a3b-9c8d-7e6f5a4b3c2d",
      "source_uri": "sample_corpus/incidents/01_inc_2026_041_redis_exhaustion.md",
      "title": "Incident INC-2026-041",
      "chunk_index": 0,
      "snippet": "Because veridex-cache-client 3.1.0 changed close_on_timeout to false..."
    }
  ],
  "warnings": [],
  "tier": "TIER_1_RERANKED",
  "escalated_from_tier": null,
  "citations_valid": true,
  "verification_verdict": "PASS",
  "latency_ms": 1120
}
```

#### Typed SSE Streaming (`Accept: text/event-stream`)

Locked response headers set by `backend/gateway/src/services/sseBroadcaster.js`:
```http
Content-Type: text/event-stream
Cache-Control: no-cache
X-Accel-Buffering: no
Connection: keep-alive
```

Every emitted frame strictly matches `contracts/sse-events.schema.json`:

1. **`status`** — Pipeline phase updates (`phase`: `routing | retrieving | graph_hop | verifying`, `step`: `0..5`)
   ```text
   event: status
   data: {"phase":"routing","message":"Selected TIER_1_RERANKED","step":0,"tier":"TIER_1_RERANKED","elapsed_ms":18}
   ```

2. **`token`** — Incremental answer delta
   ```text
   event: token
   data: {"delta":"PR #4182 bumped veridex-cache-client to 3.1.0..."}
   ```

3. **`citation`** — Verified chunk or edge citation (`type`: `chunk | edge`, `id`: UUID, `verified`: boolean; optional `document_id`, `source_uri`, `title`, `chunk_index`, `relation_type`, `source_entity`, `target_entity`, `snippet`, `temporal_confidence`)
   ```text
   event: citation
   data: {"type":"edge","id":"8c9d0e1f-2a3b-4c5d-9e8f-7a6b5c4d3e2f","verified":true,"relation_type":"CAUSED","source_entity":"veridex-cache-client","target_entity":"INC-2026-041","temporal_confidence":"HIGH"}
   ```

4. **`warning`** — Non-fatal advisory (`code`: `CONFLICTING_EDGE | DEGRADED_MODE | LOW_TEMPORAL_CONFIDENCE`)
   ```text
   event: warning
   data: {"code":"CONFLICTING_EDGE","message":"Two active HOSTED_ON edges exist for PaymentsAPI.","details":{"count":2}}
   ```

5. **`done`** — Terminal event (`status`: `completed | insufficient_evidence | partial_result | timeout | budget_exceeded`, `trace_id`, `latency_ms`; optional `tier`, `escalated_from_tier`, `citations_valid`, `verification_verdict`, `answer`, `token_usage`)
   ```text
   event: done
   data: {"status":"completed","trace_id":"5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e","latency_ms":1120,"tier":"TIER_1_RERANKED","escalated_from_tier":null,"citations_valid":true,"token_usage":{"prompt_tokens":840,"completion_tokens":190,"total_tokens":1030}}
   ```

On upstream stream error or timeout, the Gateway emits a `warning` (`code: "DEGRADED_MODE"`) followed by `done` (`status: "timeout"` or `"insufficient_evidence"`) and persists the failure trace.

---

### 4.5 Evidence & Human-in-the-Loop Facts

#### `GET /api/v1/chunks/:chunkId`
Evidence Drawer endpoint returning sanitized chunk text, document metadata, and `chunk_index +/- 1` active neighbor previews within workspace and `allowed_scopes`. Returns `404 CHUNK_NOT_FOUND` if missing or outside scope.

**Response `200 OK`**
```json
{
  "chunk_id": "12345678-1234-4123-8123-1234567890ab",
  "document_id": "7a8b9c0d-1e2f-4a3b-9c8d-7e6f5a4b3c2d",
  "source_uri": "sample_corpus/architecture/02_auth_service.md",
  "title": "AuthService Internals and Token Lifecycle",
  "version": 1,
  "access_scope": "internal",
  "event_timestamp": "2026-01-15T11:30:00.000Z",
  "document_status": "READY",
  "chunk_index": 1,
  "content": "Primary cache dependency: RedisPool...",
  "is_active": true,
  "metadata_json": {},
  "created_at": "2026-01-15T11:31:00.000Z",
  "neighbors": {
    "prev": { "chunk_id": "11111111-...", "chunk_index": 0, "content": "..." },
    "next": null
  }
}
```

#### `GET /api/v1/conflicts`
Conflict Radar endpoint returning contradicting active `SINGLE`-cardinality edge pairs (`HOSTED_ON`, `CURRENT_VERSION`, `HAS_BUDGET`, `OWNED_BY`) and `SUPERSEDES` overrides at `as_of` (defaults to current UTC time).

**Query Parameters:** `workspace_id` *(optional UUID)*, `as_of` *(optional ISO-8601)*

**Response `200 OK`**
```json
{
  "workspace_id": "11111111-1111-4111-8111-111111111101",
  "as_of": "2026-03-10T10:00:00.000Z",
  "count": 1,
  "conflicts": [
    {
      "conflict_kind": "SINGLE_CARDINALITY_CONFLICT",
      "relation_type": "HOSTED_ON",
      "source_entity_id": "aaaa0001-...",
      "source_entity_name": "PaymentsAPI",
      "edge_a_id": "eeee0001-...",
      "edge_b_id": "eeee0002-...",
      "edge_a_target": "eks-us-east-1",
      "edge_b_target": "eks-us-east-2",
      "edge_a_valid_from": "2026-01-01T00:00:00.000Z",
      "edge_b_valid_from": "2026-02-10T00:00:00.000Z"
    }
  ]
}
```

#### `PATCH /api/v1/edges/:edgeId` *(Requires `role = "reviewer"`)*
Human-in-the-loop edge review to invalidate or verify an existing graph edge. Returns `403 INSUFFICIENT_ROLE` for `user`-role keys, `404 EDGE_NOT_FOUND` if missing.

**Request**
```json
{
  "action": "invalidate",
  "reason": "Superseded by Q2 hosting decision confirmed in architecture review.",
  "invalid_at": "2026-03-01T00:00:00Z"
}
```
(`action`: `"invalidate" | "verify"`; `reason`: 3–500 chars; `invalid_at`: optional ISO-8601 or `null`.)

**Response `200 OK`**
```json
{
  "action": "invalidate",
  "edge": {
    "id": "eeee0002-...",
    "workspace_id": "11111111-1111-4111-8111-111111111101",
    "source_entity_id": "aaaa0001-...",
    "target_entity_id": "bbbb0002-...",
    "relation_type": "HOSTED_ON",
    "cardinality": "SINGLE",
    "valid_from": "2026-02-10T00:00:00.000Z",
    "invalid_at": "2026-03-01T00:00:00.000Z",
    "temporal_confidence": "HIGH",
    "source_kind": "DOCUMENT_CHUNK",
    "confidence": 0.92,
    "verified_by_human": true
  }
}
```

#### `POST /api/v1/facts`
Creates a human-verified graph fact edge with `source_kind = "HUMAN_VERIFIED"`, `evidence_chunk_id = null`, and `verified_by_human = true`.

**Request**
```json
{
  "source_entity_id": "aaaa0001-1111-4111-8111-111111111101",
  "target_entity_id": "bbbb0001-1111-4111-8111-111111111102",
  "relation_type": "OWNED_BY",
  "valid_from": "2026-03-06T00:00:00Z",
  "invalid_at": null,
  "temporal_confidence": "HIGH",
  "confidence": 1.0,
  "reason": "Verified during Friday ownership handoff."
}
```
(`relation_type` enum: `HOSTED_ON | CURRENT_VERSION | HAS_BUDGET | OWNED_BY | DEPENDS_ON | MODIFIED_BY | CAUSED | SUPERSEDES`.)

**Response `201 Created`**
```json
{
  "edge": {
    "id": "ffff0001-...",
    "workspace_id": "11111111-1111-4111-8111-111111111101",
    "source_entity_id": "aaaa0001-1111-4111-8111-111111111101",
    "target_entity_id": "bbbb0001-1111-4111-8111-111111111102",
    "relation_type": "OWNED_BY",
    "cardinality": "SINGLE",
    "valid_from": "2026-03-06T00:00:00.000Z",
    "invalid_at": null,
    "temporal_confidence": "HIGH",
    "evidence_chunk_id": null,
    "source_kind": "HUMAN_VERIFIED",
    "confidence": 1.0,
    "verified_by_human": true
  }
}
```

---

### 4.6 Graph & Blast-Radius

#### `POST /api/v1/blast-radius`
Runs the reverse-dependency Recursive CTE (`target -> source`) with cycle protection (`NOT entity_id = ANY(visited_path)`), `max_depth <= 3`, `fan_out <= 10`, bi-temporal filtering, and `2500ms` DB statement timeout.

**Request**
```json
{
  "entity_id": "cccc0001-1111-4111-8111-111111111101",
  "as_of": "2026-02-15T00:00:00Z",
  "max_depth": 3,
  "fan_out": 10
}
```

**Response `200 OK`**
```json
{
  "workspace_id": "11111111-1111-4111-8111-111111111101",
  "entity_id": "cccc0001-1111-4111-8111-111111111101",
  "as_of": "2026-02-15T00:00:00Z",
  "max_depth": 3,
  "fan_out": 10,
  "count": 2,
  "impacted": [
    {
      "depth": 1,
      "edge_id": "dddd0001-...",
      "entity_id": "aaaa0002-...",
      "canonical_name": "AuthService",
      "entity_type": "service",
      "downstream_entity_id": "cccc0001-1111-4111-8111-111111111101",
      "relation_type": "DEPENDS_ON",
      "cardinality": "MULTI",
      "confidence": 0.96,
      "visited_path": ["cccc0001-...", "aaaa0002-..."]
    }
  ]
}
```

#### `GET /api/v1/graph`
Returns active and historical bi-temporal nodes/edges plus Cytoscape.js `elements` (`nodes`/`edges`).

**Query Parameters**
- `workspace_id` *(optional UUID)*
- `as_of` *(optional ISO-8601)* — Defaults to now
- `entity` *(optional string, 1–200)* — Entity UUID or canonical name filter
- `include_inactive` *(optional `"true" | "false"`, default `true`)* — Filter out edges inactive at `as_of` when `false` *(see Implementation Notes below)*

**Response `200 OK`**
```json
{
  "workspace_id": "11111111-1111-4111-8111-111111111101",
  "as_of": "2026-03-10T10:00:00.000Z",
  "include_inactive": true,
  "nodes": [
    {
      "id": "aaaa0002-...",
      "canonical_name": "AuthService",
      "entity_type": "service"
    }
  ],
  "edges": [
    {
      "id": "dddd0001-...",
      "source_entity_id": "aaaa0002-...",
      "target_entity_id": "cccc0001-...",
      "relation_type": "DEPENDS_ON",
      "cardinality": "MULTI",
      "is_active_at_as_of": true
    }
  ],
  "elements": {
    "nodes": [
      { "data": { "id": "aaaa0002-...", "label": "AuthService", "entity_type": "service", "aliases": [], "description": null } }
    ],
    "edges": [
      { "data": { "id": "dddd0001-...", "source": "aaaa0002-...", "target": "cccc0001-...", "label": "DEPENDS_ON", "cardinality": "MULTI", "valid_from": "2026-01-15T11:30:00.000Z", "invalid_at": null, "temporal_confidence": "HIGH", "source_kind": "DOCUMENT_CHUNK", "evidence_chunk_id": "12345678-...", "confidence": 0.96, "verified_by_human": false, "is_active": true } }
    ]
  }
}
```

---

### 4.7 Incident Cases & RCA Export

Case `status` enum: `OPEN | INVESTIGATING | RESOLVED | CLOSED`.

#### `GET /api/v1/cases`
**Query Parameters:** `workspace_id` *(optional UUID)*, `status` *(optional enum)*, `limit` *(1–100, default `50`)*, `offset` *(>= 0, default `0`)*

**Response `200 OK`**
```json
{
  "cases": [
    {
      "id": "ca5e0001-...",
      "workspace_id": "11111111-1111-4111-8111-111111111101",
      "title": "INC-2026-041 Checkout 503 Investigation",
      "status": "INVESTIGATING",
      "notes": "Tracking half-open Redis socket leak.",
      "created_at": "2026-02-14T20:05:00.000Z",
      "updated_at": "2026-02-14T20:10:00.000Z"
    }
  ]
}
```

#### `POST /api/v1/cases`
**Request**
```json
{
  "title": "INC-2026-041 Checkout 503 Investigation",
  "notes": "Correlate PR #4182 with RedisPool exhaustion."
}
```
**Response `201 Created`** — `{ "case": { ...CaseDetail } }`

#### `GET /api/v1/cases/:caseId`
Returns full case details with `pins[]` and multi-turn `messages[]`. `404 CASE_NOT_FOUND` if missing.

**Response `200 OK`**
```json
{
  "case": {
    "id": "ca5e0001-...",
    "workspace_id": "11111111-1111-4111-8111-111111111101",
    "title": "INC-2026-041 Checkout 503 Investigation",
    "status": "INVESTIGATING",
    "notes": "Correlate PR #4182 with RedisPool exhaustion.",
    "pins": [],
    "messages": [],
    "created_at": "2026-02-14T20:05:00.000Z",
    "updated_at": "2026-02-14T20:10:00.000Z"
  }
}
```

#### `PATCH /api/v1/cases/:caseId`
Updates `title`, `status`, and/or `notes` (at least one field required by Zod refinement, else `422 VALIDATION_ERROR`).

**Request**
```json
{ "status": "RESOLVED", "notes": "Rolled back with close_on_timeout = true." }
```
**Response `200 OK`** — `{ "case": { ...CaseDetail } }`

#### `POST /api/v1/cases/:caseId/pins`
Pins a `chunk` or `edge` onto the case board.

**Request**
```json
{
  "item_type": "chunk",
  "item_id": "12345678-1234-4123-8123-1234567890ab",
  "label": "PR #4182 default change",
  "note": "close_on_timeout flipped from true to false"
}
```
**Response `201 Created`**
```json
{
  "pin": {
    "id": "99990001-...",
    "case_id": "ca5e0001-...",
    "item_type": "chunk",
    "item_id": "12345678-1234-4123-8123-1234567890ab",
    "label": "PR #4182 default change",
    "note": "close_on_timeout flipped from true to false",
    "created_at": "2026-02-14T20:12:00.000Z"
  }
}
```

#### `GET /api/v1/cases/:caseId/export`
Exports a deterministic Markdown Root-Cause Analysis (RCA) report with headers:
- `Content-Type: text/markdown; charset=utf-8`
- `Content-Disposition: attachment; filename="case-<caseId>.md"`

**Response `200 OK`** — Raw Markdown RCA string (`404 CASE_NOT_FOUND` if missing).

---

### 4.8 Traces

#### `GET /api/v1/traces`
Lists query execution traces scoped to the caller's workspace.

**Query Parameters:** `workspace_id` *(optional UUID)*, `status` *(optional: `completed | insufficient_evidence | partial_result | timeout | budget_exceeded`)*, `limit` *(1–100, default `50`)*, `offset` *(>= 0, default `0`)*

**Response `200 OK`**
```json
{
  "traces": [
    {
      "trace_id": "5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e",
      "request_id": "req-0194b1e2-...",
      "workspace_id": "11111111-1111-4111-8111-111111111101",
      "case_id": null,
      "query_text": "Why did INC-2026-041 cause OrderGateway 503 errors?",
      "tier": "TIER_1_RERANKED",
      "escalated_from_tier": null,
      "citations_valid": true,
      "verification_verdict": "PASS",
      "prompt_version": "v3.1",
      "model_name": "gemini-2.5-flash",
      "token_usage": { "prompt_tokens": 840, "completion_tokens": 190, "total_tokens": 1030 },
      "latency_ms": 1120,
      "status": "completed",
      "error_code": null,
      "created_at": "2026-02-14T20:15:00.000Z"
    }
  ]
}
```

#### `GET /api/v1/traces/:traceId`
Fetches full execution trace including `steps_json`. Returns `404 TRACE_NOT_FOUND` if missing or in another workspace.

**Response `200 OK`** — Same fields as a trace summary entry plus `steps_json`.

---

### 4.9 Evaluations

#### `POST /api/v1/eval/run`
Triggers an evaluation replay run via the Worker (`queryLimiter` applied). `dataset_name` defaults to `"direct_and_synthesis"`.

**Request**
```json
{ "dataset_name": "direct_and_synthesis" }
```

**Response `202 Accepted`**
```json
{
  "id": "e0a10001-...",
  "workspace_id": "11111111-1111-4111-8111-111111111101",
  "dataset_name": "direct_and_synthesis",
  "status": "PENDING",
  "metrics_json": null,
  "created_at": "2026-03-10T10:20:00.000Z",
  "completed_at": null
}
```

#### `GET /api/v1/eval/runs`
Lists up to 50 most recent evaluation runs for the workspace.

**Response `200 OK`**
```json
{
  "runs": [
    {
      "id": "e0a10001-...",
      "workspace_id": "11111111-1111-4111-8111-111111111101",
      "dataset_name": "direct_and_synthesis",
      "status": "COMPLETED",
      "metrics_json": { "citation_validity": 0.99 },
      "error_code": null,
      "created_at": "2026-03-10T10:20:00.000Z",
      "completed_at": "2026-03-10T10:21:14.000Z"
    }
  ]
}
```

---

### 4.10 Telemetry & MCP

#### `GET /api/v1/stats/telemetry`
Returns workspace-scoped queue depth, `DEAD_LETTER` count, document/chunk counts, tier distribution, and estimated token savings (zero secrets).

**Response `200 OK`**
```json
{
  "workspace_id": "11111111-1111-4111-8111-111111111101",
  "queue_depth": 0,
  "dead_letter_count": 0,
  "total_documents": 23,
  "active_chunks": 64,
  "tier_distribution": {
    "TIER_0_DIRECT": 12,
    "TIER_1_RERANKED": 9,
    "TIER_2_AGENTIC": 3
  },
  "avg_latency_ms": 845,
  "estimated_token_savings": {
    "tokens_saved": 18400,
    "cache_hits": 14
  }
}
```

#### `POST /mcp`
JSON-RPC 2.0 bridge mounted at `/mcp` (outside `/api/v1`), protected by `authenticate` (`X-API-Key`), workspace isolation, and `allowed_scopes`.

Supported JSON-RPC methods:
- `initialize` — Returns MCP protocol version (`2024-11-05`) and server capabilities
- `tools/list` — Lists the 3 exposed tools
- `tools/call` — Executes:
  - `search_veridex` (`{ query, limit? }`, `limit` 1–25, default `10`)
  - `trace_incident` (`{ entity_id, as_of?, max_depth?, fan_out? }`, `max_depth` 1–3, `fan_out` 1–10)
  - `check_blast_radius` (`{ entity_id, as_of?, max_depth?, fan_out? }`, `max_depth` 1–3, `fan_out` 1–10)

**Request (`tools/call`)**
```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "search_veridex",
    "arguments": {
      "query": "PgBouncer default_pool_size",
      "limit": 5
    }
  }
}
```

**Response `200 OK`**
```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "content": [
      { "type": "text", "text": "{\"results\":[...]}" }
    ]
  }
}
```

Invalid JSON-RPC envelopes return HTTP `400` with code `-32600`; invalid tool arguments or unknown tools/methods return HTTP `200` with standard JSON-RPC error codes `-32602` / `-32601`.

---

## 5. Contract vs. Live Gateway Notes

Minor payload/query-parameter differences observed between `contracts/openapi.yaml` and the current Express handlers (documenting both so consumers stay compatible):

| Endpoint | `contracts/openapi.yaml` | Live Express Handler |
| --- | --- | --- |
| `GET /api/v1/health` | Nested `services.{gateway,database,worker,llm}` + `timestamp` | Flat `{ status, gateway, database, worker, llm, queue_depth, uptime_seconds }` |
| `POST /api/v1/ingest*` | `deduplicated` boolean | `reused` boolean |
| `GET /api/v1/documents` | `{ documents, total, limit, offset }`, default `limit=25` | `{ documents }`, default `limit=50` |
| `GET /api/v1/traces` | `{ traces, total, limit, offset }`, `tier` filter, default `limit=25` | `{ traces }`, no `tier` filter, default `limit=50` |
| `POST /api/v1/eval/run` | Accepts optional `limit`, `tier_override` | Strict Zod schema accepts `{ workspace_id?, dataset_name }` only |
| `GET /api/v1/chunks/:chunkId` | `id`, `neighbors.previous`, `neighbors.next` | `chunk_id`, `neighbors.prev`, `neighbors.next` |
| `PATCH /api/v1/edges/:edgeId` | Returns bare `GraphEdge` | Returns `{ action, edge }` |
| `POST /api/v1/facts` | Returns bare `GraphEdge` | Returns `{ edge }` |
| `GET /api/v1/graph` | Query param `include_expired` | Query param `include_inactive` |
| `GET/POST/PATCH /api/v1/cases*` | Returns bare `CaseDetail` / `CasePin` | Wraps payloads as `{ case }` / `{ pin }` |
| `POST /api/v1/blast-radius` | `target_entity_id` | `entity_id` (+ `workspace_id`, `count`) |
| Auth header | `X-API-Key` | `X-API-Key` (also accepts `Authorization: Bearer <key>` fallback) |
| `POST /mcp` | `tools/list`, `tools/call` | Also supports `initialize` |
