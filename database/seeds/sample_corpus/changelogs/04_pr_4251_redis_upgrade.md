# Changelog: RedisPool Cluster Upgrade 7.2.4

- event_timestamp: 2026-02-08T03:00:00Z
- access_scope: internal
- author: Platform Reliability Team

## Summary (PR #4251)

Upgraded `RedisPool` backing cluster from `7.0.12` to `7.2.4` across `elasticache-us-east-1`.

- Applied parameter group `veridex-redis-72-prod`.
- Kept `maxclients` at `250` per shard for session cluster safety.
- Zero downtime failover completed in `4.2s`.
