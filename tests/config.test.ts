import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import {
  ConfigError,
  validateConfig,
  periodStart,
  getBillingPeriod,
  isValidScriptName,
  inScope,
  normalizeId,
} from "../src/config";
import {
  saveCycleOverride,
  getCycleOverride,
  deleteCycleOverride,
  appendAuditEvents,
  getAuditLog,
} from "../src/state";
import type { AuditEvent } from "../src/types";

function makeValidEnv(overrides: Partial<Env> = {}): Env {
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
    GUARD_SCOPE: "-(staging|dev)$",
    ALLOW_ALL_SCOPE: "false",
    SELF_SCRIPT_NAME: "cf-spend-guard",
    DRY_RUN: "false",
    PLAN_MODE: "",
    FREE_WARN_PCT: "",
    FREE_CRIT_PCT: "",
    FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES: "",
    CF_API_TOKEN: "cf-test-token",
    GUARD_API_KEY: "guard-test-key",
    ...overrides,
  };
}

describe("validateConfig", () => {
  it("parses valid configuration with unified USD thresholds", () => {
    const cfg = validateConfig(makeValidEnv());
    expect(cfg.accountId).toBe("0123456789abcdef0123456789abcdef");
    expect(cfg.billingDay).toBe(1);
    expect(cfg.basePlanUsd).toBe(5);
    expect(cfg.totalBudgetUsd).toBe(6);
    expect(cfg.overageCapUsd).toBeCloseTo(1.0, 6);
    expect(cfg.warnOverageUsd).toBeCloseTo(0.5, 6);
    expect(cfg.softKillOverageUsd).toBeCloseTo(0.8, 6);
    expect(cfg.hardKillOverageUsd).toBeCloseTo(0.95, 6);
    expect(cfg.r2StandardStorageRate).toBeCloseTo(0.015, 6);
    expect(cfg.scopeRegex).toBeInstanceOf(RegExp);
    expect(cfg.allowAllScope).toBe(false);
    expect(cfg.selfScriptName).toBe("cf-spend-guard");
    expect(cfg.dryRun).toBe(false);
  });

  it("supports configurable R2_STANDARD_STORAGE_RATE (e.g. 0.0185)", () => {
    const cfg = validateConfig(makeValidEnv({ R2_STANDARD_STORAGE_RATE: "0.0185" }));
    expect(cfg.r2StandardStorageRate).toBeCloseTo(0.0185, 6);
  });

  it("fails fast when CF_ACCOUNT_ID is a placeholder or invalid format", () => {
    for (const badId of ["REPLACE_WITH_ACCOUNT_ID", "", "   ", "<account-id>", "not-a-32-hex-id", "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"]) {
      expect(() => validateConfig(makeValidEnv({ CF_ACCOUNT_ID: badId }))).toThrow(ConfigError);
    }
  });

  it("fails fast on empty, NaN, or misordered budget thresholds", () => {
    const badConfigs: Array<Partial<Env>> = [
      { WARN_OVERAGE_USD: "" },
      { SOFT_KILL_OVERAGE_USD: "NaN" },
      { HARD_KILL_OVERAGE_USD: "Infinity" },
      { TOTAL_BUDGET_USD: "5" }, // cap === 0
      { TOTAL_BUDGET_USD: "4" }, // cap < 0
      { WARN_OVERAGE_USD: "0" }, // must be > 0
      { WARN_OVERAGE_USD: "0.80", SOFT_KILL_OVERAGE_USD: "0.80" }, // warn >= soft
      { SOFT_KILL_OVERAGE_USD: "0.95", HARD_KILL_OVERAGE_USD: "0.95" }, // soft >= hard
      { HARD_KILL_OVERAGE_USD: "1.05" }, // hard > cap ($1.00)
      { BILLING_DAY: "0" },
      { BILLING_DAY: "32" },
      { BILLING_DAY: "1.5" },
      { R2_STANDARD_STORAGE_RATE: "-0.01" },
    ];
    for (const bad of badConfigs) {
      expect(() => validateConfig(makeValidEnv(bad))).toThrow(ConfigError);
    }
  });

  it("rejects empty GUARD_SCOPE unless ALLOW_ALL_SCOPE is explicitly true", () => {
    expect(() =>
      validateConfig(makeValidEnv({ GUARD_SCOPE: "", ALLOW_ALL_SCOPE: "false" })),
    ).toThrow(ConfigError);

    const allowed = validateConfig(makeValidEnv({ GUARD_SCOPE: "", ALLOW_ALL_SCOPE: "true" }));
    expect(allowed.scopeRegex).toBeNull();
    expect(allowed.allowAllScope).toBe(true);
  });

  it("fails fast on invalid regex in GUARD_SCOPE", () => {
    expect(() => validateConfig(makeValidEnv({ GUARD_SCOPE: "[unclosed" }))).toThrow(ConfigError);
  });

  it("parses PLAN_MODE and Free-tier thresholds with backwards-compatible defaults", () => {
    const defaultCfg = validateConfig(makeValidEnv());
    expect(defaultCfg.planMode).toBe("paid");
    expect(defaultCfg.freeWarnPct).toBe(70);
    expect(defaultCfg.freeCritPct).toBe(90);
    expect(defaultCfg.freeSnapshotWriteIntervalMinutes).toBe(15);

    const freeCfg = validateConfig(
      makeValidEnv({
        PLAN_MODE: "free",
        FREE_WARN_PCT: "65",
        FREE_CRIT_PCT: "85",
        FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES: "20",
      }),
    );
    expect(freeCfg.planMode).toBe("free");
    expect(freeCfg.freeWarnPct).toBe(65);
    expect(freeCfg.freeCritPct).toBe(85);
    expect(freeCfg.freeSnapshotWriteIntervalMinutes).toBe(20);
  });

  it("rejects invalid PLAN_MODE, Free percentages, or write interval values", () => {
    const badConfigs: Array<Partial<Env>> = [
      { PLAN_MODE: "enterprise" },
      { FREE_WARN_PCT: "0" },
      { FREE_WARN_PCT: "90", FREE_CRIT_PCT: "90" },
      { FREE_WARN_PCT: "95", FREE_CRIT_PCT: "80" },
      { FREE_CRIT_PCT: "101" },
      { FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES: "-1" },
      { FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES: "2000" },
      { FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES: "abc" },
    ];
    for (const bad of badConfigs) {
      expect(() => validateConfig(makeValidEnv(bad))).toThrow(ConfigError);
    }
  });
});

