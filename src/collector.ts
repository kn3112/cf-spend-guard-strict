import {
  CloudflareApiError,
  cfFetch,
  cfFetchAllPages,
  getNativeSpendPolicies,
  graphql,
  listScriptsWithBindings,
  type CfDoNamespace,
  type CfQueueSummary,
} from "./cloudflare-api";
import { normalizeId, type BillingPeriod, type GuardConfig } from "./config";
import { createEmptyRawUsage, type RawUsageData } from "./pricing";
import type { NativeSpendPoliciesState, ScriptInfo, ServiceId } from "./types";

const CORE_GRAPHQL_QUERY = `query(
  $acc: string!,
  $startDate: Date!,
  $endDate: Date!,
  $startTs: Time!,
  $endTs: Time!
) {
  viewer {
    accounts(filter: { accountTag: $acc }) {
      workers: workersInvocationsAdaptive(limit: 10000, filter: { datetime_geq: $startTs, datetime_leq: $endTs }) {
        dimensions { date scriptName }
        sum { requests cpuTimeUs }
        max { cpuTime }
        quantiles { cpuTimeP99 }
      }
      pages: pagesFunctionsInvocationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $startTs, datetime_leq: $endTs }) {
        dimensions { date scriptName }
        sum { requests }
        quantiles { cpuTimeP50 }
      }
      d1Ops: d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate }) {
        dimensions { date databaseId }
        sum { rowsRead rowsWritten }
      }
      d1Storage: d1StorageAdaptiveGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate }) {
        dimensions { date databaseId }
        max { databaseSizeBytes }
      }
      kvOps: kvOperationsAdaptiveGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate }) {
        dimensions { date namespaceId actionType }
        sum { requests }
      }
      kvStorage: kvStorageAdaptiveGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate }) {
        dimensions { date namespaceId }
        max { byteCount }
      }
      doInvocations: durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $startTs, datetime_leq: $endTs }) {
        dimensions { date scriptName namespaceId }
        sum { requests }
      }
      doPeriodic: durableObjectsPeriodicGroups(limit: 10000, filter: { datetime_geq: $startTs, datetime_leq: $endTs }) {
        dimensions { date namespaceId }
        sum { activeTime rowsRead rowsWritten storageReadUnits storageWriteUnits storageDeletes }
      }
      doSqlStorage: durableObjectsSqlStorageGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate }) {
        dimensions { date namespaceId }
        max { storedBytes }
      }
      doKvStorage: durableObjectsStorageGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate }) {
        dimensions { date namespaceIds }
        max { storedBytes }
      }
    }
  }
}`;

const R2_GRAPHQL_QUERY = `query($acc: string!, $startDate: Date!, $endDate: Date!, $startTs: Time!, $endTs: Time!) {
  viewer {
    accounts(filter: { accountTag: $acc }) {
      r2Ops: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $startTs, datetime_leq: $endTs }) {
        dimensions { bucketName actionType storageClass }
        sum { requests }
      }
      r2Storage: r2StorageAdaptiveGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate }) {
        dimensions { date bucketName storageClass }
        max { payloadSize metadataSize }
      }
    }
  }
}`;

const QUEUES_GRAPHQL_QUERY = `query($acc: string!, $startTs: Time!, $endTs: Time!) {
  viewer {
    accounts(filter: { accountTag: $acc }) {
      queues: queueMessageOperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $startTs, datetime_leq: $endTs }) {
        dimensions { date queueId }
        sum { billableOperations }
      }
    }
  }
}`;

const WORKFLOWS_GRAPHQL_QUERY = `query($acc: string!, $startDate: Date!, $endDate: Date!) {
  viewer {
    accounts(filter: { accountTag: $acc }) {
      workflows: workflowsAdaptiveGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate }) {
        dimensions { date workflowName }
        count
        sum { stepCount }
      }
    }
  }
}`;

const VECTORIZE_GRAPHQL_QUERY = `query($acc: string!, $startTs: Time!, $endTs: Time!) {
  viewer {
    accounts(filter: { accountTag: $acc }) {
      vectorize: vectorizeV2QueriesAdaptiveGroups(limit: 10000, filter: { datetime_geq: $startTs, datetime_leq: $endTs }) {
        dimensions { indexName }
        sum { queriedVectorDimensions }
      }
    }
  }
}`;

