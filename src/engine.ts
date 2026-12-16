import { formatFreeTierAlert, formatStageAlert, sendAlert } from "./alerts";
import type { CfDoNamespace, CfQueueSummary } from "./cloudflare-api";
import { collectAccountUsage } from "./collector";
import { getBillingPeriod, inScope, normalizeId, validateConfig, type GuardConfig } from "./config";
import { evaluateFreeTier } from "./free-tier";
import { detectRedeployedDrifts, killScript, listKilledRecords } from "./kill-switch";
import {
  PRICING_RATES,
  calculatePricing,
  type PricingResult,
  type RawUsageData,
} from "./pricing";
import {
  appendAuditEvents,
  getAuditLog,
  getCycleOverride,
  getLastSnapshot,
  getPrevMetrics,
  saveDailyPoint,
  saveLastSnapshot,
  savePrevMetrics,
} from "./state";
import type {
  ActionRecord,
  AuditEvent,
  CycleOverride,
  D1InventoryRow,
  DailyHistoryPoint,
  DoInventoryRow,
  FreeQuotaStatus,
  GuardStage,
  KilledRecord,
  KvInventoryRow,
  OtherServiceRow,
  PagesInventoryRow,
  PrevMetricsSnapshot,
  ScriptInfo,
  ServiceCostSummary,
  ServiceId,
  UsageSnapshot,
  WorkerGuardStatus,
  WorkerInventoryRow,
} from "./types";

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function determineStage(
  totalOverageUsd: number,
  config: GuardConfig,
  override: CycleOverride | null,
): GuardStage {
  const extra = Math.max(0, override?.extraOverageUsd ?? 0);
  if (totalOverageUsd >= config.hardKillOverageUsd + extra) return "hard_kill";
  if (totalOverageUsd >= config.softKillOverageUsd + extra) return "soft_kill";
  if (totalOverageUsd >= config.warnOverageUsd + extra) return "warn";
  return "ok";
}

function posDelta(current: number, previous: number | undefined, hasPrev: boolean): number {
  if (!hasPrev || previous === undefined) return Math.max(0, current);
  return Math.max(0, current - previous);
}

function lookupRecord<T>(rec: Record<string, T> | undefined, key: string): T | undefined {
  if (!rec || !Object.prototype.hasOwnProperty.call(rec, key)) return undefined;
  return rec[key];
}

function metricHasOverage(svc: ServiceCostSummary, metricKey: string): boolean {
  const m = svc.metrics.find((item) => item.key === metricKey);
  return Boolean(m && m.overageUsd > 0);
}

export interface SoftKillCandidate {
  script: ScriptInfo;
  score: number;
  reasons: string[];
}

export interface SoftKillSelection {
  targets: SoftKillCandidate[];
  unstubbableWarnings: ActionRecord[];
}

