import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import { validateConfig } from "../src/config";
import { getKilledRecord, saveKilledRecord } from "../src/state";
import {
  STUB_TAG,
  STUB_MODULE_SOURCE,
  killScript,
  restoreScript,
  restoreMany,
  forgetScript,
} from "../src/kill-switch";
import { createEmptyBindings } from "../src/cloudflare-api";
import type { ScriptInfo } from "../src/types";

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

function makeScriptInfo(name: string, partial: Partial<ScriptInfo> = {}): ScriptInfo {
  return {
    name,
    etag: "etag-1",
    hasModules: true,
    bindings: createEmptyBindings(),
    ownsDurableObjects: false,
    ownsWorkflows: false,
    unstubbableReason: null,
    ...partial,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("kill-switch stub and unstubbable guards", () => {
  it("stub source handles fetch (503 + Retry-After + Cache-Control: no-store), queue, scheduled, tail, email", () => {
    expect(STUB_MODULE_SOURCE).toContain("503");
    expect(STUB_MODULE_SOURCE).toContain("Retry-After");
    expect(STUB_MODULE_SOURCE).toContain("no-store");
    expect(STUB_MODULE_SOURCE).toContain("delaySeconds: 43200");
    expect(STUB_MODULE_SOURCE).toContain("scheduled(");
    expect(STUB_MODULE_SOURCE).toContain("tail(");
    expect(STUB_MODULE_SOURCE).toContain("setReject(");
  });

  it("refuses SELF_SCRIPT_NAME, DO owners, Workflow owners, and legacy Service Workers right inside killScript", async () => {
    const testEnv = makeTestEnv();
    const config = validateConfig(testEnv);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const selfRes = await killScript(testEnv, config, "cf-spend-guard", "test");
    expect(selfRes.action).toBe("unstubbable");

    const doRes = await killScript(testEnv, config, "do-worker", "test", {
      scriptInfo: makeScriptInfo("do-worker", {
        ownsDurableObjects: true,
        unstubbableReason: "Defines Durable Object classes",
      }),
    });
    expect(doRes.action).toBe("unstubbable");

    const wfRes = await killScript(testEnv, config, "wf-worker", "test", {
      scriptInfo: makeScriptInfo("wf-worker", {
        ownsWorkflows: true,
        unstubbableReason: "Defines Workflows",
      }),
    });
    expect(wfRes.action).toBe("unstubbable");

    const legacyRes = await killScript(testEnv, config, "legacy-worker", "test", {
      scriptInfo: makeScriptInfo("legacy-worker", {
        hasModules: false,
        unstubbableReason: "Legacy Service Worker syntax",
      }),
    });
    expect(legacyRes.action).toBe("unstubbable");

    // Zero network calls were made to upload or deploy stubs!
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("killScript state machine (pending -> killed / failed, stub-tag guard, CI re-kill)", () => {
  it("uploads metadata as JSON Blob with stub tag, writes pending before deploy, then transitions to killed", async () => {
    const testEnv = makeTestEnv();
    const config = validateConfig(testEnv);
    const captured: { metadata: string | File | null; statusDuringDeploy?: string } = {
      metadata: null,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";

      if (method === "GET" && url.endsWith("/workers/scripts/app-api/deployments")) {
        return jsonRes({
          success: true,
          result: { deployments: [{ versions: [{ version_id: "orig-v1", percentage: 100 }] }] },
        });
      }
      if (method === "GET" && url.endsWith("/workers/scripts/app-api/versions/orig-v1")) {
        return jsonRes({ success: true, result: { id: "orig-v1", annotations: {} } });
      }
      if (method === "POST" && url.endsWith("/workers/scripts/app-api/versions")) {
        const form = init?.body as FormData;
        captured.metadata = form.get("metadata");
        return jsonRes({ success: true, result: { id: "stub-v2" } });
      }
      if (method === "POST" && url.endsWith("/workers/scripts/app-api/deployments?force=true")) {
        // Verify KV record was ALREADY saved with status "pending" before deploy executes!
        const saved = await getKilledRecord(testEnv.GUARD_KV, "app-api");
        captured.statusDuringDeploy = saved?.status;
        return jsonRes({ success: true, result: { id: "dep-1" } });
      }
      return jsonRes({ success: false, errors: [{ message: `Unexpected ${method} ${url}` }] }, 404);
    });

    const result = await killScript(testEnv, config, "app-api", "D1 overage", {
      scriptInfo: makeScriptInfo("app-api"),
      stage: "soft_kill",
    });

    expect(result.action).toBe("killed");
    expect(result.stubVersionId).toBe("stub-v2");
    expect(captured.statusDuringDeploy).toBe("pending");

    // Verify metadata was uploaded as a JSON Blob with workers/tag = STUB_TAG
    expect(captured.metadata).toBeInstanceOf(Blob);
    if (!(captured.metadata instanceof Blob)) {
      throw new Error("Expected metadata part to be a Blob");
    }
    expect(captured.metadata.type).toContain("application/json");
    const parsedMeta = JSON.parse(await captured.metadata.text()) as {
      annotations?: Record<string, string>;
    };
    expect(parsedMeta.annotations?.["workers/tag"]).toBe(STUB_TAG);

    const finalRecord = await getKilledRecord(testEnv.GUARD_KV, "app-api");
    expect(finalRecord?.status).toBe("killed");
    expect(finalRecord?.previous).toEqual([{ version_id: "orig-v1", percentage: 100 }]);
    expect(finalRecord?.stubVersionId).toBe("stub-v2");
  });

  it("marks status as failed (preserving previous) when deploy fails so next cron retries cleanly", async () => {
    const testEnv = makeTestEnv();
    const config = validateConfig(testEnv);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/deployments")) {
        return jsonRes({
          success: true,
          result: { deployments: [{ versions: [{ version_id: "orig-v1", percentage: 100 }] }] },
        });
      }
      if (method === "GET" && url.includes("/versions/orig-v1")) {
        return jsonRes({ success: true, result: { id: "orig-v1", annotations: {} } });
      }
      if (method === "POST" && url.endsWith("/versions")) {
        return jsonRes({ success: true, result: { id: "stub-v2" } });
      }
      if (method === "POST" && url.endsWith("/deployments?force=true")) {
        return jsonRes({ success: false, errors: [{ message: "Internal CF error" }] }, 500);
      }
      return jsonRes({ success: true, result: {} });
    });

    const result = await killScript(testEnv, config, "flaky-worker", "test", {
      scriptInfo: makeScriptInfo("flaky-worker"),
    });
    expect(result.action).toBe("error");

    const record = await getKilledRecord(testEnv.GUARD_KV, "flaky-worker");
    expect(record?.status).toBe("failed");
    expect(record?.previous).toEqual([{ version_id: "orig-v1", percentage: 100 }]);
    expect(record?.lastError).toContain("500");
  });

  it("NEVER overwrites previous with a stub when live version already has stub tag and no KV record exists", async () => {
    const testEnv = makeTestEnv();
    const config = validateConfig(testEnv);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/deployments")) {
        return jsonRes({
          success: true,
          result: { deployments: [{ versions: [{ version_id: "already-stub", percentage: 100 }] }] },
        });
      }
      if (method === "GET" && url.endsWith("/versions/already-stub")) {
        return jsonRes({
          success: true,
          result: { id: "already-stub", annotations: { "workers/tag": STUB_TAG } },
        });
      }
      return jsonRes({ success: false, errors: [{ message: "should not upload/deploy" }] }, 500);
    });

    const result = await killScript(testEnv, config, "orphan-stub", "test", {
      scriptInfo: makeScriptInfo("orphan-stub"),
    });
    expect(result.action).toBe("error");
    expect(result.detail).toContain("live_version_is_already_stub");
    expect(await getKilledRecord(testEnv.GUARD_KV, "orphan-stub")).toBeNull();
  });

  it("preserves original previous and stores redeployedVersion when CI redeploys over a stubbed Worker", async () => {
    const testEnv = makeTestEnv();
    const config = validateConfig(testEnv);

    await saveKilledRecord(testEnv.GUARD_KV, "ci-worker", {
      status: "killed",
      previous: [{ version_id: "orig-v1", percentage: 100 }],
      stubVersionId: "stub-v2",
      killedAt: "2026-12-15T00:00:00Z",
      updatedAt: "2026-12-15T00:00:00Z",
      reason: "initial kill",
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/deployments")) {
        return jsonRes({
          success: true,
          result: { deployments: [{ versions: [{ version_id: "ci-patch-v3", percentage: 100 }] }] },
        });
      }
      if (method === "GET" && url.endsWith("/versions/ci-patch-v3")) {
        return jsonRes({ success: true, result: { id: "ci-patch-v3", annotations: {} } });
      }
      if (method === "POST" && url.endsWith("/versions")) {
        return jsonRes({ success: true, result: { id: "stub-v4" } });
      }
      if (method === "POST" && url.endsWith("/deployments?force=true")) {
        return jsonRes({ success: true, result: { id: "dep-4" } });
      }
      return jsonRes({ success: true, result: {} });
    });

    const result = await killScript(testEnv, config, "ci-worker", "re-kill over budget", {
      scriptInfo: makeScriptInfo("ci-worker"),
      stage: "rekill",
    });
    expect(result.action).toBe("rekilled");

    const updated = await getKilledRecord(testEnv.GUARD_KV, "ci-worker");
    expect(updated?.status).toBe("killed");
    expect(updated?.previous).toEqual([{ version_id: "orig-v1", percentage: 100 }]);
    expect(updated?.redeployedVersion).toEqual([{ version_id: "ci-patch-v3", percentage: 100 }]);
    expect(updated?.stubVersionId).toBe("stub-v4");
  });
});

