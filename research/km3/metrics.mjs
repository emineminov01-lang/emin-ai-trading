// KM3 research — metrics, drawdown, monthly series, block bootstrap and Holm correction (pure).
import { SPEC } from "./spec.mjs";

const monthKey = (t) => {
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};
const yearKey = (t) => String(new Date(t).getUTCFullYear());

export function maxDrawdown(trades, key = "netR") {
  const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime);
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const t of sorted) {
    eq += t[key];
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return dd;
}

export function summarize(trades, key = "netR") {
  const n = trades.length;
  const sum = (f) => trades.reduce((s, t) => s + f(t), 0);
  const pos = sum((t) => (t[key] > 0 ? t[key] : 0));
  const neg = -sum((t) => (t[key] < 0 ? t[key] : 0));
  const exits = {};
  for (const t of trades) exits[t.status] = (exits[t.status] ?? 0) + 1;
  const total = sum((t) => t[key]);
  return {
    n,
    wins: trades.filter((t) => t[key] > 0).length,
    winRate: n ? trades.filter((t) => t[key] > 0).length / n : null,
    avgGrossR: n ? sum((t) => t.grossR) / n : null,
    avgNetR: n ? total / n : null,
    totalNetR: total,
    totalNoFunding: sum((t) => t.netNoFunding),
    total2x: sum((t) => t.net2x),
    totalFundingR: sum((t) => t.fundingR),
    totalCostR: sum((t) => t.costR),
    profitFactor: neg > 0 ? pos / neg : pos > 0 ? Infinity : null,
    maxDDR: maxDrawdown(trades, key),
    // with 1 % risk per trade (simple, non-compounded): return and drawdown in % of starting equity
    returnPct: total * SPEC.risk.perTradePct,
    maxDDPct: maxDrawdown(trades, key) * SPEC.risk.perTradePct,
    avgHours: n ? sum((t) => (t.exitTime - t.entryTime) / 3600_000) / n : null,
    avgRiskPct: n ? sum((t) => t.riskPct) / n : null,
    ambiguousTrades: trades.filter((t) => t.ambiguousHours > 0).length,
    resolvedTrades: trades.filter((t) => t.resolvedHours > 0).length,
    exits,
    flag: n < SPEC.decision.noInterpretBelow ? "YORUMLANMAZ" : n < SPEC.decision.minTrades ? "YETERSİZ ÖRNEKLEM" : null,
  };
}

export const inPeriod = (trades, p) => trades.filter((t) => t.entryTime >= SPEC.periods[p].from && t.entryTime < SPEC.periods[p].to);

export function breakdown(trades) {
  const by = (f) => {
    const m = {};
    for (const t of trades) (m[f(t)] ??= []).push(t);
    return Object.fromEntries(Object.entries(m).sort().map(([k, v]) => [k, summarize(v)]));
  };
  return { all: summarize(trades), symbol: by((t) => t.symbol), dir: by((t) => t.dir), year: by((t) => yearKey(t.entryTime)) };
}

// Monthly net R (sum over the trades that CLOSED in that month), every month of the period included (0 if none).
export function monthly(trades, p, key = "netR") {
  const { from, to } = SPEC.periods[p];
  const m = new Map();
  for (let d = new Date(from); d.getTime() < to; d.setUTCMonth(d.getUTCMonth() + 1)) m.set(monthKey(d.getTime()), 0);
  for (const t of trades) {
    const k = monthKey(t.exitTime);
    if (m.has(k) && t.entryTime >= from && t.entryTime < to) m.set(k, m.get(k) + t[key]);
  }
  return [...m.values()];
}

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Moving-block bootstrap of the mean of a series (months are serially dependent). Returns mean, 95 % CI, two-sided p.
export function blockBootstrapMean(series, { resamples = SPEC.decision.bootstrap.resamples, block = SPEC.decision.bootstrap.blockMonths, seed = SPEC.decision.bootstrap.seed } = {}) {
  const n = series.length;
  const mean = n ? series.reduce((a, b) => a + b, 0) / n : NaN;
  if (n < 2) return { mean, lo: NaN, hi: NaN, p: NaN, n };
  const r = rng(seed);
  const means = new Float64Array(resamples);
  for (let b = 0; b < resamples; b++) {
    let s = 0;
    let c = 0;
    while (c < n) {
      const start = Math.floor(r() * (n - block + 1));
      for (let j = 0; j < block && c < n; j++, c++) s += series[start + j];
    }
    means[b] = s / n;
  }
  means.sort();
  const q = (x) => means[Math.min(resamples - 1, Math.max(0, Math.floor(x * resamples)))];
  // p: share of centred bootstrap means at least as extreme as the observed mean
  let ext = 0;
  for (const m of means) if (Math.abs(m - mean) >= Math.abs(mean)) ext++;
  return { mean, lo: q(0.025), hi: q(0.975), p: (ext + 1) / (resamples + 1), n };
}

// Cluster (month) bootstrap CI of the average net R per trade.
export function avgRCI(trades, { resamples = SPEC.decision.bootstrap.resamples, seed = SPEC.decision.bootstrap.seed } = {}) {
  const groups = new Map();
  for (const t of trades) {
    const k = monthKey(t.exitTime);
    const g = groups.get(k) ?? { s: 0, n: 0 };
    g.s += t.netR;
    g.n++;
    groups.set(k, g);
  }
  const gs = [...groups.values()];
  if (gs.length < 2) return { lo: NaN, hi: NaN };
  const r = rng(seed);
  const v = new Float64Array(resamples);
  for (let b = 0; b < resamples; b++) {
    let s = 0;
    let n = 0;
    for (let i = 0; i < gs.length; i++) {
      const g = gs[Math.floor(r() * gs.length)];
      s += g.s;
      n += g.n;
    }
    v[b] = n ? s / n : 0;
  }
  v.sort();
  return { lo: v[Math.floor(0.025 * resamples)], hi: v[Math.floor(0.975 * resamples)] };
}

// Paired comparison X − A on monthly net R (1 % risk → % of equity per month).
export function compareMonthly(tradesX, tradesA, p, key = "netR") {
  const x = monthly(tradesX, p, key);
  const a = monthly(tradesA, p, key);
  const diff = x.map((v, i) => (v - a[i]) * SPEC.risk.perTradePct);
  return blockBootstrapMean(diff);
}

export function holm(ps) {
  const idx = ps.map((p, i) => [p, i]).sort((a, b) => a[0] - b[0]);
  const out = new Array(ps.length);
  let prev = 0;
  idx.forEach(([p, i], r) => {
    const adj = Math.min(1, Math.max(prev, (ps.length - r) * p));
    out[i] = adj;
    prev = adj;
  });
  return out;
}
