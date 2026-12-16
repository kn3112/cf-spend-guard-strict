import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import { buildAlertDedupKey, sendAlert } from "../src/alerts";

function makeAlertEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    CF_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    ALERT_WEBHOOK: "https://discord.example.test/api/webhooks/1/abc",
    TG_BOT_TOKEN: "999999:SUPER_SECRET_BOT_TOKEN_VALUE",
    TG_CHAT_ID: "-100123456",
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("alerts deduplication, truncation, and secret hygiene", () => {
  it("creates compact KV dedup keys (< 50 bytes) using 16-hex SHA-256", async () => {
    const hugeSig = "a".repeat(5_000);
    const key = await buildAlertDedupKey("soft_kill", hugeSig);
    expect(key).toMatch(/^ALERTED:soft_kill:[a-f0-9]{16}$/);
    expect(key.length).toBeLessThan(50);
  });

  it("writes KV dedup key ONLY after at least one alert channel returns 2xx", async () => {
    const testEnv = makeAlertEnv();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("telegram down", { status: 502 }));

    const firstAttempt = await sendAlert(testEnv, "warn", "sig-retry", "Budget warning!");
    expect(firstAttempt.sent).toBe(false);
    expect(firstAttempt.deduped).toBe(false);

    // Dedup key must NOT have been written when all channels failed
    const dedupKey = await buildAlertDedupKey("warn", "sig-retry");
    expect(await testEnv.GUARD_KV.get(dedupKey)).toBeNull();

    // Next attempt succeeds on Discord -> dedup key is written
    fetchSpy
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const secondAttempt = await sendAlert(testEnv, "warn", "sig-retry", "Budget warning!");
    expect(secondAttempt.sent).toBe(true);
    expect(await testEnv.GUARD_KV.get(dedupKey)).toBe("1");

    // Third attempt is deduplicated without hitting fetch
    const callsBefore = fetchSpy.mock.calls.length;
    const thirdAttempt = await sendAlert(testEnv, "warn", "sig-retry", "Budget warning!");
    expect(thirdAttempt.deduped).toBe(true);
    expect(fetchSpy.mock.calls.length).toBe(callsBefore);
  });

  it("truncates Discord payloads <= 1900 chars, Telegram <= 3900 chars, and never logs TG_BOT_TOKEN", async () => {
    const testEnv = makeAlertEnv();
    const bodies: Record<string, string> = {};
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const bodyStr = String(init?.body ?? "");
      if (url.includes("discord.example.test")) {
        bodies.discord = bodyStr;
        return new Response(null, { status: 204 });
      }
      if (url.includes("api.telegram.org")) {
        bodies.telegram = bodyStr;
        // Simulate failure to verify TG_BOT_TOKEN never appears in error logs
        return new Response("Forbidden", { status: 403 });
      }
      return new Response("not found", { status: 404 });
    });

    const longMessage = "X".repeat(5_000);
    await sendAlert(testEnv, "hard_kill", "sig-long", longMessage);

    const discordPayload = JSON.parse(bodies.discord ?? "{}") as { content: string };
    const telegramPayload = JSON.parse(bodies.telegram ?? "{}") as { text: string };
    expect(discordPayload.content.length).toBeLessThanOrEqual(1900);
    expect(telegramPayload.text.length).toBeLessThanOrEqual(3900);

    // Ensure no console.error output leaks TG_BOT_TOKEN
    for (const call of consoleErrSpy.mock.calls) {
      expect(call.join(" ")).not.toContain("SUPER_SECRET_BOT_TOKEN_VALUE");
    }
  });

  it("redacts ALERT_WEBHOOK URL secrets when webhook fetch throws", async () => {
    const testEnv = makeAlertEnv({
      ALERT_WEBHOOK: "https://discord.example.test/api/webhooks/12345/SUPER_SECRET_HOOK_TOKEN",
      TG_BOT_TOKEN: "",
      TG_CHAT_ID: "",
    });
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
      new Error("connect failed to https://discord.example.test/api/webhooks/12345/SUPER_SECRET_HOOK_TOKEN"),
    );

    await sendAlert(testEnv, "warn", "sig-webhook-err", "test");
    for (const call of consoleErrSpy.mock.calls) {
      expect(call.join(" ")).not.toContain("SUPER_SECRET_HOOK_TOKEN");
    }
  });
});
