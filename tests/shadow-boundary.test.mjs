// Shadow V1 — boundary cases of RR_OK (3 nearest levels) and of the 999-candle window (first judgeable signal at
// index 999), for the backtest and the hourly shadow run alike.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadAll } from "./shadow-fixture.mjs";
import { referenceSymbol } from "./shadow-reference.mjs";
import { cutData, fixtureMarket, memoryRepo, sliceFrom } from "./shadow-helpers.mjs";
import { FIRST_SIGNAL_INDEX, W, analysisCache, levelsAt, processCandle, rrCheck } from "../netlify/shadow/engine.mts";
import { backtest, backtestSymbol } from "../netlify/shadow/backtest.mts";
import { runShadow } from "../netlify/shadow/runner.mts";

const H = 3600_000;
const golden = JSON.parse(readFileSync(new URL("./fixtures/shadow-v1/golden-trades.json", import.meta.url), "utf8"));
const byId = new Map(golden.rows.map((r) => [r[0], r]));

// ---------------------------------------------------------------------------
// RR_OK
// ---------------------------------------------------------------------------

test("RR_OK uses only the 3 nearest levels on the signal side: a strong 4th level is never chosen", () => {
  // risk = 4 (close 100, stop level 96, ATR 1)
  const weak3 = [{ p: 100.5, t: 1 }, { p: 100.8, t: 1 }, { p: 101, t: 1 }];
  assert.deepEqual(rrCheck("LONG", 100, 1, 96, { res: [...weak3, { p: 102, t: 2 }], sup: [] }), { ok: true, effRR: null, level: null });
  // same levels in any order: the function sorts by distance itself
  assert.equal(rrCheck("LONG", 100, 1, 96, { res: [{ p: 102, t: 5 }, weak3[2], weak3[0], weak3[1]], sup: [] }).ok, true);
  // a strong level that IS the 3rd nearest is used
  const r = rrCheck("LONG", 100, 1, 96, { res: [{ p: 100.5, t: 1 }, { p: 100.8, t: 1 }, { p: 102, t: 2 }, { p: 110, t: 3 }], sup: [] });
  assert.equal(r.ok, false);
  assert.equal(r.level, 102);
  assert.equal(r.effRR, 0.5);
  // the nearest strong level among the 3 wins over a farther strong one
  assert.equal(rrCheck("LONG", 100, 1, 96, { res: [{ p: 103, t: 2 }, { p: 101, t: 2 }, { p: 105, t: 1 }], sup: [] }).level, 101);
  // levels on the wrong side of the close are ignored and do not take one of the 3 places
  const wrong = [{ p: 99, t: 3 }, { p: 98, t: 3 }, { p: 97, t: 3 }];
  assert.equal(rrCheck("LONG", 100, 1, 96, { res: [...wrong, { p: 101, t: 2 }], sup: [] }).level, 101);
  // SHORT mirror: supports below the close
  assert.equal(rrCheck("SHORT", 100, 1, 104, { res: [], sup: [{ p: 99.5, t: 1 }, { p: 99.2, t: 1 }, { p: 99, t: 1 }, { p: 98, t: 2 }] }).ok, true);
  assert.equal(rrCheck("SHORT", 100, 1, 104, { res: [], sup: [{ p: 99.5, t: 1 }, { p: 98, t: 2 }] }).ok, false);
});

test("RR_OK without a usable level passes (approved rule); exactly 1.0R passes, just below fails", () => {
  assert.equal(rrCheck("LONG", 100, 1, 96, { res: [], sup: [] }).ok, true);
  assert.equal(rrCheck("LONG", 100, 1, 96, { res: [{ p: 100.1, t: 1 }], sup: [] }).ok, true, "only weak levels");
  assert.equal(rrCheck("LONG", 100, 1, 96, { res: [{ p: 104, t: 2 }], sup: [] }).ok, true, "4 / 4 = 1.0R");
  assert.equal(rrCheck("LONG", 100, 1, 96, { res: [{ p: 103.999, t: 2 }], sup: [] }).ok, false);
});

