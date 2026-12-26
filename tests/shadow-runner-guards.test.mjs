// Shadow V1 — runner safety guards: the 12-page catch-up limit, the hourly continuity / ordering of the 999 candles
// before the first candle to process, and complete mark-price history. Whenever history is missing, duplicated or out
// of order, the symbol is not processed, nothing is judged and its cursor does not move.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAll } from "./shadow-fixture.mjs";
import { cutData, fixtureMarket, memoryRepo, sliceFrom } from "./shadow-helpers.mjs";
import { FETCH_LIMIT, MAX_CATCHUP_PAGES, hourlySequence, pagesFrom, runShadow } from "../netlify/shadow/runner.mts";
import { W } from "../netlify/shadow/engine.mts";
import { createMarketData } from "../netlify/shadow/market-data.mts";
import { backtest } from "../netlify/shadow/backtest.mts";

const H = 3600_000;
const END = Date.UTC(2026, 11, 11, 23);
const at = (hour) => hour + 2 * 60_000;
const recent = () => sliceFrom(loadAll(), END - 3000 * H);
const c = (t) => ({ openTime: t, closeTime: t + H - 1 });

// Wraps a market so that one symbol's candles / mark prices can be altered.
function tampered(market, symbol, { candles = (x) => x, marks = (x) => x } = {}) {
  const wrap = (fn, alter) => async (s, ...a) => (s === symbol ? alter(await fn(s, ...a)) : fn(s, ...a));
  return {
    ...market,
    klines: wrap(market.klines, candles),
    klinesFrom: wrap(market.klinesFrom, candles),
    markKlines: wrap(market.markKlines, marks),
    markKlinesFrom: wrap(market.markKlinesFrom, marks),
  };
}
const without = (t) => (list) => list.filter((x) => x.openTime !== t);
const doubled = (t) => (list) => list.flatMap((x) => (x.openTime === t ? [x, { ...x }] : [x]));
const swapped = (t) => (list) => {
  const out = [...list];
  const i = out.findIndex((x) => x.openTime === t);
  if (i > 0) [out[i - 1], out[i]] = [out[i], out[i - 1]];
  return out;
};
const btcRecords = (repo) => Object.values(repo.db.signals).filter((s) => s.symbol === "BTC").length + Object.values(repo.db.trades).filter((t) => t.symbol === "BTC").length;

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

test("pagesFrom: complete only when `until` is reached; 12-page limit, empty and short pages are incomplete", async () => {
  const T0 = Date.UTC(2020, 0, 1);
  const full = async (start, limit) => Array.from({ length: limit }, (_, i) => c(start + i * H));
  const now = Date.UTC(2030, 0, 1);
  let r = await pagesFrom(full, T0, T0 + MAX_CATCHUP_PAGES * FETCH_LIMIT * H, now);
  assert.equal(r.complete, true, "exactly 12 pages reach until");
  assert.equal(r.list.length, MAX_CATCHUP_PAGES * FETCH_LIMIT);
  r = await pagesFrom(full, T0, T0 + (MAX_CATCHUP_PAGES * FETCH_LIMIT + 1) * H, now);
  assert.equal(r.complete, false, "one more candle than 12 pages hold");
  assert.match(r.reason, /12 sayfa sınırına ulaşıldı/);
  r = await pagesFrom(async () => [], T0, T0 + 10 * H, now);
  assert.equal(r.complete, false);
  assert.match(r.reason, /geçmiş veri yok/);
  r = await pagesFrom(async (start) => [c(start), c(start + H)], T0, T0 + 10 * H, now);
  assert.equal(r.complete, false);
  assert.match(r.reason, /kısa sayfa/);
  // a page reaching into the recent range is cut at `until` (no overlap, no duplicate)
  r = await pagesFrom(full, T0, T0 + 10 * H, now);
  assert.equal(r.complete, true);
  assert.deepEqual(r.list.map((x) => x.openTime), Array.from({ length: 10 }, (_, i) => T0 + i * H));
});

