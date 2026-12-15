# Operations / hướng dẫn vận hành

## Budget and scope

Target $6 before tax, not a contractual cap. This policy intentionally sacrifices availability. Cloudflare analytics is sampled and delayed; a sudden burst can exceed the allowance before a shutdown. The $0.20 estimator counts only D1 read/write and Worker requests. Other usage, taxes, storage and subscriptions are excluded. A 503 stub still executes a Worker and queue retries may incur charges.

Official pricing and limits (review before deployment):
- https://developers.cloudflare.com/workers/platform/pricing/
- https://developers.cloudflare.com/d1/platform/pricing/
- https://developers.cloudflare.com/billing/manage/spend-management/
- https://developers.cloudflare.com/workers/versions-and-deployments/

In Billing > Spend Management enable Workers and Durable Objects spending limits at $0.01 each; these are product limits, not account-wide caps. Set alerts at the lowest practical threshold. Native Workers pause may stop the guard itself. Do not enable paid KV/R2/AI/Queues/DO workloads without separate controls. Monitor D1 storage and database count separately; stopping Workers does not stop storage charges. Limit public routes with WAF/rate limits, CPU limits and indexed SQL. Disable unused routes, direct API tokens, and CI deployments during incident response. Do not use this as the sole control for an absolute $6 requirement.

## Deployment and staged acceptance

- Keep DRY_RUN=true and restrict GUARD_SCOPE to a disposable test Worker initially. A blank scope targets all ordinary Workers except names starting with cf-spend-guard and GUARD_NAME.
- Use a fresh KV namespace; do not reuse upstream restore records. Verify UTC billing day (1–28); dates 29–31 require manual code adaptation.
- Set a temporary tiny threshold in a sandbox account, trigger controlled traffic, check structured logs, alert receipt and latch. Then arm only for the disposable Worker and repeat; verify actual 503 and saved version. Restore and verify original response. Return thresholds to defaults and scope to blank only when satisfied.
- The guard has no automatic recovery. Its latch persists across billing cycles. Dry-run can latch too; after testing use a fresh KV namespace or clear STRICT:LATCH and STRICT:STATE only after inspecting the real dashboard and confirming no restore points.
- Keep Workers Logs persistence off by default to avoid additional log ingestion cost. Use wrangler tail for live JSON events. KV keeps latest state and restore records, not a permanent audit log. Export logs externally if needed with bounded retention.
- Optional Telegram or webhook alerts are retried at later checks if transport fails; no configured alert channel means no remote notifications. Repeated notices are limited to about 15 minutes. Never publish tokens or log webhook URLs.

## Status and external watchdog

Public workers.dev and preview URLs are disabled. If needed, configure an authenticated custom route, ideally behind Cloudflare Access. GET /status with x-guard-key set to GUARD_ADMIN_KEY is read-only and returns last check, mode, latch, reasons, and restore points. Never send CF_API_TOKEN as a header to this route. An independent monitor should check every few minutes and page the operator if state is missing, older than 5 minutes, latched, or has failures/actions errors. If guard unreachable, alert and manually apply native spending limits/block traffic. Run the supplied scripts/watchdog.mjs on an independent machine with GUARD_STATUS_URL and GUARD_ADMIN_KEY as environment variables; it exits nonzero on unhealthy status. Connect that exit code to your external monitoring/alert system. No external service is deployed by this repository.

## Recovery

1. Stop CI/deployment automation; disable the cron trigger and verify no in-flight invocation remains. Wait for KV propagation (normally 60s or more). Set MAINTENANCE_MODE=true, keep DRY_RUN=false. Do not run parallel restore calls.
2. Fix the root cause and verify dashboard usage is below warning thresholds (if not, wait for next billing cycle). Inspect restore points. POST /restore?script=NAME with x-guard-key; one Worker at a time. Guard refuses changed live versions or unsafe analytics. Last restored point clears the latch. If no restore points exist, clear STRICT:LATCH and STRICT:STATE manually only after safe usage is verified.
3. Confirm actual responses and original versions. Redeploy from known-good source before editing settings/secrets because stub is the latest uploaded version. Disable maintenance, restore cron, verify status. Keep native spending limits enabled.
4. Legacy KILLED entries without stubVersion require manual reconciliation; do not delete the only restore record. If the API fails or state is inconsistent, use Cloudflare dashboard versions to restore manually.

## Known limitations / blockers before production

- KV is eventually consistent, not a distributed lock. Overlapping cron runs, manual requests, CI and propagation can race. Never restore with cron enabled. For high-assurance production use a serialized durable controller or independent orchestrator and test failure modes.
- API schema and analytics accuracy must be validated against the actual account. Empty datasets can be legitimate or indicate delayed data. Current storage/billing/CPU/other service data are not automated. Inventory is ordinary Workers scripts only; DO exports/queue consumers may not be reliably detected by bindings/handlers. Keep such workers outside the armed scope and manage them separately. Version APIs can reject stubs; errors are reported, not considered successful. Queue stub retries are not a cost stop.
- A fail-safe trip on a transient analytics error can take the entire account offline. If KV or Cloudflare API itself is down, the guard cannot reliably enforce shutdown. No hard invoice cap or bounded overshoot.
- Per-minute cron ~43,200 checks/30 days, one heartbeat KV write and two reads each (plus a latch write on transition), plus alert/status/kill operations; counts against included usage. CPU and API rate limits may prevent completion at large scale.
- Native spending limits may stop guard invocations. External watchdog is a documented operator responsibility, not automatic enforcement.
- Do not enable unattended production enforcement before a disposable live test. CI uses mocked calls, not Cloudflare credentials or real deployments.