test("chart levels on real data: at most 3 per side, all on the correct side, sorted by distance", () => {
  for (const d of loadAll()) {
    for (let i = W; i < d.candles.length; i += 1499) {
      const c = d.candles[i].close;
      const l = levelsAt(d.candles, i);
      assert.ok(l.res.length <= 3 && l.sup.length <= 3);
      assert.ok(l.res.every((x) => x.p > c) && l.sup.every((x) => x.p < c));
      for (const s of [l.res, l.sup]) for (let j = 1; j < s.length; j++) assert.ok(Math.abs(s[j].p - c) >= Math.abs(s[j - 1].p - c));
    }
  }
});

// ---------------------------------------------------------------------------
// 999-candle window
// ---------------------------------------------------------------------------

test("index boundary: windows exist from index 998; the first judgeable signal candle is index 999", () => {
  assert.equal(W, 999);
  assert.equal(FIRST_SIGNAL_INDEX, 999);
  const d = loadAll()[0];
  const c = d.candles.slice(0, 1001);
  const cache = analysisCache(c);
  assert.equal(cache.dir(997), null);
  assert.notEqual(cache.dir(998), null, "the first 999 closed candles give the first direction");
  // force each candle to look like a fresh LONG: index 998 is still never judged (no previous window)
  const ctx = (dirs) => ({
    symbol: "BTC",
    candles: c,
    dir: (i) => (i < 998 ? null : dirs[i]),
    analysis: (i) => ({ ...cache.analysis(i), direction: dirs[i] }),
    markWindow: () => null,
    entry: (i) => ({ open: c[i + 1].open, time: c[i + 1].openTime, onTime: true }),
    funding: [],
    markOpenAt: () => undefined,
  });
  assert.deepEqual(processCandle(ctx({ 998: "LONG", 999: "LONG" }), 998, null).events, []);
  assert.deepEqual(processCandle(ctx({ 998: "LONG", 999: "LONG" }), 999, null).events, [], "continuation from 998 is not a signal");
  const ev = processCandle(ctx({ 998: "BEKLE", 999: "LONG" }), 999, null).events;
  assert.ok(ev.length >= 1 && ev[0].kind === "SIGNAL", "a first appearance at index 999 is judged");
  assert.equal(ev[0].signal.signalOpen, c[999].openTime);
});

// The first golden trade of a symbol whose signal candle lies far enough into the data to be moved to index 999 / 998.
const SPAN = 1300; // candles kept from the new start: the first trade opens and closes well inside
const shift = (d, from) => ({ ...d, candles: d.candles.slice(from, from + SPAN), marks: d.marks.slice(from, from + SPAN), funding: d.funding });
function firstGoldenSignal(d) {
  const row = golden.rows.filter((r) => r[0].startsWith(`V1-${d.symbol}-`)).map((r) => ({ id: r[0], t: Number(r[0].split("-").pop()) })).sort((a, b) => a.t - b.t).find((r) => r.t - d.candles[0].openTime > 2000 * H);
  const j = d.candles.findIndex((c) => c.openTime === row.t);
  const trade = backtestSymbol(shift(d, j - 999)).trades[0];
  return { trade, j, goldenId: row.id };
}

test("backtest = reference = golden when a real signal candle sits exactly at index 999; at 998 it is not judged", () => {
  for (const d of loadAll()) {
    const { trade, j, goldenId } = firstGoldenSignal(d);
    assert.equal(trade.id, goldenId, `${d.symbol}: the trade found at index 999 is the golden one`);
    const at999 = shift(d, j - 999);
    assert.equal(at999.candles[999].openTime, trade.signalOpen);
    const e = backtestSymbol(at999).trades[0];
    const r = referenceSymbol(at999)[0];
    assert.equal(e.id, trade.id, `${d.symbol}: first trade at index 999`);
    assert.equal(r.id, trade.id, `${d.symbol}: reference agrees`);
    assert.equal(e.exitReason, byId.get(trade.id)[1]);
    assert.ok(Math.abs(e.netR - byId.get(trade.id)[2]) < 1e-8, "same net R as the golden list");
    assert.ok(Math.abs(r.net - e.netR) < 1e-9);
    const at998 = shift(d, j - 998);
    assert.notEqual(backtestSymbol(at998).trades[0]?.id, trade.id, `${d.symbol}: index 998 is not judged`);
    assert.notEqual(referenceSymbol(at998)[0]?.id, trade.id, `${d.symbol}: reference does not judge index 998 either`);
  }
});