describe("periodStart and getBillingPeriod", () => {
  it("clamps billingDay 31 in non-leap February (prevents Mar 3 overflow)", () => {
    const now = new Date("2026-03-15T10:00:00Z");
    const start = periodStart(now, 31);
    expect(start.toISOString()).toBe("2026-02-28T00:00:00.000Z");

    const period = getBillingPeriod(now, 31);
    expect(period.periodKey).toBe("2026-02-28");
    expect(period.nextStart.toISOString()).toBe("2026-03-31T00:00:00.000Z");
    expect(period.daysInCycle).toBe(31);
    expect(period.daysRemaining).toBe(16);
  });

  it("clamps billingDay 31 to Feb 29 in leap years", () => {
    const now = new Date("2024-03-10T00:00:00Z");
    const period = getBillingPeriod(now, 31);
    expect(period.start.toISOString()).toBe("2024-02-29T00:00:00.000Z");
    expect(period.nextStart.toISOString()).toBe("2024-03-31T00:00:00.000Z");
    expect(period.daysInCycle).toBe(31);
  });

  it("starts new cycle on Feb 28 when billingDay is 29 in non-leap year", () => {
    const now = new Date("2026-02-28T12:00:00Z");
    const period = getBillingPeriod(now, 29);
    expect(period.periodKey).toBe("2026-02-28");
    expect(period.nextStart.toISOString()).toBe("2026-03-29T00:00:00.000Z");
    expect(period.daysInCycle).toBe(29);
  });

  it("wraps across year boundary cleanly", () => {
    const now = new Date("2026-01-05T00:00:00Z");
    const period = getBillingPeriod(now, 15);
    expect(period.periodKey).toBe("2025-12-15");
    expect(period.nextStart.toISOString()).toBe("2026-01-15T00:00:00.000Z");
    expect(period.daysInCycle).toBe(31);
    expect(period.daysRemaining).toBe(10);
  });

  it("anchors Dec 16 Paid subscription cycle cleanly across Dec -> Jan year rollover", () => {
    const now = new Date("2026-12-16T13:45:00Z");
    const period = getBillingPeriod(now, 16);
    expect(period.periodKey).toBe("2026-12-16");
    expect(period.start.toISOString()).toBe("2026-12-16T00:00:00.000Z");
    expect(period.nextStart.toISOString()).toBe("2027-01-16T00:00:00.000Z");
    expect(period.daysInCycle).toBe(31);
    expect(period.daysRemaining).toBe(31);
  });
});

