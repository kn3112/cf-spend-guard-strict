# Free Plan Mode & Upgrade Readiness Advisor — Design Spec

**Date:** 2026-12-16  
**Repository:** `kn3112/cf-spend-guard-strict`  
**Selected Approach:** Option A — Full Free-Tier Monitor + Upgrade Readiness Advisor + Paid `$5` Simulation + Free-mode KV-write Throttling.

## 1. Goals

1. Let the user run `cf-spend-guard` on a **Cloudflare Workers Free** account without paying `$5/mo` yet, monitoring real usage against official Dec 2026 Free Tier quotas.
2. Answer **"Do I need to upgrade to the `$5/mo` Paid plan yet?"** directly in the Dashboard using an **Upgrade Readiness Advisor** that compares today's UTC usage, cycle daily peaks, per-invocation CPU peaks, and account-wide static caps against Free limits, alongside the exact estimated Paid bill (`$5.00 + $X.XX` overage).
3. **Never auto-stub Workers in Free mode** (Cloudflare Free enforces hard rejections instead of billing overage). Keep manual Stub / Kill-All / Restore controls available and allow instant 1-variable switching to `PLAN_MODE = "paid"` whenever the user upgrades.
4. **Protect the 1,000 KV writes/day Free account quota** by throttling cron KV writes in Free mode from ~864 writes/day down to `<= 120` writes/day.

## 2. Configuration (`src/config.ts`, `wrangler.jsonc`)

| Variable | Default | Validation | Purpose |
| --- | --- | --- | --- |
| `PLAN_MODE` | `"paid"` (unset fallback); `"free"` in live `wrangler.jsonc` | `"free" \| "paid"` | Controls auto-kill behavior, default Dashboard view, and Free KV write throttling |
| `FREE_WARN_PCT` | `"70"` | `0 < FREE_WARN_PCT < FREE_CRIT_PCT <= 100` | Free-tier alert/advisor warning threshold (%) |
| `FREE_CRIT_PCT` | `"90"` | `0 < FREE_WARN_PCT < FREE_CRIT_PCT <= 100` | Free-tier critical alert/advisor threshold (%) |
| `FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES` | `"15"` | finite number `0 <= n <= 1440` | Minimum interval between `LAST_SNAPSHOT` cron writes in Free mode (`0` disables throttling) |

Paid budget vars (`BASE_PLAN_USD`, `TOTAL_BUDGET_USD`, `WARN_OVERAGE_USD`, `SOFT_KILL_OVERAGE_USD`, `HARD_KILL_OVERAGE_USD`) remain validated in both modes so Paid `$5` Simulation always works and switching to `"paid"` requires changing only `PLAN_MODE`.

## 3. Data Collection (`src/collector.ts`)

Verified live against Cloudflare `/graphql` on 2026-12-16 with zero schema errors:

- Add `date` to `dimensions` on `workers`, `pages`, `d1Ops`, `kvOps`, `doInvocations`, `doPeriodic`, `queues`, and `workflows` (same single query batch, zero extra API calls).
- Add `max { cpuTime }` and `quantiles { cpuTimeP99 }` (both in microseconds `µs`, converted `/ 1000` to `ms`) on `workersInvocationsAdaptive`.
- Parse UTC day buckets (`bin.slice(0, 10)`) from `/workers/observability/usage` `breakdown` for daily Observability ingestion GB.
- Accumulate both existing cycle totals and `raw.daily` maps (per UTC date) plus account resource counts (`d1DatabaseCount`, `kvNamespaceCount`) and per-Worker `maxCpuUs` / `p99CpuUs`.

## 4. Official Dec 2026 Free Tier Limits (`src/free-tier.ts`)

