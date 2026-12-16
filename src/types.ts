export type ServiceId =
  | "workers"
  | "d1"
  | "kv"
  | "durable_objects"
  | "r2"
  | "queues"
  | "workflows"
  | "vectorize"
  | "workers_ai"
  | "observability"
  | "pages"
  | "builds";

export const ALL_SERVICE_IDS: readonly ServiceId[] = [
  "workers",
  "d1",
  "kv",
  "durable_objects",
  "r2",
  "queues",
  "workflows",
  "vectorize",
  "workers_ai",
  "observability",
  "pages",
  "builds",
] as const;

export type ServiceStatus = "active" | "inactive" | "missing_permission" | "error";

export type PlanMode = "free" | "paid";

export type GuardStage = "ok" | "warn" | "soft_kill" | "hard_kill";

export type FreeQuotaStatus = "ok" | "warn" | "critical" | "exceeded";

export type FreeMetricWindow = "day" | "month" | "total" | "invocation";

export type UpgradeVerdict = "stay_free" | "consider_paid" | "upgrade_recommended";

export interface FreeMetricBreakdown {
  key: string;
  label: string;
  unit: string;
  window: FreeMetricWindow;
  todayUsed: number;
  cyclePeakUsed: number;
  cyclePeakDate: string | null;
  limit: number;
  pctToday: number;
  pctPeak: number;
  todayStatus: FreeQuotaStatus;
  peakStatus: FreeQuotaStatus;
  status: FreeQuotaStatus;
  note?: string;
}

export interface FreeServiceSummary {
  id: ServiceId;
  label: string;
  serviceStatus: ServiceStatus;
  serviceStatusDetail?: string;
  todayStatus: FreeQuotaStatus;
  peakStatus: FreeQuotaStatus;
  status: FreeQuotaStatus;
  maxPctToday: number;
  maxPctPeak: number;
  metrics: FreeMetricBreakdown[];
}

export interface UpgradeAdvisorReason {
  service: ServiceId;
  metricKey: string;
  metric: string;
  severity: "warn" | "critical" | "exceeded";
  pct: number;
  detail: string;
}

export interface UpgradeAdvisor {
  verdict: UpgradeVerdict;
  summary: string;
  reasons: UpgradeAdvisorReason[];
  estimatedPaidMonthlyUsd: number;
  estimatedPaidOverageUsd: number;
  kvGuardWritesNote: string;
}

export interface FreeTierEvaluation {
  todayDate: string;
  warnPct: number;
  critPct: number;
  todayStatus: FreeQuotaStatus;
  cycleStatus: FreeQuotaStatus;
  overallStatus: FreeQuotaStatus;
  maxPctToday: number;
  maxPctCyclePeak: number;
  services: Record<ServiceId, FreeServiceSummary>;
  upgradeAdvisor: UpgradeAdvisor;
}

export interface MetricBreakdown {
  key: string;
  label: string;
  unit: string;
  used: number;
  included: number;
  ratePerUnit: number;
  rateLabel: string;
  overageUsd: number;
  pctUsed: number;
  projectedEomUsed?: number;
  projectedEomOverageUsd?: number;
  note?: string;
}

