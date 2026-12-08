// Chart recognition tests: candle validation, causal indicators, candlestick and chart patterns,
// support/resistance, breakouts, market structure, volume, the decision engine and look-ahead safety.
import { test } from "node:test";
import assert from "node:assert/strict";
import { atrWilder, ema, macd, rsiWilder } from "../public/js/engine.js";
import {
  analyzeAt,
  analyzeChart,
  atrSeries,
  bollingerSeries,
  buildContext,
  decide,
  findPivots,
  macdSeries,
  rsiSeries,
  summarizeChart,
  validateCandles,
  SCORE_NOTE,
} from "../public/js/chart-patterns.js";
import { candle, randomCandles, warmup, zigzag } from "./chart-helpers.mjs";

const TF = 900_000;
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `expected ${b}, got ${a}`);
const at = (cs, i) => analyzeAt(buildContext(cs), i);
const find = (a, type) => a.patterns.find((p) => p.type === type);
const W = warmup(260);

// ---------------------------------------------------------------------------
// Candle data validation
// ---------------------------------------------------------------------------

test("candle validation: forming candle dropped, broken candles reported, never repaired", () => {
  const cs = randomCandles(300);
  const now = cs[cs.length - 1].closeTime; // last candle still forming (closeTime >= now)
  const bad = [...cs];
  bad[100] = { ...bad[100], high: bad[100].low - 1 }; // high below low
  bad[101] = { ...bad[101], close: NaN };
  bad.push({ ...cs[50] }); // duplicate
  bad.push({ ...cs[0], openTime: cs[0].openTime + 123 }); // misaligned
  const v = validateCandles(bad, TF, now, 10);
  const codes = v.issues.map((i) => i.code);
  for (const c of ["FORMING", "INCONSISTENT_OHLC", "NON_NUMERIC", "DUPLICATE", "MISALIGNED", "GAP"]) assert.ok(codes.includes(c), `${c} reported`);
  // Only the part after the last gap is used, and the forming candle is gone.
  assert.ok(v.candles.every((c) => c.closeTime < now));
  for (let i = 1; i < v.candles.length; i++) assert.equal(v.candles[i].openTime - v.candles[i - 1].openTime, TF);
  assert.ok(v.candles[0].openTime > cs[101].openTime);
  // Nothing was modified.
  const orig = new Map(cs.map((c) => [c.openTime, c]));
  for (const c of v.candles) assert.equal(c.close, orig.get(c.openTime).close);
});

test("candle validation: too few closed candles → not ok, analysis refused", () => {
  const cs = randomCandles(100);
  const v = validateCandles(cs, TF, Date.now());
  assert.equal(v.ok, false);
  assert.ok(v.issues.some((i) => i.code === "TOO_FEW"));
  assert.equal(analyzeChart(cs, TF).ok, false);
  assert.throws(() => at(cs, 99));
});

test("candle validation: unsorted but valid input is sorted, nothing dropped", () => {
  const cs = randomCandles(280);
  const shuffled = [...cs].reverse();
  const v = validateCandles(shuffled, TF, cs[cs.length - 1].closeTime + 1);
  assert.equal(v.ok, true);
  assert.equal(v.dropped, 0);
  assert.deepEqual(v.candles.map((c) => c.openTime), cs.map((c) => c.openTime));
});

// ---------------------------------------------------------------------------
// Indicators
// ---------------------------------------------------------------------------

test("indicator series match the existing engine (EMA, Wilder RSI, MACD, Wilder ATR)", () => {
  const cs = randomCandles(500);
  const closes = cs.map((c) => c.close);
  const ctx = buildContext(cs);
  const i = cs.length - 1;
  near(ctx.ema20[i], ema(closes, 20));
  near(ctx.ema50[i], ema(closes, 50));
  near(ctx.ema200[i], ema(closes, 200));
  near(ctx.rsi[i], rsiWilder(closes, 14));
  const m = macd(closes);
  near(ctx.macd.line[i], m.line);
  near(ctx.macd.signal[i], m.signal);
  near(ctx.macd.hist[i], m.hist);
  near(ctx.atr[i], atrWilder(cs, 14));
  // Every prefix value equals the engine on that prefix (causal series).
  for (const k of [100, 250, 420]) {
    near(rsiSeries(closes)[k], rsiWilder(closes.slice(0, k + 1)));
    near(atrSeries(cs)[k], atrWilder(cs.slice(0, k + 1)));
    near(macdSeries(closes).line[k], macd(closes.slice(0, k + 1)).line);
  }
});

