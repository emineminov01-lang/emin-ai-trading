// KM3 V3 historical research (research/km3): look-ahead, live-equivalence, isolation and safety checks.
// The research engine is local-only; these tests make sure it stays separate from the live system.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { TARGET_SHARES, expectedR, newFuturesRecord, roundToTick, trackFutures } from "../public/js/futures.js";
import { SPEC, SPEC_HASH, MAIN_IDS, variants } from "../research/km3/spec.mjs";
import { loadSymbol, loadMinutes } from "../research/km3/data.mjs";
import { dailyCandles, trendAt, trendAllows } from "../research/km3/daily-trend.mjs";
import { signalCandidates } from "../research/km3/signals.mjs";
import { ambiguousA, assertRiskLimits, closeRec, openA, openC, peakOpenRisk, simulate, stepA, stepC, trackAlone, withNet } from "../research/km3/simulate.mjs";
import { blockBootstrapMean, holm, maxDrawdown, summarize } from "../research/km3/metrics.mjs";
import { assertAllowed } from "../research/km3/fetch-minutes.mjs";
import { TRADING_ENABLED, WITHDRAWALS_ENABLED } from "../netlify/lib/bitvavo.mts";
import { WHALE_TELEGRAM_ALERTS_ENABLED } from "../netlify/lib/telegram-format.mts";

const H = 3600_000;
const DIR = new URL("../research/km3/", import.meta.url);
const candle = (t, o, h, l, c) => ({ openTime: t, open: o, high: h, low: l, close: c, volume: 1, closeTime: t + H - 1 });

// ------------------------------------------------------------------ safety and isolation
test("safety switches are still off", () => {
  assert.equal(TRADING_ENABLED, false);
  assert.equal(WITHDRAWALS_ENABLED, false);
  assert.equal(WHALE_TELEGRAM_ALERTS_ENABLED, false);
});

