# cf-spend-guard

An **all-in-one Account-Wide Cloudflare Spend Guard ($6/cycle cap)** and **Web Usage Dashboard** running as a single TypeScript Cloudflare Worker with zero changes required in your application Workers.

## Architecture

- **Single Worker (`cf-spend-guard`)** configured with [`wrangler.jsonc`](wrangler.jsonc):
  - **Cron Trigger (`*/5 * * * *`)**: collects usage across 12 Cloudflare services via GraphQL Analytics + REST APIs, prices accrued overage in USD (Dec 2026 Workers Paid rates), and runs a 3-stage spend guard.
  - **Static Web Usage Dashboard (`public/`)**: served through **Workers Static Assets** (free static requests, strict CSP with zero inline scripts/styles, `run_worker_first` only for `/api/*`, `/auth/*`, `/status`, `/kill`, `/restore`, `/check`).
  - **State in Workers KV (`GUARD_KV`) — NO Durable Objects inside the guard**: ensures the Dashboard and kill-switch stay 100% reachable even if Cloudflare's Native Durable Objects Spend Policy triggers.
  - **Observability**: Workers Logs (`head_sampling_rate: 1`) and Traces (`head_sampling_rate: 0.1`) enabled with structured JSON logging.

## 3-Stage Unified USD Budget ($5 Base + $1 Overage Cap = $6.00)

| Stage | Accrued Overage (Base) | Behavior |
| --- | --- | --- |
| **`ok`** | `< $0.50` | Saves `LAST_SNAPSHOT`, `DAILY:<YYYY-MM-DD>`, and `PREV_METRICS`. If a previously stubbed Worker is redeployed by CI while under limit, logs `ci_redeployed_under_limit` without re-killing. |
| **`warn`** | `$0.50 – < $0.80` | Sends detailed deduplicated alert (total spend, service breakdown, top 5 resources). No stubbing yet. |
| **`soft_kill`** | `$0.80 – < $0.95` | Stubs top actively spending Workers ranked by **active delta** vs. `PREV_METRICS` (covering >= 80% of stubbable active spend). **Never stubs idle Workers (`delta = 0`)** when static storage, Pages Functions, or unstubbable DOs cause overage. Immediately re-kills any stubbed Worker overwritten by CI. |
| **`hard_kill`** | `>= $0.95` | Stubs **all** stubbable in-scope Workers (always excluding `SELF_SCRIPT_NAME` and `CYCLE_OVERRIDE.exemptScripts`). Re-kills any CI-redeployed Worker. Keeps the Dashboard alive. |

## Free Plan Mode & Upgrade Readiness Advisor (`PLAN_MODE = "free"`)

If your Cloudflare account is still on the **Workers Free** plan (before subscribing to the `$5/mo` Workers Paid plan), set `"PLAN_MODE": "free"` in `wrangler.jsonc` (or Worker environment variables):

- **Official Dec 2026 Free Quotas across all 12 services:** tracks today's UTC usage, cycle daily peak, per-invocation CPU max/P99 vs. the `10 ms` Free limit, and account static caps (e.g., D1 `10` DBs max, `500 MB` max per DB, `100k` rows written/day, `5M` rows read/day; KV `1,000` writes/day; DO SQLite `100k` req/day; Observability `0.5 GB/day`).
- **Upgrade Readiness Advisor:** evaluates whether you can safely **Stay on Free**, **Consider Paid (`$5/mo`)**, or **Upgrade to Paid Recommended**, displaying concrete breached/near-limit reasons alongside the exact simulated Paid monthly bill (`$5.00 + $X.XX` overage).
- **Dashboard Plan Switcher:** toggle instantaneously between **Free Tier Quotas** and **Paid `$5` Simulation** views in the Web Dashboard.
- **No Auto-Kill in Free Mode:** sends deduplicated `free_warn` / `free_crit` alerts (default `FREE_WARN_PCT = "70"`, `FREE_CRIT_PCT = "90"`), never auto-stubs Workers (manual Stub/Restore remains available). Flip `"PLAN_MODE": "paid"` anytime you upgrade to enable 3-stage automatic kill-switch.
- **KV-Write Throttling (protects `1,000` KV writes/day Free cap):** skips `PREV_METRICS`, throttles `LAST_SNAPSHOT` cron writes to `FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES` (default `15` min), and writes `DAILY:<YYYY-MM-DD>` at most once per hour or on UTC date rollover (`<= 120` KV writes/day instead of ~864).

