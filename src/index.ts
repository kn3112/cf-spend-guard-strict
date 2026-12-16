import { CRON_ERROR_DEDUP_TTL_SECONDS, sendAlert } from "./alerts";
import {
  authenticateRequest,
  clearSessionCookie,
  createSessionCookie,
  verifySecret,
} from "./auth";
import { listScriptsWithBindings } from "./cloudflare-api";
import {
  ConfigError,
  getBillingPeriod,
  inScope,
  isValidScriptName,
  validateConfig,
} from "./config";
import { determineStage, evaluateSpendGuard } from "./engine";
import {
  forgetScript,
  killScript,
  listKilledRecords,
  restoreMany,
} from "./kill-switch";
import {
  appendAuditEvents,
  deleteCycleOverride,
  getAuditLog,
  getCycleOverride,
  getLastSnapshot,
  listDailyHistory,
  saveCycleOverride,
  saveLastSnapshot,
} from "./state";
import type { ActionRecord, CycleOverride } from "./types";

export const STRICT_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join("; ");

function applySecurityHeaders(headers: Headers, noStore: boolean): void {
  headers.set("Content-Security-Policy", STRICT_CSP);
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), geolocation=(), microphone=()");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  if (noStore) {
    headers.set("Cache-Control", "no-store");
  }
}

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
  applySecurityHeaders(headers, true);
  for (const [k, v] of Object.entries(extraHeaders)) {
    headers.set(k, v);
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function methodNotAllowed(allowed: string[]): Response {
  return jsonResponse({ error: "Method not allowed", allowed }, 405, {
    Allow: allowed.join(", "),
  });
}

async function readJsonBody<T>(request: Request): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const raw = await request.text();
  if (!raw.trim()) {
    return { ok: true, data: {} as T };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Request body must be a JSON object" };
    }
    return { ok: true, data: parsed as T };
  } catch {
    return { ok: false, error: "Invalid JSON request body" };
  }
}

async function handleAuthRoutes(request: Request, url: URL, env: Env): Promise<Response> {
  if (url.pathname === "/auth/session") {
    if (request.method !== "GET") return methodNotAllowed(["GET"]);
    const auth = await authenticateRequest(request, env);
    if (auth.misconfigured) {
      return jsonResponse(
        { authenticated: false, error: "GUARD_API_KEY secret is not configured" },
        503,
      );
    }
    return jsonResponse({ authenticated: auth.ok, mode: auth.mode ?? null });
  }

  if (url.pathname === "/auth/login") {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    const guardKey = (env.GUARD_API_KEY ?? "").trim();
    if (!guardKey) {
      return jsonResponse({ error: "GUARD_API_KEY secret is not configured" }, 503);
    }
    const parsed = await readJsonBody<{ key?: unknown }>(request);
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
    const provided = typeof parsed.data.key === "string" ? parsed.data.key : "";
    const valid = await verifySecret(provided, guardKey);
    if (!valid) {
      return jsonResponse({ error: "Invalid GUARD_API_KEY" }, 401);
    }
    const session = await createSessionCookie(guardKey, url);
    return jsonResponse(
      { ok: true, expiresAt: session.expiresAt },
      200,
      { "Set-Cookie": session.cookieHeader },
    );
  }

  if (url.pathname === "/auth/logout") {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    return jsonResponse(
      { ok: true },
      200,
      {
        "Set-Cookie": clearSessionCookie(url),
        "Clear-Site-Data": '"cookies", "storage", "cache"',
      },
    );
  }

  return jsonResponse({ error: "Not found" }, 404);
}

