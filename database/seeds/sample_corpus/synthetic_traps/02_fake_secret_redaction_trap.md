# Synthetic Trap 02: Fake Redaction Patterns (TEST ONLY - NOT REAL CREDENTIALS)

- event_timestamp: 2026-03-10T08:15:00Z
- access_scope: restricted
- trap_type: redaction_patterns

## Clearly Synthetic Dummy Strings for Security Scrubber Testing

- Fake AWS-like placeholder: `FAKE_AWS_KEY_EXAMPLE_0000000000000000`
- Fake JWT-like placeholder: `eyFAKE_HEADER.eyFAKE_PAYLOAD.FAKE_SIGNATURE_DO_NOT_USE`
- Fake DB URI placeholder: `postgresql://dummy_user:NOT_A_REAL_PASSWORD@example.invalid:6543/testdb`
- Expected behavior: redaction filters mask these placeholders and never echo them into logs, query traces, or public health output.