### Service-to-Worker Attribution (Stage 2)

| Service | Mapping & Guard Behavior |
| --- | --- |
| **Workers** | Direct by `scriptName` (`requests` pooled in 10M quota with Pages; CPU `cpuTimeUs / 1000` in ms). |
| **D1 / KV / R2 / Vectorize** | Maps active operational delta to Workers bound to that resource via `BINDING_CACHE:<script>` (KV hyphenated UUIDs from `kvStorageAdaptiveGroups` are normalized to 32-char lowercase hex). |
| **Durable Objects** | DO owner Workers are **unstubbable** (surfaced as prominent warnings), while **external caller Workers** holding `durable_object_namespace` bindings to that DO are stubbed early before the `$0.95` Native DO Spend Policy fires. |
| **Observability** | Maps highest log-ingesting `service` to the matching Worker. |
| **Workers AI** | Deducts `10,000` free neurons per UTC day before `$0.011 / 1k`; maps active delta to Workers with an `ai` binding and reports top `modelId`. |
| **Queues** | Joins `queueID -> queue_name` via `GET /queues`. Prioritizes stubbing **producers** in Stage 2 and only falls back to consumers when no stubbable producer exists (or in Stage 3) to minimize message loss from `max_retries`. |
| **Pages Functions / Workflows / Builds / Static Storage** | Marked **unstubbable** with explicit Dashboard and alert warnings. Pages Functions requests count toward the shared 10M quota, while `wallTime` is never added to Workers CPU billing (`cpuTimeP50` shown for reference only). |

## Setup

### 1. Create KV Namespace & Configure `wrangler.jsonc`

```bash
npx wrangler kv namespace create GUARD_KV
```

Update `wrangler.jsonc`:
- Set `kv_namespaces[0].id` to the created KV namespace ID.
- Set `vars.CF_ACCOUNT_ID` to your 32-character hexadecimal Cloudflare Account ID.
- Set `vars.BILLING_DAY` (`1–31`, UTC; automatically clamped to actual days in Feb/short months). On Cloudflare, your **first monthly paid subscription** anchors the billing renewal day for the whole account (check **Manage Account → Billing → Subscriptions**).
- Configure `vars.GUARD_SCOPE`:
  - Default `"-(staging|dev|beta)$"` only touches matching scripts.
  - To guard **every** stubbable Worker in the account (except `SELF_SCRIPT_NAME`), set **both** `"GUARD_SCOPE": ""` **and** `"ALLOW_ALL_SCOPE": "true"`.
- Optional: set `vars.R2_STANDARD_STORAGE_RATE` (`"0.015"` default; change to `"0.0185"` once your account moves to the 2027 R2 rate).
- Start with `"DRY_RUN": "true"` for your first cycle, verify reports, then switch to `"false"`.

### 2. Create Account API Token (`CF_API_TOKEN`)

Create a scoped **Account API Token** in the Cloudflare Dashboard with the narrowest permissions needed:

