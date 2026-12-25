# React + Vite

This template provides a minimal setup to get React working in Vite with HMR and some Oxlint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the Oxlint configuration

If you are developing a production application, we recommend using TypeScript with type-aware lint rules enabled. Check out the [TS template](https://github.com/vitejs/vite/tree/main/packages/create-vite/template-react-ts) for information on how to integrate TypeScript and Oxlint's TypeScript related rules in your project.

## Query workspace streaming contract

The Query Workspace sends a `POST` request to `/api/query/stream` and expects a
`text/event-stream` response. Set `VITE_QUERY_STREAM_URL` to override the
endpoint. The request JSON contains `query`, `as_of`, `retrieval_tier`,
`search_filter`, `num_results`, `source_types`, and `document_filter`.

Each SSE frame uses JSON in its `data` field:

| Event | Data |
| --- | --- |
| `answer_delta` | `{ "text": "..." }` |
| `explanation` | `{ "text": "..." }` |
| `finding` | `{ "text": "...", "citation_ids": ["..."] }` |
| `citation` | `{ "id": "...", "claim": "...", "source": "...", "locator": "...", "excerpt": "..." }` |
| `confidence` | `{ "score": 0.0, "label": "..." }` |
| `blast_radius` | `{ "services": ["..."] }` |
| `done` | `{}` |
| `error` | `{ "message": "..." }` |

A `message` event may use a `type` property to identify one of the event types
above. Stream and protocol errors are shown in the workspace rather than
replaced with a mock response.
