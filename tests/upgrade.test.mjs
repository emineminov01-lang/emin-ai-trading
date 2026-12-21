// Full system upgrade: Telegram signal card + edits, signal checklist and quality score, market coverage,
// net performance, whale backup / outage / restore, membership plans, rate limits and safety switches.
// Binance and Telegram are faked; Netlify Blobs runs locally. Nothing here reaches a real service.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobsServer } from "@netlify/blobs/server";
import { analyzeCandles, parseKlines } from "../public/js/engine.js";
import { FUTURES_SYMBOLS, costR, evaluateFutures, netR, netStats, newFuturesRecord, performanceReport } from "../public/js/futures.js";
import { MARKETS, MARKET_BY_ID, SIGNAL_MARKETS, candleDelay, marketTitle } from "../public/js/markets.js";
import { CHECK_ORDER, assessSignal, calibrate, calibrationTable, higherTrend, visionMatch } from "../public/js/signal-quality.js";
import { PLANS, hasFeature, planFromRoles, requiredPlan, rolesForPlan } from "../public/js/plans.js";
import { DICT, LANGS } from "../public/js/i18n.js";

const OWNER = 31337;
let server, dir, store, bot, card, wd, auth, mem, mk, fut, health, sys;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-upgrade-"));
  server = new BlobsServer({ directory: dir, token: "local", port: 0 });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: "test-site", token: "local" })).toString("base64");
  process.env.TELEGRAM_CHAT_ID = String(OWNER);
  process.env.TELEGRAM_ALLOWED_CHAT_IDS = "";
  process.env.TELEGRAM_BOT_TOKEN = "123456789:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz";
  delete process.env.BITVAVO_API_KEY;
  delete process.env.BITVAVO_API_SECRET;
  delete process.env.PANEL_ALLOWED_EMAILS;
  store = await import("../netlify/lib/store.mts");
  bot = await import("../netlify/lib/telegram-bot.mts");
  card = await import("../netlify/lib/signal-card.mts");
  wd = await import("../netlify/lib/whale-data.mts");
  auth = await import("../netlify/lib/auth.mts");
  mem = await import("../netlify/lib/membership.mts");
  mk = await import("../netlify/lib/markets.mts");
  fut = await import("../netlify/lib/futures.mts");
  health = await import("../netlify/lib/health.mts");
  sys = await import("../netlify/lib/system.mts");
});