test("hourlySequence: exactly one candle per hour in order; missing, duplicate and out-of-order candles are refused", () => {
  const T0 = Date.UTC(2020, 0, 1);
  const list = Array.from({ length: 20 }, (_, i) => c(T0 + i * H));
  assert.equal(hourlySequence(list, T0 + 2 * H, T0 + 15 * H, "mum").seq.length, 14);
  assert.match(hourlySequence(without(T0 + 5 * H)(list), T0, T0 + 19 * H, "mum").reason, /eksik mum/);
  assert.match(hourlySequence(doubled(T0 + 5 * H)(list), T0, T0 + 19 * H, "mum").reason, /yinelenen veya sırasız/);
  assert.match(hourlySequence(swapped(T0 + 5 * H)(list), T0, T0 + 19 * H, "mum").reason, /yinelenen veya sırasız/);
  assert.match(hourlySequence(list.slice(1), T0, T0 + 19 * H, "mum").reason, /eksik mum/, "first candle missing");
  assert.match(hourlySequence(list.slice(0, -1), T0, T0 + 19 * H, "mum").reason, /eksik mum/, "last candle missing");
  // problems outside the required range do not matter
  assert.equal(hourlySequence(doubled(T0)(without(T0 + 19 * H)(list)), T0 + H, T0 + 18 * H, "mum").ok, true);
});

// ---------------------------------------------------------------------------
// 12-page catch-up limit
// ---------------------------------------------------------------------------

async function pageLimitCase(extraHours) {
  const btc = [loadAll()[0]];
  const now = at(END - H);
  const market = fixtureMarket(btc, { now });
  const recentFrom = Math.min(...(await market.klines("BTC", FETCH_LIMIT)).filter((x) => x.closeTime < now).map((x) => x.openTime));
  // candles needed before the recent fetch = 12 × 1,500 (+ extraHours)
  const cursor = recentFrom - (MAX_CATCHUP_PAGES * FETCH_LIMIT + extraHours) * H + (W - 1) * H;
  const repo = memoryRepo();
  repo.db.cursor["V1|BTC"] = cursor;
  const r = await runShadow({ now, market, repo });
  return { r, repo, cursor, now, btc };
}

test("12-page limit reached with history still missing: nothing is processed and the cursor does not move", async () => {
  const { r, repo, cursor } = await pageLimitCase(1);
  assert.match(r.stats.symbols.BTC.error, /mum geçmişi eksik: 12 sayfa sınırına ulaşıldı.*imleç ilerletilmedi/);
  assert.equal(repo.db.cursor["V1|BTC"], cursor);
  assert.equal(btcRecords(repo), 0);
});

test("history needing exactly 12 pages is read completely and judged like the backtest", async () => {
  const { r, repo, cursor, now, btc } = await pageLimitCase(0);
  assert.equal(r.stats.symbols.BTC.error, null);
  assert.equal(repo.db.cursor["V1|BTC"], END - 2 * H);
  assert.equal(r.stats.symbols.BTC.candles, (END - 2 * H - cursor) / H);
  const bt = backtest(cutData(btc, now), { signalsFrom: cursor + H, collectSignals: true });
  const key = (s) => `${s.symbol}|${s.signalOpen}`;
  assert.deepEqual(Object.values(repo.db.signals).map(key).sort(), bt.signals.map(key).sort());
  const early = (s) => s.outcome === "REJECTED" && /^(CONTINUITY|MARK_PRICE)/.test(s.reasons[0]);
  assert.deepEqual(Object.values(repo.db.signals).filter(early).map(key).sort(), bt.signals.filter(early).map(key).sort());
});

// ---------------------------------------------------------------------------
// Missing / duplicate / out-of-order candles and mark prices
// ---------------------------------------------------------------------------

test("first run: a missing, duplicate or out-of-order candle among the 999 needed stops only that symbol", async () => {
  const data = recent();
  const now = at(END - H);
  const lastOpen = END - 2 * H;
  const cases = [
    ["eksik mum", { candles: without(lastOpen - 500 * H) }, /mum: eksik mum/],
    ["ilk gerekli mum eksik", { candles: without(lastOpen - W * H) }, /mum: eksik mum/],
    ["yinelenen mum", { candles: doubled(lastOpen - 300 * H) }, /mum: yinelenen veya sırasız/],
    ["sırasız mum", { candles: swapped(lastOpen - 200 * H) }, /mum: yinelenen veya sırasız/],
    ["son kapanan mum yinelenmiş", { candles: doubled(lastOpen) }, /mum: yinelenen veya sırasız/],
  ];
  for (const [name, alter, re] of cases) {
    const repo = memoryRepo();
    const r = await runShadow({ now, market: tampered(fixtureMarket(data, { now }), "BTC", alter), repo });
    assert.equal(r.status, "PARTIAL", name);
    assert.match(r.stats.symbols.BTC.error, re, name);
    assert.match(r.stats.symbols.BTC.error, /imleç ilerletilmedi/, name);
    assert.equal(repo.db.cursor["V1|BTC"], undefined, name);
    assert.equal(btcRecords(repo), 0, name);
    for (const s of ["ETH", "XRP", "SOL"]) assert.equal(repo.db.cursor[`V1|${s}`], lastOpen, `${name}: ${s} unaffected`);
  }
  // a gap outside the needed 999 + 1 candles does not block
  const repo = memoryRepo();
  const r = await runShadow({ now, market: tampered(fixtureMarket(data, { now }), "BTC", { candles: without(lastOpen - 1400 * H) }), repo });
  assert.equal(r.status, "OK");
  assert.equal(repo.db.cursor["V1|BTC"], lastOpen);
});

