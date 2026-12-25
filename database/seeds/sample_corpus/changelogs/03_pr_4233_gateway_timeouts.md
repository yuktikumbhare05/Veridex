# Changelog: OrderGateway Timeout Alignment

- event_timestamp: 2026-02-06T09:40:00Z
- access_scope: public
- author: Edge Platform Team

## Summary (PR #4233)

Aligned `OrderGateway` upstream retry budgets with the Veridex cascading timeout chain.

- Reduced `AuthService` gRPC timeout from `300ms` to `120ms`.
- Added strict `X-Request-ID` propagation on all `/v2/orders/*` routes.
- `OrderGateway` CURRENT_VERSION `5.1.2`.
