// PR #23 — Whale Telegram notifications are switched off, whale tracking keeps running.
//
// Checks, offline (Binance and Telegram are faked, Netlify Blobs runs locally):
//   • the collector still tracks BTC, ETH, XRP and SOL whale orders (big buys and sells) and stores them;
//   • 15m / 1h whale buy/sell pressure is still computed from the stored history;
//   • not a single whale message reaches Telegram — not for the owner, not for a chat whose stored
//     setting still says whales: true, not after the cooldown window, not via /start or /balina_ac;
//   • LONG / SHORT signals and TP / SL results are still pushed;
//   • the dashboard still reads and analyses the whale history;
//   • TRADING_ENABLED and WITHDRAWALS_ENABLED stay false.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobsServer } from "@netlify/blobs/server";
import { SYMBOLS, TIMEFRAMES, WHALE_THRESHOLDS, whaleKey, whalePressure, whaleSignal } from "../public/js/engine.js";
import { VALIDITY_MS, newFuturesRecord } from "../public/js/futures.js";

const OWNER = 424242;
const SECOND = 777; // a second authorized chat with an old stored "whales: true" setting
const WHALE_TEXT = /🐋|BALİNA BİLDİRİMİ|BALİNA HAREKETLERİ|BÜYÜK ALIM|BÜYÜK SATIŞ|Balina baskısı|Balina \d|Balina 15 dk|Balina 1 saat/;
let server, dir, bot, fmt, wa, store, collector, status;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-whale-off-"));
  server = new BlobsServer({ directory: dir, token: "local", port: 0 });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(
    JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: "test-site", token: "local" }),
  ).toString("base64");
  process.env.TELEGRAM_CHAT_ID = String(OWNER);
  process.env.TELEGRAM_ALLOWED_CHAT_IDS = String(SECOND);
  process.env.TELEGRAM_BOT_TOKEN = "123456789:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz";
  process.env.URL = "https://example.netlify.app";
  delete process.env.WHALE_COOLDOWN_MIN;
  delete process.env.BITVAVO_API_KEY;
  delete process.env.BITVAVO_API_SECRET;
  bot = await import("../netlify/lib/telegram-bot.mts");
  fmt = await import("../netlify/lib/telegram-format.mts");
  wa = await import("../netlify/lib/whale-alerts.mts");
  store = await import("../netlify/lib/store.mts");
  collector = await import("../netlify/lib/collector.mts");
  status = await import("../netlify/lib/status-format.mts");
});

after(async () => {
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function reset() {
  const { blobs } = await store.store().list();
  await Promise.all(blobs.map((b) => store.store().delete(b.key)));
}

function fakeTelegram() {
  const calls = [];
  const tg = async (method, body = {}) => {
    calls.push({ method, body });
    if (method === "getMe") return { username: "EminAITrading2026Bot" };
    return true;
  };
  tg.calls = calls;
  tg.sent = () => calls.filter((c) => c.method === "sendMessage");
  return tg;
}

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const msg = (chatId, text) => ({ message: { chat: { id: chatId, type: "private" }, text, date: Math.floor(Date.now() / 1000) } });

// Prices per coin and, for every coin, one big taker BUY and one big taker SELL above its threshold.
const PX = { BTC: 90_000, ETH: 3_000, XRP: 2, SOL: 150 };
function whaleTrades(symbol, now) {
  const px = PX[symbol];
  const big = (WHALE_THRESHOLDS[symbol] * 1.5) / px; // 1.5× the coin's whale threshold
  let a = 1;
  const t = (T, m, q) => ({ a: a++, p: String(px), q: String(q), f: 0, l: 0, T, m });
  return [
    t(now - 120_000, false, big), // big BUY (taker buyer)
    t(now - 90_000, true, big), // big SELL (taker seller)
    t(now - 60_000, false, 0.001), // small trailing trade: kept back as "pending" by the collector
  ];
}

// Fake Binance: aggTrades with whales for all four coins, synthetic klines for the signal update.
function mockBinance(now) {
  const real = globalThis.fetch;
  const hits = { aggTrades: new Set(), klines: 0 };
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/api/v3/aggTrades")) {
      const sym = new URL(u).searchParams.get("symbol").replace("USDT", "");
      hits.aggTrades.add(sym);
      const fromId = new URL(u).searchParams.get("fromId");
      return Response.json(fromId ? [] : whaleTrades(sym, now));
    }
    if (u.includes("/api/v3/klines")) {
      hits.klines++;
      const interval = new URL(u).searchParams.get("interval") === "1h" ? 3600_000 : 900_000;
      const end = Math.floor(now / interval) * interval;
      const rows = [];
      for (let i = 1000; i >= 0; i--) {
        const t = end - i * interval;
        const p = 100 + Math.sin(i / 15) * 5 + (1000 - i) * 0.01;
        rows.push([t, p, p + 1, p - 1, p + 0.2, 10 + (i % 7), t + interval - 1, 1000, 50, 5, 500]);
      }
      return Response.json(rows);
    }
    if (u.includes("api.telegram.org")) throw new Error("real Telegram must not be called in tests");
    return real(url, init);
  };
  return { hits, restore: () => (globalThis.fetch = real) };
}

