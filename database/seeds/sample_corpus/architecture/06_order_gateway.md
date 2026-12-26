# OrderGateway Edge Routing Design

- event_timestamp: 2026-01-25T16:20:00Z
- access_scope: public
- owner: Edge Platform Team

## Overview

`OrderGateway` is the external API facade serving mobile and web clients for order placement, status lookup, and refunds.

- `OrderGateway` DEPENDS_ON `AuthService` for every authenticated route.
- `OrderGateway` DEPENDS_ON `PaymentsAPI` for `/v2/orders/capture`.
- `OrderGateway` DEPENDS_ON `FeatureFlags` for canary rollout gates.
- `OrderGateway` HOSTED_ON `eks-us-east-1`.
- `OrderGateway` OWNED_BY `Edge Platform Team`.

## Timeout Chain

Client timeout is `30s`, `OrderGateway` enforces `25s`, downstream services enforce `20s`, external provider calls enforce `10s`, and DB statements enforce `2.5s`.