test("Bollinger 20/2: flat series has zero width; known values", () => {
  const flat = bollingerSeries(Array(30).fill(5));
  assert.equal(flat.mid[29], 5);
  assert.equal(flat.upper[29], 5);
  assert.equal(flat.lower[19], 5);
  assert.equal(flat.mid[18], null);
  const v = Array.from({ length: 20 }, (_, i) => i + 1); // mean 10.5, population sd √33.25
  const b = bollingerSeries(v);
  near(b.mid[19], 10.5);
  near(b.upper[19], 10.5 + 2 * Math.sqrt(33.25));
});

// ---------------------------------------------------------------------------
// Candlestick patterns (confirmation by the next closed candle)
// ---------------------------------------------------------------------------

function withCandles(base, extra) {
  const cs = zigzag(base);
  let t = cs[cs.length - 1].openTime;
  for (const [o, h, l, c, v] of extra) cs.push(candle((t += TF), TF, o, h, l, c, v ?? 100));
  return cs;
}

test("bullish engulfing: PENDING on the last candle, CONFIRMED / FAILED by the next one", () => {
  const base = withCandles(W, [
    [99.4, 99.5, 98.9, 99.0],
    [98.95, 99.9, 98.9, 99.8],
  ]);
  let a = at(base, base.length - 1);
  assert.equal(find(a, "BULLISH_ENGULFING")?.status, "PENDING");
  assert.ok(!a.confirmed.some((p) => p.type === "BULLISH_ENGULFING"), "pending pattern is not a confirmed signal");
  const up = withCandles(W, [
    [99.4, 99.5, 98.9, 99.0],
    [98.95, 99.9, 98.9, 99.8],
    [99.8, 100.2, 99.7, 100.1],
  ]);
  assert.equal(find(at(up, up.length - 1), "BULLISH_ENGULFING")?.status, "CONFIRMED");
  const down = withCandles(W, [
    [99.4, 99.5, 98.9, 99.0],
    [98.95, 99.9, 98.9, 99.8],
    [99.8, 99.85, 99.3, 99.4],
  ]);
  assert.equal(find(at(down, down.length - 1), "BULLISH_ENGULFING")?.status, "FAILED");
});

test("bearish engulfing, doji, hammer, shooting star, pin bar", () => {
  const rising = warmup(270); // ends rising at 101
  let cs = withCandles(rising, [
    [101.0, 101.6, 100.9, 101.5],
    [101.55, 101.6, 100.6, 100.7],
  ]);
  assert.equal(find(at(cs, cs.length - 1), "BEARISH_ENGULFING")?.dir, -1);
  cs = withCandles(W, [[99.0, 99.5, 98.5, 99.02]]);
  assert.equal(find(at(cs, cs.length - 1), "DOJI")?.status, "CONFIRMED");
  // After a decline (warm-up ends falling at 99): long lower wick → hammer.
  cs = withCandles(W, [[99.0, 99.15, 98.0, 99.1]]);
  assert.equal(find(at(cs, cs.length - 1), "HAMMER")?.dir, 1);
  // After a rise: long upper wick → shooting star.
  cs = withCandles(rising, [[101.0, 102.1, 100.85, 100.9]]);
  assert.equal(find(at(cs, cs.length - 1), "SHOOTING_STAR")?.dir, -1);
  // Long lower wick without a prior decline → bullish pin bar (not a hammer).
  cs = withCandles(rising, [[101.0, 101.15, 100.0, 101.1]]);
  const a = at(cs, cs.length - 1);
  assert.ok(find(a, "BULLISH_PIN_BAR"));
  assert.ok(!find(a, "HAMMER"));
});

