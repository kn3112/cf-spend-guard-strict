import { describe, it, expect } from "vitest";
import {
  accruedStorageGBMonth,
  calculatePricing,
  createEmptyRawUsage,
  type RawUsageData,
} from "../src/pricing";

function makeRaw(mutate?: (raw: RawUsageData) => void): RawUsageData {
  const raw = createEmptyRawUsage();
  mutate?.(raw);
  return raw;
}

describe("accruedStorageGBMonth", () => {
  it("calculates accrued GB-month across days and avoids Day-1 spike false hard-kill", () => {
    // Day 1 has a temporary 60 GB spike, daysInCycle = 30.
    // Accrued GB-month = 60 / 30 = 2.0 GB-mo (under 5 GB-mo D1 included).
    // Projected EOM (latest day peak) = 60 GB-mo if spike is still current.
    const day1Only = accruedStorageGBMonth([{ date: "2026-12-01", bytes: 60e9 }], 30);
    expect(day1Only.accruedGBMo).toBeCloseTo(2.0, 6);
    expect(day1Only.projectedEomGBMo).toBeCloseTo(60.0, 6);

    // Once cleaned up on Day 2 (1 GB), latest day peak drops, clamped >= accruedGBMo
    const afterCleanup = accruedStorageGBMonth(
      [
        { date: "2026-12-01", bytes: 60e9 },
        { date: "2026-12-02", bytes: 1e9 },
      ],
      30,
    );
    expect(afterCleanup.accruedGBMo).toBeCloseTo(61 / 30, 6);
    expect(afterCleanup.projectedEomGBMo).toBeCloseTo(61 / 30, 6);

    // I4: Day 2 bytes === 0 must advance latestDate so projected EOM is NOT stuck at 60 GB!
    const emptiedDay2 = accruedStorageGBMonth(
      [
        { date: "2026-12-01", bytes: 60e9 },
        { date: "2026-12-02", bytes: 0 },
      ],
      30,
    );
    expect(emptiedDay2.accruedGBMo).toBeCloseTo(2.0, 6);
    expect(emptiedDay2.projectedEomGBMo).toBeCloseTo(2.0, 6);
  });

  it("takes max bytes per date when multiple samples exist on the same date", () => {
    const res = accruedStorageGBMonth(
      [
        { date: "2026-12-01", bytes: 2e9 },
        { date: "2026-12-01", bytes: 5e9 },
        { date: "2026-12-01", bytes: 3e9 },
      ],
      10,
    );
    expect(res.accruedGBMo).toBeCloseTo(0.5, 6);
    expect(res.projectedEomGBMo).toBeCloseTo(5.0, 6);
  });
});

