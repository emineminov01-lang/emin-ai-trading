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

// Every LONG/SHORT decision simulated on the candles that came after it.
export function simulateTrades(candles, analyses, symbol, tf) {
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
    trades.push({
      i,
      rec,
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

// What a fold learns from past trades: the confidence threshold with the best average R (≥ 5 closed
// trades) and the patterns that lost money (≥ 6 trades, average R < −0.25).
export function learnFromTrades(train) {
  let threshold = 0;
  let bestR = -Infinity;
  for (const thr of CONF_THRESHOLDS) {
    const sel = noOverlap(train.filter((t) => t.confidence >= thr)).picked.filter((t) => t.rec.status !== "OPEN");
    if (sel.length < 5) continue;
    const avg = sel.reduce((s, t) => s + t.rec.r, 0) / sel.length;
    if (avg > bestR + 1e-9) [bestR, threshold] = [avg, thr];
  }
  const by = new Map();
  for (const t of train) {
    if (!t.pattern || t.rec.status === "OPEN") continue;
    if (!by.has(t.pattern)) by.set(t.pattern, []);
    by.get(t.pattern).push(t.rec.r);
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
    });
  }
  return { insufficient: false, folds, picked, baseline, trades };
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
    const wins = b.filter((t) => t.rec.r > 0).length;
    return { from: lo, to: Math.min(hi, 100), n: b.length, winRate: b.length ? round(wins / b.length, 3) : null, avgR: b.length ? round(b.reduce((s, t) => s + t.rec.r, 0) / b.length, 3) : null };
  });
  const used = buckets.filter((b) => b.n > 0);
  return { buckets, calibrated: used.length > 0 && used.every((b) => b.n >= MIN_CALIBRATION_N), minN: MIN_CALIBRATION_N };
}

const compactTrade = (t) => ({ id: t.rec.id, time: t.rec.time, dir: t.dir, entry: t.rec.entry, sl: t.rec.sl, tp1: t.rec.tp1, tp2: t.rec.tp2, tp3: t.rec.tp3, status: t.rec.status, r: t.rec.r, closedAt: t.rec.closedAt, pattern: t.pattern, confidence: t.confidence });

// Full learning report for one coin/timeframe.
export function learnCombo(candles, symbol, tf, now = Date.now()) {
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