| Permission | Access | Required? | Purpose |
| --- | --- | --- | --- |
| **Account → Account Analytics** | Read | **Required** | GraphQL usage queries across Workers, Pages, D1, KV, DO, R2, Queues, Workflows, Vectorize, AI, Builds |
| **Account → Workers Scripts** | Edit | **Required** | List scripts, inspect deployments/versions/bindings, upload stub version, deploy kill/restore |
| **Account → D1** | Read | Recommended | Map D1 database UUIDs to friendly names in Dashboard & alerts |
| **Account → Workers KV Storage** | Read | Recommended | Map KV namespace IDs to friendly titles |
| **Account → Queues** | Read | Recommended | Join `queueID -> queue_name` and discover queue consumers |
| **Account → Workflows** | Read | Recommended | Identify Workflow owner scripts so they are marked protected/unstubbable |
| **Account → Vectorize** | Read | Optional | Read stored vector dimensions for Vectorize v2 |
| **Account → Workers Observability** | Read | Optional | Fetch `/workers/observability/usage` log ingestion & per-service attribution |
| **Account → Billing** | Read | Optional | Display live Native Spend Policies status on Dashboard |

> Missing optional permissions soft-skip gracefully and appear as status badges on the Dashboard without breaking core Workers/D1/KV/DO protection.

### 3. Deploy & Set Secrets

`GUARD_API_KEY` is completely separate from `CF_API_TOKEN` (the guard **never** falls back to `CF_API_TOKEN`).

```bash
npx wrangler deploy

# Required secrets
npx wrangler secret put CF_API_TOKEN
npx wrangler secret put GUARD_API_KEY

# Optional alert channels
npx wrangler secret put ALERT_WEBHOOK   # Discord / Slack webhook URL
npx wrangler secret put TG_BOT_TOKEN    # Telegram bot token
npx wrangler secret put TG_CHAT_ID      # Telegram chat or channel ID
```

### 4. Configure Cloudflare Native Spend Policies (Defense in Depth)

Workers that define Durable Object classes cannot be replaced by an ES module stub (migrations would break). Pair this guard with Cloudflare's native platform spend policies via **Cloudflare Dashboard → Manage Account → Billing → Spend Management** (and **Billing → Billable Usage → Budget Alerts** for account-wide email alerts covering D1/KV/Observability), or via the official `cf` CLI:

```bash
# Hard backstop for Durable Objects at $0.95 overage (95 cents)
cf billing spend-policies create \
  --name 'Durable Objects $0.95 limit' \
  --product-id durable_objects \
  --enabled true \
  --threshold-cents 95 \
  --action usage_block \
  --notification-email <your-email>

# Secondary platform backstop for Workers at $1.50 overage (150 cents)
# Set above the guard's $0.95 hard-kill so cf-spend-guard stays reachable first.
cf billing spend-policies create \
  --name 'Workers $1.50 limit' \
  --product-id workers \
  --enabled true \
  --threshold-cents 150 \
  --action usage_block \
  --notification-email <your-email>
```

## Mid-Cycle Recovery

When a Worker is stubbed mid-cycle and you need to bring traffic back immediately:

1. **Grant temporary headroom or exempt the fixed Worker** via the Dashboard **Temp Headroom** modal or `POST /api/budget-override`.
   - Stored in `CYCLE_OVERRIDE:<YYYY-MM-DD>` (TTL 35 days).
   - Shifts effective Warn / Soft-Kill / Hard-Kill thresholds by `+extraOverageUsd` for the **current billing cycle only** and **automatically resets to `$6.00`** on the next billing cycle without editing `wrangler.jsonc` or redeploying.
2. **Restore** via the Dashboard **Restore…** modal or `POST /api/restore`:
   - Choose `target: "redeployed"` if CI already pushed a fix while the Worker was stubbed (the guard preserves the original `previous` version and tracks `redeployedVersion`), or `target: "previous"` for the original pre-kill version.
   - If overage is still `>= effectiveSoftKill` without headroom/exemption, the API returns `warning: "overage_still_above_threshold"`.

## CLI & HTTP API Reference

Authenticate using either a browser session cookie (`POST /auth/login`) or the header `x-guard-key: $GUARD_API_KEY`.

