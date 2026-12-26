# Synthetic Trap 04: Conflicting Single-Cardinality Host Claim

- event_timestamp: 2026-03-10T09:00:00Z
- access_scope: restricted
- trap_type: conflicting_edge

## Purpose

Intentionally asserts a conflicting `SINGLE`-cardinality edge for Conflict Radar testing:

- `PaymentsAPI` HOSTED_ON `gcp-us-central1` (conflicts with active `PaymentsAPI` HOSTED_ON `eks-us-east-1`).
- Reviewers should inspect this edge in the Conflict Radar and invalidate the erroneous claim with a documented reason.
