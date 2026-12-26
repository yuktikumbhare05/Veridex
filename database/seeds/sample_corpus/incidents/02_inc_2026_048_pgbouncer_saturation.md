# Incident INC-2026-048: PgBouncer Queue Saturation During Peak Settlement

- event_timestamp: 2026-02-19T16:10:00Z
- access_scope: internal
- severity: SEV-2

## Summary

Following PR #4209 (`PaymentsAPI` worker threads bumped from `16` to `32`), `PgBouncer` wait times spiked to `2450ms` and hit the `2500ms` `statement_timeout` ceiling.

## Timeline

- `15:50Z`: Checkout batch surge began.
- `15:54Z`: `pgbouncer_cl_waiting` reached `118`.
- `16:01Z`: Rolled back `PAYMENTS_WORKER_THREADS=16`.
- `16:06Z`: Queue drained; p95 latency returned to `185ms`.

## Root Cause

Concurrency doubling on `PaymentsAPI` exceeded `PgBouncer` `default_pool_size = 20` plus `reserve_pool_size = 5`.