export function selectSoftKillTargets(params: {
  config: GuardConfig;
  raw: RawUsageData;
  pricing: PricingResult;
  prevMetrics: PrevMetricsSnapshot | null;
  periodKey: string;
  scripts: ScriptInfo[];
  killedMap: Map<string, KilledRecord>;
  exemptScripts: Set<string>;
  queuesById: Map<string, CfQueueSummary>;
}): SoftKillSelection {
  const {
    config,
    raw,
    pricing,
    prevMetrics,
    periodKey,
    scripts,
    killedMap,
    exemptScripts,
    queuesById,
  } = params;

  const hasPrev = Boolean(prevMetrics && prevMetrics.periodKey === periodKey);

  const scriptByName = new Map<string, ScriptInfo>();
  for (const s of scripts) scriptByName.set(s.name, s);

  const isEligibleToStub = (s: ScriptInfo): boolean => {
    if (s.unstubbableReason !== null) return false;
    if (!inScope(config, s.name)) return false;
    if (exemptScripts.has(s.name)) return false;
    const rec = killedMap.get(s.name);
    if (rec && rec.status === "killed") return false;
    return true;
  };

  // Reverse binding indices (prototype-safe Maps)
  const workersByD1 = new Map<string, ScriptInfo[]>();
  const workersByKv = new Map<string, ScriptInfo[]>();
  const workersByR2 = new Map<string, ScriptInfo[]>();
  const workersByVectorize = new Map<string, ScriptInfo[]>();
  const externalCallersByDoOwner = new Map<string, ScriptInfo[]>();
  const queueProducersByName = new Map<string, ScriptInfo[]>();
  const queueConsumersByName = new Map<string, ScriptInfo[]>();
  const aiWorkers: ScriptInfo[] = [];

  const pushMap = (map: Map<string, ScriptInfo[]>, key: string, s: ScriptInfo) => {
    const list = map.get(key) ?? [];
    if (!list.includes(s)) list.push(s);
    map.set(key, list);
  };

  for (const s of scripts) {
    for (const id of s.bindings.d1) pushMap(workersByD1, id, s);
    for (const id of s.bindings.kv) pushMap(workersByKv, normalizeId(id), s);
    for (const b of s.bindings.r2) pushMap(workersByR2, b, s);
    for (const idx of s.bindings.vectorize) pushMap(workersByVectorize, idx, s);
    for (const ext of s.bindings.doExternal) pushMap(externalCallersByDoOwner, ext.scriptName, s);
    for (const q of s.bindings.queueProducers) pushMap(queueProducersByName, q, s);
    for (const q of s.bindings.queueConsumers) pushMap(queueConsumersByName, q, s);
    if (s.bindings.ai) aiWorkers.push(s);
  }

  const candidateMap = new Map<string, SoftKillCandidate>();
  const unstubbableMap = new Map<string, ActionRecord>();

  const addUnstubbable = (script: string, reason: string, detail: string) => {
    const key = `${script}:${reason}`;
    if (!unstubbableMap.has(key)) {
      unstubbableMap.set(key, { script, action: "unstubbable", reason, detail });
    }
  };

  const addScore = (script: ScriptInfo, deltaScore: number, reason: string) => {
    if (deltaScore <= 0) return;
    if (script.unstubbableReason !== null) {
      addUnstubbable(script.name, reason, script.unstubbableReason);
      return;
    }
    if (!isEligibleToStub(script)) return;
    let entry = candidateMap.get(script.name);
    if (!entry) {
      entry = { script, score: 0, reasons: [] };
      candidateMap.set(script.name, entry);
    }
    entry.score += deltaScore;
    if (!entry.reasons.includes(reason)) {
      entry.reasons.push(reason);
    }
  };

  const distributeScore = (targets: ScriptInfo[], totalDeltaScore: number, reason: string) => {
    if (totalDeltaScore <= 0) return;
    const eligible = targets.filter(isEligibleToStub);
    for (const s of targets) {
      if (s.unstubbableReason !== null && s.name !== config.selfScriptName) {
        addUnstubbable(s.name, reason, s.unstubbableReason);
      }
    }
    if (eligible.length === 0) return;
    const share = totalDeltaScore / eligible.length;
    for (const s of eligible) {
      addScore(s, share, reason);
    }
  };

  // Gate every service/metric's active-delta score on actually having overageUsd > 0
  // so harmless active traffic on $0-overage services is NEVER collaterally killed!

  // 1. Workers (direct scriptName active delta)
  const wReqOver = metricHasOverage(pricing.services.workers, "requests");
  const wCpuOver = metricHasOverage(pricing.services.workers, "cpu_ms");
  if (wReqOver || wCpuOver) {
    for (const [name, u] of raw.workers.entries()) {
      const prev = lookupRecord(prevMetrics?.workers, name);
      const dReq = wReqOver ? posDelta(u.requests, prev?.requests, hasPrev) : 0;
      const dCpuMs = wCpuOver ? posDelta(u.cpuTimeUs / 1_000, prev?.cpuMs, hasPrev) : 0;
      const score =
        dReq * PRICING_RATES.workersReqPerUnit + dCpuMs * PRICING_RATES.workersCpuMsPerUnit;
      if (score > 0) {
        const s = scriptByName.get(name);
        if (s) {
          addScore(
            s,
            score,
            `Workers active delta (+${Math.round(dReq)} req, +${Math.round(dCpuMs)} ms CPU)`,
          );
        }
      }
    }
  }

  // 2. D1 (active rowsRead / rowsWritten delta -> bound Workers)
  const d1ReadOver = metricHasOverage(pricing.services.d1, "rows_read");
  const d1WriteOver = metricHasOverage(pricing.services.d1, "rows_written");
  if (d1ReadOver || d1WriteOver) {
    for (const [dbId, ops] of raw.d1Ops.entries()) {
      const prev = lookupRecord(prevMetrics?.d1, dbId);
      const dRead = d1ReadOver ? posDelta(ops.rowsRead, prev?.rowsRead, hasPrev) : 0;
      const dWrite = d1WriteOver ? posDelta(ops.rowsWritten, prev?.rowsWritten, hasPrev) : 0;
      const score = dRead * PRICING_RATES.d1ReadPerUnit + dWrite * PRICING_RATES.d1WritePerUnit;
      if (score > 0) {
        const dbName = raw.d1Names.get(dbId) ?? dbId;
        distributeScore(
          workersByD1.get(dbId) ?? [],
          score,
          `D1 ${dbName} active delta (+${Math.round(dRead)} read, +${Math.round(dWrite)} write)`,
        );
      }
    }
  }

  // 3. KV (normalized namespaceId active delta -> bound Workers)
  const kvROver = metricHasOverage(pricing.services.kv, "reads");
  const kvWOver = metricHasOverage(pricing.services.kv, "writes");
  const kvDOver = metricHasOverage(pricing.services.kv, "deletes");
  const kvLOver = metricHasOverage(pricing.services.kv, "lists");
  if (kvROver || kvWOver || kvDOver || kvLOver) {
    for (const [rawId, ops] of raw.kvOps.entries()) {
      const id = normalizeId(rawId);
      const prev = lookupRecord(prevMetrics?.kv, id);
      const dR = kvROver ? posDelta(ops.reads, prev?.reads, hasPrev) : 0;
      const dW = kvWOver ? posDelta(ops.writes, prev?.writes, hasPrev) : 0;
      const dD = kvDOver ? posDelta(ops.deletes, prev?.deletes, hasPrev) : 0;
      const dL = kvLOver ? posDelta(ops.lists, prev?.lists, hasPrev) : 0;
      const score =
        dR * PRICING_RATES.kvReadPerUnit +
        dW * PRICING_RATES.kvWritePerUnit +
        dD * PRICING_RATES.kvDeletePerUnit +
        dL * PRICING_RATES.kvListPerUnit;
      if (score > 0) {
        const kvName = raw.kvNames.get(id) ?? id;
        distributeScore(workersByKv.get(id) ?? [], score, `KV ${kvName} active delta`);
      }
    }
  }

  // 4. R2 (active Class A / Class B delta -> bound Workers)
  const r2AOver = metricHasOverage(pricing.services.r2, "standard_class_a");
  const r2BOver = metricHasOverage(pricing.services.r2, "standard_class_b");
  const r2IaAOver = metricHasOverage(pricing.services.r2, "ia_class_a");
  const r2IaBOver = metricHasOverage(pricing.services.r2, "ia_class_b");
  if (r2AOver || r2BOver || r2IaAOver || r2IaBOver) {
    for (const [bucket, ops] of raw.r2Ops.entries()) {
      const prev = lookupRecord(prevMetrics?.r2, bucket);
      const dA = r2AOver ? posDelta(ops.classA, prev?.classA, hasPrev) : 0;
      const dB = r2BOver ? posDelta(ops.classB, prev?.classB, hasPrev) : 0;
      const dIaA = r2IaAOver ? posDelta(ops.iaClassA, prev?.iaClassA, hasPrev) : 0;
      const dIaB = r2IaBOver ? posDelta(ops.iaClassB, prev?.iaClassB, hasPrev) : 0;
      const score =
        dA * PRICING_RATES.r2StdClassAPerUnit +
        dB * PRICING_RATES.r2StdClassBPerUnit +
        dIaA * PRICING_RATES.r2IaClassAPerUnit +
        dIaB * PRICING_RATES.r2IaClassBPerUnit;
      if (score > 0) {
        distributeScore(workersByR2.get(bucket) ?? [], score, `R2 bucket ${bucket} active ops`);
      }
    }
  }

  // 5. Vectorize (active queried dimensions -> bound Workers)
  if (metricHasOverage(pricing.services.vectorize, "queried_dims")) {
    for (const [idx, v] of raw.vectorize.entries()) {
      const prev = lookupRecord(prevMetrics?.vectorize, idx);
      const dQ = posDelta(v.queriedDims, prev?.queriedDims, hasPrev);
      const score = dQ * PRICING_RATES.vectorizeQueriedPerUnit;
      if (score > 0) {
        distributeScore(workersByVectorize.get(idx) ?? [], score, `Vectorize ${idx} active queries`);
      }
    }
  }

  // 6. Durable Objects: owner is unstubbable (prominent warning), BUT target external callers!
  const doReqOver = metricHasOverage(pricing.services.durable_objects, "requests");
  const doDurOver = metricHasOverage(pricing.services.durable_objects, "duration_gb_s");
  const doReadOver = metricHasOverage(pricing.services.durable_objects, "sqlite_rows_read");
  const doWriteOver = metricHasOverage(pricing.services.durable_objects, "sqlite_rows_written");
  const doLegacyOver =
    metricHasOverage(pricing.services.durable_objects, "legacy_reads") ||
    metricHasOverage(pricing.services.durable_objects, "legacy_writes") ||
    metricHasOverage(pricing.services.durable_objects, "legacy_deletes");
  if (doReqOver || doDurOver || doReadOver || doWriteOver || doLegacyOver) {
    for (const [ownerName, ops] of raw.doOps.entries()) {
      const prev = lookupRecord(prevMetrics?.durableObjects, ownerName);
      const dReq = doReqOver || doLegacyOver ? posDelta(ops.requests, prev?.requests, hasPrev) : 0;
      const gbS = (ops.activeTimeUs / 1_000_000) * 0.125;
      const dGBs = doDurOver ? posDelta(gbS, prev?.gbSeconds, hasPrev) : 0;
      const dRead = doReadOver ? posDelta(ops.sqliteRowsRead, prev?.rowsRead, hasPrev) : 0;
      const dWrite = doWriteOver ? posDelta(ops.sqliteRowsWritten, prev?.rowsWritten, hasPrev) : 0;
      const score =
        dReq * PRICING_RATES.doReqPerUnit +
        dGBs * PRICING_RATES.doDurationPerGBs +
        dRead * PRICING_RATES.doSqliteReadPerUnit +
        dWrite * PRICING_RATES.doSqliteWritePerUnit;
      if (score > 0) {
        addUnstubbable(
          ownerName,
          `Durable Objects active delta (+${Math.round(dReq)} req, +${dGBs.toFixed(1)} GB-s)`,
          "DO owner Worker cannot be stubbed; configure Native DO Spend Policy ($0.95) and stub external callers.",
        );
        distributeScore(
          externalCallersByDoOwner.get(ownerName) ?? [],
          score,
          `External caller of DO owner ${ownerName} (cut traffic before $0.95 Native DO Policy)`,
        );
      }
    }
  }

  // 7. Observability: map service generating log byte delta to corresponding Worker
  if (pricing.services.observability.overageUsd > 0) {
    for (const [svcName, bytes] of raw.observabilityByService.entries()) {
      const prev = lookupRecord(prevMetrics?.observability, svcName);
      const dBytes = posDelta(bytes, prev?.bytes, hasPrev);
      const dGB = dBytes / 1_000_000_000;
      const score =
        dGB *
        (PRICING_RATES.obsIngestPerGB +
          PRICING_RATES.obsRetentionFactor * PRICING_RATES.obsStoragePerGBMo);
      if (score > 0) {
        const s = scriptByName.get(svcName);
        if (s) {
          addScore(s, score, `Observability logs active delta (+${dGB.toFixed(3)} GB)`);
        }
      }
    }
  }

  // 8. Workers AI: map active neuron delta to Workers holding `ai` binding + report top modelId
  if (pricing.services.workers_ai.overageUsd > 0) {
    let totalAiNeurons = 0;
    const aiByModel = new Map<string, number>();
    for (const row of raw.aiDailyByModel) {
      totalAiNeurons += row.neurons;
      aiByModel.set(row.modelId, (aiByModel.get(row.modelId) ?? 0) + row.neurons);
    }
    const dAiNeurons = posDelta(totalAiNeurons, prevMetrics?.ai?.totalNeurons, hasPrev);
    if (dAiNeurons > 0) {
      const topModel =
        [...aiByModel.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "unknown-model";
      const score = dAiNeurons * PRICING_RATES.aiPerNeuron;
      distributeScore(
        aiWorkers,
        score,
        `Workers AI active delta (+${Math.round(dAiNeurons)} neurons, top model: ${topModel})`,
      );
    }
  }

  // 9. Queues: join queueId -> queue_name; prioritize PRODUCERS in Stage 2!
  // If producers are already killed on a prior cron run, spare consumers so backlog drains safely.
  if (pricing.services.queues.overageUsd > 0) {
    for (const [queueId, q] of raw.queuesOps.entries()) {
      const prev = lookupRecord(prevMetrics?.queues, queueId);
      const dOps = posDelta(q.ops, prev?.ops, hasPrev);
      const score = dOps * PRICING_RATES.queuesPerUnit;
      if (score > 0) {
        const qName = queuesById.get(queueId)?.queue_name ?? q.name;
        const allProducers = queueProducersByName.get(qName) ?? [];
        const eligibleProducers = allProducers.filter(isEligibleToStub);
        const alreadyKilledProducer = allProducers.some(
          (p) => killedMap.get(p.name)?.status === "killed",
        );

        for (const p of allProducers) {
          if (p.unstubbableReason !== null && p.name !== config.selfScriptName) {
            addUnstubbable(
              p.name,
              `Queue ${qName} producer active delta (+${Math.round(dOps)} ops)`,
              p.unstubbableReason,
            );
          }
        }

        if (eligibleProducers.length > 0) {
          distributeScore(
            eligibleProducers,
            score,
            `Queue ${qName} producer active delta (+${Math.round(dOps)} ops)`,
          );
        } else if (!alreadyKilledProducer) {
          // Only fall back to consumers in Stage 2 when NO producer is stubbable or already killed
          distributeScore(
            queueConsumersByName.get(qName) ?? [],
            score,
            `Queue ${qName} consumer fallback (no stubbable producer found)`,
          );
        }
      }
    }
  }

  // 10. Non-stubbable services warnings (Pages Functions, Workflows, Builds, Static Storage)
  let pagesTotalReq = 0;
  for (const p of raw.pages.values()) pagesTotalReq += p.requests;
  if (pagesTotalReq > 0 && pricing.services.workers.overageUsd > 0) {
    addUnstubbable(
      "pages-functions",
      `Pages Functions (${pagesTotalReq.toLocaleString("en-US")} req pooled in Workers quota)`,
      "Cloudflare Pages Functions cannot be stubbed via Workers Versions API.",
    );
  }
  if (pricing.services.workflows.overageUsd > 0) {
    addUnstubbable(
      "workflows",
      `Workflows overage ($${pricing.services.workflows.overageUsd.toFixed(4)})`,
      "Workflows cannot be stubbed safely via Workers Versions API.",
    );
  }
  if (pricing.services.builds.overageUsd > 0) {
    addUnstubbable(
      "workers-builds",
      `Workers Builds overage ($${pricing.services.builds.overageUsd.toFixed(4)})`,
      "Workers Builds CI minutes cannot be stubbed; pause CI/Git triggers instead.",
    );
  }
  const storageServices: Array<[ServiceId, string]> = [
    ["d1", "D1 static storage"],
    ["kv", "KV static storage"],
    ["r2", "R2 static storage"],
    ["durable_objects", "DO static storage"],
  ];
  for (const [svcId, label] of storageServices) {
    const storageOverage = pricing.services[svcId].metrics
      .filter((m) => m.unit === "GB-mo")
      .reduce((sum, m) => sum + m.overageUsd, 0);
    if (storageOverage > 0) {
      addUnstubbable(
        `${svcId}-storage`,
        `${label} overage ($${storageOverage.toFixed(4)})`,
        "Accrued storage persists even when Workers are stubbed; prune data to reduce future billing.",
      );
    }
  }

  // Rank ONLY active candidates with score > 0 (never stub idle delta === 0 Workers!)
  const ranked = [...candidateMap.values()]
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score);

  const totalScore = ranked.reduce((s, c) => s + c.score, 0);
  const selected: SoftKillCandidate[] = [];
  let covered = 0;
  for (const cand of ranked) {
    selected.push(cand);
    covered += cand.score;
    if (totalScore > 0 && covered / totalScore >= 0.8) {
      break;
    }
  }

  return {
    targets: selected,
    unstubbableWarnings: [...unstubbableMap.values()],
  };
}

