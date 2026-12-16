import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import { validateConfig } from "../src/config";
import { createEmptyBindings } from "../src/cloudflare-api";
import { createEmptyRawUsage, calculatePricing, type RawUsageData } from "../src/pricing";
import {
  determineStage,
  selectSoftKillTargets,
  evaluateSpendGuard,
} from "../src/engine";
import {
  getAuditLog,
  getKilledRecord,
  saveCycleOverride,
  saveKilledRecord,
  savePrevMetrics,
} from "../src/state";
import type { PrevMetricsSnapshot, ScriptInfo } from "../src/types";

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
    CF_API_TOKEN: "test-cf-token",
    GUARD_API_KEY: "test-guard-key",
    ...overrides,
  };
}

function makeScript(name: string, partial: Partial<ScriptInfo> = {}): ScriptInfo {
  return {
    name,
    etag: "e1",
    hasModules: true,
    bindings: createEmptyBindings(),
    ownsDurableObjects: false,
    ownsWorkflows: false,
    unstubbableReason: null,
    ...partial,
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("determineStage with CYCLE_OVERRIDE", () => {
  it("evaluates ok / warn / soft_kill / hard_kill thresholds and shifts them with CYCLE_OVERRIDE", () => {
    const cfg = validateConfig(makeTestEnv());
    expect(determineStage(0.49, cfg, null)).toBe("ok");
    expect(determineStage(0.5, cfg, null)).toBe("warn");
    expect(determineStage(0.8, cfg, null)).toBe("soft_kill");
    expect(determineStage(0.95, cfg, null)).toBe("hard_kill");

    // With +$1.00 cycle override: warn=$1.50, soft=$1.80, hard=$1.95
    const override = {
      periodKey: "2026-12-01",
      extraOverageUsd: 1.0,
      exemptScripts: [],
      updatedAt: "2026-12-16T00:00:00Z",
      note: "headroom",
    };
    expect(determineStage(1.2, cfg, override)).toBe("ok");
    expect(determineStage(1.5, cfg, override)).toBe("warn");
    expect(determineStage(1.85, cfg, override)).toBe("soft_kill");
    expect(determineStage(1.96, cfg, override)).toBe("hard_kill");
  });
});

describe("selectSoftKillTargets — active delta & service attribution", () => {
  it("NEVER kills an idle Worker (delta === 0) when static storage or Pages causes overage", () => {
    const cfg = validateConfig(makeTestEnv());
    const raw: RawUsageData = createEmptyRawUsage();
    // Idle worker had 1000 requests previously and 1000 requests now (delta = 0)
    raw.workers.set("idle-worker", { requests: 1_000, cpuTimeUs: 100_000 });
    // Static D1 storage causes $1.50 overage (7 GB-mo across 30 days)
    raw.d1DailyStorage.set(
      "db-static",
      Array.from({ length: 30 }, (_, i) => ({
        date: `2026-12-${String(i + 1).padStart(2, "0")}`,
        bytes: 7e9,
      })),
    );
    raw.pages.set("pages-app", { requests: 15_000_000, cpuTimeP50Ms: 5 });

    const prev: PrevMetricsSnapshot = {
      periodKey: "2026-12-01",
      capturedAt: "2026-12-16T00:00:00Z",
      workers: { "idle-worker": { requests: 1_000, cpuMs: 100 } },
      d1: {},
      kv: {},
      durableObjects: {},
      r2: {},
      queues: {},
      vectorize: {},
      ai: { totalNeurons: 0, byModel: {} },
      observability: {},
    };

    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    const selection = selectSoftKillTargets({
      config: cfg,
      raw,
      pricing: priced,
      prevMetrics: prev,
      periodKey: "2026-12-01",
      scripts: [makeScript("idle-worker"), makeScript("cf-spend-guard")],
      killedMap: new Map(),
      exemptScripts: new Set(),
      queuesById: new Map(),
    });

    expect(selection.targets).toHaveLength(0);
    expect(selection.unstubbableWarnings.some((w) => w.reason.toLowerCase().includes("pages"))).toBe(true);
  });

  it("maps active D1 delta to bound Worker and skips idle sibling Worker", () => {
    const cfg = validateConfig(makeTestEnv());
    const raw = createEmptyRawUsage();
    raw.d1Ops.set("db-hot", { rowsRead: 26_000_000_000, rowsWritten: 0 });
    raw.workers.set("hot-api", { requests: 20_000, cpuTimeUs: 2_000_000 });
    raw.workers.set("idle-api", { requests: 50_000, cpuTimeUs: 5_000_000 });

    const prev: PrevMetricsSnapshot = {
      periodKey: "2026-12-01",
      capturedAt: "2026-12-16T00:00:00Z",
      workers: {
        "hot-api": { requests: 10_000, cpuMs: 1_000 },
        "idle-api": { requests: 50_000, cpuMs: 5_000 }, // delta = 0!
      },
      d1: { "db-hot": { rowsRead: 25_000_000_000, rowsWritten: 0 } },
      kv: {},
      durableObjects: {},
      r2: {},
      queues: {},
      vectorize: {},
      ai: { totalNeurons: 0, byModel: {} },
      observability: {},
    };

    const hotScript = makeScript("hot-api", {
      bindings: { ...createEmptyBindings(), d1: ["db-hot"] },
    });
    const idleScript = makeScript("idle-api");

    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    const selection = selectSoftKillTargets({
      config: cfg,
      raw,
      pricing: priced,
      prevMetrics: prev,
      periodKey: "2026-12-01",
      scripts: [hotScript, idleScript],
      killedMap: new Map(),
      exemptScripts: new Set(),
      queuesById: new Map(),
    });

    expect(selection.targets.map((t) => t.script.name)).toEqual(["hot-api"]);
  });

  it("targets external DO caller Workers while marking DO owner unstubbable", () => {
    const cfg = validateConfig(makeTestEnv());
    const raw = createEmptyRawUsage();
    raw.doOps.set("do-owner", {
      requests: 8_000_000,
      activeTimeUs: 5_000_000_000_000,
      sqliteRowsRead: 0,
      sqliteRowsWritten: 0,
      legacyReads: 0,
      legacyWrites: 0,
      legacyDeletes: 0,
    });

    const doOwner = makeScript("do-owner", {
      ownsDurableObjects: true,
      unstubbableReason: "Defines Durable Object classes",
    });
    const doCaller = makeScript("gateway-worker", {
      bindings: {
        ...createEmptyBindings(),
        doExternal: [{ className: "RoomDO", scriptName: "do-owner" }],
      },
    });

    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    const selection = selectSoftKillTargets({
      config: cfg,
      raw,
      pricing: priced,
      prevMetrics: null,
      periodKey: "2026-12-01",
      scripts: [doOwner, doCaller],
      killedMap: new Map(),
      exemptScripts: new Set(),
      queuesById: new Map(),
    });

    expect(selection.targets.map((t) => t.script.name)).toEqual(["gateway-worker"]);
    expect(selection.unstubbableWarnings.some((w) => w.script === "do-owner")).toBe(true);
  });

  it("prefers Queue producer over consumer in Stage 2 (sparing consumer to avoid max_retries message loss)", () => {
    const cfg = validateConfig(makeTestEnv());
    const raw = createEmptyRawUsage();
    raw.queuesOps.set("q-1", { name: "events-q", ops: 4_000_000 });

    const qProducer = makeScript("ingest-producer", {
      bindings: { ...createEmptyBindings(), queueProducers: ["events-q"] },
    });
    const qConsumer = makeScript("batch-consumer", {
      bindings: { ...createEmptyBindings(), queueConsumers: ["events-q"] },
    });

    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    const selection = selectSoftKillTargets({
      config: cfg,
      raw,
      pricing: priced,
      prevMetrics: null,
      periodKey: "2026-12-01",
      scripts: [qProducer, qConsumer],
      killedMap: new Map(),
      exemptScripts: new Set(),
      queuesById: new Map([["q-1", { queue_id: "q-1", queue_name: "events-q" }]]),
    });

    expect(selection.targets.map((t) => t.script.name)).toEqual(["ingest-producer"]);
  });

  it("handles prototype-polluting script name 'constructor' cleanly in soft_kill attribution", () => {
    const cfg = validateConfig(makeTestEnv());
    const raw = createEmptyRawUsage();
    raw.workers.set("constructor", { requests: 14_000_000, cpuTimeUs: 100_000 });

    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    const selection = selectSoftKillTargets({
      config: cfg,
      raw,
      pricing: priced,
      prevMetrics: null,
      periodKey: "2026-12-01",
      scripts: [makeScript("constructor")],
      killedMap: new Map(),
      exemptScripts: new Set(),
      queuesById: new Map(),
    });
    expect(selection.targets.map((t) => t.script.name)).toEqual(["constructor"]);
  });
});

describe("evaluateSpendGuard end-to-end stages", () => {
  function mockCfAccount(params: {
    workerRequests: number;
    scripts: Array<{ id: string; etag?: string; migration_tag?: string }>;
    liveVersionByScript?: Record<string, string>;
    killedScriptsOut?: string[];
  }) {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";

      if (url.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        if (body.query?.includes("workersInvocationsAdaptive")) {
          return jsonRes({
            data: {
              viewer: {
                accounts: [
                  {
                    workers: params.scripts
                      .filter((s) => s.id !== "cf-spend-guard")
                      .map((s) => ({
                        dimensions: { scriptName: s.id },
                        sum: { requests: params.workerRequests, cpuTimeUs: 1_000_000 },
                      })),
                    pages: [],
                    d1Ops: [],
                    d1Storage: [],
                    kvOps: [],
                    kvStorage: [],
                    doInvocations: [],
                    doPeriodic: [],
                    doStorage: [],
                  },
                ],
              },
            },
          });
        }
        return jsonRes({ data: { viewer: { accounts: [{}] } } });
      }

      if (method === "GET" && url.endsWith("/workers/scripts")) {
        return jsonRes({
          success: true,
          result: params.scripts.map((s) => ({
            id: s.id,
            etag: s.etag ?? "e1",
            has_modules: true,
            migration_tag: s.migration_tag,
          })),
        });
      }
      if (method === "GET" && url.includes("/deployments")) {
        const match = /\/workers\/scripts\/([^/]+)\/deployments/.exec(url);
        const name = decodeURIComponent(match?.[1] ?? "");
        const ver = params.liveVersionByScript?.[name] ?? `live-${name}`;
        return jsonRes({
          success: true,
          result: { deployments: [{ versions: [{ version_id: ver, percentage: 100 }] }] },
        });
      }
      if (method === "GET" && url.includes("/versions/")) {
        return jsonRes({
          success: true,
          result: { id: "v1", annotations: {}, resources: { bindings: [] } },
        });
      }
      if (method === "POST" && url.endsWith("/versions")) {
        return jsonRes({ success: true, result: { id: "stub-v99" } });
      }
      if (method === "POST" && url.endsWith("/deployments?force=true")) {
        const match = /\/workers\/scripts\/([^/]+)\/deployments/.exec(url);
        if (match?.[1]) params.killedScriptsOut?.push(decodeURIComponent(match[1]));
        return jsonRes({ success: true, result: { id: "dep-99" } });
      }
      if (url.includes("/billing/spend-policies")) {
        return jsonRes({ success: false, errors: [{ code: 10000 }] }, 403);
      }
      if (url.includes("/workers/observability/usage")) {
        return jsonRes({ success: true, result: { ingestedBytes: 0 } });
      }
      return jsonRes({ success: true, result: [] });
    });
  }

  it("logs ci_redeployed_under_limit in Stage ok without re-killing a CI-redeployed Worker", async () => {
    const testEnv = makeTestEnv();
    await saveKilledRecord(testEnv.GUARD_KV, "app-a", {
      status: "killed",
      previous: [{ version_id: "orig-a", percentage: 100 }],
      stubVersionId: "stub-a",
      killedAt: "2026-12-10T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z",
      reason: "earlier spike",
    });

    const killedOut: string[] = [];
    mockCfAccount({
      workerRequests: 1_000, // under limit -> stage ok
      scripts: [{ id: "app-a" }, { id: "cf-spend-guard" }],
      liveVersionByScript: { "app-a": "ci-new-v2" },
      killedScriptsOut: killedOut,
    });

    const snapshot = await evaluateSpendGuard(testEnv, {
      actor: "cron",
      now: new Date("2026-12-16T00:00:00Z"),
    });

    expect(snapshot.budget.stage).toBe("ok");
    expect(killedOut).toEqual([]); // NOT re-killed under limit!
    expect(snapshot.lastActions.some((a) => a.action === "ci_redeployed_under_limit")).toBe(true);
    const audit = await getAuditLog(testEnv.GUARD_KV);
    expect(audit.some((e) => e.type === "ci_redeployed_under_limit" && e.script === "app-a")).toBe(true);
  });

  it("stubs ALL stubbable in-scope Workers in Stage hard_kill EXCEPT SELF_SCRIPT_NAME and exemptScripts", async () => {
    const testEnv = makeTestEnv();
    await saveCycleOverride(testEnv.GUARD_KV, {
      periodKey: "2026-12-01",
      extraOverageUsd: 0,
      exemptScripts: ["critical-billing"],
      updatedAt: "2026-12-16T00:00:00Z",
      note: "Keep billing alive",
    });
    // Also seed PREV_METRICS so we test hard_kill stubs even idle Workers
    await savePrevMetrics(testEnv.GUARD_KV, {
      periodKey: "2026-12-01",
      capturedAt: "2026-12-15T23:55:00Z",
      workers: {},
      d1: {},
      kv: {},
      durableObjects: {},
      r2: {},
      queues: {},
      vectorize: {},
      ai: { totalNeurons: 0, byModel: {} },
      observability: {},
    });

    const killedOut: string[] = [];
    // 3 non-guard scripts * 5M req = 15M req -> 5M overage * $0.30 = $1.50 >= $0.95 hard_kill
    mockCfAccount({
      workerRequests: 5_000_000,
      scripts: [
        { id: "app-one" },
        { id: "critical-billing" },
        { id: "do-owner", migration_tag: "v1" },
        { id: "cf-spend-guard" },
      ],
      killedScriptsOut: killedOut,
    });

    const snapshot = await evaluateSpendGuard(testEnv, {
      actor: "cron",
      now: new Date("2026-12-16T00:00:00Z"),
    });

    expect(snapshot.budget.stage).toBe("hard_kill");
    expect(killedOut).toEqual(["app-one"]);
    expect(killedOut).not.toContain("cf-spend-guard");
    expect(killedOut).not.toContain("critical-billing");
    expect(killedOut).not.toContain("do-owner");
    expect(await getKilledRecord(testEnv.GUARD_KV, "app-one")).not.toBeNull();
  });

  it("I1: Stage 2 soft_kill NEVER stubs a Worker with active requests when Workers overage is $0 and D1 static storage caused overage", () => {
    const cfg = validateConfig(makeTestEnv());
    const raw = createEmptyRawUsage();
    // Workers has tiny active traffic (100 -> 101 req): $0 overage (under 10M quota)
    raw.workers.set("harmless-api", { requests: 101, cpuTimeUs: 10_000 });
    // D1 static storage causes $1.50 overage (7 GB-mo)
    raw.d1DailyStorage.set(
      "db-static",
      Array.from({ length: 30 }, (_, i) => ({
        date: `2026-12-${String(i + 1).padStart(2, "0")}`,
        bytes: 7e9,
      })),
    );
    const prev: PrevMetricsSnapshot = {
      periodKey: "2026-12-01",
      capturedAt: "2026-12-16T00:00:00Z",
      workers: { "harmless-api": { requests: 100, cpuMs: 9 } },
      d1: {},
      kv: {},
      durableObjects: {},
      r2: {},
      queues: {},
      vectorize: {},
      ai: { totalNeurons: 0, byModel: {} },
      observability: {},
    };
    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    const selection = selectSoftKillTargets({
      config: cfg,
      raw,
      pricing: priced,
      prevMetrics: prev,
      periodKey: "2026-12-01",
      scripts: [makeScript("harmless-api")],
      killedMap: new Map(),
      exemptScripts: new Set(),
      queuesById: new Map(),
    });
    expect(selection.targets).toHaveLength(0);
  });

  it("spares Queue consumer in Stage 2 when Queue producer is ALREADY killed on a prior cron run", () => {
    const cfg = validateConfig(makeTestEnv());
    const raw = createEmptyRawUsage();
    raw.queuesOps.set("q-1", { name: "events-q", ops: 4_000_000 });

    const qProducer = makeScript("ingest-producer", {
      bindings: { ...createEmptyBindings(), queueProducers: ["events-q"] },
    });
    const qConsumer = makeScript("batch-consumer", {
      bindings: { ...createEmptyBindings(), queueConsumers: ["events-q"] },
    });
    const killedMap = new Map([
      [
        "ingest-producer",
        {
          status: "killed" as const,
          previous: [{ version_id: "v1", percentage: 100 }],
          stubVersionId: "stub-1",
          killedAt: "2026-12-16T00:00:00Z",
          updatedAt: "2026-12-16T00:00:00Z",
          reason: "run 1",
        },
      ],
    ]);

    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    const selection = selectSoftKillTargets({
      config: cfg,
      raw,
      pricing: priced,
      prevMetrics: null,
      periodKey: "2026-12-01",
      scripts: [qProducer, qConsumer],
      killedMap,
      exemptScripts: new Set(),
      queuesById: new Map([["q-1", { queue_id: "q-1", queue_name: "events-q" }]]),
    });
    expect(selection.targets).toHaveLength(0);
  });

  it("I2 & I3: ad-hoc dryRunOverride does not clobber PREV_METRICS or LAST_SNAPSHOT, and repeated drift does not flood AUDIT_LOG", async () => {
    const testEnv = makeTestEnv();
    await savePrevMetrics(testEnv.GUARD_KV, {
      periodKey: "2026-12-01",
      capturedAt: "2026-12-15T23:50:00Z",
      workers: { "app-x": { requests: 500, cpuMs: 10 } },
      d1: {},
      kv: {},
      durableObjects: {},
      r2: {},
      queues: {},
      vectorize: {},
      ai: { totalNeurons: 0, byModel: {} },
      observability: {},
    });
    await saveKilledRecord(testEnv.GUARD_KV, "app-x", {
      status: "killed",
      previous: [{ version_id: "orig-x", percentage: 100 }],
      stubVersionId: "stub-x",
      killedAt: "2026-12-10T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z",
      reason: "spike",
    });

    mockCfAccount({
      workerRequests: 1_000,
      scripts: [{ id: "app-x" }, { id: "cf-spend-guard" }],
      liveVersionByScript: { "app-x": "ci-fix-v2" },
    });

    // Ad-hoc dry run must NOT touch PREV_METRICS or KILLED:app-x
    await evaluateSpendGuard(testEnv, {
      actor: "api",
      dryRunOverride: true,
      now: new Date("2026-12-16T00:00:00Z"),
    });
    const prevAfterDry = await testEnv.GUARD_KV.get<{ capturedAt: string }>("PREV_METRICS", "json");
    expect(prevAfterDry?.capturedAt).toBe("2026-12-15T23:50:00Z");

    // Two real cron runs under limit -> only ONE ci_redeployed_under_limit audit entry
    await evaluateSpendGuard(testEnv, { actor: "cron", now: new Date("2026-12-16T00:05:00Z") });
    await evaluateSpendGuard(testEnv, { actor: "cron", now: new Date("2026-12-16T00:10:00Z") });
    const audit = await getAuditLog(testEnv.GUARD_KV);
    const driftLogs = audit.filter((e) => e.type === "ci_redeployed_under_limit" && e.script === "app-x");
    expect(driftLogs).toHaveLength(1);

    // Read-only refresh preserves CI-Redeployed status
    const refreshed = await evaluateSpendGuard(testEnv, {
      actor: "api",
      readOnly: true,
      now: new Date("2026-12-16T00:11:00Z"),
    });
    expect(refreshed.resources.workers.find((w) => w.name === "app-x")?.status).toBe("CI-Redeployed");
  });

  it("PLAN_MODE=free NEVER auto-stubs Workers even when Paid overage and Free quotas exceed 100%, sends Free alert, and populates maxCpuMs/p99CpuMs", async () => {
    const testEnv = makeTestEnv({
      PLAN_MODE: "free",
      FREE_WARN_PCT: "70",
      FREE_CRIT_PCT: "90",
      ALERT_WEBHOOK: "https://webhook.example.test/free-hook",
    });

    const killedScripts: string[] = [];
    const alertPayloads: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url === "https://webhook.example.test/free-hook") {
        alertPayloads.push(String(init?.body ?? ""));
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        if (body.query?.includes("workersInvocationsAdaptive")) {
          return jsonRes({
            data: {
              viewer: {
                accounts: [
                  {
                    workers: [
                      {
                        dimensions: { date: "2026-12-16", scriptName: "busy-app" },
                        sum: { requests: 15_000_000, cpuTimeUs: 500_000_000 },
                        max: { cpuTime: 250_000 }, // 250 ms > 10 ms Free cap!
                        quantiles: { cpuTimeP99: 120_000 },
                      },
                    ],
                    pages: [],
                    d1Ops: [
                      {
                        dimensions: { date: "2026-12-16", databaseId: "db-1" },
                        sum: { rowsRead: 4_500_000, rowsWritten: 190_000 },
                      },
                    ],
                    d1Storage: [],
                    kvOps: [],
                    kvStorage: [],
                    doInvocations: [],
                    doPeriodic: [],
                    doSqlStorage: [],
                    doKvStorage: [],
                  },
                ],
              },
            },
          });
        }
        return jsonRes({ data: { viewer: { accounts: [{}] } } });
      }
      if (method === "GET" && url.endsWith("/workers/scripts")) {
        return jsonRes({
          success: true,
          result: [
            { id: "busy-app", etag: "e1", has_modules: true },
            { id: "cf-spend-guard", etag: "e2", has_modules: true },
          ],
        });
      }
      if (method === "POST" && url.includes("/versions")) {
        killedScripts.push(url);
        return jsonRes({ success: true, result: { id: "should-not-happen" } });
      }
      if (url.includes("/deployments")) {
        return jsonRes({ success: true, result: { deployments: [{ versions: [] }] } });
      }
      return jsonRes({ success: true, result: [] });
    });

    const snapshot = await evaluateSpendGuard(testEnv, {
      actor: "cron",
      now: new Date("2026-12-16T10:00:00Z"),
    });

    expect(snapshot.planMode).toBe("free");
    expect(snapshot.budget.stage).toBe("hard_kill"); // Paid simulation shows hard_kill
    expect(killedScripts).toHaveLength(0); // NEVER auto-stubbed in Free mode!
    expect(snapshot.lastActions).toHaveLength(0);
    expect(snapshot.freeTier?.todayStatus).toBe("exceeded");
    expect(snapshot.freeTier?.upgradeAdvisor.verdict).toBe("upgrade_recommended");
    const workerRow = snapshot.resources.workers.find((w) => w.name === "busy-app");
    expect(workerRow?.maxCpuMs).toBeCloseTo(250, 1);
    expect(workerRow?.p99CpuMs).toBeCloseTo(120, 1);
    expect(alertPayloads).toHaveLength(1);
    expect(alertPayloads[0]).toContain("FREE");
  });

  it("PLAN_MODE=free throttles cron KV writes (skips PREV_METRICS, throttles LAST_SNAPSHOT to 15m and DAILY to 60m) while API refresh writes immediately", async () => {
    const testEnv = makeTestEnv({
      PLAN_MODE: "free",
      FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES: "15",
    });

    mockCfAccount({
      workerRequests: 500,
      scripts: [{ id: "small-app" }, { id: "cf-spend-guard" }],
    });

    // Clear previous KV state keys for a clean measurement
    await testEnv.GUARD_KV.delete("LAST_SNAPSHOT");
    await testEnv.GUARD_KV.delete("PREV_METRICS");
    await testEnv.GUARD_KV.delete("DAILY:2026-12-16");

    const putKeys: string[] = [];
    const origPut = testEnv.GUARD_KV.put.bind(testEnv.GUARD_KV);
    vi.spyOn(testEnv.GUARD_KV, "put").mockImplementation((async (
      key: string,
      value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
      options?: KVNamespacePutOptions,
    ) => {
      putKeys.push(key);
      return origPut(key, value as string, options);
    }) as typeof testEnv.GUARD_KV.put);

    // 1) First cron run at 10:00 -> writes LAST_SNAPSHOT + DAILY (NOT PREV_METRICS!)
    await evaluateSpendGuard(testEnv, { actor: "cron", now: new Date("2026-12-16T10:00:00Z") });
    expect(putKeys).toContain("LAST_SNAPSHOT");
    expect(putKeys).toContain("DAILY:2026-12-16");
    expect(putKeys).not.toContain("PREV_METRICS");

    // 2) Second cron run 5 min later at 10:05 -> 0 snapshot/daily/prev KV writes!
    putKeys.length = 0;
    await evaluateSpendGuard(testEnv, { actor: "cron", now: new Date("2026-12-16T10:05:00Z") });
    const guardWrites5m = putKeys.filter((k) => !k.startsWith("BINDING_CACHE:"));
    expect(guardWrites5m).toEqual([]);

    // 3) Third cron run 16 min later at 10:16 -> writes LAST_SNAPSHOT only (DAILY still throttled < 60m)
    putKeys.length = 0;
    await evaluateSpendGuard(testEnv, { actor: "cron", now: new Date("2026-12-16T10:16:00Z") });
    const guardWrites16m = putKeys.filter((k) => !k.startsWith("BINDING_CACHE:"));
    expect(guardWrites16m).toEqual(["LAST_SNAPSHOT"]);

    // 4) Explicit API refresh at 10:17 -> writes LAST_SNAPSHOT immediately even within 15m window
    putKeys.length = 0;
    await evaluateSpendGuard(testEnv, {
      actor: "api",
      readOnly: true,
      now: new Date("2026-12-16T10:17:00Z"),
    });
    const apiWrites = putKeys.filter((k) => !k.startsWith("BINDING_CACHE:"));
    expect(apiWrites).toContain("LAST_SNAPSHOT");
  });
});
