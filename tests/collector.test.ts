import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import { validateConfig } from "../src/config";
import {
  CloudflareApiError,
  graphql,
  listScriptsWithBindings,
  getNativeSpendPolicies,
} from "../src/cloudflare-api";
import { collectAccountUsage } from "../src/collector";
import { getBillingPeriod } from "../src/config";

function makeTestEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    CF_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    BILLING_DAY: "1",
    BASE_PLAN_USD: "5",
    TOTAL_BUDGET_USD: "6",
    WARN_OVERAGE_USD: "0.50",
    SOFT_KILL_OVERAGE_USD: "0.80",
    HARD_KILL_OVERAGE_USD: "0.95",
    R2_STANDARD_STORAGE_RATE: "0.015",
    GUARD_SCOPE: "",
    ALLOW_ALL_SCOPE: "true",
    SELF_SCRIPT_NAME: "cf-spend-guard",
    DRY_RUN: "false",
    CF_API_TOKEN: "test-cf-token",
    GUARD_API_KEY: "test-guard-key",
    ...overrides,
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("graphql client safety", () => {
  it("throws CloudflareApiError when HTTP status is not ok", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonRes({ errors: [{ message: "Unauthorized" }] }, 401),
    );
    await expect(
      graphql(makeTestEnv(), "query { viewer { accounts { id } } }", {}),
    ).rejects.toThrow(CloudflareApiError);
  });

  it("throws explicitly when accounts array is empty (prevents silent {} on bad CF_ACCOUNT_ID)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonRes({ data: { viewer: { accounts: [] } } }, 200),
    );
    await expect(
      graphql(makeTestEnv(), "query { viewer { accounts { id } } }", {}),
    ).rejects.toThrow(/No Cloudflare account found/i);
  });
});

describe("listScriptsWithBindings and BINDING_CACHE", () => {
  it("caches bindings in KV by script etag, skips /deployments on hit, detects DO/Workflows/Legacy, and joins Queue consumers", async () => {
    const testEnv = makeTestEnv();
    const config = validateConfig(testEnv);
    let deploymentCalls = 0;

    const mockFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url.endsWith("/workers/scripts")) {
        return jsonRes({
          success: true,
          result: [
            { id: "api-worker", etag: "etag-v1", has_modules: true },
            { id: "do-owner", etag: "etag-do1", has_modules: true, migration_tag: "v1" },
            { id: "legacy-sw", etag: "etag-leg", has_modules: false },
          ],
        });
      }
      if (url.endsWith("/workers/durable_objects/namespaces")) {
        return jsonRes({
          success: true,
          result: [{ id: "do-ns-1", name: "ROOM_DO", script: "do-owner", class: "RoomDO", use_sqlite: true }],
        });
      }
      if (url.endsWith("/workflows")) {
        return jsonRes({ success: true, result: [] });
      }
      if (url.endsWith("/queues")) {
        return jsonRes({
          success: true,
          result: [
            {
              queue_id: "q-111",
              queue_name: "jobs-queue",
              consumers: [{ script: "api-worker" }],
            },
          ],
        });
      }
      if (url.includes("/workers/scripts/api-worker/deployments")) {
        deploymentCalls++;
        return jsonRes({
          success: true,
          result: { deployments: [{ versions: [{ version_id: "ver-1", percentage: 100 }] }] },
        });
      }
      if (url.includes("/workers/scripts/api-worker/versions/ver-1")) {
        return jsonRes({
          success: true,
          result: {
            resources: {
              bindings: [
                { type: "d1", id: "db-1" },
                { type: "kv_namespace", namespace_id: "A1B2C3D4-E5F6-1111-2222-333344445555" },
                { type: "durable_object_namespace", class_name: "RoomDO", script_name: "do-owner" },
                { type: "queue", queue_name: "jobs-queue" },
                { type: "ai" },
              ],
            },
          },
        });
      }
      if (url.includes("/deployments")) {
        deploymentCalls++;
        return jsonRes({
          success: true,
          result: { deployments: [{ versions: [{ version_id: "ver-other", percentage: 100 }] }] },
        });
      }
      if (url.includes("/versions/ver-other")) {
        return jsonRes({ success: true, result: { resources: { bindings: [] } } });
      }
      return jsonRes({ success: false, errors: [{ message: `Unexpected URL: ${url}` }] }, 404);
    });

    // First call: populates KV BINDING_CACHE
    const first = await listScriptsWithBindings(testEnv, config);
    expect(deploymentCalls).toBe(3);

    const apiWorker = first.scripts.find((s) => s.name === "api-worker");
    expect(apiWorker?.bindings.d1).toEqual(["db-1"]);
    expect(apiWorker?.bindings.kv).toEqual(["a1b2c3d4e5f611112222333344445555"]);
    expect(apiWorker?.bindings.doExternal).toEqual([{ className: "RoomDO", scriptName: "do-owner" }]);
    expect(apiWorker?.bindings.queueProducers).toEqual(["jobs-queue"]);
    expect(apiWorker?.bindings.queueConsumers).toEqual(["jobs-queue"]);
    expect(apiWorker?.bindings.ai).toBe(true);
    expect(apiWorker?.unstubbableReason).toBeNull();

    const doOwner = first.scripts.find((s) => s.name === "do-owner");
    expect(doOwner?.ownsDurableObjects).toBe(true);
    expect(doOwner?.unstubbableReason).toMatch(/Durable Object/i);

    const legacy = first.scripts.find((s) => s.name === "legacy-sw");
    expect(legacy?.hasModules).toBe(false);
    expect(legacy?.unstubbableReason).toMatch(/Service Worker/i);

    // Second call with unchanged etags: 0 extra /deployments calls!
    const second = await listScriptsWithBindings(testEnv, config);
    expect(deploymentCalls).toBe(3);
    expect(second.scripts.find((s) => s.name === "api-worker")?.bindings.d1).toEqual(["db-1"]);
    expect(mockFetch).toHaveBeenCalled();
  });
});

