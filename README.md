# cf-spend-guard-strict

Fork of [mrgoonie/cf-spend-guard](https://github.com/mrgoonie/cf-spend-guard), MIT. Centralized early shutdown for a Workers Paid account targeting $5 base + at most $1 extra, **not a guaranteed $6 invoice cap**. Deploy once per account; no app code changes for ordinary Workers. Default is dry-run, with public endpoint disabled.

## Coverage

Account-wide D1 rows read (15 billion), rows written (30 million), Worker requests (7 million); estimated overage for these three metrics only ($0.20 trip); 15-minute rate forecast; one-minute cron; persistent latch on threshold or analytics failure; verified stub deployment and manual recovery. Logs are structured JSON via live tail; optional Telegram/webhook alerts. No automatic data deletion.

CPU is protected by Cloudflare's native Workers spending limit, not measured by this Guard. KV, R2, AI, D1 storage/count, Queues, Durable Objects, Pages Functions, direct REST access and other billable products are **not fully covered**. Do not use uncovered paid services if a strict budget is essential. See [operations](docs/OPERATIONS.md) and [change log](CHANGELOG.md).

## Quick start

1. Read the operations checklist; set native Workers and Durable Objects limits to $0.01 if available.
2. Install Wrangler using official Cloudflare instructions. Create a dedicated KV namespace: `wrangler kv namespace create GUARD_KV`. Fill account ID, KV ID and billing day (UTC, 1–28) in a local copy of wrangler.toml.
3. Create an account-scoped token with Account Analytics Read and Workers Scripts Edit. Keep it out of Git. Deploy with dry-run still true, then use `wrangler secret put CF_API_TOKEN` and a separate randomly generated `GUARD_ADMIN_KEY`. Optional secrets: TG_BOT_TOKEN, TG_CHAT_ID, ALERT_WEBHOOK.
4. Use `wrangler tail` to inspect results; verify telemetry against dashboard, exercise a disposable Worker, confirm rollback, then explicitly arm. Keep the public endpoint disabled unless using a protected custom route for administration/watchdog.
5. Run `npm run check && npm test` locally (Node 22, no runtime dependencies).

Never deploy this fork blindly to a live account. An armed guard may stop every in-scope Worker on a telemetry error. Rejected HTTP requests to a stub can still be billable. Read the limitations before arming.