function futuresOutput(now) {
  const long = newFuturesRecord({
    id: "BTC-15m-whale-off-LONG",
    symbol: "BTC",
    tf: "15m",
    dir: "LONG",
    entry: 100,
    sl: 98,
    tp1: 102,
    tp2: 104,
    tp3: 106,
    risk: 2,
    riskPct: 2,
    rr: [1, 2, 3],
    time: now - 30_000,
    validUntil: now - 30_000 + VALIDITY_MS["15m"],
    candleCloseTime: now - 60_000,
    reasons: [],
  });
  const short = newFuturesRecord({
    id: "ETH-1h-whale-off-SHORT",
    symbol: "ETH",
    tf: "1h",
    dir: "SHORT",
    entry: 100,
    sl: 102,
    tp1: 98,
    tp2: 96,
    tp3: 94,
    risk: 2,
    riskPct: 2,
    rr: [1, 2, 3],
    time: now - 40_000,
    validUntil: now - 40_000 + VALIDITY_MS["1h"],
    candleCloseTime: now - 60_000,
    reasons: [],
  });
  const events = [
    { type: "NEW", rec: long }, // LONG
    { type: "NEW", rec: short }, // SHORT
    { type: "TP1", rec: { ...long, id: "BTC-15m-whale-off-TP", hits: [true, false, false] } }, // TP
    { type: "SL", rec: { ...short, id: "ETH-1h-whale-off-SL", status: "SL", r: -1, pnlPct: -2, exit: 102 } }, // SL
  ];
  return { events, records: [long, short], latest: {}, prices: {} };
}

// ---------------------------------------------------------------------------

test("whale Telegram notifications are switched off by a code constant; trading flags stay off", async () => {
  assert.equal(fmt.WHALE_TELEGRAM_ALERTS_ENABLED, false);
  assert.equal(wa.WHALE_TELEGRAM_ALERTS_ENABLED, false);
  assert.match(src("netlify/lib/telegram-format.mts"), /export const WHALE_TELEGRAM_ALERTS_ENABLED = false;/);
  // Not driven by an environment variable: nothing outside the code can switch it back on.
  assert.doesNotMatch(src("netlify/lib/telegram-format.mts"), /WHALE_TELEGRAM_ALERTS_ENABLED\s*=\s*[^;]*env/);
  const bv = await import("../netlify/lib/bitvavo.mts");
  assert.equal(bv.TRADING_ENABLED, false);
  assert.equal(bv.WITHDRAWALS_ENABLED, false);
  assert.match(src("netlify/lib/bitvavo.mts"), /export const TRADING_ENABLED = false;/);
  assert.match(src("netlify/lib/bitvavo.mts"), /export const WITHDRAWALS_ENABLED = false;/);
});