after(async () => {
  auth?.setPanelUserResolver(null);
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function reset() {
  const { blobs } = await store.store().list();
  await Promise.all(blobs.map((b) => store.store().delete(b.key)));
  const { blobs: backups } = await wd.backupStore().list();
  await Promise.all(backups.map((b) => wd.backupStore().delete(b.key)));
  auth.resetRateLimits();
}

function fakeTelegram() {
  const calls = [];
  const tg = async (method, body = {}) => {
    calls.push({ method, body });
    if (method === "getMe") return { username: "EminAITrading2026Bot" };
    if (method === "sendMessage") return { message_id: 1000 + calls.length, chat: { id: body.chat_id } };
    return true;
  };
  tg.sent = () => calls.filter((c) => c.method === "sendMessage");
  tg.edits = () => calls.filter((c) => c.method === "editMessageText");
  tg.calls = calls;
  return tg;
}

// ---------------------------------------------------------------------------
// Synthetic market (deterministic) with a fresh LONG signal on the last closed candle
// ---------------------------------------------------------------------------
const M15 = 900_000;
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
function makeRaw(n, { seed = 7, start = 100, drift = 0.0004, ms = M15, t0 = 1_700_000_000_000 - (1_700_000_000_000 % M15) } = {}) {
  const r = rng(seed);
  const raw = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    const o = p;
    p = o * (1 + drift + (r() - 0.5) * 0.01);
    const hi = Math.max(o, p) * (1 + r() * 0.002);
    const lo = Math.min(o, p) * (1 - r() * 0.002);
    const vol = 100 + r() * 100 + (r() < 0.15 ? 200 : 0);
    const ot = t0 + i * ms;
    raw.push([ot, String(o), String(hi), String(lo), String(p), String(vol), ot + ms - 1, String(vol * p), 100, String(vol / 2), String((vol * p) / 2), "0"]);
  }
  return raw;
}
const FULL = parseKlines(makeRaw(1400));
const LONG_AT = (() => {
  for (let i = 1000; i < FULL.length; i++) {
    const a = analyzeCandles(FULL.slice(i - 1000, i));
    const p = analyzeCandles(FULL.slice(i - 1000, i - 1));
    if (a.direction === "LONG" && p.direction !== "LONG") return i;
  }
  throw new Error("no LONG");
})();
const CANDLES = FULL.slice(LONG_AT - 1000, LONG_AT);
const LAST = CANDLES.at(-1);
const NOW = LAST.closeTime + 1 + 60_000;
const EV = evaluateFutures("SOL", "15m", CANDLES, { price: LAST.close, time: NOW - 1000 }, NOW);

// ---------------------------------------------------------------------------
// 5. Signal checklist
// ---------------------------------------------------------------------------

test("checklist: the 8 requested questions in order; aligned signal passes; vision alone never decides", () => {
  assert.equal(EV.state, "SIGNAL");
  const q = assessSignal(EV.signal, CANDLES, EV.analysis, { higher: { trend: "UP" }, now: NOW });
  assert.deepEqual(q.checks.map((c) => c.id), CHECK_ORDER);
  assert.deepEqual(q.checks.map((c) => c.label), ["Veri güncel mi?", "Mum kapandı mı?", "Matematiksel analiz doğrulandı mı?", "Görsel AI aynı mumu mu inceliyor?", "15m ve 1h trendi uyumlu mu?", "Hacim yeterli mi?", "Trend yönü uygun mu?", "Risk/Reward yeterli mi?"]);
  for (const id of ["DATA_FRESH", "CANDLE_CLOSED", "VOLUME_OK"]) assert.equal(q.checks.find((c) => c.id === id).status, "PASS", id);
  // Without the independent (mark price) series the math row is a warning, never "independently verified".
  const m = q.checks.find((c) => c.id === "MATH_VERIFIED");
  assert.equal(m.status, "WARN");
  assert.equal(m.independent, false);
  assert.match(m.detail, /bağımsız doğrulama yapılamadı/);
  assert.ok(Number.isInteger(q.score) && q.score >= 0 && q.score <= 100);
  assert.equal(q.checks.find((c) => c.id === "VISION_SAME_CANDLE").status, "NA");
  // Whatever the Vision AI says, the action is the math direction or BEKLE — never the vision's own call.
  const visions = [null, { ok: true, symbol: "SOL", tf: "15m", candleOpenTime: LAST.openTime, bias: "SHORT", dataCheck: { status: "CURRENT" } }, { ok: true, symbol: "SOL", tf: "15m", candleOpenTime: LAST.openTime, bias: "LONG", dataCheck: { status: "CURRENT" } }];
  for (const vision of visions) assert.ok(["LONG", "BEKLE"].includes(assessSignal(EV.signal, CANDLES, EV.analysis, { vision, now: NOW }).action));
});

test("checklist: failed hard checks → BEKLE (stale data, unclosed candle, low volume)", () => {
  const stale = assessSignal(EV.signal, CANDLES, EV.analysis, { now: NOW + 2 * M15 });
  assert.equal(stale.ok, false);
  assert.equal(stale.action, "BEKLE");
  assert.ok(stale.failed.includes("DATA_FRESH"));
  const lowVol = assessSignal(EV.signal, CANDLES, { ...EV.analysis, volume: EV.analysis.avgVol * 0.5 }, { now: NOW });
  assert.equal(lowVol.action, "BEKLE");
  assert.ok(lowVol.failed.includes("VOLUME_OK"));
  const notClosed = assessSignal(EV.signal, CANDLES, EV.analysis, { now: LAST.closeTime - 1000 });
  assert.ok(notClosed.failed.includes("CANDLE_CLOSED"));
  const wrongMath = assessSignal({ ...EV.signal, dir: "SHORT" }, CANDLES, EV.analysis, { now: NOW });
  assert.ok(wrongMath.failed.includes("MATH_VERIFIED"));
});

test("checklist: higher-timeframe trend against → TRENDE TERS and a lower score; vision binding states", () => {
  const up = assessSignal(EV.signal, CANDLES, EV.analysis, { higher: { trend: "UP" }, now: NOW });
  const down = assessSignal(EV.signal, CANDLES, EV.analysis, { higher: { trend: "DOWN" }, now: NOW });
  assert.equal(down.againstTrend, true);
  assert.equal(down.checks.find((c) => c.id === "MTF_ALIGNED").status, "WARN");
  assert.match(down.checks.find((c) => c.id === "MTF_ALIGNED").detail, /TRENDE TERS/);
  assert.ok(down.score < up.score);
  const base = { ok: true, symbol: "SOL", tf: "15m", candleOpenTime: LAST.openTime, dataCheck: { status: "CURRENT" } };
  assert.equal(visionMatch({ ...base, candleOpenTime: LAST.openTime - M15 }, "SOL", "15m", LAST.openTime).state, "STALE");
  assert.equal(visionMatch({ ...base, tf: "1h" }, "SOL", "15m", LAST.openTime).state, "MISMATCH");
  assert.equal(visionMatch({ ...base, dataCheck: { status: "MISMATCH" } }, "SOL", "15m", LAST.openTime).state, "DATA");
  const against = assessSignal(EV.signal, CANDLES, EV.analysis, { vision: { ...base, bias: "SHORT" }, now: NOW });
  assert.match(against.checks.find((c) => c.id === "VISION_SAME_CANDLE").detail, /UYUŞMAZLIK/);
  const old = assessSignal(EV.signal, CANDLES, EV.analysis, { vision: { ...base, bias: "LONG", candleOpenTime: LAST.openTime - M15 }, now: NOW });
  assert.match(old.checks.find((c) => c.id === "VISION_SAME_CANDLE").detail, /ESKİ VERİ/);
  const agree = assessSignal(EV.signal, CANDLES, EV.analysis, { vision: { ...base, bias: "LONG" }, now: NOW });
  assert.equal(agree.checks.find((c) => c.id === "VISION_SAME_CANDLE").status, "PASS");
  assert.ok(agree.score > against.score);
});

test("higher-timeframe trend from real EMA 50/200; too few or old candles → unknown", () => {
  const h = parseKlines(makeRaw(300, { ms: 3600_000, t0: 1_700_000_000_000 - (1_700_000_000_000 % 3600_000) }));
  const now = h.at(-1).closeTime + 1000;
  assert.ok(["UP", "DOWN"].includes(higherTrend(h, "1h", now).trend));
  assert.equal(higherTrend(h.slice(-100), "1h", now).trend, null);
  assert.equal(higherTrend(h, "1h", now + 10 * 3600_000).trend, null);
});

test("withQuality: a passing candidate keeps its signal with score + confidence; a failing one becomes BEKLE", async () => {
  await reset();
  const api = { source: () => "fake", get: async () => makeRaw(300, { ms: 3600_000, t0: Math.floor(NOW / 3600_000) * 3600_000 - 300 * 3600_000 }) };
  const ok = await fut.withQuality(api, EV, CANDLES, fut.emptyFuturesDoc(), NOW);
  assert.equal(ok.state, "SIGNAL");
  assert.ok(Number.isFinite(ok.signal.qualityScore));
  assert.equal(typeof ok.signal.weak, "boolean");
  assert.equal(ok.signal.confidence.n, 0);
  const bad = await fut.withQuality(api, { ...EV, analysis: { ...EV.analysis, volume: 1 } }, CANDLES, fut.emptyFuturesDoc(), NOW);
  assert.equal(bad.state, "BEKLE");
  assert.equal(bad.signal, undefined);
  assert.match(bad.reasons[0], /kontrol listesinden geçemedi → BEKLE/);
});

test("confidence is related to REAL closed results only (open signals never count)", () => {
  const recs = [
    ...Array.from({ length: 25 }, (_, i) => ({ status: i < 15 ? "TP3" : "SL", r: i < 15 ? 2 : -1, qualityScore: 75 })),
    { status: "OPEN", r: null, qualityScore: 75 },
    { status: "SL", r: -1, qualityScore: 40 },
  ];
  const t = calibrationTable(recs);
  assert.equal(t.STRONG.n, 25);
  assert.equal(t.STRONG.winRate, 15 / 25);
  assert.equal(t.STRONG.reliable, true);
  assert.equal(t.WEAK.n, 1);
  assert.equal(t.WEAK.reliable, false);
  assert.deepEqual(calibrate(80, recs).bucket, "STRONG");
});

// ---------------------------------------------------------------------------
// 1. Telegram signal card
// ---------------------------------------------------------------------------

const REC = (o = {}) => ({
  ...newFuturesRecord({ id: "SPY-15m-1", symbol: "SPY", tf: "15m", dir: "SHORT", entry: 710.5, sl: 714.25, tp1: 706.75, tp2: 703, tp3: 699.25, risk: 3.75, riskPct: 0.53, rr: [1, 2, 3], time: Date.now() - 20_000, validUntil: Date.now() + 4 * 3600_000, candleCloseTime: Date.now() - 60_001 }),
  quality: { score: 42, grade: "WEAK", gradeLabel: "ZAYIF", weak: true, againstTrend: true },
  qualityScore: 42,
  weak: true,
  againstTrend: true,
  confidence: { n: 3, reliable: false, winRate: null },
  ...o,
});

test("card: requested layout, TRENDE TERS · ZAYIF, colours per direction, Turkish, mobile-sized lines", () => {
  const text = card.signalCard(REC());
  const lines = text.split("\n");
  assert.equal(lines[0], "🔔 <b>YENİ SİNYAL</b> ⚠️ <b>TRENDE TERS (1h) · ZAYIF</b>");
  assert.match(text, /<b>S&amp;P 500 \(SPY\)<\/b> 🔴 <b>SHORT<\/b> · 15m/);
  assert.match(text, /EMIN AI · Disiplin Motoru \(v3\) · <code>SPY15-\d{4}-\d{4}<\/code>/);
  for (const re of [/▪ Giriş: <b>710\.50\$<\/b>/, /🎯 TP1: 706\.75\$/, /🎯 TP2: 703\.00\$/, /🎯 TP3: 699\.25\$/, /🛑 Stop: <b>714\.25\$<\/b>/, /Risk\/Reward \(net\): 1:0\.58 · 1:1\.37 · 1:2\.16/, /Güven seviyesi: <b>42\/100<\/b> · ZAYIF/]) assert.match(text, re);
  const long = card.signalCard(REC({ dir: "LONG", symbol: "BTC", weak: false, againstTrend: false, quality: { score: 77, gradeLabel: "GÜÇLÜ" } }));
  assert.match(long, /<b>BTC<\/b> 🟢 <b>LONG<\/b>/);
  assert.equal(long.split("\n")[0], "🔔 <b>YENİ SİNYAL</b>");
  // Mobile: every visible line is short.
  for (const l of text.split("\n")) assert.ok(l.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").length <= 70, l);
  // No technical report, system status or whale content.
  assert.doesNotMatch(text, /RSI|MACD|EMA|Balina|🐋|durum|Webhook|Binance/i);
});

test("Telegram: only new signals are sent; TP1 → TP2 → TP3 edit the SAME message; nothing is sent twice", async () => {
  await reset();
  const now = Date.now();
  const rec = REC({ time: now - 20_000 });
  const tg = fakeTelegram();
  const out = (events, records = [rec]) => ({ newWhales: [], updated: [], latest: {}, futures: { events, records, latest: {}, prices: {} } });
  const r1 = await bot.notifySubscribers(out([{ type: "NEW", rec }]), now, tg);
  assert.equal(r1.sent, 1);
  const messageId = tg.sent()[0].body.chat_id === OWNER ? 1000 + tg.calls.findIndex((c) => c.method === "sendMessage") + 1 : null;
  // Same NEW again → not resent.
  await bot.notifySubscribers(out([{ type: "NEW", rec }]), now + 1000, tg);
  assert.equal(tg.sent().length, 1);
  // TP1, then TP2 + TP3 in one run → edits only, the final state is shown.
  const tp1 = { ...rec, hits: [true, false, false], stop: rec.entry };
  await bot.notifySubscribers(out([{ type: "TP1", rec: tp1 }]), now + 60_000, tg);
  const done = { ...tp1, hits: [true, true, true], status: "TP3", r: 2, exit: rec.tp3, closedAt: now + 120_000 };
  const r3 = await bot.notifySubscribers(out([{ type: "TP2", rec: done }, { type: "TP3", rec: done }]), now + 120_000, tg);
  assert.equal(tg.sent().length, 1, "no extra message for any update");
  assert.equal(tg.edits().length, 2, "one edit per run and chat");
  assert.equal(r3.edited, 1);
  for (const e of tg.edits()) assert.equal(e.body.message_id, messageId);
  assert.match(tg.edits()[0].body.text, /TP1 gerçekleşti<\/b> · stop girişe çekildi \(710\.50\$\)/);
  assert.match(tg.edits()[0].body.text, /🛑 Stop: <s>714\.25\$<\/s> → <b>710\.50\$<\/b>/);
  const last = tg.edits()[1].body.text;
  assert.match(last, /SİNYAL · KAPANDI/);
  assert.match(last, /TP3: 699\.25\$ ✅/);
  assert.match(last, /Sonuç: TP3 TAMAMLANDI<\/b> · \+2\.00R \(net \+[\d.]+R\)/);
  // An event repeated later is not edited again.
  await bot.notifySubscribers(out([{ type: "TP3", rec: done }]), now + 180_000, tg);
  assert.equal(tg.edits().length, 2);
});

test("Telegram: stale or incomplete new signals are never sent; 'message not modified' is harmless", async () => {
  await reset();
  const now = Date.now();
  const tg = fakeTelegram();
  const stale = REC({ id: "SPY-15m-old", time: now - bot.MAX_NEW_SIGNAL_AGE_MS - 5000 });
  const broken = REC({ id: "SPY-15m-broken", tp2: null });
  const r = await bot.notifySubscribers({ newWhales: [], updated: [], latest: {}, futures: { events: [{ type: "NEW", rec: stale }, { type: "NEW", rec: broken }], records: [], latest: {}, prices: {} } }, now, tg);
  assert.equal(tg.sent().length, 0);
  assert.deepEqual(r.futuresSkipped.map((x) => x.split(":").pop()).sort(), ["eksik", "eski"]);
  // Edit that Telegram answers with "not modified".
  const rec = REC({ id: "SPY-15m-nm", time: now - 10_000 });
  await bot.notifySubscribers({ newWhales: [], updated: [], latest: {}, futures: { events: [{ type: "NEW", rec }], records: [rec], latest: {}, prices: {} } }, now, tg);
  const { TelegramError } = await import("../netlify/lib/telegram.mts");
  const tgNm = async (m, b) => (m === "editMessageText" ? Promise.reject(new TelegramError(m, 400, "Bad Request: message is not modified")) : tg(m, b));
  const r2 = await bot.notifySubscribers({ newWhales: [], updated: [], latest: {}, futures: { events: [{ type: "TP1", rec: { ...rec, hits: [true, false, false] } }], records: [rec], latest: {}, prices: {} } }, now, tgNm);
  assert.equal(r2.editFailed, 0);
  assert.equal(r2.pushPolicy.whales, false);
});

// ---------------------------------------------------------------------------
// 7. Market coverage
// ---------------------------------------------------------------------------

test("markets: 9 markets, real sources only; SPX meme coin never used; EUR/USD price only, no signals", () => {
  assert.deepEqual(MARKETS.map((m) => m.id), ["BTC", "ETH", "XRP", "SOL", "XAU", "XAG", "QQQ", "SPY", "EUR"]);
  assert.deepEqual(FUTURES_SYMBOLS, SIGNAL_MARKETS);
  assert.deepEqual(FUTURES_SYMBOLS, ["BTC", "ETH", "XRP", "SOL", "XAU", "XAG", "QQQ", "SPY"]);
  assert.ok(!MARKETS.some((m) => m.pair === "SPXUSDT"));
  assert.equal(MARKET_BY_ID.EUR.signals, false);
  assert.equal(MARKET_BY_ID.EUR.source, "binance-spot");
  assert.equal(marketTitle("XAU"), "ALTIN (XAU)");
  assert.equal(marketTitle("BTC"), "BTC");
  const now = 1_800_000_000_000;
  const open = Math.floor(now / M15) * M15 - M15;
  assert.equal(candleDelay(M15, open, now).state, "CURRENT");
  assert.equal(candleDelay(M15, open - M15, now).state, "DELAYED");
  assert.equal(candleDelay(M15, open - 3 * M15, now).state, "STALE");
  assert.equal(candleDelay(M15, NaN, now).state, "DOWN");
});

test("market status: delay measured per timeframe; a failing source is DOWN with no invented price", async () => {
  const now = 1_800_000_000_000 + 120_000;
  const kl = (ms) => {
    const t = Math.floor(now / ms) * ms;
    return [[t - 2 * ms, "1", "1", "1", "1.5", "10", t - ms - 1], [t - ms, "1", "1", "1", "1.6", "10", t - 1], [t, "1", "1", "1", "1.7", "1", t + ms - 1]];
  };
  const api = {
    source: () => "Binance Futures (www.binance.com)",
    get: async (path) => {
      const u = new URL("https://x" + path);
      if (u.searchParams.get("symbol") === "XAGUSDT") throw new Error("HTTP 503");
      if (u.pathname.endsWith("/klines")) return kl(u.searchParams.get("interval") === "1h" ? 3600_000 : M15);
      return { symbol: u.searchParams.get("symbol"), price: "123.45", time: now - 500 };
    },
  };
  const spot = async (path) => {
    const u = new URL("https://x" + path);
    if (u.pathname.endsWith("/klines")) return { data: kl(u.searchParams.get("interval") === "1h" ? 3600_000 : M15), host: "data-api.binance.vision" };
    return { data: { symbol: "EURUSDT", price: "1.078" }, host: "data-api.binance.vision" };
  };
  const st = await mk.marketStatus(now, api, spot);
  const by = Object.fromEntries(st.markets.map((m) => [m.id, m]));
  assert.equal(by.XAU.state, "CURRENT");
  assert.equal(by.XAU.tfs["15m"].label, "GÜNCEL");
  assert.equal(by.XAU.price, 123.45);
  assert.equal(by.XAG.state, "DOWN");
  assert.equal(by.XAG.price, null);
  assert.equal(by.EUR.price, 1.078);
  assert.match(by.EUR.source, /Binance Spot/);
});

// ---------------------------------------------------------------------------
// 6. Performance
// ---------------------------------------------------------------------------

test("performance: costs in R, net results, LONG / SHORT and 15m / 1h apart; open signals never count", () => {
  const base = { entry: 100, risk: 2, rr: [1, 2, 3] };
  assert.equal(costR(base), 0.07); // (2·0.05% + 2·0.02%) · 100 / 2
  const recs = [
    { ...base, id: "a", symbol: "BTC", tf: "15m", dir: "LONG", status: "TP3", r: 2, hits: [true, true, true] },
    { ...base, id: "b", symbol: "BTC", tf: "1h", dir: "SHORT", status: "SL", r: -1, hits: [false, false, false] },
    { ...base, id: "c", symbol: "XAU", tf: "15m", dir: "LONG", status: "BE_TP1", r: 0.0333, hits: [true, false, false] },
    { ...base, id: "d", symbol: "ETH", tf: "15m", dir: "LONG", status: "OPEN", r: null, hits: [true, false, false] },
  ];
  assert.equal(netR(recs[3]), null);
  assert.equal(netR(recs[2]), -0.0367, "a tiny gross win becomes a net loss after costs");
  const rep = performanceReport(recs);
  assert.equal(rep.overall.closed, 3);
  assert.equal(rep.overall.open, 1);
  assert.equal(rep.overall.wins, 2);
  assert.equal(rep.overall.netWins, 1);
  assert.equal(rep.byDir.LONG.closed, 2);
  assert.equal(rep.byDir.SHORT.closed, 1);
  assert.equal(rep.byTf["1h"].closed, 1);
  assert.equal(rep.bySymbol.XAU.closed, 1);
  assert.equal(rep.overall.tp1, 2);
  assert.equal(rep.overall.sl, 1);
  assert.ok(Math.abs(netStats(recs).sumCostR - 0.21) < 1e-9);
});

// ---------------------------------------------------------------------------
// 2. Whale backup, outages, restore
// ---------------------------------------------------------------------------

test("whales: daily backup with checksum; a day is pruned only when its backup holds every order", async () => {
  await reset();
  const now = Date.UTC(2026, 11, 11, 12);
  const d1 = store.dayKey(now - 86_400_000);
  const list = [
    { s: "BTC", t: now - 86_400_000, side: "BUY", qty: 10, usd: 900_000, px: 90_000, id: 1 },
    { s: "ETH", t: now - 86_000_000, side: "SELL", qty: 100, usd: 300_000, px: 3000, id: 2 },
  ];
  await store.writeJSON(`whales/${d1}`, list);
  assert.equal(await wd.safeToPrune(d1), false, "no backup yet → never pruned");
  assert.deepEqual((await wd.backupWhaleDays(now)).done, [d1]);
  const b = await wd.readBackup(d1);
  assert.equal(b.count, 2);
  assert.equal(b.complete, true);
  assert.equal(b.checksum, wd.whaleChecksum(list));
  assert.equal(await store.readJSON(`backup/whales/${d1}`, null, true), null, "backup is not in the live store");
  assert.equal(await wd.safeToPrune(d1), true);
  assert.deepEqual((await wd.backupWhaleDays(now)).done, [], "unchanged day is not rewritten");
  // A late order on the live file → backup grows, never shrinks.
  await store.writeJSON(`whales/${d1}`, [...list, { s: "SOL", t: now - 85_000_000, side: "BUY", qty: 1000, usd: 150_000, px: 150, id: 3 }]);
  assert.equal(await wd.safeToPrune(d1), false);
  await wd.backupWhaleDays(now);
  assert.equal((await wd.readBackup(d1)).count, 3);
});

test("whales: restore is refused without approval; the restore test brings a lost day back exactly", async () => {
  await reset();
  const now = Date.UTC(2026, 11, 11, 12);
  const d1 = store.dayKey(now - 86_400_000);
  const list = [{ s: "XRP", t: now - 86_400_000, side: "BUY", qty: 1e6, usd: 500_000, px: 0.5, id: 9 }, { s: "SOL", t: now - 86_300_000, side: "SELL", qty: 1000, usd: 150_000, px: 150, id: 10 }];
  await store.writeJSON(`whales/${d1}`, list);
  await wd.backupWhaleDays(now);
  await store.store().delete(`whales/${d1}`); // simulated data loss
  assert.equal(wd.WHALE_RESTORE_ENABLED, false);
  const plan = await wd.restorePlan(now);
  assert.deepEqual(plan.plan, [{ day: d1, backupCount: 2, liveCount: 0 }]);
  assert.equal((await store.readJSON(`whales/${d1}`, null, true)), null, "the plan writes nothing");
  assert.equal((await wd.restoreWhaleDay(d1, { approved: true })).refused, true, "code switch is off");
  assert.equal((await wd.restoreWhaleDay(d1)).refused, true);
  // Restore test (test-runner-only mode + approval): exact orders back, no duplicates on a second run.
  wd.setRestoreTestMode(true);
  try {
    assert.equal((await wd.restoreWhaleDay(d1)).refused, true, "approval is still required");
    assert.deepEqual(await wd.restoreWhaleDay(d1, { approved: true }), { ok: true, restored: 2, total: 2 });
    assert.deepEqual(await store.readJSON(`whales/${d1}`, null, true), list);
    assert.deepEqual(await wd.restoreWhaleDay(d1, { approved: true }), { ok: true, restored: 0, total: 2 });
    // A tampered backup is never restored.
    const b = await wd.readBackup(d1);
    await wd.backupStore().setJSON(`whales/${d1}`, { ...b, items: b.items.slice(0, 1) });
    assert.equal((await wd.restoreWhaleDay(d1, { approved: true })).ok, false);
  } finally {
    wd.setRestoreTestMode(false);
  }
});

test("whales: API outages are recorded with start and end; reliability and missing days are reported", async () => {
  await reset();
  const t0 = Date.UTC(2026, 11, 10, 10);
  const state = { ...store.emptyState(), coverageFrom: t0 - 3 * 86_400_000 };
  const ok = (s) => ({ symbol: s });
  wd.trackSources(state, [ok("BTC"), ok("ETH"), ok("XRP"), ok("SOL")], t0);
  wd.trackSources(state, [{ symbol: "BTC", error: "HTTP 451" }, ok("ETH"), ok("XRP"), ok("SOL")], t0 + 300_000);
  wd.trackSources(state, [{ symbol: "BTC", error: "HTTP 451" }, ok("ETH"), ok("XRP"), ok("SOL")], t0 + 600_000);
  assert.equal(state.sources.BTC.ok, false);
  assert.equal(state.outages.filter((o) => o.to === null).length, 1, "one open outage, not one per run");
  wd.trackSources(state, [ok("BTC"), ok("ETH"), ok("XRP"), ok("SOL")], t0 + 900_000);
  assert.equal(state.outages[0].to, t0 + 900_000);
  assert.equal(state.outages[0].minutes, 10);
  const rel = wd.sourceReliability(state);
  assert.equal(rel.BTC.ok, 2);
  assert.equal(rel.BTC.fail, 2);
  assert.equal(rel.ETH.rate, 1);
  await store.writeJSON(`whales/${store.dayKey(t0)}`, []);
  const rep = await wd.whaleIntegrityReport(state, t0 + 900_000);
  assert.ok(rep.missingDays.length >= 2, "days without any data are listed");
  assert.equal(rep.exchangeFlow.available, false);
  assert.equal(rep.restore.enabled, false);
});

test("collector: duplicate whale orders are skipped and counted; source health is stored", async () => {
  await reset();
  const now = Date.now();
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname === "localhost") return real(url, init); // local Netlify Blobs
    if (u.pathname === "/api/v3/aggTrades") {
      const s = u.searchParams.get("symbol");
      if (s === "XRPUSDT") return new Response("down", { status: 503 });
      // Same two orders every run (a re-read after a restart); the last one is held back as pending.
      return Response.json([
        { a: 1, p: "100000", q: "10", T: now - 120_000, m: false },
        { a: 2, p: "100000", q: "10", T: now - 60_000, m: true },
        { a: 3, p: "1", q: "1", T: now - 1000, m: false },
      ]);
    }
    if (u.pathname === "/api/v3/klines") return Response.json([]);
    throw new Error("unexpected " + url);
  };
  try {
    const { runCollector } = await import("../netlify/lib/collector.mts");
    const r1 = await runCollector(now);
    assert.deepEqual(r1.sourcesDown, ["XRP"]);
    const st = await store.readJSON("state", null, true);
    st.cursors = {}; // forget the cursors → the same orders are read again
    await store.writeJSON("state", st);
    const r2 = await runCollector(now + 1000);
    assert.ok(r2.duplicates > 0);
    const day = await store.readJSON(`whales/${store.dayKey(now)}`, [], true);
    const keys = day.map((w) => `${w.s}-${w.t}-${w.side}`);
    assert.equal(new Set(keys).size, keys.length, "no duplicate order stored");
    const st2 = await store.readJSON("state", null, true);
    assert.equal(st2.sources.XRP.ok, false);
    assert.equal(st2.sources.BTC.ok, true);
  } finally {
    globalThis.fetch = real;
  }
});

