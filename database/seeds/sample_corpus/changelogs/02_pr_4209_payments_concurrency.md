# Changelog: PaymentsAPI PgBouncer Pool Tune

- event_timestamp: 2026-02-04T11:05:00Z
- access_scope: internal
- author: Payments Core Team

## Summary (PR #4209)

Increased `PaymentsAPI` worker concurrency from `16` to `32` threads without raising `PgBouncer` `default_pool_size` above `20`.

- `PaymentsAPI` CURRENT_VERSION `4.8.0`.
- `PR-4209` MODIFIED_BY `Payments Core Team`.
- Rollout completed in `eks-us-east-1` at `11:22Z`.

## Rollback Plan

Revert `PAYMENTS_WORKER_THREADS` to `16` if `pgbouncer_wait_time_ms` p95 exceeds `1200ms` for 5 consecutive minutes.
