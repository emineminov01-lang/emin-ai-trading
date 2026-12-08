// Learning / backtest tests: dataset, chronological split with embargo, no look-ahead, walk-forward,
// successful vs failed signals, drift, calibration, duplicate prevention and signal performance.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EXPIRY_CANDLES, performanceStats } from "../public/js/engine.js";
import { buildContext, analyzeAt } from "../public/js/chart-patterns.js";
import {
  HORIZON,
  buildDataset,
  calibration,
  chartSignalId,
  chronoSplit,
  datasetTable,
  driftCheck,
  learnCombo,
  learnFromTrades,
  noOverlap,
  patternOutcomes,
  recordDecision,
  simulateTrades,
  walkForward,
} from "../public/js/chart-learning.js";
import { randomCandles } from "./chart-helpers.mjs";

const CS = randomCandles(1600, { seed: 3 });
const DS = buildDataset(CS, "15m");

test("dataset: one row per closed candle after warm-up, labels only where the horizon is complete", () => {
  assert.equal(DS.rows.length, CS.length - 259);
  const H = HORIZON["15m"];
  const unlabeled = DS.rows.filter((r) => !r.label);
  assert.equal(unlabeled.length, H);
  assert.ok(unlabeled.every((r) => r.i >= CS.length - H));
  const r = DS.rows[100];
  assert.equal(r.label.availableAt, CS[r.i + H].closeTime);
  assert.ok(r.label.availableAt > r.closeTime);
  const t = datasetTable(DS.rows);
  assert.equal(t.rows.length, DS.rows.length);
  assert.equal(t.columns.length, t.rows[0].length);
});

test("dataset: features never change when future prices change (no leakage)", () => {
  const cut = 1100;
  const altered = CS.map((c, k) => (k > cut ? { ...c, open: c.open * 2, high: c.high * 2, low: c.low * 2, close: c.close * 2 } : c));
  const other = buildDataset(altered, "15m");
  const strip = ({ label, ...rest }) => rest;
  for (let k = 0; k < DS.rows.length && DS.rows[k].i <= cut; k++) assert.deepEqual(strip(other.rows[k]), strip(DS.rows[k]));
  // Labels of rows whose horizon reaches past the change do change: they are the only place future data is used.
  const changed = DS.rows.filter((r, k) => r.label && JSON.stringify(r.label) !== JSON.stringify(other.rows[k].label));
  assert.ok(changed.every((r) => r.i + HORIZON["15m"] > cut));
});

test("chronological split: train before test, embargo so no training label overlaps test data", () => {
  const s = chronoSplit(DS.rows, DS.horizon);
  assert.ok(s.train.length > 0 && s.test.length > 0);
  const lastTrain = s.train[s.train.length - 1];
  const firstTest = s.test[0];
  assert.ok(firstTest.i > lastTrain.i + DS.horizon);
  assert.ok(s.trainLabelsEndAt < firstTest.openTime, "training labels end before the first test candle opens");
  for (let k = 1; k < s.train.length; k++) assert.ok(s.train[k].openTime > s.train[k - 1].openTime);
  assert.equal(s.embargoBars, DS.horizon);
});

test("pattern outcomes: counted per pattern, direction-adjusted", () => {
  const rows = [
    { label: { fwdAtr: 2 }, events: [{ type: "DOUBLE_BOTTOM", dir: 1 }] },
    { label: { fwdAtr: -1 }, events: [{ type: "DOUBLE_BOTTOM", dir: 1 }, { type: "DOUBLE_TOP", dir: -1 }] },
    { label: null, events: [{ type: "DOUBLE_TOP", dir: -1 }] },
  ];
  const o = patternOutcomes(rows);
  assert.deepEqual(o.DOUBLE_BOTTOM, { n: 2, hitRate: 0.5, avgMoveAtr: 0.5 });
  assert.deepEqual(o.DOUBLE_TOP, { n: 1, hitRate: 1, avgMoveAtr: 1 });
});

