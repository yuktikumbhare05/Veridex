# Veridex Gateway

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16%2B%20%7C%20pgvector-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![OpenAPI](https://img.shields.io/badge/OpenAPI-3.1.0-6BA539?logo=openapiinitiative&logoColor=white)](../../contracts/openapi.yaml)
[![Vitest](https://img.shields.io/badge/Vitest-2.1.x-6E9F18?logo=vitest&logoColor=white)](./vitest.config.js)

The **Veridex Gateway** (`veridex-gateway` v3.1.0) is the public-facing Node.js/Express API layer for the Veridex Temporal GraphRAG platform. It enforces SHA-256 API-key authentication, strict workspace and `access_scope` isolation, Zod request validation, rate limiting, and zero-buffering Server-Sent Events (SSE) orchestration while persisting operational state to PostgreSQL 16+ and proxying ingestion, query, and evaluation workloads to the internal FastAPI Worker (with an optional built-in mock fallback).

---

## System Architecture

```mermaid
sequenceDiagram
    autonumber
    participant Client as Client (UI / CLI / MCP)
    participant GW as Express Gateway (Port 4000)
    participant DB as PostgreSQL 16+ / Supabase
    participant Worker as FastAPI Worker (Port 8000)

    Client->>GW: HTTP / SSE Request (X-API-Key, Origin)
    Note over GW: helmet · CORS allowlist · requestLogger<br/>rateLimit · SHA-256 Auth · Zod · multer (10 MB)

    GW->>DB: SELECT api_keys (SHA-256 key_hash, is_active = TRUE)
    DB-->>GW: workspace_id, allowed_scopes[], role

    alt Direct Persistence / Retrieval (docs, graph, cases, traces, evidence, MCP)
        GW->>DB: Parameterized SQL / PL/pgSQL (SET LOCAL statement_timeout = 2500ms)
        DB-->>GW: Scoped rows (RRF k=60, depth <= 3, fan-out <= 10)
        GW-->>Client: 2xx JSON / text/markdown
    else Query Stream (POST /api/v1/query, Accept: text/event-stream)
        alt WORKER_MOCK_MODE=false
            GW->>Worker: POST /internal/query/execute (X-Internal-Service-Token)
            Worker-->>GW: SSE Frames (status, token, citation, warning, done)
        else WORKER_MOCK_MODE=true
            Note over GW: Synthetic mock stream (DEGRADED_MODE warning)
        end
        GW-->>Client: Flushed SSE (X-Accel-Buffering: no, Cache-Control: no-cache)
        GW->>DB: INSERT INTO query_traces (success & failure audit)
    end
```

### Core Responsibilities & Design Guarantees

| Guarantee | Implementation |
|---|---|
| **Contract-First Validation** | All endpoints align with [`contracts/openapi.yaml`](../../contracts/openapi.yaml) and [`contracts/internal-api.yaml`](../../contracts/internal-api.yaml). Runtime Zod schemas reject malformed inputs with strict `4xx` responses (`400`/`401`/`403`/`404`/`413`/`415`/`422`/`429`). |
| **Zero-Buffering SSE** | `POST /api/v1/query` with `Accept: text/event-stream` flushes headers immediately (`Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`, `Connection: keep-alive`) and aborts upstream Worker fetches on client disconnect. |
| **Workspace & Scope Isolation** | Every route except `GET /api/v1/health` resolves `workspace_id`, `allowed_scopes[]`, and `role` from SHA-256 hashed `api_keys`. Mismatched `workspace_id` parameters return `403 WORKSPACE_FORBIDDEN`. |
| **Noise Triage & Zombie Prevention** | `signalTriage.service.js` drops empty payloads, `LGTM`/ack chatter, and `< 20`-char bot pings, and collapses duplicate log lines to `<line> [repeated Nx]` prior to persistence. Re-ingesting updated content increments `version` and flags prior chunks `is_active = FALSE`. |
| **Cascading Timeout Budget** | Bounded timeouts prevent runaway requests: UI `30s` → Gateway `25s` → Worker `20s` → LLM `10s` → PostgreSQL `2.5s` (`2500ms` via `statement_timeout`). |
| **Secret Redaction & Traceability** | `requestLogger.js` scrubs AWS keys, JWTs, `postgres://` URIs, and `Bearer` tokens. Unexpected faults and query failures persist best-effort audit records into `query_traces` without exposing stack traces or raw SQL errors. |
| **Degraded / Mock Mode** | Setting `WORKER_MOCK_MODE=true` enables synthetic responses across all 5 internal Worker methods in `workerClient.js` (emitting a `DEGRADED_MODE` warning on queries) so the Gateway runs and tests independently of the FastAPI Worker. |
| **Graceful Shutdown** | `SIGTERM` and `SIGINT` drain active HTTP connections and close `pg.Pool` cleanly with a `10s` forced-exit safety timer. |

---

## Directory & Module Structure

`backend/gateway/` is structured as an ES module (`"type": "module"`) Express application and consumes shared specifications from the sibling `contracts/` directory and schema functions from `database/`.

```text
veridex/
├── contracts/                          # Shared API, SSE & constant contracts
│   ├── constants.json                  # Loaded at runtime by signalTriage & retrieval services
│   ├── openapi.yaml                    # Public Gateway API specification (OpenAPI 3.1.0)
│   ├── internal-api.yaml               # Gateway -> Worker contract (5 /internal/* endpoints)
│   ├── sse-events.schema.json          # Draft 2020-12 SSE event envelope schema
│   └── graph-extraction.schema.json    # Graph extraction payload schema
├── database/                           # PostgreSQL 16+ schema, functions & seed tooling
│   ├── migrations/001..008_*.sql       # 14 tables, indexes, and 4 PL/pgSQL retrieval functions
│   ├── scripts/
│   │   ├── migrate.sh                  # Idempotent migration runner (no tracking table)
│   │   └── reset_dev_db.sh             # Host-guarded local dev reset + seed script
│   └── seeds/
│       ├── sample_workspaces.sql       # Dev workspaces & precomputed SHA-256 api_keys
│       ├── seed_runner.py              # Bulk corpus loader (5 chunks/batch throttle)
│       └── sample_corpus/              # 27 engineering seed docs across 5 subdirectories
└── backend/gateway/
    ├── Dockerfile                      # Multi-stage node:20-alpine image (non-root user)
    ├── package.json                    # Scripts, engines (>=20.0.0), dependencies
    ├── vitest.config.js                # Vitest runner configuration (node environment)
    ├── src/
    │   ├── index.js                    # HTTP server bootstrap, 25s timeout, signal shutdown
    │   ├── app.js                      # Express pipeline (helmet, CORS, logger, 11 MB JSON, routers)
    │   ├── config/
    │   │   ├── env.js                  # Zod-validated frozen environment config (14 vars)
    │   │   └── db.js                   # pg.Pool (max=5, 2500ms statement_timeout, SSL toggle)
    │   ├── middleware/
    │   │   ├── auth.js                 # SHA-256 X-API-Key/Bearer auth, RBAC, scope guards
    │   │   ├── corsConfig.js           # Strict origin allowlist & exposed SSE/trace headers
    │   │   ├── rateLimit.js            # Separate ingest (30/min) & query (60/min) limiters
    │   │   ├── uploadValidator.js      # Multer memory upload (.md/.txt/.json/.pdf, 10 MB cap)
    │   │   ├── validateSchema.js       # Zod middleware for body, query, and params
    │   │   ├── requestLogger.js        # Structured JSON logs with X-Request-ID & secret scrubbing
    │   │   └── errorHandler.js         # PG/Zod/Multer normalization & failure-to-trace logging
    │   ├── routes/                     # 12 domain routers + index.js mount hub
    │   │   ├── index.js                # Mounts all /api/v1/* routes and exports mcpRoutes
    │   │   ├── health.routes.js
    │   │   ├── workspaces.routes.js
    │   │   ├── ingest.routes.js
    │   │   ├── documents.routes.js
    │   │   ├── query.routes.js
    │   │   ├── traces.routes.js
    │   │   ├── eval.routes.js
    │   │   ├── evidence.routes.js
    │   │   ├── graph.routes.js
    │   │   ├── cases.routes.js
    │   │   ├── stats.routes.js
    │   │   └── mcp.routes.js           # Mounted at root POST /mcp (JSON-RPC 2.0)
    │   ├── controllers/                # 11 route controllers (MCP handled directly in mcp.routes.js)
    │   ├── validators/                 # Zod schemas: ingest, query, graph, cases
    │   └── services/
    │       ├── signalTriage.service.js # Noise filtering & [repeated Nx] log collapse
    │       ├── documents.service.js    # Idempotent ingest, versioning, soft-delete, DLQ retry
    │       ├── retrieval.service.js    # Parameterized wrappers over 008_retrieval_functions.sql
    │       ├── cases.service.js        # Case CRUD, evidence pins, Markdown RCA export
    │       ├── sseBroadcaster.js       # Typed SSE framing, header lock, disconnect handling
    │       └── workerClient.js         # 5 internal Worker calls + AbortController + mock mode
    └── tests/
        ├── unit/                       # signalTriage, authAndScope, validators
        ├── integration/                # ingestAndDocs, queryAndSse
        └── redline/                    # test_02_zombie_chunks, test_04_cyclic_timeout (live PG)
```

> **Runtime Contract Path Note:** `src/services/retrieval.service.js` and `src/services/signalTriage.service.js` read `contracts/constants.json` via `resolve(__dirname, '../../../../contracts/constants.json')`. Keep `contracts/constants.json` present at that relative location when running or deploying the service.

---

## API Surface & SSE Event Contract

Defined in [`contracts/openapi.yaml`](../../contracts/openapi.yaml) (**26 unique paths / 29 HTTP operations**). Authentication accepts `X-API-Key: <key>` (or `Authorization: Bearer <key>`).

### Public Endpoints

| Method | Path | Auth / Scope & Role | Purpose |
|---|---|---|---|
| `GET` | `/api/v1/health` | Public (none) | Returns Gateway, PostgreSQL, Worker, and LLM status plus `queue_depth` and `uptime_seconds`. Returns `503` if DB is unreachable. |
| `GET` | `/api/v1/workspaces` | `X-API-Key` (`user` \| `reviewer`) | List workspace(s) accessible to the authenticated API key. |
| `POST` | `/api/v1/workspaces` | `X-API-Key` (`user` \| `reviewer`) | Create an isolated workspace. |
| `POST` | `/api/v1/ingest` | `X-API-Key` · `ingestLimiter` | Upload a single document (`.md`, `.txt`, `.json`, `.pdf`; max `10 MB`) via `multipart/form-data` field `file`. Runs Signal Triage and SHA-256 deduplication. |
| `POST` | `/api/v1/ingest/paste` | `X-API-Key` · `ingestLimiter` | Ingest raw Markdown, text, or JSON content with Signal Triage. |
| `POST` | `/api/v1/ingest/webhook` | `X-API-Key` · `ingestLimiter` | Ingest webhook payloads; drops low-signal chatter (`200`) or queues high-signal events (`202`) with log collapse. |
| `GET` | `/api/v1/ingest/:jobId` | `X-API-Key` | Poll ingestion job status, stage, and attempt counts within workspace scope. |
| `POST` | `/api/v1/ingest/:jobId/retry` | `X-API-Key` · `ingestLimiter` | Reset and re-enqueue a `DEAD_LETTER` or `FAILED` ingestion job. |
| `GET` | `/api/v1/documents` | `X-API-Key` | List paginated documents filtered by `workspace_id`, `status`, and caller `allowed_scopes`. |
| `DELETE` | `/api/v1/documents/:docId` | `X-API-Key` | Soft-delete a document (`status = 'DELETED'`) and deactivate all chunks (`is_active = FALSE`). |
| `POST` | `/api/v1/query` | `X-API-Key` · `queryLimiter` | Execute hybrid RRF + bi-temporal GraphRAG query. Returns JSON or streams SSE when `Accept: text/event-stream`. Persists every outcome to `query_traces`. |
| `GET` | `/api/v1/traces` | `X-API-Key` | List workspace-scoped query traces with optional `status` and `tier` filters. |
| `GET` | `/api/v1/traces/:traceId` | `X-API-Key` | Fetch full hop-by-hop query execution trace. |
| `POST` | `/api/v1/eval/run` | `X-API-Key` · `queryLimiter` | Trigger an evaluation dataset replay on the Worker. |
| `GET` | `/api/v1/eval/runs` | `X-API-Key` | List historical evaluation runs for the workspace. |
| `GET` | `/api/v1/chunks/:chunkId` | `X-API-Key` | Fetch sanitized chunk content, metadata, and `+/-1` active neighbor snippets (Evidence Drawer). |
| `POST` | `/api/v1/blast-radius` | `X-API-Key` | Compute cycle-safe reverse-dependency blast radius (`max_depth <= 3`, `fan_out <= 10`). |
| `GET` | `/api/v1/conflicts` | `X-API-Key` | List active `SINGLE`-cardinality conflicting edge pairs and `SUPERSEDES` overrides at `as_of`. |
| `PATCH` | `/api/v1/edges/:edgeId` | `X-API-Key` · **`reviewer` role** | Human-in-the-loop edge review (`invalidate` or `verify`). |
| `POST` | `/api/v1/facts` | `X-API-Key` (`user` \| `reviewer`) | Create a human-verified edge (`source_kind = 'HUMAN_VERIFIED'`, `evidence_chunk_id = NULL`). |
| `GET` | `/api/v1/cases` | `X-API-Key` | List investigation cases for the workspace. |
| `POST` | `/api/v1/cases` | `X-API-Key` | Create an investigation case board. |
| `GET` | `/api/v1/cases/:caseId` | `X-API-Key` | Retrieve case detail including pinned evidence and multi-turn messages. |
| `PATCH` | `/api/v1/cases/:caseId` | `X-API-Key` | Update case title, status (`OPEN \| INVESTIGATING \| RESOLVED \| CLOSED`), or notes. |
| `POST` | `/api/v1/cases/:caseId/pins` | `X-API-Key` | Pin a `chunk` or `edge` item onto a case. |
| `GET` | `/api/v1/cases/:caseId/export` | `X-API-Key` | Export deterministic Markdown Root-Cause Analysis (RCA) report (`text/markdown`). |
| `GET` | `/api/v1/graph` | `X-API-Key` | Return active and historical nodes/edges (including Cytoscape-formatted `elements`). |
| `GET` | `/api/v1/stats/telemetry` | `X-API-Key` | Return queue depth, DLQ count, tier distribution, and estimated token savings. |
| `POST` | `/mcp` | `X-API-Key` | JSON-RPC 2.0 MCP bridge supporting `initialize`, `tools/list`, and `tools/call` (`search_veridex`, `trace_incident`, `check_blast_radius`). |

> **Internal Worker Endpoints:** Gateway calls the FastAPI Worker via `workerClient.js` using `X-Internal-Service-Token` across 5 endpoints defined in [`contracts/internal-api.yaml`](../../contracts/internal-api.yaml): `POST /internal/ingest/enqueue`, `POST /internal/ingest/retry/{jobId}`, `POST /internal/query/execute`, `POST /internal/eval/replay`, and `GET /internal/health`.

### SSE Event Contract

Defined in [`contracts/sse-events.schema.json`](../../contracts/sse-events.schema.json) and enforced at runtime by `src/services/sseBroadcaster.js`.

**Required Response Headers:**

| Header | Value |
|---|---|
| `Content-Type` | `text/event-stream` |
| `Cache-Control` | `no-cache` |
| `X-Accel-Buffering` | `no` |
| `Connection` | `keep-alive` |

**Typed Event Frames:**

| Event | Required Fields | Optional Fields / Allowed Enums |
|---|---|---|
| `status` | `phase` (`routing \| retrieving \| graph_hop \| verifying`) | `message`, `step` (`0`–`5`), `tier` (`TIER_0_DIRECT \| TIER_1_RERANKED \| TIER_2_AGENTIC`), `elapsed_ms` |
| `token` | `delta` (string) | Streamed answer text chunk |
| `citation` | `type` (`chunk \| edge`), `id` (UUID), `verified` (boolean) | `document_id`, `source_uri`, `title`, `chunk_index`, `relation_type`, `source_entity`, `target_entity`, `snippet`, `temporal_confidence` (`HIGH \| MEDIUM \| LOW`) |
| `warning` | `code` (`CONFLICTING_EDGE \| DEGRADED_MODE \| LOW_TEMPORAL_CONFIDENCE`), `message` | `details` (object) |
| `done` | `status` (`completed \| insufficient_evidence \| partial_result \| timeout \| budget_exceeded`), `trace_id` (UUID), `latency_ms` | `tier`, `escalated_from_tier`, `citations_valid`, `verification_verdict`, `answer`, `token_usage` |

---

## Database & Seeding Overview

- **Engine:** PostgreSQL 16+ (compatible with local PostgreSQL and Supabase Free IPv4 Session Pooler on port `6543`).
- **Required Extensions** (`database/migrations/001_extensions.sql`): `vector` (`pgvector`, 768-dim cosine embeddings) and `pg_trgm` (fuzzy entity canonicalization). Primary keys use PostgreSQL 16's built-in `gen_random_uuid()`, so `pgcrypto` is not required by the migrations.
- **Connection Pool (`src/config/db.js`):** `pg.Pool` capped at `max = 5` connections with `statement_timeout = 2500ms`, `idleTimeoutMillis = 30000`, and `connectionTimeoutMillis = 5000`.

### Migrations & Schema Layout (14 Tables, 4 Functions)

Applied idempotently in lexicographical order via [`database/scripts/migrate.sh`](../../database/scripts/migrate.sh) (`IF NOT EXISTS` / `CREATE OR REPLACE` — zero extra migration-tracking table):

| Migration | Contents |
|---|---|
| `001_extensions.sql` | Extensions: `vector`, `pg_trgm`. |
| `002_auth_and_workspaces.sql` | Tables: `workspaces`, `api_keys` (SHA-256 `key_hash`, `allowed_scopes[]`, `role`). |
| `003_documents_and_chunks.sql` | Tables: `documents`, `chunks` (generated `tsv` `tsvector`, `embedding vector(768)`, `is_active` tombstone, max 300 chunks/doc). |
| `004_temporal_graph.sql` | Tables: `entities`, `entity_merges`, `edges` (bi-temporal `valid_from`/`invalid_at` + `recorded_at`/`expired_at`, closed relation/cardinality `CHECK`s, provenance rules). |
| `005_ops_and_cases.sql` | Tables: `ingestion_jobs` (`PENDING` → `PARSED` → `CHUNKED` → `EMBEDDED` → `GRAPH_EXTRACTED` → `READY` \| `DEAD_LETTER`), `cases`, `case_pins`, `case_messages`. |
| `006_traces_evals_cache.sql` | Tables: `query_traces`, `evaluation_runs`, `extraction_cache` (composite PK `(content_hash, model_version)`). |
| `007_indexes_and_constraints.sql` | Unique constraints (`documents`, `chunks`, `case_pins`), deferred FK `case_messages.trace_id` → `query_traces`, HNSW vector indexes (`chunks.embedding`, `entities.name_embedding`), GIN (`chunks.tsv`, `entities.canonical_name` trigram), composite temporal & reverse Blast-Radius B-tree indexes. |
| `008_retrieval_functions.sql` | PL/pgSQL functions (all enforce `workspace_id` + `SET LOCAL statement_timeout = '2500ms'`): `hybrid_rrf_search` (RRF `k=60`, `+/-1` active neighbor expand), `traverse_temporal_graph` (cycle-safe, `depth <= 3`, `fan_out <= 10`), `compute_blast_radius` (reverse CTE), `find_graph_conflicts` (`SINGLE` conflicts + `SUPERSEDES`). |

### Development Seeds

- **Workspaces & API Keys** ([`database/seeds/sample_workspaces.sql`](../../database/seeds/sample_workspaces.sql)): Idempotently seeds two dev workspaces (`prod-core`, `payments-ops`) and four SHA-256 hashed dev-only `api_keys` covering both roles (`user` with `{public, internal}` and `reviewer` with `{public, internal, restricted}`). Plaintext dev keys are documented only as local-dev labels in that SQL file header; never commit or reuse dev keys in production.
- **Sample Engineering Corpus** (`database/seeds/sample_corpus/`): **27 documents** across 5 subdirectories (`architecture`: 6, `changelogs`: 6, `incidents`: 6, `policies`: 5, `synthetic_traps`: 4), ingested via [`database/seeds/seed_runner.py`](../../database/seeds/seed_runner.py) (5-chunk batch throttling, `--dry-run`, `--delay-seconds`).
- **Local Reset Safety:** [`database/scripts/reset_dev_db.sh`](../../database/scripts/reset_dev_db.sh) refuses to run unless `DATABASE_URL` targets `localhost`, `127.0.0.1`, or `postgres`.

---

## Configuration (Environment Variables)

All environment variables are parsed, coerced, and frozen at startup by Zod in [`src/config/env.js`](src/config/env.js). Invalid values fail fast with a sanitized error message. Note that `.env.example` is not currently committed in `backend/gateway/`; use the table below to populate your local `.env` or deployment environment.

| Variable | Required | Default | Description |
|---|---|---|---|
| `NODE_ENV` | No | `development` | Runtime mode: `development`, `test`, or `production`. |
| `PORT` | No | `4000` | HTTP server listening port (`1`–`65535`). |
| `DATABASE_URL` | Yes (prod) | `postgresql://postgres:postgres@localhost:5432/veridex` | PostgreSQL 16+ or Supabase Session Pooler (`:6543`) connection URI. Must start with `postgres://` or `postgresql://`. |
| `DB_SSL` | No | `false` | Boolean string (`true`/`1`/`yes`/`on`). Enables TLS (`rejectUnauthorized: false`) for managed PostgreSQL. |
| `DB_POOL_MAX` | No | `5` | Max `pg.Pool` client connections (`1`–`5`, hard-capped at `5`). |
| `DB_STATEMENT_TIMEOUT_MS` | No | `2500` | Per-statement database timeout in milliseconds (`100`–`2500`). |
| `WORKER_BASE_URL` | No | `http://localhost:8000` | Base URL for the internal FastAPI Worker (validated as URL). |
| `INTERNAL_SERVICE_TOKEN` | Yes (prod) | `dev-internal-service-token` | Shared secret (`min 8 chars`) sent via `X-Internal-Service-Token` to the Worker. |
| `WORKER_MOCK_MODE` | No | `false` | When `true`, returns synthetic Gateway responses for all 5 internal Worker endpoints without contacting `WORKER_BASE_URL`. |
| `GATEWAY_TIMEOUT_MS` | No | `25000` | Request and upstream Worker timeout budget in ms (`1000`–`30000`, runtime-capped at `25000`). |
| `CORS_ORIGINS` | No | `http://localhost:5173,http://localhost:3000` | Comma-separated strict origin allowlist. Non-browser requests (no `Origin` header) are permitted. |
| `RATE_LIMIT_WINDOW_MS` | No | `60000` | Rate-limit window length in ms (`min 1000`). |
| `RATE_LIMIT_INGEST_MAX` | No | `30` | Max requests per window per API key/IP on ingest endpoints. |
| `RATE_LIMIT_QUERY_MAX` | No | `60` | Max requests per window per API key/IP on `/api/v1/query` and `/api/v1/eval/run`. |

---

## Local Development & Verification

### Prerequisites

- **Node.js** `>= 20.0.0` (required for native `fetch`, `AbortController`, and `--env-file-if-exists`)
- **PostgreSQL 16+** with `vector` (`pgvector`) and `pg_trgm` extensions (or a Supabase project using the IPv4 Session Pooler on `:6543`)
- Optional: Running **FastAPI Worker** on `WORKER_BASE_URL`, or set `WORKER_MOCK_MODE=true` for standalone Gateway development

### Setup & Run

```bash
# 1. Install dependencies
cd backend/gateway
npm install

# 2. Apply database migrations & dev workspace seed (from repo root)
export DATABASE_URL="postgresql://<USER>:<PASSWORD>@<HOST>:<PORT>/<DB_NAME>"
bash ../../database/scripts/migrate.sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -X -f ../../database/seeds/sample_workspaces.sql

# 3. Create backend/gateway/.env with safe local values (do not commit .env)
#    Minimum keys: DATABASE_URL, DB_SSL, INTERNAL_SERVICE_TOKEN, WORKER_MOCK_MODE, CORS_ORIGINS

# 4. Run in watch mode (loads .env via Node's native --env-file-if-exists=.env)
npm run dev

# Production start (also loads .env if present; Render env vars override automatically)
npm start
```

### Smoke-Test Examples

**Public health check (no auth):**

```bash
curl -i http://localhost:4000/api/v1/health
```

Expected response (`200 OK` when DB is reachable, `503` when DB is unreachable):

```json
{
  "status": "ok",
  "gateway": "ok",
  "database": "ok",
  "worker": "ok",
  "llm": "ok",
  "queue_depth": 0,
  "uptime_seconds": 12
}
```

**Authenticated SSE query (`-N` disables curl buffering):**

```bash
curl -N -i -X POST http://localhost:4000/api/v1/query \
  -H "Content-Type: application/json" \
  -H "Accept: text/event-stream" \
  -H "X-API-Key: <YOUR_DEV_API_KEY>" \
  -d '{"query":"Which service depends on the Redis pool?"}'
```

**Authenticated JSON-RPC MCP tool listing:**

```bash
curl -s -X POST http://localhost:4000/mcp \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <YOUR_DEV_API_KEY>" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

---

## Testing & Quality Gates

Tests run with **Vitest 2.1.x** (`environment: 'node'`, `testTimeout: 10000ms`).

```bash
npm test                 # Run all suites (unit, integration, and conditional redline)
npm run test:unit        # Unit tests only (no database required)
npm run test:integration # HTTP integration tests via Supertest (mocked DB/Worker)
npm run test:redline     # Live PostgreSQL 16+ Red-Line tests (requires DATABASE_URL or TEST_DATABASE_URL)
```

### Verified Suite Coverage (7 Files · 35 Tests)

| Suite | File | Tests | Scope & Requirements |
|---|---|---:|---|
| Unit | `tests/unit/signalTriage.test.js` | 6 | Red-Line #6 noise dropping (`LGTM`, acks, short bot pings) and `[repeated Nx]` log collapse. |
| Unit | `tests/unit/authAndScope.test.js` | 8 | SHA-256 `api_keys` lookup, `workspace_id` mismatch (`403`), RBAC `requireRole`, scope checks. |
| Unit | `tests/unit/validators.test.js` | 8 | Zod schema validation plus `uploadValidator` extension, MIME, and `10 MB` (`413`) enforcement. |
| Integration | `tests/integration/ingestAndDocs.test.js` | 6 | Noise-dropped webhooks, Quick Paste (`202`), multipart `.md` upload, job polling (`404`), soft-delete, `401` auth guard. |
| Integration | `tests/integration/queryAndSse.test.js` | 4 | SSE headers (`X-Accel-Buffering: no`, `Cache-Control: no-cache`), typed frames, CORS allowlist enforcement, failure-to-`query_traces` persistence. |
| Red-Line | `tests/redline/test_02_zombie_chunks.test.js` | 1 | Live PG16+: confirms prior-version and soft-deleted chunks are excluded from `hybrid_rrf_search`. Skipped when `DATABASE_URL` / `TEST_DATABASE_URL` is unset. |
| Red-Line | `tests/redline/test_04_cyclic_timeout.test.js` | 2 | Live PG16+: confirms deliberate `A → B → A` cycles terminate in `< 2500ms` with `depth <= 3` in `traverse_temporal_graph` and `compute_blast_radius`. Skipped without live DB. |

- **Non-DB runnable baseline:** **32 tests across 5 files** pass locally without PostgreSQL (per [`PROGRESS.md`](../../PROGRESS.md)). Note that tests using Supertest bind an ephemeral `127.0.0.1` loopback socket and require loopback access; in restricted sandboxes, `signalTriage.test.js` (6) and `authAndScope.test.js` (8) plus the 7 non-socket tests in `validators.test.js` (21 total) execute without loopback sockets.
- **Live PostgreSQL Red-Line gate:** **3 tests across 2 files** are intentionally never mocked and skip via `describe.skipIf(!HAS_DB)` until run against a live PostgreSQL 16+ database with migrations `001`–`008` applied.

---

## Production Deployment (Render)

Deploy as a Render **Web Service** targeting Node.js `>= 20`. Because `retrieval.service.js` and `signalTriage.service.js` resolve `../../../../contracts/constants.json` relative to `backend/gateway/src/services/`, verify the deployed filesystem keeps `contracts/constants.json` accessible at that relative path (a repo-root checkout with `cd backend/gateway` commands preserves this layout; if deploying via [`Dockerfile`](./Dockerfile), build from a context that includes `contracts/constants.json`).

### Service Settings

| Setting | Recommended Value |
|---|---|
| **Runtime** | Node (`>= 20.0.0`) |
| **Root Directory** | Leave empty (repo root) so `contracts/constants.json` stays at `../../contracts/constants.json` relative to `backend/gateway/` |
| **Build Command** | `npm --prefix backend/gateway ci --omit=dev` |
| **Start Command** | `npm --prefix backend/gateway start` |
| **Health Check Path** | `/api/v1/health` |

### Production Environment Checklist

- [ ] `NODE_ENV=production`
- [ ] `DATABASE_URL` — Supabase Free IPv4 Session Pooler URI (`:6543`) or managed PostgreSQL 16+ URI (stored as secret; never committed)
- [ ] `DB_SSL=true` — required for TLS connections to Supabase / managed Postgres
- [ ] `DB_POOL_MAX=5` and `DB_STATEMENT_TIMEOUT_MS=2500`
- [ ] `INTERNAL_SERVICE_TOKEN` — strong randomly generated secret (`>= 8` chars, matching the FastAPI Worker)
- [ ] `CORS_ORIGINS` — exact comma-separated frontend origin(s), e.g., `https://<your-frontend-domain>` (no trailing slashes, no wildcards)
- [ ] `WORKER_MOCK_MODE=true` for standalone smoke-testing prior to Worker integration; switch to `WORKER_MOCK_MODE=false` with `WORKER_BASE_URL=https://<your-worker-service>` once the FastAPI Worker is live
- [ ] Verify database migrations `001`–`008` are applied before switching traffic (`bash database/scripts/migrate.sh`)
- [ ] Provision production SHA-256 hashed API keys in `api_keys` (do not use local dev seed keys)
