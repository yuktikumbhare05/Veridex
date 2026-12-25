# Veridex

**Agentic RAG & Temporal Graph Memory Platform**

[![Branch](https://img.shields.io/badge/branch-backend--parmanand-0969DA)](./PROGRESS.md)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-339933?logo=node.js&logoColor=white)](./backend/gateway/package.json)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16%2B%20%7C%20pgvector-4169E1?logo=postgresql&logoColor=white)](./database/migrations/001_extensions.sql)
[![OpenAPI](https://img.shields.io/badge/OpenAPI-3.1.0-6BA539?logo=openapiinitiative&logoColor=white)](./contracts/openapi.yaml)
[![Vitest](https://img.shields.io/badge/Vitest-2.1.x-6E9F18?logo=vitest&logoColor=white)](./backend/gateway/vitest.config.js)

Veridex is an engineering and incident-intelligence platform combining hybrid lexical/vector retrieval with a bi-temporal knowledge graph. This branch (`backend-parmanand`) delivers the **contract-first backend infrastructure**: frozen OpenAPI/JSON Schema specifications, an idempotent PostgreSQL 16+ schema with bounded graph-traversal functions, the Express public API/SSE Gateway, golden evaluation assets, and seed corpora.

---

## Platform Architecture

```mermaid
flowchart LR
    UI["Frontend Client<br/>(HTTP + SSE)"] -->|"X-API-Key / CORS"| GW["Express API Gateway<br/>(backend/gateway · Port 4000)"]

    GW -->|"pg.Pool max=5 · 2500ms timeout"| DB[("PostgreSQL 16+ / Supabase<br/>vector · pg_trgm · tsvector")]
    GW -->|"X-Internal-Service-Token<br/>WORKER_MOCK_MODE=false|true"| Worker["FastAPI AI Worker<br/>(Live Service / Mock Fallback)"]

    Worker -.->|"Embeddings, Extraction,<br/>Tiered Query Execution"| DB
```

- **Contract-First OpenAPI & SSE:** Public and internal service boundaries are frozen in `contracts/` before runtime code, covering OpenAPI 3.1 HTTP specs, Draft 2020-12 SSE envelopes, graph extraction schemas, and locked platform constants consumed at runtime by the Gateway.
- **Temporal & Vector Storage:** A 14-table PostgreSQL 16+ schema pairs `pgvector` HNSW indexes (`vector(768)`), English `tsvector` full-text search, and `pg_trgm` trigram similarity with bi-temporal edges (`valid_from` / `invalid_at`, `recorded_at` / `expired_at`) and cycle-safe PL/pgSQL traversal (`depth <= 3`, `fan_out <= 10`).
- **Zero-Buffering Streaming:** Query streams enforce `Content-Type: text/event-stream`, `Cache-Control: no-cache`, and `X-Accel-Buffering: no`, forwarding typed `status`, `token`, `citation`, `warning`, and `done` frames while persisting execution and failure traces to `query_traces`.
- **Workspace Isolation & Graceful Degradation:** Every authenticated route resolves `workspace_id`, `allowed_scopes[]`, and `role` from SHA-256 hashed API keys, enforces strict CORS and rate limits, scrubs secrets from structured logs, and supports `WORKER_MOCK_MODE=true` for standalone Gateway development and verification.

---

## Repository Structure

| Directory / File | Responsibility | Key References |
|---|---|---|
| [`backend/gateway/`](./backend/gateway/) | Public Express API Gateway, auth/RBAC middleware, Zod validators, Signal Triage, SSE broadcaster, Worker proxy client, Vitest suite, and Dockerfile. | [Gateway README](./backend/gateway/README.md) · [package.json](./backend/gateway/package.json) · [Dockerfile](./backend/gateway/Dockerfile) |
| [`contracts/`](./contracts/) | Frozen API, streaming, extraction, and constant contracts shared across Gateway, Frontend, and Worker. | [openapi.yaml](./contracts/openapi.yaml) · [internal-api.yaml](./contracts/internal-api.yaml) · [sse-events.schema.json](./contracts/sse-events.schema.json) · [graph-extraction.schema.json](./contracts/graph-extraction.schema.json) · [constants.json](./contracts/constants.json) |
| [`database/`](./database/) | Idempotent PostgreSQL 16+ DDL migrations (`001`–`008`), shell runners, dev workspace seed, and throttled engineering corpus loader (`27` docs). | [migrations/](./database/migrations/) · [migrate.sh](./database/scripts/migrate.sh) · [reset_dev_db.sh](./database/scripts/reset_dev_db.sh) · [sample_workspaces.sql](./database/seeds/sample_workspaces.sql) · [seed_runner.py](./database/seeds/seed_runner.py) |
| [`evals/datasets/`](./evals/datasets/) | Golden retrieval and synthesis evaluation datasets grounded in `database/seeds/sample_corpus/`. | [direct_and_synthesis.json](./evals/datasets/direct_and_synthesis.json) |

> `frontend/` is also present in the repository as the separate client application; it is outside the scope of this branch's backend deliverables and integrates against the Gateway using the contracts above.

---

## Infrastructure & Verification Matrix

| Deliverable | Verified Scope | Status |
|---|---|---|
| **PostgreSQL Schema & Functions** | **14 tables** across migrations `001`–`008`, **4 PL/pgSQL functions** (`hybrid_rrf_search` RRF `k=60`, `traverse_temporal_graph`, `compute_blast_radius`, `find_graph_conflicts`), and **2 extensions** installed by `001_extensions.sql` (`vector`, `pg_trgm`; `gen_random_uuid()` is native in PG16+, so `pgcrypto` is not required). | Static SQL & PG16 recursion audit passed (`psql` live run pending DB host) |
| **Frozen Service Contracts** | **5 files** in `contracts/`: public OpenAPI 3.1 (`26` unique paths / `29` operations including `/mcp`), internal Worker OpenAPI (`5` `/internal/*` endpoints), SSE & graph-extraction Draft 2020-12 schemas, and locked `constants.json`. | Validated against OpenAPI & JSON Schema Draft 2020-12 |
| **Gateway Vitest Suite** | **7 files / 35 tests**: `22` unit (`signalTriage`, `authAndScope`, `validators`), `10` HTTP integration (`ingestAndDocs`, `queryAndSse`), and `3` live-PG Red-Line tests (`test_02_zombie_chunks`, `test_04_cyclic_timeout`). | `32/32` non-DB tests recorded passing in [PROGRESS.md](./PROGRESS.md); `3` Red-Line tests skip cleanly without live PG (`DATABASE_URL` / `TEST_DATABASE_URL`) |
| **Evaluation & Corpus Assets** | **24 golden eval questions** (`12` `direct_lookup`, `12` `multi_doc_synthesis`) plus **27 sample engineering docs** across 5 `sample_corpus/` subdirectories (`architecture`, `changelogs`, `incidents`, `policies`, `synthetic_traps`). | Verified (`seed_runner.py --dry-run` & dataset URI checks passed) |

---

## Quick Start (Local Gateway)

Requires **Node.js `>= 20.0.0`** and **PostgreSQL 16+** (`vector` and `pg_trgm` enabled).

```bash
# 1. Install Gateway dependencies
cd backend/gateway && npm install

# 2. Apply idempotent schema migrations & dev workspace seed
export DATABASE_URL="postgresql://<USER>:<PASSWORD>@<HOST>:<PORT>/<DB_NAME>"
bash ../../database/scripts/migrate.sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -X -f ../../database/seeds/sample_workspaces.sql

# 3. Boot the Gateway (loads backend/gateway/.env automatically if present)
npm run dev
```

For environment variables, the full endpoint and SSE event reference, `curl` smoke tests, test suite commands, and Render deployment configuration, see **[`backend/gateway/README.md`](./backend/gateway/README.md)**.

---

## Cross-Service Integration Readiness

| Component | Integration Interface | Auth & Timeout Contract | Readiness on This Branch |
|---|---|---|---|
| **Backend Gateway & DB** (`backend/gateway/`, `database/`) | Public `/api/v1/*` + `POST /mcp` JSON-RPC 2.0 + PostgreSQL 16+ / Supabase Session Pooler (`:6543`) | `X-API-Key` (SHA-256 `api_keys.key_hash`) · Gateway `25s` → DB `2.5s` | Complete; runs standalone with `WORKER_MOCK_MODE=true` |
| **Frontend Client** (`frontend/`) | Consumes public endpoints and typed SSE frames via [`contracts/openapi.yaml`](./contracts/openapi.yaml) and [`contracts/sse-events.schema.json`](./contracts/sse-events.schema.json) | `X-API-Key` + strict `CORS_ORIGINS` allowlist · UI `30s` budget | Contract-frozen and ready to target Gateway base URL |
| **FastAPI AI Worker** (external service) | Invoked by `workerClient.js` over [`contracts/internal-api.yaml`](./contracts/internal-api.yaml) (`5` `/internal/*` endpoints) | `X-Internal-Service-Token` · Worker `20s` → LLM `10s` budget | Ready to attach by setting `WORKER_BASE_URL` and `WORKER_MOCK_MODE=false` |