describe("restoreScript, restoreMany, and forgetScript", () => {
  it("restores either redeployedVersion or original previous based on target option", async () => {
    const testEnv = makeTestEnv();
    const deployedVersions: string[] = [];

    await saveKilledRecord(testEnv.GUARD_KV, "patched-app", {
      status: "killed",
      previous: [{ version_id: "orig-v1", percentage: 100 }],
      redeployedVersion: [{ version_id: "ci-fix-v3", percentage: 100 }],
      stubVersionId: "stub-v4",
      killedAt: "2026-12-15T00:00:00Z",
      updatedAt: "2026-12-15T01:00:00Z",
      reason: "test",
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        versions?: Array<{ version_id: string }>;
      };
      if (parsed.versions?.[0]?.version_id) {
        deployedVersions.push(parsed.versions[0].version_id);
      }
      return jsonRes({ success: true, result: { id: "dep-restore" } });
    });

    const res = await restoreScript(testEnv, "patched-app", { target: "redeployed" });
    expect(res.restored).toBe(true);
    expect(deployedVersions).toEqual(["ci-fix-v3"]);
    expect(await getKilledRecord(testEnv.GUARD_KV, "patched-app")).toBeNull();
  });

  it("restoreMany uses Promise.allSettled so one expired version failure does not abort other restores", async () => {
    const testEnv = makeTestEnv();
    await saveKilledRecord(testEnv.GUARD_KV, "good-app", {
      status: "killed",
      previous: [{ version_id: "good-v1", percentage: 100 }],
      stubVersionId: "stub-g",
      killedAt: "2026-12-15T00:00:00Z",
      updatedAt: "2026-12-15T00:00:00Z",
      reason: "test",
    });
    await saveKilledRecord(testEnv.GUARD_KV, "expired-app", {
      status: "killed",
      previous: [{ version_id: "expired-v1", percentage: 100 }],
      stubVersionId: "stub-e",
      killedAt: "2026-11-01T00:00:00Z",
      updatedAt: "2026-11-01T00:00:00Z",
      reason: "test",
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("expired-app")) {
        return jsonRes({ success: false, errors: [{ message: "Version expired" }] }, 404);
      }
      return jsonRes({ success: true, result: { id: "dep-ok" } });
    });

    const results = await restoreMany(testEnv, ["expired-app", "good-app"]);
    const expiredRes = results.find((r) => r.script === "expired-app");
    const goodRes = results.find((r) => r.script === "good-app");

    expect(expiredRes?.restored).toBe(false);
    expect(expiredRes?.error).toContain("404");
    expect(goodRes?.restored).toBe(true);
    expect(await getKilledRecord(testEnv.GUARD_KV, "good-app")).toBeNull();
    expect(await getKilledRecord(testEnv.GUARD_KV, "expired-app")).not.toBeNull();

    // forgetScript cleans up the stuck expired record
    const forgotten = await forgetScript(testEnv, "expired-app");
    expect(forgotten.forgotten).toBe(true);
    expect(await getKilledRecord(testEnv.GUARD_KV, "expired-app")).toBeNull();
  });
});

