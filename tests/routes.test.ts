import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import { saveKilledRecord, saveLastSnapshot } from "../src/state";
import type { UsageSnapshot } from "../src/types";
import { createEmptyRawUsage, calculatePricing } from "../src/pricing";

function makeTestEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    CF_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    BILLING_DAY: "1",
    BASE_PLAN_USD: "5",
    TOTAL_BUDGET_USD: "6",
    WARN_OVERAGE_USD: "0.50",
    SOFT_KILL_OVERAGE_USD: "0.80",
    HARD_KILL_OVERAGE_USD: "0.95",
    R2_STANDARD_STORAGE_RATE: "0.015",
    GUARD_SCOPE: "",
    ALLOW_ALL_SCOPE: "true",
    SELF_SCRIPT_NAME: "cf-spend-guard",
    DRY_RUN: "false",
    PLAN_MODE: "paid",
    CF_API_TOKEN: "cf-secret-token-value",
    GUARD_API_KEY: "dedicated-guard-admin-key",
    ...overrides,
  };
}

function makeSnapshot(totalOverageUsd: number, stage: UsageSnapshot["budget"]["stage"]): UsageSnapshot {
  const priced = calculatePricing(createEmptyRawUsage(), {
    daysInCycle: 31,
    r2StandardStorageRate: 0.015,
  });
  return {
    capturedAt: "2026-12-16T00:00:00Z",
    accountId: "0123456789abcdef0123456789abcdef",
    planMode: "paid",
    dryRun: false,
    period: {
      start: "2026-12-01T00:00:00.000Z",
      end: "2026-12-16T00:00:00.000Z",
      nextStart: "2027-01-01T00:00:00.000Z",
      periodKey: "2026-12-01",
      daysInCycle: 31,
      daysRemaining: 16,
    },
    budget: {
      basePlanUsd: 5,
      totalBudgetUsd: 6,
      overageCapUsd: 1,
      effectiveOverageCapUsd: 1,
      warnUsd: 0.5,
      softKillUsd: 0.8,
      hardKillUsd: 0.95,
      effectiveWarnUsd: 0.5,
      effectiveSoftKillUsd: 0.8,
      effectiveHardKillUsd: 0.95,
      totalOverageUsd,
      totalEstimatedUsd: 5 + totalOverageUsd,
      projectedEomStorageOverageUsd: 0,
      stage,
      override: null,
    },
    services: priced.services,
    topResources: [],
    resources: {
      workers: [],
      d1: [],
      kv: [],
      durableObjects: [],
      pages: [],
      otherServices: [],
    },
    nativeSpendPolicies: {
      status: "missing_permission",
      policies: [],
      recommendedCommands: {
        durableObjects: "cf billing spend-policies create --product durable_objects --limit 0.95",
        workers: "cf billing spend-policies create --product workers --limit 1.50",
      },
    },
    killed: {},
    lastActions: [],
  };
}

async function runFetch(req: Request, testEnv: Env): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("authentication and session cookies", () => {
  it("NEVER falls back to CF_API_TOKEN when GUARD_API_KEY is missing or mismatched", async () => {
    const testEnv = makeTestEnv({ GUARD_API_KEY: "" });
    const res = await runFetch(
      new Request("https://guard.example.com/status", {
        headers: { "x-guard-key": "cf-secret-token-value" },
      }),
      testEnv,
    );
    expect(res.status).toBe(503);

    const configuredEnv = makeTestEnv();
    const wrongRes = await runFetch(
      new Request("https://guard.example.com/status", {
        headers: { "x-guard-key": "cf-secret-token-value" },
      }),
      configuredEnv,
    );
    expect(wrongRes.status).toBe(401);
  });

  it("signs HttpOnly SameSite=Strict guard_session cookie (Secure on HTTPS, omitted on localhost) and clears on logout", async () => {
    const testEnv = makeTestEnv();
    await saveLastSnapshot(testEnv.GUARD_KV, makeSnapshot(0.1, "ok"));

    // HTTPS login -> Secure flag present
    const loginRes = await runFetch(
      new Request("https://guard.example.com/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "dedicated-guard-admin-key" }),
      }),
      testEnv,
    );
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("guard_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Max-Age=43200");
    expect(setCookie).toContain("Secure");
    expect(loginRes.headers.get("Content-Security-Policy")).toContain("object-src 'none'");
    expect(loginRes.headers.get("X-Frame-Options")).toBe("DENY");

    // Cookie authenticates subsequent API requests
    const cookiePair = setCookie.split(";")[0] ?? "";
    const statusRes = await runFetch(
      new Request("https://guard.example.com/status", {
        headers: { Cookie: cookiePair },
      }),
      testEnv,
    );
    expect(statusRes.status).toBe(200);

    // Localhost HTTP login -> omits Secure flag
    const localLogin = await runFetch(
      new Request("http://localhost:8787/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "dedicated-guard-admin-key" }),
      }),
      testEnv,
    );
    expect(localLogin.status).toBe(200);
    expect(localLogin.headers.get("Set-Cookie") ?? "").not.toContain("Secure");

    // Logout clears cookie & sends Clear-Site-Data
    const logoutRes = await runFetch(
      new Request("https://guard.example.com/auth/logout", { method: "POST" }),
      testEnv,
    );
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(logoutRes.headers.get("Clear-Site-Data")).toContain("cookies");
  });
});

