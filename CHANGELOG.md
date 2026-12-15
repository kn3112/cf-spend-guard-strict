# Change log

## 0.1.0 — 2026-12-15

- Account-wide D1 and Worker request thresholds, strict validation, partial cost estimator, forecast, billing UTC handling.
- One-minute checks, persistent fail-safe latch, dry-run by default, separate control credential, structured logs and notifications.
- Restore point saved before deployment, retry pending actions, verify actual live version, reapply stub after deployment drift, guarded manual restoration.
- Node built-in unit tests, CI workflow, operational and rollback notes.
- Remaining: real-account smoke test, robust distributed serialization, independent watchdog deployment and automated coverage for other billable products. No hard invoice guarantee.