describe("review regression guards (fail-closed inspection & drift dedup)", () => {
  it("C1: fails closed when GET /versions/:id errors (never assumes non-stub or non-DO)", async () => {
    const testEnv = makeTestEnv();
    const config = validateConfig(testEnv);
    let uploadCalled = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/deployments")) {
        return jsonRes({
          success: true,
          result: { deployments: [{ versions: [{ version_id: "ver-x", percentage: 100 }] }] },
        });
      }
      if (method === "GET" && url.endsWith("/versions/ver-x")) {
        return jsonRes({ success: false, errors: [{ message: "transient 502" }] }, 502);
      }
      if (method === "POST") uploadCalled = true;
      return jsonRes({ success: false, errors: [{ message: "must not upload/deploy" }] }, 500);
    });

    const res = await killScript(testEnv, config, "sensitive-worker", "test", {
      scriptInfo: makeScriptInfo("sensitive-worker"),
    });
    expect(res.action).toBe("error");
    expect(uploadCalled).toBe(false);
    expect(await getKilledRecord(testEnv.GUARD_KV, "sensitive-worker")).toBeNull();
  });

  it("C4/I5: fails closed inside killScript without throwing when DO namespaces check fails", async () => {
    const testEnv = makeTestEnv();
    const config = validateConfig(testEnv);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/workers/durable_objects/namespaces")) {
        return jsonRes({ success: false, errors: [{ message: "DO API 500" }] }, 500);
      }
      if (url.endsWith("/workers/scripts")) {
        return jsonRes({ success: true, result: [{ id: "mystery-worker", has_modules: true }] });
      }
      return jsonRes({ success: true, result: [] });
    });

    const res = await killScript(testEnv, config, "mystery-worker", "manual");
    expect(res.action).toBe("error");
    expect(res.detail).toMatch(/unstubbable|durable_objects|500/i);
  });
});
