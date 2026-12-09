// EMIN AI TRADING — learning from historical candles for the chart AI (dataset, chronological split,
// walk-forward backtest, drift monitoring). Pure functions: shared by the server and the tests.
// Analysis and simulation only — nothing here places an order.
//
// Leakage rules:
//   • Features of candle i come from analyzeAt(ctx, i), which reads candles 0..i only.
//   • The label of candle i (forward move over HORIZON bars) becomes known at candle i + HORIZON.
//     Train / test are split in time with an embargo of HORIZON bars, so no test candle is used by a
//     training label.
//   • In the walk-forward backtest, a fold learns only from simulated trades that CLOSED before the
//     fold's first candle, then trades the fold. Unresolved trades stay OPEN and are never counted.
// Trades are simulated with the same plan as the spot signals (engine.js): 1/3 at TP1, TP2, TP3, stop to
// entry after TP1 and to TP1 after TP2, stop first when one candle touches both, expiry after
// EXPIRY_CANDLES.
// Costs (PR #15): every simulated trade also carries a net result after a fixed Binance spot fee and slippage
// per side (COSTS, set a priori — never fitted to test data). Learning and all *Net statistics use the net
// result; the learned and the non-learning engine are measured on the same fold candles, the same simulated
// trades and the same one-position rule.
import { EXPIRY_CANDLES, evaluateRecord, newSignalRecord, performanceStats, reverseRecord } from "./engine.js";
import { MIN_CHART_CANDLES, PATTERN_LABEL, analyzeAt, buildContext } from "./chart-patterns.js";

export const HORIZON = { "15m": 16, "1h": 24 };
export const TRAIN_FRACTION = 0.7;
export const WF = { minTrainBars: 400, folds: 5 };
export const CONF_THRESHOLDS = [0, 40, 50, 60];
export const CONF_BUCKETS = [
  [0, 40],
  [40, 55],
  [55, 70],
  [70, 101],
];
export const MIN_CALIBRATION_N = 30;
// Fewer closed trades than this: a result is shown, but never as a reliable success.
export const MIN_RELIABLE_N = 30;
// Per side, in % of price: Binance spot taker fee 0.1 % and an assumed 0.05 % slippage (entry and exit).
export const COSTS = { feePct: 0.1, slippagePct: 0.05 };

const round = (x, d = 4) => (Number.isFinite(x) ? Number(x.toFixed(d)) : null);

// ---------------------------------------------------------------------------
// Dataset
// ---------------------------------------------------------------------------