export interface ResourceUsageItem {
  id: string;
  name: string;
  service: ServiceId;
  overageUsd: number;
  usageSummary: string;
  primaryValue: number;
  unit: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface ServiceCostSummary {
  id: ServiceId;
  label: string;
  status: ServiceStatus;
  statusDetail?: string;
  overageUsd: number;
  projectedEomStorageOverageUsd?: number;
  metrics: MetricBreakdown[];
  topResources: ResourceUsageItem[];
}

export interface ScriptBindings {
  d1: string[];
  kv: string[];
  r2: string[];
  vectorize: string[];
  doOwned: string[];
  doExternal: Array<{ className: string; scriptName: string }>;
  ai: boolean;
  queueProducers: string[];
  queueConsumers: string[];
  workflows: string[];
  workflowsOwned?: string[];
}

export interface ScriptInfo {
  name: string;
  etag: string;
  hasModules: boolean;
  migrationTag?: string;
  bindings: ScriptBindings;
  ownsDurableObjects: boolean;
  ownsWorkflows: boolean;
  unstubbableReason: string | null;
}

export interface VersionAllocation {
  version_id: string;
  percentage: number;
}

export interface KilledRecord {
  status: "pending" | "killed" | "failed";
  previous: VersionAllocation[];
  stubVersionId: string;
  redeployedVersion?: VersionAllocation[];
  redeployedAt?: string;
  ciRedeployedLive?: boolean;
  killedAt: string;
  updatedAt: string;
  reason: string;
  stage?: "soft_kill" | "hard_kill" | "manual" | "rekill";
  lastError?: string;
}

export interface CycleOverride {
  periodKey: string;
  extraOverageUsd: number;
  exemptScripts: string[];
  updatedAt: string;
  note: string;
}

export interface ActionRecord {
  script: string;
  action:
    | "killed"
    | "rekilled"
    | "dry_run"
    | "skipped"
    | "error"
    | "unstubbable"
    | "ci_redeployed_under_limit";
  reason: string;
  detail?: string;
  stubVersionId?: string;
}

export type AuditEventType =
  | "stage_warn"
  | "soft_kill"
  | "hard_kill"
  | "rekill"
  | "manual_kill"
  | "kill_all"
  | "restore"
  | "forget"
  | "budget_override"
  | "ci_redeployed_under_limit"
  | "unstubbable_warning"
  | "free_quota_warn"
  | "free_quota_crit"
  | "cron_error"
  | "dry_run";

export interface AuditEvent {
  id: string;
  at: string;
  type: AuditEventType;
  stage?: GuardStage;
  script?: string;
  actor: "cron" | "api";
  summary: string;
  details?: Record<string, unknown>;
}

export interface PrevMetricsSnapshot {
  periodKey: string;
  capturedAt: string;
  workers: Record<string, { requests: number; cpuMs: number }>;
  d1: Record<string, { rowsRead: number; rowsWritten: number }>;
  kv: Record<string, { reads: number; writes: number; deletes: number; lists: number }>;
  durableObjects: Record<
    string,
    { requests: number; gbSeconds: number; rowsRead: number; rowsWritten: number }
  >;
  r2: Record<string, { classA: number; classB: number; iaClassA: number; iaClassB: number }>;
  queues: Record<string, { ops: number }>;
  vectorize: Record<string, { queriedDims: number }>;
  ai: { totalNeurons: number; byModel: Record<string, number> };
  observability: Record<string, { bytes: number }>;
}

export interface DailyHistoryPoint {
  date: string;
  periodKey: string;
  updatedAt: string;
  totalOverageUsd: number;
  d1RowsRead: number;
  d1RowsWritten: number;
  workerRequests: number;
  workerCpuMs: number;
  serviceOverages: Partial<Record<ServiceId, number>>;
}

export interface NativeSpendPolicy {
  id?: string;
  name?: string;
  product?: string;
  limitUsd?: number;
  action?: string;
  enabled?: boolean;
  status?: string;
  balanceUsd?: number | null;
}

export interface NativeSpendPoliciesState {
  status: "available" | "missing_permission" | "error";
  detail?: string;
  policies: NativeSpendPolicy[];
  recommendedCommands: {
    durableObjects: string;
    workers: string;
  };
}

export type WorkerGuardStatus =
  | "Live"
  | "Stubbed"
  | "CI-Redeployed"
  | "Protected-DO"
  | "Protected-Workflow"
  | "Protected-Legacy"
  | "Guard-Self"
  | "Exempt"
  | "Out-of-Scope"
  | "Kill-Failed";

export interface WorkerInventoryRow {
  name: string;
  requests: number;
  cpuMs: number;
  maxCpuMs?: number;
  p99CpuMs?: number;
  observabilityBytes: number;
  inScope: boolean;
  status: WorkerGuardStatus;
  unstubbableReason: string | null;
  bindings: ScriptBindings;
  killedRecord: KilledRecord | null;
}

export interface D1InventoryRow {
  id: string;
  name: string;
  rowsRead: number;
  rowsWritten: number;
  accruedGBMo: number;
  projectedEomGBMo: number;
  boundWorkers: string[];
}

export interface KvInventoryRow {
  id: string;
  name: string;
  reads: number;
  writes: number;
  deletes: number;
  lists: number;
  accruedGBMo: number;
  projectedEomGBMo: number;
  boundWorkers: string[];
}

export interface DoInventoryRow {
  id: string;
  name: string;
  ownerScript: string;
  className: string;
  useSqlite: boolean;
  requests: number;
  gbSeconds: number;
  rowsRead: number;
  rowsWritten: number;
  accruedGBMo: number;
  projectedEomGBMo: number;
  externalCallers: string[];
}

export interface PagesInventoryRow {
  name: string;
  requests: number;
  cpuTimeP50Ms: number | null;
}

export interface OtherServiceRow {
  service: ServiceId;
  serviceLabel: string;
  resourceId: string;
  resourceName: string;
  usageSummary: string;
  primaryValue: number;
  unit: string;
  overageUsd: number;
  boundWorkers: string[];
  unstubbable: boolean;
}

export interface UsageSnapshot {
  capturedAt: string;
  lastDailyWriteAt?: string;
  accountId: string;
  planMode: PlanMode;
  dryRun: boolean;
  period: {
    start: string;
    end: string;
    nextStart: string;
    periodKey: string;
    daysInCycle: number;
    daysRemaining: number;
  };
  budget: {
    basePlanUsd: number;
    totalBudgetUsd: number;
    overageCapUsd: number;
    effectiveOverageCapUsd: number;
    warnUsd: number;
    softKillUsd: number;
    hardKillUsd: number;
    effectiveWarnUsd: number;
    effectiveSoftKillUsd: number;
    effectiveHardKillUsd: number;
    totalOverageUsd: number;
    totalEstimatedUsd: number;
    projectedEomStorageOverageUsd: number;
    stage: GuardStage;
    override: CycleOverride | null;
  };
  freeTier?: FreeTierEvaluation;
  services: Record<ServiceId, ServiceCostSummary>;
  topResources: ResourceUsageItem[];
  resources: {
    workers: WorkerInventoryRow[];
    d1: D1InventoryRow[];
    kv: KvInventoryRow[];
    durableObjects: DoInventoryRow[];
    pages: PagesInventoryRow[];
    otherServices: OtherServiceRow[];
  };
  nativeSpendPolicies: NativeSpendPoliciesState;
  killed: Record<string, KilledRecord>;
  lastActions: ActionRecord[];
}