test("every whale-notification send path is behind the switch", () => {
  const botSrc = src("netlify/lib/telegram-bot.mts");
  // The whale alert message is built in exactly one place, inside the guarded block.
  assert.equal(botSrc.match(/whaleEventMessage\(/g).length, 1);
  assert.match(botSrc, /if \(WHALE_TELEGRAM_ALERTS_ENABLED && sub\.whales\) \{[\s\S]{0,600}whaleEventMessage\(/);
  // No other server file calls a whale alert builder (definitions are fine, calls are not).
  const call = /(?<!function )\b(whaleEventMessage|whaleAlertMessage)\(/g;
  const files = ["netlify/lib", "netlify/functions"].flatMap((d) => readdirSync(new URL(`../${d}`, import.meta.url)).map((f) => `${d}/${f}`));
  for (const f of files.filter((f) => f.endsWith(".mts"))) {
    const n = (src(f).match(call) ?? []).length;
    assert.equal(n, f === "netlify/lib/telegram-bot.mts" ? 1 : 0, f);
  }
});

test("collector keeps tracking BTC, ETH, XRP and SOL whales and storing history; Telegram gets no whale message", async () => {
  await reset();
  const now = Date.now();
  const { hits, restore } = mockBinance(now);
  let out;
  try {
    out = await collector.runCollector(now);
  } finally {
    restore();
  }
  // Every coin was scanned for big trades.
  assert.deepEqual([...hits.aggTrades].sort(), [...SYMBOLS].sort());
  assert.ok(hits.klines > 0, "signal analysis still runs");

  // Big buys and big sells were detected for every coin…
  assert.equal(out.whales, SYMBOLS.length * 2);
  for (const s of SYMBOLS) {
    assert.ok(out.newWhales.some((w) => w.s === s && w.side === "BUY" && w.usd >= WHALE_THRESHOLDS[s]), `${s} BUY`);
    assert.ok(out.newWhales.some((w) => w.s === s && w.side === "SELL" && w.usd >= WHALE_THRESHOLDS[s]), `${s} SELL`);
  }
  // …and stored as whale history (what /api/whales and the dashboard read).
  const stored = await store.recentWhales(1, now);
  assert.equal(stored.length, SYMBOLS.length * 2);
  const day = await store.readJSON(`whales/${store.dayKey(now)}`, []);
  assert.equal(day.length, SYMBOLS.length * 2);
  const state = await store.readJSON("state", null);
  assert.ok(state.lastRun === now && state.coverageFrom !== null);

  // Buy/sell pressure analysis still works on the history, per coin and timeframe.
  for (const s of SYMBOLS) {
    for (const ms of Object.values(TIMEFRAMES)) {
      const p = whalePressure(stored, s, ms, now);
      assert.equal(p.buyCount, 1);
      assert.equal(p.sellCount, 1);
      assert.ok(p.buyUsd > 0 && p.sellUsd > 0);
      assert.ok(typeof whaleSignal(p, null).label === "string");
    }
  }

  // An authorized chat whose stored setting still says whales: true (from before PR #23).
  await bot.saveSubscriber({ ...fmt.defaultSubscriber(SECOND, "private", now), whales: true });
  const tg = fakeTelegram();
  const r = await bot.notifySubscribers({ newWhales: out.newWhales, updated: [], latest: out.latest, allWhales1h: stored }, now, tg);
  assert.equal(r.whaleTelegram, "disabled");
  assert.equal(r.whaleMessages, 0);
  assert.equal(r.whaleAlerts, 0);
  assert.equal(r.sent, 0);
  assert.equal(tg.sent().length, 0, "no whale message to any chat");

  // Orders are marked as processed, so nothing old is ever sent later.
  const tgState = await bot.readTgState();
  for (const w of out.newWhales) assert.ok(tgState.sentWhales.includes(whaleKey(w)));
});

test("LONG, SHORT, TP and SL notifications are still pushed — without any whale content", async () => {
  await reset();
  const now = Date.now();
  await bot.saveSubscriber({ ...fmt.defaultSubscriber(SECOND, "private", now), whales: true });
  const whales = SYMBOLS.map((s, i) => ({ s, t: now - 60_000, side: i % 2 ? "SELL" : "BUY", qty: (WHALE_THRESHOLDS[s] * 3) / PX[s], usd: WHALE_THRESHOLDS[s] * 3, px: PX[s], id: i }));
  const tg = fakeTelegram();
  const r = await bot.notifySubscribers({ newWhales: whales, updated: [], latest: {}, allWhales1h: whales, futures: futuresOutput(now) }, now, tg);
  assert.deepEqual(r.futuresEvents, ["BTC-15m:NEW", "ETH-1h:NEW", "BTC-15m:TP1", "ETH-1h:SL"]);
  assert.equal(r.whaleMessages, 0);
  const texts = tg.sent().map((m) => m.body.text);
  // 4 futures notifications to each of the 2 chats, nothing else.
  assert.equal(texts.length, 8);
  for (const chat of [OWNER, SECOND]) {
    const mine = tg.sent().filter((m) => m.body.chat_id === chat).map((m) => m.body.text);
    assert.equal(mine.length, 4);
    assert.ok(mine.some((t) => /LONG — BTC\/USDT/.test(t)), "LONG");
    assert.ok(mine.some((t) => /SHORT — ETH\/USDT/.test(t)), "SHORT");
    assert.ok(mine.some((t) => /TP1/.test(t)), "TP");
    assert.ok(mine.some((t) => /STOP LOSS oldu/.test(t)), "SL");
  }
  for (const t of texts) assert.doesNotMatch(t, WHALE_TEXT);
});

test("no whale message even across many runs and after the cooldown window", async () => {
  await reset();
  const t0 = Date.now() - 3 * 3600_000;
  let total = 0;
  for (let i = 0; i < 36; i++) {
    const now = t0 + i * 5 * 60_000; // every 5 minutes for 3 hours
    const w = { s: SYMBOLS[i % 4], t: now - 30_000, side: i % 2 ? "SELL" : "BUY", qty: (WHALE_THRESHOLDS[SYMBOLS[i % 4]] * 6) / PX[SYMBOLS[i % 4]], usd: WHALE_THRESHOLDS[SYMBOLS[i % 4]] * 6, px: PX[SYMBOLS[i % 4]], id: i };
    const tg = fakeTelegram();
    const r = await bot.notifySubscribers({ newWhales: [w], updated: [], latest: {}, allWhales1h: [w] }, now, tg);
    total += tg.sent().length + r.whaleMessages;
  }
  assert.equal(total, 0);
});

test("legacy spot alerts and the hourly summary carry no whale lines", async () => {
  await reset();
  const now = Date.now();
  const whales = [{ s: "BTC", t: now - 60_000, side: "BUY", qty: 10, usd: 900_000, px: 90_000, id: 1 }];
  const t0 = Math.floor(now / 3600_000) * 3600_000 - 7200_000;
  const a = (direction, openTime) => ({ direction, entry: 100, candleOpenTime: openTime, candleCloseTime: openTime + 3599_999, e50: 101, e200: 99, rsi: 55, macd: { line: 1, signal: 0.5 }, atr: 1, volOK: true, takerBuyRatio: 0.55, levels: direction === "BEKLE" ? null : { sl: 98, tp1: 102, tp2: 104, risk: 2 } });
  const tg = fakeTelegram();
  await bot.notifySubscribers({ newWhales: [], updated: ["BTC-1h"], latest: { "BTC-1h": a("BEKLE", t0) }, allWhales1h: whales }, now, tg);
  await bot.notifySubscribers({ newWhales: whales, updated: ["BTC-1h"], latest: { "BTC-1h": a("LONG", t0 + 3600_000) }, allWhales1h: whales }, now, tg);
  const texts = tg.sent().map((m) => m.body.text);
  assert.ok(texts.some((t) => /SAATLİK SİNYAL ÖZETİ/.test(t)));
  assert.ok(texts.some((t) => /BTC\/USDT · 1 saat · LONG/.test(t)), "LONG change still pushed");
  for (const t of texts) assert.doesNotMatch(t, WHALE_TEXT);
});

test("/start, /balina_ac and /esik cannot switch whale notifications back on", async () => {
  await reset();
  const tg = fakeTelegram();
  await bot.handleUpdate(msg(SECOND, "/start"), tg);
  assert.equal((await bot.getSubscriber(SECOND)).whales, false);
  assert.match(tg.sent().at(-1).body.text, /Balina bildirimleri Telegram'da kapalıdır/);
  assert.doesNotMatch(tg.sent().at(-1).body.text, /balina alım-satım hareketlerini buraya göndereceğim/);

  await bot.handleUpdate(msg(SECOND, "/balina_ac"), tg);
  assert.equal((await bot.getSubscriber(SECOND)).whales, false);
  assert.match(tg.sent().at(-1).body.text, /Balina bildirimleri <b>KAPALI<\/b>/);

  await bot.handleUpdate(msg(SECOND, "/esik 1m"), tg);
  assert.equal((await bot.getSubscriber(SECOND)).minWhaleUsd, null);
  assert.match(tg.sent().at(-1).body.text, /KAPALI/);

  // Owner: /stop then /start re-enables signals but not whales.
  await bot.handleUpdate(msg(OWNER, "/stop"), tg);
  await bot.handleUpdate(msg(OWNER, "/start"), tg);
  const owner = await bot.getSubscriber(OWNER);
  assert.equal(owner.signals, true);
  assert.equal(owner.summary, true);
  assert.equal(owner.whales, false);

  // Default subscribers (owner included) start with whales off; signals and summary on.
  const d = fmt.defaultSubscriber(1, "private");
  assert.deepEqual([d.signals, d.summary, d.whales], [true, true, false]);

  // Even after these commands, a whale order produces no Telegram message.
  const now = Date.now();
  const w = { s: "BTC", t: now - 30_000, side: "BUY", qty: 100, usd: 9_000_000, px: 90_000, id: 1 };
  const tg2 = fakeTelegram();
  await bot.notifySubscribers({ newWhales: [w], updated: [], latest: {}, allWhales1h: [w] }, now, tg2);
  assert.equal(tg2.sent().length, 0);
});

test("help, settings, /durum and the bot description no longer promise whale notifications", async () => {
  assert.doesNotMatch(fmt.HELP, /balina_ac|balina_kapat|\/esik|balina alım-satım bildirimleri/);
  assert.match(fmt.HELP, /Balina bildirimleri Telegram'da kapalıdır/);
  assert.ok(!fmt.BOT_COMMANDS.some((c) => c.command === "esik" || /balina_ac/.test(c.command)));
  const s = fmt.settingsText({ ...fmt.defaultSubscriber(1, "private"), whales: true });
  assert.match(s, /Balina bildirimleri: <b>KAPALI<\/b>/);
  assert.doesNotMatch(s, /Balina spam önleme/);

  const st = status.systemStatusMessage({
    now: Date.now(),
    sub: { ...fmt.defaultSubscriber(1, "private"), whales: true },
    bot: { ok: true, username: "EminAITrading2026Bot", error: null },
    webhook: null,
    expectedWebhookUrl: null,
    lastNotifyAt: null,
    futures: { lastRun: null, source: null, live: false, latest: {}, open: [], statsByTf: {}, prices: {} },
    whales: { lastRun: Date.now(), coverageFrom: Date.now() - 3600_000, lastHour: { count: 2, buys: 1, sells: 1, buyUsd: 1e6, sellUsd: 1e6 }, lastGapAt: null },
    bitvavo: null,
  });
  assert.match(st, /Balina takibi/, "whale tracking is still reported");
  assert.match(st, /Telegram balina bildirimleri: <b>KAPALI<\/b> \(takip ve analiz çalışıyor\)/);
  assert.doesNotMatch(st, /Balina bildirimlerin: <b>AÇIK/);

  await reset();
  const tg = fakeTelegram();
  await bot.ensureWebhook(Date.now(), tg);
  const desc = tg.calls.find((c) => c.method === "setMyDescription");
  assert.ok(desc);
  assert.doesNotMatch(desc.body.description, /balina/i);
});

test("dashboard still loads and analyses whale history", () => {
  const html = src("public/index.html");
  assert.match(html, /fetch\("\/api\/whales\?hours=24"/);
  assert.match(html, /whalePressure\(all,s,ms,now\)/);
  assert.match(html, /whaleSignal\(p,ok\?a:null\)/);
  assert.match(html, /Balina bildirimleri Telegram'a gönderilmez; balina takibi ve analizleri bu panelde görünmeye devam eder\./);
  // The whale API and the 5-minute collector are unchanged and still scheduled.
  assert.match(src("netlify/functions/whales.mts"), /path: "\/api\/whales"/);
  assert.match(src("netlify/functions/collect.mts"), /schedule: "\*\/5 \* \* \* \*"/);
  assert.match(src("netlify/functions/collect.mts"), /runCollector\(\)/);
});
