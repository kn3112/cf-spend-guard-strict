import { isValidScriptName, normalizeId, type GuardConfig } from "./config";
import { getBindingCache, saveBindingCache } from "./state";
import type {
  NativeSpendPoliciesState,
  NativeSpendPolicy,
  ScriptBindings,
  ScriptInfo,
} from "./types";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
export const CF_FETCH_TIMEOUT_MS = 10_000;
export const BINDING_FETCH_CONCURRENCY = 5;

export const RECOMMENDED_SPEND_POLICY_COMMANDS = {
  durableObjects:
    "cf billing spend-policies create --name 'Durable Objects $0.95 limit' --product-id durable_objects --enabled true --threshold-cents 95 --action usage_block --notification-email <your-email>",
  workers:
    "cf billing spend-policies create --name 'Workers $1.50 limit' --product-id workers --enabled true --threshold-cents 150 --action usage_block --notification-email <your-email>",
} as const;

export class CloudflareApiError extends Error {
  readonly status: number;
  readonly codes: number[];
  readonly path: string;

  constructor(message: string, status: number, codes: number[], path: string) {
    super(message);
    this.name = "CloudflareApiError";
    this.status = status;
    this.codes = codes;
    this.path = path;
  }

  hasCode(code: number): boolean {
    return this.codes.includes(code);
  }
}

interface CfErrorEntry {
  code?: number;
  message?: string;
  extensions?: { code?: number };
}

interface CfEnvelope<T> {
  success?: boolean;
  result?: T;
  errors?: CfErrorEntry[];
}

function extractCodes(errors: CfErrorEntry[] | undefined): number[] {
  if (!Array.isArray(errors)) return [];
  const codes: number[] = [];
  for (const e of errors) {
    if (typeof e.code === "number") codes.push(e.code);
    if (typeof e.extensions?.code === "number") codes.push(e.extensions.code);
  }
  return codes;
}

function requireCfToken(env: Env): string {
  const token = (env.CF_API_TOKEN ?? "").trim();
  if (!token) {
    throw new CloudflareApiError("CF_API_TOKEN secret is not configured", 500, [], "/config");
  }
  return token;
}

export async function cfFetch<T>(
  env: Env,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const token = requireCfToken(env);
  const accountId = (env.CF_ACCOUNT_ID ?? "").trim();
  const url = `${CF_API_BASE}/accounts/${encodeURIComponent(accountId)}${path}`;
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);

  const res = await fetch(url, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(CF_FETCH_TIMEOUT_MS),
  });

  const text = await res.text();
  let json: CfEnvelope<T> | null = null;
  try {
    json = text ? (JSON.parse(text) as CfEnvelope<T>) : null;
  } catch {
    json = null;
  }

  if (!res.ok || json?.success === false) {
    const codes = extractCodes(json?.errors);
    const detail = json?.errors
      ? JSON.stringify(json.errors)
      : text.slice(0, 300) || res.statusText;
    throw new CloudflareApiError(
      `${init.method ?? "GET"} ${path} -> ${res.status} ${detail}`,
      res.status,
      codes,
      path,
    );
  }

  return json?.result as T;
}

interface GraphQLResponse<T> {
  data?: {
    viewer?: {
      accounts?: T[];
    };
  };
  errors?: CfErrorEntry[];
}

export async function graphql<T extends Record<string, unknown>>(
  env: Env,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const token = requireCfToken(env);
  const res = await fetch(`${CF_API_BASE}/graphql`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(CF_FETCH_TIMEOUT_MS),
  });

  const text = await res.text();
  let json: GraphQLResponse<T> | null = null;
  try {
    json = text ? (JSON.parse(text) as GraphQLResponse<T>) : null;
  } catch {
    json = null;
  }

  if (!res.ok) {
    const codes = extractCodes(json?.errors);
    throw new CloudflareApiError(
      `POST /graphql -> ${res.status} ${text.slice(0, 300)}`,
      res.status,
      codes,
      "/graphql",
    );
  }

  if (json?.errors && json.errors.length > 0) {
    const codes = extractCodes(json.errors);
    throw new CloudflareApiError(
      `GraphQL error: ${JSON.stringify(json.errors).slice(0, 400)}`,
      200,
      codes,
      "/graphql",
    );
  }

  const accounts = json?.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw new CloudflareApiError(
      "No Cloudflare account found in GraphQL response (verify CF_ACCOUNT_ID and token permissions)",
      404,
      [],
      "/graphql",
    );
  }

  return accounts[0] as T;
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const safeLimit = Math.max(1, Math.min(limit, items.length || 1));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function run(): Promise<void> {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx] as T, idx);
    }
  }

  await Promise.all(Array.from({ length: safeLimit }, () => run()));
  return results;
}