test("missing or duplicate mark prices: the signal is never treated as verified and the cursor does not move", async () => {
  const data = recent();
  // a real signal candle that the backtest takes, so the mark-price check matters for it
  const sig = backtest(cutData(data, at(END)), { signalsFrom: END - 400 * H, collectSignals: true }).signals.find((s) => s.symbol === "BTC" && s.outcome === "TAKEN");
  assert.ok(sig, "a BTC signal in the last 400 hours");
  const now = at(sig.signalOpen + H);
  const cases = [
    ["sinyal mumunun mark-price'ı yok", without(sig.signalOpen), /mark-price: eksik mum/],
    ["pencere içinde mark-price eksik", without(sig.signalOpen - 700 * H), /mark-price: eksik mum/],
    ["pencerenin ilk mark-price'ı eksik", without(sig.signalOpen - (W - 1) * H), /mark-price: eksik mum/],
    ["yinelenen mark-price", doubled(sig.signalOpen - 10 * H), /mark-price: yinelenen veya sırasız/],
    ["hiç mark-price yok", () => [], /mark-price geçmişi eksik/],
  ];
  for (const [name, marks, re] of cases) {
    const repo = memoryRepo();
    const r = await runShadow({ now, market: tampered(fixtureMarket(data, { now }), "BTC", { marks }), repo });
    assert.match(r.stats.symbols.BTC.error ?? "", re, name);
    assert.match(r.stats.symbols.BTC.error, /imleç ilerletilmedi/, name);
    assert.equal(repo.db.signals[`V1|BTC|${sig.signalOpen}`], undefined, `${name}: signal not judged`);
    assert.equal(btcRecords(repo), 0, name);
    assert.equal(repo.db.cursor["V1|BTC"], undefined, name);
  }
  // with complete data the same run takes it, with the mark-price check passed
  const repo = memoryRepo();
  await runShadow({ now, market: fixtureMarket(data, { now }), repo });
  const rec = repo.db.signals[`V1|BTC|${sig.signalOpen}`];
  assert.equal(rec.outcome, "TAKEN");
  assert.equal(rec.detail.markPrice, "GEÇTİ");
});

test("later run: a candle missing among the new candles keeps the cursor; the next complete run equals an undisturbed history", async () => {
  const data = recent();
  const h0 = END - 300 * H;
  const clean = memoryRepo();
  const bad = memoryRepo();
  for (const repo of [clean, bad]) await runShadow({ now: at(h0), market: fixtureMarket(data, { now: at(h0) }), repo });
  const cursor0 = bad.db.cursor["V1|BTC"];
  const r = await runShadow({ now: at(h0 + 5 * H), market: tampered(fixtureMarket(data, { now: at(h0 + 5 * H) }), "BTC", { candles: without(h0 + 2 * H) }), repo: bad });
  assert.match(r.stats.symbols.BTC.error, /mum: eksik mum/);
  assert.equal(bad.db.cursor["V1|BTC"], cursor0, "cursor stays where it was");
  for (const repo of [clean, bad]) await runShadow({ now: at(h0 + 6 * H), market: fixtureMarket(data, { now: at(h0 + 6 * H) }), repo });
  const strip = (db) => JSON.stringify({ signals: Object.values(db.signals).map((s) => `${s.symbol}|${s.signalOpen}|${s.outcome}`).sort(), trades: db.trades, cursor: db.cursor });
  assert.equal(strip(bad.db), strip(clean.db));
});