function buildPrevMetrics(
  periodKey: string,
  capturedAt: string,
  raw: RawUsageData,
): PrevMetricsSnapshot {
  const workers: PrevMetricsSnapshot["workers"] = Object.create(null);
  for (const [k, v] of raw.workers.entries()) {
    workers[k] = { requests: v.requests, cpuMs: v.cpuTimeUs / 1_000 };
  }
  const d1: PrevMetricsSnapshot["d1"] = Object.create(null);
  for (const [k, v] of raw.d1Ops.entries()) {
    d1[k] = { rowsRead: v.rowsRead, rowsWritten: v.rowsWritten };
  }
  const kv: PrevMetricsSnapshot["kv"] = Object.create(null);
  for (const [k, v] of raw.kvOps.entries()) {
    kv[normalizeId(k)] = { ...v };
  }
  const durableObjects: PrevMetricsSnapshot["durableObjects"] = Object.create(null);
  for (const [k, v] of raw.doOps.entries()) {
    durableObjects[k] = {
      requests: v.requests,
      gbSeconds: (v.activeTimeUs / 1_000_000) * 0.125,
      rowsRead: v.sqliteRowsRead,
      rowsWritten: v.sqliteRowsWritten,
    };
  }
  const r2: PrevMetricsSnapshot["r2"] = Object.create(null);
  for (const [k, v] of raw.r2Ops.entries()) {
    r2[k] = { ...v };
  }
  const queues: PrevMetricsSnapshot["queues"] = Object.create(null);
  for (const [k, v] of raw.queuesOps.entries()) {
    queues[k] = { ops: v.ops };
  }
  const vectorize: PrevMetricsSnapshot["vectorize"] = Object.create(null);
  for (const [k, v] of raw.vectorize.entries()) {
    vectorize[k] = { queriedDims: v.queriedDims };
  }
  const byModel: Record<string, number> = Object.create(null);
  let totalNeurons = 0;
  for (const row of raw.aiDailyByModel) {
    totalNeurons += row.neurons;
    byModel[row.modelId] = (byModel[row.modelId] ?? 0) + row.neurons;
  }
  const observability: PrevMetricsSnapshot["observability"] = Object.create(null);
  for (const [k, v] of raw.observabilityByService.entries()) {
    observability[k] = { bytes: v };
  }

  return {
    periodKey,
    capturedAt,
    workers,
    d1,
    kv,
    durableObjects,
    r2,
    queues,
    vectorize,
    ai: { totalNeurons, byModel },
    observability,
  };
}

