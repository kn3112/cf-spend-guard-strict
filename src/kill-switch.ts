import {
  cfFetch,
  mapWithConcurrency,
  BINDING_FETCH_CONCURRENCY,
  type CfDoNamespace,
  type CfScriptSummary,
  type CfWorkflowSummary,
} from "./cloudflare-api";
import { isValidScriptName, type GuardConfig } from "./config";
import {
  deleteKilledRecord,
  getKilledRecord,
  listKilledMap,
  saveKilledRecord,
} from "./state";
import type { ActionRecord, KilledRecord, ScriptInfo, VersionAllocation } from "./types";

export const STUB_TAG = "cf-spend-guard-stub";

export const STUB_MODULE_SOURCE = `export default {
  fetch() {
    return new Response("Service temporarily paused: Cloudflare spend limit reached", {
      status: 503,
      headers: {
        "Retry-After": "3600",
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
      },
    });
  },
  queue(batch) {
    batch.retryAll({ delaySeconds: 43200 });
  },
  scheduled() {},
  tail() {},
  email(message) {
    message.setReject("Service temporarily paused: Cloudflare spend limit reached");
  },
};`;

interface DeploymentEnvelope {
  deployments?: Array<{
    versions?: VersionAllocation[];
  }>;
}

interface VersionEnvelope {
  id?: string;
  annotations?: Record<string, string>;
  resources?: {
    bindings?: Array<{
      type?: string;
      script_name?: string;
    }>;
  };
}

interface LiveDeploymentInspection {
  versions: VersionAllocation[];
  isStub: boolean;
  ownsLocalDurableObject: boolean;
}

async function inspectLiveDeployment(
  env: Env,
  scriptName: string,
  knownStubVersionId?: string,
): Promise<LiveDeploymentInspection> {
  const encoded = encodeURIComponent(scriptName);
  const dep = await cfFetch<DeploymentEnvelope>(env, `/workers/scripts/${encoded}/deployments`);
  const versions = (dep?.deployments?.[0]?.versions ?? []).filter(
    (v): v is VersionAllocation => Boolean(v && v.version_id),
  );
  if (versions.length === 0) {
    return { versions: [], isStub: false, ownsLocalDurableObject: false };
  }

  if (
    knownStubVersionId &&
    versions.length === 1 &&
    versions[0]?.version_id === knownStubVersionId
  ) {
    return { versions, isStub: true, ownsLocalDurableObject: false };
  }

  const versionDetails = await Promise.all(
    versions.map((v) =>
      cfFetch<VersionEnvelope>(
        env,
        `/workers/scripts/${encoded}/versions/${encodeURIComponent(v.version_id)}`,
      ).catch(() => null),
    ),
  );

  const isStub =
    versionDetails.length > 0 &&
    versionDetails.every((detail) => detail?.annotations?.["workers/tag"] === STUB_TAG);

  const ownsLocalDurableObject = versionDetails.some((detail) =>
    (detail?.resources?.bindings ?? []).some(
      (b) => b.type === "durable_object_namespace" && (!b.script_name || b.script_name === scriptName),
    ),
  );

  return { versions, isStub, ownsLocalDurableObject };
}

async function resolveUnstubbableReason(
  env: Env,
  config: GuardConfig,
  scriptName: string,
  scriptInfo?: ScriptInfo,
): Promise<string | null> {
  if (scriptName === config.selfScriptName) {
    return "Guard Worker itself cannot be stubbed";
  }
  if (scriptInfo) {
    return scriptInfo.unstubbableReason;
  }

  // Fallback inspection when killScript is invoked directly (e.g. POST /api/kill)
  const [scriptsRes, doRes, wfRes] = await Promise.allSettled([
    cfFetch<CfScriptSummary[]>(env, "/workers/scripts"),
    cfFetch<CfDoNamespace[]>(env, "/workers/durable_objects/namespaces"),
    cfFetch<CfWorkflowSummary[]>(env, "/workflows"),
  ]);

  if (scriptsRes.status === "fulfilled" && Array.isArray(scriptsRes.value)) {
    const found = scriptsRes.value.find((s) => s.id === scriptName);
    if (found) {
      if (found.migration_tag) {
        return "Defines Durable Object classes (migration_tag present; cannot stub)";
      }
      if (found.has_modules === false) {
        return "Legacy Service Worker syntax (has_modules=false; cannot stub)";
      }
    }
  }
  if (doRes.status === "fulfilled" && Array.isArray(doRes.value)) {
    if (doRes.value.some((ns) => ns.script === scriptName)) {
      return "Defines Durable Object classes (found in DO namespaces; cannot stub)";
    }
  }
  if (wfRes.status === "fulfilled" && Array.isArray(wfRes.value)) {
    if (wfRes.value.some((wf) => wf.script_name === scriptName)) {
      return "Defines Cloudflare Workflows (cannot stub safely)";
    }
  }
  return null;
}