describe("script validation, scope, and ID normalization", () => {
  it("validates Worker script names strictly and blocks path traversal", () => {
    expect(isValidScriptName("api-staging")).toBe(true);
    expect(isValidScriptName("_internal_worker_2")).toBe(true);
    expect(isValidScriptName("../other")).toBe(false);
    expect(isValidScriptName("a/b")).toBe(false);
    expect(isValidScriptName("UpperCase")).toBe(false);
    expect(isValidScriptName("-leading-dash")).toBe(false);
    expect(isValidScriptName("")).toBe(false);
  });

  it("excludes SELF_SCRIPT_NAME from scope even when ALLOW_ALL_SCOPE is true", () => {
    const allCfg = validateConfig(makeValidEnv({ GUARD_SCOPE: "", ALLOW_ALL_SCOPE: "true" }));
    expect(inScope(allCfg, "cf-spend-guard")).toBe(false);
    expect(inScope(allCfg, "any-prod-worker")).toBe(true);

    const scopedCfg = validateConfig(makeValidEnv({ GUARD_SCOPE: "-(staging|dev)$" }));
    expect(inScope(scopedCfg, "app-staging")).toBe(true);
    expect(inScope(scopedCfg, "app-prod")).toBe(false);
    expect(inScope(scopedCfg, "cf-spend-guard")).toBe(false);
  });

  it("normalizes hyphenated UUIDs to lowercase 32-char hex", () => {
    expect(normalizeId("A1B2C3D4-E5F6-1111-2222-333344445555")).toBe(
      "a1b2c3d4e5f611112222333344445555",
    );
  });
});

describe("KV state helpers (CYCLE_OVERRIDE and AUDIT_LOG)", () => {
  it("scopes CYCLE_OVERRIDE to periodKey so a new cycle automatically resets to base budget", async () => {
    await saveCycleOverride(env.GUARD_KV, {
      periodKey: "2026-12-01",
      extraOverageUsd: 2.0,
      exemptScripts: ["billing-api"],
      updatedAt: "2026-12-16T00:00:00Z",
      note: "Emergency holiday traffic headroom",
    });

    const decOverride = await getCycleOverride(env.GUARD_KV, "2026-12-01");
    expect(decOverride?.extraOverageUsd).toBe(2.0);
    expect(decOverride?.exemptScripts).toEqual(["billing-api"]);

    // New billing cycle key has no override -> auto reset to $6.00
    const janOverride = await getCycleOverride(env.GUARD_KV, "2027-01-01");
    expect(janOverride).toBeNull();

    await deleteCycleOverride(env.GUARD_KV, "2026-12-01");
    expect(await getCycleOverride(env.GUARD_KV, "2026-12-01")).toBeNull();
  });

  it("caps AUDIT_LOG ring buffer at 200 most recent events", async () => {
    const batch: AuditEvent[] = [];
    for (let i = 1; i <= 230; i++) {
      batch.push({
        id: `evt-${i}`,
        at: `2026-12-16T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
        type: "dry_run",
        actor: "cron",
        summary: `event ${i}`,
      });
    }
    await appendAuditEvents(env.GUARD_KV, batch);
    const log = await getAuditLog(env.GUARD_KV);
    expect(log).toHaveLength(200);
    expect(log[0]?.id).toBe("evt-230");
    expect(log[199]?.id).toBe("evt-31");
  });
});
