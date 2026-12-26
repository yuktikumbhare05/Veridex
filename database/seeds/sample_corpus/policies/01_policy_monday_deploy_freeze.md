# Policy (Monday Draft): Deployment Freeze & AuthService Ownership

- event_timestamp: 2026-03-02T09:00:00Z
- access_scope: internal
- doc_version: v1-monday

## Effective Policy (Superseded on Friday)

- `AuthService` OWNED_BY `Identity Team`.
- Standard production deploys are permitted Monday through Thursday from `10:00Z` to `18:00Z`.
- Emergency hotfixes require one reviewer approval.
- `PaymentsAPI` HOSTED_ON `eks-us-east-1`.
