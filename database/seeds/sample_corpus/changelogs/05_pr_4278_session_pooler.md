# Changelog: SessionStore Migration to PgBouncer Port 6543

- event_timestamp: 2026-02-10T13:15:00Z
- access_scope: internal
- author: Data Infrastructure Team

## Summary (PR #4278)

Migrated `SessionStore` read/write traffic from direct port `5432` to `PgBouncer` IPv4 session pooler on port `6543`.

- `SessionStore` DEPENDS_ON `PgBouncer`.
- Observed 38% reduction in backend PostgreSQL connection spikes during peak hours.
- Prepared statement caching disabled in `SessionStore` ORM adapter.
