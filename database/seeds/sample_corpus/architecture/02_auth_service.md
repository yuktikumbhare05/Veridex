# AuthService Internals and Token Lifecycle

- event_timestamp: 2026-01-15T11:30:00Z
- access_scope: internal
- owner: Identity Team

## Responsibilities

`AuthService` issues short-lived 15-minute access tokens and validates revoked JWT IDs (`jti`) against `RedisPool`.

- Primary cache dependency: `RedisPool` (cluster mode, 250 max clients per shard).
- Persistent backing store: `SessionStore` accessed through `PgBouncer` on port `6543`.
- Current package version: `AuthService` CURRENT_VERSION `2.4.1`.
- Retry policy: 2 retries with exponential jitter capped at `150ms`.

## Failure Mode

If `RedisPool` drops idle connections or returns `READONLY`, `AuthService` fails closed for privileged `restricted` scopes and emits `auth.redis.degraded` telemetry before returning HTTP `503`.