// ---------------------------------------------------------------------------
// Chart patterns
// ---------------------------------------------------------------------------

test("double top: PENDING until the neckline breaks, then CONFIRMED (bearish)", () => {
  const cs = zigzag([...W, [275, 106], [285, 102], [295, 106], [305, 101]]);
  const ctx = buildContext(cs);
  assert.equal(analyzeAt(ctx, 300).patterns.find((p) => p.type === "DOUBLE_TOP")?.status, "PENDING");
  const p = analyzeAt(ctx, 304).patterns.find((p) => p.type === "DOUBLE_TOP");
  assert.equal(p?.status, "CONFIRMED");
  assert.equal(p.dir, -1);
  assert.ok(p.target < p.level);
});

test("double bottom (mirror)", () => {
  const cs = zigzag([...W.slice(0, -1), [260, 101], [275, 94], [285, 98], [295, 94], [305, 99]]);
  const p = at(cs, 304).patterns.find((p) => p.type === "DOUBLE_BOTTOM");
  assert.equal(p?.status, "CONFIRMED");
  assert.equal(p.dir, 1);
});

test("head and shoulders: right shoulder → PENDING, neckline break → CONFIRMED", () => {
  const cs = zigzag([...W, [275, 105], [282, 102], [290, 108], [298, 102], [305, 105], [315, 100]]);
  const ctx = buildContext(cs);
  assert.equal(analyzeAt(ctx, 309).patterns.find((p) => p.type === "HEAD_AND_SHOULDERS")?.status, "PENDING");
  const p = analyzeAt(ctx, 313).patterns.find((p) => p.type === "HEAD_AND_SHOULDERS");
  assert.equal(p?.status, "CONFIRMED");
  assert.equal(p.dir, -1);
});

test("inverse head and shoulders (mirror)", () => {
  const cs = zigzag([...W.slice(0, -1), [260, 101], [275, 95], [282, 98], [290, 92], [298, 98], [305, 95], [315, 100]]);
  const p = at(cs, 313).patterns.find((p) => p.type === "INVERSE_HEAD_AND_SHOULDERS");
  assert.equal(p?.status, "CONFIRMED");
  assert.equal(p.dir, 1);
});

// ---------------------------------------------------------------------------
// Support / resistance, breakout, fake breakout, retest
// ---------------------------------------------------------------------------

test("support / resistance from clustered swing points", () => {
  const cs = zigzag(W);
  const a = at(cs, 259);
  assert.ok(a.levels.nearestResistance && Math.abs(a.levels.nearestResistance.price - 101.2) < 0.05);
  assert.ok(a.levels.nearestResistance.touches >= 5);
  assert.ok(a.levels.nearestSupport && Math.abs(a.levels.nearestSupport.price - 98.8) < 0.05);
  const s = summarizeChart(a);
  assert.ok(s.support.length && s.resistance.length);
});

test("breakout: confirmed with volume, PENDING without volume confirmation", () => {
  const pts = [...W, [271, 101.1], [272, 102]];
  const strong = at(zigzag(pts, { vol: { 272: 250 } }), 272);
  assert.equal(find(strong, "BREAKOUT_UP")?.status, "CONFIRMED");
  assert.ok(Math.abs(find(strong, "BREAKOUT_UP").level - 101.2) < 0.05);
  const weak = at(zigzag(pts), 272);
  assert.equal(find(weak, "BREAKOUT_UP")?.status, "PENDING");
});

test("fake breakout: close back inside right after the break (bull trap), not a new breakdown", () => {
  const a = at(zigzag([...W, [271, 101.1], [272, 102], [273, 101.25], [274, 100.5]], { vol: { 272: 250 } }), 274);
  const p = find(a, "FAKE_BREAKOUT_UP");
  assert.equal(p?.status, "CONFIRMED");
  assert.equal(p.dir, -1);
  assert.ok(!find(a, "BREAKOUT_DOWN"));
});

