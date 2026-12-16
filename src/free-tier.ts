import type { PricingResult, RawUsageData } from "./pricing";
import {
  ALL_SERVICE_IDS,
  type FreeMetricBreakdown,
  type FreeMetricWindow,
  type FreeQuotaStatus,
  type FreeServiceSummary,
  type FreeTierEvaluation,
  type ServiceId,
  type UpgradeAdvisorReason,
  type UpgradeVerdict,
} from "./types";

/**
 * Official Cloudflare Workers Free Tier quotas (verified Dec 2026 docs).
 */
export const FREE_TIER_LIMITS = {
  workersRequestsPerDay: 100_000,
  workersCpuMsPerInvocation: 10,
  d1RowsReadPerDay: 5_000_000,
  d1RowsWrittenPerDay: 100_000,
  d1StorageTotalGB: 5,
  d1StorageMaxPerDbMB: 500,
  d1DatabasesMax: 10,
  kvReadsPerDay: 100_000,
  kvWritesPerDay: 1_000,
  kvDeletesPerDay: 1_000,
  kvListsPerDay: 1_000,
  kvStorageTotalGB: 1,
  doRequestsPerDay: 100_000,
  doDurationGBsPerDay: 13_000,
  doSqliteRowsReadPerDay: 5_000_000,
  doSqliteRowsWrittenPerDay: 100_000,
  doSqliteStorageTotalGB: 5,
  r2StorageGBMoPerMonth: 10,
  r2ClassAPerMonth: 1_000_000,
  r2ClassBPerMonth: 10_000_000,
  queuesOpsPerDay: 10_000,
  workflowsStepsPerDay: 3_000,
  vectorizeQueriedDimsPerMonth: 30_000_000,
  vectorizeStoredDimsTotal: 5_000_000,
  aiNeuronsPerDay: 10_000,
  observabilityIngestionGBPerDay: 0.5,
  buildsMinutesPerMonth: 3_000,
} as const;

const BYTES_PER_GB = 1_000_000_000;
const BYTES_PER_MB = 1_000_000;
const STATUS_RANK: Record<FreeQuotaStatus, number> = {
  ok: 0,
  warn: 1,
  critical: 2,
  exceeded: 3,
};

function maxStatus(a: FreeQuotaStatus, b: FreeQuotaStatus): FreeQuotaStatus {
  return STATUS_RANK[a] >= STATUS_RANK[b] ? a : b;
}

