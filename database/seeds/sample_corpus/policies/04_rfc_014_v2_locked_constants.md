# RFC-014 v2: Locked Veridex v3.1 Reliability Constants

- event_timestamp: 2026-01-28T15:00:00Z
- access_scope: public
- status: ACTIVE

## Supersession

This specification SUPERSEDES `RFC-014 v1: Retrieval Timeout & Chunk Cap Baseline`.

## Locked Limits

- Chunk size: `500` tokens with `50` token overlap; max `300` chunks per document.
- Max upload size: `10 MB` (`.md`, `.txt`, `.json`, optional `.pdf`).
- Cascading timeout chain: UI `30s` -> Gateway `25s` -> Worker `20s` -> LLM `10s` -> DB `2.5s` (`2500ms`).
- Graph guardrails: `depth <= 3`, `fan-out <= 10`, `MAX_STEPS = 5`, strict cycle prevention.