test("research code is isolated from the live system, the shadow engine, Telegram, the exchange, the database and Blobs", () => {
  const files = readdirSync(DIR).filter((f) => f.endsWith(".mjs"));
  assert.ok(files.length >= 7);
  const allowed = new Set(["../../public/js/engine.js", "../../public/js/futures.js", "../../public/js/signal-quality.js"]);
  for (const f of files) {
    const src = readFileSync(new URL(f, DIR), "utf8");
    for (const [, spec] of src.matchAll(/^import[^"']*["']([^"']+)["']/gm)) {
      assert.ok(spec.startsWith("./") || spec.startsWith("node:") || allowed.has(spec), `${f} imports ${spec}`);
    }
    for (const bad of ["netlify/shadow", "netlify/lib", "@netlify/blobs", "@netlify/database", "getStore", "process.env", "api.telegram.org", "sendMessage", "/api/v3/order", "/fapi/v1/order"]) {
      assert.ok(!src.includes(bad), `${f} mentions ${bad}`);
    }
    if (f !== "fetch-minutes.mjs") assert.ok(!/\bfetch\(/.test(src), `${f} must not use the network`);
  }
  // not deployed: outside the publish and functions directories
  const toml = readFileSync(new URL("../netlify.toml", import.meta.url), "utf8");
  assert.match(toml, /publish = "public"/);
  assert.match(toml, /directory = "netlify\/functions"/);
});

test("1m fetcher can only GET public Binance USDⓈ-M 1m klines of the four coins", () => {
  const ok = "https://www.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1m&startTime=0&endTime=1&limit=60";
  assert.doesNotThrow(() => assertAllowed(ok));
  assert.throws(() => assertAllowed(ok, "POST"));
  assert.throws(() => assertAllowed(ok.replace("www.binance.com", "api.binance.com")));
  assert.throws(() => assertAllowed(ok.replace("/fapi/v1/klines", "/fapi/v1/order")));
  assert.throws(() => assertAllowed(ok.replace("interval=1m", "interval=1h")));
  assert.throws(() => assertAllowed(ok.replace("BTCUSDT", "DOGEUSDT")));
  assert.throws(() => assertAllowed(`${ok}&signature=x`));
});

test("rules are frozen: unverified rules are marked ASSUMPTION and the results belong to these rules", () => {
  assert.ok(Object.isFrozen(SPEC) && Object.isFrozen(SPEC.C.wideStop.variants));
  assert.match(SPEC.C.wideStop.source, /ASSUMPTION/);
  assert.match(SPEC.C.signal, /ASSUMPTION/);
  assert.match(SPEC.C.duration.source, /ASSUMPTION/);
  assert.match(SPEC.risk.source, /ASSUMPTION/);
  for (const t of ["T1", "T2", "T3"]) assert.equal(SPEC.trend.variants[t].source, "ASSUMPTION");
  assert.equal(SPEC.A.source, "LIVE");
  assert.deepEqual(MAIN_IDS, { A: "A", B: "B-T1", C: "C-T1-W25-24h" });
  assert.equal(new Set(variants().map((v) => v.id)).size, variants().length);
  const summaryFile = new URL("results/summary.json", DIR);
  if (existsSync(summaryFile)) assert.equal(JSON.parse(readFileSync(summaryFile, "utf8")).specHash, SPEC_HASH, "results/summary.json was produced with other rules: rerun");
});

// ------------------------------------------------------------------ daily trend (closed days only)
function hourlyDays(closes) {
  // one 1h candle per hour; every hour of day d closes at closes[d]
  const out = [];
  closes.forEach((c, d) => {
    for (let h = 0; h < 24; h++) out.push(candle((d * 24 + h) * H, c, c, c, c));
  });
  return out;
}

test("BTC daily trend only uses days whose last 1h candle has closed", () => {
  const closes = [100, 100, 100, 100, 100, 100, 100, 100, 50, 200];
  const days = dailyCandles(hourlyDays(closes));
  assert.equal(days.length, 10);
  // decision during day 8 (any hour before it closes) → last closed day is 7 → 100 vs 100 (day 0) → NEUTRAL
  assert.equal(trendAt(days, 8 * 24 * H + 15 * H, "T1"), "NEUTRAL");
  // the 23:00 candle of day 8 closes at 9·24h → day 8 is closed → 50 < 100 → DOWN
  assert.equal(trendAt(days, 9 * 24 * H, "T1"), "DOWN");
  assert.equal(trendAt(days, 9 * 24 * H - 1, "T1"), "NEUTRAL");
  // day 9 = 200 is not visible before it closes
  assert.equal(trendAt(days, 9 * 24 * H + 23 * H, "T1"), "DOWN");
  assert.equal(trendAt(days, 10 * 24 * H, "T1"), "UP");
  // not enough history
  assert.equal(trendAt(days, 7 * 24 * H, "T1"), null);
  // T2: SMA7 of days 2..8 = (6·100 + 50)/7 > 50 → DOWN
  assert.equal(trendAt(days, 9 * 24 * H, "T2"), "DOWN");
  // incomplete day is never a daily candle
  assert.equal(dailyCandles(hourlyDays(closes).slice(0, -1)).length, 9);
  assert.equal(trendAt(days, 9 * 24 * H, "NONE"), "ANY");
  assert.ok(trendAllows("UP", "LONG") && !trendAllows("UP", "SHORT") && !trendAllows("NEUTRAL", "LONG"));
});

test("T3 treats a 7-day change below 1 % as neutral", () => {
  const days = dailyCandles(hourlyDays([100, 100, 100, 100, 100, 100, 100, 100.5, 102]));
  assert.equal(trendAt(days, 8 * 24 * H, "T1"), "UP");
  assert.equal(trendAt(days, 8 * 24 * H, "T3"), "NEUTRAL");
  assert.equal(trendAt(days, 9 * 24 * H, "T3"), "UP");
});

test("a daily candle needs 24 different, consecutive full hours: a missing, repeated or off-hour candle drops the day", () => {
  const closes = [100, 100, 100, 100, 100, 100, 100, 100, 50, 200];
  const base = hourlyDays(closes);
  assert.equal(dailyCandles(base).length, 10);
  // order of the input does not matter
  assert.equal(dailyCandles([...base].reverse()).length, 10);
  const day8 = (h) => (8 * 24 + h) * H;
  // missing hour (05:00 of day 8 removed) → 23 candles → day 8 rejected
  const missing = base.filter((c) => c.openTime !== day8(5));
  assert.deepEqual(dailyCandles(missing).map((d) => d.day), [0, 1, 2, 3, 4, 5, 6, 7, 9]);
  // repeated hour: 05:00 replaced by a second 04:00 → still 24 candles but only 23 hours → rejected
  const repeated = base.map((c) => (c.openTime === day8(5) ? candle(day8(4), 50, 50, 50, 50) : c));
  assert.equal(repeated.filter((c) => Math.floor(c.openTime / (24 * H)) === 8).length, 24);
  assert.deepEqual(dailyCandles(repeated).map((d) => d.day), [0, 1, 2, 3, 4, 5, 6, 7, 9]);
  // 25 candles (one hour twice) → rejected
  const extra = [...base, candle(day8(23), 50, 50, 50, 50)];
  assert.deepEqual(dailyCandles(extra).map((d) => d.day), [0, 1, 2, 3, 4, 5, 6, 7, 9]);
  // a candle that does not open on a full hour → rejected
  const offHour = base.map((c) => (c.openTime === day8(5) ? candle(day8(5) + 60_000, 50, 50, 50, 50) : c));
  assert.deepEqual(dailyCandles(offHour).map((d) => d.day), [0, 1, 2, 3, 4, 5, 6, 7, 9]);
  // the rejected day 8 (close 50) is never used: at its close the trend still uses day 7 (100 vs 100 → NEUTRAL, not DOWN),
  // and once day 9 closes the 7 consecutive days the trend needs are broken → no trend instead of a wrong one
  assert.equal(trendAt(dailyCandles(base), 9 * 24 * H, "T1"), "DOWN");
  assert.equal(trendAt(dailyCandles(repeated), 9 * 24 * H, "T1"), "NEUTRAL");
  assert.equal(trendAt(dailyCandles(repeated), 10 * 24 * H, "T1"), null);
  // the frozen BTC data has no rejected day inside its range
  const days = dailyCandles(btc.candles);
  const first = Math.ceil(btc.candles[0].openTime / (24 * H));
  const last = Math.floor((btc.candles.at(-1).openTime + H) / (24 * H)) - 1;
  assert.equal(days.length, last - first + 1);
});

// ------------------------------------------------------------------ A: live equivalence
const sigA = (over = {}) => ({ symbol: "BTC", dir: "LONG", signalOpen: 0, entryTime: H, entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2, rr: [1, 2, 3], atr: 1, ...over });

test("A: R of every exit equals the live expectedR()", () => {
  for (const [hits, status, exit] of [[[false, false, false], "SL", 98], [[true, false, false], "BE_TP1", 100], [[true, true, false], "PS_TP2", 102], [[true, true, true], "TP3", 106], [[true, false, false], "EXPIRED", 101.3], [[false, false, false], "REVERSED", 99.1]]) {
    const rec = openA(sigA());
    rec.hits = hits;
    closeRec(rec, status, exit, 2 * H);
    assert.equal(rec.r, expectedR(rec), status);
  }
});

test("A: a non-ambiguous hour is tracked exactly like the live trackFutures()", () => {
  const seq = [candle(H, 100, 101, 99.5, 100.5), candle(2 * H, 100.5, 102.5, 100.2, 102), candle(3 * H, 102.4, 104.2, 102.3, 104), candle(4 * H, 104, 104.5, 101.9, 102)];
  const a = openA(sigA());
  for (const c of seq) {
    assert.equal(ambiguousA(a, c), false);
    stepA(a, c, "M1", {});
  }
  const live = newFuturesRecord({ ...sigA(), id: "x", tf: "1h", time: H, validUntil: 25 * H });
  trackFutures(live, seq);
  assert.deepEqual([a.status, a.r, a.hits], [live.status, live.r, live.hits]);
  assert.equal(a.status, "PS_TP2");
});

test("A: ambiguous hours are detected and bounded (CONS ≤ OPT); M1 replays the real minutes with trackFutures()", () => {
  const both = candle(2 * H, 100.5, 102.5, 97.5, 101); // stop and TP1 in the same hour
  const moved = candle(2 * H, 100.5, 102.5, 99.8, 101); // TP1 and then (maybe) back to entry
  for (const c of [both, moved]) assert.equal(ambiguousA(openA(sigA()), c), true);
  const run = (c, mode, ctx = {}) => {
    const r = openA(sigA());
    stepA(r, c, mode, ctx);
    return r;
  };
  assert.equal(run(both, "CONS").status, "SL");
  assert.equal(run(both, "OPT").hits[0], true);
  assert.equal(run(moved, "CONS").status, "BE_TP1");
  assert.equal(run(moved, "OPT").status, "OPEN");
  // minutes: TP1 first, then a dip that stays above entry → still open with stop at entry
  const mins = Array.from({ length: 60 }, (_, i) => [2 * H + i * 60_000, 101, i === 10 ? 102.5 : 101.2, i === 40 ? 99.9 : 100.8, 101]);
  const missing = new Set();
  const m = run(moved, "M1", { minutes: { BTC: { [2 * H]: mins } }, missing });
  // minute 40 dips to 99.9 < entry 100 after TP1 → live closes at breakeven; minute data decides, not the 1h candle
  assert.equal(m.status, "BE_TP1");
  assert.equal(m.resolvedHours, 1);
  const noData = run(moved, "M1", { minutes: {}, missing });
  assert.equal(noData.status, "BE_TP1"); // falls back to CONS and lists the hour
  assert.ok(missing.has(`BTC:${2 * H}`));
});

test("A: the position expires at the open after exactly 24 h, so the signal of hour 24 still sees it open", () => {
  const rec = openA(sigA());
  for (let i = 1; i <= 24; i++) stepA(rec, candle(i * H, 100, 100.5, 99.5, 100), "M1", {});
  assert.equal(rec.status, "OPEN");
  stepA(rec, candle(25 * H, 100.2, 100.5, 99.5, 100), "M1", {});
  assert.deepEqual([rec.status, rec.exit, rec.closedAt], ["EXPIRED", 100.2, 25 * H]);
});

// ------------------------------------------------------------------ C exits
test("C: 2.5 % TP and SL from the entry, rounded like the live levels; same hour → SL unless the minutes say otherwise", () => {
  const sig = { symbol: "BTC", dir: "LONG", signalOpen: 0, entryTime: H, entry: 40000 };
  const p = openC(sig, 24);
  assert.equal(p.tp, roundToTick(41000, "0.10", "down"));
  assert.equal(p.sl, roundToTick(39000, "0.10", "down"));
  const c = candle(2 * H, 40000, 41100, 38900, 40500);
  const go = (mode, ctx = {}) => {
    const x = openC(sig, 24);
    stepC(x, c, mode, ctx);
    return x.status;
  };
  assert.equal(go("CONS"), "SL");
  assert.equal(go("OPT"), "TP");
  const tpFirst = Array.from({ length: 60 }, (_, i) => [2 * H + i * 60_000, 40000, i === 5 ? 41100 : 40100, i === 30 ? 38900 : 39900, 40000]);
  assert.equal(go("M1", { minutes: { BTC: { [2 * H]: tpFirst } } }), "TP");
  const sameMinute = tpFirst.map((r, i) => (i === 5 ? [r[0], r[1], 41100, 38900, r[4]] : r));
  assert.equal(go("M1", { minutes: { BTC: { [2 * H]: sameMinute } } }), "SL");
  // gap through the stop fills at the open
  const g = openC(sig, 24);
  stepC(g, candle(2 * H, 38500, 39000, 38000, 38800), "CONS", {});
  assert.deepEqual([g.status, g.exit], ["SL", 38500]);
  // expiry at the open after 24 h
  const e = openC({ ...sig, dir: "SHORT" }, 24);
  for (let i = 1; i <= 25 && e.status === "OPEN"; i++) stepC(e, candle(i * H, 40000, 40100, 39900, 40000), "CONS", {});
  assert.deepEqual([e.status, e.closedAt], ["EXPIRED", 25 * H]);
});

// ------------------------------------------------------------------ real data: no look-ahead
const btc = loadSymbol("BTC");
const slice = (n) => ({ ...btc, candles: btc.candles.slice(0, n), marks: btc.marks.slice(0, n), funding: btc.funding.filter((f) => f.t < btc.candles[n - 1].closeTime) });

test("signals use the live functions: entry is the open AFTER the signal candle, never inside it", () => {
  const { signals } = signalCandidates(btc, { from: 999, to: 2500 });
  assert.ok(signals.length > 20);
  for (const s of signals) {
    assert.equal(s.entryTime, s.signalOpen + H);
    assert.equal(s.entry, roundToTick(btc.candles[s.k + 1].open, "0.10"));
    assert.ok(s.dir === "LONG" ? s.sl < s.entry && s.entry < s.tp1 : s.sl > s.entry && s.entry > s.tp1);
  }
});

test("cutting the data at any time T does not change anything that happened before T (A, B, C)", () => {
  const N = 3600;
  const ctxFull = { btcDays: dailyCandles(slice(N).candles), minutes: loadMinutes() };
  const full = signalCandidates(slice(N), { from: 999 }).signals;
  for (const cut of [2400, 3100]) {
    const part = slice(cut);
    const sigs = signalCandidates(part, { from: 999 }).signals;
    const T = part.candles.at(-1).openTime;
    assert.deepEqual(sigs, full.filter((s) => s.k < cut - 1), `signals before ${cut}`);
    const ctxPart = { btcDays: dailyCandles(part.candles), minutes: ctxFull.minutes };
    for (const v of [{ id: "A", system: "A" }, { id: "B-T1", system: "B", trend: "T1" }, { id: "C-T1-WOFF-24h", system: "C", trend: "T1", wide: "WOFF", hours: 24 }]) {
      const a = simulate(slice(N), full, v, "M1", ctxFull).trades.filter((t) => t.exitTime < T);
      const b = simulate(part, sigs, v, "M1", ctxPart).trades.filter((t) => t.exitTime < T);
      assert.deepEqual(b.map((t) => [t.signalOpen, t.status, t.exit]), a.map((t) => [t.signalOpen, t.status, t.exit]), `${v.id} cut ${cut}`);
    }
  }
});

// ------------------------------------------------------------------ portfolio risk: %1 per trade, 1 per coin, %4 total
test("total open risk across the four coins never exceeds 4 % and the limit check catches any breach", () => {
  const P = (symbol, entryTime, exitTime) => ({ symbol, entryTime, exitTime });
  // four coins open at the same time → 4 × 1 % = 4 % → allowed
  const four = ["BTC", "ETH", "XRP", "SOL"].map((s) => P(s, 0, 10 * H));
  assert.equal(assertRiskLimits(four).peakRiskPct, 4);
  // a reversal closes the old position and opens the new one at the same moment → still 1 on that coin
  assert.equal(assertRiskLimits([...four, P("BTC", 10 * H, 20 * H)]).peakPerSymbol.BTC, 1);
  // a position still open at the end of the data counts until the end
  assert.equal(peakOpenRisk([P("BTC", 0, null), P("ETH", 5 * H, 6 * H)]).peakTotal, 2);
  // breaches are reported
  assert.throws(() => assertRiskLimits([...four, P("BTC", H, 2 * H)]), /BTC: aynı anda 2/);
  assert.throws(() => assertRiskLimits([...four, P("DOGE", H, 2 * H)]), /toplam açık risk %5/);
  assert.equal(SPEC.risk.perTradePct * SPEC.data.symbols.length * SPEC.risk.maxOpenPerSymbol <= SPEC.risk.maxTotalRiskPct, true);
  // the real simulation of the four coins (A, B, C) stays within the limits
  const N = 3600;
  const data = SPEC.data.symbols.map((s) => {
    const d = s === "BTC" ? btc : loadSymbol(s);
    return { ...d, candles: d.candles.slice(0, N), marks: d.marks.slice(0, N), funding: d.funding.filter((f) => f.t < d.candles[N - 1].closeTime) };
  });
  const ctx = { btcDays: dailyCandles(data[0].candles), minutes: loadMinutes() };
  const sigs = data.map((d) => signalCandidates(d, { from: 999 }).signals);
  for (const v of [{ id: "A", system: "A" }, { id: "B-T1", system: "B", trend: "T1" }, { id: "C-NONE-WOFF-168h", system: "C", trend: "NONE", wide: "WOFF", hours: 168 }]) {
    const positions = [];
    data.forEach((d, i) => {
      const r = simulate(d, sigs[i], v, "M1", ctx);
      positions.push(...r.trades.map((t) => P(t.symbol, t.entryTime, t.exitTime)));
      if (r.openEntryTime != null) positions.push(P(d.symbol, r.openEntryTime, null));
    });
    assert.ok(positions.length > 10, v.id);
    const p = assertRiskLimits(positions, v.id);
    assert.ok(p.peakRiskPct <= 4, v.id);
    for (const n of Object.values(p.peakPerSymbol)) assert.equal(n, 1, v.id);
  }
});

// ------------------------------------------------------------------ live replay
test("A replays the live 1h records: same candles, same direction and the same exit type", () => {
  const live = JSON.parse(readFileSync(new URL("data/live-1h-2026-12-12.json", DIR), "utf8")).records;
  const minutes = loadMinutes();
  const data = {};
  let compared = 0;
  for (const r of live) {
    const d = (data[r.symbol] ??= loadSymbol(r.symbol));
    const k = d.candles.findIndex((c) => c.openTime === r.candleOpenTime);
    const [s] = signalCandidates(d, { from: k, to: k + 1 }).signals;
    assert.ok(s, `${r.id}: no first-appearance signal in the research`);
    assert.equal(s.dir, r.dir);
    assert.ok(Math.abs(s.entry - r.entry) / r.entry < 0.002, `${r.id} entry ${s.entry} vs ${r.entry}`);
    const t = trackAlone(d, s, "M1", { minutes });
    if (!t) continue; // 24 h not over before the end of the frozen data
    compared++;
    assert.equal(t.status, r.status, r.id);
    assert.ok(Math.abs(t.r - r.r) < 0.06, `${r.id} R ${t.r} vs ${r.r}`);
  }
  assert.ok(compared >= 9);
});

// ------------------------------------------------------------------ metrics
test("metrics: drawdown, profit factor, Holm and bootstrap behave as defined", () => {
  const tr = [1, -2, 0.5, -1, 3].map((r, i) => withNet({ grossR: r, costR: 0, fundingR: 0, entryTime: i, exitTime: i, riskPct: 1, status: "X", ambiguousHours: 0, resolvedHours: 0 }));
  assert.equal(maxDrawdown(tr), 2.5);
  const s = summarize(tr);
  assert.equal(s.n, 5);
  assert.equal(s.profitFactor, 4.5 / 3);
  assert.equal(s.flag, "YORUMLANMAZ");
  assert.deepEqual(holm([0.01, 0.04, 0.03]), [0.03, 0.06, 0.06]);
  const b = blockBootstrapMean(Array.from({ length: 40 }, (_, i) => (i % 2 ? 1 : 0.5)), { resamples: 500 });
  assert.ok(b.lo > 0 && b.p < 0.05);
  assert.equal(TARGET_SHARES.length, 3);
});

// ------------------------------------------------------------------ 4h trend: complete UTC blocks and no look-ahead
import { fourHourCandles, trend4hAt } from "../research/km3/four-hour-trend.mjs";
test("4h trend only uses complete UTC-aligned blocks that have closed", () => {
  const rows=[];
  for(let h=0;h<40;h++) rows.push(candle(h*H,100+h,101+h,99+h,100+h));
  const bars=fourHourCandles(rows);
  assert.equal(bars.length,10);
  assert.equal(trend4hAt(bars,32*H-1,"T1"),null);
  assert.equal(trend4hAt(bars,32*H,"T1"),"UP");
  assert.equal(trend4hAt(bars,33*H,"T1"),"UP");
  assert.equal(trend4hAt(bars,33*H,"T2"),"UP");
  assert.equal(trend4hAt(bars,40*H,"T1"),"UP");
  assert.equal(fourHourCandles(rows.slice(0,-1)).length,9);
  const gap=rows.filter(x=>x.openTime!==5*H);
  assert.ok(!fourHourCandles(gap).some(x=>x.openTime===4*H));
});