test("retest: broken resistance tested as support; confirmed by a bullish close", () => {
  const cs = zigzag([...W, [271, 101.1], [272, 102], [276, 101.4], [277, 101.9]], { vol: { 272: 250 } });
  const ctx = buildContext(cs);
  assert.equal(analyzeAt(ctx, 276).patterns.find((p) => p.type === "RETEST_SUPPORT")?.status, "PENDING");
  assert.equal(analyzeAt(ctx, 277).patterns.find((p) => p.type === "RETEST_SUPPORT")?.status, "CONFIRMED");
});

// ---------------------------------------------------------------------------
// Structure, trend, reversals, volume
// ---------------------------------------------------------------------------

test("Higher High + Higher Low → UP; Lower High + Lower Low → DOWN; equal swings → no label", () => {
  const up = at(zigzag([...W, [270, 103], [278, 101], [288, 105], [296, 103], [306, 107], [312, 105.5]]), 312);
  assert.deepEqual(up.trend.labels, ["HH", "HL"]);
  assert.equal(up.trend.direction, "UP");
  const dn = at(zigzag([...W.slice(0, -1), [260, 101], [270, 97], [278, 99], [288, 95], [296, 97], [306, 93], [312, 95]]), 311);
  assert.deepEqual(dn.trend.labels, ["LH", "LL"]);
  assert.equal(dn.trend.direction, "DOWN");
  const flat = at(zigzag(W), 259);
  assert.deepEqual(flat.trend.labels, []);
});

test("trend reversal: falling structure, close above the last lower high", () => {
  const a = at(zigzag([...W.slice(0, -1), [260, 101], [270, 97], [278, 99], [288, 95], [296, 97], [306, 93], [315, 97.5]]), 315);
  const p = find(a, "TREND_REVERSAL_UP");
  assert.equal(p?.status, "CONFIRMED");
  assert.ok(Math.abs(p.level - 97.2) < 0.01);
});

test("volume spike and anomaly", () => {
  const n = 270;
  const spike = at(zigzag([...W, [n, 100]], { vol: { [n]: 180 } }), n);
  assert.equal(spike.indicators.volume.state, "SPIKE");
  assert.ok(find(spike, "VOLUME_SPIKE"));
  const anomaly = at(zigzag([...W, [n, 100]], { vol: { [n]: 1000 } }), n);
  assert.equal(anomaly.indicators.volume.state, "ANOMALY");
  assert.ok(find(anomaly, "VOLUME_ANOMALY"));
  const weak = at(zigzag([...W, [n, 100]], { vol: { [n]: 30 } }), n);
  assert.equal(weak.indicators.volume.state, "WEAK");
});

// ---------------------------------------------------------------------------
// No look-ahead
// ---------------------------------------------------------------------------

test("no look-ahead: analysis of candle i is identical with or without later candles", () => {
  const cs = randomCandles(700, { seed: 11 });
  const full = buildContext(cs);
  for (const i of [259, 300, 401, 555, 650]) {
    const prefix = analyzeAt(buildContext(cs.slice(0, i + 1)), i);
    assert.deepEqual(analyzeAt(full, i), prefix, `candle ${i}`);
    // Wildly different future prices do not change the past analysis either.
    const altered = cs.map((c, k) => (k > i ? { ...c, open: c.open * 3, high: c.high * 3, low: c.low * 3, close: c.close * 3, volume: c.volume * 9 } : c));
    assert.deepEqual(analyzeAt(buildContext(altered), i), prefix, `altered future at ${i}`);
  }
});

test("pivots are only known PIVOT_K candles after the swing", () => {
  const cs = randomCandles(400);
  for (const p of findPivots(cs)) assert.equal(p.confirmedAt, p.index + 3);
  const ctx = buildContext(cs);
  const a = analyzeAt(ctx, 350);
  for (const l of [...a.levels.support, ...a.levels.resistance]) assert.ok(l.lastIndex <= 347);
});

// ---------------------------------------------------------------------------
// Decision engine
// ---------------------------------------------------------------------------

