# Changelog: veridex-cache-client v3.1.0 Bump

- event_timestamp: 2026-02-02T14:10:00Z
- access_scope: internal
- author: Identity Team

## Summary (PR #4182)

`AuthService` upgraded `veridex-cache-client` from `2.9.4` to `3.1.0` to enable pipelined JWT revocation checks against `RedisPool`.

## Multi-Hop Clue #2

In `veridex-cache-client` `3.1.0`, the default `close_on_timeout` behavior changed from `true` to `false`. When a Redis command hits the `500ms` socket timeout, the half-open connection is returned to `RedisPool` instead of being discarded.

- `PR-4182` MODIFIED_BY `Identity Team`.
- `AuthService` DEPENDS_ON `veridex-cache-client`.
- `veridex-cache-client` CURRENT_VERSION `3.1.0`.