async function handleProtectedApi(request: Request, url: URL, env: Env): Promise<Response> {
  const auth = await authenticateRequest(request, env);
  if (auth.misconfigured) {
    return jsonResponse({ error: "GUARD_API_KEY secret is not configured" }, 503);
  }
  if (!auth.ok) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  const path = url.pathname;

  // Read-only: GET /api/overview (?refresh=1 fetches live read-only without killing or alerting)
  if (path === "/api/overview") {
    if (request.method !== "GET") return methodNotAllowed(["GET"]);
    const refresh = url.searchParams.get("refresh") === "1";
    const cached = refresh ? null : await getLastSnapshot(env.GUARD_KV);
    if (cached) {
      return jsonResponse({ source: "cache", snapshot: cached });
    }
    const live = await evaluateSpendGuard(env, { actor: "api", readOnly: true });
    return jsonResponse({ source: "live", snapshot: live });
  }

  // Read-only: GET /api/history
  if (path === "/api/history") {
    if (request.method !== "GET") return methodNotAllowed(["GET"]);
    const [daily, auditLog] = await Promise.all([
      listDailyHistory(env.GUARD_KV),
      getAuditLog(env.GUARD_KV),
    ]);
    return jsonResponse({ daily, auditLog });
  }

  // Read-only: GET /status (compact CLI summary)
  if (path === "/status") {
    if (request.method !== "GET") return methodNotAllowed(["GET"]);
    const [snapshot, killedMap] = await Promise.all([
      getLastSnapshot(env.GUARD_KV),
      listKilledRecords(env.GUARD_KV),
    ]);
    const planMode =
      snapshot?.planMode ??
      ((env.PLAN_MODE ?? "").trim().toLowerCase() === "free" ? "free" : "paid");
    const ft = snapshot?.freeTier;
    return jsonResponse({
      capturedAt: snapshot?.capturedAt ?? null,
      planMode,
      period: snapshot?.period ?? null,
      budget: snapshot?.budget ?? null,
      freeTierSummary: ft
        ? {
            todayDate: ft.todayDate,
            todayStatus: ft.todayStatus,
            cycleStatus: ft.cycleStatus,
            maxPctToday: ft.maxPctToday,
            maxPctCyclePeak: ft.maxPctCyclePeak,
            verdict: ft.upgradeAdvisor.verdict,
            estimatedPaidMonthlyUsd: ft.upgradeAdvisor.estimatedPaidMonthlyUsd,
          }
        : null,
      killedCount: killedMap.size,
      killed: [...killedMap.keys()],
    });
  }

  // POST /api/check (or /check) — run full evaluation (supports optional { dryRun: true })
  if (path === "/api/check" || path === "/check") {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    const parsed = await readJsonBody<{ dryRun?: unknown }>(request);
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
    if (parsed.data.dryRun !== undefined && typeof parsed.data.dryRun !== "boolean") {
      return jsonResponse({ error: "dryRun must be a boolean (true or false)" }, 400);
    }
    const dryRunOverride = parsed.data.dryRun;
    const snapshot = await evaluateSpendGuard(env, {
      actor: "api",
      readOnly: false,
      dryRunOverride,
    });
    return jsonResponse({ ok: true, snapshot });
  }

  // POST /api/kill (or legacy /kill?script=NAME)
  if (path === "/api/kill" || path === "/kill") {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    const config = validateConfig(env);
    const parsed = await readJsonBody<{ script?: unknown; reason?: unknown }>(request);
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
    const script =
      typeof parsed.data.script === "string"
        ? parsed.data.script.trim()
        : (url.searchParams.get("script") ?? "").trim();
    if (!script || !isValidScriptName(script)) {
      return jsonResponse({ error: "Invalid or missing Worker script name" }, 400);
    }
    if (!inScope(config, script)) {
      return jsonResponse(
        { error: `Script "${script}" is out of GUARD_SCOPE or protected` },
        400,
      );
    }
    const reason =
      typeof parsed.data.reason === "string" && parsed.data.reason.trim()
        ? parsed.data.reason.trim().slice(0, 120)
        : "manual kill via API";

    const result = await killScript(env, config, script, reason, { stage: "manual" });
    await appendAuditEvents(env.GUARD_KV, [
      {
        id: crypto.randomUUID(),
        at: new Date().toISOString(),
        type: "manual_kill",
        script,
        actor: "api",
        summary: `Manual kill ${script}: ${result.action}${result.detail ? ` (${result.detail})` : ""}`,
      },
    ]);
    return jsonResponse({ ok: result.action === "killed" || result.action === "rekilled", result });
  }

  // POST /api/kill-all (requires explicit { confirm: "KILL_ALL" })
  if (path === "/api/kill-all") {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    const config = validateConfig(env);
    const parsed = await readJsonBody<{ confirm?: unknown; reason?: unknown }>(request);
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
    if (parsed.data.confirm !== "KILL_ALL") {
      return jsonResponse(
        { error: 'Explicit confirmation { "confirm": "KILL_ALL" } is required' },
        400,
      );
    }

    const period = getBillingPeriod(new Date(), config.billingDay);
    const override = await getCycleOverride(env.GUARD_KV, period.periodKey);
    const exemptSet = new Set(override?.exemptScripts ?? []);
    const reason =
      typeof parsed.data.reason === "string" && parsed.data.reason.trim()
        ? parsed.data.reason.trim().slice(0, 120)
        : "manual emergency kill-all";

    const discovery = await listScriptsWithBindings(env, config);
    const actions: ActionRecord[] = [];
    for (const s of discovery.scripts) {
      if (s.name === config.selfScriptName) continue;
      if (exemptSet.has(s.name)) {
        actions.push({ script: s.name, action: "skipped", reason: "Exempt via CYCLE_OVERRIDE" });
        continue;
      }
      if (!inScope(config, s.name)) {
        actions.push({ script: s.name, action: "skipped", reason: "Out of GUARD_SCOPE" });
        continue;
      }
      actions.push(await killScript(env, config, s.name, reason, { scriptInfo: s, stage: "hard_kill" }));
    }

    await appendAuditEvents(env.GUARD_KV, [
      {
        id: crypto.randomUUID(),
        at: new Date().toISOString(),
        type: "kill_all",
        actor: "api",
        summary: `Manual KILL_ALL executed (${actions.filter((a) => a.action === "killed" || a.action === "rekilled").length} stubbed).`,
      },
    ]);
    return jsonResponse({ ok: true, actions });
  }

  // POST /api/restore (or legacy /restore?script=NAME)
  if (path === "/api/restore" || path === "/restore") {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    const config = validateConfig(env);
    const parsed = await readJsonBody<{
      script?: unknown;
      scripts?: unknown;
      all?: unknown;
      target?: unknown;
    }>(request);
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);

    const target: "previous" | "redeployed" =
      parsed.data.target === "redeployed" ? "redeployed" : "previous";
    if (
      parsed.data.target !== undefined &&
      parsed.data.target !== "previous" &&
      parsed.data.target !== "redeployed"
    ) {
      return jsonResponse({ error: 'target must be "previous" or "redeployed"' }, 400);
    }

    let names: string[] = [];
    const queryScript = (url.searchParams.get("script") ?? "").trim();
    if (typeof parsed.data.script === "string" && parsed.data.script.trim()) {
      names = [parsed.data.script.trim()];
    } else if (Array.isArray(parsed.data.scripts)) {
      names = parsed.data.scripts
        .filter((s): s is string => typeof s === "string")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (queryScript) {
      names = [queryScript];
    } else if (parsed.data.all === true || path === "/restore") {
      const killedMap = await listKilledRecords(env.GUARD_KV);
      names = [...killedMap.keys()];
    } else {
      return jsonResponse({ error: "Specify script, scripts[], or all: true" }, 400);
    }

    for (const n of names) {
      if (!isValidScriptName(n)) {
        return jsonResponse({ error: `Invalid script name: "${n}"` }, 400);
      }
    }

    const results = await restoreMany(env, names, { target });

    // Check whether current cycle's overage is still >= effectiveSoftKill without exemption
    const currentPeriodKey = getBillingPeriod(new Date(), config.billingDay).periodKey;
    const [snapshot, periodOverride] = await Promise.all([
      getLastSnapshot(env.GUARD_KV),
      getCycleOverride(env.GUARD_KV, currentPeriodKey),
    ]);
    const extraUsd = Math.max(0, periodOverride?.extraOverageUsd ?? 0);
    const exemptSet = new Set(periodOverride?.exemptScripts ?? []);
    const effectiveSoftKill = config.softKillOverageUsd + extraUsd;
    const restoredNames = results.filter((r) => r.restored).map((r) => r.script);

    let warning: string | undefined;
    let warningDetail: string | undefined;
    if (
      config.planMode === "paid" &&
      snapshot &&
      snapshot.period.periodKey === currentPeriodKey &&
      snapshot.budget.totalOverageUsd >= effectiveSoftKill &&
      restoredNames.some((n) => !exemptSet.has(n))
    ) {
      warning = "overage_still_above_threshold";
      warningDetail = `Current overage ($${snapshot.budget.totalOverageUsd.toFixed(4)}) is still >= soft-kill threshold ($${effectiveSoftKill.toFixed(2)}). Grant temporary headroom or add the Worker to exemptScripts via /api/budget-override so the next 5-minute cron does not re-stub it.`;
    }

    await appendAuditEvents(env.GUARD_KV, [
      {
        id: crypto.randomUUID(),
        at: new Date().toISOString(),
        type: "restore",
        script: restoredNames.length === 1 ? restoredNames[0] : undefined,
        actor: "api",
        summary: `Restore (${target}): ${restoredNames.length}/${results.length} succeeded${warning ? " [WARNING: overage still above threshold]" : ""}.`,
      },
    ]);

    return jsonResponse({
      ok: results.every((r) => r.restored || Boolean(r.skipped)),
      target,
      results,
      ...(warning ? { warning, warningDetail } : {}),
    });
  }

  // POST /api/forget — remove stuck KILLED:<script> record (e.g. expired > 30d / 100 versions)
  if (path === "/api/forget") {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    const parsed = await readJsonBody<{ script?: unknown }>(request);
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
    const script = typeof parsed.data.script === "string" ? parsed.data.script.trim() : "";
    if (!script || !isValidScriptName(script)) {
      return jsonResponse({ error: "Invalid or missing Worker script name" }, 400);
    }
    const result = await forgetScript(env, script);
    await appendAuditEvents(env.GUARD_KV, [
      {
        id: crypto.randomUUID(),
        at: new Date().toISOString(),
        type: "forget",
        script,
        actor: "api",
        summary: result.forgotten
          ? `Forgot stuck KILLED record for ${script}.`
          : `No KILLED record existed for ${script}.`,
      },
    ]);
    return jsonResponse({ ok: true, ...result });
  }

  // POST /api/budget-override — Mid-cycle recovery headroom & script exemptions (auto-resets next cycle)
  if (path === "/api/budget-override") {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    const config = validateConfig(env);
    const parsed = await readJsonBody<{
      extraOverageUsd?: unknown;
      exemptScripts?: unknown;
      note?: unknown;
      clear?: unknown;
    }>(request);
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);

    const now = new Date();
    const period = getBillingPeriod(now, config.billingDay);

    if (parsed.data.clear === true) {
      await deleteCycleOverride(env.GUARD_KV, period.periodKey);
      const cached = await getLastSnapshot(env.GUARD_KV);
      if (cached && cached.period.periodKey === period.periodKey) {
        cached.budget.override = null;
        cached.budget.effectiveOverageCapUsd = config.overageCapUsd;
        cached.budget.effectiveWarnUsd = config.warnOverageUsd;
        cached.budget.effectiveSoftKillUsd = config.softKillOverageUsd;
        cached.budget.effectiveHardKillUsd = config.hardKillOverageUsd;
        cached.budget.stage = determineStage(cached.budget.totalOverageUsd, config, null);
        await saveLastSnapshot(env.GUARD_KV, cached);
      }
      await appendAuditEvents(env.GUARD_KV, [
        {
          id: crypto.randomUUID(),
          at: now.toISOString(),
          type: "budget_override",
          actor: "api",
          summary: `Cleared CYCLE_OVERRIDE for period ${period.periodKey}.`,
        },
      ]);
      return jsonResponse({ ok: true, periodKey: period.periodKey, override: null });
    }

    const extraRaw = parsed.data.extraOverageUsd ?? 0;
    if (typeof extraRaw !== "number" || !Number.isFinite(extraRaw) || extraRaw < 0 || extraRaw > 1000) {
      return jsonResponse({ error: "extraOverageUsd must be a finite number between 0 and 1000" }, 400);
    }

    const rawExempt = parsed.data.exemptScripts ?? [];
    if (!Array.isArray(rawExempt)) {
      return jsonResponse({ error: "exemptScripts must be an array of Worker names" }, 400);
    }
    const exemptScripts: string[] = [];
    for (const item of rawExempt) {
      if (typeof item !== "string" || !isValidScriptName(item.trim())) {
        return jsonResponse({ error: `Invalid script name in exemptScripts: "${String(item)}"` }, 400);
      }
      const clean = item.trim();
      if (!exemptScripts.includes(clean)) exemptScripts.push(clean);
    }

    const note = typeof parsed.data.note === "string" ? parsed.data.note.trim().slice(0, 200) : "";
    const override: CycleOverride = {
      periodKey: period.periodKey,
      extraOverageUsd: Math.round(extraRaw * 100) / 100,
      exemptScripts,
      updatedAt: now.toISOString(),
      note,
    };

    await saveCycleOverride(env.GUARD_KV, override);

    // Keep cached snapshot synchronized for immediate UI feedback
    const cached = await getLastSnapshot(env.GUARD_KV);
    if (cached && cached.period.periodKey === period.periodKey) {
      cached.budget.override = override;
      cached.budget.effectiveOverageCapUsd = config.overageCapUsd + override.extraOverageUsd;
      cached.budget.effectiveWarnUsd = config.warnOverageUsd + override.extraOverageUsd;
      cached.budget.effectiveSoftKillUsd = config.softKillOverageUsd + override.extraOverageUsd;
      cached.budget.effectiveHardKillUsd = config.hardKillOverageUsd + override.extraOverageUsd;
      cached.budget.stage = determineStage(cached.budget.totalOverageUsd, config, override);
      await saveLastSnapshot(env.GUARD_KV, cached);
    }

    await appendAuditEvents(env.GUARD_KV, [
      {
        id: crypto.randomUUID(),
        at: now.toISOString(),
        type: "budget_override",
        actor: "api",
        summary: `Updated CYCLE_OVERRIDE (${period.periodKey}): +$${override.extraOverageUsd.toFixed(2)}, exempt=[${exemptScripts.join(", ")}]`,
      },
    ]);

    return jsonResponse({ ok: true, periodKey: period.periodKey, override });
  }

  return jsonResponse({ error: "Not found" }, 404);
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/auth/")) {
        return await handleAuthRoutes(request, url, env);
      }

      if (
        url.pathname.startsWith("/api/") ||
        url.pathname === "/status" ||
        url.pathname === "/kill" ||
        url.pathname === "/restore" ||
        url.pathname === "/check"
      ) {
        return await handleProtectedApi(request, url, env);
      }

      // Delegate static Dashboard assets to Workers Static Assets binding with security headers
      if (env.ASSETS) {
        const assetRes = await env.ASSETS.fetch(request);
        const headers = new Headers(assetRes.headers);
        applySecurityHeaders(headers, false);
        return new Response(assetRes.body, {
          status: assetRes.status,
          statusText: assetRes.statusText,
          headers,
        });
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = err instanceof ConfigError ? 500 : 500;
      console.error(
        JSON.stringify({
          message: "unhandled fetch error",
          method: request.method,
          path: url.pathname,
          error: message,
        }),
      );
      return jsonResponse(
        {
          error: err instanceof ConfigError ? `Configuration error: ${message}` : message,
        },
        status,
      );
    }
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    try {
      const snapshot = await evaluateSpendGuard(env, { actor: "cron", readOnly: false });
      console.log(
        JSON.stringify({
          message: "spend guard cron completed",
          planMode: snapshot.planMode,
          stage: snapshot.budget.stage,
          freeTodayStatus: snapshot.freeTier?.todayStatus ?? null,
          upgradeVerdict: snapshot.freeTier?.upgradeAdvisor.verdict ?? null,
          totalOverageUsd: snapshot.budget.totalOverageUsd,
          totalEstimatedUsd: snapshot.budget.totalEstimatedUsd,
          actionsCount: snapshot.lastActions.length,
          killedCount: Object.keys(snapshot.killed).length,
        }),
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(
        JSON.stringify({
          message: "spend guard cron failed",
          error: errMsg,
        }),
      );
      await Promise.allSettled([
        sendAlert(
          env,
          "cron_error",
          errMsg.slice(0, 200),
          `❌ CF Spend Guard cron failed!\nError: ${errMsg}`,
          { ttlSeconds: CRON_ERROR_DEDUP_TTL_SECONDS },
        ),
        appendAuditEvents(env.GUARD_KV, [
          {
            id: crypto.randomUUID(),
            at: new Date().toISOString(),
            type: "cron_error",
            actor: "cron",
            summary: `Cron execution failed: ${errMsg.slice(0, 240)}`,
          },
        ]),
      ]);
      // Rethrow so Cloudflare records the cron invocation as failed in observability/triggers.
      throw err;
    }
  },
} satisfies ExportedHandler<Env>;