// ---------------------------------------------------------------------------
// 9. Membership
// ---------------------------------------------------------------------------

const user = (roles = [], id = "11111111-1111-1111-1111-111111111111", email = "member@example.com") => ({ id, email, roles });
const call = async (fn, path, init = {}) => {
  const res = await fn(new Request(`https://example.netlify.app${path}`, { ...init, headers: { origin: "https://example.netlify.app", ...(init.headers ?? {}) } }));
  return { status: res.status, body: await res.json().catch(() => null) };
};

test("plans: FREE / PRO / PREMIUM from Identity roles; plan roles change without touching admin", () => {
  assert.equal(planFromRoles([]), "FREE");
  assert.equal(planFromRoles(["pro"]), "PRO");
  assert.equal(planFromRoles(["Premium"]), "PREMIUM");
  assert.equal(planFromRoles(["admin", "pro"]), "ADMIN");
  assert.ok(hasFeature("FREE", "markets") && !hasFeature("FREE", "signals"));
  assert.ok(hasFeature("PRO", "signals") && !hasFeature("PRO", "visionAi"));
  assert.ok(hasFeature("PREMIUM", "visionAi"));
  assert.equal(requiredPlan("visionAi"), "PREMIUM");
  assert.deepEqual(rolesForPlan(["admin", "pro"], "PREMIUM"), ["admin", "premium"]);
  assert.deepEqual(rolesForPlan(["premium"], "FREE"), []);
  assert.ok(PLANS.FREE.aiDaily < PLANS.PRO.aiDaily && PLANS.PRO.aiDaily < PLANS.PREMIUM.aiDaily);
  for (const p of ["FREE", "PRO", "PREMIUM"]) assert.equal(PLANS[p].price, null, "no price is set yet");
  assert.deepEqual(Object.keys(LANGS), ["tr", "en", "nl"]);
  assert.deepEqual(Object.keys(DICT.en).sort(), Object.keys(DICT.nl).sort(), "English and Dutch cover the same keys");
});

