import { normalizeId } from "./config";
import type {
  MetricBreakdown,
  ResourceUsageItem,
  ServiceCostSummary,
  ServiceId,
  ServiceStatus,
} from "./types";

export interface DailyPeakPoint {
  date: string;
  bytes: number;
}

export interface WorkerRawUsage {
  requests: number;
  cpuTimeUs: number;
  maxCpuUs?: number;
  p99CpuUs?: number;
}

export interface DailyWorkerCpuPeak {
  maxCpuUs: number;
  p99CpuUs: number;
  scriptName: string;
}

export interface DailyDoRawOps {
  requests: number;
  activeTimeUs: number;
  sqliteRowsRead: number;
  sqliteRowsWritten: number;
}

export interface DailyRawUsage {
  workersRequests: Map<string, number>;
  workersMaxCpuUs: Map<string, DailyWorkerCpuPeak>;
  pagesRequests: Map<string, number>;
  d1: Map<string, D1RawOps>;
  kv: Map<string, KvRawOps>;
  do: Map<string, DailyDoRawOps>;
  queuesOps: Map<string, number>;
  workflowsSteps: Map<string, number>;
  observabilityBytes: Map<string, number>;
}

export interface PagesRawUsage {
  requests: number;
  cpuTimeP50Ms: number | null;
}

export interface D1RawOps {
  rowsRead: number;
  rowsWritten: number;
}

export interface KvRawOps {
  reads: number;
  writes: number;
  deletes: number;
  lists: number;
}

export interface DoRawOps {
  requests: number;
  activeTimeUs: number;
  sqliteRowsRead: number;
  sqliteRowsWritten: number;
  legacyReads: number;
  legacyWrites: number;
  legacyDeletes: number;
}

export interface R2RawOps {
  classA: number;
  classB: number;
  iaClassA: number;
  iaClassB: number;
}

export interface QueueRawOps {
  name: string;
  ops: number;
}

export interface VectorizeRawUsage {
  queriedDims: number;
  storedDims: number;
}

export interface AiDailyModelUsage {
  date: string;
  modelId: string;
  neurons: number;
}

export interface ServiceStatusNote {
  status: ServiceStatus;
  detail?: string;
}

export interface RawUsageData {
  serviceStatuses: Map<ServiceId, ServiceStatusNote>;
  workers: Map<string, WorkerRawUsage>;
  pages: Map<string, PagesRawUsage>;
  d1Names: Map<string, string>;
  d1Ops: Map<string, D1RawOps>;
  d1DailyStorage: Map<string, DailyPeakPoint[]>;
  kvNames: Map<string, string>;
  kvOps: Map<string, KvRawOps>;
  kvDailyStorage: Map<string, DailyPeakPoint[]>;
  doNames: Map<string, string>;
  doOps: Map<string, DoRawOps>;
  doSqliteDailyStorage: Map<string, DailyPeakPoint[]>;
  doLegacyDailyStorage: Map<string, DailyPeakPoint[]>;
  r2Ops: Map<string, R2RawOps>;
  r2StandardDailyStorage: Map<string, DailyPeakPoint[]>;
  r2IaDailyStorage: Map<string, DailyPeakPoint[]>;
  queuesOps: Map<string, QueueRawOps>;
  workflowsSteps: Map<string, number>;
  vectorize: Map<string, VectorizeRawUsage>;
  aiDailyByModel: AiDailyModelUsage[];
  observabilityIngestedGB: number;
  observabilityByService: Map<string, number>;
  buildsMinutes: number;
  daily: DailyRawUsage;
}

export function createEmptyRawUsage(): RawUsageData {
  return {
    serviceStatuses: new Map<ServiceId, ServiceStatusNote>(),
    workers: new Map<string, WorkerRawUsage>(),
    pages: new Map<string, PagesRawUsage>(),
    d1Names: new Map<string, string>(),
    d1Ops: new Map<string, D1RawOps>(),
    d1DailyStorage: new Map<string, DailyPeakPoint[]>(),
    kvNames: new Map<string, string>(),
    kvOps: new Map<string, KvRawOps>(),
    kvDailyStorage: new Map<string, DailyPeakPoint[]>(),
    doNames: new Map<string, string>(),
    doOps: new Map<string, DoRawOps>(),
    doSqliteDailyStorage: new Map<string, DailyPeakPoint[]>(),
    doLegacyDailyStorage: new Map<string, DailyPeakPoint[]>(),
    r2Ops: new Map<string, R2RawOps>(),
    r2StandardDailyStorage: new Map<string, DailyPeakPoint[]>(),
    r2IaDailyStorage: new Map<string, DailyPeakPoint[]>(),
    queuesOps: new Map<string, QueueRawOps>(),
    workflowsSteps: new Map<string, number>(),
    vectorize: new Map<string, VectorizeRawUsage>(),
    aiDailyByModel: [],
    observabilityIngestedGB: 0,
    observabilityByService: new Map<string, number>(),
    buildsMinutes: 0,
    daily: {
      workersRequests: new Map<string, number>(),
      workersMaxCpuUs: new Map<string, DailyWorkerCpuPeak>(),
      pagesRequests: new Map<string, number>(),
      d1: new Map<string, D1RawOps>(),
      kv: new Map<string, KvRawOps>(),
      do: new Map<string, DailyDoRawOps>(),
      queuesOps: new Map<string, number>(),
      workflowsSteps: new Map<string, number>(),
      observabilityBytes: new Map<string, number>(),
    },
  };
}

export interface StorageGBMonthResult {
  accruedGBMo: number;
  projectedEomGBMo: number;
}

const BYTES_PER_GB = 1_000_000_000;

