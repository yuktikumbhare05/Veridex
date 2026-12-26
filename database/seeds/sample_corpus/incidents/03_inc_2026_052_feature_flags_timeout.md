# Incident INC-2026-052: FeatureFlags Timeout Cascade

- event_timestamp: 2026-02-23T09:15:00Z
- access_scope: internal
- severity: SEV-2

## Summary

`FeatureFlags` shared `RedisPool` shard 2 with `AuthService`. A burst of uncached flag evaluations saturated the shard, adding `140ms` tail latency to `OrderGateway` requests and tripping the `120ms` `AuthService` deadline.

## Action Items

- Isolate `FeatureFlags` onto a dedicated read-through cache cluster.
- Add local in-memory TTL (`10s`) fallback for non-security flags.