test("feature gates: 401 without session, 403 with the required plan, 200 when included", async () => {
  await reset();
  const fn = mem.featureOnly("signals", async () => Response.json({ ok: true }));
  auth.setPanelUserResolver(async () => null);
  assert.equal((await call(fn, "/api/x")).status, 401);
  auth.setPanelUserResolver(async () => user([]));
  const r = await call(fn, "/api/x");
  assert.equal(r.status, 403);
  assert.deepEqual([r.body.auth, r.body.requiredPlan], ["plan", "PRO"]);
  auth.setPanelUserResolver(async () => user(["pro"]));
  assert.equal((await call(fn, "/api/x")).status, 200);
  const markets = (await import("../netlify/functions/markets.mts")).default;
  auth.setPanelUserResolver(async () => user([]));
  mk.marketStatus; // FREE has "markets": reaches the handler (network faked below)
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response("down", { status: 503 });
  try {
    const m = await call(markets, "/api/markets");
    assert.equal(m.status, 200);
    assert.ok(m.body.markets.every((x) => x.state === "DOWN" && x.price === null), "unreachable source → no invented data");
  } finally {
    globalThis.fetch = real;
  }
});

test("daily AI limits per plan; account page and checkout (preparation only, nothing charged)", async () => {
  await reset();
  const now = Date.now();
  const free = user([], "22222222-2222-2222-2222-222222222222");
  assert.equal((await mem.consumeAi(free, now)).ok, false, "FREE has no AI calls");
  const pro = user(["pro"], "33333333-3333-3333-3333-333333333333");
  for (let i = 0; i < PLANS.PRO.aiDaily; i++) assert.equal((await mem.consumeAi(pro, now)).ok, true);
  const over = await mem.consumeAi(pro, now);
  assert.equal(over.ok, false);
  assert.equal(over.used, PLANS.PRO.aiDaily);
  assert.equal((await mem.consumeAi(pro, now + 86_400_000)).ok, true, "a new day starts again");

  const account = (await import("../netlify/functions/account.mts")).default;
  auth.setPanelUserResolver(async () => pro);
  const a = await call(account, "/api/account");
  assert.equal(a.status, 200);
  assert.equal(a.body.plan, "PRO");
  assert.equal(a.body.panelAccess, false);
  assert.equal(a.body.payments.enabled, false);
  assert.ok(a.body.features.find((f) => f.id === "signals").included);
  const c = await call(account, "/api/account/checkout", { method: "POST" });
  assert.equal(c.status, 503);
  assert.equal(c.body.preparing, true);
  assert.equal(mem.PAYMENTS_ENABLED, false);
});

