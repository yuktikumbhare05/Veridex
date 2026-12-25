# Incident INC-2026-041: Checkout 503 Storm & Half-Open Redis Sockets

- event_timestamp: 2026-02-14T19:42:00Z
- access_scope: internal
- severity: SEV-1

## Summary

Between `19:18Z` and `19:42Z`, `OrderGateway` returned HTTP `503` on 24% of `/v2/orders/capture` requests after `AuthService` exhausted its `RedisPool` client slots.

## Multi-Hop Clue #3

Crash logs showed `redis.exceptions.ConnectionError: Too many connections (250/250)` immediately after a transient network blip triggered `500ms` socket timeouts. Because `veridex-cache-client` `3.1.0` changed `close_on_timeout` to `false` (PR #4182), `AuthService` leaked half-open sockets back into `RedisPool`, stalling `OrderGateway` login and checkout.

- `INC-2026-041` CAUSED by `veridex-cache-client` `3.1.0` default change.
- Mitigation: explicitly set `close_on_timeout = true` and rolled back `AuthService` pool clients.
- Recovery time: `24 minutes`.