test("trade simulation: same plan as signals, unresolved trades stay OPEN", () => {
  const trades = simulateTrades(CS, DS.analyses, "BTC", "15m");
  assert.ok(trades.length > 0, "the engine produced trades on the test data");
  for (const t of trades) {
    const r = t.rec;
    assert.ok(Number.isFinite(r.entry) && Number.isFinite(r.sl) && Number.isFinite(r.tp1) && Number.isFinite(r.tp2) && Number.isFinite(r.tp3));
    if (r.status === "OPEN") {
      assert.equal(t.closeIndex, null);
      assert.equal(r.r, null);
      assert.ok(t.i > CS.length - 2 - EXPIRY_CANDLES["15m"]);
    } else {
      assert.ok(t.closeIndex > t.i, "closes after the signal candle");
      assert.ok(r.r >= -1 - 1e-9 && r.r <= 2 + 1e-9);
    }
  }
});

test("noOverlap: one position at a time; an unresolved trade blocks the rest", () => {
  const T = (i, closeIndex) => ({ i, closeIndex });
  const { picked, openUntil } = noOverlap([T(1, 5), T(3, 4), T(5, 9), T(6, 7), T(10, null), T(12, 14)]);
  assert.deepEqual(picked.map((t) => t.i), [1, 6, 10]);
  assert.equal(openUntil, Infinity);
  assert.deepEqual(noOverlap([T(1, 5), T(6, 8)]).picked.map((t) => t.i), [1, 6]);
});

test("walk-forward: each fold learns only from trades closed before it; no overlapping trades", () => {
  const wf = walkForward(CS, DS.analyses, "BTC", "15m");
  assert.equal(wf.insufficient, false);
  assert.ok(wf.folds.length >= 3);
  for (const f of wf.folds) {
    if (f.trainUntil !== null) assert.ok(f.trainUntil < f.testFrom, `fold ${f.fold}: learned from the future`);
    assert.ok(f.testFrom < f.testTo);
  }
  for (let k = 1; k < wf.folds.length; k++) assert.ok(wf.folds[k].testFrom > wf.folds[k - 1].testTo);
  for (let k = 1; k < wf.picked.length; k++) assert.ok(wf.picked[k].i > wf.picked[k - 1].closeIndex, "no overlapping positions");
  // Statistics count closed trades only.
  const st = performanceStats(wf.picked.map((t) => t.rec));
  assert.equal(st.closed, wf.picked.filter((t) => t.rec.status !== "OPEN").length);
});

test("learning from trades: threshold with the best average R and loss-making patterns blocked", () => {
  const T = (i, conf, r, pattern = "BREAKOUT_UP") => ({ i, closeIndex: i, confidence: conf, pattern, rec: { status: "SL", r } });
  const train = [
    ...[1, 2, 3, 4, 5, 6].map((i) => T(i * 10, 30, -1, "DOJI_X")),
    ...[7, 8, 9, 10, 11].map((i) => T(i * 10, 65, 1.5)),
  ];
  const l = learnFromTrades(train);
  assert.equal(l.threshold, 40);
  assert.deepEqual(l.blocked, ["DOJI_X"]);
  assert.equal(learnFromTrades([]).threshold, 0, "no data → no filter");
});

test("learnCombo: successful and failed signals are recorded separately and add up", () => {
  const r = learnCombo(CS, "ETH", "15m", 1);
  const t = r.walkForward.test;
  assert.equal(r.signals.successful.length, t.wins);
  assert.equal(r.signals.failed.length, t.losses);
  assert.equal(r.signals.flat.length, t.flat);
  assert.ok(r.signals.successful.every((s) => s.r > 0));
  assert.ok(r.signals.failed.every((s) => s.r < 0));
  assert.ok(r.signals.open.every((s) => s.status === "OPEN"));
  assert.equal(r.symbol, "ETH");
  assert.equal(r.tf, "15m");
  assert.ok(r.patternStats.length > 0);
  assert.ok(["STABLE", "DEGRADED", "INSUFFICIENT"].includes(r.drift.status));
});

test("drift: degradation flagged when the last period is clearly worse", () => {
  const F = (closed, winRate, avgR) => ({ test: { closed, winRate, avgR } });
  assert.equal(driftCheck([F(6, 0.6, 0.5), F(6, 0.65, 0.6), F(6, 0.2, -0.6)]).status, "DEGRADED");
  assert.equal(driftCheck([F(6, 0.6, 0.5), F(6, 0.65, 0.6), F(6, 0.6, 0.45)]).status, "STABLE");
  assert.equal(driftCheck([F(6, 0.6, 0.5), F(2, 0, -1)]).status, "INSUFFICIENT");
  assert.equal(driftCheck([]).status, "INSUFFICIENT");
});