export interface CfScriptSummary {
  id: string;
  etag?: string;
  has_modules?: boolean;
  migration_tag?: string;
}

export interface CfDoNamespace {
  id: string;
  name?: string;
  script?: string;
  class?: string;
  use_sqlite?: boolean;
}

export interface CfWorkflowSummary {
  name?: string;
  script_name?: string;
}

export interface CfQueueSummary {
  queue_id: string;
  queue_name: string;
  consumers?: Array<{ script?: string; script_name?: string }>;
}

interface CfDeploymentResponse {
  deployments?: Array<{
    versions?: Array<{ version_id: string; percentage: number }>;
  }>;
}

interface CfBindingEntry {
  type?: string;
  id?: string;
  database_id?: string;
  namespace_id?: string;
  bucket_name?: string;
  index_name?: string;
  class_name?: string;
  script_name?: string;
  queue_name?: string;
  workflow_name?: string;
}

interface CfVersionDetail {
  id?: string;
  annotations?: Record<string, string>;
  resources?: {
    bindings?: CfBindingEntry[];
  };
}

interface CfPaginatedEnvelope<T> extends CfEnvelope<T[]> {
  result_info?: {
    page?: number;
    per_page?: number;
    total_pages?: number;
  };
}

export async function cfFetchAllPages<T>(
  env: Env,
  path: string,
  maxPages = 20,
): Promise<T[]> {
  const token = requireCfToken(env);
  const accountId = (env.CF_ACCOUNT_ID ?? "").trim();
  const base = `${CF_API_BASE}/accounts/${encodeURIComponent(accountId)}${path}`;
  const sep = path.includes("?") ? "&" : "?";
  const all: T[] = [];

  for (let page = 1; page <= maxPages; page++) {
    const url = page === 1 ? `${base}${sep}per_page=100` : `${base}${sep}per_page=100&page=${page}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(CF_FETCH_TIMEOUT_MS),
    });
    const text = await res.text();
    let json: CfPaginatedEnvelope<T> | null = null;
    try {
      json = text ? (JSON.parse(text) as CfPaginatedEnvelope<T>) : null;
    } catch {
      json = null;
    }
    if (!res.ok || json?.success === false) {
      const codes = extractCodes(json?.errors);
      const detail = json?.errors
        ? JSON.stringify(json.errors)
        : text.slice(0, 300) || res.statusText;
      throw new CloudflareApiError(`GET ${path} -> ${res.status} ${detail}`, res.status, codes, path);
    }
    if (Array.isArray(json?.result)) {
      all.push(...json.result);
    }
    const totalPages = json?.result_info?.total_pages ?? 1;
    if (page >= totalPages) break;
  }

  return all;
}

export function createEmptyBindings(): ScriptBindings {
  return {
    d1: [],
    kv: [],
    r2: [],
    vectorize: [],
    doOwned: [],
    doExternal: [],
    ai: false,
    queueProducers: [],
    queueConsumers: [],
    workflows: [],
    workflowsOwned: [],
  };
}

function parseBindings(scriptName: string, entries: CfBindingEntry[]): ScriptBindings {
  const d1 = new Set<string>();
  const kv = new Set<string>();
  const r2 = new Set<string>();
  const vectorize = new Set<string>();
  const doOwned = new Set<string>();
  const doExternalMap = new Map<string, { className: string; scriptName: string }>();
  const queueProducers = new Set<string>();
  const workflows = new Set<string>();
  const workflowsOwned = new Set<string>();
  let ai = false;

  for (const b of entries) {
    switch (b.type) {
      case "d1": {
        const id = b.id ?? b.database_id;
        if (id) d1.add(id);
        break;
      }
      case "kv_namespace": {
        const id = b.namespace_id ?? b.id;
        if (id) kv.add(normalizeId(id));
        break;
      }
      case "r2_bucket": {
        if (b.bucket_name) r2.add(b.bucket_name);
        break;
      }
      case "vectorize": {
        if (b.index_name) vectorize.add(b.index_name);
        break;
      }
      case "durable_object_namespace": {
        const className = b.class_name ?? "DurableObject";
        if (!b.script_name || b.script_name === scriptName) {
          doOwned.add(className);
        } else {
          doExternalMap.set(`${b.script_name}:${className}`, {
            className,
            scriptName: b.script_name,
          });
        }
        break;
      }
      case "ai": {
        ai = true;
        break;
      }
      case "queue": {
        if (b.queue_name) queueProducers.add(b.queue_name);
        break;
      }
      case "workflow": {
        if (b.workflow_name) {
          workflows.add(b.workflow_name);
          if (!b.script_name || b.script_name === scriptName) {
            workflowsOwned.add(b.workflow_name);
          }
        }
        break;
      }
      default:
        break;
    }
  }

  return {
    d1: [...d1],
    kv: [...kv],
    r2: [...r2],
    vectorize: [...vectorize],
    doOwned: [...doOwned],
    doExternal: [...doExternalMap.values()],
    ai,
    queueProducers: [...queueProducers],
    queueConsumers: [],
    workflows: [...workflows],
    workflowsOwned: [...workflowsOwned],
  };
}

async function fetchLiveBindings(env: Env, scriptName: string): Promise<ScriptBindings> {
  if (!isValidScriptName(scriptName)) {
    return createEmptyBindings();
  }
  const encoded = encodeURIComponent(scriptName);
  const dep = await cfFetch<CfDeploymentResponse>(env, `/workers/scripts/${encoded}/deployments`);
  const versionIds = (dep?.deployments?.[0]?.versions ?? [])
    .map((v) => v.version_id)
    .filter((id): id is string => Boolean(id));

  if (versionIds.length === 0) {
    return createEmptyBindings();
  }

  const versions = await Promise.all(
    versionIds.map((id) =>
      cfFetch<CfVersionDetail>(
        env,
        `/workers/scripts/${encoded}/versions/${encodeURIComponent(id)}`,
      ),
    ),
  );
  const entries = versions.flatMap((v) => v?.resources?.bindings ?? []);
  return parseBindings(scriptName, entries);
}

export interface ScriptsDiscoveryResult {
  scripts: ScriptInfo[];
  doNamespaces: CfDoNamespace[];
  queues: CfQueueSummary[];
  workflows: CfWorkflowSummary[];
}

export async function listScriptsWithBindings(
  env: Env,
  config: GuardConfig,
): Promise<ScriptsDiscoveryResult> {
  const [scriptsRes, doNamespacesRes, workflowsRes, queuesRes] = await Promise.allSettled([
    cfFetch<CfScriptSummary[]>(env, "/workers/scripts"),
    cfFetchAllPages<CfDoNamespace>(env, "/workers/durable_objects/namespaces"),
    cfFetchAllPages<CfWorkflowSummary>(env, "/workflows"),
    cfFetchAllPages<CfQueueSummary>(env, "/queues"),
  ]);

  if (scriptsRes.status === "rejected") {
    throw scriptsRes.reason;
  }

  const rawScripts = Array.isArray(scriptsRes.value) ? scriptsRes.value : [];
  const doNamespaces =
    doNamespacesRes.status === "fulfilled" && Array.isArray(doNamespacesRes.value)
      ? doNamespacesRes.value
      : [];
  const workflows =
    workflowsRes.status === "fulfilled" && Array.isArray(workflowsRes.value)
      ? workflowsRes.value
      : [];
  const queues =
    queuesRes.status === "fulfilled" && Array.isArray(queuesRes.value) ? queuesRes.value : [];

  const doOwnerScripts = new Set<string>();
  for (const ns of doNamespaces) {
    if (ns.script) doOwnerScripts.add(ns.script);
  }

  const workflowOwnerScripts = new Set<string>();
  for (const wf of workflows) {
    if (wf.script_name) workflowOwnerScripts.add(wf.script_name);
  }

  const consumersByScript = new Map<string, Set<string>>();
  for (const q of queues) {
    for (const c of q.consumers ?? []) {
      const targetScript = c.script ?? c.script_name;
      if (!targetScript) continue;
      const set = consumersByScript.get(targetScript) ?? new Set<string>();
      set.add(q.queue_name);
      consumersByScript.set(targetScript, set);
    }
  }

  const scripts = await mapWithConcurrency(
    rawScripts,
    BINDING_FETCH_CONCURRENCY,
    async (s): Promise<ScriptInfo> => {
      const etag = s.etag ?? "";
      let bindings: ScriptBindings | null = null;

      if (etag) {
        const cached = await getBindingCache(env.GUARD_KV, s.id).catch(() => null);
        if (cached && cached.etag === etag) {
          bindings = cached.bindings;
        }
      }

      if (!bindings) {
        let fetchedOk = false;
        try {
          bindings = await fetchLiveBindings(env, s.id);
          fetchedOk = true;
        } catch (err) {
          console.error(
            JSON.stringify({
              message: "bindings fetch failed",
              script: s.id,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
          bindings = createEmptyBindings();
        }
        // Only cache bindings when fetch succeeded (never poison cache with empty bindings!)
        if (fetchedOk && etag) {
          await saveBindingCache(env.GUARD_KV, s.id, {
            etag,
            bindings,
            cachedAt: new Date().toISOString(),
          }).catch(() => {});
        }
      }

      const consumers = [...(consumersByScript.get(s.id) ?? [])];
      const mergedBindings: ScriptBindings = {
        ...bindings,
        queueConsumers: consumers,
      };

      const hasModules = s.has_modules !== false;
      const ownsDurableObjects =
        Boolean(s.migration_tag) || doOwnerScripts.has(s.id) || mergedBindings.doOwned.length > 0;
      const ownsWorkflows =
        workflowOwnerScripts.has(s.id) || (mergedBindings.workflowsOwned?.length ?? 0) > 0;

      let unstubbableReason: string | null = null;
      if (s.id === config.selfScriptName) {
        unstubbableReason = "Guard Worker itself cannot be stubbed";
      } else if (ownsDurableObjects) {
        unstubbableReason = "Defines Durable Object classes (migrations would break if stubbed)";
      } else if (ownsWorkflows) {
        unstubbableReason = "Defines Cloudflare Workflows (cannot be stubbed safely)";
      } else if (!hasModules) {
        unstubbableReason = "Legacy Service Worker syntax (has_modules=false, cannot upload ES module stub)";
      }

      return {
        name: s.id,
        etag,
        hasModules,
        migrationTag: s.migration_tag,
        bindings: mergedBindings,
        ownsDurableObjects,
        ownsWorkflows,
        unstubbableReason,
      };
    },
  );

  return { scripts, doNamespaces, queues, workflows };
}

interface RawSpendPolicy {
  id?: string;
  name?: string;
  product_id?: string;
  product?: string;
  threshold_cents?: number;
  limit?: number;
  limit_usd?: number;
  action?: string;
  enabled?: boolean;
  status?: string;
  current_state?: {
    status?: string;
    balance_cents?: number | null;
  } | null;
}

export async function getNativeSpendPolicies(env: Env): Promise<NativeSpendPoliciesState> {
  try {
    const raw = await cfFetch<RawSpendPolicy[] | { policies?: RawSpendPolicy[] }>(
      env,
      "/billing/spend-policies",
    );
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.policies) ? raw.policies : [];
    const policies: NativeSpendPolicy[] = list.map((p) => {
      const limitUsd =
        typeof p.threshold_cents === "number"
          ? Number((p.threshold_cents / 100).toFixed(2))
          : typeof p.limit === "number"
            ? p.limit
            : p.limit_usd;
      const balanceUsd =
        typeof p.current_state?.balance_cents === "number"
          ? Number((p.current_state.balance_cents / 100).toFixed(2))
          : p.current_state?.balance_cents === null
            ? null
            : undefined;
      const status =
        p.current_state?.status ?? p.status ?? (p.enabled === false ? "disabled" : "active");

      const policy: NativeSpendPolicy = {
        id: p.id,
        name: p.name,
        product: p.product_id ?? p.product,
        limitUsd,
        status,
      };
      if (p.action !== undefined) policy.action = p.action;
      if (p.enabled !== undefined) policy.enabled = p.enabled;
      if (balanceUsd !== undefined) policy.balanceUsd = balanceUsd;
      return policy;
    });
    return {
      status: "available",
      policies,
      recommendedCommands: { ...RECOMMENDED_SPEND_POLICY_COMMANDS },
    };
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 403) {
      return {
        status: "missing_permission",
        detail: "API token lacks Account Billing: Read permission (optional for Dashboard status).",
        policies: [],
        recommendedCommands: { ...RECOMMENDED_SPEND_POLICY_COMMANDS },
      };
    }
    return {
      status: "error",
      detail: err instanceof Error ? err.message : String(err),
      policies: [],
      recommendedCommands: { ...RECOMMENDED_SPEND_POLICY_COMMANDS },
    };
  }
}
