import type { PlanMode } from "./types";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface GuardConfig {
  accountId: string;
  planMode: PlanMode;
  freeWarnPct: number;
  freeCritPct: number;
  freeSnapshotWriteIntervalMinutes: number;
  billingDay: number;
  basePlanUsd: number;
  totalBudgetUsd: number;
  overageCapUsd: number;
  warnOverageUsd: number;
  softKillOverageUsd: number;
  hardKillOverageUsd: number;
  r2StandardStorageRate: number;
  scopePattern: string;
  scopeRegex: RegExp | null;
  allowAllScope: boolean;
  selfScriptName: string;
  dryRun: boolean;
}

export interface BillingPeriod {
  start: Date;
  end: Date;
  nextStart: Date;
  periodKey: string;
  daysInCycle: number;
  daysRemaining: number;
}

const ACCOUNT_ID_REGEX = /^[a-f0-9]{32}$/i;
const SCRIPT_NAME_REGEX = /^[a-z0-9_][a-z0-9_-]{0,62}$/;

function parseRequiredNumber(raw: string | undefined, name: string): number {
  if (raw === undefined || raw.trim() === "") {
    throw new ConfigError(`${name} is required and cannot be empty`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new ConfigError(`${name} must be a finite number (got "${raw}")`);
  }
  return value;
}

function parseBooleanFlag(raw: string | undefined, name: string): boolean {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (normalized === "" || normalized === "false") return false;
  if (normalized === "true") return true;
  throw new ConfigError(`${name} must be "true" or "false" (got "${raw}")`);
}

export function validateConfig(env: Env): GuardConfig {
  const accountId = (env.CF_ACCOUNT_ID ?? "").trim();
  if (
    !accountId ||
    accountId.startsWith("REPLACE_WITH_") ||
    accountId.includes("<") ||
    !ACCOUNT_ID_REGEX.test(accountId)
  ) {
    throw new ConfigError(
      "CF_ACCOUNT_ID must be a valid 32-character hexadecimal Cloudflare Account ID",
    );
  }

  const billingDayRaw = parseRequiredNumber(env.BILLING_DAY, "BILLING_DAY");
  if (!Number.isInteger(billingDayRaw) || billingDayRaw < 1 || billingDayRaw > 31) {
    throw new ConfigError(`BILLING_DAY must be an integer between 1 and 31 (got "${env.BILLING_DAY}")`);
  }

  const basePlanUsd = parseRequiredNumber(env.BASE_PLAN_USD, "BASE_PLAN_USD");
  const totalBudgetUsd = parseRequiredNumber(env.TOTAL_BUDGET_USD, "TOTAL_BUDGET_USD");
  const warnOverageUsd = parseRequiredNumber(env.WARN_OVERAGE_USD, "WARN_OVERAGE_USD");
  const softKillOverageUsd = parseRequiredNumber(
    env.SOFT_KILL_OVERAGE_USD,
    "SOFT_KILL_OVERAGE_USD",
  );
  const hardKillOverageUsd = parseRequiredNumber(
    env.HARD_KILL_OVERAGE_USD,
    "HARD_KILL_OVERAGE_USD",
  );

  if (basePlanUsd < 0) {
    throw new ConfigError("BASE_PLAN_USD must be >= 0");
  }
  const overageCapUsd = Number((totalBudgetUsd - basePlanUsd).toFixed(6));
  if (overageCapUsd <= 0) {
    throw new ConfigError(
      `TOTAL_BUDGET_USD (${totalBudgetUsd}) must be strictly greater than BASE_PLAN_USD (${basePlanUsd})`,
    );
  }
  if (
    !(
      0 < warnOverageUsd &&
      warnOverageUsd < softKillOverageUsd &&
      softKillOverageUsd < hardKillOverageUsd &&
      hardKillOverageUsd <= overageCapUsd
    )
  ) {
    throw new ConfigError(
      `Budget thresholds must satisfy 0 < WARN (${warnOverageUsd}) < SOFT (${softKillOverageUsd}) < HARD (${hardKillOverageUsd}) <= overage cap (${overageCapUsd})`,
    );
  }

  let r2StandardStorageRate = 0.015;
  if (env.R2_STANDARD_STORAGE_RATE !== undefined && env.R2_STANDARD_STORAGE_RATE.trim() !== "") {
    r2StandardStorageRate = parseRequiredNumber(
      env.R2_STANDARD_STORAGE_RATE,
      "R2_STANDARD_STORAGE_RATE",
    );
    if (r2StandardStorageRate < 0) {
      throw new ConfigError("R2_STANDARD_STORAGE_RATE must be >= 0");
    }
  }

  const allowAllScope = parseBooleanFlag(env.ALLOW_ALL_SCOPE, "ALLOW_ALL_SCOPE");
  const scopePattern = (env.GUARD_SCOPE ?? "").trim();
  let scopeRegex: RegExp | null = null;
  if (scopePattern === "") {
    if (!allowAllScope) {
      throw new ConfigError(
        'GUARD_SCOPE is empty while ALLOW_ALL_SCOPE is not "true". Refusing implicit account-wide scope (guards against Wrangler [env.<name>] non-inherited vars).',
      );
    }
  } else {
    try {
      scopeRegex = new RegExp(scopePattern);
    } catch (err) {
      throw new ConfigError(
        `GUARD_SCOPE is not a valid RegExp: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const selfScriptName = (env.SELF_SCRIPT_NAME ?? "cf-spend-guard").trim();
  if (!isValidScriptName(selfScriptName)) {
    throw new ConfigError(`SELF_SCRIPT_NAME is invalid: "${selfScriptName}"`);
  }

  const dryRun = parseBooleanFlag(env.DRY_RUN, "DRY_RUN");

  const planModeRaw = (env.PLAN_MODE ?? "").trim().toLowerCase();
  let planMode: PlanMode = "paid";
  if (planModeRaw === "" || planModeRaw === "paid") {
    planMode = "paid";
  } else if (planModeRaw === "free") {
    planMode = "free";
  } else {
    throw new ConfigError(`PLAN_MODE must be "free" or "paid" (got "${env.PLAN_MODE}")`);
  }

  let freeWarnPct = 70;
  if (env.FREE_WARN_PCT !== undefined && env.FREE_WARN_PCT.trim() !== "") {
    freeWarnPct = parseRequiredNumber(env.FREE_WARN_PCT, "FREE_WARN_PCT");
  }
  let freeCritPct = 90;
  if (env.FREE_CRIT_PCT !== undefined && env.FREE_CRIT_PCT.trim() !== "") {
    freeCritPct = parseRequiredNumber(env.FREE_CRIT_PCT, "FREE_CRIT_PCT");
  }
  if (!(0 < freeWarnPct && freeWarnPct < freeCritPct && freeCritPct <= 100)) {
    throw new ConfigError(
      `Free tier percentages must satisfy 0 < FREE_WARN_PCT (${freeWarnPct}) < FREE_CRIT_PCT (${freeCritPct}) <= 100`,
    );
  }

  let freeSnapshotWriteIntervalMinutes = 15;
  if (
    env.FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES !== undefined &&
    env.FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES.trim() !== ""
  ) {
    freeSnapshotWriteIntervalMinutes = parseRequiredNumber(
      env.FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES,
      "FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES",
    );
    if (freeSnapshotWriteIntervalMinutes < 0 || freeSnapshotWriteIntervalMinutes > 1440) {
      throw new ConfigError(
        `FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES must be between 0 and 1440 (got "${env.FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES}")`,
      );
    }
  }

  return {
    accountId,
    planMode,
    freeWarnPct,
    freeCritPct,
    freeSnapshotWriteIntervalMinutes,
    billingDay: billingDayRaw,
    basePlanUsd,
    totalBudgetUsd,
    overageCapUsd,
    warnOverageUsd,
    softKillOverageUsd,
    hardKillOverageUsd,
    r2StandardStorageRate,
    scopePattern,
    scopeRegex,
    allowAllScope,
    selfScriptName,
    dryRun,
  };
}

function daysInUtcMonth(year: number, monthZeroBased: number): number {
  return new Date(Date.UTC(year, monthZeroBased + 1, 0)).getUTCDate();
}

function clampedUtcStart(year: number, monthZeroBased: number, billingDay: number): Date {
  const day = Math.min(billingDay, daysInUtcMonth(year, monthZeroBased));
  return new Date(Date.UTC(year, monthZeroBased, day, 0, 0, 0, 0));
}

export function periodStart(now: Date, billingDay: number): Date {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const candidate = clampedUtcStart(year, month, billingDay);
  if (candidate.getTime() > now.getTime()) {
    const prevYear = month === 0 ? year - 1 : year;
    const prevMonth = month === 0 ? 11 : month - 1;
    return clampedUtcStart(prevYear, prevMonth, billingDay);
  }
  return candidate;
}

export function getBillingPeriod(now: Date, billingDay: number): BillingPeriod {
  const start = periodStart(now, billingDay);
  const startYear = start.getUTCFullYear();
  const startMonth = start.getUTCMonth();
  const nextYear = startMonth === 11 ? startYear + 1 : startYear;
  const nextMonth = startMonth === 11 ? 0 : startMonth + 1;
  const nextStart = clampedUtcStart(nextYear, nextMonth, billingDay);

  const msPerDay = 86_400_000;
  const daysInCycle = Math.max(1, Math.round((nextStart.getTime() - start.getTime()) / msPerDay));
  const daysRemaining = Math.max(0, Math.ceil((nextStart.getTime() - now.getTime()) / msPerDay));

  return {
    start,
    end: now,
    nextStart,
    periodKey: start.toISOString().slice(0, 10),
    daysInCycle,
    daysRemaining,
  };
}

export function isValidScriptName(name: string): boolean {
  return SCRIPT_NAME_REGEX.test(name);
}

export function inScope(config: GuardConfig, scriptName: string): boolean {
  if (scriptName === config.selfScriptName) return false;
  if (!isValidScriptName(scriptName)) return false;
  if (config.scopeRegex === null) return config.allowAllScope;
  return config.scopeRegex.test(scriptName);
}

export function normalizeId(id: string): string {
  return id.replace(/-/g, "").toLowerCase();
}
