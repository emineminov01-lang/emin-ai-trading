import { test } from "node:test";
import assert from "node:assert/strict";
import {
  emaSeries,
  ema,
  rsiWilder,
  atrWilder,
  macd,
  closedOnly,
  tradeLevels,
  analyzeCandles,
  groupTakerOrders,
  isWhale,
  whalePressure,
  whaleSignal,
  newSignalRecord,
  evaluateRecord,
  reverseRecord,
  performanceStats,
  realR,
  targetHits,
  fmtPrice,
} from "../public/js/engine.js";

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ""} expected ${b}, got ${a}`);

test("EMA is seeded with SMA and has no value before the period", () => {
  const v = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const s = emaSeries(v, 3);
  assert.equal(s[1], null);
  assert.equal(s[2], 2);
  assert.equal(s[3], 3);
  assert.equal(ema(v, 3), 9);
});

test("EMA 200 converges: same result from 1000 or 600 candles of history", () => {
  const v = Array.from({ length: 1000 }, (_, i) => 100 + 10 * Math.sin(i / 17) + i * 0.05);
  near(ema(v, 200), ema(v.slice(-600), 200), 0.05, "EMA200 warm-up");
});

test("Wilder RSI 14 matches the textbook example (Wilder / StockCharts)", () => {
  const closes = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28];
  near(rsiWilder(closes), 70.46, 0.01, "first RSI");
  const more = [46.0, 46.03, 46.41, 46.22, 45.64];
  const expected = [66.25, 66.48, 69.35, 66.29, 57.92];
  more.forEach((c, i) => near(rsiWilder(closes.concat(more.slice(0, i + 1))), expected[i], 0.01, `RSI step ${i}`));
});

test("RSI edge cases", () => {
  assert.equal(rsiWilder([1, 2, 3]), null);
  assert.equal(rsiWilder(Array.from({ length: 20 }, (_, i) => i)), 100);
  assert.equal(rsiWilder(Array(20).fill(5)), 50);
});

test("ATR equals constant true range", () => {
  const candles = Array.from({ length: 40 }, (_, i) => ({ high: 102, low: 100, close: 101, open: 101, openTime: i }));
  near(atrWilder(candles, 14), 2, 1e-9);
});

test("MACD matches independent EMA computation", () => {
  const v = Array.from({ length: 300 }, (_, i) => 50 + Math.sin(i / 9) * 5 + i * 0.02);
  const m = macd(v);
  const f = emaSeries(v, 12);
  const s = emaSeries(v, 26);
  const line = v.map((_, i) => (s[i] === null ? null : f[i] - s[i])).filter((x) => x !== null);
  near(m.line, line[line.length - 1], 1e-9);
  near(m.signal, ema(line, 9), 1e-9);
});

test("closedOnly drops the still-forming candle", () => {
  const now = 1_000_000;
  const c = [
    { openTime: 0, closeTime: 899_999 },
    { openTime: 900_000, closeTime: 1_799_999 },
  ];
  assert.deepEqual(closedOnly(c, now).map((x) => x.openTime), [0]);
});

test("ATR stop: structural stop with buffer, clamped to 1–3 ATR", () => {
  assert.equal(tradeLevels("BEKLE", 100, 2, 99, 101), null);
  assert.deepEqual(tradeLevels("LONG", 100, 2, 99, 105), { sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2 });
  assert.deepEqual(tradeLevels("LONG", 100, 2, 80, 105), { sl: 94, tp1: 106, tp2: 112, tp3: 118, risk: 6 });
  const short = tradeLevels("SHORT", 100, 2, 95, 102);
  assert.deepEqual(short, { sl: 103, tp1: 97, tp2: 94, tp3: 91, risk: 3 });
});

function synthCandles(n, f) {
  return Array.from({ length: n }, (_, i) => {
    const close = f(i);
    return {
      openTime: i * 900_000,
      closeTime: i * 900_000 + 899_999,
      open: close,
      high: close * 1.002,
      low: close * 0.998,
      close,
      volume: 100,
      quoteVolume: 100 * close,
      takerBuyBase: 55,
      takerBuyQuote: 55 * close,
    };
  });
}

test("analyzeCandles: WAIT signals carry no trade levels", () => {
  const flat = synthCandles(400, () => 100);
  const a = analyzeCandles(flat);
  assert.equal(a.direction, "BEKLE");
  assert.equal(a.levels, null);
  near(a.takerBuyRatio, 0.55, 1e-9);
  assert.throws(() => analyzeCandles(flat.slice(0, 100)));
});

test("analyzeCandles: LONG signal has ATR-based levels around the closed-candle entry", () => {
  // Long uptrend with a mild pullback then a renewed push so RSI sits between 50 and 70.
  const c = synthCandles(600, (i) => 100 + i * 0.1 + 3 * Math.sin(i / 6));
  let found = null;
  for (let n = 300; n <= 600 && !found; n++) {
    const a = analyzeCandles(c.slice(0, n));
    if (a.direction === "LONG") found = a;
  }
  assert.ok(found, "expected a LONG somewhere in the uptrend");
  assert.ok(found.levels.sl < found.entry && found.levels.tp1 > found.entry && found.levels.tp2 > found.levels.tp1);
  assert.ok(found.levels.risk >= found.atr - 1e-9 && found.levels.risk <= 3 * found.atr + 1e-9);
  assert.ok(found.rsi > 50 && found.rsi < 70);
});

test("groupTakerOrders merges fills of one taker order (same time and side)", () => {
  const trades = [
    { a: 1, p: "100", q: "1", T: 10, m: false },
    { a: 2, p: "101", q: "2", T: 10, m: false },
    { a: 3, p: "101", q: "1", T: 10, m: true },
    { a: 4, p: "99", q: "5", T: 11, m: true },
  ];
  const o = groupTakerOrders(trades);
  assert.equal(o.length, 3);
  assert.deepEqual([o[0].side, o[0].qty, o[0].usd, o[0].firstId, o[0].lastId], ["BUY", 3, 302, 1, 2]);
  assert.equal(o[1].side, "SELL");
  assert.equal(o[2].usd, 495);
});

test("whale thresholds: BTC 500k, ETH 250k, XRP 100k, SOL 100k", () => {
  assert.ok(isWhale("BTC", 500000) && !isWhale("BTC", 499999));
  assert.ok(isWhale("ETH", 250000) && !isWhale("ETH", 249999));
  assert.ok(isWhale("XRP", 100000) && !isWhale("XRP", 99999));
  assert.ok(isWhale("SOL", 100000) && !isWhale("SOL", 99999));
  assert.ok(!isWhale("DOGE", 1e12));
});

test("whale pressure windows and combined signal", () => {
  const now = 10_000_000;
  const whales = [
    { s: "BTC", t: now - 60_000, side: "BUY", usd: 2e6 },
    { s: "BTC", t: now - 120_000, side: "BUY", usd: 1e6 },
    { s: "BTC", t: now - 30 * 60_000, side: "SELL", usd: 1e6 },
    { s: "ETH", t: now - 60_000, side: "SELL", usd: 5e5 },
  ];
  const p15 = whalePressure(whales, "BTC", 15 * 60_000, now);
  assert.deepEqual([p15.buyUsd, p15.sellUsd, p15.count, p15.buyRatio], [3e6, 0, 2, 1]);
  const p60 = whalePressure(whales, "BTC", 60 * 60_000, now);
  assert.deepEqual([p60.netUsd, p60.count], [2e6, 3]);
  const bull = { takerBuyRatio: 0.6, e50: 2, e200: 1, macd: { line: 1, signal: 0 } };
  assert.equal(whaleSignal(p60, bull).label, "GÜÇLÜ ALIM");
  const bear = { takerBuyRatio: 0.4, e50: 1, e200: 2, macd: { line: 0, signal: 1 } };
  const sellP = whalePressure(whales, "ETH", 15 * 60_000, now);
  assert.equal(whaleSignal({ ...sellP, count: 3 }, bear).label, "GÜÇLÜ SATIŞ");
  assert.equal(whaleSignal(whalePressure([], "SOL", 1, now), null).label, "NÖTR");
});

function rec(dir, entry, risk) {
  const s = dir === "LONG" ? 1 : -1;
  return newSignalRecord("BTC", "15m", {
    direction: dir,
    entry,
    atr: risk,
    rsi: 55,
    candleOpenTime: 0,
    candleCloseTime: 899_999,
    levels: { sl: entry - s * risk, tp1: entry + s * risk, tp2: entry + 2 * s * risk, tp3: entry + 3 * s * risk, risk },
  });
}
const bar = (i, high, low, close) => ({ openTime: i * 900_000, closeTime: i * 900_000 + 899_999, high, low, close });

test("spot record stores entry, stop and all three targets", () => {
  const r = rec("LONG", 100, 2);
  assert.deepEqual([r.entry, r.sl, r.tp1, r.tp2, r.tp3, r.stop, r.status, r.scoring], [100, 98, 102, 104, 106, 98, "OPEN", 2]);
  assert.deepEqual(r.hits, [false, false, false]);
});

test("spot performance: STOP, TP1/TP2/TP3 with 1/3 exits, conservative same candle, expiry, reversal", () => {
  const sl = evaluateRecord(rec("LONG", 100, 2), [bar(1, 101, 97.5, 98)]);
  assert.deepEqual([sl.status, sl.r, sl.exit], ["SL", -1, 98]);
  // TP1, then back to entry: 1/3 at +1R, the rest at 0R.
  const be = evaluateRecord(rec("LONG", 100, 2), [bar(1, 102.5, 99.5, 102), bar(2, 101, 99.9, 100)]);
  assert.deepEqual([be.status, be.r, be.exit, be.hits], ["BE_TP1", 0.3333, 100, [true, false, false]]);
  // TP2, then the profit-protection stop at TP1: 1/3·1 + 1/3·2 + 1/3·1.
  const ps = evaluateRecord(rec("SHORT", 100, 2), [bar(1, 100.5, 97.5, 98), bar(2, 98.5, 95.9, 96), bar(3, 98.2, 96, 98)]);
  assert.deepEqual([ps.status, ps.r, ps.exit], ["PS_TP2", 1.3333, 98]);
  // All three targets: 1/3·1 + 1/3·2 + 1/3·3 = +2R.
  const tp3 = evaluateRecord(rec("LONG", 100, 2), [bar(1, 102.5, 99.5, 102), bar(2, 104.5, 101, 104), bar(3, 106.2, 103, 106)]);
  assert.deepEqual([tp3.status, tp3.r, tp3.exit, tp3.hits], ["TP3", 2, 106, [true, true, true]]);
  // Stop and TP1 inside the same candle → stop (conservative).
  assert.equal(evaluateRecord(rec("LONG", 100, 2), [bar(1, 102.5, 97.5, 100)]).status, "SL");
  const open = evaluateRecord(rec("LONG", 100, 2), [bar(0, 200, 0, 100), bar(1, 101, 99, 100.5)]);
  assert.deepEqual([open.status, open.bars], ["OPEN", 1], "signal candle itself is ignored");
  evaluateRecord(open, [bar(1, 101, 99, 100.5)]);
  assert.equal(open.bars, 1, "candles are not counted twice");
  const exp = evaluateRecord(rec("LONG", 100, 2), Array.from({ length: 100 }, (_, i) => bar(i + 1, 101, 99, 101)));
  assert.deepEqual([exp.status, exp.bars, exp.r], ["EXPIRED", 96, 0.5]);
  // Expiry after TP1: no "at least +1R" floor — 1/3·1 + 2/3·0.25.
  const exp1 = evaluateRecord(rec("LONG", 100, 2), [bar(1, 102.2, 100.2, 101), ...Array.from({ length: 95 }, (_, i) => bar(i + 2, 101, 100.2, 100.5))]);
  assert.deepEqual([exp1.status, exp1.r], ["EXPIRED", 0.5]);
  const rv = reverseRecord(rec("LONG", 100, 2), 99, 1);
  assert.deepEqual([rv.status, rv.r], ["REVERSED", -0.5]);

  const st = performanceStats([be, ps, tp3, exp, rv, sl, open]);
  assert.deepEqual([st.total, st.open, st.closed, st.wins, st.losses, st.flat], [7, 1, 6, 4, 2, 0]);
  assert.deepEqual([st.tp1, st.tp2, st.tp3, st.sl], [3, 2, 1, 1]);
  near(st.winRate, 4 / 6, 1e-9);
  near(st.avgR, (0.3333 + 1.3333 + 2 + 0.5 - 0.5 - 1) / 6, 1e-9);
});

test("spot stats: open signals never count, R = 0 is neither win nor loss, empty → null", () => {
  const open = rec("LONG", 100, 2);
  evaluateRecord(open, [bar(1, 102.5, 100.5, 102)]); // TP1 reached but still open
  assert.equal(open.status, "OPEN");
  const st = performanceStats([open]);
  assert.deepEqual([st.open, st.closed, st.tp1, st.wins], [1, 0, 0, 0]);
  assert.equal(st.winRate, null);
  assert.equal(st.avgR, null);
  const flat = reverseRecord(rec("LONG", 100, 2), 100, 1);
  const st2 = performanceStats([flat, open]);
  assert.deepEqual([st2.closed, st2.wins, st2.losses, st2.flat, st2.winRate, st2.avgR], [1, 0, 0, 1, 0, 0]);
});

test("older spot records: stored fields untouched, real R used, open ones continue with TP3", () => {
  const legacy = (o) => ({ id: "X", symbol: "ETH", tf: "15m", dir: "LONG", entry: 100, sl: 98, tp1: 102, tp2: 104, risk: 2, candleOpenTime: 0, time: 899_999, bars: 10, ...o });
  const tp1 = legacy({ status: "TP1", tp1Hit: true, r: 1, exit: 100 });
  const tp2 = legacy({ status: "TP2", tp1Hit: true, r: 2, exit: 104 });
  const slr = legacy({ status: "SL", tp1Hit: false, r: -1, exit: 98 });
  const exp = legacy({ status: "EXPIRED", tp1Hit: true, r: 1, exit: 101 }); // old floor: max(1, 0.5)
  const before = JSON.stringify([tp1, tp2, slr, exp]);
  assert.deepEqual([tp1, tp2, slr, exp].map(realR), [0, 2, -1, 0.5]);
  const st = performanceStats([tp1, tp2, slr, exp]);
  assert.deepEqual([st.closed, st.wins, st.losses, st.flat, st.tp1, st.tp2], [4, 2, 1, 1, 3, 1]);
  near(st.avgR, (0 + 2 - 1 + 0.5) / 4, 1e-9);
  assert.equal(JSON.stringify([tp1, tp2, slr, exp]), before, "stored records are not modified");

  // An open record from the old tracker (TP1 already reached, no TP3) keeps its TP1 and goes on to TP3.
  const open = legacy({ status: "OPEN", tp1Hit: true, r: null, exit: null, lastEval: 900_000 });
  evaluateRecord(open, [bar(2, 104.1, 101, 104), bar(3, 106.1, 104, 106)]);
  assert.deepEqual([open.tp3, open.hits, open.status, open.r], [106, [true, true, true], "TP3", 2]);
  assert.deepEqual(targetHits(tp2), [true, true, false]);
});

test("price formatting adapts to price size", () => {
  assert.equal(fmtPrice(46460), "46,460.00");
  assert.equal(fmtPrice(0.76123), "0.76123");
  assert.equal(fmtPrice(60.05), "60.050");
});