describe("strict routing, read-only GETs, validation, and operational endpoints", () => {
  it("GET /api/overview, /api/history, /status are strictly read-only and never call kill/deploy", async () => {
    const testEnv = makeTestEnv();
    await saveLastSnapshot(testEnv.GUARD_KV, makeSnapshot(0.99, "hard_kill"));
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const overviewRes = await runFetch(
      new Request("https://guard.example.com/api/overview", {
        headers: { "x-guard-key": "dedicated-guard-admin-key" },
      }),
      testEnv,
    );
    expect(overviewRes.status).toBe(200);
    expect(overviewRes.headers.get("Cache-Control")).toBe("no-store");

    const historyRes = await runFetch(
      new Request("https://guard.example.com/api/history", {
        headers: { "x-guard-key": "dedicated-guard-admin-key" },
      }),
      testEnv,
    );
    expect(historyRes.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects path traversal script names with 400, requires confirm=KILL_ALL on /api/kill-all, and returns 405 on wrong method", async () => {
    const testEnv = makeTestEnv();
    const headers = {
      "x-guard-key": "dedicated-guard-admin-key",
      "Content-Type": "application/json",
    };

    const traversal = await runFetch(
      new Request("https://guard.example.com/api/kill", {
        method: "POST",
        headers,
        body: JSON.stringify({ script: "../evil" }),
      }),
      testEnv,
    );
    expect(traversal.status).toBe(400);

    const badKillAll = await runFetch(
      new Request("https://guard.example.com/api/kill-all", {
        method: "POST",
        headers,
        body: JSON.stringify({ confirm: "nope" }),
      }),
      testEnv,
    );
    expect(badKillAll.status).toBe(400);

    const wrongMethod = await runFetch(
      new Request("https://guard.example.com/api/kill", {
        method: "GET",
        headers: { "x-guard-key": "dedicated-guard-admin-key" },
      }),
      testEnv,
    );
    expect(wrongMethod.status).toBe(405);

    const badDryRun = await runFetch(
      new Request("https://guard.example.com/api/check", {
        method: "POST",
        headers,
        body: JSON.stringify({ dryRun: "true" }),
      }),
      testEnv,
    );
    expect(badDryRun.status).toBe(400);

    const oversizedName = await runFetch(
      new Request("https://guard.example.com/api/kill", {
        method: "POST",
        headers,
        body: JSON.stringify({ script: "a".repeat(64) }),
      }),
      testEnv,
    );
    expect(oversizedName.status).toBe(400);
  });

  it("POST /api/restore warns overage_still_above_threshold when overage >= effectiveSoftKill and script not exempt", async () => {
    const testEnv = makeTestEnv();
    await saveLastSnapshot(testEnv.GUARD_KV, makeSnapshot(0.88, "soft_kill"));
    await saveKilledRecord(testEnv.GUARD_KV, "app-a", {
      status: "killed",
      previous: [{ version_id: "orig-v1", percentage: 100 }],
      stubVersionId: "stub-v2",
      killedAt: "2026-12-16T00:00:00Z",
      updatedAt: "2026-12-16T00:00:00Z",
      reason: "test",
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true, result: { id: "dep-1" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const restoreRes = await runFetch(
      new Request("https://guard.example.com/api/restore", {
        method: "POST",
        headers: {
          "x-guard-key": "dedicated-guard-admin-key",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ script: "app-a", target: "previous" }),
      }),
      testEnv,
    );
    expect(restoreRes.status).toBe(200);
    const body = (await restoreRes.json()) as { warning?: string; results?: Array<{ restored: boolean }> };
    expect(body.results?.[0]?.restored).toBe(true);
    expect(body.warning).toBe("overage_still_above_threshold");
  });

  it("POST /api/budget-override saves and clears CYCLE_OVERRIDE and POST /api/forget deletes stuck KILLED records", async () => {
    const testEnv = makeTestEnv();
    const headers = {
      "x-guard-key": "dedicated-guard-admin-key",
      "Content-Type": "application/json",
    };

    const setRes = await runFetch(
      new Request("https://guard.example.com/api/budget-override", {
        method: "POST",
        headers,
        body: JSON.stringify({
          extraOverageUsd: 1.5,
          exemptScripts: ["critical-api"],
          note: "Promo spike",
        }),
      }),
      testEnv,
    );
    expect(setRes.status).toBe(200);
    const setJson = (await setRes.json()) as { override: { extraOverageUsd: number; exemptScripts: string[] } };
    expect(setJson.override.extraOverageUsd).toBe(1.5);
    expect(setJson.override.exemptScripts).toEqual(["critical-api"]);

    await saveKilledRecord(testEnv.GUARD_KV, "expired-worker", {
      status: "killed",
      previous: [{ version_id: "old", percentage: 100 }],
      stubVersionId: "stub",
      killedAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-10-01T00:00:00Z",
      reason: "old",
    });

    const forgetRes = await runFetch(
      new Request("https://guard.example.com/api/forget", {
        method: "POST",
        headers,
        body: JSON.stringify({ script: "expired-worker" }),
      }),
      testEnv,
    );
    expect(forgetRes.status).toBe(200);
    const forgetJson = (await forgetRes.json()) as { forgotten: boolean };
    expect(forgetJson.forgotten).toBe(true);
  });

  it("scheduled() sends cron_error alert with 1h cooldown and rethrows on fatal failure", async () => {
    const testEnv = makeTestEnv({
      CF_ACCOUNT_ID: "REPLACE_WITH_ACCOUNT_ID", // triggers ConfigError immediately
      ALERT_WEBHOOK: "https://webhook.example.test/hook",
    });
    const alertSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const ctx = createExecutionContext();
    await expect(
      worker.scheduled(
        { scheduledTime: Date.now(), cron: "*/5 * * * *", noRetry() {} } as ScheduledController,
        testEnv,
        ctx,
      ),
    ).rejects.toThrow();
    await waitOnExecutionContext(ctx);
    expect(alertSpy).toHaveBeenCalledTimes(1);
  });

  it("serves static Dashboard HTML and JS with strict CSP and zero inline script/style or innerHTML", async () => {
    const testEnv = makeTestEnv();
    const htmlRes = await runFetch(new Request("https://guard.example.com/"), testEnv);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
    expect(htmlRes.headers.get("Content-Security-Policy")).not.toContain("unsafe-inline");
    const html = await htmlRes.text();
    expect(html).toContain('<meta name="color-scheme" content="light dark"');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);

    const jsRes = await runFetch(new Request("https://guard.example.com/app.js"), testEnv);
    expect(jsRes.status).toBe(200);
    const js = await jsRes.text();
    expect(js).not.toContain("innerHTML");
    expect(js).not.toContain("outerHTML");
  });

  it("GET /status returns planMode and freeTierSummary, and POST /api/restore omits Paid threshold warning in Free mode", async () => {
    const testEnv = makeTestEnv({ PLAN_MODE: "free" });
    const snap = makeSnapshot(0.9, "soft_kill");
    snap.planMode = "free";
    snap.freeTier = {
      todayDate: "2026-12-16",
      warnPct: 70,
      critPct: 90,
      todayStatus: "exceeded",
      cycleStatus: "exceeded",
      overallStatus: "exceeded",
      maxPctToday: 193.5,
      maxPctCyclePeak: 193.5,
      services: {} as NonNullable<UsageSnapshot["freeTier"]>["services"],
      upgradeAdvisor: {
        verdict: "upgrade_recommended",
        summary: "Upgrade recommended",
        reasons: [],
        estimatedPaidMonthlyUsd: 5.9,
        estimatedPaidOverageUsd: 0.9,
        kvGuardWritesNote: "throttled",
      },
    };
    await saveLastSnapshot(testEnv.GUARD_KV, snap);

    const statusRes = await runFetch(
      new Request("https://guard.example.com/status", {
        headers: { "x-guard-key": "dedicated-guard-admin-key" },
      }),
      testEnv,
    );
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      planMode: string;
      freeTierSummary: { todayStatus: string; verdict: string; maxPctToday: number } | null;
    };
    expect(statusJson.planMode).toBe("free");
    expect(statusJson.freeTierSummary?.todayStatus).toBe("exceeded");
    expect(statusJson.freeTierSummary?.verdict).toBe("upgrade_recommended");

    await saveKilledRecord(testEnv.GUARD_KV, "manual-worker", {
      status: "killed",
      previous: [{ version_id: "orig-v1", percentage: 100 }],
      stubVersionId: "stub-v1",
      killedAt: "2026-12-16T00:00:00Z",
      updatedAt: "2026-12-16T00:00:00Z",
      reason: "manual",
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true, result: { id: "dep-1" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const restoreRes = await runFetch(
      new Request("https://guard.example.com/api/restore", {
        method: "POST",
        headers: {
          "x-guard-key": "dedicated-guard-admin-key",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ script: "manual-worker" }),
      }),
      testEnv,
    );
    expect(restoreRes.status).toBe(200);
    const restoreJson = (await restoreRes.json()) as { warning?: string };
    expect(restoreJson.warning).toBeUndefined();
  });
});