async function deployVersions(
  env: Env,
  scriptName: string,
  versions: VersionAllocation[],
  message: string,
): Promise<void> {
  const encoded = encodeURIComponent(scriptName);
  await cfFetch<unknown>(env, `/workers/scripts/${encoded}/deployments?force=true`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      strategy: "percentage",
      versions: versions.map((v) => ({
        version_id: v.version_id,
        percentage: v.percentage,
      })),
      annotations: { "workers/message": message.slice(0, 120) },
    }),
  });
}

async function uploadStubVersion(env: Env, scriptName: string, reason: string): Promise<string> {
  const encoded = encodeURIComponent(scriptName);
  const metadata = {
    main_module: "index.js",
    compatibility_date: "2026-12-16",
    bindings: [],
    annotations: {
      "workers/tag": STUB_TAG,
      "workers/message": `cf-spend-guard stub: ${reason}`.slice(0, 120),
    },
  };
  const form = new FormData();
  form.append(
    "metadata",
    new Blob([JSON.stringify(metadata)], { type: "application/json" }),
  );
  form.append(
    "index.js",
    new Blob([STUB_MODULE_SOURCE], { type: "application/javascript+module" }),
    "index.js",
  );

  const created = await cfFetch<{ id?: string }>(env, `/workers/scripts/${encoded}/versions`, {
    method: "POST",
    body: form,
  });
  if (!created?.id) {
    throw new Error(`${scriptName}: Cloudflare versions API did not return a version id`);
  }
  return created.id;
}

export interface KillScriptOptions {
  scriptInfo?: ScriptInfo;
  stage?: KilledRecord["stage"];
}

export async function killScript(
  env: Env,
  config: GuardConfig,
  scriptName: string,
  reason: string,
  options: KillScriptOptions = {},
): Promise<ActionRecord> {
  if (!isValidScriptName(scriptName)) {
    throw new Error(`Invalid Worker script name: "${scriptName}"`);
  }

  const unstubbableReason = await resolveUnstubbableReason(
    env,
    config,
    scriptName,
    options.scriptInfo,
  );
  if (unstubbableReason) {
    return {
      script: scriptName,
      action: "unstubbable",
      reason,
      detail: unstubbableReason,
    };
  }

  const saved = await getKilledRecord(env.GUARD_KV, scriptName);
  const live = await inspectLiveDeployment(env, scriptName, saved?.stubVersionId);

  if (live.ownsLocalDurableObject) {
    return {
      script: scriptName,
      action: "unstubbable",
      reason,
      detail: "Live deployment defines local Durable Object binding (cannot stub)",
    };
  }

  if (saved && saved.status === "killed" && live.isStub) {
    return {
      script: scriptName,
      action: "skipped",
      reason,
      detail: "already killed",
      stubVersionId: saved.stubVersionId,
    };
  }

  // Never overwrite saved.previous with a stub version!
  if (!saved && live.isStub) {
    return {
      script: scriptName,
      action: "error",
      reason,
      detail: "live_version_is_already_stub: refusing to overwrite restore point with stub",
    };
  }

  // Previous pending/failed attempt actually landed live -> finalize as killed.
  if (saved && (saved.status === "pending" || saved.status === "failed") && live.isStub) {
    const finalized: KilledRecord = {
      ...saved,
      status: "killed",
      updatedAt: new Date().toISOString(),
      lastError: undefined,
    };
    await saveKilledRecord(env.GUARD_KV, scriptName, finalized);
    return {
      script: scriptName,
      action: "killed",
      reason,
      stubVersionId: finalized.stubVersionId,
    };
  }

  if (live.versions.length === 0 && !saved?.previous?.length) {
    return {
      script: scriptName,
      action: "error",
      reason,
      detail: `${scriptName}: no live deployment found to save as restore point`,
    };
  }

  const nowIso = new Date().toISOString();
  const isRekill = Boolean(saved && saved.status === "killed" && !live.isStub);
  const previous = saved?.previous?.length ? saved.previous : live.versions;
  const redeployedVersion = isRekill ? live.versions : saved?.redeployedVersion;
  const redeployedAt = isRekill ? nowIso : saved?.redeployedAt;

  let stubVersionId: string;
  try {
    stubVersionId = await uploadStubVersion(env, scriptName, reason);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      script: scriptName,
      action: "error",
      reason,
      detail: `stub upload failed: ${errMsg}`,
    };
  }

  // Save status="pending" BEFORE deploying so a partial failure never loses `previous`.
  const pendingRecord: KilledRecord = {
    status: "pending",
    previous,
    stubVersionId,
    redeployedVersion,
    redeployedAt,
    killedAt: saved?.killedAt ?? nowIso,
    updatedAt: nowIso,
    reason,
    stage: isRekill ? "rekill" : (options.stage ?? saved?.stage ?? "manual"),
  };
  await saveKilledRecord(env.GUARD_KV, scriptName, pendingRecord);

  try {
    await deployVersions(
      env,
      scriptName,
      [{ version_id: stubVersionId, percentage: 100 }],
      isRekill ? "cf-spend-guard re-kill" : "cf-spend-guard kill",
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const failedRecord: KilledRecord = {
      ...pendingRecord,
      status: "failed",
      updatedAt: new Date().toISOString(),
      lastError: errMsg.slice(0, 500),
    };
    await saveKilledRecord(env.GUARD_KV, scriptName, failedRecord);
    return {
      script: scriptName,
      action: "error",
      reason,
      detail: `deploy failed (marked failed for retry): ${errMsg}`,
    };
  }

  const killedRecord: KilledRecord = {
    ...pendingRecord,
    status: "killed",
    updatedAt: new Date().toISOString(),
  };
  await saveKilledRecord(env.GUARD_KV, scriptName, killedRecord);

  return {
    script: scriptName,
    action: isRekill ? "rekilled" : "killed",
    reason,
    stubVersionId,
  };
}

