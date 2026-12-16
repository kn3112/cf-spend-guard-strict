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
      const pathname = new URL(url).pathname;

      if (pathname.endsWith("/workers/scripts")) {
        return jsonRes({
          success: true,
          result: [
            { id: "api-worker", etag: "etag-v1", has_modules: true },
            { id: "do-owner", etag: "etag-do1", has_modules: true, migration_tag: "v1" },
            { id: "legacy-sw", etag: "etag-leg", has_modules: false },
          ],
        });
      }
      if (pathname.endsWith("/workers/durable_objects/namespaces")) {
        return jsonRes({
          success: true,
          result: [{ id: "do-ns-1", name: "ROOM_DO", script: "do-owner", class: "RoomDO", use_sqlite: true }],
        });
      }
      if (pathname.endsWith("/workflows")) {
        return jsonRes({ success: true, result: [] });
      }
      if (pathname.endsWith("/queues")) {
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
      if (pathname.includes("/workers/scripts/api-worker/deployments")) {
        deploymentCalls++;
        return jsonRes({
          success: true,
          result: { deployments: [{ versions: [{ version_id: "ver-1", percentage: 100 }] }] },
        });
      }
      if (pathname.includes("/workers/scripts/api-worker/versions/ver-1")) {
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
      if (pathname.includes("/deployments")) {
        deploymentCalls++;
        return jsonRes({
          success: true,
          result: { deployments: [{ versions: [{ version_id: "ver-other", percentage: 100 }] }] },
        });
      }
      if (pathname.includes("/versions/ver-other")) {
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
      const pathname = new URL(url).pathname;

      if (pathname.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        const q = body.query ?? "";
        if (q.includes("workersInvocationsAdaptive")) {
          // Verify fixed live Cloudflare GraphQL schema: no rowsRead on durableObjectsInvocationsAdaptiveGroups,
          // namespaceId on durableObjectsPeriodicGroups, durableObjectsSqlStorageGroups for SQLite storage.
          const doInvBlock = q.slice(q.indexOf("doInvocations:"), q.indexOf("doPeriodic:"));
          const doPerBlock = q.slice(q.indexOf("doPeriodic:"), q.indexOf("doSqlStorage:"));
          expect(doInvBlock).not.toContain("rowsRead");
          expect(doInvBlock).not.toContain("rowsWritten");
          expect(doPerBlock).toContain("namespaceId");
          expect(doPerBlock).not.toContain("scriptName");
          expect(q).toContain("durableObjectsSqlStorageGroups");
          expect(q).toContain("namespaceIds");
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
                    doInvocations: [{ dimensions: { scriptName: "do-owner", namespaceId: "do-ns-1" }, sum: { requests: 100 } }],
                    doPeriodic: [
                      {
                        dimensions: { namespaceId: "do-ns-1" },
                        sum: {
                          activeTime: 8_000_000,
                          rowsRead: 200,
                          rowsWritten: 10,
                          storageReadUnits: 0,
                          storageWriteUnits: 0,
                          storageDeletes: 0,
                        },
                      },
                    ],
                    doSqlStorage: [{ dimensions: { date: "2026-12-16", namespaceId: "do-ns-1" }, max: { storedBytes: 2_000_000 } }],
                    doKvStorage: [],
                  },
                ],
              },
            },
          });
        }
        if (q.includes("queueMessageOperationsAdaptiveGroups")) {
          expect(q).toContain("queueId");
          expect(q).not.toContain("queueID");
          return jsonRes({ data: { viewer: { accounts: [{ queues: [] }] } } });
        }
        if (q.includes("workflowsAdaptiveGroups")) {
          expect(q).toContain("stepCount");
          return jsonRes({ data: { viewer: { accounts: [{ workflows: [] }] } } });
        }
        if (q.includes("vectorize")) {
          expect(q).toContain("vectorizeV2QueriesAdaptiveGroups");
          return jsonRes({ data: { viewer: { accounts: [{ vectorize: [] }] } } });
        }
        if (q.includes("Builds")) {
          expect(q).toContain("workersBuildsBuildMinutesAdaptiveGroups");
          expect(q).toContain("buildMinutes");
          return jsonRes({ data: { viewer: { accounts: [{ builds: [{ sum: { buildMinutes: 15.5 } }] }] } } });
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
      if (pathname.endsWith("/workers/scripts")) {
        return jsonRes({ success: true, result: [{ id: "api-worker", etag: "e1", has_modules: true }] });
      }
      if (pathname.includes("/deployments")) {
        return jsonRes({ success: true, result: { deployments: [{ versions: [] }] } });
      }
      if (pathname.endsWith("/d1/database")) {
        return jsonRes({ success: true, result: [{ uuid: "db-1", name: "app-db" }] });
      }
      if (pathname.endsWith("/storage/kv/namespaces")) {
        return jsonRes({ success: true, result: [{ id: "aaaa1111bbbb2222cccc3333dddd4444", title: "cache-kv" }] });
      }
      if (pathname.endsWith("/workers/durable_objects/namespaces")) {
        return jsonRes({
          success: true,
          result: [{ id: "do-ns-1", name: "ROOM", script: "do-owner", class: "Room", use_sqlite: true }],
        });
      }
      if (pathname.includes("/billing/spend-policies")) {
        return jsonRes({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403);
      }
      if (pathname.includes("/workers/observability/usage")) {
        const parsedUrl = new URL(url);
        expect(parsedUrl.searchParams.get("from")).toMatch(/^\d+$/);
        expect(parsedUrl.searchParams.get("to")).toMatch(/^\d+$/);
        return jsonRes({
          success: true,
          result: {
            events: 500,
            breakdown: [
              { bin: "2026-12-16 00:00:00", dataset: "cloudflare-workers", service: "api-worker", count: 300, eventSize: 1_200_000_000 },
              { bin: "2026-12-16 00:00:00", dataset: "otel", service: "api-worker", count: 200, eventSize: 800_000_000 },
            ],
          },
        });
      }
      if (pathname.endsWith("/queues") || pathname.endsWith("/workflows") || pathname.endsWith("/vectorize/v2/indexes")) {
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
    expect(collected.raw.doOps.get("do-owner")?.requests).toBe(100);
    expect(collected.raw.doOps.get("do-owner")?.activeTimeUs).toBe(8_000_000);
    expect(collected.raw.doOps.get("do-owner")?.sqliteRowsRead).toBe(200);
    expect(collected.raw.doOps.get("do-owner")?.sqliteRowsWritten).toBe(10);
    expect(collected.raw.doSqliteDailyStorage.get("dons1")?.[0]?.bytes).toBe(2_000_000);
    expect(collected.raw.buildsMinutes).toBeCloseTo(15.5, 4);
    expect(collected.raw.observabilityIngestedGB).toBeCloseTo(2, 6);
    expect(collected.raw.observabilityByService.get("api-worker")).toBe(2_000_000_000);
    expect(collected.raw.serviceStatuses.get("r2")?.status).toBe("inactive");
    expect(collected.nativeSpendPolicies.status).toBe("missing_permission");
    expect(collected.nativeSpendPolicies.recommendedCommands.durableObjects).toContain(
      "--product-id durable_objects",
    );
    expect(collected.nativeSpendPolicies.recommendedCommands.durableObjects).toContain(
      "--threshold-cents 95",
    );
    expect(collected.nativeSpendPolicies.recommendedCommands.durableObjects).toContain(
      "--action usage_block",
    );
    expect(collected.nativeSpendPolicies.recommendedCommands.workers).toContain(
      "--product-id workers",
    );
    expect(collected.nativeSpendPolicies.recommendedCommands.workers).toContain(
      "--threshold-cents 150",
    );
    expect(collected.nativeSpendPolicies.recommendedCommands.workers).toContain(
      "--action usage_block",
    );
  });

  it("parses official Nov 2026 /billing/spend-policies schema (product_id, threshold_cents, action, enabled, current_state)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonRes({
        success: true,
        result: [
          {
            id: "6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d",
            account_id: 1234567,
            name: "Durable Objects $0.95 limit",
            product_id: "durable_objects",
            enabled: true,
            threshold_cents: 95,
            action: "usage_block",
            notification_email: "ops@example.com",
            version: 1,
            current_state: {
              status: "below_limit",
              balance_cents: 12,
              billing_period_start: "2026-12-16T00:00:00Z",
              billing_period_end: "2027-01-16T00:00:00Z",
              evaluated_at: "2026-12-16T13:00:00Z",
              enforcement: null,
            },
          },
          {
            id: "sp-disabled",
            account_id: 1234567,
            name: "Workers alert",
            product_id: "workers",
            enabled: false,
            threshold_cents: 150,
            action: "notification",
            notification_email: "",
            version: 2,
          },
        ],
      }),
    );
    const policies = await getNativeSpendPolicies(makeTestEnv());
    expect(policies.status).toBe("available");
    expect(policies.policies).toHaveLength(2);
    expect(policies.policies[0]).toMatchObject({
      id: "6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d",
      name: "Durable Objects $0.95 limit",
      product: "durable_objects",
      limitUsd: 0.95,
      action: "usage_block",
      enabled: true,
      status: "below_limit",
      balanceUsd: 0.12,
    });
    expect(policies.policies[1]).toMatchObject({
      id: "sp-disabled",
      product: "workers",
      limitUsd: 1.5,
      action: "notification",
      enabled: false,
      status: "disabled",
    });
  });

  it("keeps backwards compatibility for legacy spend-policy fields (product, limit, status)", async () => {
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
    expect(policies.policies[0]?.product).toBe("durable_objects");
    expect(policies.policies[0]?.status).toBe("active");
  });

  it("C3: does NOT poison BINDING_CACHE with empty bindings when fetchLiveBindings fails transiently", async () => {
    const testEnv = makeTestEnv();
    const config = validateConfig(testEnv);
    let attempt = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/workers/scripts")) {
        return jsonRes({ success: true, result: [{ id: "flaky-bind", etag: "etag-stable", has_modules: true }] });
      }
      if (url.includes("/deployments")) {
        attempt++;
        if (attempt === 1) return jsonRes({ success: false, errors: [{ message: "502" }] }, 502);
        return jsonRes({ success: true, result: { deployments: [{ versions: [{ version_id: "v1", percentage: 100 }] }] } });
      }
      if (url.includes("/versions/v1")) {
        return jsonRes({ success: true, result: { resources: { bindings: [{ type: "d1", id: "db-real" }] } } });
      }
      return jsonRes({ success: true, result: [] });
    });

    vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await listScriptsWithBindings(testEnv, config);
    expect(first.scripts[0]?.bindings.d1).toEqual([]);

    // Second call with SAME etag must retry and recover the real D1 binding (not serve poisoned cache!)
    const second = await listScriptsWithBindings(testEnv, config);
    expect(second.scripts[0]?.bindings.d1).toEqual(["db-real"]);
  });

  it("C2 & I5 & I9: preserves multi-namespace DO storage separately, paginates /workflows, and sums observability per-service bytes", async () => {
    const testEnv = makeTestEnv();
    const config = validateConfig(testEnv);
    const period = getBillingPeriod(new Date("2026-12-16T00:00:00Z"), 1);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        if (body.query?.includes("workersInvocationsAdaptive")) {
          return jsonRes({
            data: {
              viewer: {
                accounts: [
                  {
                    workers: [],
                    pages: [],
                    d1Ops: [],
                    d1Storage: [],
                    kvOps: [],
                    kvStorage: [],
                    doInvocations: [],
                    doPeriodic: [],
                    doSqlStorage: [
                      // Two separate DO namespaces owned by SAME script, hyphenated UUIDs!
                      { dimensions: { date: "2026-12-16", namespaceId: "11111111-1111-1111-1111-111111111111" }, max: { storedBytes: 4e9 } },
                      { dimensions: { date: "2026-12-16", namespaceId: "22222222-2222-2222-2222-222222222222" }, max: { storedBytes: 4e9 } },
                    ],
                    doKvStorage: [
                      { dimensions: { date: "2026-12-16", namespaceIds: ["33333333-3333-3333-3333-333333333333"] }, max: { storedBytes: 500_000 } },
                    ],
                  },
                ],
              },
            },
          });
        }
        return jsonRes({ data: { viewer: { accounts: [{}] } } });
      }
      if (url.endsWith("/workers/scripts")) {
        return jsonRes({
          success: true,
          result: [
            { id: "multi-do", etag: "e-do", has_modules: true, migration_tag: "v1" },
            { id: "wf-page2-owner", etag: "e-wf", has_modules: true },
          ],
        });
      }
      if (url.includes("/workers/durable_objects/namespaces")) {
        return jsonRes({
          success: true,
          result: [
            { id: "11111111111111111111111111111111", name: "ROOM", script: "multi-do", class: "RoomDO", use_sqlite: true },
            { id: "22222222222222222222222222222222", name: "SESS", script: "multi-do", class: "SessionDO", use_sqlite: true },
          ],
        });
      }
      if (url.includes("/workflows")) {
        if (url.includes("page=2")) {
          return jsonRes({
            success: true,
            result: [{ name: "wf2", script_name: "wf-page2-owner" }],
            result_info: { page: 2, total_pages: 2 },
          });
        }
        return jsonRes({
          success: true,
          result: [{ name: "wf1", script_name: "other" }],
          result_info: { page: 1, total_pages: 2 },
        });
      }
      if (url.includes("/workers/observability/usage")) {
        // Omitting top-level ingestedBytes, providing per-service array only
        return jsonRes({
          success: true,
          result: { services: [{ service: "multi-do", bytes: 60e9 }] },
        });
      }
      if (url.includes("/deployments")) {
        return jsonRes({ success: true, result: { deployments: [{ versions: [] }] } });
      }
      return jsonRes({ success: true, result: [] });
    });

    const collected = await collectAccountUsage(testEnv, config, period);
    // Both DO namespaces kept distinct (not collapsed to single key!)
    expect(collected.raw.doSqliteDailyStorage.size).toBe(2);
    // Page 2 workflow owner detected!
    expect(collected.scripts.find((s) => s.name === "wf-page2-owner")?.ownsWorkflows).toBe(true);
    // Observability fallback summed per-service bytes (60 GB)
    expect(collected.raw.observabilityIngestedGB).toBeCloseTo(60, 6);
  });

  it("collects per-date breakdowns, Worker max/P99 CPU (µs), and daily Observability bins", async () => {
    const testEnv = makeTestEnv();
    const config = validateConfig(testEnv);
    const period = getBillingPeriod(new Date("2026-12-16T12:00:00Z"), 1);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        if (body.query?.includes("workersInvocationsAdaptive")) {
          expect(body.query).toContain("max { cpuTime }");
          expect(body.query).toContain("cpuTimeP99");
          return jsonRes({
            data: {
              viewer: {
                accounts: [
                  {
                    workers: [
                      {
                        dimensions: { date: "2026-12-09", scriptName: "heavy-app" },
                        sum: { requests: 115, cpuTimeUs: 3_983_038 },
                        max: { cpuTime: 599_552 },
                        quantiles: { cpuTimeP99: 492_734 },
                      },
                      {
                        dimensions: { date: "2026-12-16", scriptName: "heavy-app" },
                        sum: { requests: 50, cpuTimeUs: 100_000 },
                        max: { cpuTime: 6_500 },
                        quantiles: { cpuTimeP99: 5_000 },
                      },
                    ],
                    pages: [
                      {
                        dimensions: { date: "2026-12-16", scriptName: "site-pages" },
                        sum: { requests: 2_500 },
                        quantiles: { cpuTimeP50: 3 },
                      },
                    ],
                    d1Ops: [
                      {
                        dimensions: { date: "2026-12-07", databaseId: "db-1" },
                        sum: { rowsRead: 4_185_217, rowsWritten: 1_200 },
                      },
                      {
                        dimensions: { date: "2026-12-16", databaseId: "db-1" },
                        sum: { rowsRead: 250_000, rowsWritten: 193_542 },
                      },
                    ],
                    d1Storage: [],
                    kvOps: [
                      {
                        dimensions: { date: "2026-12-16", namespaceId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", actionType: "write" },
                        sum: { requests: 420 },
                      },
                    ],
                    kvStorage: [],
                    doInvocations: [
                      {
                        dimensions: { date: "2026-12-16", scriptName: "do-app", namespaceId: "11111111-1111-1111-1111-111111111111" },
                        sum: { requests: 900 },
                      },
                    ],
                    doPeriodic: [
                      {
                        dimensions: { date: "2026-12-16", namespaceId: "11111111-1111-1111-1111-111111111111" },
                        sum: { activeTime: 8_000_000, rowsRead: 12_000, rowsWritten: 800, storageReadUnits: 0, storageWriteUnits: 0, storageDeletes: 0 },
                      },
                    ],
                    doSqlStorage: [],
                    doKvStorage: [],
                  },
                ],
              },
            },
          });
        }
        return jsonRes({ data: { viewer: { accounts: [{}] } } });
      }
      if (url.includes("/workers/observability/usage")) {
        return jsonRes({
          success: true,
          result: {
            events: 500,
            breakdown: [
              { bin: "2026-12-15 00:00:00", service: "heavy-app", count: 200, eventSize: 120_000_000 },
              { bin: "2026-12-16 00:00:00", service: "heavy-app", count: 300, eventSize: 250_000_000 },
            ],
          },
        });
      }
      if (url.endsWith("/workers/scripts")) {
        return jsonRes({ success: true, result: [] });
      }
      return jsonRes({ success: true, result: [] });
    });

    const collected = await collectAccountUsage(testEnv, config, period);
    expect(collected.raw.workers.get("heavy-app")?.requests).toBe(165);
    expect(collected.raw.workers.get("heavy-app")?.maxCpuUs).toBe(599_552);
    expect(collected.raw.workers.get("heavy-app")?.p99CpuUs).toBe(492_734);
    expect(collected.raw.daily.workersRequests.get("2026-12-16")).toBe(50);
    expect(collected.raw.daily.workersMaxCpuUs.get("2026-12-09")?.maxCpuUs).toBe(599_552);
    expect(collected.raw.daily.pagesRequests.get("2026-12-16")).toBe(2_500);
    expect(collected.raw.daily.d1.get("2026-12-07")?.rowsRead).toBe(4_185_217);
    expect(collected.raw.daily.d1.get("2026-12-16")?.rowsWritten).toBe(193_542);
    expect(collected.raw.daily.kv.get("2026-12-16")?.writes).toBe(420);
    expect(collected.raw.daily.do.get("2026-12-16")?.requests).toBe(900);
    expect(collected.raw.daily.do.get("2026-12-16")?.sqliteRowsWritten).toBe(800);
    expect(collected.raw.daily.observabilityBytes.get("2026-12-16")).toBe(250_000_000);
    expect(collected.raw.daily.observabilityBytes.get("2026-12-15")).toBe(120_000_000);
  });
});
