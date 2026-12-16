// Augment Wrangler-generated Env with runtime secrets configured via `wrangler secret put`.
// Bindings (GUARD_KV, ASSETS) and vars are owned by `worker-configuration.d.ts` (`npm run types`).
interface SpendGuardSecrets {
  CF_API_TOKEN?: string;
  GUARD_API_KEY?: string;
  ALERT_WEBHOOK?: string;
  TG_BOT_TOKEN?: string;
  TG_CHAT_ID?: string;
}

declare namespace Cloudflare {
  interface Env extends SpendGuardSecrets {}
}

interface Env extends SpendGuardSecrets {}