const AI_GRAPHQL_QUERY = `query($acc: string!, $startDate: Date!, $endDate: Date!) {
  viewer {
    accounts(filter: { accountTag: $acc }) {
      ai: aiInferenceAdaptiveGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate }) {
        dimensions { date modelId }
        sum { totalNeurons }
      }
    }
  }
}`;

const BUILDS_GRAPHQL_QUERY = `query($acc: string!, $startDate: Date!, $endDate: Date!) {
  viewer {
    accounts(filter: { accountTag: $acc }) {
      builds: workersBuildsBuildMinutesAdaptiveGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate }) {
        sum { buildMinutes }
      }
    }
  }
}`;

const R2_CLASS_A_ACTIONS = new Set([
  "PutObject",
  "CopyObject",
  "CreateMultipartUpload",
  "UploadPart",
  "CompleteMultipartUpload",
  "ListBuckets",
  "ListObjects",
  "ListObjectsV2",
  "ListMultipartUploads",
  "ListParts",
  "PutBucketEncryption",
  "PutBucketCors",
  "PutBucketLifecycleConfiguration",
  "LifecycleStorageTierTransition",
  "PutObjectRetention",
  "PutObjectLegalHold",
]);

const R2_CLASS_B_ACTIONS = new Set([
  "GetObject",
  "HeadObject",
  "HeadBucket",
  "GetBucketEncryption",
  "GetBucketCors",
  "GetBucketLocation",
  "GetBucketLifecycleConfiguration",
  "UsageSummary",
  "ReportUsageSummary",
]);

interface CoreAccountGraphQL extends Record<string, unknown> {
  workers?: Array<{
    dimensions?: { date?: string; scriptName?: string };
    sum?: { requests?: number; cpuTimeUs?: number };
    max?: { cpuTime?: number };
    quantiles?: { cpuTimeP99?: number };
  }>;
  pages?: Array<{
    dimensions?: { date?: string; scriptName?: string; projectName?: string };
    sum?: { requests?: number };
    quantiles?: { cpuTimeP50?: number };
  }>;
  d1Ops?: Array<{
    dimensions?: { date?: string; databaseId?: string };
    sum?: { rowsRead?: number; rowsWritten?: number };
  }>;
  d1Storage?: Array<{
    dimensions?: { date?: string; databaseId?: string };
    max?: { databaseSizeBytes?: number };
  }>;
  kvOps?: Array<{
    dimensions?: { date?: string; namespaceId?: string; actionType?: string };
    sum?: { requests?: number };
  }>;
  kvStorage?: Array<{
    dimensions?: { date?: string; namespaceId?: string };
    max?: { byteCount?: number };
  }>;
  doInvocations?: Array<{
    dimensions?: { date?: string; scriptName?: string; namespaceId?: string };
    sum?: { requests?: number };
  }>;
  doPeriodic?: Array<{
    dimensions?: { date?: string; namespaceId?: string; scriptName?: string };
    sum?: {
      activeTime?: number;
      rowsRead?: number;
      rowsWritten?: number;
      storageReadUnits?: number;
      storageWriteUnits?: number;
      storageDeletes?: number;
    };
  }>;
  doSqlStorage?: Array<{
    dimensions?: { date?: string; namespaceId?: string };
    max?: { storedBytes?: number };
  }>;
  doKvStorage?: Array<{
    dimensions?: { date?: string; namespaceIds?: string[] };
    max?: { storedBytes?: number };
  }>;
}

interface R2AccountGraphQL extends Record<string, unknown> {
  r2Ops?: Array<{
    dimensions?: { bucketName?: string; actionType?: string; storageClass?: string };
    sum?: { requests?: number };
  }>;
  r2Storage?: Array<{
    dimensions?: { date?: string; bucketName?: string; storageClass?: string };
    max?: { payloadSize?: number; metadataSize?: number };
  }>;
}

interface QueuesAccountGraphQL extends Record<string, unknown> {
  queues?: Array<{
    dimensions?: { date?: string; queueId?: string; queueID?: string };
    sum?: { billableOperations?: number };
  }>;
}