export function accruedStorageGBMonth(
  dailyPeaks: readonly DailyPeakPoint[],
  daysInCycle: number,
): StorageGBMonthResult {
  if (dailyPeaks.length === 0 || daysInCycle <= 0) {
    return { accruedGBMo: 0, projectedEomGBMo: 0 };
  }
  const byDate = new Map<string, number>();
  for (const point of dailyPeaks) {
    const bytes = Math.max(0, point.bytes);
    const prev = byDate.get(point.date);
    if (prev === undefined || bytes > prev) {
      byDate.set(point.date, bytes);
    }
  }

  let totalDailyGB = 0;
  let latestDate = "";
  let latestBytes = 0;
  for (const [date, bytes] of byDate.entries()) {
    totalDailyGB += bytes / BYTES_PER_GB;
    if (date >= latestDate) {
      latestDate = date;
      latestBytes = bytes;
    }
  }

  const accruedGBMo = totalDailyGB / daysInCycle;
  return {
    accruedGBMo,
    projectedEomGBMo: Math.max(accruedGBMo, latestBytes / BYTES_PER_GB),
  };
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function calcOverage(used: number, included: number, ratePerUnit: number): number {
  if (used <= included) return 0;
  return (used - included) * ratePerUnit;
}

function pctUsed(used: number, included: number): number {
  if (included <= 0) return used > 0 ? 100 : 0;
  return Math.round((used / included) * 10_000) / 100;
}

function buildMetric(params: {
  key: string;
  label: string;
  unit: string;
  used: number;
  included: number;
  ratePerUnit: number;
  rateLabel: string;
  projectedEomUsed?: number;
  note?: string;
}): MetricBreakdown {
  const overageUsd = roundUsd(calcOverage(params.used, params.included, params.ratePerUnit));
  const metric: MetricBreakdown = {
    key: params.key,
    label: params.label,
    unit: params.unit,
    used: params.used,
    included: params.included,
    ratePerUnit: params.ratePerUnit,
    rateLabel: params.rateLabel,
    overageUsd,
    pctUsed: pctUsed(params.used, params.included),
  };
  if (params.projectedEomUsed !== undefined) {
    metric.projectedEomUsed = params.projectedEomUsed;
    metric.projectedEomOverageUsd = roundUsd(
      calcOverage(params.projectedEomUsed, params.included, params.ratePerUnit),
    );
  }
  if (params.note) {
    metric.note = params.note;
  }
  return metric;
}

function resolveStatus(
  raw: RawUsageData,
  id: ServiceId,
  hasActivity: boolean,
): { status: ServiceStatus; statusDetail?: string } {
  const explicit = raw.serviceStatuses.get(id);
  if (explicit) {
    return { status: explicit.status, statusDetail: explicit.detail };
  }
  return { status: hasActivity ? "active" : "inactive" };
}

function sumStorageMaps(
  storageByResource: Map<string, DailyPeakPoint[]>,
  daysInCycle: number,
  normalizeKeys = false,
): {
  totalAccruedGBMo: number;
  totalProjectedEomGBMo: number;
  perResource: Map<string, StorageGBMonthResult>;
} {
  const mergedPoints = new Map<string, DailyPeakPoint[]>();
  for (const [rawId, points] of storageByResource.entries()) {
    const id = normalizeKeys ? normalizeId(rawId) : rawId;
    const list = mergedPoints.get(id) ?? [];
    for (const p of points) list.push(p);
    mergedPoints.set(id, list);
  }

  let totalAccruedGBMo = 0;
  let totalProjectedEomGBMo = 0;
  const perResource = new Map<string, StorageGBMonthResult>();
  for (const [id, points] of mergedPoints.entries()) {
    const res = accruedStorageGBMonth(points, daysInCycle);
    perResource.set(id, res);
    totalAccruedGBMo += res.accruedGBMo;
    totalProjectedEomGBMo += res.projectedEomGBMo;
  }
  return { totalAccruedGBMo, totalProjectedEomGBMo, perResource };
}

export interface PricingOptions {
  daysInCycle: number;
  r2StandardStorageRate: number;
}

export interface PricingResult {
  totalOverageUsd: number;
  projectedEomStorageOverageUsd: number;
  services: Record<ServiceId, ServiceCostSummary>;
  topResources: ResourceUsageItem[];
  storageBreakdown: {
    d1: Map<string, StorageGBMonthResult>;
    kv: Map<string, StorageGBMonthResult>;
    doSqlite: Map<string, StorageGBMonthResult>;
    doLegacy: Map<string, StorageGBMonthResult>;
    r2Standard: Map<string, StorageGBMonthResult>;
    r2Ia: Map<string, StorageGBMonthResult>;
  };
}

export const PRICING_RATES = {
  workersReqIncluded: 10_000_000,
  workersReqPerUnit: 0.3 / 1_000_000,
  workersCpuMsIncluded: 30_000_000,
  workersCpuMsPerUnit: 0.02 / 1_000_000,

  d1ReadIncluded: 25_000_000_000,
  d1ReadPerUnit: 0.001 / 1_000_000,
  d1WriteIncluded: 50_000_000,
  d1WritePerUnit: 1.0 / 1_000_000,
  d1StorageIncludedGBMo: 5,
  d1StoragePerGBMo: 0.75,

  kvReadIncluded: 10_000_000,
  kvReadPerUnit: 0.5 / 1_000_000,
  kvWriteIncluded: 1_000_000,
  kvWritePerUnit: 5.0 / 1_000_000,
  kvDeleteIncluded: 1_000_000,
  kvDeletePerUnit: 5.0 / 1_000_000,
  kvListIncluded: 1_000_000,
  kvListPerUnit: 5.0 / 1_000_000,
  kvStorageIncludedGBMo: 1,
  kvStoragePerGBMo: 0.5,

  doReqIncluded: 1_000_000,
  doReqPerUnit: 0.15 / 1_000_000,
  doDurationIncludedGBs: 400_000,
  doDurationPerGBs: 12.5 / 1_000_000,
  doSqliteReadIncluded: 25_000_000_000,
  doSqliteReadPerUnit: 0.001 / 1_000_000,
  doSqliteWriteIncluded: 50_000_000,
  doSqliteWritePerUnit: 1.0 / 1_000_000,
  doSqliteStorageIncludedGBMo: 5,
  doSqliteStoragePerGBMo: 0.2,
  doLegacyReadIncluded: 1_000_000,
  doLegacyReadPerUnit: 0.2 / 1_000_000,
  doLegacyWriteIncluded: 1_000_000,
  doLegacyWritePerUnit: 1.0 / 1_000_000,
  doLegacyDeleteIncluded: 1_000_000,
  doLegacyDeletePerUnit: 1.0 / 1_000_000,
  doLegacyStorageIncludedGBMo: 1,
  doLegacyStoragePerGBMo: 0.2,

  r2StdStorageIncludedGBMo: 10,
  r2StdClassAIncluded: 1_000_000,
  r2StdClassAPerUnit: 4.5 / 1_000_000,
  r2StdClassBIncluded: 10_000_000,
  r2StdClassBPerUnit: 0.36 / 1_000_000,
  r2IaStoragePerGBMo: 0.01,
  r2IaClassAPerUnit: 9.0 / 1_000_000,
  r2IaClassBPerUnit: 0.9 / 1_000_000,

  queuesIncluded: 1_000_000,
  queuesPerUnit: 0.4 / 1_000_000,

  workflowsIncluded: 500_000,
  workflowsPerUnit: 0.8 / 100_000,

  vectorizeQueriedIncluded: 50_000_000,
  vectorizeQueriedPerUnit: 0.01 / 1_000_000,
  vectorizeStoredIncluded: 10_000_000,
  vectorizeStoredPerUnit: 0.05 / 100_000_000,

  aiDailyFreeNeurons: 10_000,
  aiPerNeuron: 0.011 / 1_000,

  obsIngestIncludedGB: 50,
  obsIngestPerGB: 0.25,
  obsStorageIncludedGBMo: 10,
  obsStoragePerGBMo: 0.1,
  obsRetentionFactor: 7 / 30,

  buildsIncludedMin: 6_000,
  buildsPerMin: 0.005,
} as const;

export function calculatePricing(raw: RawUsageData, options: PricingOptions): PricingResult {
  const { daysInCycle, r2StandardStorageRate } = options;

  // 1. Workers + Pages (shared 10M request quota; Workers-only CPU ms = cpuTimeUs / 1000)
  let workerRequests = 0;
  let workerCpuMs = 0;
  for (const u of raw.workers.values()) {
    workerRequests += u.requests;
    workerCpuMs += u.cpuTimeUs / 1_000;
  }
  let pagesRequests = 0;
  for (const u of raw.pages.values()) {
    pagesRequests += u.requests;
  }
  const combinedRequests = workerRequests + pagesRequests;

  const workersReqMetric = buildMetric({
    key: "requests",
    label: "Requests (Workers + Pages)",
    unit: "req",
    used: combinedRequests,
    included: PRICING_RATES.workersReqIncluded,
    ratePerUnit: PRICING_RATES.workersReqPerUnit,
    rateLabel: "$0.30 / 1M req",
    note: pagesRequests > 0 ? `Includes ${pagesRequests.toLocaleString("en-US")} Pages Functions req` : undefined,
  });
  const workersCpuMetric = buildMetric({
    key: "cpu_ms",
    label: "Workers CPU Time",
    unit: "ms",
    used: workerCpuMs,
    included: PRICING_RATES.workersCpuMsIncluded,
    ratePerUnit: PRICING_RATES.workersCpuMsPerUnit,
    rateLabel: "$0.02 / 1M ms",
  });
  const workersOverage = roundUsd(workersReqMetric.overageUsd + workersCpuMetric.overageUsd);
  const workersTop: ResourceUsageItem[] = [...raw.workers.entries()]
    .map(([name, u]) => {
      const cpuMs = u.cpuTimeUs / 1_000;
      const reqShare = combinedRequests > 0 ? (u.requests / combinedRequests) * workersReqMetric.overageUsd : 0;
      const cpuShare = workerCpuMs > 0 ? (cpuMs / workerCpuMs) * workersCpuMetric.overageUsd : 0;
      return {
        id: name,
        name,
        service: "workers" as const,
        overageUsd: roundUsd(reqShare + cpuShare),
        usageSummary: `${u.requests.toLocaleString("en-US")} req · ${Math.round(cpuMs).toLocaleString("en-US")} ms CPU`,
        primaryValue: u.requests,
        unit: "req",
      };
    })
    .sort((a, b) => b.overageUsd - a.overageUsd || b.primaryValue - a.primaryValue);

  const workersSummary: ServiceCostSummary = {
    id: "workers",
    label: "Workers",
    ...resolveStatus(raw, "workers", combinedRequests > 0 || workerCpuMs > 0),
    overageUsd: workersOverage,
    metrics: [workersReqMetric, workersCpuMetric],
    topResources: workersTop.slice(0, 10),
  };

  // Pages Functions card (requests pooled into Workers; cpuTimeP50 reference only, never billed as CPU)
  const pagesTop: ResourceUsageItem[] = [...raw.pages.entries()]
    .map(([name, u]) => ({
      id: name,
      name,
      service: "pages" as const,
      overageUsd: 0,
      usageSummary:
        u.cpuTimeP50Ms !== null
          ? `${u.requests.toLocaleString("en-US")} req · P50 ${u.cpuTimeP50Ms.toFixed(1)} ms (ref only)`
          : `${u.requests.toLocaleString("en-US")} req`,
      primaryValue: u.requests,
      unit: "req",
      metadata: u.cpuTimeP50Ms !== null ? { cpuTimeP50Ms: u.cpuTimeP50Ms } : undefined,
    }))
    .sort((a, b) => b.primaryValue - a.primaryValue);

  const pagesSummary: ServiceCostSummary = {
    id: "pages",
    label: "Pages Functions",
    ...resolveStatus(raw, "pages", pagesRequests > 0),
    overageUsd: 0,
    metrics: [
      {
        key: "pages_requests",
        label: "Requests (pooled in Workers 10M)",
        unit: "req",
        used: pagesRequests,
        included: PRICING_RATES.workersReqIncluded,
        ratePerUnit: 0,
        rateLabel: "Pooled with Workers",
        overageUsd: 0,
        pctUsed: pctUsed(pagesRequests, PRICING_RATES.workersReqIncluded),
        note: "Pages Functions wallTime is never added to Workers CPU billing.",
      },
    ],
    topResources: pagesTop.slice(0, 10),
  };

  // 2. D1
  let d1Read = 0;
  let d1Written = 0;
  for (const ops of raw.d1Ops.values()) {
    d1Read += ops.rowsRead;
    d1Written += ops.rowsWritten;
  }
  const d1Storage = sumStorageMaps(raw.d1DailyStorage, daysInCycle, false);
  const d1ReadMetric = buildMetric({
    key: "rows_read",
    label: "Rows Read",
    unit: "rows",
    used: d1Read,
    included: PRICING_RATES.d1ReadIncluded,
    ratePerUnit: PRICING_RATES.d1ReadPerUnit,
    rateLabel: "$0.001 / 1M rows",
  });
  const d1WriteMetric = buildMetric({
    key: "rows_written",
    label: "Rows Written",
    unit: "rows",
    used: d1Written,
    included: PRICING_RATES.d1WriteIncluded,
    ratePerUnit: PRICING_RATES.d1WritePerUnit,
    rateLabel: "$1.00 / 1M rows",
  });
  const d1StorageMetric = buildMetric({
    key: "storage_gb_mo",
    label: "Storage",
    unit: "GB-mo",
    used: d1Storage.totalAccruedGBMo,
    included: PRICING_RATES.d1StorageIncludedGBMo,
    ratePerUnit: PRICING_RATES.d1StoragePerGBMo,
    rateLabel: "$0.75 / GB-mo",
    projectedEomUsed: d1Storage.totalProjectedEomGBMo,
  });
  const d1Overage = roundUsd(
    d1ReadMetric.overageUsd + d1WriteMetric.overageUsd + d1StorageMetric.overageUsd,
  );
  const d1Ids = new Set<string>([...raw.d1Ops.keys(), ...d1Storage.perResource.keys()]);
  const d1Top: ResourceUsageItem[] = [...d1Ids]
    .map((id) => {
      const ops = raw.d1Ops.get(id) ?? { rowsRead: 0, rowsWritten: 0 };
      const st = d1Storage.perResource.get(id) ?? { accruedGBMo: 0, projectedEomGBMo: 0 };
      const share =
        (d1Read > 0 ? (ops.rowsRead / d1Read) * d1ReadMetric.overageUsd : 0) +
        (d1Written > 0 ? (ops.rowsWritten / d1Written) * d1WriteMetric.overageUsd : 0) +
        (d1Storage.totalAccruedGBMo > 0
          ? (st.accruedGBMo / d1Storage.totalAccruedGBMo) * d1StorageMetric.overageUsd
          : 0);
      return {
        id,
        name: raw.d1Names.get(id) ?? id,
        service: "d1" as const,
        overageUsd: roundUsd(share),
        usageSummary: `${ops.rowsRead.toLocaleString("en-US")} read · ${ops.rowsWritten.toLocaleString("en-US")} write · ${st.accruedGBMo.toFixed(3)} GB-mo`,
        primaryValue: ops.rowsRead + ops.rowsWritten,
        unit: "rows",
      };
    })
    .sort((a, b) => b.overageUsd - a.overageUsd || b.primaryValue - a.primaryValue);

  const d1Summary: ServiceCostSummary = {
    id: "d1",
    label: "D1 Database",
    ...resolveStatus(raw, "d1", d1Read > 0 || d1Written > 0 || d1Storage.totalAccruedGBMo > 0),
    overageUsd: d1Overage,
    projectedEomStorageOverageUsd: d1StorageMetric.projectedEomOverageUsd ?? 0,
    metrics: [d1ReadMetric, d1WriteMetric, d1StorageMetric],
    topResources: d1Top.slice(0, 10),
  };

  // 3. KV (CRITICAL: normalize all namespace IDs to 32-char lowercase hex!)
  const normKvOps = new Map<string, KvRawOps>();
  for (const [rawId, ops] of raw.kvOps.entries()) {
    const id = normalizeId(rawId);
    const prev = normKvOps.get(id) ?? { reads: 0, writes: 0, deletes: 0, lists: 0 };
    normKvOps.set(id, {
      reads: prev.reads + ops.reads,
      writes: prev.writes + ops.writes,
      deletes: prev.deletes + ops.deletes,
      lists: prev.lists + ops.lists,
    });
  }
  const normKvNames = new Map<string, string>();
  for (const [rawId, title] of raw.kvNames.entries()) {
    normKvNames.set(normalizeId(rawId), title);
  }
  const kvStorage = sumStorageMaps(raw.kvDailyStorage, daysInCycle, true);

  let kvReads = 0;
  let kvWrites = 0;
  let kvDeletes = 0;
  let kvLists = 0;
  for (const ops of normKvOps.values()) {
    kvReads += ops.reads;
    kvWrites += ops.writes;
    kvDeletes += ops.deletes;
    kvLists += ops.lists;
  }
  const kvReadMetric = buildMetric({
    key: "reads",
    label: "Reads",
    unit: "ops",
    used: kvReads,
    included: PRICING_RATES.kvReadIncluded,
    ratePerUnit: PRICING_RATES.kvReadPerUnit,
    rateLabel: "$0.50 / 1M",
  });
  const kvWriteMetric = buildMetric({
    key: "writes",
    label: "Writes",
    unit: "ops",
    used: kvWrites,
    included: PRICING_RATES.kvWriteIncluded,
    ratePerUnit: PRICING_RATES.kvWritePerUnit,
    rateLabel: "$5.00 / 1M",
  });
  const kvDeleteMetric = buildMetric({
    key: "deletes",
    label: "Deletes",
    unit: "ops",
    used: kvDeletes,
    included: PRICING_RATES.kvDeleteIncluded,
    ratePerUnit: PRICING_RATES.kvDeletePerUnit,
    rateLabel: "$5.00 / 1M",
  });
  const kvListMetric = buildMetric({
    key: "lists",
    label: "Lists",
    unit: "ops",
    used: kvLists,
    included: PRICING_RATES.kvListIncluded,
    ratePerUnit: PRICING_RATES.kvListPerUnit,
    rateLabel: "$5.00 / 1M",
  });
  const kvStorageMetric = buildMetric({
    key: "storage_gb_mo",
    label: "Storage",
    unit: "GB-mo",
    used: kvStorage.totalAccruedGBMo,
    included: PRICING_RATES.kvStorageIncludedGBMo,
    ratePerUnit: PRICING_RATES.kvStoragePerGBMo,
    rateLabel: "$0.50 / GB-mo",
    projectedEomUsed: kvStorage.totalProjectedEomGBMo,
  });
  const kvOverage = roundUsd(
    kvReadMetric.overageUsd +
      kvWriteMetric.overageUsd +
      kvDeleteMetric.overageUsd +
      kvListMetric.overageUsd +
      kvStorageMetric.overageUsd,
  );
  const kvIds = new Set<string>([...normKvOps.keys(), ...kvStorage.perResource.keys()]);
  const kvTop: ResourceUsageItem[] = [...kvIds]
    .map((id) => {
      const ops = normKvOps.get(id) ?? { reads: 0, writes: 0, deletes: 0, lists: 0 };
      const st = kvStorage.perResource.get(id) ?? { accruedGBMo: 0, projectedEomGBMo: 0 };
      const share =
        (kvReads > 0 ? (ops.reads / kvReads) * kvReadMetric.overageUsd : 0) +
        (kvWrites > 0 ? (ops.writes / kvWrites) * kvWriteMetric.overageUsd : 0) +
        (kvDeletes > 0 ? (ops.deletes / kvDeletes) * kvDeleteMetric.overageUsd : 0) +
        (kvLists > 0 ? (ops.lists / kvLists) * kvListMetric.overageUsd : 0) +
        (kvStorage.totalAccruedGBMo > 0
          ? (st.accruedGBMo / kvStorage.totalAccruedGBMo) * kvStorageMetric.overageUsd
          : 0);
      return {
        id,
        name: normKvNames.get(id) ?? id,
        service: "kv" as const,
        overageUsd: roundUsd(share),
        usageSummary: `${ops.reads.toLocaleString("en-US")} R · ${ops.writes.toLocaleString("en-US")} W · ${st.accruedGBMo.toFixed(3)} GB-mo`,
        primaryValue: ops.reads + ops.writes + ops.deletes + ops.lists,
        unit: "ops",
      };
    })
    .sort((a, b) => b.overageUsd - a.overageUsd || b.primaryValue - a.primaryValue);

  const kvSummary: ServiceCostSummary = {
    id: "kv",
    label: "Workers KV",
    ...resolveStatus(
      raw,
      "kv",
      kvReads + kvWrites + kvDeletes + kvLists > 0 || kvStorage.totalAccruedGBMo > 0,
    ),
    overageUsd: kvOverage,
    projectedEomStorageOverageUsd: kvStorageMetric.projectedEomOverageUsd ?? 0,
    metrics: [kvReadMetric, kvWriteMetric, kvDeleteMetric, kvListMetric, kvStorageMetric],
    topResources: kvTop.slice(0, 10),
  };

  // 4. Durable Objects (activeTime in µs -> GB-s = activeTimeUs / 1e6 * 0.125)
  let doReq = 0;
  let doGBs = 0;
  let doSqliteRead = 0;
  let doSqliteWrite = 0;
  let doLegacyRead = 0;
  let doLegacyWrite = 0;
  let doLegacyDelete = 0;
  for (const ops of raw.doOps.values()) {
    doReq += ops.requests;
    doGBs += (ops.activeTimeUs / 1_000_000) * 0.125;
    doSqliteRead += ops.sqliteRowsRead;
    doSqliteWrite += ops.sqliteRowsWritten;
    doLegacyRead += ops.legacyReads;
    doLegacyWrite += ops.legacyWrites;
    doLegacyDelete += ops.legacyDeletes;
  }
  const doSqliteStorage = sumStorageMaps(raw.doSqliteDailyStorage, daysInCycle, false);
  const doLegacyStorage = sumStorageMaps(raw.doLegacyDailyStorage, daysInCycle, false);

  const doMetrics: MetricBreakdown[] = [
    buildMetric({
      key: "requests",
      label: "Requests",
      unit: "req",
      used: doReq,
      included: PRICING_RATES.doReqIncluded,
      ratePerUnit: PRICING_RATES.doReqPerUnit,
      rateLabel: "$0.15 / 1M req",
    }),
    buildMetric({
      key: "duration_gb_s",
      label: "Duration",
      unit: "GB-s",
      used: doGBs,
      included: PRICING_RATES.doDurationIncludedGBs,
      ratePerUnit: PRICING_RATES.doDurationPerGBs,
      rateLabel: "$12.50 / 1M GB-s",
    }),
    buildMetric({
      key: "sqlite_rows_read",
      label: "SQLite Rows Read",
      unit: "rows",
      used: doSqliteRead,
      included: PRICING_RATES.doSqliteReadIncluded,
      ratePerUnit: PRICING_RATES.doSqliteReadPerUnit,
      rateLabel: "$0.001 / 1M rows",
    }),
    buildMetric({
      key: "sqlite_rows_written",
      label: "SQLite Rows Written",
      unit: "rows",
      used: doSqliteWrite,
      included: PRICING_RATES.doSqliteWriteIncluded,
      ratePerUnit: PRICING_RATES.doSqliteWritePerUnit,
      rateLabel: "$1.00 / 1M rows",
    }),
    buildMetric({
      key: "sqlite_storage_gb_mo",
      label: "SQLite Storage",
      unit: "GB-mo",
      used: doSqliteStorage.totalAccruedGBMo,
      included: PRICING_RATES.doSqliteStorageIncludedGBMo,
      ratePerUnit: PRICING_RATES.doSqliteStoragePerGBMo,
      rateLabel: "$0.20 / GB-mo",
      projectedEomUsed: doSqliteStorage.totalProjectedEomGBMo,
    }),
  ];

  const hasLegacyDo =
    doLegacyRead > 0 ||
    doLegacyWrite > 0 ||
    doLegacyDelete > 0 ||
    doLegacyStorage.totalAccruedGBMo > 0;
  if (hasLegacyDo) {
    doMetrics.push(
      buildMetric({
        key: "legacy_reads",
        label: "Legacy KV Reads",
        unit: "ops",
        used: doLegacyRead,
        included: PRICING_RATES.doLegacyReadIncluded,
        ratePerUnit: PRICING_RATES.doLegacyReadPerUnit,
        rateLabel: "$0.20 / 1M",
      }),
      buildMetric({
        key: "legacy_writes",
        label: "Legacy KV Writes",
        unit: "ops",
        used: doLegacyWrite,
        included: PRICING_RATES.doLegacyWriteIncluded,
        ratePerUnit: PRICING_RATES.doLegacyWritePerUnit,
        rateLabel: "$1.00 / 1M",
      }),
      buildMetric({
        key: "legacy_deletes",
        label: "Legacy KV Deletes",
        unit: "ops",
        used: doLegacyDelete,
        included: PRICING_RATES.doLegacyDeleteIncluded,
        ratePerUnit: PRICING_RATES.doLegacyDeletePerUnit,
        rateLabel: "$1.00 / 1M",
      }),
      buildMetric({
        key: "legacy_storage_gb_mo",
        label: "Legacy KV Storage",
        unit: "GB-mo",
        used: doLegacyStorage.totalAccruedGBMo,
        included: PRICING_RATES.doLegacyStorageIncludedGBMo,
        ratePerUnit: PRICING_RATES.doLegacyStoragePerGBMo,
        rateLabel: "$0.20 / GB-mo",
        projectedEomUsed: doLegacyStorage.totalProjectedEomGBMo,
      }),
    );
  }
  const doOverage = roundUsd(doMetrics.reduce((s, m) => s + m.overageUsd, 0));
  const doProjectedStorageOverage = roundUsd(
    (doMetrics.find((m) => m.key === "sqlite_storage_gb_mo")?.projectedEomOverageUsd ?? 0) +
      (doMetrics.find((m) => m.key === "legacy_storage_gb_mo")?.projectedEomOverageUsd ?? 0),
  );
  const metricOverageByKey = new Map<string, number>();
  for (const m of doMetrics) metricOverageByKey.set(m.key, m.overageUsd);
  const doIds = new Set<string>([
    ...raw.doOps.keys(),
    ...doSqliteStorage.perResource.keys(),
    ...doLegacyStorage.perResource.keys(),
  ]);
  const doTop: ResourceUsageItem[] = [...doIds]
    .map((id) => {
      const ops = raw.doOps.get(id) ?? {
        requests: 0,
        activeTimeUs: 0,
        sqliteRowsRead: 0,
        sqliteRowsWritten: 0,
        legacyReads: 0,
        legacyWrites: 0,
        legacyDeletes: 0,
      };
      const gbS = (ops.activeTimeUs / 1_000_000) * 0.125;
      const sqliteSt = doSqliteStorage.perResource.get(id)?.accruedGBMo ?? 0;
      const legacySt = doLegacyStorage.perResource.get(id)?.accruedGBMo ?? 0;
      const share =
        (doReq > 0 ? (ops.requests / doReq) * (metricOverageByKey.get("requests") ?? 0) : 0) +
        (doGBs > 0 ? (gbS / doGBs) * (metricOverageByKey.get("duration_gb_s") ?? 0) : 0) +
        (doSqliteRead > 0
          ? (ops.sqliteRowsRead / doSqliteRead) * (metricOverageByKey.get("sqlite_rows_read") ?? 0)
          : 0) +
        (doSqliteWrite > 0
          ? (ops.sqliteRowsWritten / doSqliteWrite) *
            (metricOverageByKey.get("sqlite_rows_written") ?? 0)
          : 0) +
        (doSqliteStorage.totalAccruedGBMo > 0
          ? (sqliteSt / doSqliteStorage.totalAccruedGBMo) *
            (metricOverageByKey.get("sqlite_storage_gb_mo") ?? 0)
          : 0) +
        (doLegacyRead > 0
          ? (ops.legacyReads / doLegacyRead) * (metricOverageByKey.get("legacy_reads") ?? 0)
          : 0) +
        (doLegacyWrite > 0
          ? (ops.legacyWrites / doLegacyWrite) * (metricOverageByKey.get("legacy_writes") ?? 0)
          : 0) +
        (doLegacyDelete > 0
          ? (ops.legacyDeletes / doLegacyDelete) * (metricOverageByKey.get("legacy_deletes") ?? 0)
          : 0) +
        (doLegacyStorage.totalAccruedGBMo > 0
          ? (legacySt / doLegacyStorage.totalAccruedGBMo) *
            (metricOverageByKey.get("legacy_storage_gb_mo") ?? 0)
          : 0);
      const totalSt = sqliteSt + legacySt;
      return {
        id,
        name: raw.doNames.get(id) ?? id,
        service: "durable_objects" as const,
        overageUsd: roundUsd(share),
        usageSummary: `${ops.requests.toLocaleString("en-US")} req · ${gbS.toFixed(1)} GB-s · ${totalSt.toFixed(3)} GB-mo`,
        primaryValue: gbS > 0 ? gbS : totalSt > 0 ? totalSt : ops.requests,
        unit: gbS > 0 ? "GB-s" : totalSt > 0 ? "GB-mo" : "req",
      };
    })
    .sort((a, b) => b.overageUsd - a.overageUsd || b.primaryValue - a.primaryValue);

  const doSummary: ServiceCostSummary = {
    id: "durable_objects",
    label: "Durable Objects",
    ...resolveStatus(
      raw,
      "durable_objects",
      doReq > 0 ||
        doGBs > 0 ||
        doSqliteRead > 0 ||
        doSqliteWrite > 0 ||
        doSqliteStorage.totalAccruedGBMo > 0 ||
        hasLegacyDo,
    ),
    overageUsd: doOverage,
    projectedEomStorageOverageUsd: doProjectedStorageOverage,
    metrics: doMetrics,
    topResources: doTop.slice(0, 10),
  };

  // 5. R2 (Standard + Infrequent Access)
  let r2ClassA = 0;
  let r2ClassB = 0;
  let r2IaClassA = 0;
  let r2IaClassB = 0;
  for (const ops of raw.r2Ops.values()) {
    r2ClassA += ops.classA;
    r2ClassB += ops.classB;
    r2IaClassA += ops.iaClassA;
    r2IaClassB += ops.iaClassB;
  }
  const r2StdStorage = sumStorageMaps(raw.r2StandardDailyStorage, daysInCycle, false);
  const r2IaStorage = sumStorageMaps(raw.r2IaDailyStorage, daysInCycle, false);

  const r2Metrics: MetricBreakdown[] = [
    buildMetric({
      key: "standard_storage_gb_mo",
      label: "Standard Storage",
      unit: "GB-mo",
      used: r2StdStorage.totalAccruedGBMo,
      included: PRICING_RATES.r2StdStorageIncludedGBMo,
      ratePerUnit: r2StandardStorageRate,
      rateLabel: `$${r2StandardStorageRate.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")} / GB-mo`,
      projectedEomUsed: r2StdStorage.totalProjectedEomGBMo,
    }),
    buildMetric({
      key: "standard_class_a",
      label: "Standard Class A",
      unit: "ops",
      used: r2ClassA,
      included: PRICING_RATES.r2StdClassAIncluded,
      ratePerUnit: PRICING_RATES.r2StdClassAPerUnit,
      rateLabel: "$4.50 / 1M",
    }),
    buildMetric({
      key: "standard_class_b",
      label: "Standard Class B",
      unit: "ops",
      used: r2ClassB,
      included: PRICING_RATES.r2StdClassBIncluded,
      ratePerUnit: PRICING_RATES.r2StdClassBPerUnit,
      rateLabel: "$0.36 / 1M",
    }),
  ];
  const hasIa = r2IaStorage.totalAccruedGBMo > 0 || r2IaClassA > 0 || r2IaClassB > 0;
  if (hasIa) {
    r2Metrics.push(
      buildMetric({
        key: "ia_storage_gb_mo",
        label: "Infrequent Access Storage",
        unit: "GB-mo",
        used: r2IaStorage.totalAccruedGBMo,
        included: 0,
        ratePerUnit: PRICING_RATES.r2IaStoragePerGBMo,
        rateLabel: "$0.01 / GB-mo",
        projectedEomUsed: r2IaStorage.totalProjectedEomGBMo,
      }),
      buildMetric({
        key: "ia_class_a",
        label: "IA Class A",
        unit: "ops",
        used: r2IaClassA,
        included: 0,
        ratePerUnit: PRICING_RATES.r2IaClassAPerUnit,
        rateLabel: "$9.00 / 1M",
      }),
      buildMetric({
        key: "ia_class_b",
        label: "IA Class B",
        unit: "ops",
        used: r2IaClassB,
        included: 0,
        ratePerUnit: PRICING_RATES.r2IaClassBPerUnit,
        rateLabel: "$0.90 / 1M",
      }),
    );
  }
  const r2Overage = roundUsd(r2Metrics.reduce((s, m) => s + m.overageUsd, 0));
  const r2ProjectedStorageOverage = roundUsd(
    (r2Metrics.find((m) => m.key === "standard_storage_gb_mo")?.projectedEomOverageUsd ?? 0) +
      (r2Metrics.find((m) => m.key === "ia_storage_gb_mo")?.projectedEomOverageUsd ?? 0),
  );
  const r2Buckets = new Set<string>([
    ...raw.r2Ops.keys(),
    ...r2StdStorage.perResource.keys(),
    ...r2IaStorage.perResource.keys(),
  ]);
  const r2Top: ResourceUsageItem[] = [...r2Buckets]
    .map((bucket) => {
      const ops = raw.r2Ops.get(bucket) ?? { classA: 0, classB: 0, iaClassA: 0, iaClassB: 0 };
      const stdSt = r2StdStorage.perResource.get(bucket)?.accruedGBMo ?? 0;
      const iaSt = r2IaStorage.perResource.get(bucket)?.accruedGBMo ?? 0;
      const share =
        (r2StdStorage.totalAccruedGBMo > 0
          ? (stdSt / r2StdStorage.totalAccruedGBMo) * r2Metrics[0]!.overageUsd
          : 0) +
        (r2ClassA > 0 ? (ops.classA / r2ClassA) * r2Metrics[1]!.overageUsd : 0) +
        (r2ClassB > 0 ? (ops.classB / r2ClassB) * r2Metrics[2]!.overageUsd : 0) +
        iaSt * PRICING_RATES.r2IaStoragePerGBMo +
        ops.iaClassA * PRICING_RATES.r2IaClassAPerUnit +
        ops.iaClassB * PRICING_RATES.r2IaClassBPerUnit;
      return {
        id: bucket,
        name: bucket,
        service: "r2" as const,
        overageUsd: roundUsd(share),
        usageSummary: `${(stdSt + iaSt).toFixed(2)} GB-mo · ${(ops.classA + ops.iaClassA).toLocaleString("en-US")} A · ${(ops.classB + ops.iaClassB).toLocaleString("en-US")} B`,
        primaryValue: ops.classA + ops.classB + ops.iaClassA + ops.iaClassB,
        unit: "ops",
      };
    })
    .sort((a, b) => b.overageUsd - a.overageUsd || b.primaryValue - a.primaryValue);

  const r2Summary: ServiceCostSummary = {
    id: "r2",
    label: "R2 Object Storage",
    ...resolveStatus(
      raw,
      "r2",
      r2ClassA + r2ClassB + r2IaClassA + r2IaClassB > 0 ||
        r2StdStorage.totalAccruedGBMo > 0 ||
        r2IaStorage.totalAccruedGBMo > 0,
    ),
    overageUsd: r2Overage,
    projectedEomStorageOverageUsd: r2ProjectedStorageOverage,
    metrics: r2Metrics,
    topResources: r2Top.slice(0, 10),
  };

  // 6. Queues
  let queuesOpsTotal = 0;
  for (const q of raw.queuesOps.values()) queuesOpsTotal += q.ops;
  const queuesMetric = buildMetric({
    key: "billable_ops",
    label: "Billable Operations",
    unit: "ops",
    used: queuesOpsTotal,
    included: PRICING_RATES.queuesIncluded,
    ratePerUnit: PRICING_RATES.queuesPerUnit,
    rateLabel: "$0.40 / 1M ops",
  });
  const queuesTop: ResourceUsageItem[] = [...raw.queuesOps.entries()]
    .map(([id, q]) => ({
      id,
      name: q.name,
      service: "queues" as const,
      overageUsd: roundUsd(queuesOpsTotal > 0 ? (q.ops / queuesOpsTotal) * queuesMetric.overageUsd : 0),
      usageSummary: `${q.ops.toLocaleString("en-US")} ops`,
      primaryValue: q.ops,
      unit: "ops",
    }))
    .sort((a, b) => b.overageUsd - a.overageUsd || b.primaryValue - a.primaryValue);

  const queuesSummary: ServiceCostSummary = {
    id: "queues",
    label: "Queues",
    ...resolveStatus(raw, "queues", queuesOpsTotal > 0),
    overageUsd: queuesMetric.overageUsd,
    metrics: [queuesMetric],
    topResources: queuesTop.slice(0, 10),
  };

  // 7. Workflows
  let workflowsStepsTotal = 0;
  for (const steps of raw.workflowsSteps.values()) workflowsStepsTotal += steps;
  const workflowsMetric = buildMetric({
    key: "steps",
    label: "Workflow Steps",
    unit: "steps",
    used: workflowsStepsTotal,
    included: PRICING_RATES.workflowsIncluded,
    ratePerUnit: PRICING_RATES.workflowsPerUnit,
    rateLabel: "$0.80 / 100k steps",
  });
  const workflowsTop: ResourceUsageItem[] = [...raw.workflowsSteps.entries()]
    .map(([name, steps]) => ({
      id: name,
      name,
      service: "workflows" as const,
      overageUsd: roundUsd(
        workflowsStepsTotal > 0 ? (steps / workflowsStepsTotal) * workflowsMetric.overageUsd : 0,
      ),
      usageSummary: `${steps.toLocaleString("en-US")} steps`,
      primaryValue: steps,
      unit: "steps",
    }))
    .sort((a, b) => b.overageUsd - a.overageUsd || b.primaryValue - a.primaryValue);

  const workflowsSummary: ServiceCostSummary = {
    id: "workflows",
    label: "Workflows",
    ...resolveStatus(raw, "workflows", workflowsStepsTotal > 0),
    overageUsd: workflowsMetric.overageUsd,
    metrics: [workflowsMetric],
    topResources: workflowsTop.slice(0, 10),
  };

  // 8. Vectorize v2
  let vecQueried = 0;
  let vecStored = 0;
  for (const v of raw.vectorize.values()) {
    vecQueried += v.queriedDims;
    vecStored += v.storedDims;
  }
  const vecQueriedMetric = buildMetric({
    key: "queried_dims",
    label: "Queried Dimensions",
    unit: "dims",
    used: vecQueried,
    included: PRICING_RATES.vectorizeQueriedIncluded,
    ratePerUnit: PRICING_RATES.vectorizeQueriedPerUnit,
    rateLabel: "$0.01 / 1M dims",
  });
  const vecStoredMetric = buildMetric({
    key: "stored_dims",
    label: "Stored Dimensions",
    unit: "dims",
    used: vecStored,
    included: PRICING_RATES.vectorizeStoredIncluded,
    ratePerUnit: PRICING_RATES.vectorizeStoredPerUnit,
    rateLabel: "$0.05 / 100M dims",
  });
  const vecOverage = roundUsd(vecQueriedMetric.overageUsd + vecStoredMetric.overageUsd);
  const vecTop: ResourceUsageItem[] = [...raw.vectorize.entries()]
    .map(([name, v]) => {
      const share =
        (vecQueried > 0 ? (v.queriedDims / vecQueried) * vecQueriedMetric.overageUsd : 0) +
        (vecStored > 0 ? (v.storedDims / vecStored) * vecStoredMetric.overageUsd : 0);
      return {
        id: name,
        name,
        service: "vectorize" as const,
        overageUsd: roundUsd(share),
        usageSummary: `${v.queriedDims.toLocaleString("en-US")} queried · ${v.storedDims.toLocaleString("en-US")} stored`,
        primaryValue: v.queriedDims + v.storedDims,
        unit: "dims",
      };
    })
    .sort((a, b) => b.overageUsd - a.overageUsd || b.primaryValue - a.primaryValue);

  const vectorizeSummary: ServiceCostSummary = {
    id: "vectorize",
    label: "Vectorize v2",
    ...resolveStatus(raw, "vectorize", vecQueried > 0 || vecStored > 0),
    overageUsd: vecOverage,
    metrics: [vecQueriedMetric, vecStoredMetric],
    topResources: vecTop.slice(0, 10),
  };

  // 9. Workers AI (deduct 10,000 free neurons per UTC date before multiplying $0.011 / 1,000)
  const aiByDate = new Map<string, number>();
  const aiByModel = new Map<string, number>();
  let aiTotalNeurons = 0;
  for (const row of raw.aiDailyByModel) {
    aiTotalNeurons += row.neurons;
    aiByDate.set(row.date, (aiByDate.get(row.date) ?? 0) + row.neurons);
    aiByModel.set(row.modelId, (aiByModel.get(row.modelId) ?? 0) + row.neurons);
  }
  let aiBillableNeurons = 0;
  for (const dayTotal of aiByDate.values()) {
    aiBillableNeurons += Math.max(0, dayTotal - PRICING_RATES.aiDailyFreeNeurons);
  }
  const aiIncludedTotal = Math.max(1, aiByDate.size) * PRICING_RATES.aiDailyFreeNeurons;
  const aiOverage = roundUsd(aiBillableNeurons * PRICING_RATES.aiPerNeuron);
  const aiMetric: MetricBreakdown = {
    key: "neurons",
    label: "Neurons (10k/UTC day free)",
    unit: "neurons",
    used: aiTotalNeurons,
    included: aiIncludedTotal,
    ratePerUnit: PRICING_RATES.aiPerNeuron,
    rateLabel: "$0.011 / 1k neurons",
    overageUsd: aiOverage,
    pctUsed: pctUsed(aiTotalNeurons, aiIncludedTotal),
    note: `${aiBillableNeurons.toLocaleString("en-US")} billable neurons across ${aiByDate.size} UTC day(s)`,
  };
  const aiTop: ResourceUsageItem[] = [...aiByModel.entries()]
    .map(([modelId, neurons]) => ({
      id: modelId,
      name: modelId,
      service: "workers_ai" as const,
      overageUsd: roundUsd(aiTotalNeurons > 0 ? (neurons / aiTotalNeurons) * aiOverage : 0),
      usageSummary: `${neurons.toLocaleString("en-US")} neurons`,
      primaryValue: neurons,
      unit: "neurons",
    }))
    .sort((a, b) => b.primaryValue - a.primaryValue);

  const aiSummary: ServiceCostSummary = {
    id: "workers_ai",
    label: "Workers AI",
    ...resolveStatus(raw, "workers_ai", aiTotalNeurons > 0),
    overageUsd: aiOverage,
    metrics: [aiMetric],
    topResources: aiTop.slice(0, 10),
  };

  // 10. Observability (50 GB ingestion +$0.25/GB; 10 GB-mo storage +$0.10/GB-mo, est = ingestedGB * 7 / 30)
  const obsIngestedGB = Math.max(0, raw.observabilityIngestedGB);
  const obsStorageGBMo = obsIngestedGB * PRICING_RATES.obsRetentionFactor;
  const obsIngestMetric = buildMetric({
    key: "ingestion_gb",
    label: "Log Ingestion",
    unit: "GB",
    used: obsIngestedGB,
    included: PRICING_RATES.obsIngestIncludedGB,
    ratePerUnit: PRICING_RATES.obsIngestPerGB,
    rateLabel: "$0.25 / GB",
  });
  const obsStorageMetric = buildMetric({
    key: "storage_gb_mo",
    label: "Log Storage (est. 7d)",
    unit: "GB-mo",
    used: obsStorageGBMo,
    included: PRICING_RATES.obsStorageIncludedGBMo,
    ratePerUnit: PRICING_RATES.obsStoragePerGBMo,
    rateLabel: "$0.10 / GB-mo",
  });
  const obsOverage = roundUsd(obsIngestMetric.overageUsd + obsStorageMetric.overageUsd);
  let totalObsBytes = 0;
  for (const b of raw.observabilityByService.values()) totalObsBytes += b;
  const obsTop: ResourceUsageItem[] = [...raw.observabilityByService.entries()]
    .map(([serviceName, bytes]) => ({
      id: serviceName,
      name: serviceName,
      service: "observability" as const,
      overageUsd: roundUsd(totalObsBytes > 0 ? (bytes / totalObsBytes) * obsOverage : 0),
      usageSummary: `${(bytes / BYTES_PER_GB).toFixed(3)} GB logs`,
      primaryValue: bytes,
      unit: "bytes",
    }))
    .sort((a, b) => b.primaryValue - a.primaryValue);

  const obsSummary: ServiceCostSummary = {
    id: "observability",
    label: "Observability",
    ...resolveStatus(raw, "observability", obsIngestedGB > 0 || totalObsBytes > 0),
    overageUsd: obsOverage,
    metrics: [obsIngestMetric, obsStorageMetric],
    topResources: obsTop.slice(0, 10),
  };

  // 11. Workers Builds
  const buildsMetric = buildMetric({
    key: "build_minutes",
    label: "Build Minutes",
    unit: "min",
    used: raw.buildsMinutes,
    included: PRICING_RATES.buildsIncludedMin,
    ratePerUnit: PRICING_RATES.buildsPerMin,
    rateLabel: "$0.005 / min",
  });
  const buildsSummary: ServiceCostSummary = {
    id: "builds",
    label: "Workers Builds",
    ...resolveStatus(raw, "builds", raw.buildsMinutes > 0),
    overageUsd: buildsMetric.overageUsd,
    metrics: [buildsMetric],
    topResources:
      raw.buildsMinutes > 0
        ? [
            {
              id: "workers-builds",
              name: "Workers Builds",
              service: "builds",
              overageUsd: buildsMetric.overageUsd,
              usageSummary: `${raw.buildsMinutes.toLocaleString("en-US")} min`,
              primaryValue: raw.buildsMinutes,
              unit: "min",
            },
          ]
        : [],
  };

  const services: Record<ServiceId, ServiceCostSummary> = {
    workers: workersSummary,
    d1: d1Summary,
    kv: kvSummary,
    durable_objects: doSummary,
    r2: r2Summary,
    queues: queuesSummary,
    workflows: workflowsSummary,
    vectorize: vectorizeSummary,
    workers_ai: aiSummary,
    observability: obsSummary,
    pages: pagesSummary,
    builds: buildsSummary,
  };

  const totalOverageUsd = roundUsd(
    Object.values(services).reduce((sum, svc) => sum + svc.overageUsd, 0),
  );
  const projectedEomStorageOverageUsd = roundUsd(
    (d1Summary.projectedEomStorageOverageUsd ?? 0) +
      (kvSummary.projectedEomStorageOverageUsd ?? 0) +
      (doSummary.projectedEomStorageOverageUsd ?? 0) +
      (r2Summary.projectedEomStorageOverageUsd ?? 0),
  );

  const topResources = Object.values(services)
    .flatMap((svc) => svc.topResources)
    .sort((a, b) => b.overageUsd - a.overageUsd || b.primaryValue - a.primaryValue)
    .slice(0, 10);

  return {
    totalOverageUsd,
    projectedEomStorageOverageUsd,
    services,
    topResources,
    storageBreakdown: {
      d1: d1Storage.perResource,
      kv: kvStorage.perResource,
      doSqlite: doSqliteStorage.perResource,
      doLegacy: doLegacyStorage.perResource,
      r2Standard: r2StdStorage.perResource,
      r2Ia: r2IaStorage.perResource,
    },
  };
}
