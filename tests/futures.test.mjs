// Binance Futures signal engine tests: level math, data guards, tracking, stats, collector
// de-duplication and Telegram messages. Binance and Telegram are faked; Blobs runs locally.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobsServer } from "@netlify/blobs/server";
import { analyzeCandles, parseKlines } from "../public/js/engine.js";
import {
  checkCandles,
  evaluateFutures,
  futuresLevels,
  futuresStats,
  isCompleteSignal,
  newFuturesRecord,
  reverseFutures,
  roundToTick,
  trackFutures,
  VALIDITY_MS,
} from "../public/js/futures.js";

const OWNER = 999888777;
let server, dir, fut, bot, fmt, store;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-fut-"));
  server = new BlobsServer({ directory: dir, token: "local", port: 0 });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(
    JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: "test-site", token: "local" }),
  ).toString("base64");
  process.env.TELEGRAM_CHAT_ID = String(OWNER);
  // Extra chats the tests talk to; every other chat is unauthorized.
  process.env.TELEGRAM_ALLOWED_CHAT_IDS = "777,5,42,555";
  // /durum reads the Bitvavo status: keep the tests offline.
  delete process.env.BITVAVO_API_KEY;
  delete process.env.BITVAVO_API_SECRET;
  process.env.TELEGRAM_BOT_TOKEN = "123456789:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz";
  fut = await import("../netlify/lib/futures.mts");
  bot = await import("../netlify/lib/telegram-bot.mts");
  fmt = await import("../netlify/lib/futures-format.mts");
  store = await import("../netlify/lib/store.mts");
});

