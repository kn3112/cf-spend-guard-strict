import { describe, it, expect } from "vitest";
import { calculatePricing, createEmptyRawUsage } from "../src/pricing";
import { evaluateFreeTier, FREE_TIER_LIMITS } from "../src/free-tier";

describe("evaluateFreeTier — official Dec 2026 Cloudflare Free limits & Upgrade Advisor", () => {
  it("reports stay_free when all 12 services are comfortably under warnPct", () => {
    const raw = createEmptyRawUsage();
    raw.workers.set("api", { requests: 12_000, cpuTimeUs: 24_000_000, maxCpuUs: 4_500, p99CpuUs: 3_200 });
    raw.daily.workersRequests.set("2026-12-16", 12_000);
    raw.daily.workersMaxCpuUs.set("2026-12-16", { maxCpuUs: 4_500, p99CpuUs: 3_200, scriptName: "api" });
    raw.d1Names.set("db-1", "main-db");
    raw.d1Ops.set("db-1", { rowsRead: 200_000, rowsWritten: 5_000 });
    raw.daily.d1.set("2026-12-16", { rowsRead: 200_000, rowsWritten: 5_000 });
    raw.d1DailyStorage.set("db-1", [{ date: "2026-12-16", bytes: 20_000_000 }]);

    const pricing = calculatePricing(raw, { daysInCycle: 31, r2StandardStorageRate: 0.015 });
    const result = evaluateFreeTier(raw, pricing, {
      todayDate: "2026-12-16",
      warnPct: 70,
      critPct: 90,
      basePlanUsd: 5,
      kvWriteIntervalMinutes: 15,
    });

    expect(result.todayStatus).toBe("ok");
    expect(result.cycleStatus).toBe("ok");
    expect(result.upgradeAdvisor.verdict).toBe("stay_free");
    expect(result.upgradeAdvisor.reasons).toHaveLength(0);
    expect(result.upgradeAdvisor.estimatedPaidMonthlyUsd).toBe(5);
    expect(result.upgradeAdvisor.estimatedPaidOverageUsd).toBe(0);
    expect(FREE_TIER_LIMITS.workersRequestsPerDay).toBe(100_000);
    expect(FREE_TIER_LIMITS.d1RowsWrittenPerDay).toBe(100_000);
    expect(FREE_TIER_LIMITS.kvWritesPerDay).toBe(1_000);
  });

  it("pools Workers + Pages Functions daily requests against 100k/day and detects >10 ms CPU/invocation", () => {
    const raw = createEmptyRawUsage();
    raw.workers.set("heavy-worker", {
      requests: 70_000,
      cpuTimeUs: 500_000_000,
      maxCpuUs: 599_552, // 599.6 ms!
      p99CpuUs: 492_734, // 492.7 ms!
    });
    raw.pages.set("pages-app", { requests: 40_000, cpuTimeP50Ms: 4 });
    raw.daily.workersRequests.set("2026-12-16", 70_000);
    raw.daily.pagesRequests.set("2026-12-16", 40_000);
    raw.daily.workersMaxCpuUs.set("2026-12-09", {
      maxCpuUs: 599_552,
      p99CpuUs: 492_734,
      scriptName: "heavy-worker",
    });

    const pricing = calculatePricing(raw, { daysInCycle: 31, r2StandardStorageRate: 0.015 });
    const result = evaluateFreeTier(raw, pricing, {
      todayDate: "2026-12-16",
      warnPct: 70,
      critPct: 90,
      basePlanUsd: 5,
      kvWriteIntervalMinutes: 15,
    });

    const workersReq = result.services.workers.metrics.find((m) => m.key === "workers_requests_day");
    expect(workersReq?.todayUsed).toBe(110_000); // 70k Workers + 40k Pages pooled!
    expect(workersReq?.limit).toBe(100_000);
    expect(workersReq?.pctToday).toBeCloseTo(110, 1);
    expect(workersReq?.todayStatus).toBe("exceeded");

    const cpuMetric = result.services.workers.metrics.find((m) => m.key === "workers_cpu_invocation");
    expect(cpuMetric?.cyclePeakUsed).toBeCloseTo(599.55, 1);
    expect(cpuMetric?.cyclePeakDate).toBe("2026-12-09");
    expect(cpuMetric?.limit).toBe(10);
    expect(cpuMetric?.peakStatus).toBe("exceeded");
    expect(cpuMetric?.note).toContain("heavy-worker");

    expect(result.todayStatus).toBe("exceeded");
    expect(result.upgradeAdvisor.verdict).toBe("upgrade_recommended");
  });

  it("evaluates D1 daily read/write, total storage, single-DB 500 MB cap, and 10-DB account cap", () => {
    const raw = createEmptyRawUsage();
    for (let i = 1; i <= 9; i++) {
      raw.d1Names.set(`db-${i}`, `app-db-${i}`);
    }
    raw.d1Ops.set("db-1", { rowsRead: 4_185_217, rowsWritten: 193_542 });
    raw.daily.d1.set("2026-12-07", { rowsRead: 4_185_217, rowsWritten: 10_000 });
    raw.daily.d1.set("2026-12-16", { rowsRead: 500_000, rowsWritten: 193_542 });
    raw.d1DailyStorage.set("db-1", [{ date: "2026-12-16", bytes: 420_000_000 }]); // 420 MB / 500 MB = 84%

    const pricing = calculatePricing(raw, { daysInCycle: 31, r2StandardStorageRate: 0.015 });
    const result = evaluateFreeTier(raw, pricing, {
      todayDate: "2026-12-16",
      warnPct: 70,
      critPct: 90,
      basePlanUsd: 5,
      kvWriteIntervalMinutes: 15,
    });

    const d1Read = result.services.d1.metrics.find((m) => m.key === "d1_rows_read_day");
    expect(d1Read?.todayUsed).toBe(500_000);
    expect(d1Read?.cyclePeakUsed).toBe(4_185_217);
    expect(d1Read?.cyclePeakDate).toBe("2026-12-07");
    expect(d1Read?.pctPeak).toBeCloseTo(83.7, 1);
    expect(d1Read?.peakStatus).toBe("warn");

    const d1Write = result.services.d1.metrics.find((m) => m.key === "d1_rows_written_day");
    expect(d1Write?.todayUsed).toBe(193_542);
    expect(d1Write?.pctToday).toBeCloseTo(193.54, 1);
    expect(d1Write?.todayStatus).toBe("exceeded");

    const d1Count = result.services.d1.metrics.find((m) => m.key === "d1_database_count");
    expect(d1Count?.todayUsed).toBe(9);
    expect(d1Count?.limit).toBe(10);
    expect(d1Count?.todayStatus).toBe("critical");

    const d1MaxDb = result.services.d1.metrics.find((m) => m.key === "d1_storage_per_db");
    expect(d1MaxDb?.todayUsed).toBeCloseTo(420, 1);
    expect(d1MaxDb?.limit).toBe(500);
    expect(d1MaxDb?.todayStatus).toBe("warn");

    expect(result.upgradeAdvisor.verdict).toBe("upgrade_recommended");
    expect(result.upgradeAdvisor.reasons.length).toBeGreaterThanOrEqual(3);
  });

  it("distinguishes todayStatus (ok) vs cycleStatus (consider_paid) when spike happened earlier in cycle", () => {
    const raw = createEmptyRawUsage();
    raw.d1Names.set("db-1", "main");
    raw.d1Ops.set("db-1", { rowsRead: 4_000_000, rowsWritten: 20_000 });
    raw.daily.d1.set("2026-12-05", { rowsRead: 3_800_000, rowsWritten: 10_000 }); // 76% -> warn
    raw.daily.d1.set("2026-12-16", { rowsRead: 200_000, rowsWritten: 10_000 }); // 4% / 10% -> ok

    const pricing = calculatePricing(raw, { daysInCycle: 31, r2StandardStorageRate: 0.015 });
    const result = evaluateFreeTier(raw, pricing, {
      todayDate: "2026-12-16",
      warnPct: 70,
      critPct: 90,
      basePlanUsd: 5,
      kvWriteIntervalMinutes: 15,
    });

    expect(result.todayStatus).toBe("ok");
    expect(result.cycleStatus).toBe("warn");
    expect(result.upgradeAdvisor.verdict).toBe("consider_paid");
  });

  it("checks KV 1k writes/day, DO SQLite + legacy KV DO Paid-only warning, Observability 0.5 GB/day, and Builds 3k min/mo", () => {
    const raw = createEmptyRawUsage();
    raw.kvOps.set("ns1", { reads: 10_000, writes: 950, deletes: 100, lists: 50 });
    raw.daily.kv.set("2026-12-16", { reads: 10_000, writes: 950, deletes: 100, lists: 50 });
    raw.doOps.set("legacy-do", {
      requests: 1_000,
      activeTimeUs: 1_000_000,
      sqliteRowsRead: 0,
      sqliteRowsWritten: 0,
      legacyReads: 500,
      legacyWrites: 200,
      legacyDeletes: 0,
    });
    raw.daily.do.set("2026-12-16", {
      requests: 1_000,
      activeTimeUs: 1_000_000,
      sqliteRowsRead: 0,
      sqliteRowsWritten: 0,
    });
    raw.daily.observabilityBytes.set("2026-12-16", 460_000_000); // 0.46 GB / 0.5 GB = 92%
    raw.observabilityIngestedGB = 0.46;
    raw.buildsMinutes = 2_400; // 2400 / 3000 = 80%

    const pricing = calculatePricing(raw, { daysInCycle: 31, r2StandardStorageRate: 0.015 });
    const result = evaluateFreeTier(raw, pricing, {
      todayDate: "2026-12-16",
      warnPct: 70,
      critPct: 90,
      basePlanUsd: 5,
      kvWriteIntervalMinutes: 15,
    });

    const kvWrite = result.services.kv.metrics.find((m) => m.key === "kv_writes_day");
    expect(kvWrite?.pctToday).toBeCloseTo(95, 1);
    expect(kvWrite?.todayStatus).toBe("critical");

    const obs = result.services.observability.metrics.find((m) => m.key === "observability_ingestion_day");
    expect(obs?.pctToday).toBeCloseTo(92, 1);
    expect(obs?.todayStatus).toBe("critical");

    const builds = result.services.builds.metrics.find((m) => m.key === "builds_minutes_month");
    expect(builds?.pctToday).toBeCloseTo(80, 1);
    expect(builds?.todayStatus).toBe("warn");

    // Legacy KV-backed DO requires Paid plan -> triggers upgrade_recommended!
    expect(
      result.upgradeAdvisor.reasons.some(
        (r) => r.service === "durable_objects" && r.detail.toLowerCase().includes("kv-backed"),
      ),
    ).toBe(true);
    expect(result.upgradeAdvisor.verdict).toBe("upgrade_recommended");
  });
});
