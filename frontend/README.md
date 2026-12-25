# React + Vite

This template provides a minimal setup to get React working in Vite with HMR and some Oxlint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the Oxlint configuration

If you are developing a production application, we recommend using TypeScript with type-aware lint rules enabled. Check out the [TS template](https://github.com/vitejs/vite/tree/main/packages/create-vite/template-react-ts) for information on how to integrate TypeScript and Oxlint's TypeScript related rules in your project.

## Environment configuration

Copy `.env.example` to `.env.local` for local development:

```env
VITE_API_BASE_URL=http://localhost:4000/api/v1
VITE_API_KEY=vx-dev-prod-core-reviewer
```

All requests use `frontend/src/services/apiClient.js`, which attaches the
`X-API-Key` header from `sessionStorage`/`localStorage` (falling back to
`VITE_API_KEY`).

## Query workspace streaming contract

The Query Workspace sends a `POST` request to `${VITE_API_BASE_URL}/query`
(default: `http://localhost:4000/api/v1/query`) with `Accept: text/event-stream`
and `X-API-Key` headers.

The request JSON strictly follows `contracts/openapi.yaml` (`QueryRequest`):
`{ query, workspace_id?, case_id?, as_of?, tier_override? }`.

- `as_of` is converted from `datetime-local` to ISO-8601 UTC and omitted if empty.
- `tier_override` is strictly one of `TIER_0_DIRECT`, `TIER_1_RERANKED`, `TIER_2_AGENTIC`, or omitted.

Each SSE frame uses JSON in its `data` field matching `contracts/sse-events.schema.json`:

| Event | Data |
| --- | --- |
| `status` | `{ "phase": "routing\|retrieving\|graph_hop\|verifying", "message"?: "...", "step"?: 0, "tier"?: "..." }` |
| `token` | `{ "delta": "..." }` |
| `citation` | `{ "type": "chunk\|edge", "id": "<uuid>", "verified": true, "document_id"?: "<uuid>", "source_uri"?: "...", "title"?: "...", "chunk_index"?: 0, "relation_type"?: "...", "source_entity"?: "...", "target_entity"?: "...", "snippet"?: "...", "temporal_confidence"?: "HIGH\|MEDIUM\|LOW" }` |
| `warning` | `{ "code": "CONFLICTING_EDGE\|DEGRADED_MODE\|LOW_TEMPORAL_CONFIDENCE", "message": "...", "details"?: {} }` |
| `done` | `{ "status": "completed\|insufficient_evidence\|partial_result\|timeout\|budget_exceeded", "trace_id": "<uuid>", "latency_ms": 0 }` |

Unknown SSE event types are ignored safely so the UI stays forward-compatible.
Stream and protocol errors are shown in the workspace rather than replaced with a
mock response.