function classifyWorkerStatus(
  script: ScriptInfo,
  config: GuardConfig,
  exemptScripts: Set<string>,
  killedRecord: KilledRecord | null,
  driftedScripts: Set<string>,
): WorkerGuardStatus {
  if (script.name === config.selfScriptName) return "Guard-Self";
  if (script.ownsDurableObjects) return "Protected-DO";
  if (script.ownsWorkflows) return "Protected-Workflow";
  if (!script.hasModules) return "Protected-Legacy";
  if (killedRecord) {
    if (killedRecord.status === "failed") return "Kill-Failed";
    if (driftedScripts.has(script.name) || killedRecord.ciRedeployedLive === true) {
      return "CI-Redeployed";
    }
    return "Stubbed";
  }
  if (exemptScripts.has(script.name)) return "Exempt";
  if (!inScope(config, script.name)) return "Out-of-Scope";
  return "Live";
}

function buildInventories(params: {
  config: GuardConfig;
  raw: RawUsageData;
  pricing: PricingResult;
  scripts: ScriptInfo[];
  doNamespaces: CfDoNamespace[];
  queuesById: Map<string, CfQueueSummary>;
  killedMap: Map<string, KilledRecord>;
  exemptScripts: Set<string>;
  driftedScripts: Set<string>;
}): UsageSnapshot["resources"] {
  const {
    config,
    raw,
    pricing,
    scripts,
    doNamespaces,
    queuesById,
    killedMap,
    exemptScripts,
    driftedScripts,
  } = params;

  const workersByD1 = new Map<string, string[]>();
  const workersByKv = new Map<string, string[]>();
  const workersByR2 = new Map<string, string[]>();
  const workersByVec = new Map<string, string[]>();
  const workersByQueue = new Map<string, string[]>();
  const externalCallersByDo = new Map<string, string[]>();
  const aiWorkers: string[] = [];

  const add = (map: Map<string, string[]>, key: string, worker: string) => {
    const list = map.get(key) ?? [];
    if (!list.includes(worker)) list.push(worker);
    map.set(key, list);
  };

  for (const s of scripts) {
    for (const id of s.bindings.d1) add(workersByD1, id, s.name);
    for (const id of s.bindings.kv) add(workersByKv, normalizeId(id), s.name);
    for (const b of s.bindings.r2) add(workersByR2, b, s.name);
    for (const idx of s.bindings.vectorize) add(workersByVec, idx, s.name);
    for (const q of s.bindings.queueProducers) add(workersByQueue, q, `${s.name} (producer)`);
    for (const q of s.bindings.queueConsumers) add(workersByQueue, q, `${s.name} (consumer)`);
    for (const ext of s.bindings.doExternal) add(externalCallersByDo, ext.scriptName, s.name);
    if (s.bindings.ai) aiWorkers.push(s.name);
  }

  const workers: WorkerInventoryRow[] = scripts.map((s) => {
    const usage = raw.workers.get(s.name) ?? { requests: 0, cpuTimeUs: 0, maxCpuUs: 0, p99CpuUs: 0 };
    const obsBytes = raw.observabilityByService.get(s.name) ?? 0;
    const killedRec = killedMap.get(s.name) ?? null;
    const status = classifyWorkerStatus(s, config, exemptScripts, killedRec, driftedScripts);
    return {
      name: s.name,
      requests: usage.requests,
      cpuMs: Math.round((usage.cpuTimeUs / 1_000) * 100) / 100,
      maxCpuMs: Math.round(((usage.maxCpuUs ?? 0) / 1_000) * 100) / 100,
      p99CpuMs: Math.round(((usage.p99CpuUs ?? 0) / 1_000) * 100) / 100,
      observabilityBytes: obsBytes,
      inScope: inScope(config, s.name),
      status,
      unstubbableReason: s.unstubbableReason,
      bindings: s.bindings,
      killedRecord: killedRec,
    };
  });

  const d1Ids = new Set<string>([
    ...raw.d1Names.keys(),
    ...raw.d1Ops.keys(),
    ...pricing.storageBreakdown.d1.keys(),
  ]);
  const d1: D1InventoryRow[] = [...d1Ids].map((id) => {
    const ops = raw.d1Ops.get(id) ?? { rowsRead: 0, rowsWritten: 0 };
    const st = pricing.storageBreakdown.d1.get(id) ?? { accruedGBMo: 0, projectedEomGBMo: 0 };
    return {
      id,
      name: raw.d1Names.get(id) ?? id,
      rowsRead: ops.rowsRead,
      rowsWritten: ops.rowsWritten,
      accruedGBMo: Math.round(st.accruedGBMo * 10_000) / 10_000,
      projectedEomGBMo: Math.round(st.projectedEomGBMo * 10_000) / 10_000,
      boundWorkers: workersByD1.get(id) ?? [],
    };
  });

  const kvIds = new Set<string>([
    ...raw.kvNames.keys(),
    ...raw.kvOps.keys(),
    ...pricing.storageBreakdown.kv.keys(),
  ]);
  const kv: KvInventoryRow[] = [...kvIds].map((rawId) => {
    const id = normalizeId(rawId);
    const ops = raw.kvOps.get(id) ?? { reads: 0, writes: 0, deletes: 0, lists: 0 };
    const st = pricing.storageBreakdown.kv.get(id) ?? { accruedGBMo: 0, projectedEomGBMo: 0 };
    return {
      id,
      name: raw.kvNames.get(id) ?? id,
      reads: ops.reads,
      writes: ops.writes,
      deletes: ops.deletes,
      lists: ops.lists,
      accruedGBMo: Math.round(st.accruedGBMo * 10_000) / 10_000,
      projectedEomGBMo: Math.round(st.projectedEomGBMo * 10_000) / 10_000,
      boundWorkers: workersByKv.get(id) ?? [],
    };
  });

  // Key DO rows by normalized namespaceId so multi-namespace owner scripts show every class cleanly
  const doRowsMap = new Map<string, DoInventoryRow>();
  const ownersWithNamespaceRow = new Set<string>();
  for (const ns of doNamespaces) {
    const normNsId = normalizeId(ns.id);
    const owner = ns.script ?? ns.id;
    ownersWithNamespaceRow.add(owner);
    const ops = raw.doOps.get(owner) ?? {
      requests: 0,
      activeTimeUs: 0,
      sqliteRowsRead: 0,
      sqliteRowsWritten: 0,
      legacyReads: 0,
      legacyWrites: 0,
      legacyDeletes: 0,
    };
    const st =
      (ns.use_sqlite === false
        ? pricing.storageBreakdown.doLegacy.get(normNsId)
        : pricing.storageBreakdown.doSqlite.get(normNsId)) ?? {
        accruedGBMo: 0,
        projectedEomGBMo: 0,
      };
    doRowsMap.set(normNsId, {
      id: normNsId,
      name: ns.name ?? ns.class ?? owner,
      ownerScript: owner,
      className: ns.class ?? "",
      useSqlite: ns.use_sqlite !== false,
      requests: ops.requests,
      gbSeconds: Math.round(((ops.activeTimeUs / 1_000_000) * 0.125) * 100) / 100,
      rowsRead: ops.sqliteRowsRead,
      rowsWritten: ops.sqliteRowsWritten,
      accruedGBMo: Math.round(st.accruedGBMo * 10_000) / 10_000,
      projectedEomGBMo: Math.round(st.projectedEomGBMo * 10_000) / 10_000,
      externalCallers: externalCallersByDo.get(owner) ?? [],
    });
  }
  for (const [owner, ops] of raw.doOps.entries()) {
    if (ownersWithNamespaceRow.has(owner)) continue;
    const st = pricing.storageBreakdown.doSqlite.get(owner) ?? {
      accruedGBMo: 0,
      projectedEomGBMo: 0,
    };
    doRowsMap.set(owner, {
      id: owner,
      name: owner,
      ownerScript: owner,
      className: "",
      useSqlite: true,
      requests: ops.requests,
      gbSeconds: Math.round(((ops.activeTimeUs / 1_000_000) * 0.125) * 100) / 100,
      rowsRead: ops.sqliteRowsRead,
      rowsWritten: ops.sqliteRowsWritten,
      accruedGBMo: Math.round(st.accruedGBMo * 10_000) / 10_000,
      projectedEomGBMo: Math.round(st.projectedEomGBMo * 10_000) / 10_000,
      externalCallers: externalCallersByDo.get(owner) ?? [],
    });
  }
  const durableObjects = [...doRowsMap.values()];

  const pages: PagesInventoryRow[] = [...raw.pages.entries()].map(([name, u]) => ({
    name,
    requests: u.requests,
    cpuTimeP50Ms: u.cpuTimeP50Ms,
  }));

  const otherServices: OtherServiceRow[] = [];
  const otherSvcIds: Array<[ServiceId, boolean]> = [
    ["r2", false],
    ["queues", false],
    ["workflows", true],
    ["vectorize", false],
    ["workers_ai", false],
    ["observability", false],
    ["builds", true],
  ];
  for (const [svcId, isUnstubbable] of otherSvcIds) {
    const svc = pricing.services[svcId];
    for (const item of svc.topResources) {
      let boundWorkers: string[] = [];
      if (svcId === "r2") boundWorkers = workersByR2.get(item.id) ?? [];
      else if (svcId === "queues") {
        const qName = queuesById.get(item.id)?.queue_name ?? item.name;
        boundWorkers = workersByQueue.get(qName) ?? [];
      } else if (svcId === "vectorize") boundWorkers = workersByVec.get(item.id) ?? [];
      else if (svcId === "workers_ai") boundWorkers = aiWorkers;
      else if (svcId === "observability") boundWorkers = [item.name];
      otherServices.push({
        service: svcId,
        serviceLabel: svc.label,
        resourceId: item.id,
        resourceName: item.name,
        usageSummary: item.usageSummary,
        primaryValue: item.primaryValue,
        unit: item.unit,
        overageUsd: item.overageUsd,
        boundWorkers,
        unstubbable: isUnstubbable,
      });
    }
  }

  return { workers, d1, kv, durableObjects, pages, otherServices };
}