| Service | Metrics & Official Free Limits | Window |
| --- | --- | --- |
| **Workers** | `100,000` req (pooled with Pages Functions); `10 ms` CPU max/invocation (P99 noted) | Daily UTC / Per invocation |
| **D1** | `5,000,000` rows read; `100,000` rows written; `5 GB` total storage; `500 MB` max/DB; `10` DBs max | Daily UTC / Account total |
| **Workers KV** | `100,000` reads; `1,000` writes; `1,000` deletes; `1,000` lists; `1 GB` total storage | Daily UTC / Account total |
| **Durable Objects** | `100,000` req; `13,000` GB-s; `5,000,000` SQLite rows read; `100,000` SQLite rows written; `5 GB` SQLite storage (legacy KV DO flagged Paid-only) | Daily UTC / Account total |
| **R2** | `10 GB-mo` storage; `1,000,000` Class A; `10,000,000` Class B | Monthly |
| **Queues** | `10,000` ops | Daily UTC |
| **Workflows** | `3,000` steps | Daily UTC |
| **Vectorize** | `30,000,000` queried dims; `5,000,000` stored dims (noted Paid requirement) | Monthly / Total |
| **Workers AI** | `10,000` neurons | Daily UTC |
| **Observability** | `0.5 GB` ingestion (7-day retention) | Daily UTC |
| **Pages Functions** | `100,000` req (pooled with Workers) | Daily UTC |
| **Workers Builds** | `3,000` build minutes | Monthly |

### Upgrade Readiness Advisor Verdicts

- `upgrade_recommended`: Any metric `>= 100%` (today or cycle peak, or legacy KV DO in use) **or** `>= 2` metrics `>= FREE_CRIT_PCT` (90%).
- `consider_paid`: No exceeded metrics, but at least 1 metric `>= FREE_WARN_PCT` (70%).
- `stay_free`: All metrics `< FREE_WARN_PCT`.
- Always displays `estimatedPaidMonthlyUsd = basePlanUsd + pricing.totalOverageUsd` and sorted reasons.

## 5. Engine, Alerting & Free-Mode KV Throttling (`src/engine.ts`, `src/alerts.ts`)

When `config.planMode === "free"`:
1. **No auto-kill:** `evaluateSpendGuard` never invokes `killScript` automatically (manual `/api/kill`, `/api/kill-all`, `/api/restore` still work). Any manually-stubbed Worker redeployed by CI is logged as `ci_redeployed_under_limit` without re-killing.
2. **Free-tier alerts:** When `!readOnly && !adHocDryRun` and `freeTier.todayStatus` is `warn` / `critical` / `exceeded`, emit a deduped alert (`free_warn` / `free_crit`, keyed by UTC date + status + breaching keys) and append a deduped audit event (`free_quota_warn` / `free_quota_crit`).
3. **Cron KV-write throttling (`actor === "cron"`):**
   - Skip writing `PREV_METRICS` (saves 288 writes/day).
   - Write `LAST_SNAPSHOT` only if no prior Free snapshot exists, `>= FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES` (15m) elapsed since `previousSnapshot.capturedAt`, `freeTier.todayStatus` worsened, or new audit events occurred (`<= 96` writes/day).
   - Write `DAILY:YYYY-MM-DD` only when UTC date changed or `>= 60` minutes elapsed since `previousSnapshot.lastDailyWriteAt` (`<= 24` writes/day).
   - Explicit API calls (`GET /api/overview?refresh=1`, non-dry `POST /api/check`) always persist immediately.

## 6. Dashboard UI (`public/`)

- **Topbar:** Active plan mode pill (`FREE MODE` / `PAID MODE`).
- **Hero View Switcher:** Accessible segmented buttons (`Free Tier Quotas` ↔ `Paid $5 Simulation`), defaulting to `snapshot.planMode`.
- **Free View Hero:** Free status badge (`OK` / `WARN` / `CRITICAL` / `EXCEEDED`), highest quota `%`, live `00:00 UTC` daily reset countdown, KV-throttling note, and **Upgrade Readiness Advisor** card listing verdict, estimated Paid monthly cost, and concrete reasons.
- **12 Service Cards (Free View):** Native `<progress>` meters styled with custom properties, `Today UTC` vs `Cycle Peak` values & dates, static caps (`9 / 10 DBs`, `500 MB/DB`), and per-invocation CPU max/P99 warnings.
- **Workers Explorer Table:** Adds `Max / P99 CPU` column so high-CPU Workers exceeding `10 ms` are immediately sortable and visible.
- **Paid View:** Retains full `$5 + $X.XX / $6` gauge and 12 Paid service cards, plus a simulation banner when running in `PLAN_MODE = "free"`.