test("admin panel: members listed with plans; plan change keeps other roles; non-admins refused", async () => {
  await reset();
  const db = {
    "44444444-4444-4444-4444-444444444444": { id: "44444444-4444-4444-4444-444444444444", email: "a@example.com", roles: ["admin"], appMetadata: { roles: ["admin"] } },
    "55555555-5555-5555-5555-555555555555": { id: "55555555-5555-5555-5555-555555555555", email: "b@example.com", roles: [], appMetadata: {} },
  };
  const updates = [];
  mem.setAdminApi({
    listUsers: async () => Object.values(db),
    getUser: async (id) => db[id],
    updateUser: async (id, attrs) => {
      updates.push({ id, attrs });
      db[id] = { ...db[id], roles: attrs.app_metadata.roles, appMetadata: attrs.app_metadata };
      return db[id];
    },
  });
  try {
    const adminFn = (await import("../netlify/functions/admin.mts")).default;
    auth.setPanelUserResolver(async () => user(["pro"]));
    assert.equal((await call(adminFn, "/api/admin/members")).status, 403);
    auth.setPanelUserResolver(async () => user(["admin"], "44444444-4444-4444-4444-444444444444"));
    const list = await call(adminFn, "/api/admin/members");
    assert.deepEqual(list.body.members.map((m) => m.plan), ["ADMIN", "FREE"]);
    const set = await call(adminFn, "/api/admin/members/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: "55555555-5555-5555-5555-555555555555", plan: "PREMIUM" }) });
    assert.equal(set.status, 200);
    assert.deepEqual(db["55555555-5555-5555-5555-555555555555"].roles, ["premium"]);
    await call(adminFn, "/api/admin/members/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: "44444444-4444-4444-4444-444444444444", plan: "PRO" }) });
    assert.deepEqual(db["44444444-4444-4444-4444-444444444444"].roles, ["admin", "pro"], "admin role is kept");
    const bad = await call(adminFn, "/api/admin/members/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: "x", plan: "GOLD" }) });
    assert.equal(bad.status, 400);
    assert.equal(updates.length, 2);
  } finally {
    mem.setAdminApi(null);
  }
});

// ---------------------------------------------------------------------------
// 10. Security, cost and system health
// ---------------------------------------------------------------------------

test("rate limit and duplicate POST guard", async () => {
  auth.resetRateLimits();
  const t = 1_000_000;
  for (let i = 0; i < 5; i++) assert.equal(auth.rateLimited("k", 5, t + i), 0);
  assert.ok(auth.rateLimited("k", 5, t + 10) > 0);
  assert.equal(auth.rateLimited("k", 5, t + 61_000), 0, "window slides");
  let release, markStarted;
  const slow = new Promise((r) => (release = r));
  const started = new Promise((r) => (markStarted = r));
  const req = () => new Request("https://example.netlify.app/api/chart-ai/vision", { method: "POST" });
  const first = auth.guarded("u1", req(), async () => {
    markStarted();
    await slow;
    return Response.json({ ok: true });
  });
  // Wait until the first request has acquired the in-flight guard before sending the duplicate.
  await started;
  const second = await auth.guarded("u1", req(), async () => Response.json({ ok: true }));
  assert.equal(second.status, 409);
  release();
  assert.equal((await first).status, 200);
  assert.equal((await auth.guarded("u1", req(), async () => Response.json({ ok: true }))).status, 200);
});

test("error log redacts secrets; usage report counts runs and Gemini calls; system view keeps safety switches off", async () => {
  await reset();
  assert.doesNotMatch(health.redactText("fetch https://api.telegram.org/bot123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ/sendMessage failed"), /ABCDEFGHIJ/);
  // Harmless example value (not key-shaped, so it never looks like a real secret): the key= value is hidden.
  assert.doesNotMatch(health.redactText("GET /x?key=sahte-deger-123"), /sahte-deger-123/);
  const now = Date.now();
  await health.logErrors("collect", ["futures: HTTP 451", null], now);
  await health.recordRun("collect", 1234, 1, now);
  await health.recordRun("collect", 766, 0, now);
  await store.writeJSON(`chart-ai/vision-count/${store.dayKey(now)}`, 3);
  const u = await health.usageReport(now, 1);
  assert.equal(u.days[0].scheduledRuns, 2);
  assert.equal(u.days[0].computeSeconds, 2);
  assert.equal(u.days[0].geminiVision, 3);
  const v = await sys.systemView(now);
  assert.equal(v.safety.TRADING_ENABLED, false);
  assert.equal(v.safety.WITHDRAWALS_ENABLED, false);
  assert.equal(v.safety.WHALE_TELEGRAM_ALERTS_ENABLED, false);
  assert.equal(v.safety.WHALE_RESTORE_ENABLED, false);
  assert.equal(v.safety.PAYMENTS_ENABLED, false);
  assert.deepEqual(v.safety.pushPolicy, { newSignals: true, editUpdates: true, summaries: false, spotChanges: false, whales: false, systemStatus: false });
  assert.ok(v.errors.some((e) => /HTTP 451/.test(e.message)));
  assert.equal(v.jobs[0].status, "ÇALIŞMADI");
  assert.equal(v.sources.length, FUTURES_SYMBOLS.length);
});

test("safety: new code places no order, no withdrawal, no payment; secrets never committed", () => {
  const files = ["netlify/lib/signal-card.mts", "netlify/lib/whale-data.mts", "netlify/lib/membership.mts", "netlify/lib/markets.mts", "netlify/lib/system.mts", "netlify/lib/health.mts", "netlify/functions/account.mts", "netlify/functions/admin.mts", "netlify/functions/markets.mts", "netlify/functions/system.mts", "public/js/signal-quality.js", "public/js/markets.js", "public/js/plans.js"];
  for (const f of files) {
    const s = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(s, /\/order\b|\/fapi\/v1\/order|withdraw\(|\/withdraw|listenKey|X-MBX-APIKEY|stripe\.charges|payment_intents/i, f);
    assert.doesNotMatch(s, /sk_live_|AIza[0-9A-Za-z_-]{20,}|\d{9}:[A-Za-z0-9_-]{30,}/, f);
  }
  const gi = readFileSync(new URL("../.gitignore", import.meta.url), "utf8");
  assert.match(gi, /\.env/);
});

test("futures API: parallel requests all fall back to www.binance.com when fapi answers 451 (race fixed)", async () => {
  const f = async (url) => {
    await new Promise((r) => setTimeout(r, url.startsWith("https://fapi") ? 5 : 1 + Math.random() * 5));
    if (url.startsWith("https://fapi.binance.com")) return new Response("{}", { status: 451 });
    return Response.json({ ok: true });
  };
  const api = fut.createFuturesApi(f);
  const results = await Promise.allSettled(Array.from({ length: 24 }, () => api.get("/fapi/v1/ping")));
  assert.equal(results.filter((r) => r.status === "rejected").length, 0);
  assert.equal(api.source(), "Binance Futures (www.binance.com)");
});

// The dashboard renderers of the new sections run against real server output without throwing.
test("panel: checklist, net-performance, whale-integrity and plan renderers produce HTML from real data", async () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const grab = (name) => {
    const i = html.indexOf(`function ${name}(`);
    let depth = 0;
    for (let j = html.indexOf("{", i); j < html.length; j++) {
      if (html[j] === "{") depth++;
      if (html[j] === "}" && --depth === 0) return html.slice(i, j + 1);
    }
    throw new Error(name);
  };
  const { GRADE_TR, CHECK_STATUS_TR } = await import("../public/js/signal-quality.js");
  const { FEATURES } = await import("../public/js/plans.js");
  const el = {};
  const $ = (id) => (el[id] ??= { innerHTML: "", textContent: "" });
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const rTxt = (r) => (r === null || r === undefined || !Number.isFinite(r) ? "—" : (r > 0 ? "+" : "") + r.toFixed(2) + "R");
  const rCls = (r) => (r > 0 ? "green" : r < 0 ? "red" : "");
  const statBox = (l, v, c = "") => `<div class="stat"><small>${l}</small><b class="${c}">${v}</b></div>`;
  const dateTR = (t) => new Date(t).toISOString();
  const document = { documentElement: { lang: "nl" } };
  const src = [grab("qualityBlock"), grab("perfWarning"), grab("futReport"), grab("renderWhaleIntegrity"), grab("renderPlans"), "return { qualityBlock, futReport, renderWhaleIntegrity, renderPlans };"].join("\n");
  const f = new Function("$", "esc", "rTxt", "rCls", "statBox", "dateTR", "marketTitle", "GRADE_TR", "CHECK_STATUS_TR", "FEATURES", "PLANS", "PLAN_ORDER", "document", src)($, esc, rTxt, rCls, statBox, dateTR, marketTitle, GRADE_TR, CHECK_STATUS_TR, FEATURES, PLANS, ["FREE", "PRO", "PREMIUM"], document);
  const q = assessSignal(EV.signal, CANDLES, EV.analysis, { higher: { trend: "DOWN" }, now: NOW });
  const qh = f.qualityBlock(q, { confidence: { n: 3, reliable: false } });
  assert.match(qh, /Kontrol listesi · Güven \d+\/100/);
  assert.match(qh, /TRENDE TERS/);
  assert.equal((qh.match(/<tr>/g) ?? []).length, 8);
  const rep = performanceReport([{ id: "a", symbol: "XAU", tf: "15m", dir: "LONG", status: "TP3", r: 2, entry: 100, risk: 2, hits: [true, true, true] }]);
  const ph = f.futReport(rep, calibrationTable([]));
  assert.match(ph, /ALTIN \(XAU\)/);
  assert.match(ph, /Net başarı/);
  // Negative results are stated first, never hidden.
  const loss = performanceReport([{ id: "b", symbol: "XAU", tf: "15m", dir: "LONG", status: "SL", r: -1, entry: 100, risk: 2, hits: [false, false, false] }]);
  assert.match(f.futReport(loss, calibrationTable([])), /strateji şu ana kadar maliyet sonrası ZARARDA/);
  assert.match(f.futReport(performanceReport([]), calibrationTable([])), /kârlı olduğu gösterilmemiştir/);
  await reset();
  f.renderWhaleIntegrity(await wd.whaleIntegrityReport({ ...store.emptyState(), coverageFrom: Date.now() }, Date.now()));
  assert.match(el.whaleIntegrity.innerHTML, /VERİ KAYNAĞI YOK/);
  f.renderPlans();
  assert.match(el.planRows.innerHTML, /Walvisactiviteit/, "Dutch labels when the page language is nl");
});
