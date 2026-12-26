# RedisPool Connection Architecture

- event_timestamp: 2026-01-20T08:45:00Z
- access_scope: internal
- owner: Platform Reliability Team

## Pool Configuration

`RedisPool` fronts the regional session cache cluster (`redis-session-prod`) shared by `AuthService`, `OrderGateway` rate limiters, and `FeatureFlags`.

- `RedisPool` HOSTED_ON `elasticache-us-east-1`.
- `RedisPool` CURRENT_VERSION `7.2.4`.
- Default TCP keepalive: `60s`.
- Connection pool wait timeout: `500ms`.
- Idle eviction interval: `30s`.

## Blast Radius Note

Because `AuthService`, `OrderGateway`, and `FeatureFlags` all depend on `RedisPool`, any client-side connection leak immediately impacts checkout, authentication, and feature gating across `prod-core`.