test("shadow run takes the same signal at index 999 with the same position and result as the backtest", async () => {
  for (const d of loadAll().slice(0, 2)) {
    const { trade, j } = firstGoldenSignal(d);
    const data = [shift(d, j - 999)];
    const repo = memoryRepo();
    const clock = { now: trade.signalOpen + H + 2 * 60_000 }; // two minutes after the signal candle closed
    const market = fixtureMarket(data, clock);
    // only this symbol has data: the other three fail and are reported, they do not affect this one
    const r = await runShadow({ now: clock.now, market, repo });
    assert.equal(r.stats.symbols[d.symbol].candles, 1);
    assert.equal(repo.db.signals[`V1|${d.symbol}|${trade.signalOpen}`].outcome, "TAKEN");
    const pos = repo.db.trades[trade.id];
    for (const k of ["entry", "entryTime", "stop", "risk", "capped"]) assert.equal(pos[k], trade[k], `${trade.id} ${k}`);
    for (let h = clock.now + H; repo.db.trades[trade.id].status === "OPEN" && h <= trade.exitTime + 2 * H; h += H) {
      clock.now = h;
      await runShadow({ now: h, market, repo });
    }
    const done = repo.db.trades[trade.id];
    assert.equal(done.exitReason, trade.exitReason);
    assert.ok(Math.abs(done.netR - trade.netR) < 1e-12);
  }
});

test("shadow run with only 999 closed candles (signal at index 998) does not judge it and does not move the cursor", async () => {
  const d = loadAll()[0];
  const { trade, j } = firstGoldenSignal(d);
  const repo = memoryRepo();
  const clock = { now: trade.signalOpen + H + 2 * 60_000 };
  const r = await runShadow({ now: clock.now, market: fixtureMarket([shift(d, j - 998)], clock), repo });
  assert.match(r.stats.symbols.BTC.error, /mum geçmişi eksik: .*imleç ilerletilmedi/);
  assert.equal(repo.db.cursor["V1|BTC"], undefined);
  assert.deepEqual(Object.keys(repo.db.signals), []);
});

test("long outage (720 h > the 1,500-candle fetch): history is paged in, every signal is judged like in the backtest", async () => {
  const END = Date.UTC(2026, 11, 11, 23);
  const A = END - 60 * 24 * H;
  const B = END - 30 * 24 * H;
  const data = sliceFrom(loadAll(), A - 1200 * H);
  const repo = memoryRepo();
  const clock = { now: A + 2 * 60_000 };
  const market = fixtureMarket(data, clock);
  await runShadow({ now: clock.now, market, repo });
  clock.now = B + 2 * 60_000;
  const r = await runShadow({ now: clock.now, market, repo });
  assert.equal(r.status, "OK", r.error ?? "");
  assert.ok(market.calls.some((c) => c[0] === "klinesFrom") && market.calls.some((c) => c[0] === "markKlinesFrom"), "catch-up read older candles and mark prices");
  for (const s of Object.values(r.stats.symbols)) assert.equal(s.candles, 720);
  // every first-appearance signal of the processed candles (A−1h … B−1h) has exactly one record, as in the backtest
  const bt = backtest(cutData(data, clock.now), { signalsFrom: A - H, collectSignals: true });
  const key = (s) => `${s.symbol}|${s.signalOpen}`;
  assert.deepEqual(Object.values(repo.db.signals).map(key).sort(), bt.signals.map(key).sort());
  // checks that do not depend on an open position decide exactly the same
  const early = (s) => s.outcome === "REJECTED" && /^(CONTINUITY|MARK_PRICE)/.test(s.reasons[0]);
  assert.deepEqual(Object.values(repo.db.signals).filter(early).map(key).sort(), bt.signals.filter(early).map(key).sort());
  // signals whose entry was during the outage (after the first run's candle A−1h, before the last closed one B−1h)
  // were not traded retroactively
  for (const s of Object.values(repo.db.signals)) if (s.signalOpen > A - H && s.signalOpen < B - H) assert.notEqual(s.outcome, "TAKEN", key(s));
});