interface WorkflowsAccountGraphQL extends Record<string, unknown> {
  workflows?: Array<{
    dimensions?: { date?: string; workflowName?: string };
    count?: number;
    sum?: { stepCount?: number; billableSteps?: number; steps?: number };
  }>;
}

interface VectorizeAccountGraphQL extends Record<string, unknown> {
  vectorize?: Array<{
    dimensions?: { indexName?: string };
    sum?: { queriedVectorDimensions?: number };
  }>;
}

interface AiAccountGraphQL extends Record<string, unknown> {
  ai?: Array<{
    dimensions?: { date?: string; modelId?: string };
    sum?: { totalNeurons?: number; neurons?: number };
  }>;
}

interface BuildsAccountGraphQL extends Record<string, unknown> {
  builds?: Array<{
    sum?: { buildMinutes?: number; buildDurationSeconds?: number };
  }>;
}

interface CfD1Database {
  uuid: string;
  name: string;
}

interface CfKvNamespace {
  id: string;
  title: string;
}

interface CfVectorizeIndex {
  name: string;
  vectors_count?: number;
  config?: { dimensions?: number };
}

interface ObservabilityUsagePayload {
  events?: number;
  breakdown?: Array<{
    bin?: string;
    dataset?: string;
    service?: string;
    count?: number;
    eventSize?: number;
  }>;
  ingestedBytes?: number;
  totalBytes?: number;
  bytes?: number;
  ingestedGB?: number;
  services?: Array<{ service?: string; name?: string; bytes?: number; ingestedBytes?: number }>;
  byService?: Record<string, number>;
}

function classifySoftSkip(
  raw: RawUsageData,
  service: ServiceId,
  err: unknown,
  notEnabledHint?: string,
): void {
  if (err instanceof CloudflareApiError) {
    if (err.hasCode(10042)) {
      raw.serviceStatuses.set(service, {
        status: "inactive",
        detail: notEnabledHint ?? "Service not enabled on this Cloudflare account (code 10042).",
      });
      return;
    }
    if (err.status === 403 || err.hasCode(10000)) {
      raw.serviceStatuses.set(service, {
        status: "missing_permission",
        detail: `Missing API permission for ${service}.`,
      });
      return;
    }
    if (
      err.message.includes("does not exist") ||
      err.message.includes("Cannot query field") ||
      err.status === 404
    ) {
      raw.serviceStatuses.set(service, {
        status: "inactive",
        detail: notEnabledHint ?? "Dataset not active or not enabled on this account.",
      });
      return;
    }
  }
  raw.serviceStatuses.set(service, {
    status: "error",
    detail: err instanceof Error ? err.message.slice(0, 180) : String(err),
  });
}

export interface CollectedAccountData {
  raw: RawUsageData;
  scripts: ScriptInfo[];
  doNamespaces: CfDoNamespace[];
  queuesById: Map<string, CfQueueSummary>;
  nativeSpendPolicies: NativeSpendPoliciesState;
}