after(async () => {
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function reset() {
  const { blobs } = await store.store().list();
  await Promise.all(blobs.map((b) => store.store().delete(b.key)));
}

// ---------------------------------------------------------------------------
// Synthetic market: deterministic random walk; finds the first candle where LONG appears.
// ---------------------------------------------------------------------------

const M15 = 900_000;
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

function makeRaw(n, { seed = 7, start = 100, drift = 0.0004, t0 = 1_700_000_000_000 - (1_700_000_000_000 % M15) } = {}) {
  const r = rng(seed);
  const raw = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    const o = p;
    p = o * (1 + drift + (r() - 0.5) * 0.01);
    const hi = Math.max(o, p) * (1 + r() * 0.002);
    const lo = Math.min(o, p) * (1 - r() * 0.002);
    const vol = 100 + r() * 100 + (r() < 0.15 ? 200 : 0);
    const ot = t0 + i * M15;
    raw.push([ot, String(o), String(hi), String(lo), String(p), String(vol), ot + M15 - 1, String(vol * p), 100, String(vol / 2), String((vol * p) / 2), "0"]);
  }
  return raw;
}

const FULL_RAW = makeRaw(1400);
const FULL = parseKlines(FULL_RAW);
// First index i (≥ 1000) where the candle closing at i-1 turns LONG after a non-LONG candle.
const LONG_AT = (() => {
  for (let i = 1000; i < FULL.length; i++) {
    const a = analyzeCandles(FULL.slice(i - 1000, i));
    const p = analyzeCandles(FULL.slice(i - 1000, i - 1));
    if (a.direction === "LONG" && p.direction !== "LONG") return i;
  }
  throw new Error("no LONG signal in synthetic data");
})();
const SIG_CANDLES = FULL.slice(LONG_AT - 1000, LONG_AT);
const SIG_LAST = SIG_CANDLES[SIG_CANDLES.length - 1];
const SIG_NOW = SIG_LAST.closeTime + 1 + 60_000; // one minute after the candle closed

// ---------------------------------------------------------------------------
// Level math
// ---------------------------------------------------------------------------

test("tick rounding", () => {
  assert.equal(roundToTick(47809.94, "0.10"), 47809.9);
  assert.equal(roundToTick(47809.99, "0.10", "down"), 47809.9);
  assert.equal(roundToTick(0.51231, "0.0001", "up"), 0.5124);
  assert.equal(roundToTick(61.855, "0.01", "down"), 61.85);
});

test("LONG levels: SL below, TP1<TP2<TP3 above, R/R from rounded prices", () => {
  const l = futuresLevels("BTC", "LONG", 47809.9, 150, 47500, 48000);
  // risk = 47809.9 − (47500 − 75) = 384.9 (2.57 ATR, inside 1–3 ATR)
  assert.deepEqual([l.entry, l.sl, l.tp1, l.tp2, l.tp3], [47809.9, 47425, 48194.8, 48579.7, 48964.6]);
  assert.equal(l.risk, 384.9);
  assert.deepEqual(l.rr, [1, 2, 3]);
  assert.equal(l.riskPct, 0.8051);
});

test("SHORT levels: SL above, targets below; risk clamped to 1–3 ATR", () => {
  // Swing high very close → risk clamped up to 1 ATR (0.004).
  const s = futuresLevels("XRP", "SHORT", 0.5123, 0.004, 0.505, 0.5125);
  assert.deepEqual([s.entry, s.sl, s.tp1, s.tp2, s.tp3], [0.5123, 0.5163, 0.5083, 0.5043, 0.5003]);
  for (const [i, k] of [1, 2, 3].entries()) assert.equal(s.rr[i], k);
  // Swing high far away → risk clamped down to 3 ATR.
  const far = futuresLevels("ETH", "SHORT", 1500, 10, 1400, 1600);
  assert.equal(far.sl, 1530);
  assert.equal(far.tp3, 1410);
  assert.equal(futuresLevels("ETH", "BEKLE", 1500, 10, 1400, 1600), null);
});

// ---------------------------------------------------------------------------
// Data guards
// ---------------------------------------------------------------------------

test("candles must be fresh, continuous and complete", () => {
  assert.equal(checkCandles(SIG_CANDLES, "15m", SIG_NOW).ok, true);
  assert.match(checkCandles(SIG_CANDLES, "15m", SIG_NOW + 2 * M15).reason, /eski/);
  const gap = SIG_CANDLES.filter((_, i) => i !== 990);
  assert.match(checkCandles(gap, "15m", SIG_NOW).reason, /boşluk/);
  assert.match(checkCandles(SIG_CANDLES.slice(-100), "15m", SIG_NOW).reason, /eksik/);
});

test("signal on the first LONG candle, with real-price levels and reasons", () => {
  const price = { price: SIG_LAST.close, time: SIG_NOW - 2000 };
  const ev = evaluateFutures("SOL", "15m", SIG_CANDLES, price, SIG_NOW);
  assert.equal(ev.state, "SIGNAL");
  const s = ev.signal;
  assert.equal(s.dir, "LONG");
  assert.ok(s.sl < s.entry && s.entry < s.tp1 && s.tp1 < s.tp2 && s.tp2 < s.tp3);
  assert.equal(s.validUntil - s.time, VALIDITY_MS["15m"]);
  assert.equal(s.reasons.length, 5);
  assert.match(s.reasons[0], /EMA 50 .* > EMA 200/);
});

test("no signal when the price is stale, has drifted, or the candle is too old; BEKLE explains why", () => {
  const stale = evaluateFutures("SOL", "15m", SIG_CANDLES, { price: SIG_LAST.close, time: SIG_NOW - 120_000 }, SIG_NOW);
  assert.equal(stale.state, "VERI_YOK");
  assert.equal(evaluateFutures("SOL", "15m", SIG_CANDLES, null, SIG_NOW).state, "VERI_YOK");
  const a = analyzeCandles(SIG_CANDLES);
  const drift = evaluateFutures("SOL", "15m", SIG_CANDLES, { price: SIG_LAST.close + a.atr, time: SIG_NOW - 1000 }, SIG_NOW);
  assert.equal(drift.state, "BEKLE");
  assert.match(drift.reasons[0], /uzaklaştı/);
  const late = SIG_LAST.closeTime + 11 * 60_000;
  assert.equal(evaluateFutures("SOL", "15m", SIG_CANDLES, { price: SIG_LAST.close, time: late }, late).state, "BEKLE");
  // The candle after the signal still LONG → persisting conditions, no repeat signal.
  const next = FULL.slice(LONG_AT - 999, LONG_AT + 1);
  const nextNow = next[next.length - 1].closeTime + 60_001;
  const n = evaluateFutures("SOL", "15m", next, { price: next[next.length - 1].close, time: nextNow - 1000 }, nextNow);
  assert.notEqual(n.state, "SIGNAL");
  assert.ok(n.reasons.length > 0);
});

// ---------------------------------------------------------------------------
// Tracking and stats
// ---------------------------------------------------------------------------

const baseSignal = (dir = "LONG") => ({
  id: `BTC-15m-1-${dir}`,
  symbol: "BTC",
  tf: "15m",
  dir,
  ...(dir === "LONG"
    ? { entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106 }
    : { entry: 100, sl: 102, tp1: 98, tp2: 96, tp3: 94 }),
  risk: 2,
  riskPct: 2,
  rr: [1, 2, 3],
  time: 1_000_030_000, // entry inside the minute starting at 1_000_020_000
  validUntil: 1_000_030_000 + VALIDITY_MS["15m"],
  candleCloseTime: 1_000_019_999,
  reasons: [],
});
const m1 = (i, o, h, l, c) => ({ openTime: 1_000_020_000 + i * 60_000, closeTime: 1_000_020_000 + i * 60_000 + 59_999, open: o, high: h, low: l, close: c });

test("LONG: TP1 → TP2 → TP3 closes at +2R with events", () => {
  const rec = newFuturesRecord(baseSignal());
  // Minute 0 contains the entry and is ignored even though it touched the stop.
  const ev = trackFutures(rec, [m1(0, 100, 100, 97, 100), m1(1, 100, 102.5, 99.5, 102), m1(2, 102, 104.2, 101, 104), m1(3, 104, 106.1, 103, 106)]);
  assert.deepEqual(ev.map((e) => e.type), ["TP1", "TP2", "TP3"]);
  assert.equal(rec.status, "TP3");
  assert.equal(rec.r, 2);
  assert.equal(rec.pnlPct, 4);
});

test("LONG: TP1 then back to entry → +0.33R; stop first → −1R; same candle stop+TP1 → stop", () => {
  const a = newFuturesRecord(baseSignal());
  trackFutures(a, [m1(1, 100, 102.1, 100.5, 101), m1(2, 101, 101.5, 99.9, 100)]);
  assert.equal(a.status, "BE_TP1");
  assert.equal(a.r, 0.3333);
  assert.equal(a.stop, 100);

  const b = newFuturesRecord(baseSignal());
  const ev = trackFutures(b, [m1(1, 100, 101, 97.9, 98)]);
  assert.equal(b.status, "SL");
  assert.equal(b.r, -1);
  assert.deepEqual(ev.map((e) => e.type), ["SL"]);

  const c = newFuturesRecord(baseSignal());
  trackFutures(c, [m1(1, 100, 102.5, 97.5, 100)]);
  assert.equal(c.status, "SL");
  assert.equal(c.r, -1);
});

test("SHORT: TP2 then profit-protection stop at TP1 → +1.33R; expiry closes at market; reverse", () => {
  const a = newFuturesRecord(baseSignal("SHORT"));
  const ev = trackFutures(a, [m1(1, 100, 100.5, 97.9, 98), m1(2, 98, 98.5, 95.9, 96), m1(3, 96, 100.1, 96, 100)]);
  assert.deepEqual(ev.map((e) => e.type), ["TP1", "TP2", "PS_TP2"]);
  assert.equal(ev[0].stop, 100); // TP1 → stop to entry
  assert.equal(ev[1].stop, 98); // TP2 → stop to TP1
  assert.equal(a.status, "PS_TP2");
  assert.equal(a.exit, 98);
  assert.equal(a.r, 1.3333); // 1/3·1R + 1/3·2R + 1/3·1R

  // Records whose TP2 happened before the profit-protection rule keep their stop at entry.
  const legacy = newFuturesRecord(baseSignal("SHORT"));
  Object.assign(legacy, { hits: [true, true, false], stop: legacy.entry });
  trackFutures(legacy, [m1(1, 97, 100.1, 96.5, 100)]);
  assert.equal(legacy.status, "BE_TP2");
  assert.equal(legacy.r, 1);

  const b = newFuturesRecord(baseSignal("SHORT"));
  const exp = b.validUntil;
  trackFutures(b, [{ openTime: exp - 60_000, closeTime: exp, open: 99, high: 99.5, low: 98.5, close: 99 }]);
  assert.equal(b.status, "EXPIRED");
  assert.equal(b.r, 0.5); // (100 − 99) / 2

  const c = newFuturesRecord(baseSignal());
  reverseFutures(c, 99, 2_000_000_000);
  assert.equal(c.status, "REVERSED");
  assert.equal(c.r, -0.5);
});

test("stats: wins, losses and success rate", () => {
  const recs = [
    { status: "TP3", r: 2, pnlPct: 4, hits: [true, true, true] },
    { status: "SL", r: -1, pnlPct: -2, hits: [false, false, false] },
    { status: "BE_TP1", r: 0.3333, pnlPct: 0.67, hits: [true, false, false] },
    { status: "OPEN", r: null, hits: [false, false, false] },
  ];
  const st = futuresStats(recs);
  assert.equal(st.closed, 3);
  assert.equal(st.open, 1);
  assert.equal(st.wins, 2);
  assert.equal(st.losses, 1);
  assert.equal(st.sl, 1);
  assert.equal(st.tp1, 2);
  assert.equal(st.tp3, 1);
  assert.ok(Math.abs(st.winRate - 2 / 3) < 1e-9);
  assert.ok(Math.abs(st.sumR - 1.3333) < 1e-9);
});

// ---------------------------------------------------------------------------
// Collector: fallback, de-duplication, missing data
// ---------------------------------------------------------------------------

function fakeBinance({ priceAge = 2000, now, blockFapi = true } = {}) {
  const calls = [];
  const f = async (url) => {
    url = String(url);
    calls.push(url);
    if (blockFapi && url.startsWith("https://fapi.binance.com")) return new Response('{"code":0,"msg":"restricted"}', { status: 451 });
    const u = new URL(url);
    const sym = u.searchParams.get("symbol");
    if (u.pathname === "/fapi/v1/ticker/price") {
      return Response.json({ symbol: sym, price: String(SIG_LAST.close), time: now - priceAge });
    }
    if (u.pathname === "/fapi/v1/klines") {
      const interval = u.searchParams.get("interval");
      if (sym === "SOLUSDT" && interval === "15m") return Response.json(FULL_RAW.slice(LONG_AT - 1000, LONG_AT));
      return Response.json([]);
    }
    return new Response("nf", { status: 404 });
  };
  f.calls = calls;
  return f;
}

test("collector: fapi 451 falls back to www.binance.com, records one signal, never repeats it", async () => {
  await reset();
  const f = fakeBinance({ now: SIG_NOW });
  const r1 = await fut.runFutures(SIG_NOW, fut.createFuturesApi(f));
  assert.equal(r1.doc.source.name, "Binance Futures (www.binance.com)");
  assert.deepEqual(r1.events.map((e) => `${e.rec.symbol}-${e.rec.tf}:${e.type}`), ["SOL-15m:NEW"]);
  assert.equal(r1.doc.records.length, 1);
  assert.equal(r1.doc.latest["BTC-15m"].state, "VERI_YOK", "missing data is reported, no signal");
  assert.ok(f.calls.every((u) => !/\/order|withdraw|listenKey|signature=/.test(u)), "only public market data");

  // Same candle again (forced re-evaluation) → already sent.
  const r2 = await fut.runFutures(SIG_NOW + 1000, fut.createFuturesApi(f));
  assert.deepEqual(r2.events.filter((e) => e.type === "NEW"), []);
  assert.equal(r2.doc.records.length, 1);
  const doc = await fut.readFuturesDoc(true);
  doc.lastCandle["SOL-15m"] = 0;
  await store.writeJSON("futures/signals", doc);
  const r3 = await fut.runFutures(SIG_NOW + 2000, fut.createFuturesApi(f));
  assert.equal(r3.doc.records.length, 1);
  assert.match(r3.doc.latest["SOL-15m"].reasons[0], /zaten gönderildi/);
});

test("collector: stale futures price → no signal is recorded", async () => {
  await reset();
  const r = await fut.runFutures(SIG_NOW, fut.createFuturesApi(fakeBinance({ now: SIG_NOW, priceAge: 5 * 60_000 })));
  assert.equal(r.events.length, 0);
  assert.equal(r.doc.records.length, 0);
  assert.equal(r.doc.latest["SOL-15m"].state, "VERI_YOK");
});

// ---------------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------------

function fakeTelegram() {
  const calls = [];
  const tg = async (method, body = {}) => {
    calls.push({ method, body });
    if (method === "getMe") return { username: "EminAITrading2026Bot" };
    if (method === "sendMessage") return { message_id: calls.length, chat: { id: body.chat_id } };
    return true;
  };
  tg.edits = () => calls.filter((c) => c.method === "editMessageText");
  tg.sent = () => calls.filter((c) => c.method === "sendMessage");
  return tg;
}

const ANALYSIS_SHORT = { e50: 99, e200: 101, rsi: 41.26, macd: { line: -0.5, signal: -0.2 }, volume: 150, avgVol: 100 };
const ANALYSIS_LONG = { e50: 101, e200: 99, rsi: 58.3, macd: { line: 0.5, signal: 0.2 }, volume: 145, avgVol: 100 };

test("Telegram signal message contains every mandatory field (SHORT and LONG)", () => {
  const short = newFuturesRecord({ ...baseSignal("SHORT"), analysis: ANALYSIS_SHORT });
  const msg = fmt.futuresSignalMessage(short, futuresStats([]));
  for (const re of [
    /🔴 <b>SHORT — BTC\/USDT<\/b>/,
    /Zaman dilimi: 15 dakika/,
    /NET GİRİŞ FİYATI:<\/b> <code>100\.00<\/code>/,
    /TAKE PROFIT 1:<\/b> <code>98\.00<\/code>  \(kâr %2\.00\)/,
    /TAKE PROFIT 2:<\/b> <code>96\.00<\/code>/,
    /TAKE PROFIT 3:<\/b> <code>94\.00<\/code>  \(kâr %6\.00\)/,
    /STOP LOSS:<\/b> <code>102\.00<\/code>  \(zarar %2\.00\)/,
    // Real R/R from the rounded prices, net of fees and slippage (not a fixed 1:1 · 1:2 · 1:3).
    /Risk\/Kazanç \(net, maliyet dahil\):<\/b> TP1 1:0\.87 · TP2 1:1\.80 · TP3 1:2\.74/,
    /RSI 14:<\/b> 41\.3 → 50'nin altında, satıcılar güçlü/,
    /EMA 50\/200:<\/b> EMA 50 EMA 200'ün altında → düşüş trendi/,
    /MACD:<\/b> MACD çizgisi sinyal çizgisinin altında → momentum aşağı/,
    /Hacim:<\/b> son mum 20 mum ortalamasının 1\.50 katı → hareket hacimle destekleniyor/,
    /Sinyal zamanı:<\/b>/,
    /Geçerlilik süresi:<\/b> 4 saat/,
    /otomatik işlem açılmaz/,
  ]) {
    assert.match(msg, re);
  }
  const long = fmt.futuresSignalMessage(newFuturesRecord({ ...baseSignal("LONG"), tf: "1h", validUntil: baseSignal().time + VALIDITY_MS["1h"], analysis: ANALYSIS_LONG }));
  for (const re of [/🟢 <b>LONG — BTC\/USDT<\/b>/, /Zaman dilimi: 1 saat/, /TAKE PROFIT 1:<\/b> <code>102\.00<\/code>/, /STOP LOSS:<\/b> <code>98\.00<\/code>/, /EMA 200'ün üzerinde → yükseliş/, /momentum yukarı/, /Geçerlilik süresi:<\/b> 24 saat/]) {
    assert.match(long, re);
  }
  // Only Turkish labels besides the requested TAKE PROFIT / STOP LOSS / LONG / SHORT terms.
  assert.doesNotMatch(msg, /perpetual|Entry|Reason|Valid/i);
});

test("live futures signal carries an indicator snapshot and passes the completeness check", () => {
  const s = evaluateFutures("SOL", "15m", SIG_CANDLES, { price: SIG_CANDLES.at(-1).close, time: SIG_NOW - 1000 }, SIG_NOW);
  assert.equal(s.state, "SIGNAL");
  for (const k of ["e50", "e200", "rsi", "volume", "avgVol"]) assert.ok(Number.isFinite(s.signal.analysis[k]), k);
  assert.ok(isCompleteSignal(s.signal));
  assert.equal(isCompleteSignal({ ...s.signal, tp2: NaN }), false);
  assert.equal(isCompleteSignal({ ...s.signal, sl: s.signal.dir === "LONG" ? s.signal.entry + 1 : s.signal.entry - 1 }), false);
});

test("Telegram: futures signals replace spot change alerts and respect /zaman", async () => {
  await reset();
  const tg = fakeTelegram();
  const rec15 = newFuturesRecord(baseSignal("LONG"));
  const rec1h = newFuturesRecord({ ...baseSignal("SHORT"), id: "ETH-1h-x", symbol: "ETH", tf: "1h" });
  const futures = { events: [{ type: "NEW", rec: rec15 }, { type: "NEW", rec: rec1h }], records: [rec15, rec1h], latest: {}, prices: {} };
  const now = rec15.time + 60_000;
  // Spot baseline + change: not pushed when futures signals are active.
  const spot = (d, t) => ({ "BTC-15m": { direction: d, entry: 1, candleOpenTime: t, e50: 1, e200: 1, rsi: 50, macd: { line: 0, signal: 0 }, atr: 1, volOK: true, takerBuyRatio: 0.5 } });
  await bot.notifySubscribers({ newWhales: [], updated: ["BTC-15m"], latest: spot("BEKLE", 1), futures: { ...futures, events: [] } }, now, tg);
  const r = await bot.notifySubscribers({ newWhales: [], updated: ["BTC-15m"], latest: spot("LONG", 2), futures }, now, tg);
  assert.deepEqual(r.signalChanges, []);
  assert.deepEqual(r.futuresEvents, ["BTC-15m:NEW", "ETH-1h:NEW"]);
  const texts = tg.sent().map((m) => m.body.text);
  assert.equal(texts.length, 2);
  assert.match(texts[0], /YENİ SİNYAL[\s\S]*<b>BTC<\/b> 🟢 <b>LONG<\/b> · 15m/);
  assert.match(texts[1], /YENİ SİNYAL[\s\S]*<b>ETH<\/b> 🔴 <b>SHORT<\/b> · 1h/);
  assert.ok(!texts.some((t) => /SİNYAL DEĞİŞİMİ/.test(t)));

  // Later results never send a new message: the message already sent for that signal is edited.
  await bot.handleUpdate({ message: { chat: { id: OWNER, type: "private" }, text: "/zaman 1h" } }, tg);
  const tg2 = fakeTelegram();
  const ev = { type: "TP1", rec: { ...rec15, hits: [true, false, false], stop: rec15.entry } };
  const ev2 = { type: "SL", rec: { ...rec1h, status: "SL", r: -1, pnlPct: -2, exit: 102 } };
  const r2 = await bot.notifySubscribers({ newWhales: [], updated: [], latest: {}, futures: { ...futures, events: [ev, ev2] } }, now, tg2);
  assert.equal(tg2.sent().length, 0);
  assert.equal(r2.edited, 2);
  const edits = tg2.edits().map((m) => m.body.text);
  assert.ok(edits.some((t) => /TP1 gerçekleşti/.test(t) && /TP1: [^\n]*✅/.test(t)));
  assert.ok(edits.some((t) => /SİNYAL · KAPANDI/.test(t) && /Sonuç: STOP<\/b> · -1\.00R/.test(t)));
  // A new 15m signal is not sent to a chat that limited alerts to 1h.
  const rec15b = newFuturesRecord({ ...baseSignal("LONG"), id: "SOL-15m-z", symbol: "SOL" });
  const tg3 = fakeTelegram();
  await bot.notifySubscribers({ newWhales: [], updated: [], latest: {}, futures: { ...futures, events: [{ type: "NEW", rec: rec15b }] } }, now, tg3);
  assert.equal(tg3.sent().length, 0);
});

test("Telegram /performans and /vadeli overview", async () => {
  await reset();
  const done = { ...newFuturesRecord(baseSignal()), status: "TP3", r: 2, pnlPct: 4, hits: [true, true, true] };
  const open = newFuturesRecord({ ...baseSignal("SHORT"), id: "XRP-1h-y", symbol: "XRP", tf: "1h", entry: 0.5, sl: 0.51, tp1: 0.49, tp2: 0.48, tp3: 0.47, risk: 0.01 });
  await store.writeJSON("futures/signals", { ...fut.emptyFuturesDoc(), records: [done, open], trackingSince: 1 });
  const tg = fakeTelegram();
  await bot.handleUpdate({ message: { chat: { id: 5, type: "private" }, text: "/performans" } }, tg);
  const perf = tg.sent()[0].body.text;
  assert.match(perf, /VADELİ SİNYAL PERFORMANSI/);
  assert.match(perf, /✅ 1 kazanç · ❌ 0 kayıp · başarı %100/);

  const latest = { "BTC-1h": { state: "BEKLE", reasons: ["RSI 72: aşırı alım (≥70)"] }, "ETH-1h": { state: "VERI_YOK", reasons: ["Mum verisi eski"] } };
  const msgs = fmt.futuresOverviewMessages(latest, [open], { XRP: { price: 0.495 } }, Date.now());
  assert.deepEqual(msgs.map((m) => m.tf), ["15m", "1h"]);
  const [ov15, ov] = msgs.map((m) => m.text);
  assert.match(ov15, /Zaman dilimi: 15 dakika/);
  assert.doesNotMatch(ov15, /XRP\/USDT/); // the 1h signal is not in the 15m message
  assert.match(ov, /Zaman dilimi: 1 saat/);
  assert.match(ov, /BTC BEKLE<\/b> — RSI 72/);
  assert.match(ov, /ETH BEKLE<\/b> — veri eksik veya eski \(Mum verisi eski\); sinyal gönderilmedi/);
  assert.doesNotMatch(ov, /VERİ YOK/);
  assert.match(ov, /SHORT — XRP\/USDT<\/b> \(aktif, daha önce gönderildi · anlık \+0\.50R\)/);
  for (const re of [/NET GİRİŞ FİYATI:<\/b> <code>0\.5000/, /TAKE PROFIT 1:<\/b> <code>0\.4900/, /TAKE PROFIT 3:<\/b> <code>0\.4700/, /STOP LOSS:<\/b> <code>0\.5100/, /Risk\/Kazanç/, /Sinyal zamanı/, /Geçerlilik: 24 saat/]) assert.match(ov, re);
});

test("Telegram: the same signal is never sent twice; stale or incomplete new signals are not sent", async () => {
  await reset();
  const rec = newFuturesRecord(baseSignal("LONG"));
  const futures = { events: [{ type: "NEW", rec }], records: [rec], latest: {}, prices: {} };
  const tg = fakeTelegram();
  const r1 = await bot.notifySubscribers({ newWhales: [], updated: [], latest: {}, futures }, rec.time + 30_000, tg);
  assert.deepEqual(r1.futuresEvents, ["BTC-15m:NEW"]);
  const r2 = await bot.notifySubscribers({ newWhales: [], updated: [], latest: {}, futures }, rec.time + 60_000, tg);
  assert.deepEqual(r2.futuresEvents, []);
  assert.equal(tg.sent().length, 1);

  const late = newFuturesRecord({ ...baseSignal("SHORT"), id: "ETH-15m-late", symbol: "ETH" });
  const r3 = await bot.notifySubscribers({ newWhales: [], updated: [], latest: {}, futures: { ...futures, events: [{ type: "NEW", rec: late }] } }, late.time + bot.MAX_NEW_SIGNAL_AGE_MS + 1, tg);
  assert.deepEqual(r3.futuresEvents, []);
  assert.match(r3.futuresSkipped[0], /eski/);

  const broken = newFuturesRecord({ ...baseSignal("LONG"), id: "SOL-15m-broken", symbol: "SOL", tp3: null });
  const r4 = await bot.notifySubscribers({ newWhales: [], updated: [], latest: {}, futures: { ...futures, events: [{ type: "NEW", rec: broken }] } }, broken.time + 1000, tg);
  assert.deepEqual(r4.futuresEvents, []);
  assert.match(r4.futuresSkipped[0], /eksik/);
  assert.equal(tg.sent().length, 1);
});

test("Telegram: the hourly futures summary is never pushed", async () => {
  await reset();
  const h = 1_700_000_000_000 - (1_700_000_000_000 % 3600_000);
  const spotA = (t) => ({ direction: "BEKLE", entry: 1, candleOpenTime: t, e50: 1, e200: 1, rsi: 50, macd: { line: 0, signal: 0 }, atr: 1, volOK: true, takerBuyRatio: 0.5 });
  const latest = { "BTC-1h": spotA(h), "BTC-15m": spotA(h) };
  const futures = { events: [], records: [], latest: { "BTC-15m": { state: "BEKLE", reasons: ["x"] } }, prices: {} };
  const tg = fakeTelegram();
  const r = await bot.notifySubscribers({ newWhales: [], updated: ["BTC-1h"], latest, futures }, h + 4000_000, tg);
  assert.equal(r.summary, false);
  assert.equal(tg.sent().length, 0);
});

test("SHORT: TP1 → TP2 → TP3 = +2R; every level is stored on the record", () => {
  const rec = newFuturesRecord(baseSignal("SHORT"));
  assert.deepEqual([rec.entry, rec.sl, rec.tp1, rec.tp2, rec.tp3, rec.stop], [100, 102, 98, 96, 94, 102]);
  const ev = trackFutures(rec, [m1(1, 100, 100.5, 97.9, 98), m1(2, 98, 99, 95.9, 96), m1(3, 96, 97, 93.9, 94)]);
  assert.deepEqual(ev.map((e) => e.type), ["TP1", "TP2", "TP3"]);
  assert.deepEqual([rec.status, rec.r, rec.exit, rec.hits], ["TP3", 2, 94, [true, true, true]]);
  // Stop after TP1 only → the rest closes at entry: +0.33R, counted as a win (R > 0).
  const be = newFuturesRecord(baseSignal("SHORT"));
  trackFutures(be, [m1(1, 100, 100.5, 97.9, 98), m1(2, 98, 100, 97, 100)]);
  assert.deepEqual([be.status, be.r, be.exit], ["BE_TP1", 0.3333, 100]);
});

test("stats: open signals are never counted as closed, not even after TP1; R = 0 is not a loss", () => {
  const openTp1 = newFuturesRecord(baseSignal());
  trackFutures(openTp1, [m1(1, 100, 102.2, 100.5, 102)]);
  assert.equal(openTp1.status, "OPEN");
  assert.deepEqual(openTp1.hits, [true, false, false]);
  const only = futuresStats([openTp1]);
  assert.deepEqual([only.open, only.openTp1, only.closed, only.tp1, only.wins, only.winRate, only.avgR], [1, 1, 0, 0, 0, null, null]);

  const flat = newFuturesRecord(baseSignal());
  reverseFutures(flat, 100, 2_000_000_000);
  const loss = newFuturesRecord(baseSignal());
  trackFutures(loss, [m1(1, 100, 100.5, 97.5, 98)]);
  const st = futuresStats([flat, loss, openTp1, { status: "SL", r: null }]);
  assert.deepEqual([st.closed, st.open, st.wins, st.losses, st.flat, st.invalid], [2, 1, 0, 1, 1, 1]);
  assert.equal(st.winRate, 0);
  assert.equal(st.avgR, -0.5);
});

test("stats bundle: 15m and 1h computed separately, per coin and coin+timeframe", () => {
  const mk = (symbol, tf, r) => ({ id: `${symbol}-${tf}-${r}`, symbol, tf, status: r === null ? "OPEN" : r < 0 ? "SL" : "TP3", r, pnlPct: r, hits: [r > 0, r > 0, r > 0] });
  const recs = [mk("BTC", "15m", 2), mk("BTC", "15m", -1), mk("ETH", "1h", -1), mk("XRP", "1h", 2), mk("SOL", "1h", null)];
  const b = fut.statsBundle(recs);
  assert.deepEqual([b.byTf["15m"].closed, b.byTf["15m"].wins, b.byTf["15m"].avgR], [2, 1, 0.5]);
  assert.deepEqual([b.byTf["1h"].closed, b.byTf["1h"].open, b.byTf["1h"].avgR], [2, 1, 0.5]);
  assert.equal(b.bySymbolTf["BTC-15m"].closed, 2);
  assert.equal(b.bySymbolTf["BTC-1h"].closed, 0);
  assert.equal(b.bySymbolTf["SOL-1h"].open, 1);
  for (const s of ["BTC", "ETH", "XRP", "SOL"]) assert.ok(b.bySymbol[s], s);
  assert.equal(b.overall.closed, 4);
  assert.match(fmt.statsLine(b.byTf["1h"]), /2 kapanan · ✅ 1 kazanç · ❌ 1 kayıp · başarı %50 · ort\. \+0\.50R .* 1 açık \(sonuca dahil değil\)/);
});

test("old closed signals are archived, never deleted; statistics stay the same", async () => {
  await reset();
  const recs = [];
  for (let i = 0; i < 5; i++) {
    const r = newFuturesRecord({ ...baseSignal(), id: `BTC-15m-${i}`, time: Date.UTC(2026, 10, 1 + i) });
    if (i < 4) trackFutures(r, [{ openTime: Math.ceil(r.time / 60_000) * 60_000, closeTime: Math.ceil(r.time / 60_000) * 60_000 + 59_999, high: i % 2 ? 106.5 : 100.5, low: i % 2 ? 100.5 : 97, close: 100 }]);
    recs.push(r);
  }
  assert.equal(recs.filter((r) => r.status === "OPEN").length, 1);
  const before = fut.statsBundle(recs);
  const kept = await store.archiveOverflow("futures/archive", recs, [], 3);
  assert.equal(kept.records.length, 3);
  assert.equal(kept.archived, 2);
  assert.ok(kept.records.some((r) => r.status === "OPEN"), "open signals always stay");
  assert.deepEqual(fut.statsBundle(kept.records, kept.ledger), before);
  const archived = await store.readJSON("futures/archive/2026-11", [], true);
  assert.deepEqual(archived.map((r) => r.id), ["BTC-15m-0", "BTC-15m-1"]);
  assert.equal(archived[0].sl, 98, "the full record with every level is archived");
  // Running again never duplicates.
  const again = await store.archiveOverflow("futures/archive", [...recs.slice(0, 2), ...kept.records], kept.ledger, 3);
  assert.equal(again.ledger.length, 2);
  assert.equal((await store.readJSON("futures/archive/2026-11", [], true)).length, 2);
});

test("collector: an open signal whose tracking failed is not closed by an opposite signal", async () => {
  await reset();
  const old = newFuturesRecord({ ...baseSignal("SHORT"), id: "SOL-15m-old", symbol: "SOL", entry: SIG_LAST.close, sl: SIG_LAST.close * 1.02, tp1: SIG_LAST.close * 0.98, tp2: SIG_LAST.close * 0.96, tp3: SIG_LAST.close * 0.94, risk: SIG_LAST.close * 0.02, time: SIG_NOW - 3600_000, validUntil: SIG_NOW + 3600_000 });
  await store.writeJSON("futures/signals", { ...fut.emptyFuturesDoc(), records: [old], trackingSince: 1 });
  const base = fakeBinance({ now: SIG_NOW });
  let fail = true;
  const f = async (url) => (fail && new URL(String(url)).searchParams.get("interval") === "1m" ? new Response("err", { status: 500 }) : base(url));
  const r1 = await fut.runFutures(SIG_NOW, fut.createFuturesApi(f));
  assert.deepEqual(r1.events, []);
  assert.equal(r1.doc.records.length, 1);
  assert.equal(r1.doc.records[0].status, "OPEN");
  assert.match(r1.doc.latest["SOL-15m"].reasons[0], /takibi güncellenemedi/);
  assert.ok(r1.errors.some((e) => /takip SOL-15m/.test(e)));
  // Next run (tracking works again): the opposite signal closes the old one and is recorded.
  fail = false;
  const r2 = await fut.runFutures(SIG_NOW + 30_000, fut.createFuturesApi(f));
  assert.deepEqual(r2.events.map((e) => e.type), ["REVERSED", "NEW"]);
  assert.equal(r2.doc.records.find((r) => r.id === "SOL-15m-old").status, "REVERSED");
  assert.ok(Array.isArray(r2.doc.ledger));
});

// ---------------------------------------------------------------------------
// Collector end to end: tracking through runFutures, Binance failures and retries, duplicates
// ---------------------------------------------------------------------------

// 1-minute futures candles from `first` (openTime), shaped by `shape(i)` → { high, low, close }.
function minuteFeed(first, n, shape) {
  return Array.from({ length: n }, (_, i) => {
    const ot = first + i * 60_000;
    const { high, low, close } = shape(i);
    return [ot, String(close), String(high), String(low), String(close), "10", ot + 59_999, "1000", 10, "5", "500", "0"];
  });
}

// Wraps fakeBinance: serves 1m candles from `feeds[symbol]` (raw rows), honouring startTime/limit,
// and lets a test fail chosen requests with `fail(url)` → HTTP 500 on every host.
function scriptedBinance({ now, feeds = {}, fail = () => false, priceAge }) {
  const base = fakeBinance({ now, priceAge });
  const calls = [];
  const f = async (url) => {
    url = String(url);
    calls.push(url);
    if (fail(new URL(url))) return new Response("err", { status: 500 });
    const u = new URL(url);
    if (u.pathname === "/fapi/v1/klines" && u.searchParams.get("interval") === "1m") {
      if (url.startsWith("https://fapi.binance.com")) return new Response("restricted", { status: 451 });
      const sym = u.searchParams.get("symbol").replace("USDT", "");
      const start = Number(u.searchParams.get("startTime") ?? 0);
      const limit = Number(u.searchParams.get("limit") ?? 500);
      return Response.json((feeds[sym] ?? []).filter((r) => r[0] >= start).slice(0, limit));
    }
    return base(url);
  };
  f.calls = calls;
  return f;
}

const minuteOf = (t) => Math.ceil(t / 60_000) * 60_000;

test("collector tracking: TP1 → TP2 → stop at TP1 over several 1000-candle pages, each event once", async () => {
  await reset();
  // 1h LONG (24 h validity) so tracking spans more than one page of 1000 one-minute candles.
  const t0 = 1_800_000_000_000;
  const rec = newFuturesRecord({ ...baseSignal("LONG"), id: "ETH-1h-pages", symbol: "ETH", tf: "1h", time: t0 + 30_000, validUntil: t0 + 30_000 + VALIDITY_MS["1h"] });
  await store.writeJSON("futures/signals", { ...fut.emptyFuturesDoc(), records: [rec], trackingSince: 1 });
  const first = minuteOf(rec.time);
  // TP1 at minute 10, TP2 at minute 1200 (page 2), back to TP1 at minute 1300.
  const feed = minuteFeed(first, 1400, (i) =>
    i === 10 ? { high: 102.1, low: 100.5, close: 102 } : i === 1200 ? { high: 104.1, low: 102.5, close: 104 } : i === 1300 ? { high: 103, low: 101.9, close: 102 } : i < 1200 ? { high: 101.5, low: 100.5, close: 101 } : { high: 103.5, low: 102.5, close: 103 },
  );
  const now = first + 1400 * 60_000 + 1000;
  const r1 = await fut.runFutures(now, fut.createFuturesApi(scriptedBinance({ now, feeds: { ETH: feed } })));
  assert.deepEqual(r1.events.map((e) => e.type), ["TP1", "TP2", "PS_TP2"]);
  const done = r1.doc.records.find((r) => r.id === "ETH-1h-pages");
  assert.deepEqual([done.status, done.exit, done.r, done.hits], ["PS_TP2", 102, 1.3333, [true, true, false]]);
  assert.deepEqual([done.entry, done.sl, done.tp1, done.tp2, done.tp3], [100, 98, 102, 104, 106], "levels are kept on the closed record");
  // Running again produces nothing new: the record is closed and every candle was already seen.
  const r2 = await fut.runFutures(now + 60_000, fut.createFuturesApi(scriptedBinance({ now: now + 60_000, feeds: { ETH: feed } })));
  assert.deepEqual(r2.events, []);
  const st = fut.statsBundle(r2.doc.records, r2.doc.ledger);
  assert.deepEqual([st.byTf["1h"].closed, st.byTf["1h"].wins, st.byTf["1h"].tp2, st.byTf["15m"].closed], [1, 1, 1, 0]);
});

test("collector tracking: a later page failing keeps the TP1 already found and retries from there", async () => {
  await reset();
  const t0 = 1_800_000_000_000;
  const rec = newFuturesRecord({ ...baseSignal("LONG"), id: "BTC-1h-partial", tf: "1h", time: t0 + 30_000, validUntil: t0 + 30_000 + VALIDITY_MS["1h"] });
  await store.writeJSON("futures/signals", { ...fut.emptyFuturesDoc(), records: [rec], trackingSince: 1 });
  const first = minuteOf(rec.time);
  const feed = minuteFeed(first, 1200, (i) => (i === 10 ? { high: 102.1, low: 100.5, close: 102 } : i === 1100 ? { high: 101, low: 99.9, close: 100 } : { high: 101.5, low: 100.5, close: 101 }));
  const now = first + 1200 * 60_000 + 1000;
  const page2 = (u) => u.searchParams.get("interval") === "1m" && Number(u.searchParams.get("startTime")) > first;
  const r1 = await fut.runFutures(now, fut.createFuturesApi(scriptedBinance({ now, feeds: { BTC: feed }, fail: page2 })));
  assert.deepEqual(r1.events.map((e) => e.type), ["TP1"], "the TP1 event found before the failure is not lost");
  assert.ok(r1.errors.some((e) => /takip BTC-1h/.test(e)));
  assert.equal(r1.doc.source.ok, false);
  const open = r1.doc.records[0];
  assert.deepEqual([open.status, open.hits, open.stop], ["OPEN", [true, false, false], 100]);
  // Binance recovers: tracking continues after the last processed minute and finds the breakeven stop.
  const r2 = await fut.runFutures(now + 60_000, fut.createFuturesApi(scriptedBinance({ now: now + 60_000, feeds: { BTC: feed } })));
  assert.deepEqual(r2.events.map((e) => e.type), ["BE_TP1"]);
  assert.deepEqual([r2.doc.records[0].status, r2.doc.records[0].r], ["BE_TP1", 0.3333]);
});

test("collector retry: Binance down → nothing recorded; the signal is recorded once when it recovers", async () => {
  await reset();
  // Run 1: every host fails for everything (outage).
  const r1 = await fut.runFutures(SIG_NOW, fut.createFuturesApi(scriptedBinance({ now: SIG_NOW, fail: () => true })));
  assert.equal(r1.doc.records.length, 0);
  assert.equal(r1.doc.source.ok, false);
  assert.equal(r1.doc.latest["SOL-15m"].state, "VERI_YOK");
  assert.equal(r1.doc.lastCandle["SOL-15m"], undefined, "a failed candle is not marked as processed");
  // Run 2 (5 minutes later): only the SOL price fails → still no signal, retried next run.
  const t2 = SIG_NOW + 4 * 60_000;
  const r2 = await fut.runFutures(t2, fut.createFuturesApi(scriptedBinance({ now: t2, fail: (u) => u.pathname === "/fapi/v1/ticker/price" && u.searchParams.get("symbol") === "SOLUSDT" })));
  assert.equal(r2.doc.records.length, 0);
  assert.equal(r2.doc.latest["SOL-15m"].state, "VERI_YOK");
  // Run 3: data is back → the signal is recorded exactly once.
  const t3 = SIG_NOW + 8 * 60_000;
  const r3 = await fut.runFutures(t3, fut.createFuturesApi(scriptedBinance({ now: t3 })));
  assert.deepEqual(r3.events.map((e) => `${e.rec.id}:${e.type}`), [`SOL-15m-${SIG_LAST.openTime}:NEW`]);
  assert.equal(r3.doc.lastCandle["SOL-15m"], SIG_LAST.openTime);
  // Run 4 and a forced re-evaluation of the same candle: never a second record.
  const r4 = await fut.runFutures(t3 + 30_000, fut.createFuturesApi(scriptedBinance({ now: t3 + 30_000 })));
  assert.deepEqual(r4.events.filter((e) => e.type === "NEW"), []);
  const doc = await fut.readFuturesDoc(true);
  doc.lastCandle = {};
  doc.latest = {};
  await store.writeJSON("futures/signals", doc);
  const r5 = await fut.runFutures(t3 + 60_000, fut.createFuturesApi(scriptedBinance({ now: t3 + 60_000 })));
  assert.deepEqual(r5.events.filter((e) => e.type === "NEW"), []);
  assert.equal(r5.doc.records.filter((r) => r.symbol === "SOL" && r.tf === "15m").length, 1);
});

test("collector retry: a same-direction signal is not dropped while the open signal could not be tracked", async () => {
  await reset();
  const px = SIG_LAST.close;
  const old = newFuturesRecord({ ...baseSignal("LONG"), id: "SOL-15m-old-long", symbol: "SOL", entry: px, sl: px * 0.99, tp1: px * 1.01, tp2: px * 1.02, tp3: px * 1.03, risk: px * 0.01, time: SIG_NOW - 3600_000, validUntil: SIG_NOW + 3600_000 });
  await store.writeJSON("futures/signals", { ...fut.emptyFuturesDoc(), records: [old], trackingSince: 1 });
  // In reality the old LONG was stopped out 30 minutes ago, but 1m candles fail on the first run.
  const first = minuteOf(old.time);
  const feed = minuteFeed(first, 60, (i) => (i === 30 ? { high: px, low: px * 0.985, close: px * 0.99 } : { high: px * 1.002, low: px * 0.998, close: px }));
  const r1 = await fut.runFutures(SIG_NOW, fut.createFuturesApi(scriptedBinance({ now: SIG_NOW, feeds: { SOL: feed }, fail: (u) => u.searchParams.get("interval") === "1m" })));
  assert.deepEqual(r1.events, []);
  assert.match(r1.doc.latest["SOL-15m"].reasons[0], /takibi güncellenemedi/);
  assert.equal(r1.doc.lastCandle["SOL-15m"], undefined, "the candle is retried on the next run");
  // Next run: tracking closes the old LONG at its stop, then the new LONG is recorded.
  const t2 = SIG_NOW + 5 * 60_000;
  const r2 = await fut.runFutures(t2, fut.createFuturesApi(scriptedBinance({ now: t2, feeds: { SOL: feed } })));
  assert.deepEqual(r2.events.map((e) => `${e.rec.id}:${e.type}`), ["SOL-15m-old-long:SL", `SOL-15m-${SIG_LAST.openTime}:NEW`]);
  assert.equal(r2.doc.records.filter((r) => r.status === "OPEN").length, 1);
});

test("collector: same-direction signal while the open one is tracked fine is not repeated", async () => {
  await reset();
  const px = SIG_LAST.close;
  const old = newFuturesRecord({ ...baseSignal("LONG"), id: "SOL-15m-live-long", symbol: "SOL", entry: px, sl: px * 0.9, tp1: px * 1.1, tp2: px * 1.2, tp3: px * 1.3, risk: px * 0.1, time: SIG_NOW - 3600_000, validUntil: SIG_NOW + 3600_000 });
  await store.writeJSON("futures/signals", { ...fut.emptyFuturesDoc(), records: [old], trackingSince: 1 });
  const feed = minuteFeed(minuteOf(old.time), 60, () => ({ high: px * 1.002, low: px * 0.998, close: px }));
  const r = await fut.runFutures(SIG_NOW, fut.createFuturesApi(scriptedBinance({ now: SIG_NOW, feeds: { SOL: feed } })));
  assert.deepEqual(r.events, []);
  assert.equal(r.doc.records.length, 1);
  assert.match(r.doc.latest["SOL-15m"].reasons[0], /Aynı yönde aktif LONG/);
  assert.equal(r.doc.lastCandle["SOL-15m"], SIG_LAST.openTime);
});

test("collector: expired 15m signal closes at market; Telegram sends each result once", async () => {
  await reset();
  const t0 = 1_800_000_000_000;
  const rec = newFuturesRecord({ ...baseSignal("SHORT"), id: "XRP-15m-exp", symbol: "XRP", time: t0 + 30_000, validUntil: t0 + 30_000 + VALIDITY_MS["15m"] });
  await store.writeJSON("futures/signals", { ...fut.emptyFuturesDoc(), records: [rec], trackingSince: 1 });
  const feed = minuteFeed(minuteOf(rec.time), 300, () => ({ high: 100.5, low: 99, close: 99.5 }));
  const now = minuteOf(rec.time) + 300 * 60_000;
  const r = await fut.runFutures(now, fut.createFuturesApi(scriptedBinance({ now, feeds: { XRP: feed } })));
  assert.deepEqual(r.events.map((e) => e.type), ["EXPIRED"]);
  const done = r.doc.records[0];
  assert.deepEqual([done.status, done.exit, done.r], ["EXPIRED", 99.5, 0.25]);
  assert.ok(done.closedAt >= rec.validUntil);
  const tg = fakeTelegram();
  const futures = { events: r.events, records: r.doc.records, ledger: r.doc.ledger, latest: {}, prices: {} };
  await bot.notifySubscribers({ newWhales: [], updated: [], latest: {}, futures }, now, tg);
  await bot.notifySubscribers({ newWhales: [], updated: [], latest: {}, futures }, now + 60_000, tg);
  // Never announced (no stored message): the result is not sent as a new message.
  assert.equal(tg.sent().length, 0);
  assert.equal(tg.edits().length, 0);
});

test("collector archives overflow into monthly blobs; API stats still cover every closed signal", async () => {
  await reset();
  const recs = [];
  const n = fut.MAX_FUTURES_RECORDS + 5;
  for (let i = 0; i < n; i++) {
    const tf = i % 2 ? "1h" : "15m";
    const r = newFuturesRecord({ ...baseSignal(), id: `BTC-${tf}-a${i}`, tf, time: Date.UTC(2026, 9, 25) + i * 3600_000 });
    if (i < n - 2) reverseFutures(r, i % 3 === 0 ? 102 : 99, r.time + 60_000); // +1R or −0.5R
    recs.push(r);
  }
  await store.writeJSON("futures/signals", { ...fut.emptyFuturesDoc(), records: recs, trackingSince: 1 });
  const before = fut.statsBundle(recs);
  const now = Date.UTC(2026, 11, 8);
  const r = await fut.runFutures(now, fut.createFuturesApi(scriptedBinance({ now, fail: (u) => u.searchParams.get("interval") === "1m" })));
  assert.equal(r.doc.records.length, fut.MAX_FUTURES_RECORDS);
  assert.equal(r.doc.ledger.length, 5);
  assert.equal(r.doc.records.filter((x) => x.status === "OPEN").length, 2, "open signals are never archived");
  const after = fut.statsBundle(r.doc.records, r.doc.ledger);
  assert.deepEqual(after, before);
  assert.equal(after.byTf["15m"].closed + after.byTf["1h"].closed, n - 2);
  const archived = await store.readJSON("futures/archive/2026-10", [], true);
  assert.deepEqual(archived.map((x) => x.id), ["BTC-15m-a0", "BTC-1h-a1", "BTC-15m-a2", "BTC-1h-a3", "BTC-15m-a4"]);
  assert.equal(archived[0].tp3, 106);
  // Stored document read back gives the same numbers.
  const doc = await fut.readFuturesDoc(true);
  assert.deepEqual(fut.statsBundle(doc.records, doc.ledger), before);
});