test("calibration: buckets with fewer than 30 trades are not a calibration", () => {
  const T = (confidence, r) => ({ confidence, rec: { status: "SL", r } });
  const c = calibration([T(80, 1), T(80, -1), T(45, 1)]);
  assert.equal(c.calibrated, false);
  assert.deepEqual(c.buckets.find((b) => b.from === 70), { from: 70, to: 100, n: 2, winRate: 0.5, avgR: 0 });
  const many = calibration(Array.from({ length: 30 }, (_, k) => T(75, k % 2 ? 1 : -1)));
  assert.equal(many.calibrated, true);
});

// ---------------------------------------------------------------------------
// Live forward tracking: duplicates and performance
// ---------------------------------------------------------------------------

function fakeAnalysis(action, openTime, close = 100) {
  return {
    openTime,
    closeTime: openTime + 899_999,
    close,
    indicators: { atr: 1, rsi: 55 },
    decision: { action, candidate: action === "BEKLE" ? "LONG" : action, scores: { confidence: 60 }, primaryPattern: "BREAKOUT_UP", reasons: ["test"], levels: action === "LONG" ? { sl: close - 1, tp1: close + 1, tp2: close + 2, tp3: close + 3, risk: 1 } : action === "SHORT" ? { sl: close + 1, tp1: close - 1, tp2: close - 2, tp3: close - 3, risk: 1 } : null },
  };
}

test("duplicate signals: same candle never twice, same direction not repeated while open, opposite reverses", () => {
  const recs = [];
  assert.equal(recordDecision(recs, "BTC", "15m", fakeAnalysis("BEKLE", 0)).reason, "BEKLE");
  assert.equal(recordDecision(recs, "BTC", "15m", fakeAnalysis("LONG", 900_000)).reason, "NEW");
  assert.equal(recordDecision(recs, "BTC", "15m", fakeAnalysis("LONG", 900_000)).reason, "DUPLICATE");
  assert.equal(recordDecision(recs, "BTC", "15m", fakeAnalysis("LONG", 1_800_000)).reason, "SAME_DIRECTION_OPEN");
  // Other coin / timeframe are independent.
  assert.equal(recordDecision(recs, "ETH", "15m", fakeAnalysis("LONG", 1_800_000)).reason, "NEW");
  assert.equal(recordDecision(recs, "BTC", "1h", fakeAnalysis("LONG", 3_600_000)).reason, "NEW");
  const rev = recordDecision(recs, "BTC", "15m", fakeAnalysis("SHORT", 2_700_000, 100.5));
  assert.equal(rev.reason, "NEW");
  assert.equal(rev.reversed.status, "REVERSED");
  assert.equal(rev.reversed.r, 0.5);
  assert.equal(recs.length, 4);
  assert.equal(new Set(recs.map((r) => r.id)).size, recs.length);
  assert.equal(recs.filter((r) => r.symbol === "BTC" && r.tf === "15m" && r.status === "OPEN").length, 1);
  assert.equal(recs[0].id, chartSignalId("BTC", "15m", 900_000));
  assert.equal(recs[0].source, "chart-ai");
});

test("signal performance: open chart-AI decisions are never counted as results", () => {
  const recs = [];
  recordDecision(recs, "BTC", "15m", fakeAnalysis("LONG", 900_000));
  recordDecision(recs, "BTC", "15m", fakeAnalysis("SHORT", 1_800_000, 99)); // reverses the LONG at −1R
  const st = performanceStats(recs);
  assert.equal(st.closed, 1);
  assert.equal(st.open, 1);
  assert.equal(st.losses, 1);
  assert.equal(st.winRate, 0);
  assert.equal(st.avgR, -1);
});

test("backtest on the analysis path equals a fresh analysis per candle (no shared state)", () => {
  const ctx = buildContext(CS);
  for (const i of [400, 900, 1500]) assert.deepEqual(DS.analyses[i].decision, analyzeAt(ctx, i).decision);
});
