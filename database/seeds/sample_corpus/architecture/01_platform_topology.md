# Platform Core Topology Overview

- event_timestamp: 2026-01-10T09:00:00Z
- access_scope: public
- owner: Platform Reliability Team

## Service Dependency Graph

Veridex production traffic enters through `OrderGateway`, which depends on `AuthService` for JWT verification and `PaymentsAPI` for settlement.

- `OrderGateway` DEPENDS_ON `AuthService` (synchronous gRPC, 120ms deadline).
- `OrderGateway` DEPENDS_ON `PaymentsAPI` (HTTPS REST with idempotency key).
- `AuthService` DEPENDS_ON `RedisPool` for session token revocation checks.
- `AuthService` DEPENDS_ON `SessionStore` for durable refresh-token lookup.
- `PaymentsAPI` DEPENDS_ON `PgBouncer` for PostgreSQL transaction pooling.
- `PaymentsAPI` HOSTED_ON `eks-us-east-1`.
- `AuthService` OWNED_BY `Identity Team`.

## Multi-Hop Clue #1

`AuthService` uses the `redis-py` client library pinned via the shared `veridex-cache-client` package to communicate with `RedisPool`. Any regression in `RedisPool` max-connection handling or `veridex-cache-client` retry backoff directly propagates to `OrderGateway` login and checkout latency.