function base({ trend = 0.8, patterns = [], rsi = 60, hist = 0.5, ratio = 1.4, bull = true, support = [], resistance = [], close = 100, atr = 1 } = {}) {
  const pats = patterns.map((p) => ({ label: p.type, detail: "test", weight: p.weight ?? 0.6, ...p }));
  return {
    close,
    indicators: { ema20: 101, ema50: 100, ema200: 99, rsi, macd: { line: 1, signal: 0.5, hist }, atr, bb: { pctB: 0.6 }, volume: { ratio, label: "ARTIŞ" } },
    trend: { score: trend, label: "YÜKSELİŞ", labels: ["HH", "HL"], direction: trend > 0.3 ? "UP" : trend < -0.3 ? "DOWN" : "SIDEWAYS" },
    levels: { support, resistance },
    patterns: pats,
    confirmed: pats.filter((p) => p.status === "CONFIRMED"),
    pending: pats.filter((p) => p.status === "PENDING"),
    swingLow: close - 1.5 * atr,
    swingHigh: close + 1.5 * atr,
    candle: { open: bull ? close - 0.5 : close + 0.5, close },
  };
}

test("decision: LONG only when trend, confirmed pattern, volume and risk/reward agree; scores reported separately", () => {
  const d = decide(base({ patterns: [{ type: "BREAKOUT_UP", dir: 1, status: "CONFIRMED" }] }));
  assert.equal(d.action, "LONG");
  for (const k of ["confidence", "patternAlignment", "trend", "volume", "riskReward"]) assert.ok(d.scores[k] !== undefined, k);
  assert.ok(d.scores.confidence >= 0 && d.scores.confidence <= 100);
  assert.equal(d.scoreNote, SCORE_NOTE);
  assert.match(d.scoreNote, /Tahmini skor/);
  assert.ok(d.levels.sl < 100 && d.levels.tp1 > 100);
  assert.ok(d.reasons.some((r) => /LONG lehine/.test(r)));
  assert.equal(d.blockers.length, 0);
});

test("decision: SHORT mirror", () => {
  const d = decide(base({ trend: -0.8, rsi: 40, hist: -0.5, bull: false, patterns: [{ type: "DOUBLE_TOP", dir: -1, status: "CONFIRMED", weight: 0.8 }] }));
  assert.equal(d.action, "SHORT");
  assert.ok(d.levels.sl > 100);
});

test("decision: a PENDING pattern alone never produces a signal", () => {
  const d = decide(base({ patterns: [{ type: "DOUBLE_BOTTOM", dir: 1, status: "PENDING", weight: 0.8 }] }));
  assert.equal(d.action, "BEKLE");
  assert.ok(d.blockers.some((b) => /onaylı formasyon yok/.test(b)));
  assert.ok(d.reasons.some((r) => /Doğrulanmamış/.test(r)));
});

test("decision: BEKLE without volume, with poor risk/reward, against the trend or overbought", () => {
  const p = [{ type: "BREAKOUT_UP", dir: 1, status: "CONFIRMED" }];
  assert.ok(decide(base({ patterns: p, ratio: 0.5 })).blockers.includes("Hacim onayı yok"));
  const rr = decide(base({ patterns: p, resistance: [{ price: 101.6, touches: 3 }] }));
  assert.equal(rr.action, "BEKLE");
  assert.ok(rr.blockers.some((b) => /Risk\/ödül/.test(b)));
  const against = decide(base({ trend: -0.8, patterns: [{ type: "BULLISH_ENGULFING", dir: 1, status: "CONFIRMED", weight: 0.5 }] }));
  assert.equal(against.action, "BEKLE");
  assert.equal(decide(base({ patterns: p, rsi: 80 })).action, "BEKLE");
  // A confirmed opposite pattern blocks the trade.
  const opp = decide(base({ patterns: [...p, { type: "HEAD_AND_SHOULDERS", dir: -1, status: "CONFIRMED", weight: 0.9 }] }));
  assert.equal(opp.action, "BEKLE");
});

test("decision: confirmed reversal pattern may go against the old trend", () => {
  const d = decide(base({ trend: -0.2, patterns: [{ type: "INVERSE_HEAD_AND_SHOULDERS", dir: 1, status: "CONFIRMED", weight: 0.9 }, { type: "BREAKOUT_UP", dir: 1, status: "CONFIRMED", weight: 0.6 }] }));
  assert.equal(d.action, "LONG");
});
