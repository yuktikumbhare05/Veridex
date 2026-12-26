# PgBouncer Pooling Topology

- event_timestamp: 2026-01-22T10:15:00Z
- access_scope: internal
- owner: Data Infrastructure Team

## Settings

`PgBouncer` sits in front of the primary PostgreSQL 16 cluster and exposes session pooling on port `6543` for IPv4 clients.

- `PgBouncer` HOSTED_ON `rds-proxy-vpc-a`.
- `PgBouncer` CURRENT_VERSION `1.22.1`.
- `default_pool_size = 20`, `reserve_pool_size = 5`, `query_wait_timeout = 2500ms`.
- Consumers: `PaymentsAPI`, `SessionStore`, and `LedgerWorker`.

## Operational Rule

Prepared statements are disabled in transaction pooling mode. Long-running analytics queries must route to the read replica and never hold a `PgBouncer` server slot longer than `2500ms`.