export async function collectAccountUsage(
  env: Env,
  config: GuardConfig,
  period: BillingPeriod,
): Promise<CollectedAccountData> {
  const raw = createEmptyRawUsage();
  const startDate = period.start.toISOString().slice(0, 10);
  const endDate = period.end.toISOString().slice(0, 10);
  const startTs = period.start.toISOString();
  const endTs = period.end.toISOString();
  const startMs = String(period.start.getTime());
  const endMs = String(period.end.getTime());
  const vars = { acc: config.accountId, startDate, endDate, startTs, endTs };

  const [
    coreRes,
    scriptsDiscovery,
    d1ListRes,
    kvListRes,
    r2Res,
    queuesGqlRes,
    workflowsGqlRes,
    vectorizeGqlRes,
    vectorizeListRes,
    aiGqlRes,
    buildsGqlRes,
    obsRes,
    nativeSpendPolicies,
  ] = await Promise.all([
    graphql<CoreAccountGraphQL>(env, CORE_GRAPHQL_QUERY, vars),
    listScriptsWithBindings(env, config),
    cfFetchAllPages<CfD1Database>(env, "/d1/database").catch(() => [] as CfD1Database[]),
    cfFetchAllPages<CfKvNamespace>(env, "/storage/kv/namespaces").catch(() => [] as CfKvNamespace[]),
    graphql<R2AccountGraphQL>(env, R2_GRAPHQL_QUERY, vars).then(
      (data) => ({ ok: true as const, data }),
      (err: unknown) => ({ ok: false as const, err }),
    ),
    graphql<QueuesAccountGraphQL>(env, QUEUES_GRAPHQL_QUERY, vars).then(
      (data) => ({ ok: true as const, data }),
      (err: unknown) => ({ ok: false as const, err }),
    ),
    graphql<WorkflowsAccountGraphQL>(env, WORKFLOWS_GRAPHQL_QUERY, vars).then(
      (data) => ({ ok: true as const, data }),
      (err: unknown) => ({ ok: false as const, err }),
    ),
    graphql<VectorizeAccountGraphQL>(env, VECTORIZE_GRAPHQL_QUERY, vars).then(
      (data) => ({ ok: true as const, data }),
      (err: unknown) => ({ ok: false as const, err }),
    ),
    cfFetchAllPages<CfVectorizeIndex>(env, "/vectorize/v2/indexes").catch(() => [] as CfVectorizeIndex[]),
    graphql<AiAccountGraphQL>(env, AI_GRAPHQL_QUERY, vars).then(
      (data) => ({ ok: true as const, data }),
      (err: unknown) => ({ ok: false as const, err }),
    ),
    graphql<BuildsAccountGraphQL>(env, BUILDS_GRAPHQL_QUERY, vars).then(
      (data) => ({ ok: true as const, data }),
      (err: unknown) => ({ ok: false as const, err }),
    ),
    cfFetch<ObservabilityUsagePayload>(
      env,
      `/workers/observability/usage?from=${encodeURIComponent(startMs)}&to=${encodeURIComponent(endMs)}`,
    ).then(
      (data) => ({ ok: true as const, data }),
      (err: unknown) => ({ ok: false as const, err }),
    ),
    getNativeSpendPolicies(env),
  ]);

  // Inventory name maps (normalized for KV and DO namespaces!)
  for (const db of Array.isArray(d1ListRes) ? d1ListRes : []) {
    if (db.uuid) raw.d1Names.set(db.uuid, db.name || db.uuid);
  }
  for (const ns of Array.isArray(kvListRes) ? kvListRes : []) {
    if (ns.id) raw.kvNames.set(normalizeId(ns.id), ns.title || ns.id);
  }

  const doNsById = new Map<string, CfDoNamespace>();
  for (const ns of scriptsDiscovery.doNamespaces) {
    const normNsId = normalizeId(ns.id);
    doNsById.set(normNsId, ns);
    const label = ns.script && ns.class ? `${ns.script} (${ns.class})` : (ns.name ?? ns.script ?? ns.id);
    raw.doNames.set(normNsId, label);
    if (ns.script && !raw.doNames.has(ns.script)) {
      raw.doNames.set(ns.script, label);
    }
  }

  const queuesById = new Map<string, CfQueueSummary>();
  for (const q of scriptsDiscovery.queues) {
    queuesById.set(q.queue_id, q);
  }

  // Core: Workers
  for (const row of coreRes.workers ?? []) {
    const name = row.dimensions?.scriptName;
    if (!name) continue;
    const reqs = row.sum?.requests ?? 0;
    const cpuTimeUs = row.sum?.cpuTimeUs ?? 0;
    const maxCpuUs = typeof row.max?.cpuTime === "number" ? row.max.cpuTime : 0;
    const p99CpuUs = typeof row.quantiles?.cpuTimeP99 === "number" ? row.quantiles.cpuTimeP99 : 0;
    const prev = raw.workers.get(name) ?? { requests: 0, cpuTimeUs: 0, maxCpuUs: 0, p99CpuUs: 0 };
    raw.workers.set(name, {
      requests: prev.requests + reqs,
      cpuTimeUs: prev.cpuTimeUs + cpuTimeUs,
      maxCpuUs: Math.max(prev.maxCpuUs ?? 0, maxCpuUs),
      p99CpuUs: Math.max(prev.p99CpuUs ?? 0, p99CpuUs),
    });
    const date = row.dimensions?.date;
    if (date) {
      raw.daily.workersRequests.set(date, (raw.daily.workersRequests.get(date) ?? 0) + reqs);
      if (maxCpuUs > 0) {
        const prevPeak = raw.daily.workersMaxCpuUs.get(date);
        if (!prevPeak || maxCpuUs > prevPeak.maxCpuUs) {
          raw.daily.workersMaxCpuUs.set(date, { maxCpuUs, p99CpuUs, scriptName: name });
        }
      }
    }
  }

  // Core: Pages Functions (NEVER add wallTime/duration to Workers CPU; store P50 ref only)
  for (const row of coreRes.pages ?? []) {
    const name = row.dimensions?.scriptName ?? row.dimensions?.projectName;
    if (!name) continue;
    const reqs = row.sum?.requests ?? 0;
    const prev = raw.pages.get(name) ?? { requests: 0, cpuTimeP50Ms: null };
    const p50 = typeof row.quantiles?.cpuTimeP50 === "number" ? row.quantiles.cpuTimeP50 : prev.cpuTimeP50Ms;
    raw.pages.set(name, {
      requests: prev.requests + reqs,
      cpuTimeP50Ms: p50,
    });
    const date = row.dimensions?.date;
    if (date) {
      raw.daily.pagesRequests.set(date, (raw.daily.pagesRequests.get(date) ?? 0) + reqs);
    }
  }

  // Core: D1 ops + daily peak storage
  for (const row of coreRes.d1Ops ?? []) {
    const id = row.dimensions?.databaseId;
    if (!id) continue;
    const rowsRead = row.sum?.rowsRead ?? 0;
    const rowsWritten = row.sum?.rowsWritten ?? 0;
    const prev = raw.d1Ops.get(id) ?? { rowsRead: 0, rowsWritten: 0 };
    raw.d1Ops.set(id, {
      rowsRead: prev.rowsRead + rowsRead,
      rowsWritten: prev.rowsWritten + rowsWritten,
    });
    const date = row.dimensions?.date;
    if (date) {
      const dPrev = raw.daily.d1.get(date) ?? { rowsRead: 0, rowsWritten: 0 };
      raw.daily.d1.set(date, {
        rowsRead: dPrev.rowsRead + rowsRead,
        rowsWritten: dPrev.rowsWritten + rowsWritten,
      });
    }
  }
  for (const row of coreRes.d1Storage ?? []) {
    const id = row.dimensions?.databaseId;
    const date = row.dimensions?.date;
    if (!id || !date) continue;
    const list = raw.d1DailyStorage.get(id) ?? [];
    list.push({ date, bytes: row.max?.databaseSizeBytes ?? 0 });
    raw.d1DailyStorage.set(id, list);
  }

  // Core: KV ops + daily peak storage (normalize UUID -> 32-char lowercase hex!)
  for (const row of coreRes.kvOps ?? []) {
    const rawId = row.dimensions?.namespaceId;
    if (!rawId) continue;
    const id = normalizeId(rawId);
    const prev = raw.kvOps.get(id) ?? { reads: 0, writes: 0, deletes: 0, lists: 0 };
    const count = row.sum?.requests ?? 0;
    const action = (row.dimensions?.actionType ?? "").toLowerCase();
    if (action === "read") prev.reads += count;
    else if (action === "write") prev.writes += count;
    else if (action === "delete") prev.deletes += count;
    else if (action === "list") prev.lists += count;
    raw.kvOps.set(id, prev);
    const date = row.dimensions?.date;
    if (date) {
      const dPrev = raw.daily.kv.get(date) ?? { reads: 0, writes: 0, deletes: 0, lists: 0 };
      if (action === "read") dPrev.reads += count;
      else if (action === "write") dPrev.writes += count;
      else if (action === "delete") dPrev.deletes += count;
      else if (action === "list") dPrev.lists += count;
      raw.daily.kv.set(date, dPrev);
    }
  }
  for (const row of coreRes.kvStorage ?? []) {
    const rawId = row.dimensions?.namespaceId;
    const date = row.dimensions?.date;
    if (!rawId || !date) continue;
    const id = normalizeId(rawId);
    const list = raw.kvDailyStorage.get(id) ?? [];
    list.push({ date, bytes: row.max?.byteCount ?? 0 });
    raw.kvDailyStorage.set(id, list);
  }

  // Core: Durable Objects
  const nsIdToScript = new Map<string, string>();
  for (const [normId, ns] of doNsById.entries()) {
    if (ns.script) nsIdToScript.set(normId, ns.script);
  }
  const ensureDo = (scriptName: string) => {
    let entry = raw.doOps.get(scriptName);
    if (!entry) {
      entry = {
        requests: 0,
        activeTimeUs: 0,
        sqliteRowsRead: 0,
        sqliteRowsWritten: 0,
        legacyReads: 0,
        legacyWrites: 0,
        legacyDeletes: 0,
      };
      raw.doOps.set(scriptName, entry);
    }
    return entry;
  };
  const ensureDailyDo = (date: string) => {
    let entry = raw.daily.do.get(date);
    if (!entry) {
      entry = { requests: 0, activeTimeUs: 0, sqliteRowsRead: 0, sqliteRowsWritten: 0 };
      raw.daily.do.set(date, entry);
    }
    return entry;
  };
  for (const row of coreRes.doInvocations ?? []) {
    const rawNsId = row.dimensions?.namespaceId;
    const normNsId = rawNsId ? normalizeId(rawNsId) : undefined;
    const scriptName = row.dimensions?.scriptName ?? (normNsId ? nsIdToScript.get(normNsId) : undefined);
    if (normNsId && row.dimensions?.scriptName && !nsIdToScript.has(normNsId)) {
      nsIdToScript.set(normNsId, row.dimensions.scriptName);
    }
    const reqs = row.sum?.requests ?? 0;
    const date = row.dimensions?.date;
    if (date) {
      ensureDailyDo(date).requests += reqs;
    }
    if (!scriptName) continue;
    const entry = ensureDo(scriptName);
    entry.requests += reqs;
  }
  for (const row of coreRes.doPeriodic ?? []) {
    const rawNsId = row.dimensions?.namespaceId;
    const normNsId = rawNsId ? normalizeId(rawNsId) : undefined;
    const scriptName =
      row.dimensions?.scriptName ??
      (normNsId ? nsIdToScript.get(normNsId) : undefined) ??
      normNsId;
    const activeTime = row.sum?.activeTime ?? 0;
    const rowsRead = row.sum?.rowsRead ?? 0;
    const rowsWritten = row.sum?.rowsWritten ?? 0;
    const date = row.dimensions?.date;
    if (date) {
      const dEntry = ensureDailyDo(date);
      dEntry.activeTimeUs += activeTime;
      dEntry.sqliteRowsRead += rowsRead;
      dEntry.sqliteRowsWritten += rowsWritten;
    }
    if (!scriptName) continue;
    const entry = ensureDo(scriptName);
    entry.activeTimeUs += activeTime;
    entry.sqliteRowsRead += rowsRead;
    entry.sqliteRowsWritten += rowsWritten;
    entry.legacyReads += row.sum?.storageReadUnits ?? 0;
    entry.legacyWrites += row.sum?.storageWriteUnits ?? 0;
    entry.legacyDeletes += row.sum?.storageDeletes ?? 0;
  }
  // Key SQLite DO storage by normalized namespaceId (never collapse multi-namespace Workers!)
  for (const row of coreRes.doSqlStorage ?? []) {
    const date = row.dimensions?.date;
    const rawNsId = row.dimensions?.namespaceId;
    if (!date || !rawNsId) continue;
    const normNsId = normalizeId(rawNsId);
    const bytes = row.max?.storedBytes ?? 0;
    const list = raw.doSqliteDailyStorage.get(normNsId) ?? [];
    list.push({ date, bytes });
    raw.doSqliteDailyStorage.set(normNsId, list);
  }
  // Legacy KV-backed DO storage (durableObjectsStorageGroups returns namespaceIds: string[])
  for (const row of coreRes.doKvStorage ?? []) {
    const date = row.dimensions?.date;
    const nsIds = row.dimensions?.namespaceIds;
    if (!date || !Array.isArray(nsIds) || nsIds.length === 0) continue;
    const storageKey = nsIds.map((id) => normalizeId(id)).sort().join(",");
    const bytes = row.max?.storedBytes ?? 0;
    const list = raw.doLegacyDailyStorage.get(storageKey) ?? [];
    list.push({ date, bytes });
    raw.doLegacyDailyStorage.set(storageKey, list);
  }

  // Optional: R2
  if (r2Res.ok) {
    for (const row of r2Res.data.r2Ops ?? []) {
      const bucket = row.dimensions?.bucketName;
      if (!bucket) continue;
      const prev = raw.r2Ops.get(bucket) ?? { classA: 0, classB: 0, iaClassA: 0, iaClassB: 0 };
      const count = row.sum?.requests ?? 0;
      const isIa = (row.dimensions?.storageClass ?? "").toLowerCase().includes("infrequent");
      const action = row.dimensions?.actionType ?? "";
      if (R2_CLASS_A_ACTIONS.has(action)) {
        if (isIa) prev.iaClassA += count;
        else prev.classA += count;
      } else if (R2_CLASS_B_ACTIONS.has(action)) {
        if (isIa) prev.iaClassB += count;
        else prev.classB += count;
      }
      raw.r2Ops.set(bucket, prev);
    }
    for (const row of r2Res.data.r2Storage ?? []) {
      const bucket = row.dimensions?.bucketName;
      const date = row.dimensions?.date;
      if (!bucket || !date) continue;
      const bytes = (row.max?.payloadSize ?? 0) + (row.max?.metadataSize ?? 0);
      const isIa = (row.dimensions?.storageClass ?? "").toLowerCase().includes("infrequent");
      const targetMap = isIa ? raw.r2IaDailyStorage : raw.r2StandardDailyStorage;
      const list = targetMap.get(bucket) ?? [];
      list.push({ date, bytes });
      targetMap.set(bucket, list);
    }
  } else {
    classifySoftSkip(raw, "r2", r2Res.err, "R2 is not enabled on this account.");
  }

  // Optional: Queues (join queueId -> queue_name from GET /queues)
  if (queuesGqlRes.ok) {
    for (const row of queuesGqlRes.data.queues ?? []) {
      const queueId = row.dimensions?.queueId ?? row.dimensions?.queueID;
      if (!queueId) continue;
      const ops = row.sum?.billableOperations ?? 0;
      const qName = queuesById.get(queueId)?.queue_name ?? queueId;
      const prev = raw.queuesOps.get(queueId) ?? { name: qName, ops: 0 };
      prev.ops += ops;
      raw.queuesOps.set(queueId, prev);
      const date = row.dimensions?.date;
      if (date) {
        raw.daily.queuesOps.set(date, (raw.daily.queuesOps.get(date) ?? 0) + ops);
      }
    }
  } else {
    classifySoftSkip(raw, "queues", queuesGqlRes.err, "Queues not enabled or no queue activity.");
  }

  // Optional: Workflows
  if (workflowsGqlRes.ok) {
    for (const row of workflowsGqlRes.data.workflows ?? []) {
      const wfName = row.dimensions?.workflowName;
      if (!wfName) continue;
      const steps = row.sum?.stepCount ?? row.sum?.billableSteps ?? row.sum?.steps ?? row.count ?? 0;
      raw.workflowsSteps.set(wfName, (raw.workflowsSteps.get(wfName) ?? 0) + steps);
      const date = row.dimensions?.date;
      if (date) {
        raw.daily.workflowsSteps.set(date, (raw.daily.workflowsSteps.get(date) ?? 0) + steps);
      }
    }
  } else {
    classifySoftSkip(raw, "workflows", workflowsGqlRes.err, "Workflows not enabled.");
  }

  // Optional: Vectorize v2
  if (vectorizeGqlRes.ok) {
    for (const row of vectorizeGqlRes.data.vectorize ?? []) {
      const idx = row.dimensions?.indexName;
      if (!idx) continue;
      const prev = raw.vectorize.get(idx) ?? { queriedDims: 0, storedDims: 0 };
      prev.queriedDims += row.sum?.queriedVectorDimensions ?? 0;
      raw.vectorize.set(idx, prev);
    }
    for (const idx of Array.isArray(vectorizeListRes) ? vectorizeListRes : []) {
      if (!idx.name) continue;
      const prev = raw.vectorize.get(idx.name) ?? { queriedDims: 0, storedDims: 0 };
      const stored = (idx.vectors_count ?? 0) * (idx.config?.dimensions ?? 0);
      prev.storedDims = Math.max(prev.storedDims, stored);
      raw.vectorize.set(idx.name, prev);
    }
  } else {
    classifySoftSkip(raw, "vectorize", vectorizeGqlRes.err, "Vectorize not enabled.");
  }

  // Optional: Workers AI
  if (aiGqlRes.ok) {
    for (const row of aiGqlRes.data.ai ?? []) {
      const date = row.dimensions?.date;
      const modelId = row.dimensions?.modelId;
      if (!date || !modelId) continue;
      const neurons = row.sum?.totalNeurons ?? row.sum?.neurons ?? 0;
      raw.aiDailyByModel.push({ date, modelId, neurons });
    }
  } else {
    classifySoftSkip(raw, "workers_ai", aiGqlRes.err, "Workers AI not enabled or no activity.");
  }

  // Optional: Workers Builds
  if (buildsGqlRes.ok) {
    let totalMinutes = 0;
    for (const row of buildsGqlRes.data.builds ?? []) {
      if (typeof row.sum?.buildMinutes === "number") {
        totalMinutes += row.sum.buildMinutes;
      } else if (typeof row.sum?.buildDurationSeconds === "number") {
        totalMinutes += row.sum.buildDurationSeconds / 60;
      }
    }
    raw.buildsMinutes = totalMinutes;
  } else {
    classifySoftSkip(raw, "builds", buildsGqlRes.err, "Workers Builds analytics not active.");
  }

  // Optional: Workers Observability usage
  if (obsRes.ok && obsRes.data) {
    const payload = obsRes.data;
    let serviceBytesSum = 0;
    if (Array.isArray(payload.breakdown)) {
      for (const item of payload.breakdown) {
        const svc = item.service;
        const b = typeof item.eventSize === "number" ? item.eventSize : 0;
        if (b > 0) {
          serviceBytesSum += b;
          if (svc) {
            raw.observabilityByService.set(svc, (raw.observabilityByService.get(svc) ?? 0) + b);
          }
          const binDate = typeof item.bin === "string" ? item.bin.slice(0, 10) : "";
          if (/^\d{4}-\d{2}-\d{2}$/.test(binDate)) {
            raw.daily.observabilityBytes.set(
              binDate,
              (raw.daily.observabilityBytes.get(binDate) ?? 0) + b,
            );
          }
        }
      }
    } else if (Array.isArray(payload.services)) {
      for (const item of payload.services) {
        const svc = item.service ?? item.name;
        const b = item.bytes ?? item.ingestedBytes ?? 0;
        if (svc && b > 0) {
          serviceBytesSum += b;
          raw.observabilityByService.set(svc, (raw.observabilityByService.get(svc) ?? 0) + b);
        }
      }
    } else if (payload.byService && typeof payload.byService === "object") {
      for (const [svc, b] of Object.entries(payload.byService)) {
        if (typeof b === "number" && b > 0) {
          serviceBytesSum += b;
          raw.observabilityByService.set(svc, (raw.observabilityByService.get(svc) ?? 0) + b);
        }
      }
    }
    const topBytes = payload.ingestedBytes ?? payload.totalBytes ?? payload.bytes;
    raw.observabilityIngestedGB =
      typeof payload.ingestedGB === "number"
        ? payload.ingestedGB
        : (topBytes ?? serviceBytesSum) / 1_000_000_000;
  } else if (!obsRes.ok) {
    classifySoftSkip(
      raw,
      "observability",
      obsRes.err,
      "Workers Observability usage unavailable or missing permission.",
    );
  }

  return {
    raw,
    scripts: scriptsDiscovery.scripts,
    doNamespaces: scriptsDiscovery.doNamespaces,
    queuesById,
    nativeSpendPolicies,
  };
}