function classifyPct(pct: number, warnPct: number, critPct: number): FreeQuotaStatus {
  if (pct >= 100) return "exceeded";
  if (pct >= critPct) return "critical";
  if (pct >= warnPct) return "warn";
  return "ok";
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function roundUsd(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function calcPct(used: number, limit: number): number {
  if (limit <= 0) return used > 0 ? 100 : 0;
  return round2((used / limit) * 100);
}

function latestBytesFromDailyMap(
  storageMap: Map<string, Array<{ date: string; bytes: number }>>,
): { totalBytes: number; maxSingleBytes: number; maxSingleId: string | null } {
  let totalBytes = 0;
  let maxSingleBytes = 0;
  let maxSingleId: string | null = null;

  for (const [id, points] of storageMap.entries()) {
    let latestDate = "";
    let latestBytes = 0;
    for (const pt of points) {
      const b = Math.max(0, pt.bytes);
      if (pt.date > latestDate || (pt.date === latestDate && b > latestBytes)) {
        latestDate = pt.date;
        latestBytes = b;
      }
    }
    totalBytes += latestBytes;
    if (latestBytes > maxSingleBytes) {
      maxSingleBytes = latestBytes;
      maxSingleId = id;
    }
  }
  return { totalBytes, maxSingleBytes, maxSingleId };
}

function fmtCompact(val: number): string {
  if (Math.abs(val) >= 1_000_000_000) return `${(val / 1_000_000_000).toFixed(2)}B`;
  if (Math.abs(val) >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
  if (Math.abs(val) >= 1_000) return `${(val / 1_000).toFixed(1)}k`;
  if (!Number.isInteger(val)) return val.toFixed(2);
  return String(val);
}

export interface EvaluateFreeTierOptions {
  todayDate: string;
  warnPct: number;
  critPct: number;
  basePlanUsd: number;
  kvWriteIntervalMinutes: number;
}

export function evaluateFreeTier(
  raw: RawUsageData,
  pricing: PricingResult,
  options: EvaluateFreeTierOptions,
): FreeTierEvaluation {
  const { todayDate, warnPct, critPct, basePlanUsd, kvWriteIntervalMinutes } = options;

  const makeMetric = (params: {
    key: string;
    label: string;
    unit: string;
    window: FreeMetricWindow;
    todayUsed: number;
    cyclePeakUsed?: number;
    cyclePeakDate?: string | null;
    limit: number;
    note?: string;
  }): FreeMetricBreakdown => {
    const todayUsed = Math.max(0, params.todayUsed);
    const cyclePeakUsed = Math.max(todayUsed, params.cyclePeakUsed ?? todayUsed);
    const cyclePeakDate =
      params.cyclePeakDate !== undefined
        ? params.cyclePeakDate
        : cyclePeakUsed > 0
          ? todayDate
          : null;
    const pctToday = calcPct(todayUsed, params.limit);
    const pctPeak = calcPct(cyclePeakUsed, params.limit);
    const todayStatus = classifyPct(pctToday, warnPct, critPct);
    const peakStatus = classifyPct(pctPeak, warnPct, critPct);
    return {
      key: params.key,
      label: params.label,
      unit: params.unit,
      window: params.window,
      todayUsed,
      cyclePeakUsed,
      cyclePeakDate,
      limit: params.limit,
      pctToday,
      pctPeak,
      todayStatus,
      peakStatus,
      status: maxStatus(todayStatus, peakStatus),
      ...(params.note ? { note: params.note } : {}),
    };
  };

  // --- 1. Workers (pooled daily requests with Pages + 10ms per-invocation CPU) ---
  const allWorkerPageDates = new Set<string>([
    ...raw.daily.workersRequests.keys(),
    ...raw.daily.pagesRequests.keys(),
  ]);
  const todayWorkersReq = raw.daily.workersRequests.get(todayDate) ?? 0;
  const todayPagesReq = raw.daily.pagesRequests.get(todayDate) ?? 0;
  const todayPooledReq = todayWorkersReq + todayPagesReq;
  let peakPooledReq = todayPooledReq;
  let peakPooledDate: string | null = todayPooledReq > 0 ? todayDate : null;
  for (const d of allWorkerPageDates) {
    const total = (raw.daily.workersRequests.get(d) ?? 0) + (raw.daily.pagesRequests.get(d) ?? 0);
    if (total > peakPooledReq) {
      peakPooledReq = total;
      peakPooledDate = d;
    }
  }

  const todayCpuPeak = raw.daily.workersMaxCpuUs.get(todayDate);
  const todayMaxCpuMs = round2((todayCpuPeak?.maxCpuUs ?? 0) / 1_000);
  let cycleMaxCpuUs = todayCpuPeak?.maxCpuUs ?? 0;
  let cycleMaxCpuP99Us = todayCpuPeak?.p99CpuUs ?? 0;
  let cycleMaxCpuDate: string | null = cycleMaxCpuUs > 0 ? todayDate : null;
  let cycleMaxCpuScript = todayCpuPeak?.scriptName ?? "";
  for (const [d, entry] of raw.daily.workersMaxCpuUs.entries()) {
    if (entry.maxCpuUs > cycleMaxCpuUs) {
      cycleMaxCpuUs = entry.maxCpuUs;
      cycleMaxCpuP99Us = entry.p99CpuUs;
      cycleMaxCpuDate = d;
      cycleMaxCpuScript = entry.scriptName;
    }
  }
  // Fallback if caller populated raw.workers[].maxCpuUs directly without daily map
  for (const [scriptName, w] of raw.workers.entries()) {
    if ((w.maxCpuUs ?? 0) > cycleMaxCpuUs) {
      cycleMaxCpuUs = w.maxCpuUs ?? 0;
      cycleMaxCpuP99Us = w.p99CpuUs ?? 0;
      cycleMaxCpuScript = scriptName;
      cycleMaxCpuDate = cycleMaxCpuDate ?? todayDate;
    }
  }
  const cycleMaxCpuMs = round2(cycleMaxCpuUs / 1_000);
  const cycleP99CpuMs = round2(cycleMaxCpuP99Us / 1_000);
  const cpuNote = cycleMaxCpuScript
    ? `Peak worker: ${cycleMaxCpuScript} (P99 ${cycleP99CpuMs.toFixed(1)} ms). Free hard limit: 10 ms CPU/invocation.`
    : "Free hard limit: 10 ms CPU/invocation (static assets unlimited).";

  const workersMetrics: FreeMetricBreakdown[] = [
    makeMetric({
      key: "workers_requests_day",
      label: "Requests / day (Pooled)",
      unit: "req",
      window: "day",
      todayUsed: todayPooledReq,
      cyclePeakUsed: peakPooledReq,
      cyclePeakDate: peakPooledDate,
      limit: FREE_TIER_LIMITS.workersRequestsPerDay,
      note: "Pooled Workers + Pages Functions; resets 00:00 UTC.",
    }),
    makeMetric({
      key: "workers_cpu_invocation",
      label: "Peak CPU / invocation",
      unit: "ms",
      window: "invocation",
      todayUsed: todayMaxCpuMs,
      cyclePeakUsed: cycleMaxCpuMs,
      cyclePeakDate: cycleMaxCpuDate,
      limit: FREE_TIER_LIMITS.workersCpuMsPerInvocation,
      note: cpuNote,
    }),
  ];

  // --- 2. D1 ---
  const todayD1 = raw.daily.d1.get(todayDate) ?? { rowsRead: 0, rowsWritten: 0 };
  let peakD1Read = todayD1.rowsRead;
  let peakD1ReadDate: string | null = todayD1.rowsRead > 0 ? todayDate : null;
  let peakD1Write = todayD1.rowsWritten;
  let peakD1WriteDate: string | null = todayD1.rowsWritten > 0 ? todayDate : null;
  for (const [d, ops] of raw.daily.d1.entries()) {
    if (ops.rowsRead > peakD1Read) {
      peakD1Read = ops.rowsRead;
      peakD1ReadDate = d;
    }
    if (ops.rowsWritten > peakD1Write) {
      peakD1Write = ops.rowsWritten;
      peakD1WriteDate = d;
    }
  }
  const d1Storage = latestBytesFromDailyMap(raw.d1DailyStorage);
  const d1TotalGB = round4(d1Storage.totalBytes / BYTES_PER_GB);
  const d1MaxDbMB = round2(d1Storage.maxSingleBytes / BYTES_PER_MB);
  const d1MaxDbName = d1Storage.maxSingleId
    ? (raw.d1Names.get(d1Storage.maxSingleId) ?? d1Storage.maxSingleId)
    : null;
  const d1DbCount = new Set<string>([
    ...raw.d1Names.keys(),
    ...raw.d1Ops.keys(),
    ...raw.d1DailyStorage.keys(),
  ]).size;

  const d1Metrics: FreeMetricBreakdown[] = [
    makeMetric({
      key: "d1_rows_read_day",
      label: "Rows Read / day",
      unit: "rows",
      window: "day",
      todayUsed: todayD1.rowsRead,
      cyclePeakUsed: peakD1Read,
      cyclePeakDate: peakD1ReadDate,
      limit: FREE_TIER_LIMITS.d1RowsReadPerDay,
    }),
    makeMetric({
      key: "d1_rows_written_day",
      label: "Rows Written / day",
      unit: "rows",
      window: "day",
      todayUsed: todayD1.rowsWritten,
      cyclePeakUsed: peakD1Write,
      cyclePeakDate: peakD1WriteDate,
      limit: FREE_TIER_LIMITS.d1RowsWrittenPerDay,
    }),
    makeMetric({
      key: "d1_storage_total",
      label: "Total Storage",
      unit: "GB",
      window: "total",
      todayUsed: d1TotalGB,
      limit: FREE_TIER_LIMITS.d1StorageTotalGB,
    }),
    makeMetric({
      key: "d1_storage_per_db",
      label: "Largest Single DB",
      unit: "MB",
      window: "total",
      todayUsed: d1MaxDbMB,
      limit: FREE_TIER_LIMITS.d1StorageMaxPerDbMB,
      note: d1MaxDbName ? `Largest DB: ${d1MaxDbName}` : undefined,
    }),
    makeMetric({
      key: "d1_database_count",
      label: "Database Count",
      unit: "DBs",
      window: "total",
      todayUsed: d1DbCount,
      limit: FREE_TIER_LIMITS.d1DatabasesMax,
      note: "Free plan hard cap: 10 databases per account (Paid: 50,000).",
    }),
  ];

  // --- 3. Workers KV ---
  const todayKv = raw.daily.kv.get(todayDate) ?? { reads: 0, writes: 0, deletes: 0, lists: 0 };
  let peakKvRead = todayKv.reads;
  let peakKvReadDate: string | null = todayKv.reads > 0 ? todayDate : null;
  let peakKvWrite = todayKv.writes;
  let peakKvWriteDate: string | null = todayKv.writes > 0 ? todayDate : null;
  let peakKvDelete = todayKv.deletes;
  let peakKvDeleteDate: string | null = todayKv.deletes > 0 ? todayDate : null;
  let peakKvList = todayKv.lists;
  let peakKvListDate: string | null = todayKv.lists > 0 ? todayDate : null;
  for (const [d, ops] of raw.daily.kv.entries()) {
    if (ops.reads > peakKvRead) {
      peakKvRead = ops.reads;
      peakKvReadDate = d;
    }
    if (ops.writes > peakKvWrite) {
      peakKvWrite = ops.writes;
      peakKvWriteDate = d;
    }
    if (ops.deletes > peakKvDelete) {
      peakKvDelete = ops.deletes;
      peakKvDeleteDate = d;
    }
    if (ops.lists > peakKvList) {
      peakKvList = ops.lists;
      peakKvListDate = d;
    }
  }
  const kvStorage = latestBytesFromDailyMap(raw.kvDailyStorage);
  const kvTotalGB = round4(kvStorage.totalBytes / BYTES_PER_GB);
  const kvGuardNote =
    kvWriteIntervalMinutes > 0
      ? `Free-mode guard throttles cron KV writes every ${kvWriteIntervalMinutes}m (<=120 writes/day vs 864 unthrottled).`
      : "KV write throttling disabled (FREE_SNAPSHOT_WRITE_INTERVAL_MINUTES=0).";

  const kvMetrics: FreeMetricBreakdown[] = [
    makeMetric({
      key: "kv_reads_day",
      label: "Reads / day",
      unit: "ops",
      window: "day",
      todayUsed: todayKv.reads,
      cyclePeakUsed: peakKvRead,
      cyclePeakDate: peakKvReadDate,
      limit: FREE_TIER_LIMITS.kvReadsPerDay,
    }),
    makeMetric({
      key: "kv_writes_day",
      label: "Writes / day",
      unit: "ops",
      window: "day",
      todayUsed: todayKv.writes,
      cyclePeakUsed: peakKvWrite,
      cyclePeakDate: peakKvWriteDate,
      limit: FREE_TIER_LIMITS.kvWritesPerDay,
      note: kvGuardNote,
    }),
    makeMetric({
      key: "kv_deletes_day",
      label: "Deletes / day",
      unit: "ops",
      window: "day",
      todayUsed: todayKv.deletes,
      cyclePeakUsed: peakKvDelete,
      cyclePeakDate: peakKvDeleteDate,
      limit: FREE_TIER_LIMITS.kvDeletesPerDay,
    }),
    makeMetric({
      key: "kv_lists_day",
      label: "Lists / day",
      unit: "ops",
      window: "day",
      todayUsed: todayKv.lists,
      cyclePeakUsed: peakKvList,
      cyclePeakDate: peakKvListDate,
      limit: FREE_TIER_LIMITS.kvListsPerDay,
    }),
    makeMetric({
      key: "kv_storage_total",
      label: "Total Storage",
      unit: "GB",
      window: "total",
      todayUsed: kvTotalGB,
      limit: FREE_TIER_LIMITS.kvStorageTotalGB,
    }),
  ];

  // --- 4. Durable Objects (SQLite-only on Free) ---
  const todayDo = raw.daily.do.get(todayDate) ?? {
    requests: 0,
    activeTimeUs: 0,
    sqliteRowsRead: 0,
    sqliteRowsWritten: 0,
  };
  let peakDoReq = todayDo.requests;
  let peakDoReqDate: string | null = todayDo.requests > 0 ? todayDate : null;
  let peakDoGbs = (todayDo.activeTimeUs / 1_000_000) * 0.125;
  let peakDoGbsDate: string | null = peakDoGbs > 0 ? todayDate : null;
  let peakDoRead = todayDo.sqliteRowsRead;
  let peakDoReadDate: string | null = todayDo.sqliteRowsRead > 0 ? todayDate : null;
  let peakDoWrite = todayDo.sqliteRowsWritten;
  let peakDoWriteDate: string | null = todayDo.sqliteRowsWritten > 0 ? todayDate : null;
  for (const [d, ops] of raw.daily.do.entries()) {
    if (ops.requests > peakDoReq) {
      peakDoReq = ops.requests;
      peakDoReqDate = d;
    }
    const gbs = (ops.activeTimeUs / 1_000_000) * 0.125;
    if (gbs > peakDoGbs) {
      peakDoGbs = gbs;
      peakDoGbsDate = d;
    }
    if (ops.sqliteRowsRead > peakDoRead) {
      peakDoRead = ops.sqliteRowsRead;
      peakDoReadDate = d;
    }
    if (ops.sqliteRowsWritten > peakDoWrite) {
      peakDoWrite = ops.sqliteRowsWritten;
      peakDoWriteDate = d;
    }
  }
  const doSqlStorage = latestBytesFromDailyMap(raw.doSqliteDailyStorage);
  const doLegacyStorage = latestBytesFromDailyMap(raw.doLegacyDailyStorage);
  let hasLegacyKvDo = doLegacyStorage.totalBytes > 0;
  for (const ops of raw.doOps.values()) {
    if (ops.legacyReads > 0 || ops.legacyWrites > 0 || ops.legacyDeletes > 0) {
      hasLegacyKvDo = true;
      break;
    }
  }
  const doMetrics: FreeMetricBreakdown[] = [
    makeMetric({
      key: "do_requests_day",
      label: "Requests / day",
      unit: "req",
      window: "day",
      todayUsed: todayDo.requests,
      cyclePeakUsed: peakDoReq,
      cyclePeakDate: peakDoReqDate,
      limit: FREE_TIER_LIMITS.doRequestsPerDay,
    }),
    makeMetric({
      key: "do_duration_day",
      label: "Duration / day",
      unit: "GB-s",
      window: "day",
      todayUsed: round2((todayDo.activeTimeUs / 1_000_000) * 0.125),
      cyclePeakUsed: round2(peakDoGbs),
      cyclePeakDate: peakDoGbsDate,
      limit: FREE_TIER_LIMITS.doDurationGBsPerDay,
    }),
    makeMetric({
      key: "do_sqlite_read_day",
      label: "SQLite Rows Read / day",
      unit: "rows",
      window: "day",
      todayUsed: todayDo.sqliteRowsRead,
      cyclePeakUsed: peakDoRead,
      cyclePeakDate: peakDoReadDate,
      limit: FREE_TIER_LIMITS.doSqliteRowsReadPerDay,
    }),
    makeMetric({
      key: "do_sqlite_write_day",
      label: "SQLite Rows Written / day",
      unit: "rows",
      window: "day",
      todayUsed: todayDo.sqliteRowsWritten,
      cyclePeakUsed: peakDoWrite,
      cyclePeakDate: peakDoWriteDate,
      limit: FREE_TIER_LIMITS.doSqliteRowsWrittenPerDay,
    }),
    makeMetric({
      key: "do_sqlite_storage_total",
      label: "SQLite Storage",
      unit: "GB",
      window: "total",
      todayUsed: round4(doSqlStorage.totalBytes / BYTES_PER_GB),
      limit: FREE_TIER_LIMITS.doSqliteStorageTotalGB,
      note: hasLegacyKvDo
        ? "Legacy KV-backed Durable Objects detected — KV-backed DO requires Workers Paid."
        : "Free tier supports SQLite-backed Durable Objects only.",
    }),
  ];

  // --- 5. R2 (monthly free tier) ---
  const r2PaidMetrics = pricing.services.r2.metrics;
  const r2StdStorage = r2PaidMetrics.find((m) => m.key === "r2_std_storage")?.used ?? 0;
  const r2ClassA = r2PaidMetrics.find((m) => m.key === "r2_std_class_a")?.used ?? 0;
  const r2ClassB = r2PaidMetrics.find((m) => m.key === "r2_std_class_b")?.used ?? 0;
  const r2Metrics: FreeMetricBreakdown[] = [
    makeMetric({
      key: "r2_storage_month",
      label: "Standard Storage / mo",
      unit: "GB-mo",
      window: "month",
      todayUsed: round4(r2StdStorage),
      limit: FREE_TIER_LIMITS.r2StorageGBMoPerMonth,
    }),
    makeMetric({
      key: "r2_class_a_month",
      label: "Class A Ops / mo",
      unit: "ops",
      window: "month",
      todayUsed: r2ClassA,
      limit: FREE_TIER_LIMITS.r2ClassAPerMonth,
    }),
    makeMetric({
      key: "r2_class_b_month",
      label: "Class B Ops / mo",
      unit: "ops",
      window: "month",
      todayUsed: r2ClassB,
      limit: FREE_TIER_LIMITS.r2ClassBPerMonth,
    }),
  ];

  // --- 6. Queues ---
  const todayQueues = raw.daily.queuesOps.get(todayDate) ?? 0;
  let peakQueues = todayQueues;
  let peakQueuesDate: string | null = todayQueues > 0 ? todayDate : null;
  for (const [d, ops] of raw.daily.queuesOps.entries()) {
    if (ops > peakQueues) {
      peakQueues = ops;
      peakQueuesDate = d;
    }
  }
  const queuesMetrics: FreeMetricBreakdown[] = [
    makeMetric({
      key: "queues_ops_day",
      label: "Operations / day",
      unit: "ops",
      window: "day",
      todayUsed: todayQueues,
      cyclePeakUsed: peakQueues,
      cyclePeakDate: peakQueuesDate,
      limit: FREE_TIER_LIMITS.queuesOpsPerDay,
    }),
  ];

  // --- 7. Workflows ---
  const todayWf = raw.daily.workflowsSteps.get(todayDate) ?? 0;
  let peakWf = todayWf;
  let peakWfDate: string | null = todayWf > 0 ? todayDate : null;
  for (const [d, steps] of raw.daily.workflowsSteps.entries()) {
    if (steps > peakWf) {
      peakWf = steps;
      peakWfDate = d;
    }
  }
  const workflowsMetrics: FreeMetricBreakdown[] = [
    makeMetric({
      key: "workflows_steps_day",
      label: "Steps / day",
      unit: "steps",
      window: "day",
      todayUsed: todayWf,
      cyclePeakUsed: peakWf,
      cyclePeakDate: peakWfDate,
      limit: FREE_TIER_LIMITS.workflowsStepsPerDay,
    }),
  ];

  // --- 8. Vectorize ---
  let vecQueried = 0;
  let vecStored = 0;
  for (const v of raw.vectorize.values()) {
    vecQueried += v.queriedDims;
    vecStored += v.storedDims;
  }
  const vectorizeMetrics: FreeMetricBreakdown[] = [
    makeMetric({
      key: "vectorize_queried_month",
      label: "Queried Dims / mo",
      unit: "dims",
      window: "month",
      todayUsed: vecQueried,
      limit: FREE_TIER_LIMITS.vectorizeQueriedDimsPerMonth,
      note: "Vectorize production access generally requires Workers Paid.",
    }),
    makeMetric({
      key: "vectorize_stored_total",
      label: "Stored Dims",
      unit: "dims",
      window: "total",
      todayUsed: vecStored,
      limit: FREE_TIER_LIMITS.vectorizeStoredDimsTotal,
    }),
  ];

  // --- 9. Workers AI ---
  const aiByDate = new Map<string, number>();
  for (const row of raw.aiDailyByModel) {
    aiByDate.set(row.date, (aiByDate.get(row.date) ?? 0) + row.neurons);
  }
  const todayAi = aiByDate.get(todayDate) ?? 0;
  let peakAi = todayAi;
  let peakAiDate: string | null = todayAi > 0 ? todayDate : null;
  for (const [d, neurons] of aiByDate.entries()) {
    if (neurons > peakAi) {
      peakAi = neurons;
      peakAiDate = d;
    }
  }
  const aiMetrics: FreeMetricBreakdown[] = [
    makeMetric({
      key: "ai_neurons_day",
      label: "Neurons / day",
      unit: "neurons",
      window: "day",
      todayUsed: todayAi,
      cyclePeakUsed: peakAi,
      cyclePeakDate: peakAiDate,
      limit: FREE_TIER_LIMITS.aiNeuronsPerDay,
    }),
  ];

  // --- 10. Observability ---
  const todayObsGB = round4((raw.daily.observabilityBytes.get(todayDate) ?? 0) / BYTES_PER_GB);
  let peakObsGB = todayObsGB;
  let peakObsDate: string | null = todayObsGB > 0 ? todayDate : null;
  for (const [d, bytes] of raw.daily.observabilityBytes.entries()) {
    const gb = round4(bytes / BYTES_PER_GB);
    if (gb > peakObsGB) {
      peakObsGB = gb;
      peakObsDate = d;
    }
  }
  const obsMetrics: FreeMetricBreakdown[] = [
    makeMetric({
      key: "observability_ingestion_day",
      label: "Log/Trace Ingestion / day",
      unit: "GB",
      window: "day",
      todayUsed: todayObsGB,
      cyclePeakUsed: peakObsGB,
      cyclePeakDate: peakObsDate,
      limit: FREE_TIER_LIMITS.observabilityIngestionGBPerDay,
      note: "Free: 0.5 GB/day UTC (drops excess logs until 00:00 UTC); 7-day retention.",
    }),
  ];

  // --- 11. Pages Functions ---
  let peakPagesOnly = todayPagesReq;
  let peakPagesDate: string | null = todayPagesReq > 0 ? todayDate : null;
  for (const [d, req] of raw.daily.pagesRequests.entries()) {
    if (req > peakPagesOnly) {
      peakPagesOnly = req;
      peakPagesDate = d;
    }
  }
  const pagesMetrics: FreeMetricBreakdown[] = [
    makeMetric({
      key: "pages_requests_day",
      label: "Pages Functions / day",
      unit: "req",
      window: "day",
      todayUsed: todayPagesReq,
      cyclePeakUsed: peakPagesOnly,
      cyclePeakDate: peakPagesDate,
      limit: FREE_TIER_LIMITS.workersRequestsPerDay,
      note: "Shares 100k/day pool with Workers (static assets unlimited).",
    }),
  ];

  // --- 12. Workers Builds ---
  const buildsMetrics: FreeMetricBreakdown[] = [
    makeMetric({
      key: "builds_minutes_month",
      label: "Build Minutes / mo",
      unit: "min",
      window: "month",
      todayUsed: round2(raw.buildsMinutes),
      limit: FREE_TIER_LIMITS.buildsMinutesPerMonth,
    }),
  ];

  const metricsByService: Record<ServiceId, FreeMetricBreakdown[]> = {
    workers: workersMetrics,
    d1: d1Metrics,
    kv: kvMetrics,
    durable_objects: doMetrics,
    r2: r2Metrics,
    queues: queuesMetrics,
    workflows: workflowsMetrics,
    vectorize: vectorizeMetrics,
    workers_ai: aiMetrics,
    observability: obsMetrics,
    pages: pagesMetrics,
    builds: buildsMetrics,
  };

  const services = Object.create(null) as Record<ServiceId, FreeServiceSummary>;
  let todayStatus: FreeQuotaStatus = "ok";
  let cycleStatus: FreeQuotaStatus = "ok";
  let maxPctToday = 0;
  let maxPctCyclePeak = 0;
  const reasons: UpgradeAdvisorReason[] = [];

  for (const id of ALL_SERVICE_IDS) {
    const paidSvc = pricing.services[id];
    const metrics = metricsByService[id];
    let svcTodayStatus: FreeQuotaStatus = "ok";
    let svcPeakStatus: FreeQuotaStatus = "ok";
    let svcMaxPctToday = 0;
    let svcMaxPctPeak = 0;

    for (const m of metrics) {
      svcTodayStatus = maxStatus(svcTodayStatus, m.todayStatus);
      svcPeakStatus = maxStatus(svcPeakStatus, m.peakStatus);
      if (m.pctToday > svcMaxPctToday) svcMaxPctToday = m.pctToday;
      if (m.pctPeak > svcMaxPctPeak) svcMaxPctPeak = m.pctPeak;

      const severity = m.status;
      if (severity !== "ok") {
        // Avoid duplicating Pages Functions when pooled Workers already explains it
        if (m.key === "pages_requests_day") continue;
        const pct = Math.max(m.pctToday, m.pctPeak);
        let detail: string;
        if (m.window === "day" || m.window === "invocation") {
          const todayPart =
            m.todayUsed > 0
              ? `Today ${fmtCompact(m.todayUsed)} / ${fmtCompact(m.limit)} ${m.unit} (${m.pctToday.toFixed(1)}%)`
              : `Today 0 ${m.unit}`;
          const peakPart =
            m.cyclePeakUsed > m.todayUsed
              ? ` · Cycle peak ${fmtCompact(m.cyclePeakUsed)} ${m.unit}${m.cyclePeakDate ? ` on ${m.cyclePeakDate}` : ""} (${m.pctPeak.toFixed(1)}%)`
              : "";
          const extra = m.key === "workers_cpu_invocation" && cycleMaxCpuScript ? ` [${cycleMaxCpuScript}]` : "";
          detail = `${todayPart}${peakPart}${extra}`;
        } else {
          detail = `${fmtCompact(m.todayUsed)} / ${fmtCompact(m.limit)} ${m.unit} (${m.pctToday.toFixed(1)}%)`;
        }
        reasons.push({
          service: id,
          metricKey: m.key,
          metric: `${paidSvc.label} — ${m.label}`,
          severity,
          pct,
          detail,
        });
      }
    }

    if (id === "durable_objects" && hasLegacyKvDo) {
      svcTodayStatus = "exceeded";
      svcPeakStatus = "exceeded";
      reasons.push({
        service: "durable_objects",
        metricKey: "do_legacy_kv_backend",
        metric: "Durable Objects — KV-Backed Storage",
        severity: "exceeded",
        pct: 100,
        detail: "KV-backed Durable Objects require Workers Paid (Free tier supports SQLite DO only).",
      });
    }

    const svcStatus = maxStatus(svcTodayStatus, svcPeakStatus);
    todayStatus = maxStatus(todayStatus, svcTodayStatus);
    cycleStatus = maxStatus(cycleStatus, svcPeakStatus);
    if (svcMaxPctToday > maxPctToday) maxPctToday = svcMaxPctToday;
    if (svcMaxPctPeak > maxPctCyclePeak) maxPctCyclePeak = svcMaxPctPeak;

    services[id] = {
      id,
      label: paidSvc.label,
      serviceStatus: paidSvc.status,
      ...(paidSvc.statusDetail ? { serviceStatusDetail: paidSvc.statusDetail } : {}),
      todayStatus: svcTodayStatus,
      peakStatus: svcPeakStatus,
      status: svcStatus,
      maxPctToday: round2(svcMaxPctToday),
      maxPctPeak: round2(svcMaxPctPeak),
      metrics,
    };
  }

  reasons.sort((a, b) => {
    const rankDiff = STATUS_RANK[b.severity] - STATUS_RANK[a.severity];
    if (rankDiff !== 0) return rankDiff;
    return b.pct - a.pct;
  });

  const exceededCount = reasons.filter((r) => r.severity === "exceeded").length;
  const criticalCount = reasons.filter((r) => r.severity === "critical").length;
  let verdict: UpgradeVerdict;
  if (exceededCount > 0 || criticalCount >= 2) {
    verdict = "upgrade_recommended";
  } else if (reasons.length > 0) {
    verdict = "consider_paid";
  } else {
    verdict = "stay_free";
  }

  const estimatedPaidOverageUsd = pricing.totalOverageUsd;
  const estimatedPaidMonthlyUsd = roundUsd(basePlanUsd + estimatedPaidOverageUsd);

  let summary: string;
  if (verdict === "upgrade_recommended") {
    summary = `${exceededCount} Free quota(s) exceeded and ${criticalCount} critical (>=${critPct}%). Upgrading to Workers Paid ($${basePlanUsd.toFixed(2)}/mo) is recommended; current cycle would cost $${estimatedPaidMonthlyUsd.toFixed(4)} ($${estimatedPaidOverageUsd.toFixed(4)} overage).`;
  } else if (verdict === "consider_paid") {
    summary = `${reasons.length} Free quota(s) reached >=${warnPct}% in this cycle. You can stay on Free for now, or upgrade to Workers Paid ($${estimatedPaidMonthlyUsd.toFixed(4)}/mo estimated) for headroom.`;
  } else {
    summary = `All monitored services are below ${warnPct}% of Cloudflare Free limits across this cycle. Staying on the Free plan is safe right now (Paid plan would cost $${estimatedPaidMonthlyUsd.toFixed(4)}/mo).`;
  }

  return {
    todayDate,
    warnPct,
    critPct,
    todayStatus,
    cycleStatus,
    overallStatus: maxStatus(todayStatus, cycleStatus),
    maxPctToday: round2(maxPctToday),
    maxPctCyclePeak: round2(maxPctCyclePeak),
    services,
    upgradeAdvisor: {
      verdict,
      summary,
      reasons,
      estimatedPaidMonthlyUsd,
      estimatedPaidOverageUsd,
      kvGuardWritesNote: kvGuardNote,
    },
  };
}
