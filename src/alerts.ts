import { CF_FETCH_TIMEOUT_MS } from "./cloudflare-api";
import type { ActionRecord, GuardStage, ResourceUsageItem, ServiceCostSummary } from "./types";

const DISCORD_MAX_LEN = 1900;
const TELEGRAM_MAX_LEN = 3900;
const DEFAULT_DEDUP_TTL_SECONDS = 86_400;
export const CRON_ERROR_DEDUP_TTL_SECONDS = 3_600;

function truncateMessage(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 15)}\n…[truncated]`;
}

async function sha256Hex16(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += (view[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

export async function buildAlertDedupKey(category: string, signature: string): Promise<string> {
  const safeCategory = category.replace(/[^a-z0-9_-]/gi, "_").slice(0, 20);
  const hash16 = await sha256Hex16(signature);
  return `ALERTED:${safeCategory}:${hash16}`;
}

export interface SendAlertOptions {
  ttlSeconds?: number;
  skipDedup?: boolean;
}

export interface SendAlertResult {
  sent: boolean;
  deduped: boolean;
  dedupKey: string;
  succeededChannels: string[];
  failedChannels: string[];
}

export async function sendAlert(
  env: Env,
  category: string,
  signature: string,
  message: string,
  options: SendAlertOptions = {},
): Promise<SendAlertResult> {
  const dedupKey = await buildAlertDedupKey(category, signature);
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_DEDUP_TTL_SECONDS;

  if (!options.skipDedup) {
    const already = await env.GUARD_KV.get(dedupKey);
    if (already !== null) {
      return {
        sent: false,
        deduped: true,
        dedupKey,
        succeededChannels: [],
        failedChannels: [],
      };
    }
  }

  const channels: Array<{ name: string; send: () => Promise<Response> }> = [];
  const webhookUrl = (env.ALERT_WEBHOOK ?? "").trim();
  if (webhookUrl) {
    const content = truncateMessage(message, DISCORD_MAX_LEN);
    channels.push({
      name: "webhook",
      send: () =>
        fetch(webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content, text: content }),
          signal: AbortSignal.timeout(CF_FETCH_TIMEOUT_MS),
        }),
    });
  }

  const tgToken = (env.TG_BOT_TOKEN ?? "").trim();
  const tgChatId = (env.TG_CHAT_ID ?? "").trim();
  if (tgToken && tgChatId) {
    const text = truncateMessage(message, TELEGRAM_MAX_LEN);
    channels.push({
      name: "telegram",
      send: () =>
        fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: tgChatId, text }),
          signal: AbortSignal.timeout(CF_FETCH_TIMEOUT_MS),
        }),
    });
  }

  if (channels.length === 0) {
    return {
      sent: false,
      deduped: false,
      dedupKey,
      succeededChannels: [],
      failedChannels: [],
    };
  }

  const succeededChannels: string[] = [];
  const failedChannels: string[] = [];

  const redact = (text: string): string => {
    let out = text;
    if (tgToken) out = out.replaceAll(tgToken, "[REDACTED_TG_TOKEN]");
    if (webhookUrl) out = out.replaceAll(webhookUrl, "[REDACTED_WEBHOOK]");
    return out;
  };

  await Promise.all(
    channels.map(async (channel) => {
      try {
        const res = await channel.send();
        // Always consume/cancel body to avoid leaking connections in Workers runtime.
        if (res.ok) {
          await res.body?.cancel();
          succeededChannels.push(channel.name);
        } else {
          const errText = await res.text().catch(() => "");
          failedChannels.push(channel.name);
          // Never log Telegram bot token or Discord webhook URL!
          console.error(
            JSON.stringify({
              message: "alert delivery failed",
              channel: channel.name,
              status: res.status,
              detail: redact(errText).slice(0, 200),
            }),
          );
        }
      } catch (err) {
        failedChannels.push(channel.name);
        const safeErr = err instanceof Error ? redact(err.message) : "network error";
        console.error(
          JSON.stringify({
            message: "alert request error",
            channel: channel.name,
            error: safeErr.slice(0, 200),
          }),
        );
      }
    }),
  );

  // Only persist dedup key AFTER at least one channel returned 2xx.
  const sent = succeededChannels.length > 0;
  if (sent && !options.skipDedup) {
    await env.GUARD_KV.put(dedupKey, "1", { expirationTtl: ttlSeconds });
  }

  return {
    sent,
    deduped: false,
    dedupKey,
    succeededChannels,
    failedChannels,
  };
}

export function formatStageAlert(params: {
  accountId: string;
  stage: GuardStage;
  basePlanUsd: number;
  totalOverageUsd: number;
  effectiveTotalBudgetUsd: number;
  dryRun: boolean;
  services: ServiceCostSummary[];
  topResources: ResourceUsageItem[];
  actions: ActionRecord[];
}): string {
  const icon =
    params.stage === "hard_kill"
      ? "🚨"
      : params.stage === "soft_kill"
        ? "🛑"
        : params.stage === "warn"
          ? "⚠️"
          : "ℹ️";
  const prefix = params.dryRun ? "[DRY-RUN] " : "";
  const totalEst = params.basePlanUsd + params.totalOverageUsd;

  const lines: string[] = [
    `${icon} ${prefix}CF Spend Guard [${params.accountId.slice(0, 8)}…] — Stage: ${params.stage.toUpperCase()}`,
    `Spend: $${params.basePlanUsd.toFixed(2)} base + $${params.totalOverageUsd.toFixed(4)} overage = $${totalEst.toFixed(4)} / $${params.effectiveTotalBudgetUsd.toFixed(2)}`,
  ];

  const activeServices = params.services
    .filter((s) => s.overageUsd > 0)
    .sort((a, b) => b.overageUsd - a.overageUsd);
  if (activeServices.length > 0) {
    lines.push("Services with overage:");
    for (const s of activeServices.slice(0, 6)) {
      lines.push(`• ${s.label}: $${s.overageUsd.toFixed(4)}`);
    }
  }

  if (params.topResources.length > 0) {
    lines.push("Top resources:");
    for (const r of params.topResources.slice(0, 5)) {
      lines.push(`• [${r.service}] ${r.name}: ${r.usageSummary} ($${r.overageUsd.toFixed(4)})`);
    }
  }

  if (params.actions.length > 0) {
    lines.push("Actions:");
    for (const a of params.actions.slice(0, 12)) {
      lines.push(
        `• ${a.script}: ${a.action} (${a.reason}${a.detail ? ` — ${a.detail}` : ""})`,
      );
    }
  }

  return lines.join("\n");
}

export function formatFreeTierAlert(params: {
  accountId: string;
  freeTier: import("./types").FreeTierEvaluation;
  dryRun: boolean;
}): string {
  const { freeTier } = params;
  const icon =
    freeTier.todayStatus === "exceeded"
      ? "🚨"
      : freeTier.todayStatus === "critical"
        ? "🛑"
        : "⚠️";
  const prefix = params.dryRun ? "[DRY-RUN] " : "";
  const lines: string[] = [
    `${icon} ${prefix}CF Spend Guard FREE Mode [${params.accountId.slice(0, 8)}…] — Today (${freeTier.todayDate} UTC): ${freeTier.todayStatus.toUpperCase()}`,
    `Peak today: ${freeTier.maxPctToday.toFixed(1)}% · Auto-kill: OFF (Free plan)`,
    `Upgrade Advisor: ${freeTier.upgradeAdvisor.verdict.toUpperCase()} (Paid estimate: $${freeTier.upgradeAdvisor.estimatedPaidMonthlyUsd.toFixed(4)}/mo)`,
  ];

  const topReasons = freeTier.upgradeAdvisor.reasons.slice(0, 8);
  if (topReasons.length > 0) {
    lines.push("Quotas near or over Free limits:");
    for (const r of topReasons) {
      lines.push(`• [${r.severity.toUpperCase()}] ${r.metric}: ${r.detail}`);
    }
  }

  return lines.join("\n");
}