describe("calculatePricing — Dec 2026 Cloudflare Workers Paid rates", () => {
  it("pools Workers + Pages requests into shared 10M quota and NEVER adds Pages wallTime/cpuTimeP50 to CPU billing", () => {
    const raw = makeRaw((r) => {
      r.workers.set("api", { requests: 8_000_000, cpuTimeUs: 40_000_000_000 }); // 40M ms CPU
      r.pages.set("marketing-site", { requests: 4_000_000, cpuTimeP50Ms: 999 });
    });

    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    // Combined requests: 12M -> 2M overage * $0.30/M = $0.60
    // Workers CPU: 40M ms -> 10M ms overage * $0.02/M = $0.20 (Pages cpuTimeP50 ignored)
    expect(priced.services.workers.overageUsd).toBeCloseTo(0.8, 6);
    expect(priced.services.pages.overageUsd).toBe(0);
    expect(priced.totalOverageUsd).toBeCloseTo(0.8, 6);

    const cpuMetric = priced.services.workers.metrics.find((m) => m.key === "cpu_ms");
    expect(cpuMetric?.used).toBeCloseTo(40_000_000, 3);
    expect(cpuMetric?.overageUsd).toBeCloseTo(0.2, 6);
  });

  it("prices D1 rows read, rows written, and accrued vs projected storage accurately", () => {
    const raw = makeRaw((r) => {
      r.d1Names.set("db-1", "prod-db");
      r.d1Ops.set("db-1", { rowsRead: 26_000_000_000, rowsWritten: 50_500_000 });
      // 30 days at 7 GB/day = 7 GB-mo accrued -> 2 GB-mo overage * $0.75 = $1.50
      const peaks = Array.from({ length: 30 }, (_, i) => ({
        date: `2026-12-${String(i + 1).padStart(2, "0")}`,
        bytes: 7e9,
      }));
      r.d1DailyStorage.set("db-1", peaks);
    });

    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    // Read: 1B overage = 1000M * $0.001 = $1.00
    // Write: 0.5M overage * $1.00 = $0.50
    // Storage: 2 GB-mo * $0.75 = $1.50
    expect(priced.services.d1.overageUsd).toBeCloseTo(3.0, 6);
    expect(priced.services.d1.projectedEomStorageOverageUsd).toBeCloseTo(1.5, 6);
  });

  it("normalizes KV hyphenated UUID storage IDs to match 32-char hex REST/ops IDs", () => {
    const hexId = "a1b2c3d4e5f611112222333344445555";
    const uuidId = "A1B2C3D4-E5F6-1111-2222-333344445555";
    const raw = makeRaw((r) => {
      r.kvNames.set(hexId, "sessions-kv");
      r.kvOps.set(hexId, {
        reads: 11_000_000, // +1M * $0.50 = $0.50
        writes: 1_100_000, // +0.1M * $5.00 = $0.50
        deletes: 1_050_000, // +0.05M * $5.00 = $0.25
        lists: 1_020_000, // +0.02M * $5.00 = $0.10
      });
      // Storage arrives with hyphenated UUID!
      const peaks = Array.from({ length: 30 }, (_, i) => ({
        date: `2026-12-${String(i + 1).padStart(2, "0")}`,
        bytes: 2e9, // 2 GB-mo -> +1 GB-mo * $0.50 = $0.50
      }));
      r.kvDailyStorage.set(uuidId, peaks);
    });

    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    expect(priced.services.kv.overageUsd).toBeCloseTo(1.85, 6);
    // Joined into a single normalized resource entry named "sessions-kv"
    expect(priced.services.kv.topResources).toHaveLength(1);
    expect(priced.services.kv.topResources[0]?.id).toBe(hexId);
    expect(priced.services.kv.topResources[0]?.name).toBe("sessions-kv");
  });

  it("prices Durable Objects requests, activeTime (µs -> GB-s), SQLite, and Legacy KV storage", () => {
    const raw = makeRaw((r) => {
      r.doOps.set("do-worker", {
        requests: 3_000_000, // +2M * $0.15 = $0.30
        activeTimeUs: 4_000_000_000_000, // 4,000,000s * 0.125 = 500,000 GB-s -> +100k GB-s * $12.50/M = $1.25
        sqliteRowsRead: 26_000_000_000, // +1B = 1000M * $0.001 = $1.00
        sqliteRowsWritten: 51_000_000, // +1M * $1.00 = $1.00
        legacyReads: 2_000_000, // +1M * $0.20 = $0.20
        legacyWrites: 1_500_000, // +0.5M * $1.00 = $0.50
        legacyDeletes: 1_200_000, // +0.2M * $1.00 = $0.20
      });
      const sqlitePeaks = Array.from({ length: 30 }, (_, i) => ({
        date: `2026-12-${String(i + 1).padStart(2, "0")}`,
        bytes: 6e9, // 6 GB-mo -> +1 GB-mo * $0.20 = $0.20
      }));
      const legacyPeaks = Array.from({ length: 30 }, (_, i) => ({
        date: `2026-12-${String(i + 1).padStart(2, "0")}`,
        bytes: 2e9, // 2 GB-mo -> +1 GB-mo * $0.20 = $0.20
      }));
      r.doSqliteDailyStorage.set("do-worker", sqlitePeaks);
      r.doLegacyDailyStorage.set("do-worker", legacyPeaks);
    });

    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    // 0.30 + 1.25 + 1.00 + 1.00 + 0.20 + 0.50 + 0.20 + 0.20 + 0.20 = $4.85
    expect(priced.services.durable_objects.overageUsd).toBeCloseTo(4.85, 6);
  });

  it("prices R2 Standard (with configurable storage rate) and Infrequent Access", () => {
    const raw = makeRaw((r) => {
      r.r2Ops.set("media", {
        classA: 1_100_000, // +0.1M * $4.50 = $0.45
        classB: 11_000_000, // +1M * $0.36 = $0.36
        iaClassA: 100_000, // 0.1M * $9.00 = $0.90
        iaClassB: 1_000_000, // 1M * $0.90 = $0.90
      });
      const stdPeaks = Array.from({ length: 30 }, (_, i) => ({
        date: `2026-12-${String(i + 1).padStart(2, "0")}`,
        bytes: 110e9, // 110 GB-mo -> +100 GB-mo
      }));
      const iaPeaks = Array.from({ length: 30 }, (_, i) => ({
        date: `2026-12-${String(i + 1).padStart(2, "0")}`,
        bytes: 50e9, // 50 GB-mo * $0.01 = $0.50
      }));
      r.r2StandardDailyStorage.set("media", stdPeaks);
      r.r2IaDailyStorage.set("media", iaPeaks);
    });

    const pricedDefault = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    // Standard storage: 100 * 0.015 = $1.50; Total = 0.45 + 0.36 + 0.90 + 0.90 + 1.50 + 0.50 = $4.61
    expect(pricedDefault.services.r2.overageUsd).toBeCloseTo(4.61, 6);

    const pricedNewRate = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.0185 });
    // Standard storage: 100 * 0.0185 = $1.85; Total = $4.96
    expect(pricedNewRate.services.r2.overageUsd).toBeCloseTo(4.96, 6);
  });

  it("prices Queues, Workflows, Vectorize v2, Workers AI (per-UTC-day 10k free deduction), Observability, and Builds", () => {
    const raw = makeRaw((r) => {
      r.queuesOps.set("jobs-queue", { name: "jobs-queue", ops: 2_000_000 }); // +1M * $0.40 = $0.40
      r.workflowsSteps.set("order-flow", 600_000); // +100k * $0.80/100k = $0.80
      r.vectorize.set("docs-idx", {
        queriedDims: 60_000_000, // +10M * $0.01/M = $0.10
        storedDims: 110_000_000, // +100M * $0.05/100M = $0.05
      });
      // Workers AI: Day 1 = 8,000 (0 billable); Day 2 = 25,000 + 35,000 = 60,000 (50,000 billable)
      // 50,000 / 1,000 * $0.011 = $0.55
      r.aiDailyByModel.push(
        { date: "2026-12-01", modelId: "@cf/meta/llama-3", neurons: 8_000 },
        { date: "2026-12-02", modelId: "@cf/meta/llama-3", neurons: 25_000 },
        { date: "2026-12-02", modelId: "@cf/baai/bge-base", neurons: 35_000 },
      );
      // Observability: 60 GB ingested -> +10 GB * $0.25 = $2.50
      // Storage est: 60 * 7 / 30 = 14 GB-mo -> +4 GB-mo * $0.10 = $0.40 -> $2.90
      r.observabilityIngestedGB = 60;
      r.observabilityByService.set("api-worker", 60e9);
      // Builds: 6,200 min -> +200 min * $0.005 = $1.00
      r.buildsMinutes = 6_200;
    });

    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    expect(priced.services.queues.overageUsd).toBeCloseTo(0.4, 6);
    expect(priced.services.workflows.overageUsd).toBeCloseTo(0.8, 6);
    expect(priced.services.vectorize.overageUsd).toBeCloseTo(0.15, 6);
    expect(priced.services.workers_ai.overageUsd).toBeCloseTo(0.55, 6);
    expect(priced.services.observability.overageUsd).toBeCloseTo(2.9, 6);
    expect(priced.services.builds.overageUsd).toBeCloseTo(1.0, 6);
    expect(priced.totalOverageUsd).toBeCloseTo(5.8, 6);
  });

  it("handles prototype-polluting script and resource names safely (constructor, __proto__, toString)", () => {
    const raw = makeRaw((r) => {
      r.workers.set("constructor", { requests: 11_000_000, cpuTimeUs: 1_000_000 });
      r.workers.set("__proto__", { requests: 1_000_000, cpuTimeUs: 1_000_000 });
      r.d1Ops.set("toString", { rowsRead: 26_000_000_000, rowsWritten: 0 });
    });

    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    // Workers: 12M req -> +2M * $0.30 = $0.60; D1: +1B read = $1.00
    expect(priced.services.workers.overageUsd).toBeCloseTo(0.6, 6);
    expect(priced.services.d1.overageUsd).toBeCloseTo(1.0, 6);
    expect(priced.services.workers.topResources[0]?.name).toBe("constructor");
  });

  it("I6 & I9: attributes DO storage/legacy overage in topResources and marks Workers card active when Pages alone triggers pooled overage", () => {
    const raw = makeRaw((r) => {
      // Zero Workers requests, 12M Pages requests -> $0.60 pooled Workers request overage
      r.pages.set("docs-site", { requests: 12_000_000, cpuTimeP50Ms: 4.2 });
      // Legacy DO KV storage overage (2 GB-mo across 30 days -> +1 GB-mo * $0.20 = $0.20)
      r.doLegacyDailyStorage.set(
        "legacy-do-ns",
        Array.from({ length: 30 }, (_, i) => ({
          date: `2026-12-${String(i + 1).padStart(2, "0")}`,
          bytes: 2e9,
        })),
      );
    });

    const priced = calculatePricing(raw, { daysInCycle: 30, r2StandardStorageRate: 0.015 });
    expect(priced.services.workers.overageUsd).toBeCloseTo(0.6, 6);
    expect(priced.services.workers.status).toBe("active");
    expect(priced.services.durable_objects.overageUsd).toBeCloseTo(0.2, 6);
    expect(priced.services.durable_objects.topResources[0]?.overageUsd).toBeCloseTo(0.2, 6);
  });
});