// One row per closed candle after warm-up. Pattern events are counted once (the first candle on which
// the pattern is CONFIRMED). `label` is null when the horizon is not complete yet.
export function buildDataset(candles, tf, ctx = buildContext(candles)) {
  const H = HORIZON[tf] ?? 16;
  const rows = [];
  const analyses = new Array(candles.length).fill(null);
  const seen = new Set();
  for (let i = MIN_CHART_CANDLES - 1; i < candles.length; i++) {
    const a = analyzeAt(ctx, i);
    analyses[i] = a;
    const events = [];
    for (const p of a.confirmed) {
      if (!p.dir) continue;
      const key = `${p.type}-${p.index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      events.push({ type: p.type, dir: p.dir });
    }
    const atr = a.indicators.atr;
    const label =
      i + H < candles.length && atr > 0
        ? { fwdAtr: round((candles[i + H].close - candles[i].close) / atr, 3), fwdPct: round(((candles[i + H].close - candles[i].close) / candles[i].close) * 100, 3), availableAt: candles[i + H].closeTime }
        : null;
    rows.push({
      i,
      openTime: candles[i].openTime,
      closeTime: candles[i].closeTime,
      action: a.decision.action,
      candidate: a.decision.candidate,
      confidence: a.decision.scores.confidence,
      composite: a.decision.scores.composite,
      trend: a.trend.direction,
      rsi: round(a.indicators.rsi, 2),
      volRatio: a.indicators.volume.ratio,
      events,
      label,
    });
  }
  return { rows, analyses, horizon: H, ctx };
}

// Compact table for storage (columns + arrays).
export const DATASET_COLUMNS = ["openTime", "action", "candidate", "confidence", "composite", "trend", "rsi", "volRatio", "events", "fwdAtr", "fwdPct"];
export function datasetTable(rows) {
  return {
    columns: DATASET_COLUMNS,
    rows: rows.map((r) => [r.openTime, r.action, r.candidate, r.confidence, r.composite, r.trend, r.rsi, r.volRatio, r.events.map((e) => e.type).join("|"), r.label?.fwdAtr ?? null, r.label?.fwdPct ?? null]),
  };
}

// Chronological split with an embargo: test rows start after the last price a training label used.
export function chronoSplit(rows, horizon, frac = TRAIN_FRACTION) {
  const labeled = rows.filter((r) => r.label);
  const cut = Math.floor(labeled.length * frac);
  const train = labeled.slice(0, cut);
  const lastTrain = train[train.length - 1];
  const test = lastTrain ? labeled.filter((r) => r.i > lastTrain.i + horizon) : [];
  const span = (list) => (list.length ? { n: list.length, from: list[0].openTime, to: list[list.length - 1].closeTime } : { n: 0, from: null, to: null });
  return { train, test, embargoBars: horizon, trainRange: span(train), testRange: span(test), trainLabelsEndAt: lastTrain?.label.availableAt ?? null };
}

// How each pattern relates to the move that followed (in ATR units, in the pattern's direction).
export function patternOutcomes(rows) {
  const m = new Map();
  for (const r of rows) {
    if (!r.label) continue;
    for (const e of r.events) {
      if (!m.has(e.type)) m.set(e.type, { n: 0, hits: 0, sum: 0 });
      const s = m.get(e.type);
      const mv = e.dir * r.label.fwdAtr;
      s.n++;
      s.sum += mv;
      if (mv > 0) s.hits++;
    }
  }
  const out = {};
  for (const [k, s] of m) out[k] = { n: s.n, hitRate: s.n ? round(s.hits / s.n, 3) : null, avgMoveAtr: s.n ? round(s.sum / s.n, 3) : null };
  return out;
}

// ---------------------------------------------------------------------------
// Trade simulation
// ---------------------------------------------------------------------------

export function signalFromAnalysis(a) {
  const d = a.decision;
  if (d.action !== "LONG" && d.action !== "SHORT") return null;
  return { direction: d.action, entry: a.close, levels: d.levels, atr: a.indicators.atr, rsi: a.indicators.rsi, candleOpenTime: a.openTime, candleCloseTime: a.closeTime };
}

// Round-trip cost of a trade in R: entry and exit each pay fee + slippage on the position's notional.
export function tradeCostR(rec, costs = COSTS) {
  const risk = rec?.risk > 0 ? rec.risk : Math.abs((rec?.entry ?? 0) - (rec?.sl ?? 0));
  if (!(risk > 0) || !Number.isFinite(rec?.entry)) return 0;
  return round((rec.entry * 2 * (costs.feePct + costs.slippagePct)) / 100 / risk, 4);
}

// Result used for learning and net statistics: net R when known, otherwise the gross R.
const tradeR = (t) => (Number.isFinite(t.netR) ? t.netR : t.rec.r);

// Every LONG/SHORT decision simulated on the candles that came after it.
export function simulateTrades(candles, analyses, symbol, tf, costs = COSTS) {
  const byClose = new Map(candles.map((c, i) => [c.closeTime, i]));
  const expiry = EXPIRY_CANDLES[tf] ?? 96;
  const trades = [];
  for (let i = 0; i < analyses.length; i++) {
    const a = analyses[i];
    if (!a) continue;
    const sig = signalFromAnalysis(a);
    if (!sig) continue;
    const rec = newSignalRecord(symbol, tf, sig);
    rec.id = `BT-${rec.id}`;
    evaluateRecord(rec, candles.slice(i + 1, i + 2 + expiry));
    const costR = tradeCostR(rec, costs);
    trades.push({
      i,
      rec,
      costR,
      netR: rec.status === "OPEN" || !Number.isFinite(rec.r) ? null : round(rec.r - costR, 4),
      dir: sig.direction,
      confidence: a.decision.scores.confidence,
      pattern: a.decision.primaryPattern,
      closeIndex: rec.status === "OPEN" ? null : byClose.get(rec.closedAt) ?? null,
    });
  }
  return trades;
}

// One position at a time per coin/timeframe: a trade is taken only after the previous one closed.
// An unresolved trade blocks everything after it. Returns { picked, openUntil }.
export function noOverlap(trades, openUntil = -1) {
  const picked = [];
  let until = openUntil;
  for (const t of trades) {
    if (t.i <= until) continue;
    picked.push(t);
    until = t.closeIndex === null ? Infinity : t.closeIndex;
  }
  return { picked, openUntil: until };
}

const closedStats = (trades) => {
  const st = performanceStats(trades.map((t) => t.rec));
  return { closed: st.closed, open: st.open, wins: st.wins, losses: st.losses, flat: st.flat, winRate: st.winRate === null ? null : round(st.winRate, 3), avgR: st.avgR === null ? null : round(st.avgR, 3), sumR: round(st.sumR, 3), exits: st.exits };
};

// Statistics of closed trades on their net result (after costs), in close order: count, win rate (with a 95 %
// Wilson interval), average R (± 95 %), total R, maximum drawdown in R and whether the sample is large enough.
export function netStats(trades, minN = MIN_RELIABLE_N) {
  const closed = trades.filter((t) => t.rec.status !== "OPEN" && Number.isFinite(tradeR(t))).sort((a, b) => (a.closeIndex ?? a.i) - (b.closeIndex ?? b.i));
  const rs = closed.map(tradeR);
  const n = rs.length;
  const wins = rs.filter((r) => r > 0).length;
  const losses = rs.filter((r) => r < 0).length;
  const sum = rs.reduce((a, b) => a + b, 0);
  const sumSq = rs.reduce((a, b) => a + b * b, 0);
  const mean = n ? sum / n : null;
  const sd = n > 1 ? Math.sqrt(Math.max(0, (sumSq - n * mean * mean) / (n - 1))) : null;
  const se = sd !== null ? sd / Math.sqrt(n) : null;
  const dd = maxDrawdown(rs);
  const p = n ? wins / n : null;
  const z = 1.96;
  const wilson = n
    ? [(p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n), (p + (z * z) / (2 * n) + z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n)]
    : null;
  const costs = closed.map((t) => t.costR ?? 0);
  return {
    closed: n,
    open: trades.length - n,
    wins,
    losses,
    flat: n - wins - losses,
    winRate: p === null ? null : round(p, 3),
    winRateCI: wilson ? wilson.map((x) => round(x, 3)) : null,
    avgR: mean === null ? null : round(mean, 3),
    avgRCI: se !== null ? [round(mean - z * se, 3), round(mean + z * se, 3)] : null,
    sumR: round(sum, 3),
    sumSq: round(sumSq, 4),
    se: se === null ? null : round(se, 4),
    maxDrawdownR: dd,
    avgCostR: costs.length ? round(costs.reduce((a, b) => a + b, 0) / costs.length, 4) : null,
    sufficient: n >= minN,
    minN,
    sampleLabel: n >= minN ? "yeterli örneklem" : `YETERSİZ ÖRNEKLEM (${n} < ${minN} işlem) — güvenilir başarı değildir`,
  };
}

// [closedAt, netR] of closed trades, oldest close first.
export function netSeries(trades) {
  return trades
    .filter((t) => t.rec.status !== "OPEN" && Number.isFinite(tradeR(t)) && Number.isFinite(t.rec.closedAt))
    .map((t) => [t.rec.closedAt, tradeR(t)])
    .sort((a, b) => a[0] - b[0]);
}

// Maximum drawdown (in R) of the equity curve of results taken in the given order.
export function maxDrawdown(rs) {
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const r of rs) {
    eq += r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return round(dd, 3);
}

// Learned engine vs non-learning engine (net results). "Better" only with enough trades on both sides and an
// average-R difference larger than ~2 standard errors; otherwise it is said plainly that it is not shown.
export function compareEngines(learned, baseline, minN = MIN_RELIABLE_N) {
  if (!learned || !baseline) return { status: "NONE", label: "karşılaştırma yok" };
  const diff = learned.avgR !== null && baseline.avgR !== null ? round(learned.avgR - baseline.avgR, 3) : null;
  const se = learned.se !== null && baseline.se !== null ? Math.sqrt(learned.se ** 2 + baseline.se ** 2) : null;
  const base = { diffAvgR: diff, diffSumR: round((learned.sumR ?? 0) - (baseline.sumR ?? 0), 3), diffMaxDD: learned.maxDrawdownR !== null && baseline.maxDrawdownR !== null ? round(learned.maxDrawdownR - baseline.maxDrawdownR, 3) : null, se: se === null ? null : round(se, 4), minN };
  if (learned.closed < minN || baseline.closed < minN || diff === null) {
    return { ...base, status: "INSUFFICIENT", label: `YETERSİZ VERİ — ${diff !== null && diff > 0 ? "öğrenen motor önde görünüyor ama" : "öğrenen motor daha iyi değil;"} örneklem yetersiz (öğrenen ${learned.closed}, öğrenmesiz ${baseline.closed} işlem; en az ${minN})` };
  }
  if (se !== null && diff > 1.96 * se) return { ...base, status: "BETTER", label: "ÖĞRENEN MOTOR DAHA İYİ (fark istatistiksel olarak anlamlı)" };
  if (diff > 0) return { ...base, status: "NOT_SIGNIFICANT", label: "Fark anlamlı değil — öğrenen motorun üstünlüğü kanıtlanmadı" };
  return { ...base, status: "NOT_BETTER", label: "ÖĞRENEN MOTOR DAHA İYİ DEĞİL" };
}

// What a fold learns from past trades: the confidence threshold with the best average net R (≥ 5 closed
// trades) and the patterns that lost money (≥ 6 trades, average net R < −0.25).
export function learnFromTrades(train) {
  let threshold = 0;
  let bestR = -Infinity;
  for (const thr of CONF_THRESHOLDS) {
    const sel = noOverlap(train.filter((t) => t.confidence >= thr)).picked.filter((t) => t.rec.status !== "OPEN");
    if (sel.length < 5) continue;
    const avg = sel.reduce((s, t) => s + tradeR(t), 0) / sel.length;
    if (avg > bestR + 1e-9) [bestR, threshold] = [avg, thr];
  }
  const by = new Map();
  for (const t of train) {
    if (!t.pattern || t.rec.status === "OPEN") continue;
    if (!by.has(t.pattern)) by.set(t.pattern, []);
    by.get(t.pattern).push(tradeR(t));
  }
  const blocked = [...by].filter(([, rs]) => rs.length >= 6 && rs.reduce((a, b) => a + b, 0) / rs.length < -0.25).map(([k]) => k);
  return { threshold, blocked, trainTrades: train.length, trainAvgR: Number.isFinite(bestR) ? round(bestR, 3) : null };
}

// Walk-forward: fold k learns from trades closed before its first candle, then trades the fold.
export function walkForward(candles, analyses, symbol, tf, trades = simulateTrades(candles, analyses, symbol, tf)) {
  const n = candles.length;
  const firstTest = MIN_CHART_CANDLES - 1 + WF.minTrainBars;
  if (firstTest >= n - 20) return { insufficient: true, folds: [], picked: [], baseline: [], trades };
  const size = Math.ceil((n - firstTest) / WF.folds);
  const folds = [];
  const picked = [];
  const baseline = [];
  const integrity = [];
  let openUntil = -1;
  let openBase = -1;
  for (let f = 0; f < WF.folds; f++) {
    const testStart = firstTest + f * size;
    const testEnd = Math.min(n, testStart + size);
    if (testStart >= testEnd) break;
    const train = trades.filter((t) => t.closeIndex !== null && t.closeIndex < testStart);
    const learned = learnFromTrades(train);
    const window = trades.filter((t) => t.i >= testStart && t.i < testEnd);
    const cand = window.filter((t) => t.confidence >= learned.threshold && !learned.blocked.includes(t.pattern));
    // Leakage check: nothing the fold learned from may reach into its test window.
    integrity.push({ fold: f + 1, testStart, trainLatestClose: train.length ? Math.max(...train.map((t) => t.closeIndex)) : null, trainInTest: train.filter((t) => t.closeIndex >= testStart || t.i >= testStart).length, testBeforeStart: window.filter((t) => t.i < testStart).length });
    const sel = noOverlap(cand, openUntil);
    openUntil = sel.openUntil;
    const base = noOverlap(window, openBase);
    openBase = base.openUntil;
    picked.push(...sel.picked);
    baseline.push(...base.picked);
    folds.push({
      fold: f + 1,
      testFrom: candles[testStart].openTime,
      testTo: candles[testEnd - 1].closeTime,
      trainClosedTrades: train.length,
      // Latest information the fold learned from (always before testFrom).
      trainUntil: train.length ? Math.max(...train.map((t) => t.rec.closedAt)) : null,
      learned,
      test: closedStats(sel.picked),
      baseline: closedStats(base.picked),
      testNet: netStats(sel.picked),
      baselineNet: netStats(base.picked),
      windowTrades: window.length,
    });
  }
  const ids = new Set(baseline.map((t) => t.rec.id));
  const windowIds = new Set(trades.filter((t) => t.i >= firstTest).map((t) => t.rec.id));
  return {
    insufficient: false,
    folds,
    picked,
    baseline,
    trades,
    integrity: {
      folds: integrity,
      // Both engines trade the same simulated trades of the same fold candles under the same rules.
      learnedOutsideCandidates: picked.filter((t) => !windowIds.has(t.rec.id)).length,
      baselineOutsideCandidates: baseline.filter((t) => !windowIds.has(t.rec.id)).length,
      learnedNotInBaselinePool: picked.filter((t) => !windowIds.has(t.rec.id) && !ids.has(t.rec.id)).length,
      ok: integrity.every((x) => x.trainInTest === 0 && x.testBeforeStart === 0 && (x.trainLatestClose === null || x.trainLatestClose < x.testStart)),
    },
  };
}

// Drift: the last fold against the average of the earlier folds (closed trades only).
export function driftCheck(folds) {
  const usable = folds.filter((f) => f.test.closed >= 3);
  const last = folds[folds.length - 1];
  if (!last || last.test.closed < 5 || usable.filter((f) => f !== last).length < 1) return { status: "INSUFFICIENT", label: "YETERSİZ VERİ", detail: "Son dönemde karşılaştırma için yeterli kapanmış işlem yok" };
  const prev = usable.filter((f) => f !== last);
  const avg = (k) => prev.reduce((s, f) => s + f.test[k], 0) / prev.length;
  const dR = last.test.avgR - avg("avgR");
  const dW = last.test.winRate - avg("winRate");
  const degraded = dR <= -0.5 || dW <= -0.2;
  return {
    status: degraded ? "DEGRADED" : "STABLE",
    label: degraded ? "BOZULMA VAR" : "STABİL",
    lastAvgR: last.test.avgR,
    prevAvgR: round(avg("avgR"), 3),
    lastWinRate: last.test.winRate,
    prevWinRate: round(avg("winRate"), 3),
    detail: `Son dönem ort. ${last.test.avgR}R / %${Math.round(last.test.winRate * 100)} — önceki dönemler ort. ${round(avg("avgR"), 2)}R / %${Math.round(avg("winRate") * 100)}`,
  };
}

// Win rate per estimated-score bucket. Not a calibration until every used bucket has ≥ 30 trades.
export function calibration(trades) {
  const closed = trades.filter((t) => t.rec.status !== "OPEN");
  const buckets = CONF_BUCKETS.map(([lo, hi]) => {
    const b = closed.filter((t) => t.confidence >= lo && t.confidence < hi);
    const wins = b.filter((t) => tradeR(t) > 0).length;
    return { from: lo, to: Math.min(hi, 100), n: b.length, winRate: b.length ? round(wins / b.length, 3) : null, avgR: b.length ? round(b.reduce((s, t) => s + tradeR(t), 0) / b.length, 3) : null };
  });
  const used = buckets.filter((b) => b.n > 0);
  // Every bucket below MIN_CALIBRATION_N trades stays "KALİBRE EDİLMEDİ" (its win rate is not a probability).
  const uncalibrated = buckets.filter((b) => b.n < MIN_CALIBRATION_N).map((b) => `${b.from}–${b.to}`);
  return { buckets, calibrated: used.length > 0 && used.every((b) => b.n >= MIN_CALIBRATION_N), minN: MIN_CALIBRATION_N, uncalibrated, label: used.length > 0 && used.every((b) => b.n >= MIN_CALIBRATION_N) ? "kalibrasyon için yeterli örneklem" : "KALİBRE EDİLMEDİ" };
}

const compactTrade = (t) => ({ id: t.rec.id, time: t.rec.time, dir: t.dir, entry: t.rec.entry, sl: t.rec.sl, tp1: t.rec.tp1, tp2: t.rec.tp2, tp3: t.rec.tp3, status: t.rec.status, r: t.rec.r, closedAt: t.rec.closedAt, pattern: t.pattern, confidence: t.confidence });

// Higher-timeframe trend known at time t: htf = [[closeTime, trend], …] sorted by closeTime; only candles
// whose closeTime ≤ t are used (no look-ahead).
export function htfTrendAt(htf, t) {
  let lo = 0;
  let hi = htf.length - 1;
  let best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (htf[mid][0] <= t) {
      best = htf[mid][1];
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

// Higher-timeframe trend series from that timeframe's dataset table (datasetTable): one [closeTime, trend] per
// closed candle, oldest first. Each trend comes from analyzeAt on candles 0..i only, and is usable from that
// candle's close on (htfTrendAt), so a 15m candle never sees a 1h candle that had not closed yet.
export function htfSeries(table, tfMs) {
  const iOpen = table.columns.indexOf("openTime");
  const iTrend = table.columns.indexOf("trend");
  return table.rows.map((r) => [r[iOpen] + tfMs - 1, r[iTrend]]).sort((a, b) => a[0] - b[0]);
}

// Report only (never a filter, never tuned): net results of the non-learning engine's trades split by whether
// the 1h trend at the signal candle supported, was sideways or went against the trade direction.
export function mtfBreakdown(trades, htf) {
  if (!Array.isArray(htf) || !htf.length) return null;
  const groups = { SUPPORT: [], NEUTRAL: [], AGAINST: [], UNKNOWN: [] };
  for (const t of trades) {
    const tr = htfTrendAt(htf, t.rec.time);
    const want = t.dir === "LONG" ? "UP" : "DOWN";
    groups[!tr ? "UNKNOWN" : tr === want ? "SUPPORT" : tr === "SIDEWAYS" ? "NEUTRAL" : "AGAINST"].push(t);
  }
  return Object.fromEntries(Object.entries(groups).map(([k, list]) => [k, netStats(list)]));
}

// Full learning report for one coin/timeframe. opts.htf: higher-timeframe trend series (see htfTrendAt).
export function learnCombo(candles, symbol, tf, now = Date.now(), opts = {}) {
  const ds = buildDataset(candles, tf);
  const split = chronoSplit(ds.rows, ds.horizon);
  const trainP = patternOutcomes(split.train);
  const testP = patternOutcomes(split.test);
  const patternStats = [...new Set([...Object.keys(trainP), ...Object.keys(testP)])]
    .map((type) => ({ type, label: PATTERN_LABEL[type] ?? type, train: trainP[type] ?? { n: 0, hitRate: null, avgMoveAtr: null }, test: testP[type] ?? { n: 0, hitRate: null, avgMoveAtr: null } }))
    .sort((a, b) => b.train.n - a.train.n);
  const wf = walkForward(candles, ds.analyses, symbol, tf);
  const closed = wf.picked.filter((t) => t.rec.status !== "OPEN");
  return {
    symbol,
    tf,
    generatedAt: now,
    candles: candles.length,
    from: candles[0]?.openTime ?? null,
    to: candles[candles.length - 1]?.closeTime ?? null,
    dataset: { rows: ds.rows.length, labeled: ds.rows.filter((r) => r.label).length, horizonBars: ds.horizon, train: split.trainRange, test: split.testRange, embargoBars: split.embargoBars, trainLabelsEndAt: split.trainLabelsEndAt },
    patternStats,
    walkForward: {
      insufficient: wf.insufficient,
      folds: wf.folds,
      test: closedStats(wf.picked),
      baseline: closedStats(wf.baseline),
      candidates: wf.trades.length,
      // Net of costs (PR #15): same fold candles and simulated trades for both engines.
      testNet: netStats(wf.picked),
      baselineNet: netStats(wf.baseline),
      comparison: compareEngines(netStats(wf.picked), netStats(wf.baseline)),
      // Closed net trades as [closedAt, netR] in close order: lets the server pool all charts into one
      // chronological equity curve (pooled maximum drawdown).
      testSeries: netSeries(wf.picked),
      baselineSeries: netSeries(wf.baseline),
      integrity: wf.integrity ?? null,
      costs: { ...COSTS, note: "işlem başına giriş ve çıkışta komisyon + kayma" },
      mtf: tf === "15m" && opts.htf ? mtfBreakdown(wf.baseline, opts.htf) : null,
    },
    signals: {
      successful: closed.filter((t) => t.rec.r > 0).map(compactTrade),
      failed: closed.filter((t) => t.rec.r < 0).map(compactTrade),
      flat: closed.filter((t) => t.rec.r === 0).map(compactTrade),
      open: wf.picked.filter((t) => t.rec.status === "OPEN").map(compactTrade),
    },
    calibration: calibration(wf.picked),
    drift: driftCheck(wf.folds),
    table: datasetTable(ds.rows),
  };
}

// ---------------------------------------------------------------------------
// Live tracking of chart-AI decisions (forward test, never an order)
// ---------------------------------------------------------------------------

export const chartSignalId = (symbol, tf, openTime) => `CAI-${symbol}-${tf}-${openTime}`;

// Adds a new LONG/SHORT decision once: never twice for the same candle, never a second one in the same
// direction while one is open; an opposite decision closes the open one (REVERSED) first.
// Returns { added, reversed, reason }.
export function recordDecision(records, symbol, tf, a) {
  const sig = signalFromAnalysis(a);
  if (!sig) return { added: null, reversed: null, reason: "BEKLE" };
  const id = chartSignalId(symbol, tf, a.openTime);
  if (records.some((r) => r.id === id)) return { added: null, reversed: null, reason: "DUPLICATE" };
  const open = records.find((r) => r.symbol === symbol && r.tf === tf && r.status === "OPEN");
  if (open && open.dir === sig.direction) return { added: null, reversed: null, reason: "SAME_DIRECTION_OPEN" };
  let reversed = null;
  if (open) {
    reverseRecord(open, sig.entry, sig.candleCloseTime);
    reversed = open;
  }
  const rec = newSignalRecord(symbol, tf, sig);
  rec.id = id;
  rec.source = "chart-ai";
  rec.confidence = a.decision.scores.confidence;
  rec.pattern = a.decision.primaryPattern;
  rec.reasons = a.decision.reasons.slice(0, 8);
  records.push(rec);
  return { added: rec, reversed, reason: "NEW" };
}
