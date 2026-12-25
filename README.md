# Veridex

**Agentic RAG & Temporal Graph Memory Platform**

[![Branch](https://img.shields.io/badge/branch-backend--parmanand-0969DA)](./PROGRESS.md)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-339933?logo=node.js&logoColor=white)](./backend/gateway/package.json)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16%2B%20%7C%20pgvector-4169E1?logo=postgresql&logoColor=white)](./database/migrations/001_extensions.sql)
[![OpenAPI](https://img.shields.io/badge/OpenAPI-3.1.0-6BA539?logo=openapiinitiative&logoColor=white)](./contracts/openapi.yaml)
[![Vitest](https://img.shields.io/badge/Vitest-2.1.x-6E9F18?logo=vitest&logoColor=white)](./backend/gateway/vitest.config.js)

Veridex is an engineering and incident-intelligence platform combining hybrid lexical/vector retrieval with a bi-temporal knowledge graph. This branch (`backend-parmanand`) delivers the **contract-first backend infrastructure**: frozen OpenAPI/JSON Schema specifications, an idempotent PostgreSQL 16+ schema, the Express public API/SSE Gateway, golden evaluation assets, and seed corpora.

---

## Platform Architecture

```mermaid
flowchart LR
    UI["Frontend Client<br/>(HTTP + SSE)"] -->|"X-API-Key / CORS"| GW["Express API Gateway<br/>(backend/gateway)"]

    GW -->|"Parameterized SQL"| DB[("PostgreSQL 16+ / Supabase")]
    GW -->|"X-Internal-Service-Token<br/>(Live / Mock Fallback)"| Worker["FastAPI AI Worker"]

    Worker -.->|"Embeddings, Extraction,<br/>Tiered Query Execution"| DB
```

---

## Repository Structure

| Directory / File | Responsibility | Key References |
|---|---|---|
| [`backend/gateway/`](./backend/gateway/) | Public Express API Gateway, auth/RBAC middleware, Zod validators, Signal Triage, SSE broadcaster, Worker proxy client, Vitest suite, and Dockerfile. | [Gateway README](./backend/gateway/README.md) · [package.json](./backend/gateway/package.json) · [Dockerfile](./backend/gateway/Dockerfile) |
| [`contracts/`](./contracts/) | Frozen API, streaming, extraction, and constant contracts shared across Gateway, Frontend, and Worker. | [openapi.yaml](./contracts/openapi.yaml) · [internal-api.yaml](./contracts/internal-api.yaml) · [sse-events.schema.json](./contracts/sse-events.schema.json) · [graph-extraction.schema.json](./contracts/graph-extraction.schema.json) · [constants.json](./contracts/constants.json) |
| [`database/`](./database/) | Idempotent PostgreSQL 16+ DDL migrations, shell runners, dev workspace seed, and throttled engineering corpus loader (`27` docs). | [migrations/](./database/migrations/) · [migrate.sh](./database/scripts/migrate.sh) · [reset_dev_db.sh](./database/scripts/reset_dev_db.sh) · [sample_workspaces.sql](./database/seeds/sample_workspaces.sql) · [seed_runner.py](./database/seeds/seed_runner.py) |
| [`evals/datasets/`](./evals/datasets/) | Golden retrieval and synthesis evaluation datasets (`24` questions) grounded in `database/seeds/sample_corpus/`. | [direct_and_synthesis.json](./evals/datasets/direct_and_synthesis.json) |

> `frontend/` is also present in the repository as the separate client application; it is outside the scope of this branch's backend deliverables and integrates against the Gateway using the contracts above.

---

## Cross-Service Integration

| Component | Integration Interface | Auth & Timeout Contract | Readiness on This Branch |
|---|---|---|---|
| **Backend Gateway & DB** (`backend/gateway/`, `database/`) | Public `/api/v1/*` + `POST /mcp` JSON-RPC 2.0 + PostgreSQL 16+ / Supabase Session Pooler (`:6543`) | `X-API-Key` (SHA-256 `api_keys.key_hash`) · Gateway `25s` → DB `2.5s` | Complete; runs standalone with mock Worker fallback |
| **Frontend Client** (`frontend/`) | Consumes public endpoints and typed SSE frames via [`contracts/openapi.yaml`](./contracts/openapi.yaml) and [`contracts/sse-events.schema.json`](./contracts/sse-events.schema.json) | `X-API-Key` + strict CORS allowlist · UI `30s` budget | Contract-frozen and ready to target Gateway base URL |
| **FastAPI AI Worker** (external service) | Invoked by `workerClient.js` over [`contracts/internal-api.yaml`](./contracts/internal-api.yaml) (`5` `/internal/*` endpoints) | `X-Internal-Service-Token` · Worker `20s` → LLM `10s` budget | Ready to attach via live Worker URL |

---

## Documentation Index

- **[Gateway Service Engineering Reference](./backend/gateway/README.md)** — Gateway request/SSE flow, module layout, public endpoint and SSE event contracts, PostgreSQL schema/migrations and seeding, environment variables, local setup and `curl` smoke tests, Vitest suite, and Render deployment.
- **Frozen Contracts (`contracts/`)** — [Public OpenAPI 3.1](./contracts/openapi.yaml) · [Internal Worker OpenAPI](./contracts/internal-api.yaml) · [SSE Events Schema](./contracts/sse-events.schema.json) · [Graph Extraction Schema](./contracts/graph-extraction.schema.json) · [Locked Constants](./contracts/constants.json)
- **[Progress Log](./PROGRESS.md)** — Recorded deliverable verification and test status on this branch.