const FREE_STATUS_RANK: Record<FreeQuotaStatus, number> = {
  ok: 0,
  warn: 1,
  critical: 2,
  exceeded: 3,
};

function dedupeAuditEvents(existing: AuditEvent[], candidateEvents: AuditEvent[]): AuditEvent[] {
  const recent = existing.slice(0, 30);
  const repeatableTypes = new Set([
    "stage_warn",
    "unstubbable_warning",
    "free_quota_warn",
    "free_quota_crit",
  ]);
  return candidateEvents.filter((evt) => {
    if (!repeatableTypes.has(evt.type)) return true;
    const evtDay = evt.at.slice(0, 10);
    return !recent.some(
      (prev) =>
        prev.type === evt.type &&
        prev.stage === evt.stage &&
        prev.script === evt.script &&
        (evt.type.startsWith("free_quota_") ? prev.at.slice(0, 10) === evtDay : true),
    );
  });
}

export interface EvaluateOptions {
  actor: "cron" | "api";
  readOnly?: boolean;
  dryRunOverride?: boolean;
  now?: Date;
}

export async function evaluateSpendGuard(
  env: Env,
  options: EvaluateOptions,
): Promise<UsageSnapshot> {
  const config = validateConfig(env);
  const now = options.now ?? new Date();
  const capturedAt = now.toISOString();
  const todayDate = capturedAt.slice(0, 10);
  const period = getBillingPeriod(now, config.billingDay);
  const adHocDryRun = options.dryRunOverride === true;
  const effectiveDryRun = options.dryRunOverride ?? config.dryRun;

  const [override, killedMap, prevMetrics, previousSnapshot, collected] = await Promise.all([
    getCycleOverride(env.GUARD_KV, period.periodKey),
    listKilledRecords(env.GUARD_KV),
    config.planMode === "paid" ? getPrevMetrics(env.GUARD_KV) : Promise.resolve(null),
    getLastSnapshot(env.GUARD_KV),
    collectAccountUsage(env, config, period),
  ]);

  const pricing = calculatePricing(collected.raw, {
    daysInCycle: period.daysInCycle,
    r2StandardStorageRate: config.r2StandardStorageRate,
  });

  const freeTier = evaluateFreeTier(collected.raw, pricing, {
    todayDate,
    warnPct: config.freeWarnPct,
    critPct: config.freeCritPct,
    basePlanUsd: config.basePlanUsd,
    kvWriteIntervalMinutes: config.freeSnapshotWriteIntervalMinutes,
  });

  const stage = determineStage(pricing.totalOverageUsd, config, override);
  const extraUsd = Math.max(0, override?.extraOverageUsd ?? 0);
  const exemptSet = new Set<string>(override?.exemptScripts ?? []);
  const scriptMap = new Map<string, ScriptInfo>();
  for (const s of collected.scripts) scriptMap.set(s.name, s);

  const actions: ActionRecord[] = [];
  const auditEvents: AuditEvent[] = [];
  const driftedUnderLimit = new Set<string>();
  let wroteNewAudit = false;

  if (!options.readOnly) {
    if (config.planMode === "free") {
      // Free mode: NEVER auto-stub Workers (Cloudflare Free enforces hard limits instead of billing overage).
      // Still observe drifts on any manually stubbed Workers without re-killing.
      if (killedMap.size > 0) {
        const drifts = await detectRedeployedDrifts(env, killedMap, { persist: !adHocDryRun });
        for (const drift of drifts) {
          driftedUnderLimit.add(drift.script);
          actions.push({
            script: drift.script,
            action: "ci_redeployed_under_limit",
            reason: "CI redeployed while in PLAN_MODE=free — keeping live",
          });
          if (!adHocDryRun && drift.isNewDrift) {
            auditEvents.push({
              id: crypto.randomUUID(),
              at: capturedAt,
              type: "ci_redeployed_under_limit",
              script: drift.script,
              actor: options.actor,
              summary: `${drift.script} was redeployed by CI while in PLAN_MODE=free (no auto re-kill).`,
            });
          }
        }
      }

      if (!adHocDryRun && freeTier.todayStatus !== "ok") {
        const isWarn = freeTier.todayStatus === "warn";
        const auditType = isWarn ? "free_quota_warn" : "free_quota_crit";
        const topMetricSummary = freeTier.upgradeAdvisor.reasons
          .slice(0, 3)
          .map((r) => `${r.metric} (${r.pct.toFixed(1)}%)`)
          .join(", ");
        auditEvents.push({
          id: crypto.randomUUID(),
          at: capturedAt,
          type: auditType,
          actor: options.actor,
          summary: `Free tier ${freeTier.todayStatus.toUpperCase()} (${todayDate} UTC): ${topMetricSummary || `${freeTier.maxPctToday.toFixed(1)}%`}`,
        });

        const alertCategory = effectiveDryRun ? "dry_run" : isWarn ? "free_warn" : "free_crit";
        const breachingKeys = freeTier.upgradeAdvisor.reasons
          .filter((r) => r.severity !== "warn" || isWarn)
          .map((r) => r.metricKey)
          .sort()
          .join(",");
        const sig = `${todayDate}:${alertCategory}:${freeTier.todayStatus}:${breachingKeys}`;
        const alertMsg = formatFreeTierAlert({
          accountId: config.accountId,
          freeTier,
          dryRun: effectiveDryRun,
        });
        await sendAlert(env, alertCategory, sig, alertMsg);
      }

      if (!adHocDryRun && auditEvents.length > 0) {
        const existingAudit = await getAuditLog(env.GUARD_KV);
        const dedupedAudit = dedupeAuditEvents(existingAudit, auditEvents);
        if (dedupedAudit.length > 0) {
          await appendAuditEvents(env.GUARD_KV, dedupedAudit);
          wroteNewAudit = true;
        }
      }
    } else {
      // Paid mode: Detect any KILLED:* script that CI redeployed over the stub (do not persist during ad-hoc dry run!)
      const drifts = await detectRedeployedDrifts(env, killedMap, { persist: !adHocDryRun });

      if (stage === "ok" || stage === "warn") {
        for (const drift of drifts) {
          driftedUnderLimit.add(drift.script);
          actions.push({
            script: drift.script,
            action: "ci_redeployed_under_limit",
            reason: `CI redeployed while spend is in stage "${stage}" — keeping live`,
          });
          // Only write audit entry when drift is newly observed (prevents 5-minute audit flooding)
          if (!adHocDryRun && drift.isNewDrift) {
            auditEvents.push({
              id: crypto.randomUUID(),
              at: capturedAt,
              type: "ci_redeployed_under_limit",
              stage,
              script: drift.script,
              actor: options.actor,
              summary: `${drift.script} was redeployed by CI while under kill threshold (no re-kill).`,
            });
          }
        }

        if (stage === "warn" && !adHocDryRun) {
          auditEvents.push({
            id: crypto.randomUUID(),
            at: capturedAt,
            type: "stage_warn",
            stage,
            actor: options.actor,
            summary: `Spend reached WARN stage ($${pricing.totalOverageUsd.toFixed(4)} overage).`,
          });
          const alertCategory = effectiveDryRun ? "dry_run" : "warn";
          const alertMsg = formatStageAlert({
            accountId: config.accountId,
            stage,
            basePlanUsd: config.basePlanUsd,
            totalOverageUsd: pricing.totalOverageUsd,
            effectiveTotalBudgetUsd: config.totalBudgetUsd + extraUsd,
            dryRun: effectiveDryRun,
            services: Object.values(pricing.services),
            topResources: pricing.topResources,
            actions,
          });
          await sendAlert(env, alertCategory, `${period.periodKey}:${alertCategory}:warn`, alertMsg);
        }
      } else {
        // Stage soft_kill or hard_kill:
        // 1) Immediately re-kill any CI-redeployed script (unless exempt/deleted) & retry failed/pending records
        const toRekillOrRetry = new Set<string>();
        for (const drift of drifts) {
          if (scriptMap.has(drift.script) && !exemptSet.has(drift.script) && inScope(config, drift.script)) {
            toRekillOrRetry.add(drift.script);
          }
        }
        for (const [name, rec] of killedMap.entries()) {
          if (
            scriptMap.has(name) &&
            (rec.status === "failed" || rec.status === "pending") &&
            !exemptSet.has(name) &&
            inScope(config, name)
          ) {
            toRekillOrRetry.add(name);
          }
        }

        for (const scriptName of toRekillOrRetry) {
          const info = scriptMap.get(scriptName);
          if (effectiveDryRun) {
            actions.push({
              script: scriptName,
              action: "dry_run",
              reason: `Would re-kill CI-redeployed/failed Worker during ${stage}`,
            });
            continue;
          }
          const res = await killScript(
            env,
            config,
            scriptName,
            `Re-kill during ${stage} (overage $${pricing.totalOverageUsd.toFixed(4)})`,
            { scriptInfo: info, stage: "rekill" },
          );
          actions.push(res);
          auditEvents.push({
            id: crypto.randomUUID(),
            at: new Date().toISOString(),
            type: "rekill",
            stage,
            script: scriptName,
            actor: options.actor,
            summary: `Re-kill ${scriptName}: ${res.action}${res.detail ? ` (${res.detail})` : ""}`,
          });
        }

        // 2) Stage-specific targeting
        if (stage === "soft_kill") {
          const selection = selectSoftKillTargets({
            config,
            raw: collected.raw,
            pricing,
            prevMetrics,
            periodKey: period.periodKey,
            scripts: collected.scripts,
            killedMap,
            exemptScripts: exemptSet,
            queuesById: collected.queuesById,
          });

          for (const warn of selection.unstubbableWarnings) {
            actions.push(warn);
            if (!adHocDryRun) {
              auditEvents.push({
                id: crypto.randomUUID(),
                at: capturedAt,
                type: "unstubbable_warning",
                stage,
                script: warn.script,
                actor: options.actor,
                summary: `${warn.script}: ${warn.reason}`,
              });
            }
          }

          for (const target of selection.targets) {
            if (toRekillOrRetry.has(target.script.name)) continue;
            const reason = target.reasons.join("; ");
            if (effectiveDryRun) {
              actions.push({
                script: target.script.name,
                action: "dry_run",
                reason: `Stage soft_kill candidate: ${reason}`,
              });
              if (!adHocDryRun) {
                auditEvents.push({
                  id: crypto.randomUUID(),
                  at: capturedAt,
                  type: "dry_run",
                  stage,
                  script: target.script.name,
                  actor: options.actor,
                  summary: `[DRY-RUN] Would stub ${target.script.name}: ${reason}`,
                });
              }
              continue;
            }
            const res = await killScript(env, config, target.script.name, reason, {
              scriptInfo: target.script,
              stage: "soft_kill",
            });
            actions.push(res);
            auditEvents.push({
              id: crypto.randomUUID(),
              at: new Date().toISOString(),
              type: "soft_kill",
              stage,
              script: target.script.name,
              actor: options.actor,
              summary: `Soft-kill ${target.script.name}: ${res.action} (${reason})`,
            });
          }
        } else {
          // hard_kill: stub ALL stubbable in-scope Workers excluding SELF_SCRIPT_NAME & exemptScripts
          const hardReason = `Stage hard_kill: overage $${pricing.totalOverageUsd.toFixed(4)} >= $${(config.hardKillOverageUsd + extraUsd).toFixed(2)}`;
          for (const s of collected.scripts) {
            if (s.name === config.selfScriptName) continue;
            if (exemptSet.has(s.name)) {
              actions.push({
                script: s.name,
                action: "skipped",
                reason: "Exempt via CYCLE_OVERRIDE",
              });
              continue;
            }
            if (!inScope(config, s.name)) {
              actions.push({
                script: s.name,
                action: "skipped",
                reason: "Out of GUARD_SCOPE",
              });
              continue;
            }
            if (s.unstubbableReason !== null) {
              actions.push({
                script: s.name,
                action: "unstubbable",
                reason: hardReason,
                detail: s.unstubbableReason,
              });
              if (!adHocDryRun) {
                auditEvents.push({
                  id: crypto.randomUUID(),
                  at: capturedAt,
                  type: "unstubbable_warning",
                  stage,
                  script: s.name,
                  actor: options.actor,
                  summary: `Cannot stub ${s.name} during hard_kill: ${s.unstubbableReason}`,
                });
              }
              continue;
            }
            if (toRekillOrRetry.has(s.name)) continue;
            const existing = killedMap.get(s.name);
            if (existing && existing.status === "killed") continue;

            if (effectiveDryRun) {
              actions.push({
                script: s.name,
                action: "dry_run",
                reason: `Would hard-kill: ${hardReason}`,
              });
              if (!adHocDryRun) {
                auditEvents.push({
                  id: crypto.randomUUID(),
                  at: capturedAt,
                  type: "dry_run",
                  stage,
                  script: s.name,
                  actor: options.actor,
                  summary: `[DRY-RUN] Would hard-kill ${s.name}`,
                });
              }
              continue;
            }

            const res = await killScript(env, config, s.name, hardReason, {
              scriptInfo: s,
              stage: "hard_kill",
            });
            actions.push(res);
            auditEvents.push({
              id: crypto.randomUUID(),
              at: new Date().toISOString(),
              type: "hard_kill",
              stage,
              script: s.name,
              actor: options.actor,
              summary: `Hard-kill ${s.name}: ${res.action}${res.detail ? ` (${res.detail})` : ""}`,
            });
          }
        }

        // Send alerts for killed / rekilled / dry_run / unstubbable / error actions (skip on ad-hoc API dry-run!)
        if (!adHocDryRun) {
          const alertable = actions.filter((a) =>
            ["killed", "rekilled", "dry_run", "unstubbable", "error"].includes(a.action),
          );
          if (alertable.length > 0) {
            const category = effectiveDryRun ? "dry_run" : stage;
            const sig = `${period.periodKey}:${category}:${alertable
              .map((a) => `${a.script}:${a.action}`)
              .sort()
              .join(",")}`;
            const alertMsg = formatStageAlert({
              accountId: config.accountId,
              stage,
              basePlanUsd: config.basePlanUsd,
              totalOverageUsd: pricing.totalOverageUsd,
              effectiveTotalBudgetUsd: config.totalBudgetUsd + extraUsd,
              dryRun: effectiveDryRun,
              services: Object.values(pricing.services),
              topResources: pricing.topResources,
              actions: alertable,
            });
            await sendAlert(env, category, sig, alertMsg);
          }
        }
      }

      // Only update PREV_METRICS and AUDIT_LOG during real checks (never during ad-hoc Dry Check!)
      if (!adHocDryRun) {
        const existingAudit = await getAuditLog(env.GUARD_KV);
        const dedupedAudit = dedupeAuditEvents(existingAudit, auditEvents);
        wroteNewAudit = dedupedAudit.length > 0;
        await Promise.all([
          savePrevMetrics(env.GUARD_KV, buildPrevMetrics(period.periodKey, capturedAt, collected.raw)),
          appendAuditEvents(env.GUARD_KV, dedupedAudit),
        ]);
      }
    }
  }

  // Reload killed records so snapshot reflects latest state after any kills/rekills
  const latestKilledMap = adHocDryRun || config.planMode === "free" ? killedMap : await listKilledRecords(env.GUARD_KV);
  const killedObj: Record<string, KilledRecord> = Object.create(null);
  for (const [k, v] of latestKilledMap.entries()) {
    killedObj[k] = v;
  }

  const resources = buildInventories({
    config,
    raw: collected.raw,
    pricing,
    scripts: collected.scripts,
    doNamespaces: collected.doNamespaces,
    queuesById: collected.queuesById,
    killedMap: latestKilledMap,
    exemptScripts: exemptSet,
    driftedScripts: driftedUnderLimit,
  });

  // Determine KV write throttling in Free mode (protects 1,000 KV writes/day account cap)
  let shouldWriteSnapshot = !adHocDryRun;
  let shouldWriteDaily = !adHocDryRun;
  if (!adHocDryRun && config.planMode === "free") {
    const prevCapturedMs = previousSnapshot ? Date.parse(previousSnapshot.capturedAt) : NaN;
    const elapsedMin = Number.isFinite(prevCapturedMs)
      ? (now.getTime() - prevCapturedMs) / 60_000
      : Number.POSITIVE_INFINITY;
    const prevDailyAt = previousSnapshot?.lastDailyWriteAt ?? previousSnapshot?.capturedAt;
    const prevDailyMs = prevDailyAt ? Date.parse(prevDailyAt) : NaN;
    const dailyElapsedMin = Number.isFinite(prevDailyMs)
      ? (now.getTime() - prevDailyMs) / 60_000
      : Number.POSITIVE_INFINITY;
    const utcDayChanged =
      !previousSnapshot || previousSnapshot.capturedAt.slice(0, 10) !== todayDate;
    const prevFreeStatus = previousSnapshot?.freeTier?.todayStatus;
    const statusEscalated =
      !prevFreeStatus || FREE_STATUS_RANK[freeTier.todayStatus] > FREE_STATUS_RANK[prevFreeStatus];

    shouldWriteDaily = !previousSnapshot || utcDayChanged || dailyElapsedMin >= 60;
    if (options.actor === "cron") {
      shouldWriteSnapshot =
        !previousSnapshot ||
        previousSnapshot.planMode !== "free" ||
        elapsedMin >= config.freeSnapshotWriteIntervalMinutes ||
        statusEscalated ||
        wroteNewAudit ||
        shouldWriteDaily;
    } else {
      // Explicit API refresh/check always persists LAST_SNAPSHOT immediately
      shouldWriteSnapshot = true;
    }
  }

  const lastDailyWriteAt = shouldWriteDaily
    ? capturedAt
    : (previousSnapshot?.lastDailyWriteAt ?? previousSnapshot?.capturedAt);

  const snapshot: UsageSnapshot = {
    capturedAt,
    lastDailyWriteAt,
    accountId: config.accountId,
    planMode: config.planMode,
    dryRun: effectiveDryRun,
    period: {
      start: period.start.toISOString(),
      end: period.end.toISOString(),
      nextStart: period.nextStart.toISOString(),
      periodKey: period.periodKey,
      daysInCycle: period.daysInCycle,
      daysRemaining: period.daysRemaining,
    },
    budget: {
      basePlanUsd: config.basePlanUsd,
      totalBudgetUsd: config.totalBudgetUsd,
      overageCapUsd: config.overageCapUsd,
      effectiveOverageCapUsd: roundUsd(config.overageCapUsd + extraUsd),
      warnUsd: config.warnOverageUsd,
      softKillUsd: config.softKillOverageUsd,
      hardKillUsd: config.hardKillOverageUsd,
      effectiveWarnUsd: roundUsd(config.warnOverageUsd + extraUsd),
      effectiveSoftKillUsd: roundUsd(config.softKillOverageUsd + extraUsd),
      effectiveHardKillUsd: roundUsd(config.hardKillOverageUsd + extraUsd),
      totalOverageUsd: pricing.totalOverageUsd,
      totalEstimatedUsd: roundUsd(config.basePlanUsd + pricing.totalOverageUsd),
      projectedEomStorageOverageUsd: pricing.projectedEomStorageOverageUsd,
      stage,
      override,
    },
    freeTier,
    services: pricing.services,
    topResources: pricing.topResources,
    resources,
    nativeSpendPolicies: collected.nativeSpendPolicies,
    killed: killedObj,
    lastActions: options.readOnly ? (previousSnapshot?.lastActions ?? []) : actions,
  };

  // Persist snapshot & daily history point (respecting Free-mode throttling and skipping ad-hoc Dry Check!)
  if (shouldWriteSnapshot || shouldWriteDaily) {
    const writes: Promise<void>[] = [];
    if (shouldWriteSnapshot) {
      writes.push(saveLastSnapshot(env.GUARD_KV, snapshot));
    }
    if (shouldWriteDaily) {
      let d1ReadTotal = 0;
      let d1WriteTotal = 0;
      for (const o of collected.raw.d1Ops.values()) {
        d1ReadTotal += o.rowsRead;
        d1WriteTotal += o.rowsWritten;
      }
      let workerReqTotal = 0;
      let workerCpuTotal = 0;
      for (const w of collected.raw.workers.values()) {
        workerReqTotal += w.requests;
        workerCpuTotal += w.cpuTimeUs / 1_000;
      }
      const serviceOverages: Partial<Record<ServiceId, number>> = Object.create(null);
      for (const svc of Object.values(pricing.services)) {
        if (svc.overageUsd > 0) serviceOverages[svc.id] = svc.overageUsd;
      }

      const dailyPoint: DailyHistoryPoint = {
        date: todayDate,
        periodKey: period.periodKey,
        updatedAt: capturedAt,
        totalOverageUsd: pricing.totalOverageUsd,
        d1RowsRead: d1ReadTotal,
        d1RowsWritten: d1WriteTotal,
        workerRequests: workerReqTotal,
        workerCpuMs: Math.round(workerCpuTotal),
        serviceOverages,
      };
      writes.push(saveDailyPoint(env.GUARD_KV, dailyPoint));
    }
    await Promise.all(writes);
  }

  return snapshot;
}
