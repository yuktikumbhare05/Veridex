# Incident INC-2026-055: SessionStore Deadlock on Refresh Rotation

- event_timestamp: 2026-02-27T21:05:00Z
- access_scope: internal
- severity: SEV-3

## Summary

Concurrent mobile refresh calls caused row-level lock contention in `SessionStore` after the port `6543` pooler cutover increased effective request throughput.

## Resolution

Added `SELECT ... FOR UPDATE SKIP LOCKED` and enforced idempotent token rotation keyed by `(user_id, device_id)`.