export interface RestoreOptions {
  target?: "previous" | "redeployed";
}

export interface RestoreResult {
  script: string;
  restored: boolean;
  target?: "previous" | "redeployed";
  versions?: VersionAllocation[];
  skipped?: string;
  error?: string;
}

export async function restoreScript(
  env: Env,
  scriptName: string,
  options: RestoreOptions = {},
): Promise<RestoreResult> {
  if (!isValidScriptName(scriptName)) {
    return { script: scriptName, restored: false, error: `Invalid script name: "${scriptName}"` };
  }
  const saved = await getKilledRecord(env.GUARD_KV, scriptName);
  if (!saved) {
    return { script: scriptName, restored: false, skipped: "not killed" };
  }

  const target = options.target ?? "previous";
  const versions = target === "redeployed" ? saved.redeployedVersion : saved.previous;
  if (!versions || versions.length === 0) {
    return {
      script: scriptName,
      restored: false,
      target,
      error:
        target === "redeployed"
          ? "no_redeployed_version_saved"
          : "no_previous_version_saved",
    };
  }

  try {
    await deployVersions(env, scriptName, versions, `cf-spend-guard restore (${target})`);
    await deleteKilledRecord(env.GUARD_KV, scriptName);
    return {
      script: scriptName,
      restored: true,
      target,
      versions,
    };
  } catch (err) {
    return {
      script: scriptName,
      restored: false,
      target,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function restoreMany(
  env: Env,
  scriptNames: readonly string[],
  options: RestoreOptions = {},
): Promise<RestoreResult[]> {
  const settled = await Promise.allSettled(
    scriptNames.map((name) => restoreScript(env, name, options)),
  );
  return settled.map((entry, idx) => {
    const script = scriptNames[idx] ?? "unknown";
    if (entry.status === "fulfilled") {
      return entry.value;
    }
    return {
      script,
      restored: false,
      error: entry.reason instanceof Error ? entry.reason.message : String(entry.reason),
    };
  });
}

export async function forgetScript(
  env: Env,
  scriptName: string,
): Promise<{ script: string; forgotten: boolean; existed: boolean }> {
  if (!isValidScriptName(scriptName)) {
    throw new Error(`Invalid Worker script name: "${scriptName}"`);
  }
  const existing = await getKilledRecord(env.GUARD_KV, scriptName);
  if (!existing) {
    return { script: scriptName, forgotten: false, existed: false };
  }
  await deleteKilledRecord(env.GUARD_KV, scriptName);
  return { script: scriptName, forgotten: true, existed: true };
}

export async function listKilledRecords(kv: KVNamespace): Promise<Map<string, KilledRecord>> {
  return listKilledMap(kv);
}

export interface RedeployDrift {
  script: string;
  record: KilledRecord;
  liveVersions: VersionAllocation[];
}

export async function detectRedeployedDrifts(
  env: Env,
  killedMap: Map<string, KilledRecord>,
): Promise<RedeployDrift[]> {
  const entries = [...killedMap.entries()].filter(([, rec]) => rec.status === "killed");
  if (entries.length === 0) return [];

  const checked = await mapWithConcurrency(
    entries,
    BINDING_FETCH_CONCURRENCY,
    async ([script, record]): Promise<RedeployDrift | null> => {
      try {
        const live = await inspectLiveDeployment(env, script, record.stubVersionId);
        if (live.isStub || live.versions.length === 0) {
          return null;
        }
        const nowIso = new Date().toISOString();
        const updated: KilledRecord = {
          ...record,
          redeployedVersion: live.versions,
          redeployedAt: nowIso,
          updatedAt: nowIso,
        };
        await saveKilledRecord(env.GUARD_KV, script, updated);
        killedMap.set(script, updated);
        return { script, record: updated, liveVersions: live.versions };
      } catch (err) {
        console.error(
          JSON.stringify({
            message: "redeploy drift check failed",
            script,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        return null;
      }
    },
  );

  return checked.filter((item): item is RedeployDrift => item !== null);
}
