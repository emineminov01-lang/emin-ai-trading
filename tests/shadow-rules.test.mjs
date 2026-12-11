// Shadow V1 — frozen rules, parameter separation from the live engine, and the exact behaviour of every rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SPEC, SPEC_HASH, canonical } from "../netlify/shadow/spec.mts";
import { buildPosition, exitOn, processCandle, rrCheck, settle, stopLevel, tradeId } from "../netlify/shadow/engine.mts";
import { STOP, EXPIRY_CANDLES } from "../public/js/engine.js";
import { FUTURES_COSTS, MAX_SIGNAL_DELAY_MS, VALIDITY_MS } from "../public/js/futures.js";
import { MIN_EFFECTIVE_RR, STRONG_LEVEL_TOUCHES } from "../public/js/signal-quality.js";

const H = 3600_000;
const T0 = Date.UTC(2026, 0, 1);
const candle = (i, o, h, l, c) => ({ openTime: T0 + i * H, open: o, high: h, low: l, close: c, volume: 1, closeTime: T0 + (i + 1) * H - 1 });

test("V1 spec is frozen and its version hash is pinned", () => {
  assert.equal(SPEC_HASH, "1b1f191e0a75485bd9bc5ffee18ec66bbcb7a9b1c709433ade398f218d01806d", "rules changed: a new version is required");
  assert.ok(Object.isFrozen(SPEC) && Object.isFrozen(SPEC.stop) && Object.isFrozen(SPEC.symbols));
  assert.throws(() => {
    "use strict";
    SPEC.stop.maxAtr = 3;
  });
  assert.equal(canonical({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
});

test("candidate V1 parameters are exactly the approved ones", () => {
  assert.equal(SPEC.version, "V1");
  assert.deepEqual([...SPEC.symbols], ["BTC", "ETH", "XRP", "SOL"]);
  assert.equal(SPEC.timeframe, "1h");
  assert.equal(SPEC.stop.swingLookback, 15);
  assert.equal(SPEC.stop.bufferAtr, 1);
  assert.equal(SPEC.stop.maxAtr, 4);
  assert.equal(SPEC.stop.overMax, "cap"); // A5 accepted for this test
  assert.equal(SPEC.stop.minAtr, null);
  assert.equal(SPEC.exit.expiryCandles, 48);
  assert.equal(SPEC.exit.gapExit, "open"); // K7
  assert.equal(SPEC.checks.rrOk.minRR, 1.0); // A2: the verified live definition
  assert.equal(SPEC.checks.rrOk.minTouches, 2);
  assert.equal(SPEC.checks.higherTimeframeFilter, false);
  assert.equal(SPEC.targets, null);
  assert.equal(SPEC.partialExits, false);
  assert.equal(SPEC.breakeven, false);
  assert.equal(SPEC.trailingStop, false);
  assert.equal(SPEC.costs.feePct, 0.05);
  assert.equal(SPEC.costs.slippagePct, 0.02);
  assert.equal(SPEC.missedSignal.graceMs, 15 * 60_000);
});

test("live engine parameters are untouched and not mixed with the candidate", () => {
  assert.deepEqual(STOP, { swingLookback: 15, bufferAtr: 0.5, minAtr: 1, maxAtr: 3 });
  assert.deepEqual(VALIDITY_MS, { "15m": 4 * H, "1h": 24 * H });
  assert.deepEqual(MAX_SIGNAL_DELAY_MS, { "15m": 10 * 60_000, "1h": 20 * 60_000 });
  assert.deepEqual(EXPIRY_CANDLES, { "15m": 96, "1h": 72 });
  assert.deepEqual(FUTURES_COSTS, { feePct: 0.05, slippagePct: 0.02 });
  assert.equal(MIN_EFFECTIVE_RR, 1.0);
  assert.equal(STRONG_LEVEL_TOUCHES, 2);
  assert.notEqual(SPEC.stop.bufferAtr, STOP.bufferAtr);
  assert.notEqual(SPEC.stop.maxAtr, STOP.maxAtr);
});

test("stop: 15-candle swing ∓ 1 ATR; capped at 4 ATR from the entry; rounded to the tick (A5)", () => {
  const cs = Array.from({ length: 20 }, (_, i) => candle(i, 100, 101, 90 + i * 0.1, 100));
  assert.equal(stopLevel(cs, 19, "LONG", 2), Math.min(...cs.slice(5, 20).map((c) => c.low)) - 2);
  assert.equal(stopLevel(cs, 19, "SHORT", 2), 101 + 2);
  // risk 100 - 88 = 12 > 4 × 2 → capped at 8
  const p = buildPosition("BTC", "LONG", T0, 2, 88, 100, T0 + H);
  assert.equal(p.capped, true);
  assert.equal(p.stop, 92);
  assert.equal(p.risk, 8);
  // not capped, tick 0.10 → LONG stop rounded down, SHORT up
  const q = buildPosition("BTC", "LONG", T0, 2, 97.03, 100, T0 + H);
  assert.equal(q.capped, false);
  assert.equal(q.stop, 97);
  const s = buildPosition("BTC", "SHORT", T0, 2, 102.01, 100, T0 + H);
  assert.equal(s.stop, 102.1);
  assert.equal(buildPosition("BTC", "LONG", T0, 2, 100.5, 100, T0 + H), null, "entry already beyond the stop level → no trade");
  assert.equal(p.id, tradeId("BTC", T0));
  assert.equal(p.id, `V1-BTC-1h-${T0}`);
});

test("exits: gap through the stop leaves at the open (K7), stop at the stop, 48th candle at its close", () => {
  const pos = { id: "x", version: "V1", symbol: "BTC", dir: "LONG", signalOpen: T0 - H, entryTime: T0, entry: 100, stop: 95, risk: 5, atr: 2, capped: false };
  assert.equal(exitOn(pos, candle(-1, 90, 90, 80, 85)), null, "candle before the entry is ignored");
  // entry candle: no gap check (its open is the entry), but its low counts
  assert.deepEqual(exitOn(pos, candle(0, 100, 101, 94, 96)), { reason: "STOP", price: 95, time: T0 + H - 1 });
  assert.deepEqual(exitOn(pos, candle(3, 93, 94, 92, 93)), { reason: "GAP_STOP", price: 93, time: T0 + 3 * H });
  assert.equal(exitOn(pos, candle(46, 100, 101, 99, 100)), null);
  assert.deepEqual(exitOn(pos, candle(47, 100, 101, 99, 100.5)), { reason: "EXPIRED", price: 100.5, time: T0 + 48 * H - 1 });
  // stop is checked before expiry on the 48th candle
  assert.equal(exitOn(pos, candle(47, 100, 101, 94, 100)).reason, "STOP");
  const short = { ...pos, dir: "SHORT", stop: 105 };
  assert.equal(exitOn(short, candle(2, 106, 107, 104, 106)).reason, "GAP_STOP");
  assert.equal(exitOn(short, candle(2, 101, 105, 100, 101)).reason, "STOP");
});

test("result: gross R, fee + slippage on entry and exit, real funding in (entry, exit] with mark fallback", () => {
  const pos = { id: "x", version: "V1", symbol: "BTC", dir: "LONG", signalOpen: T0 - H, entryTime: T0, entry: 100, stop: 95, risk: 5, atr: 2, capped: false };
  const funding = [
    { t: T0, rate: 0.01, mark: 100 }, // at the entry instant → not paid
    { t: T0 + 8 * H + 2, rate: 0.001, mark: 100 }, // LONG pays a positive rate
    { t: T0 + 16 * H + 3, rate: -0.002, mark: null }, // mark from the mark-price candle
    { t: T0 + 24 * H, rate: 0.5, mark: 100 }, // after the exit → not paid
  ];
  const tr = settle(pos, { reason: "EXPIRED", price: 110, time: T0 + 24 * H - 1 }, funding, (h) => (h === T0 + 16 * H ? 120 : undefined));
  assert.equal(tr.grossR, 2);
  assert.ok(Math.abs(tr.costR - (0.0007 * 210) / 5) < 1e-12);
  assert.ok(Math.abs(tr.fundingR - ((-0.001 * 100) / 5 + (0.002 * 120) / 5)) < 1e-12);
  assert.equal(tr.fundingEvents, 2);
  assert.ok(Math.abs(tr.netR - (tr.grossR - tr.costR + tr.fundingR)) < 1e-12);
  const sh = settle({ ...pos, dir: "SHORT", stop: 105 }, { reason: "STOP", price: 105, time: T0 + 9 * H - 1 }, funding, () => undefined);
  assert.equal(sh.grossR, -1);
  assert.ok(Math.abs(sh.fundingR - (0.001 * 100) / 5) < 1e-12, "SHORT receives a positive rate");
});

test("RR_OK: nearest strong level on the signal side must be ≥ 1.0 × risk (risk capped at 4 ATR)", () => {
  const lv = (res, sup = []) => ({ res, sup });
  assert.equal(rrCheck("LONG", 100, 1, 96, lv([])).ok, true, "no level → pass");
  assert.equal(rrCheck("LONG", 100, 1, 96, lv([{ p: 103, t: 2 }])).ok, false, "3 / 4 < 1");
  assert.equal(rrCheck("LONG", 100, 1, 96, lv([{ p: 104, t: 2 }])).ok, true);
  assert.equal(rrCheck("LONG", 100, 1, 96, lv([{ p: 101, t: 1 }])).ok, true, "one touch is not a strong level");
  assert.equal(rrCheck("LONG", 100, 1, 90, lv([{ p: 103.9, t: 3 }])).ok, false, "risk capped at 4 ATR → 3.9 / 4 < 1");
  assert.equal(rrCheck("SHORT", 100, 1, 103, lv([], [{ p: 98, t: 2 }])).ok, false);
  assert.equal(rrCheck("SHORT", 100, 1, 103, lv([], [{ p: 97, t: 2 }])).ok, true);
});

// Minimal context driving processCandle with scripted directions.
function scripted(dirs, candles, entryFn) {
  const analysis = (i) => ({ direction: dirs[i] ?? "BEKLE", entry: candles[i].close, atr: 1, rsi: 55, e50: 2, e200: 1, candleOpenTime: candles[i].openTime, macd: { hist: 1 } });
  return { symbol: "BTC", candles, dir: (i) => dirs[i] ?? "BEKLE", analysis, markWindow: () => null, entry: entryFn, funding: [], markOpenAt: () => undefined };
}

test("signals: same-direction ignored, missed entry recorded without a position (K8), opposite signal reverses", () => {
  const n = 1300;
  // steadily rising candles: no pivots, so no strong level blocks RR_OK and no stop is touched
  const cs = Array.from({ length: n }, (_, i) => candle(i, 100 + i * 0.01, 100.5 + i * 0.01, 99.5 + i * 0.01, 100 + i * 0.01));
  const dirs = Array(n).fill("BEKLE");
  dirs[1000] = "LONG";
  dirs[1005] = "LONG";
  dirs[1004] = "BEKLE";
  dirs[1010] = "SHORT";
  dirs[1009] = "BEKLE";
  const onTime = (i) => ({ open: cs[i + 1].open, time: cs[i + 1].openTime, onTime: true });
  const ctx = scripted(dirs, cs, onTime);
  let r = processCandle(ctx, 1000, null);
  assert.deepEqual(r.events.map((e) => e.kind), ["SIGNAL", "OPEN"]);
  assert.equal(r.events[0].signal.outcome, "TAKEN");
  const pos = r.pos;
  assert.equal(pos.entryTime, cs[1001].openTime);
  r = processCandle(ctx, 1005, pos);
  assert.equal(r.events[0].signal.outcome, "IGNORED_SAME_DIR");
  assert.equal(r.pos, pos);
  r = processCandle(ctx, 1010, pos);
  const kinds = r.events.map((e) => (e.kind === "SIGNAL" ? e.signal.outcome : e.kind === "CLOSE" ? e.trade.exitReason : "OPEN"));
  assert.deepEqual(kinds, ["REVERSED", "TAKEN", "OPEN"]);
  assert.equal(r.events[0].trade.exit, cs[1011].open);
  assert.equal(r.events[0].trade.exitTime, cs[1011].openTime);
  assert.equal(r.pos.dir, "SHORT");
  // missed entry: recorded, no position, the open position is not closed by a missed opposite signal
  const late = scripted(dirs, cs, (i) => ({ open: cs[i + 1].open, time: cs[i + 1].openTime, onTime: false }));
  r = processCandle(late, 1000, null);
  assert.deepEqual(r.events.map((e) => e.signal?.outcome), ["MISSED"]);
  assert.equal(r.pos, null);
  r = processCandle(late, 1010, pos);
  assert.deepEqual(r.events.map((e) => e.signal?.outcome), ["MISSED"]);
  assert.equal(r.pos, pos);
  // no entry data at all → MISSED; end of backtest data (undefined) → not judged
  assert.equal(processCandle(scripted(dirs, cs, () => null), 1000, null).events[0].signal.outcome, "MISSED");
  assert.deepEqual(processCandle(scripted(dirs, cs, () => undefined), 1000, null).events, []);
  // a direction that only continues is not a new signal
  dirs[999] = "LONG";
  assert.deepEqual(processCandle(ctx, 1000, null).events, []);
});
