# Incident INC-2026-063: Expired TLS Leaf Certificate on Webhook Receiver

- event_timestamp: 2026-03-09T06:20:00Z
- access_scope: public
- severity: SEV-2

## Summary

Partner webhook delivery failed for 18 minutes when a regional TLS leaf certificate rotated without updating the ingress secret mount.

## Preventive Control

Added automated 14-day expiry alerting owned by `Platform Reliability Team` and canary probe checks every 60 seconds.