describe("collectAccountUsage soft-skip resilience", () => {
  it("soft-skips R2 (error 10042) and Billing Spend Policies (403) while collecting active Workers/D1/KV/DO/Pages cleanly", async () => {
    const testEnv = makeTestEnv();
    const config = validateConfig(testEnv);
    const period = getBillingPeriod(new Date("2026-12-16T00:00:00Z"), 1);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        const q = body.query ?? "";
        if (q.includes("workersInvocationsAdaptive")) {
          return jsonRes({
            data: {
              viewer: {
                accounts: [
                  {
                    workers: [{ dimensions: { scriptName: "api-worker" }, sum: { requests: 1200, cpuTimeUs: 500_000 } }],
                    pages: [{ dimensions: { scriptName: "site-pages" }, sum: { requests: 300 }, quantiles: { cpuTimeP50: 12.5 } }],
                    d1Ops: [{ dimensions: { databaseId: "db-1" }, sum: { rowsRead: 1000, rowsWritten: 50 } }],
                    d1Storage: [{ dimensions: { date: "2026-12-16", databaseId: "db-1" }, max: { databaseSizeBytes: 50_000_000 } }],
                    kvOps: [{ dimensions: { namespaceId: "aaaa1111bbbb2222cccc3333dddd4444", actionType: "read" }, sum: { requests: 500 } }],
                    kvStorage: [{ dimensions: { date: "2026-12-16", namespaceId: "aaaa1111-bbbb-2222-cccc-3333dddd4444" }, max: { byteCount: 10_000_000 } }],
                    doInvocations: [{ dimensions: { scriptName: "do-owner" }, sum: { requests: 100, rowsRead: 200, rowsWritten: 10 } }],
                    doPeriodic: [{ dimensions: { scriptName: "do-owner" }, sum: { activeTime: 8_000_000 } }],
                    doStorage: [{ dimensions: { date: "2026-12-16", namespaceId: "do-ns-1" }, max: { storedBytes: 2_000_000 } }],
                  },
                ],
              },
            },
          });
        }
        if (q.includes("r2OperationsAdaptiveGroups")) {
          return jsonRes({
            errors: [{ message: "Please enable R2 through the Cloudflare Dashboard.", extensions: { code: 10042 } }],
            data: null,
          });
        }
        // Other optional addon GraphQL queries return empty account data cleanly
        return jsonRes({ data: { viewer: { accounts: [{}] } } });
      }
      if (url.endsWith("/workers/scripts")) {
        return jsonRes({ success: true, result: [{ id: "api-worker", etag: "e1", has_modules: true }] });
      }
      if (url.includes("/deployments")) {
        return jsonRes({ success: true, result: { deployments: [{ versions: [] }] } });
      }
      if (url.endsWith("/d1/database")) {
        return jsonRes({ success: true, result: [{ uuid: "db-1", name: "app-db" }] });
      }
      if (url.endsWith("/storage/kv/namespaces")) {
        return jsonRes({ success: true, result: [{ id: "aaaa1111bbbb2222cccc3333dddd4444", title: "cache-kv" }] });
      }
      if (url.endsWith("/workers/durable_objects/namespaces")) {
        return jsonRes({
          success: true,
          result: [{ id: "do-ns-1", name: "ROOM", script: "do-owner", class: "Room", use_sqlite: true }],
        });
      }
      if (url.includes("/billing/spend-policies")) {
        return jsonRes({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403);
      }
      if (url.includes("/workers/observability/usage")) {
        return jsonRes({
          success: true,
          result: { ingestedBytes: 2_000_000_000, services: [{ service: "api-worker", bytes: 2_000_000_000 }] },
        });
      }
      if (url.endsWith("/queues") || url.endsWith("/workflows") || url.endsWith("/vectorize/v2/indexes")) {
        return jsonRes({ success: true, result: [] });
      }
      return jsonRes({ success: true, result: [] });
    });

    const collected = await collectAccountUsage(testEnv, config, period);
    expect(collected.raw.workers.get("api-worker")?.requests).toBe(1200);
    expect(collected.raw.pages.get("site-pages")?.cpuTimeP50Ms).toBe(12.5);
    expect(collected.raw.d1Names.get("db-1")).toBe("app-db");
    expect(collected.raw.kvNames.get("aaaa1111bbbb2222cccc3333dddd4444")).toBe("cache-kv");
    expect(collected.raw.kvDailyStorage.get("aaaa1111bbbb2222cccc3333dddd4444")?.[0]?.bytes).toBe(10_000_000);
    expect(collected.raw.serviceStatuses.get("r2")?.status).toBe("inactive");
    expect(collected.nativeSpendPolicies.status).toBe("missing_permission");
    expect(collected.nativeSpendPolicies.recommendedCommands.durableObjects).toContain("0.95");
    expect(collected.nativeSpendPolicies.recommendedCommands.workers).toContain("1.50");
  });

  it("returns available native spend policies when Billing: Read is present", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonRes({
        success: true,
        result: [{ id: "sp-1", name: "DO Guard", product: "durable_objects", limit: 0.95, status: "active" }],
      }),
    );
    const policies = await getNativeSpendPolicies(makeTestEnv());
    expect(policies.status).toBe("available");
    expect(policies.policies).toHaveLength(1);
    expect(policies.policies[0]?.limitUsd).toBe(0.95);
  });
});
