import type {
  AuditEvent,
  CycleOverride,
  DailyHistoryPoint,
  KilledRecord,
  PrevMetricsSnapshot,
  ScriptBindings,
  UsageSnapshot,
} from "./types";

const CYCLE_OVERRIDE_TTL_SECONDS = 35 * 86_400;
const SNAPSHOT_TTL_SECONDS = 35 * 86_400;
const DAILY_HISTORY_TTL_SECONDS = 45 * 86_400;
const BINDING_CACHE_TTL_SECONDS = 7 * 86_400;
const AUDIT_LOG_MAX_EVENTS = 200;

export const KV_KEYS = {
  killed: (script: string) => `KILLED:${script}`,
  bindingCache: (script: string) => `BINDING_CACHE:${script}`,
  cycleOverride: (periodKey: string) => `CYCLE_OVERRIDE:${periodKey}`,
  daily: (date: string) => `DAILY:${date}`,
  prevMetrics: "PREV_METRICS",
  lastSnapshot: "LAST_SNAPSHOT",
  auditLog: "AUDIT_LOG",
} as const;

export interface CachedScriptBindings {
  etag: string;
  bindings: ScriptBindings;
  cachedAt: string;
}

export async function listAllKeys(kv: KVNamespace, prefix: string): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix, cursor });
    for (const key of page.keys) {
      names.push(key.name);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return names;
}

export async function getCycleOverride(
  kv: KVNamespace,
  periodKey: string,
): Promise<CycleOverride | null> {
  return kv.get<CycleOverride>(KV_KEYS.cycleOverride(periodKey), "json");
}

export async function saveCycleOverride(kv: KVNamespace, override: CycleOverride): Promise<void> {
  await kv.put(KV_KEYS.cycleOverride(override.periodKey), JSON.stringify(override), {
    expirationTtl: CYCLE_OVERRIDE_TTL_SECONDS,
  });
}

export async function deleteCycleOverride(kv: KVNamespace, periodKey: string): Promise<void> {
  await kv.delete(KV_KEYS.cycleOverride(periodKey));
}

export async function getLastSnapshot(kv: KVNamespace): Promise<UsageSnapshot | null> {
  return kv.get<UsageSnapshot>(KV_KEYS.lastSnapshot, "json");
}

export async function saveLastSnapshot(kv: KVNamespace, snapshot: UsageSnapshot): Promise<void> {
  await kv.put(KV_KEYS.lastSnapshot, JSON.stringify(snapshot), {
    expirationTtl: SNAPSHOT_TTL_SECONDS,
  });
}

export async function getPrevMetrics(kv: KVNamespace): Promise<PrevMetricsSnapshot | null> {
  return kv.get<PrevMetricsSnapshot>(KV_KEYS.prevMetrics, "json");
}

export async function savePrevMetrics(
  kv: KVNamespace,
  metrics: PrevMetricsSnapshot,
): Promise<void> {
  await kv.put(KV_KEYS.prevMetrics, JSON.stringify(metrics), {
    expirationTtl: SNAPSHOT_TTL_SECONDS,
  });
}

export async function saveDailyPoint(kv: KVNamespace, point: DailyHistoryPoint): Promise<void> {
  await kv.put(KV_KEYS.daily(point.date), JSON.stringify(point), {
    expirationTtl: DAILY_HISTORY_TTL_SECONDS,
  });
}

export async function listDailyHistory(kv: KVNamespace): Promise<DailyHistoryPoint[]> {
  const keys = await listAllKeys(kv, "DAILY:");
  const sortedKeys = keys.slice().sort();
  const points = await Promise.all(
    sortedKeys.map((k) => kv.get<DailyHistoryPoint>(k, "json")),
  );
  return points.filter((p): p is DailyHistoryPoint => p !== null);
}

export async function getAuditLog(kv: KVNamespace): Promise<AuditEvent[]> {
  const existing = await kv.get<AuditEvent[]>(KV_KEYS.auditLog, "json");
  return Array.isArray(existing) ? existing : [];
}

export async function appendAuditEvents(kv: KVNamespace, newEvents: AuditEvent[]): Promise<void> {
  if (newEvents.length === 0) return;
  const existing = await getAuditLog(kv);
  // Store newest first, capped at 200 entries.
  const combined = [...newEvents.slice().reverse(), ...existing].slice(0, AUDIT_LOG_MAX_EVENTS);
  await kv.put(KV_KEYS.auditLog, JSON.stringify(combined));
}

export async function getBindingCache(
  kv: KVNamespace,
  scriptName: string,
): Promise<CachedScriptBindings | null> {
  return kv.get<CachedScriptBindings>(KV_KEYS.bindingCache(scriptName), "json");
}

export async function saveBindingCache(
  kv: KVNamespace,
  scriptName: string,
  cache: CachedScriptBindings,
): Promise<void> {
  await kv.put(KV_KEYS.bindingCache(scriptName), JSON.stringify(cache), {
    expirationTtl: BINDING_CACHE_TTL_SECONDS,
  });
}

export async function getKilledRecord(
  kv: KVNamespace,
  scriptName: string,
): Promise<KilledRecord | null> {
  return kv.get<KilledRecord>(KV_KEYS.killed(scriptName), "json");
}

export async function saveKilledRecord(
  kv: KVNamespace,
  scriptName: string,
  record: KilledRecord,
): Promise<void> {
  await kv.put(KV_KEYS.killed(scriptName), JSON.stringify(record));
}

export async function deleteKilledRecord(kv: KVNamespace, scriptName: string): Promise<void> {
  await kv.delete(KV_KEYS.killed(scriptName));
}

export async function listKilledMap(kv: KVNamespace): Promise<Map<string, KilledRecord>> {
  const keys = await listAllKeys(kv, "KILLED:");
  const result = new Map<string, KilledRecord>();
  const records = await Promise.all(
    keys.map(async (key) => {
      const script = key.slice("KILLED:".length);
      const record = await kv.get<KilledRecord>(key, "json");
      return { script, record };
    }),
  );
  for (const { script, record } of records) {
    if (record) result.set(script, record);
  }
  return result;
}
