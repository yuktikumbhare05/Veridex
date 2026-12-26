# Incident INC-2026-060: LedgerWorker Dead-Letter Spike

- event_timestamp: 2026-03-04T12:30:00Z
- access_scope: internal
- severity: SEV-2

## Summary

`LedgerWorker` sent `412` settlement jobs to `DEAD_LETTER` after hitting `max_attempts = 3` during an upstream bank webhook maintenance window.

## Recovery

Once webhook endpoints returned HTTP `200`, operators replayed jobs via `POST /api/v1/ingest/{jobId}/retry` in throttled batches of `5`. Zero ledger records were duplicated thanks to unique idempotency keys.
