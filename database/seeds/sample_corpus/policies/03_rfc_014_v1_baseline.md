# RFC-014 v1: Retrieval Timeout & Chunk Cap Baseline

- event_timestamp: 2026-01-05T12:00:00Z
- access_scope: public
- status: SUPERSEDED

## Original Standard

- Chunk size: `800` tokens with `100` overlap (deprecated).
- Database statement timeout: `5000ms` (deprecated).
- Max graph traversal depth: `5` hops (deprecated).
- Replaced by RFC-014 v2 to eliminate tail-latency spikes and cyclic blowups.
