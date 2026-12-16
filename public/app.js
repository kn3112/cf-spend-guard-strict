const SVG_NS = "http://www.w3.org/2000/svg";
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

const state = {
  snapshot: null,
  daily: [],
  auditLog: [],
  viewMode: null,
  activeTab: "workers",
  chartMetric: "totalOverageUsd",
  searchQuery: "",
  killContext: null,
};

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "className") node.className = String(v);
    else if (k === "textContent") node.textContent = String(v);
    else if (k === "dataset" && typeof v === "object") {
      for (const [dk, dv] of Object.entries(v)) {
        node.dataset[dk] = String(dv);
      }
    } else if (v === true) {
      node.setAttribute(k, "");
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function svgEl(tag, attrs = {}, children = []) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child) node.append(child);
  }
  return node;
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function fmtUsd(value, digits = 4) {
  const num = Number(value || 0);
  return `$${num.toFixed(digits)}`;
}

function fmtNum(value) {
  const num = Number(value || 0);
  if (Math.abs(num) >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
  if (Math.abs(num) >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (Math.abs(num) >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  if (!Number.isInteger(num)) return num.toFixed(2);
  return num.toLocaleString("en-US");
}

function fmtDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

function fmtUtcResetCountdown() {
  const now = new Date();
  const nextUtcMidnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0,
  );
  const diffMin = Math.max(0, Math.floor((nextUtcMidnight - now.getTime()) / 60_000));
  const hrs = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  return `${hrs}h ${mins}m`;
}

function getEffectiveViewMode(snapshot) {
  if (state.viewMode === "free" || state.viewMode === "paid") return state.viewMode;
  return snapshot?.planMode === "free" ? "free" : "paid";
}

function announce(message) {
  const live = document.getElementById("live-status");
  if (live) live.textContent = message;
}

function showBanner(message, kind = "ok") {
  const banner = document.getElementById("banner-feedback");
  if (!banner) return;
  banner.textContent = message;
  banner.className = `banner banner-${kind}`;
  banner.hidden = false;
  announce(message);
}

function hideBanner() {
  const banner = document.getElementById("banner-feedback");
  if (banner) banner.hidden = true;
}

async function apiJson(path, options = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  const payload = await res.json().catch(() => ({}));
  if (res.status === 401) {
    showLogin("Session expired. Please sign in again.");
    throw new Error("Unauthorized");
  }
  if (!res.ok) {
    throw new Error(payload.error || `Request failed (${res.status})`);
  }
  return payload;
}

function showLogin(errorMsg = "") {
  document.getElementById("login-view").hidden = false;
  document.getElementById("dashboard-view").hidden = true;
  const errEl = document.getElementById("login-error");
  if (errorMsg) {
    errEl.textContent = errorMsg;
    errEl.hidden = false;
  } else {
    errEl.hidden = true;
  }
  document.getElementById("login-key").focus();
}

function showDashboard() {
  document.getElementById("login-view").hidden = true;
  document.getElementById("dashboard-view").hidden = false;
}

function freeStatusPill(status) {
  switch (status) {
    case "exceeded":
      return { cls: "pill-danger", text: "Exceeded" };
    case "critical":
      return { cls: "pill-soft", text: "Critical" };
    case "warn":
      return { cls: "pill-warn", text: "Warn" };
    default:
      return { cls: "pill-ok", text: "Within Free" };
  }
}

function verdictPillInfo(verdict) {
  switch (verdict) {
    case "upgrade_recommended":
      return { cls: "stage-pill stage-exceeded", text: "UPGRADE TO PAID ($5/MO) RECOMMENDED" };
    case "consider_paid":
      return { cls: "stage-pill stage-warn", text: "CONSIDER PAID ($5/MO)" };
    default:
      return { cls: "stage-pill stage-ok", text: "STAY ON FREE" };
  }
}

function windowLabel(win) {
  switch (win) {
    case "day":
      return "daily UTC";
    case "month":
      return "monthly";
    case "invocation":
      return "per inv";
    default:
      return "account cap";
  }
}

/* === Render: Header, Free Tier Advisor & Paid Budget Gauge === */
function renderHeaderAndBudget(snapshot) {
  const { period, budget } = snapshot;
  const activePlan = snapshot.planMode === "free" ? "free" : "paid";
  const viewMode = getEffectiveViewMode(snapshot);

  document.getElementById("meta-account").textContent = `Account ${snapshot.accountId.slice(0, 8)}…`;
  const planBadge = document.getElementById("meta-plan-mode");
  planBadge.textContent = activePlan === "free" ? "FREE MODE" : "PAID MODE";
  planBadge.className = activePlan === "free" ? "pill pill-info" : "pill pill-ok";
  document.getElementById("meta-period").textContent =
    `Cycle ${period.start.slice(0, 10)} → ${period.nextStart.slice(0, 10)}`;
  document.getElementById("meta-countdown").textContent = `${period.daysRemaining}d left`;
  document.getElementById("meta-dryrun").hidden = !snapshot.dryRun;
  document.getElementById("meta-updated").textContent = `Updated ${fmtDateTime(snapshot.capturedAt)}`;

  // Sync switcher buttons & panels
  const showFree = viewMode === "free" && Boolean(snapshot.freeTier);
  const btnFree = document.getElementById("btn-view-free");
  const btnPaid = document.getElementById("btn-view-paid");
  btnFree.textContent = activePlan === "free" ? "Free Tier Quotas (Active)" : "Free Tier Reference";
  btnPaid.textContent = activePlan === "paid" ? "Paid $5 Guard (Active)" : "Paid $5 Simulation";
  btnFree.setAttribute("aria-pressed", String(showFree));
  btnPaid.setAttribute("aria-pressed", String(!showFree));
  document.getElementById("hero-free-panel").hidden = !showFree;
  document.getElementById("hero-paid-panel").hidden = showFree;
  document.getElementById("hero-heading").textContent = showFree
    ? activePlan === "paid"
      ? "Free Tier Reference (Workers Paid Active)"
      : "Free Tier Monitor & Upgrade Advisor"
    : activePlan === "free"
      ? "Paid $5 Simulation (Workers Paid Rates)"
      : "Cycle Spend & Budget Guard";
  document.getElementById("paid-sim-banner").hidden = activePlan !== "free";
  const advisorHeading = document.getElementById("advisor-heading");
  if (advisorHeading) {
    advisorHeading.textContent =
      activePlan === "paid"
        ? "Free Tier Comparison — Workers Paid ($5/mo) Active"
        : "Upgrade Readiness Advisor — Có cần lên gói Paid $5 chưa?";
  }

  // Render Free Tier Hero & Upgrade Readiness Advisor
  if (snapshot.freeTier) {
    const ft = snapshot.freeTier;
    const adv = ft.upgradeAdvisor;
    document.getElementById("free-headline").textContent =
      ft.todayStatus === "ok"
        ? `Today OK (${ft.maxPctToday.toFixed(1)}% max) · Cycle Peak ${ft.maxPctCyclePeak.toFixed(1)}%`
        : `Today Peak ${ft.maxPctToday.toFixed(1)}% of Free Cap (${ft.todayDate} UTC)`;
    document.getElementById("free-utc-reset").textContent = fmtUtcResetCountdown();
    document.getElementById("free-autokill-note").textContent =
      activePlan === "free" ? "OFF (Free plan — manual Stub still available)" : "ACTIVE (Paid mode)";
    document.getElementById("free-thresholds").textContent = `Warn ${ft.warnPct}% / Crit ${ft.critPct}%`;

    const freeBadge = document.getElementById("free-status-badge");
    freeBadge.textContent = ft.todayStatus.toUpperCase();
    freeBadge.className = `stage-pill stage-${ft.todayStatus}`;

    const advisorCard = document.getElementById("advisor-card");
    advisorCard.className = `advisor-card advisor-${adv.verdict}`;
    const vInfo = verdictPillInfo(adv.verdict);
    const vBadge = document.getElementById("advisor-verdict-badge");
    vBadge.textContent = vInfo.text;
    vBadge.className = vInfo.cls;

    document.getElementById("advisor-summary").textContent = adv.summary;
    document.getElementById("advisor-paid-est").textContent =
      `${fmtUsd(adv.estimatedPaidMonthlyUsd, 4)} / mo (+${fmtUsd(adv.estimatedPaidOverageUsd, 4)} overage)`;
    document.getElementById("advisor-today-peak").textContent = `${ft.maxPctToday.toFixed(1)}%`;
    document.getElementById("advisor-cycle-peak").textContent = `${ft.maxPctCyclePeak.toFixed(1)}%`;
    document.getElementById("advisor-kv-note").textContent = adv.kvGuardWritesNote || "";

    const reasonsList = document.getElementById("advisor-reasons");
    clearNode(reasonsList);
    if (adv.reasons.length === 0) {
      reasonsList.append(
        el("li", { className: "advisor-reason-item" }, [
          el("span", { className: "pill pill-ok", textContent: "ALL CLEAR" }),
          el("span", {
            textContent: `No Cloudflare service reached ${ft.warnPct}% of Free Tier quotas in this cycle.`,
          }),
        ]),
      );
    } else {
      for (const r of adv.reasons) {
        const pillCls =
          r.severity === "exceeded"
            ? "pill-danger"
            : r.severity === "critical"
              ? "pill-soft"
              : "pill-warn";
        reasonsList.append(
          el("li", { className: "advisor-reason-item" }, [
            el("span", { className: `pill ${pillCls}`, textContent: r.severity.toUpperCase() }),
            el("strong", { textContent: r.metric }),
            el("span", { className: "muted tabular-nums", textContent: r.detail }),
          ]),
        );
      }
    }
  }

  // Render Paid Budget Panel
  const effectiveTotal = budget.basePlanUsd + budget.effectiveOverageCapUsd;
  document.getElementById("budget-headline").textContent =
    `${fmtUsd(budget.basePlanUsd, 2)} + ${fmtUsd(budget.totalOverageUsd, 4)} / ${fmtUsd(effectiveTotal, 2)}`;
  document.getElementById("budget-eom").textContent = fmtUsd(budget.projectedEomStorageOverageUsd, 4);
  document.getElementById("budget-killed-count").textContent = String(
    Object.keys(snapshot.killed || {}).length,
  );

  const stageBadge = document.getElementById("stage-badge");
  stageBadge.textContent = budget.stage.replace("_", " ").toUpperCase();
  stageBadge.className = `stage-pill stage-${budget.stage}`;

  document.getElementById("legend-warn").textContent = fmtUsd(budget.effectiveWarnUsd, 2);
  document.getElementById("legend-soft").textContent = fmtUsd(budget.effectiveSoftKillUsd, 2);
  document.getElementById("legend-hard").textContent = fmtUsd(budget.effectiveHardKillUsd, 2);
  document.getElementById("legend-cap").textContent = fmtUsd(budget.effectiveOverageCapUsd, 2);

  // Override banner
  const overrideBanner = document.getElementById("override-banner");
  if (budget.override) {
    const exemptText =
      budget.override.exemptScripts.length > 0
        ? ` · Exempt: ${budget.override.exemptScripts.join(", ")}`
        : "";
    const noteText = budget.override.note ? ` · "${budget.override.note}"` : "";
    document.getElementById("override-summary").textContent =
      ` +${fmtUsd(budget.override.extraOverageUsd, 2)} headroom${exemptText}${noteText} (auto-resets ${period.nextStart.slice(0, 10)})`;
    overrideBanner.hidden = false;
  } else {
    overrideBanner.hidden = true;
  }

  // SVG Gauge
  const gaugeHost = document.getElementById("gauge-container");
  clearNode(gaugeHost);
  const w = 760;
  const h = 58;
  const padX = 12;
  const barW = w - padX * 2;
  const barY = 10;
  const barH = 22;
  const maxVal = Math.max(budget.effectiveOverageCapUsd, budget.totalOverageUsd, 0.01);
  const xFor = (v) => padX + Math.min(1, Math.max(0, v / maxVal)) * barW;

  const fillW = Math.max(0, xFor(budget.totalOverageUsd) - padX);
  const svg = svgEl("svg", {
    viewBox: `0 0 ${w} ${h}`,
    class: "gauge-svg",
    role: "img",
    "aria-label": `Overage ${fmtUsd(budget.totalOverageUsd, 4)} of ${fmtUsd(budget.effectiveOverageCapUsd, 2)} cap`,
  });

  svg.append(
    svgEl("rect", { x: padX, y: barY, width: barW, height: barH, rx: 6, class: "gauge-track" }),
    svgEl("rect", {
      x: padX,
      y: barY,
      width: fillW,
      height: barH,
      rx: 6,
      class: `gauge-fill-${budget.stage}`,
    }),
  );

  const ticks = [
    { val: budget.effectiveWarnUsd, label: `W ${fmtUsd(budget.effectiveWarnUsd, 2)}` },
    { val: budget.effectiveSoftKillUsd, label: `S ${fmtUsd(budget.effectiveSoftKillUsd, 2)}` },
    { val: budget.effectiveHardKillUsd, label: `H ${fmtUsd(budget.effectiveHardKillUsd, 2)}` },
  ];
  for (const t of ticks) {
    const x = xFor(t.val);
    svg.append(
      svgEl("line", { x1: x, y1: barY - 4, x2: x, y2: barY + barH + 4, class: "gauge-tick" }),
      svgEl("text", { x: Math.min(w - 48, Math.max(padX, x - 20)), y: h - 4, class: "gauge-label" }, [
        document.createTextNode(t.label),
      ]),
    );
  }
  gaugeHost.append(svg);
}

/* === Render: 12 Service Cards === */
function statusPillInfo(status) {
  switch (status) {
    case "active":
      return { cls: "pill-ok", text: "Active" };
    case "missing_permission":
      return { cls: "pill-warn", text: "Missing Perm" };
    case "error":
      return { cls: "pill-danger", text: "Error" };
    default:
      return { cls: "pill-neutral", text: "Inactive" };
  }
}

function renderServicesGrid(snapshot) {
  const host = document.getElementById("services-grid");
  clearNode(host);

  const viewMode = getEffectiveViewMode(snapshot);
  const showFree = viewMode === "free" && Boolean(snapshot.freeTier);
  document.getElementById("services-heading").textContent = showFree
    ? "12 Cloudflare Services (Free Tier Quotas — Dec 2026)"
    : "12 Cloudflare Services (Dec 2026 Paid Rates)";
  document.getElementById("services-subtitle").textContent = showFree
    ? "Today (UTC) usage vs. official Free limits, cycle daily peak, per-invocation CPU, and account caps."
    : "Accrued overage vs. included Paid quota, plus projected EOM storage where applicable.";

  const order = [
    "workers",
    "d1",
    "kv",
    "durable_objects",
    "pages",
    "observability",
    "r2",
    "queues",
    "workflows",
    "vectorize",
    "workers_ai",
    "builds",
  ];

  if (showFree) {
    for (const id of order) {
      const fsvc = snapshot.freeTier.services[id];
      if (!fsvc) continue;
      const isAvail = fsvc.serviceStatus === "active";
      const pill = isAvail ? freeStatusPill(fsvc.status) : statusPillInfo(fsvc.serviceStatus);
      const peakHeadline =
        fsvc.maxPctPeak > fsvc.maxPctToday
          ? `Today ${fsvc.maxPctToday.toFixed(1)}% · Peak ${fsvc.maxPctPeak.toFixed(1)}%`
          : `Today ${fsvc.maxPctToday.toFixed(1)}% of Free Cap`;

      const cardChildren = [
        el("div", { className: "service-head" }, [
          el("h3", { className: "service-title", textContent: fsvc.label }),
          el("span", {
            className: `pill ${pill.cls}`,
            textContent: pill.text,
            title: fsvc.serviceStatusDetail || fsvc.status,
          }),
        ]),
        el("div", {
          className: `service-cost tabular-nums ${fsvc.status === "exceeded" ? "text-danger" : fsvc.status === "critical" || fsvc.status === "warn" ? "text-warn" : ""}`,
          textContent: peakHeadline,
        }),
      ];

      if (fsvc.serviceStatusDetail && !isAvail) {
        cardChildren.push(el("p", { className: "metric-note", textContent: fsvc.serviceStatusDetail }));
      }

      for (const m of fsvc.metrics) {
        const displayPct = Math.max(m.pctToday, m.pctPeak);
        const clamped = Math.min(100, Math.max(0, displayPct));
        const progress = el("progress", {
          className: `quota-progress quota-${m.status}`,
          max: 100,
          value: clamped,
          "aria-label": `${m.label}: ${displayPct.toFixed(1)}% of Free limit`,
        });

        const labelNode = el("span", {}, [
          m.label,
          el("span", { className: "window-tag", textContent: windowLabel(m.window) }),
        ]);
        const valuePrefix = m.window === "day" || m.window === "invocation" ? "Today " : "";
        const valueNode = el("span", {
          className: `tabular-nums ${m.todayStatus === "exceeded" ? "text-danger" : m.todayStatus === "critical" || m.todayStatus === "warn" ? "text-warn" : "muted"}`,
          textContent: `${valuePrefix}${fmtNum(m.todayUsed)} / ${fmtNum(m.limit)} ${m.unit} (${m.pctToday.toFixed(1)}%)`,
        });

        const rowNodes = [el("div", { className: "metric-line" }, [labelNode, valueNode]), progress];
        if (m.cyclePeakUsed > m.todayUsed) {
          rowNodes.push(
            el("span", {
              className: `metric-note tabular-nums ${m.peakStatus === "exceeded" ? "text-danger" : m.peakStatus === "critical" || m.peakStatus === "warn" ? "text-warn" : ""}`,
              textContent: `Cycle peak: ${fmtNum(m.cyclePeakUsed)} ${m.unit}${m.cyclePeakDate ? ` on ${m.cyclePeakDate}` : ""} (${m.pctPeak.toFixed(1)}%)`,
            }),
          );
        }
        if (m.note) {
          rowNodes.push(el("span", { className: "metric-note", textContent: m.note }));
        }
        cardChildren.push(el("div", { className: "metric-row" }, rowNodes));
      }

      host.append(el("article", { className: "service-card" }, cardChildren));
    }
    return;
  }

  for (const id of order) {
    const svc = snapshot.services[id];
    if (!svc) continue;
    const pill = statusPillInfo(svc.status);
    const cardChildren = [
      el("div", { className: "service-head" }, [
        el("h3", { className: "service-title", textContent: svc.label }),
        el("span", {
          className: `pill ${pill.cls}`,
          textContent: pill.text,
          title: svc.statusDetail || svc.status,
        }),
      ]),
      el("div", {
        className: "service-cost tabular-nums",
        textContent: fmtUsd(svc.overageUsd, 4),
      }),
    ];

    if (svc.statusDetail && svc.status !== "active") {
      cardChildren.push(el("p", { className: "metric-note", textContent: svc.statusDetail }));
    }

    for (const m of svc.metrics) {
      const pct = Math.min(100, Math.max(0, m.pctUsed || 0));
      const meter = el("meter", {
        className: "metric-meter",
        min: 0,
        max: 100,
        low: 50,
        high: 80,
        optimum: 10,
        value: pct,
        "aria-label": `${m.label} usage ${m.pctUsed}%`,
      });
      const rowNodes = [
        el("div", { className: "metric-line" }, [
          el("span", { textContent: m.label }),
          el("span", {
            className: "tabular-nums muted",
            textContent: `${fmtNum(m.used)} / ${fmtNum(m.included)} ${m.unit} (${m.pctUsed.toFixed(1)}%)`,
          }),
        ]),
        meter,
      ];
      if (m.projectedEomUsed !== undefined) {
        rowNodes.push(
          el("span", {
            className: "metric-note tabular-nums",
            textContent: `Projected EOM: ${m.projectedEomUsed.toFixed(3)} ${m.unit} (${fmtUsd(m.projectedEomOverageUsd || 0, 4)} est.)`,
          }),
        );
      }
      if (m.note) {
        rowNodes.push(el("span", { className: "metric-note", textContent: m.note }));
      }
      cardChildren.push(el("div", { className: "metric-row" }, rowNodes));
    }

    host.append(el("article", { className: "service-card" }, cardChildren));
  }
}

/* === Render: Daily Trend SVG Chart === */
function renderTrendChart() {
  const host = document.getElementById("trend-chart");
  clearNode(host);

  const points = state.daily || [];
  if (points.length === 0) {
    host.append(
      el("p", {
        className: "empty-state",
        textContent: "No daily history points recorded yet. Click Refresh Live or wait for the next 5-minute cron run.",
      }),
    );
    return;
  }

  const metric = state.chartMetric;
  const values = points.map((p) => Number(p[metric] || 0));
  const maxVal = Math.max(...values, metric === "totalOverageUsd" ? 1 : 10);
  const w = 760;
  const h = 210;
  const padL = 62;
  const padR = 20;
  const padT = 18;
  const padB = 30;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${w} ${h}`,
    class: "chart-svg",
    role: "img",
    "aria-label": `Daily trend for ${metric}`,
  });

  // Gridlines + Y ticks
  for (let i = 0; i <= 4; i++) {
    const frac = i / 4;
    const y = padT + plotH * (1 - frac);
    const tickVal = maxVal * frac;
    const label = metric === "totalOverageUsd" ? fmtUsd(tickVal, 2) : fmtNum(tickVal);
    svg.append(
      svgEl("line", { x1: padL, y1: y, x2: w - padR, y2: y, class: "chart-grid" }),
      svgEl("text", { x: 4, y: y + 4, class: "chart-axis" }, [document.createTextNode(label)]),
    );
  }

  const coords = points.map((p, idx) => {
    const x =
      points.length === 1 ? padL + plotW / 2 : padL + (idx / (points.length - 1)) * plotW;
    const v = Number(p[metric] || 0);
    const y = padT + plotH - (v / maxVal) * plotH;
    return { x, y, p, v };
  });

  if (coords.length >= 2) {
    const linePts = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
    const areaPts = `${coords[0].x.toFixed(1)},${padT + plotH} ${linePts} ${coords[coords.length - 1].x.toFixed(1)},${padT + plotH}`;
    svg.append(
      svgEl("polygon", { points: areaPts, class: "chart-area" }),
      svgEl("polyline", { points: linePts, class: "chart-line" }),
    );
  }

  for (const c of coords) {
    const formatted = metric === "totalOverageUsd" ? fmtUsd(c.v, 4) : fmtNum(c.v);
    const circle = svgEl("circle", { cx: c.x, cy: c.y, r: 4, class: "chart-point" }, [
      svgEl("title", {}, [document.createTextNode(`${c.p.date}: ${formatted}`)]),
    ]);
    svg.append(circle);
  }

  // X-axis date labels (first, middle, last)
  const labelIndices = new Set([0, Math.floor((coords.length - 1) / 2), coords.length - 1]);
  for (const idx of labelIndices) {
    const c = coords[idx];
    if (!c) continue;
    svg.append(
      svgEl("text", { x: Math.max(padL, Math.min(w - 70, c.x - 24)), y: h - 6, class: "chart-axis" }, [
        document.createTextNode(c.p.date.slice(5)),
      ]),
    );
  }

  host.append(svg);
}

/* === Render: Sortable Semantic Tables (Modern Web Guidance) === */
function buildSortableTable({ id, caption, columns, rows }) {
  const wrapper = el("div", {
    className: "table-wrapper",
    tabindex: "0",
    role: "region",
    "aria-labelledby": `${id}-caption`,
  });

  if (rows.length === 0) {
    wrapper.append(el("p", { className: "empty-state", textContent: "No matching records." }));
    return wrapper;
  }

  const captionEl = el("caption", { id: `${id}-caption`, textContent: caption });
  const headerCells = columns.map((col) => {
    if (!col.sortable) {
      return el("th", { scope: "col", textContent: col.label });
    }
    const btn = el("button", {
      type: "button",
      className: "sort-btn",
      "aria-description": "Sortable",
      textContent: col.label,
    });
    return el("th", { scope: "col", dataset: { type: col.type || "text" } }, [btn]);
  });

  const thead = el("thead", {}, [el("tr", {}, headerCells)]);
  const tbody = el("tbody");

  for (const row of rows) {
    const tr = el("tr", { dataset: { search: row.searchText.toLowerCase() } });
    row.cells.forEach((cell, idx) => {
      const col = columns[idx];
      const tag = idx === 0 ? "th" : "td";
      const attrs = {
        ...(idx === 0 ? { scope: "row" } : {}),
        className: cell.className,
        dataset: {
          label: col.label,
          ...(cell.sortValue !== undefined ? { value: cell.sortValue } : {}),
        },
      };
      if (cell.node) {
        tr.append(el(tag, attrs, [cell.node]));
      } else {
        tr.append(el(tag, { ...attrs, textContent: cell.text ?? "—" }));
      }
    });
    tbody.append(tr);
  }

  const table = el("table", { id, className: "data-table" }, [captionEl, thead, tbody]);

  // Sort handler moving existing <tr> nodes without recreating DOM
  thead.addEventListener("click", (event) => {
    const btn = event.target.closest("button.sort-btn");
    if (!btn) return;
    const th = btn.closest("th");
    if (!th) return;
    const direction = th.getAttribute("aria-sort") === "ascending" ? "descending" : "ascending";
    for (const hCell of thead.rows[0].cells) hCell.removeAttribute("aria-sort");
    th.setAttribute("aria-sort", direction);

    const colIdx = th.cellIndex;
    const colType = th.dataset.type || "text";
    const factor = direction === "ascending" ? 1 : -1;
    const trList = [...tbody.rows];
    const readVal = (r) => r.cells[colIdx]?.dataset.value ?? r.cells[colIdx]?.textContent.trim() ?? "";

    trList.sort((a, b) => {
      const va = readVal(a);
      const vb = readVal(b);
      if (colType === "number") return factor * (Number(va) - Number(vb));
      return factor * collator.compare(va, vb);
    });

    for (const r of trList) {
      if (typeof tbody.moveBefore === "function") {
        tbody.moveBefore(r, null);
      } else {
        tbody.appendChild(r);
      }
    }
    announce(`Sorted ${caption} by ${btn.textContent.trim()}, ${direction}, ${trList.length} rows`);
  });

  wrapper.append(table);
  return wrapper;
}

function workerStatusBadge(status) {
  switch (status) {
    case "Live":
      return el("span", { className: "pill pill-ok", textContent: "Live" });
    case "Stubbed":
      return el("span", { className: "pill pill-danger", textContent: "Stubbed" });
    case "CI-Redeployed":
      return el("span", { className: "pill pill-warn", textContent: "CI-Redeployed" });
    case "Protected-DO":
    case "Protected-Workflow":
    case "Protected-Legacy":
    case "Guard-Self":
      return el("span", { className: "pill pill-info", textContent: status });
    case "Exempt":
      return el("span", { className: "pill pill-soft", textContent: "Exempt" });
    case "Kill-Failed":
      return el("span", { className: "pill pill-danger", textContent: "Kill-Failed" });
    default:
      return el("span", { className: "pill pill-neutral", textContent: status });
  }
}

function renderChipList(items) {
  if (!items || items.length === 0) {
    return el("span", { className: "muted", textContent: "—" });
  }
  return el(
    "div",
    { className: "chip-list" },
    items.map((item) => el("span", { className: "chip", textContent: item })),
  );
}

function renderExplorerTables(snapshot) {
  const query = state.searchQuery.trim().toLowerCase();
  const filterRow = (row) => !query || row.searchText.toLowerCase().includes(query);
  const showFree = getEffectiveViewMode(snapshot) === "free" && Boolean(snapshot.freeTier);

  // 1. Workers tab
  const workersHost = document.getElementById("table-host-workers");
  clearNode(workersHost);
  const workerRows = (snapshot.resources.workers || [])
    .map((w) => {
      const bindingTags = [
        ...w.bindings.d1.map((id) => `D1:${id.slice(0, 8)}`),
        ...w.bindings.kv.map((id) => `KV:${id.slice(0, 8)}`),
        ...w.bindings.r2.map((b) => `R2:${b}`),
        ...w.bindings.doOwned.map((c) => `DO(own):${c}`),
        ...w.bindings.doExternal.map((e) => `DO->${e.scriptName}`),
        ...w.bindings.queueProducers.map((q) => `Q(prod):${q}`),
        ...w.bindings.queueConsumers.map((q) => `Q(cons):${q}`),
        ...(w.bindings.ai ? ["AI"] : []),
      ];

      const actionButtons = [];
      if (w.killedRecord) {
        const restoreBtn = el("button", {
          type: "button",
          className: "btn btn-sm btn-secondary",
          textContent: "Restore",
        });
        restoreBtn.addEventListener("click", () => openRestoreDialog(w.name));
        actionButtons.push(restoreBtn);

        const forgetBtn = el("button", {
          type: "button",
          className: "btn btn-sm btn-ghost",
          textContent: "Forget",
          title: "Remove stuck KILLED record from KV (e.g., if saved version expired)",
        });
        forgetBtn.addEventListener("click", () => handleForgetScript(w.name));
        actionButtons.push(forgetBtn);
      } else if (!w.unstubbableReason && w.inScope) {
        const killBtn = el("button", {
          type: "button",
          className: "btn btn-sm btn-danger-outline",
          textContent: "Stub",
        });
        killBtn.addEventListener("click", () => openKillDialog("single", w.name));
        actionButtons.push(killBtn);
      }

      const maxCpu = Number(w.maxCpuMs || 0);
      const p99Cpu = Number(w.p99CpuMs || 0);
      const cpuPeakText = maxCpu > 0 ? `${maxCpu.toFixed(1)} / ${p99Cpu.toFixed(1)} ms` : "—";
      const cpuDangerThreshold = showFree ? 10 : 10_000;
      const cpuWarnThreshold = showFree ? 7 : 3_000;
      const cpuPeakCls =
        maxCpu > cpuDangerThreshold
          ? "tabular-nums text-danger"
          : maxCpu >= cpuWarnThreshold
            ? "tabular-nums text-warn"
            : "tabular-nums muted";

      return {
        searchText: `${w.name} ${w.status} ${bindingTags.join(" ")} ${w.unstubbableReason || ""}`,
        cells: [
          { text: w.name, className: "mono" },
          { node: workerStatusBadge(w.status), sortValue: w.status },
          { text: fmtNum(w.requests), sortValue: w.requests, className: "tabular-nums" },
          { text: `${fmtNum(w.cpuMs)} ms`, sortValue: w.cpuMs, className: "tabular-nums" },
          { text: cpuPeakText, sortValue: maxCpu, className: cpuPeakCls },
          { node: renderChipList(bindingTags) },
          {
            node:
              actionButtons.length > 0
                ? el("div", { className: "cell-actions" }, actionButtons)
                : el("span", {
                    className: "muted",
                    textContent: w.unstubbableReason ? "Protected" : "Out of scope",
                    title: w.unstubbableReason || "",
                  }),
          },
        ],
      };
    })
    .filter(filterRow);

  workersHost.append(
    buildSortableTable({
      id: "tbl-workers",
      caption: `Workers (${workerRows.length})`,
      columns: [
        { label: "Script", sortable: true, type: "text" },
        { label: "Status", sortable: true, type: "text" },
        { label: "Requests", sortable: true, type: "number" },
        { label: "Total CPU", sortable: true, type: "number" },
        {
          label: showFree ? "Max / P99 CPU (Free 10ms)" : "Max / P99 CPU (Paid 30s)",
          sortable: true,
          type: "number",
        },
        { label: "Bindings", sortable: false },
        { label: "Actions", sortable: false },
      ],
      rows: workerRows,
    }),
  );

  // 2. D1 tab
  const d1Host = document.getElementById("table-host-d1");
  clearNode(d1Host);
  const d1Rows = (snapshot.resources.d1 || [])
    .map((db) => ({
      searchText: `${db.name} ${db.id} ${db.boundWorkers.join(" ")}`,
      cells: [
        { text: db.name, className: "mono" },
        { text: fmtNum(db.rowsRead), sortValue: db.rowsRead, className: "tabular-nums" },
        { text: fmtNum(db.rowsWritten), sortValue: db.rowsWritten, className: "tabular-nums" },
        { text: `${db.accruedGBMo.toFixed(4)} GB-mo`, sortValue: db.accruedGBMo, className: "tabular-nums" },
        {
          text: `${db.projectedEomGBMo.toFixed(4)} GB-mo`,
          sortValue: db.projectedEomGBMo,
          className: "tabular-nums",
        },
        { node: renderChipList(db.boundWorkers) },
      ],
    }))
    .filter(filterRow);

  d1Host.append(
    buildSortableTable({
      id: "tbl-d1",
      caption: `D1 Databases (${d1Rows.length})`,
      columns: [
        { label: "Database", sortable: true, type: "text" },
        { label: "Rows Read", sortable: true, type: "number" },
        { label: "Rows Written", sortable: true, type: "number" },
        { label: "Accrued Storage", sortable: true, type: "number" },
        { label: "Projected EOM", sortable: true, type: "number" },
        { label: "Bound Workers", sortable: false },
      ],
      rows: d1Rows,
    }),
  );

  // 3. KV tab
  const kvHost = document.getElementById("table-host-kv");
  clearNode(kvHost);
  const kvRows = (snapshot.resources.kv || [])
    .map((ns) => ({
      searchText: `${ns.name} ${ns.id} ${ns.boundWorkers.join(" ")}`,
      cells: [
        { text: ns.name, className: "mono" },
        { text: fmtNum(ns.reads), sortValue: ns.reads, className: "tabular-nums" },
        { text: fmtNum(ns.writes + ns.deletes + ns.lists), sortValue: ns.writes + ns.deletes + ns.lists, className: "tabular-nums" },
        { text: `${ns.accruedGBMo.toFixed(4)} GB-mo`, sortValue: ns.accruedGBMo, className: "tabular-nums" },
        { text: `${ns.projectedEomGBMo.toFixed(4)} GB-mo`, sortValue: ns.projectedEomGBMo, className: "tabular-nums" },
        { node: renderChipList(ns.boundWorkers) },
      ],
    }))
    .filter(filterRow);

  kvHost.append(
    buildSortableTable({
      id: "tbl-kv",
      caption: `KV Namespaces (${kvRows.length})`,
      columns: [
        { label: "Namespace", sortable: true, type: "text" },
        { label: "Reads", sortable: true, type: "number" },
        { label: "Write/Del/List", sortable: true, type: "number" },
        { label: "Accrued Storage", sortable: true, type: "number" },
        { label: "Projected EOM", sortable: true, type: "number" },
        { label: "Bound Workers", sortable: false },
      ],
      rows: kvRows,
    }),
  );

  // 4. Durable Objects tab
  const doHost = document.getElementById("table-host-do");
  clearNode(doHost);
  const doRows = (snapshot.resources.durableObjects || [])
    .map((d) => ({
      searchText: `${d.name} ${d.ownerScript} ${d.className} ${d.externalCallers.join(" ")}`,
      cells: [
        { text: d.ownerScript, className: "mono" },
        { text: d.useSqlite ? "SQLite" : "Legacy KV" },
        { text: fmtNum(d.requests), sortValue: d.requests, className: "tabular-nums" },
        { text: `${d.gbSeconds.toFixed(1)} GB-s`, sortValue: d.gbSeconds, className: "tabular-nums" },
        { text: `${d.accruedGBMo.toFixed(4)} GB-mo`, sortValue: d.accruedGBMo, className: "tabular-nums" },
        { node: renderChipList(d.externalCallers) },
      ],
    }))
    .filter(filterRow);

  doHost.append(
    buildSortableTable({
      id: "tbl-do",
      caption: `Durable Objects (${doRows.length})`,
      columns: [
        { label: "Owner Worker", sortable: true, type: "text" },
        { label: "Backend", sortable: true, type: "text" },
        { label: "Requests", sortable: true, type: "number" },
        { label: "Duration", sortable: true, type: "number" },
        { label: "Accrued Storage", sortable: true, type: "number" },
        { label: "External Callers (Stubbable)", sortable: false },
      ],
      rows: doRows,
    }),
  );

  // 5. Pages tab
  const pagesHost = document.getElementById("table-host-pages");
  clearNode(pagesHost);
  const pageRows = (snapshot.resources.pages || [])
    .map((p) => ({
      searchText: p.name,
      cells: [
        { text: p.name, className: "mono" },
        { text: fmtNum(p.requests), sortValue: p.requests, className: "tabular-nums" },
        {
          text: p.cpuTimeP50Ms !== null ? `${p.cpuTimeP50Ms.toFixed(1)} ms (ref only)` : "—",
          sortValue: p.cpuTimeP50Ms ?? -1,
          className: "tabular-nums",
        },
        { node: el("span", { className: "pill pill-info", textContent: "Unstubbable (Pages)" }) },
      ],
    }))
    .filter(filterRow);

  pagesHost.append(
    buildSortableTable({
      id: "tbl-pages",
      caption: `Pages Functions (${pageRows.length})`,
      columns: [
        { label: "Project / Function", sortable: true, type: "text" },
        { label: "Requests (Pooled)", sortable: true, type: "number" },
        { label: "CPU Time P50 (Ref)", sortable: true, type: "number" },
        { label: "Guard Status", sortable: false },
      ],
      rows: pageRows,
    }),
  );

  // 6. Other Services tab
  const otherHost = document.getElementById("table-host-other");
  clearNode(otherHost);
  const otherRows = (snapshot.resources.otherServices || [])
    .map((o) => ({
      searchText: `${o.serviceLabel} ${o.resourceName} ${o.boundWorkers.join(" ")}`,
      cells: [
        { text: o.serviceLabel },
        { text: o.resourceName, className: "mono" },
        { text: o.usageSummary, sortValue: o.primaryValue, className: "tabular-nums" },
        { text: fmtUsd(o.overageUsd, 4), sortValue: o.overageUsd, className: "tabular-nums" },
        { node: renderChipList(o.boundWorkers) },
      ],
    }))
    .filter(filterRow);

  otherHost.append(
    buildSortableTable({
      id: "tbl-other",
      caption: `Other Services (${otherRows.length})`,
      columns: [
        { label: "Service", sortable: true, type: "text" },
        { label: "Resource", sortable: true, type: "text" },
        { label: "Usage", sortable: true, type: "number" },
        { label: "Overage", sortable: true, type: "number" },
        { label: "Mapped Workers", sortable: false },
      ],
      rows: otherRows,
    }),
  );

  // 7. Audit Log tab
  const auditHost = document.getElementById("table-host-audit");
  clearNode(auditHost);
  const auditRows = (state.auditLog || [])
    .map((evt) => ({
      searchText: `${evt.type} ${evt.script || ""} ${evt.summary} ${evt.actor}`,
      cells: [
        { text: fmtDateTime(evt.at), sortValue: evt.at, className: "mono" },
        { node: el("span", { className: "pill pill-neutral", textContent: evt.type }), sortValue: evt.type },
        { text: evt.actor },
        { text: evt.script || "—", className: "mono" },
        { text: evt.summary },
      ],
    }))
    .filter(filterRow);

  auditHost.append(
    buildSortableTable({
      id: "tbl-audit",
      caption: `Audit Log (${auditRows.length} events, max 200)`,
      columns: [
        { label: "Time", sortable: true, type: "text" },
        { label: "Event", sortable: true, type: "text" },
        { label: "Actor", sortable: true, type: "text" },
        { label: "Script", sortable: true, type: "text" },
        { label: "Summary", sortable: false },
      ],
      rows: auditRows,
    }),
  );
}

/* === Render: Native Spend Policies === */
function renderNativePolicies(snapshot) {
  const np = snapshot.nativeSpendPolicies;
  const badge = document.getElementById("policies-status-badge");
  const detail = document.getElementById("policies-detail");
  const list = document.getElementById("policies-list");
  clearNode(list);

  if (np.status === "available") {
    const enabledCount = np.policies.filter(
      (p) => p.enabled !== false && p.status !== "disabled",
    ).length;
    badge.className = enabledCount > 0 ? "pill pill-ok" : "pill pill-warn";
    badge.textContent = `Connected (${enabledCount}/${np.policies.length} active)`;
    detail.textContent =
      np.policies.length === 0
        ? "Token has Billing: Read, and no native spend policies are configured yet."
        : "Cloudflare Native Spend Policies detected on this account:";
    for (const p of np.policies) {
      const limitStr = typeof p.limitUsd === "number" ? `$${p.limitUsd.toFixed(2)}` : "$?";
      const actionStr = p.action ? ` · ${p.action}` : "";
      const balanceStr =
        typeof p.balanceUsd === "number" ? ` · used $${p.balanceUsd.toFixed(2)}` : "";
      const statusStr = p.status || (p.enabled === false ? "disabled" : "active");
      list.append(
        el("span", {
          className: "chip",
          textContent: `${p.product || p.name || "policy"}: ${limitStr}${actionStr}${balanceStr} (${statusStr})`,
        }),
      );
    }
  } else if (np.status === "missing_permission") {
    badge.className = "pill pill-warn";
    badge.textContent = "Billing: Read Missing";
    detail.textContent = np.detail || "Grant Account Billing: Read on CF_API_TOKEN to view live policies here.";
  } else {
    badge.className = "pill pill-danger";
    badge.textContent = "Unavailable";
    detail.textContent = np.detail || "Unable to read native spend policies.";
  }

  document.getElementById("cmd-do").textContent = np.recommendedCommands.durableObjects;
  document.getElementById("cmd-workers").textContent = np.recommendedCommands.workers;
}

function renderAll() {
  if (!state.snapshot) return;
  renderHeaderAndBudget(state.snapshot);
  renderServicesGrid(state.snapshot);
  renderTrendChart();
  renderExplorerTables(state.snapshot);
  renderNativePolicies(state.snapshot);
}

/* === Data Loading === */
async function loadDashboardData(refresh = false) {
  const overviewPath = refresh ? "/api/overview?refresh=1" : "/api/overview";
  const [overviewRes, historyRes] = await Promise.all([
    apiJson(overviewPath),
    apiJson("/api/history"),
  ]);
  state.snapshot = overviewRes.snapshot;
  state.daily = historyRes.daily || [];
  state.auditLog = historyRes.auditLog || [];
  renderAll();
}

/* === Tabs (Roving tabindex + hidden="until-found" + beforematch) === */
function selectTab(tabName, moveFocus = false) {
  state.activeTab = tabName;
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  for (const tab of tabs) {
    const selected = tab.dataset.tab === tabName;
    tab.setAttribute("aria-selected", String(selected));
    tab.setAttribute("tabindex", selected ? "0" : "-1");
    if (selected && moveFocus) {
      tab.focus();
      tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    const panel = document.getElementById(`panel-${tab.dataset.tab}`);
    if (panel) {
      if (selected) {
        panel.removeAttribute("hidden");
      } else {
        panel.setAttribute("hidden", "until-found");
      }
    }
  }
}

function initTabs() {
  const tablist = document.querySelector('[role="tablist"]');
  const tabs = [...tablist.querySelectorAll('[role="tab"]')];

  tablist.addEventListener("click", (e) => {
    const tab = e.target.closest('[role="tab"]');
    if (tab?.dataset.tab) selectTab(tab.dataset.tab, false);
  });

  tablist.addEventListener("keydown", (e) => {
    const idx = tabs.indexOf(document.activeElement);
    if (idx === -1) return;
    let next = idx;
    if (e.key === "ArrowRight") next = (idx + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    else return;
    e.preventDefault();
    selectTab(tabs[next].dataset.tab, true);
  });

  // Sync tab selection if browser find-in-page matches inside hidden="until-found" panel
  for (const panel of document.querySelectorAll('[role="tabpanel"]')) {
    panel.addEventListener("beforematch", () => {
      const tabName = panel.id.replace("panel-", "");
      selectTab(tabName, false);
    });
  }
}

/* === Dialog Helpers & Actions === */
function installDialogLightDismissFallback() {
  if ("closedBy" in HTMLDialogElement.prototype) return;
  const isOutside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let downOutside = false;
    dialog.addEventListener("pointerdown", (e) => {
      downOutside = isOutside(e, dialog);
    });
    dialog.addEventListener("pointerup", (e) => {
      if (downOutside && isOutside(e, dialog)) dialog.close();
    });
  }
}

function openHeadroomDialog() {
  const dlg = document.getElementById("dialog-headroom");
  const ov = state.snapshot?.budget?.override;
  document.getElementById("input-extra-usd").value = String(ov?.extraOverageUsd ?? 1.0);
  document.getElementById("input-exempt-scripts").value = (ov?.exemptScripts ?? []).join(", ");
  document.getElementById("input-override-note").value = ov?.note ?? "";
  dlg.showModal();
}

function updateRestoreTargetInfo() {
  const script = document.getElementById("select-restore-script").value;
  const killed = state.snapshot?.killed || {};
  const redeployedRadio = document.getElementById("radio-restore-redeployed");
  const prevMeta = document.getElementById("restore-previous-meta");
  const redepMeta = document.getElementById("restore-redeployed-meta");

  if (script === "__ALL__") {
    const anyRedep = Object.values(killed).some((k) => k.redeployedVersion?.length);
    prevMeta.textContent = "Restores each Worker to its pre-kill version";
    redepMeta.textContent = anyRedep
      ? "Available for Workers with CI-redeployed versions"
      : "No CI-redeployed versions recorded";
    redeployedRadio.disabled = !anyRedep;
    if (!anyRedep) document.querySelector('input[name="restore-target"][value="previous"]').checked = true;
    return;
  }

  const rec = Object.hasOwn(killed, script) ? killed[script] : null;
  prevMeta.textContent = rec?.previous?.[0]?.version_id
    ? `Version ${rec.previous[0].version_id.slice(0, 12)}… (killed ${fmtDateTime(rec.killedAt)})`
    : "Original pre-kill version";

  if (rec?.redeployedVersion?.length) {
    redeployedRadio.disabled = false;
    redepMeta.textContent = `Version ${rec.redeployedVersion[0].version_id.slice(0, 12)}… (CI at ${fmtDateTime(rec.redeployedAt)})`;
  } else {
    redeployedRadio.disabled = true;
    redepMeta.textContent = "No CI-redeployed version saved for this Worker";
    document.querySelector('input[name="restore-target"][value="previous"]').checked = true;
  }
}

function openRestoreDialog(preselectScript = null) {
  const killed = state.snapshot?.killed || {};
  const names = Object.keys(killed);
  if (names.length === 0) {
    showBanner("No Workers are currently stubbed.", "ok");
    return;
  }

  const select = document.getElementById("select-restore-script");
  clearNode(select);
  select.append(el("option", { value: "__ALL__", textContent: `All stubbed Workers (${names.length})` }));
  for (const name of names) {
    const rec = Object.hasOwn(killed, name) ? killed[name] : null;
    const status = rec?.redeployedVersion?.length ? " [CI-Redeployed]" : "";
    select.append(el("option", { value: name, textContent: `${name}${status}` }));
  }
  select.value = preselectScript && names.includes(preselectScript) ? preselectScript : "__ALL__";

  const budget = state.snapshot?.budget;
  const aboveThreshold =
    state.snapshot?.planMode !== "free" &&
    budget &&
    budget.totalOverageUsd >= budget.effectiveSoftKillUsd;
  document.getElementById("restore-threshold-warning").hidden = !aboveThreshold;

  updateRestoreTargetInfo();
  document.getElementById("dialog-restore").showModal();
}

function openKillDialog(mode, scriptName = null) {
  state.killContext = { mode, scriptName };
  const dlg = document.getElementById("dialog-kill");
  const title = document.getElementById("dialog-kill-title");
  const desc = document.getElementById("dialog-kill-desc");
  const confirmField = document.getElementById("kill-confirm-field");
  const confirmInput = document.getElementById("input-kill-confirm");
  const submitBtn = document.getElementById("btn-kill-submit");

  confirmInput.value = "";
  if (mode === "all") {
    title.textContent = "Emergency Kill-All (Stub All In-Scope Workers)";
    desc.textContent =
      "This immediately stubs every stubbable in-scope Worker (excluding SELF_SCRIPT_NAME and exemptScripts). Protected DO/Workflow Workers remain live.";
    confirmField.hidden = false;
    confirmInput.required = true;
    submitBtn.textContent = "Execute KILL_ALL";
  } else {
    title.textContent = `Stub Worker "${scriptName}"`;
    desc.textContent =
      "Replaces the live deployment with the 503 spend-guard stub and saves the current version in KV for instant restore.";
    confirmField.hidden = true;
    confirmInput.required = false;
    submitBtn.textContent = `Stub ${scriptName}`;
  }
  dlg.showModal();
}

async function handleForgetScript(scriptName) {
  try {
    await apiJson("/api/forget", {
      method: "POST",
      body: JSON.stringify({ script: scriptName }),
    });
    showBanner(`Cleared KILLED:${scriptName} record from KV.`, "ok");
    await loadDashboardData(true);
  } catch (err) {
    showBanner(`Forget failed: ${err.message}`, "error");
  }
}

/* === Event Wiring === */
function wireEvents() {
  installDialogLightDismissFallback();
  initTabs();

  // Plan view mode switcher (Free Tier Quotas <-> Paid $5 Simulation)
  for (const btn of document.querySelectorAll("[data-view-mode]")) {
    btn.addEventListener("click", () => {
      state.viewMode = btn.dataset.viewMode;
      if (state.snapshot) {
        renderHeaderAndBudget(state.snapshot);
        renderServicesGrid(state.snapshot);
        announce(
          state.viewMode === "free"
            ? "Switched view to Free Tier Quotas"
            : "Switched view to Paid $5 Simulation",
        );
      }
    });
  }

  // Reset dialog returnValue on close (Modern Web Guidance)
  for (const dlg of document.querySelectorAll("dialog")) {
    dlg.addEventListener("close", () => {
      dlg.returnValue = "";
    });
  }

  // Login form
  document.getElementById("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const keyInput = document.getElementById("login-key");
    const submitBtn = document.getElementById("login-submit");
    submitBtn.disabled = true;
    try {
      await apiJson("/auth/login", {
        method: "POST",
        body: JSON.stringify({ key: keyInput.value }),
      });
      keyInput.value = "";
      showDashboard();
      try {
        await loadDashboardData(false);
      } catch (loadErr) {
        if (loadErr.message !== "Unauthorized") {
          showBanner(`Signed in, but failed to load usage data: ${loadErr.message}`, "error");
        }
      }
    } catch (err) {
      showLogin(err.message);
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Topbar actions
  document.getElementById("btn-refresh").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    hideBanner();
    try {
      await loadDashboardData(true);
      showBanner("Live read-only usage refreshed from Cloudflare.", "ok");
    } catch (err) {
      showBanner(`Refresh failed: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById("btn-dry-check").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    hideBanner();
    try {
      const res = await apiJson("/api/check", {
        method: "POST",
        body: JSON.stringify({ dryRun: true }),
      });
      state.snapshot = res.snapshot;
      const historyRes = await apiJson("/api/history");
      state.daily = historyRes.daily || [];
      state.auditLog = historyRes.auditLog || [];
      renderAll();
      if (res.snapshot.planMode === "free" && res.snapshot.freeTier) {
        const ft = res.snapshot.freeTier;
        showBanner(
          `Free-mode dry check completed (Today: ${ft.todayStatus.toUpperCase()}, Advisor: ${ft.upgradeAdvisor.verdict.replace("_", " ").toUpperCase()}).`,
          ft.todayStatus === "ok" ? "ok" : "warn",
        );
      } else {
        const count = (res.snapshot.lastActions || []).length;
        showBanner(
          `Dry-run check completed (stage: ${res.snapshot.budget.stage.toUpperCase()}, ${count} simulated action(s)).`,
          "ok",
        );
      }
    } catch (err) {
      showBanner(`Dry check failed: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById("btn-headroom").addEventListener("click", openHeadroomDialog);
  document.getElementById("btn-override-edit").addEventListener("click", openHeadroomDialog);
  document.getElementById("btn-override-clear").addEventListener("click", async () => {
    try {
      await apiJson("/api/budget-override", { method: "POST", body: JSON.stringify({ clear: true }) });
      showBanner("Cleared mid-cycle override; reverted to base budget.", "ok");
      await loadDashboardData(false);
    } catch (err) {
      showBanner(`Clear override failed: ${err.message}`, "error");
    }
  });

  document.getElementById("btn-restore-open").addEventListener("click", () => openRestoreDialog(null));
  document.getElementById("btn-kill-all-open").addEventListener("click", () => openKillDialog("all"));

  document.getElementById("btn-logout").addEventListener("click", async () => {
    await fetch("/auth/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
    state.snapshot = null;
    showLogin();
  });

  // Chart metric switcher
  for (const btn of document.querySelectorAll("[data-chart-metric]")) {
    btn.addEventListener("click", () => {
      state.chartMetric = btn.dataset.chartMetric;
      for (const b of document.querySelectorAll("[data-chart-metric]")) {
        b.setAttribute("aria-pressed", String(b === btn));
      }
      renderTrendChart();
    });
  }

  // Search filter
  document.getElementById("explorer-search").addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    if (state.snapshot) renderExplorerTables(state.snapshot);
  });

  // Copy CLI commands
  for (const btn of document.querySelectorAll("[data-copy-target]")) {
    btn.addEventListener("click", async () => {
      const targetEl = document.getElementById(btn.dataset.copyTarget);
      if (!targetEl) return;
      try {
        await navigator.clipboard.writeText(targetEl.textContent || "");
        const prev = btn.textContent;
        btn.textContent = "Copied!";
        announce("CLI command copied to clipboard");
        setTimeout(() => {
          btn.textContent = prev;
        }, 1600);
      } catch {
        showBanner("Clipboard write unavailable; copy the command manually.", "warn");
      }
    });
  }

  // Headroom modal
  document.getElementById("btn-headroom-cancel").addEventListener("click", () => {
    document.getElementById("dialog-headroom").close();
  });
  document.getElementById("btn-headroom-clear").addEventListener("click", async () => {
    try {
      await apiJson("/api/budget-override", { method: "POST", body: JSON.stringify({ clear: true }) });
      document.getElementById("dialog-headroom").close();
      showBanner("Cleared mid-cycle override.", "ok");
      await loadDashboardData(false);
    } catch (err) {
      showBanner(`Clear failed: ${err.message}`, "error");
    }
  });
  document.getElementById("form-headroom").addEventListener("submit", async (e) => {
    e.preventDefault();
    const extraOverageUsd = Number(document.getElementById("input-extra-usd").value);
    const exemptRaw = document.getElementById("input-exempt-scripts").value;
    const exemptScripts = exemptRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const note = document.getElementById("input-override-note").value.trim();

    try {
      await apiJson("/api/budget-override", {
        method: "POST",
        body: JSON.stringify({ extraOverageUsd, exemptScripts, note }),
      });
      document.getElementById("dialog-headroom").close();
      showBanner(`Saved mid-cycle override (+$${extraOverageUsd.toFixed(2)}).`, "ok");
      await loadDashboardData(false);
    } catch (err) {
      showBanner(`Save override failed: ${err.message}`, "error");
    }
  });

  // Restore modal
  document.getElementById("select-restore-script").addEventListener("change", updateRestoreTargetInfo);
  document.getElementById("btn-restore-cancel").addEventListener("click", () => {
    document.getElementById("dialog-restore").close();
  });
  document.getElementById("btn-restore-open-headroom").addEventListener("click", () => {
    document.getElementById("dialog-restore").close();
    openHeadroomDialog();
  });
  document.getElementById("form-restore").addEventListener("submit", async (e) => {
    e.preventDefault();
    const script = document.getElementById("select-restore-script").value;
    const target =
      document.querySelector('input[name="restore-target"]:checked')?.value || "previous";
    const body = script === "__ALL__" ? { all: true, target } : { script, target };

    try {
      const res = await apiJson("/api/restore", { method: "POST", body: JSON.stringify(body) });
      document.getElementById("dialog-restore").close();
      const results = res.results || [];
      const okCount = results.filter((r) => r.restored).length;
      const failed = results.filter((r) => !r.restored && !r.skipped);
      if (failed.length > 0) {
        const errSummary = failed.map((f) => `${f.script}: ${f.error || "failed"}`).join("; ");
        showBanner(
          `Restore (${target}): ${okCount} succeeded, ${failed.length} failed — ${errSummary}`,
          okCount > 0 ? "warn" : "error",
        );
      } else if (res.warning === "overage_still_above_threshold") {
        showBanner(`Restored ${okCount} Worker(s) (${target}), WARNING: ${res.warningDetail}`, "warn");
      } else {
        showBanner(`Restored ${okCount} Worker(s) using "${target}" version.`, "ok");
      }
      await loadDashboardData(true);
    } catch (err) {
      showBanner(`Restore failed: ${err.message}`, "error");
    }
  });

  // Kill / Kill-All modal
  document.getElementById("btn-kill-cancel").addEventListener("click", () => {
    document.getElementById("dialog-kill").close();
  });
  document.getElementById("form-kill").addEventListener("submit", async (e) => {
    e.preventDefault();
    const ctx = state.killContext;
    if (!ctx) return;
    const reason = document.getElementById("input-kill-reason").value.trim();

    try {
      if (ctx.mode === "all") {
        const confirm = document.getElementById("input-kill-confirm").value.trim();
        const res = await apiJson("/api/kill-all", {
          method: "POST",
          body: JSON.stringify({ confirm, reason }),
        });
        document.getElementById("dialog-kill").close();
        const errors = (res.actions || []).filter((a) => a.action === "error");
        if (errors.length > 0) {
          showBanner(
            `Emergency KILL_ALL completed with ${errors.length} error(s): ${errors.map((x) => `${x.script} (${x.detail || "error"})`).join("; ")}`,
            "error",
          );
        } else {
          showBanner("Emergency KILL_ALL executed.", "warn");
        }
      } else {
        const res = await apiJson("/api/kill", {
          method: "POST",
          body: JSON.stringify({ script: ctx.scriptName, reason }),
        });
        document.getElementById("dialog-kill").close();
        if (!res.ok) {
          showBanner(
            `Could not stub ${ctx.scriptName}: ${res.result?.action || "error"}${res.result?.detail ? ` — ${res.result.detail}` : ""}`,
            "error",
          );
        } else {
          showBanner(`Stubbed ${ctx.scriptName}: ${res.result?.action || "done"}.`, "warn");
        }
      }
      await loadDashboardData(true);
    } catch (err) {
      showBanner(`Kill action failed: ${err.message}`, "error");
    }
  });
}

async function bootstrap() {
  wireEvents();
  try {
    const session = await fetch("/auth/session", { credentials: "same-origin" }).then((r) =>
      r.json(),
    );
    if (session?.authenticated) {
      showDashboard();
      try {
        await loadDashboardData(false);
      } catch (loadErr) {
        if (loadErr.message !== "Unauthorized") {
          showBanner(`Failed to load dashboard data: ${loadErr.message}`, "error");
        }
      }
    } else {
      showLogin(session?.error || "");
    }
  } catch (err) {
    showLogin(err instanceof Error ? err.message : "Unable to check session");
  }
}

bootstrap();