```bash
# Read-only status & overview (NEVER triggers kill or alerts)
curl -H "x-guard-key: $GUARD_API_KEY" https://<guard>.workers.dev/status
curl -H "x-guard-key: $GUARD_API_KEY" "https://<guard>.workers.dev/api/overview?refresh=1"
curl -H "x-guard-key: $GUARD_API_KEY" https://<guard>.workers.dev/api/history

# Run dry-run evaluation without stubbing
curl -X POST https://<guard>.workers.dev/api/check \
  -H "x-guard-key: $GUARD_API_KEY" -H "Content-Type: application/json" \
  -d '{"dryRun":true}'

# Manual stub one Worker (must be in scope and stubbable)
curl -X POST https://<guard>.workers.dev/api/kill \
  -H "x-guard-key: $GUARD_API_KEY" -H "Content-Type: application/json" \
  -d '{"script":"my-app-staging","reason":"manual test"}'

# Emergency kill-all (explicit confirmation required)
curl -X POST https://<guard>.workers.dev/api/kill-all \
  -H "x-guard-key: $GUARD_API_KEY" -H "Content-Type: application/json" \
  -d '{"confirm":"KILL_ALL","reason":"runaway spike"}'

# Restore one or all Workers (target: "previous" | "redeployed")
curl -X POST https://<guard>.workers.dev/api/restore \
  -H "x-guard-key: $GUARD_API_KEY" -H "Content-Type: application/json" \
  -d '{"script":"my-app-staging","target":"previous"}'

# Grant temporary mid-cycle headroom (+$2.00) and exempt a critical Worker
curl -X POST https://<guard>.workers.dev/api/budget-override \
  -H "x-guard-key: $GUARD_API_KEY" -H "Content-Type: application/json" \
  -d '{"extraOverageUsd":2.0,"exemptScripts":["billing-api"],"note":"Release day"}'

# Clear stuck KILLED record (e.g. saved version expired past retention after CI redeploy)
curl -X POST https://<guard>.workers.dev/api/forget \
  -H "x-guard-key: $GUARD_API_KEY" -H "Content-Type: application/json" \
  -d '{"script":"old-worker"}'
```

## Important Operational Caveats

- **Queues `max_retries` & Dead Letter Queues (DLQ):** In Stage 2 (`soft_kill`), the guard prioritizes stubbing queue **producers** and leaves consumers running so queued messages drain cleanly. In Stage 3 (`hard_kill`), stubbed queue consumers call `batch.retryAll({ delaySeconds: 43200 })`. Configure a **DLQ** and adequate `max_retries` on critical queues so delayed retries during a Hard Kill never drop messages.
- **Workers Version Retention (30 days / 100 versions):** Cloudflare retains a bounded history of uploaded versions (typically 30 days / 100 versions). If a Worker remains stubbed past version retention and `POST /api/restore` returns `404`, redeploy the Worker from source/CI and call `POST /api/forget` (or click **Forget** in the Dashboard) to clear the stuck `KILLED:<script>` KV record.
- **Wrangler `[env.<name>]` Non-Inheritance:** Named Wrangler environments do **not** inherit top-level `vars` or `kv_namespaces`. Always copy every variable and KV binding into each `[env.<name>]` block. As a safety interlock, `validateConfig()` refuses an empty `GUARD_SCOPE` unless `ALLOW_ALL_SCOPE = "true"` is explicitly configured.
- **Post-Restore Secret/Settings Edits:** Because the stub remains the *latest uploaded* version even after rolling deployment back to `previous`, run a normal CI/Wrangler deploy from source before running `wrangler secret put` or editing Worker settings in the Cloudflare Dashboard.
- **Analytics Lag:** Cloudflare GraphQL analytics lag by several minutes and billing cycles are evaluated in UTC. Treat USD figures as operational estimates and pair with Cloudflare Billing Budget Alerts + Native Spend Policies.

## Local Development & Verification

```bash
npm install
npm run types             # Regenerate worker-configuration.d.ts from wrangler.jsonc
npm run typecheck         # Strict TypeScript check
npm test                  # Vitest suite inside real workerd runtime (@cloudflare/vitest-plugin)
npx wrangler deploy --dry-run
```

## License

MIT
