# PaymentsAPI Settlement Pipeline

- event_timestamp: 2026-01-18T14:00:00Z
- access_scope: internal
- owner: Payments Core Team

## Data Flow

`PaymentsAPI` validates charge requests, records an immutable ledger entry through `PgBouncer`, and emits settlement events to `LedgerWorker`.

- `PaymentsAPI` DEPENDS_ON `PgBouncer` (transaction pooling, `max_client_conn = 400`).
- `PaymentsAPI` DEPENDS_ON `LedgerWorker` via asynchronous queue.
- `PaymentsAPI` OWNED_BY `Payments Core Team`.
- `PaymentsAPI` HAS_BUDGET `$42,000/month` (effective 2026-01-01).

## Latency SLA

Checkout authorization p95 must remain under `250ms`. Connection saturation on `PgBouncer` triggers circuit breaking after `5` consecutive `5000ms` checkout waits.