test("long outage: a missing candle or mark price inside the paged history stops the symbol; a complete retry processes it", async () => {
  const data = recent();
  const A = END - 1000 * H;
  const B = END - 200 * H; // 800 h outage: candles and mark prices are paged in
  for (const [name, alter, re] of [
    ["sayfadaki mum eksik", { candles: without(A - 400 * H) }, /mum: eksik mum/],
    ["sayfadaki mum yinelenmiş", { candles: doubled(A - 300 * H) }, /mum: yinelenen veya sırasız/],
    ["sayfadaki mark-price eksik", { marks: without(A - 100 * H) }, /mark-price: eksik mum/],
  ]) {
    const repo = memoryRepo();
    const clock = { now: at(A) };
    const market = fixtureMarket(data, clock);
    await runShadow({ now: clock.now, market, repo });
    const cursor0 = repo.db.cursor["V1|BTC"];
    const before = btcRecords(repo);
    clock.now = at(B);
    const r = await runShadow({ now: clock.now, market: tampered(market, "BTC", alter), repo });
    assert.ok(market.calls.some((x) => x[0] === "klinesFrom" || x[0] === "markKlinesFrom"), `${name}: history was paged`);
    assert.match(r.stats.symbols.BTC.error, re, name);
    assert.equal(repo.db.cursor["V1|BTC"], cursor0, name);
    assert.equal(btcRecords(repo), before, name);
    const ok = await runShadow({ now: clock.now + 60_000, market, repo });
    assert.equal(ok.stats.symbols.BTC.error, null, `${name}: complete retry`);
    assert.equal(repo.db.cursor["V1|BTC"], B - H);
  }
});


test("funding catch-up starts at the first unprocessed candle and includes an older open position", async () => {
  const data = recent();
  const now = at(END - H);
  const repo = memoryRepo();
  const market = fixtureMarket(data, { now });
  const cursor = END - 100 * H;
  repo.db.cursor["V1|BTC"] = cursor;
  repo.db.cursor["V1|ETH"] = cursor;
  repo.db.trades["open-btc"] = {
    id: "open-btc", version: "V1", symbol: "BTC", dir: "LONG",
    signalOpen: END - 120 * H, entryTime: END - 110 * H,
    entry: 100, stop: 99, risk: 1, atr: 1, capped: false, status: "OPEN",
  };
  await runShadow({ now, market, repo });
  const btcFunding = market.calls.find((x) => x[0] === "funding" && x[1] === "BTC");
  assert.equal(btcFunding[2], END - 110 * H, "open position entry is earlier than the cursor");
  const ethFunding = market.calls.find((x) => x[0] === "funding" && x[1] === "ETH");
  assert.equal(ethFunding[2], cursor + H, "closed-history catch-up starts after the cursor");
});



test("Binance funding pagination reads every page and refuses a truncated 12-page history", async () => {
  const start = Date.UTC(2025, 0, 1);
  const calls = [];
  let page = 0;
  const fetchImpl = async (url) => {
    const u = new URL(url);
    calls.push({ startTime: Number(u.searchParams.get("startTime")), limit: Number(u.searchParams.get("limit")) });
    page++;
    const rows = page === 1
      ? Array.from({ length: 1000 }, (_, i) => ({ fundingTime: start + i * 8 * H, fundingRate: "0.0001", markPrice: "100" }))
      : [{ fundingTime: start + 1000 * 8 * H, fundingRate: "0.0002", markPrice: "101" }];
    return { ok: true, json: async () => rows };
  };
  const market = createMarketData(fetchImpl);
  const all = await market.funding("BTC", start);
  assert.equal(all.length, 1001);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].startTime, start);
  assert.equal(calls[1].startTime, start + 999 * 8 * H + 1);
  assert.ok(calls.every((x) => x.limit === 1000));

  let pages = 0;
  const fullPages = createMarketData(async () => {
    pages++;
    return {
      ok: true,
      json: async () => Array.from({ length: 1000 }, (_, i) => ({
        fundingTime: start + ((pages - 1) * 1000 + i) * 8 * H,
        fundingRate: "0.0001",
        markPrice: "100",
      })),
    };
  });
  await assert.rejects(() => fullPages.funding("BTC", start), /exceeds 12 pages/);
  assert.equal(pages, 12, "never accepts a partial history beyond the page cap");
});


test("funding history failure leaves that symbol's cursor and records untouched", async () => {
  const data = recent();
  const now = at(END - H);
  const repo = memoryRepo();
  const cursor = END - 20 * H;
  repo.db.cursor["V1|BTC"] = cursor;
  const base = fixtureMarket(data, { now });
  const market = {
    ...base,
    async funding(symbol, startTime) {
      if (symbol === "BTC") throw new Error("funding history exceeds 12 pages");
      return base.funding(symbol, startTime);
    },
  };
  const result = await runShadow({ now, market, repo });
  assert.equal(result.status, "PARTIAL");
  assert.match(result.stats.symbols.BTC.error, /funding history exceeds 12 pages/);
  assert.equal(repo.db.cursor["V1|BTC"], cursor, "BTC cursor must not skip the unpriced interval");
  assert.equal(btcRecords(repo), 0, "BTC records must not be written without complete funding");
  for (const symbol of ["ETH", "XRP", "SOL"]) {
    assert.equal(repo.db.cursor[`V1|${symbol}`], END - 2 * H, `${symbol} can progress independently`);
  }
});
