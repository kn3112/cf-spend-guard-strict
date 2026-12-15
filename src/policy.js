// Paid-plan estimates, not invoice data. All thresholds are account-wide.
export const METRICS = {
  rowsRead: { included: 25e9, rate: 0.001, stop: 15e9 },
  rowsWritten: { included: 50e6, rate: 1, stop: 30e6 },
  requests: { included: 10e6, rate: 0.30, stop: 7e6 },
};
export function number(value, name) {
  if (value === null || value === undefined || value === "" || !["number","string"].includes(typeof value)) throw Error("missing " + name);
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw Error("invalid " + name);
  return n;
}
export function periodStart(now, day) {
  day = number(day, "BILLING_DAY");
  if (!Number.isInteger(day) || day < 1 || day > 28) throw Error("BILLING_DAY must be 1–28 UTC");
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day));
  if (d > now) d.setUTCMonth(d.getUTCMonth() - 1);
  return d;
}
export function config(env) {
  const limits = {
    rowsRead: number(env.MAX_D1_ROWS_READ ?? METRICS.rowsRead.stop, "MAX_D1_ROWS_READ"),
    rowsWritten: number(env.MAX_D1_ROWS_WRITTEN ?? METRICS.rowsWritten.stop, "MAX_D1_ROWS_WRITTEN"),
    requests: number(env.MAX_WORKER_REQUESTS ?? METRICS.requests.stop, "MAX_WORKER_REQUESTS"),
  };
  for (const k of Object.keys(limits)) if (limits[k] <= 0 || limits[k] > METRICS[k].included) throw Error("unsafe threshold: " + k);
  const budget = number(env.MAX_ESTIMATED_OVERAGE_USD ?? 0.2, "MAX_ESTIMATED_OVERAGE_USD");
  const horizon = number(env.PREDICT_MINUTES ?? 15, "PREDICT_MINUTES");
  if (budget <= 0 || budget > 1 || horizon < 5 || horizon > 60) throw Error("unsafe budget or horizon");
  if (!["true","false"].includes(env.DRY_RUN)) throw Error("DRY_RUN must be true or false");
  return {limits, budget, horizon};
}
export function aggregate(data) {
  function sum(rows, fields) {
    if (!Array.isArray(rows) || rows.length >= 10000) throw Error("missing or truncated analytics");
    const out = Object.fromEntries(fields.map(k => [k,0]));
    for (const row of rows) for (const k of fields) out[k] += number(row?.sum?.[k], k);
    return out;
  }
  return {...sum(data?.d1, ["rowsRead","rowsWritten"]), ...sum(data?.workers, ["requests"])};
}
export function evaluate(totals, previous, now, period, cfg) {
  const reasons = [], warnings = [], projected = {};
  const elapsed = previous && previous.period === period ? (now - previous.at)/60000 : 0;
  let overage = 0;
  for (const [k,m] of Object.entries(METRICS)) {
    const n = number(totals[k], k);
    const prior = elapsed > 0 && elapsed <= 30 ? number(previous.totals[k], k) : n;
    projected[k] = n + (elapsed > 0 && elapsed <= 30 ? Math.max(0,n-prior)/elapsed*cfg.horizon : 0);
    overage += Math.max(0,n-m.included)/1e6*m.rate;
    if (n >= cfg.limits[k]) reasons.push(k + ":threshold");
    else if (projected[k] >= cfg.limits[k]) reasons.push(k + ":forecast");
    else if (n >= cfg.limits[k]*0.7) warnings.push(k + ":warning");
    if (elapsed > 0 && elapsed <= 30 && n < prior) warnings.push(k + ":counter-decreased");
  }
  if (overage >= cfg.budget) reasons.push("estimated-overage");
  return {reasons, warnings, projected, estimatedOverageUsd: overage};
}
