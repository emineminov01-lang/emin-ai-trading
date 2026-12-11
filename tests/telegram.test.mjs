// Telegram bot tests. Telegram is replaced by an in-memory client and Netlify Blobs by the
// local Blobs server, so no real token, chat or network access is needed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobsServer } from "@netlify/blobs/server";

const PANEL_GAP = 2 * 60 * 1000 + 1;
const OWNER = 111222333;
const FAKE_TOKEN = "123456789:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz";
let server;
let dir;
let bot;
let fmt;
let tgLib;
let store;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-"));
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
  process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
  process.env.URL = "https://example.netlify.app";
  bot = await import("../netlify/lib/telegram-bot.mts");
  fmt = await import("../netlify/lib/telegram-format.mts");
  tgLib = await import("../netlify/lib/telegram.mts");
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

function fakeTelegram({ fail = {} } = {}) {
  const calls = [];
  const tg = async (method, body = {}) => {
    calls.push({ method, body });
    if (fail[method]) throw fail[method](body);
    if (method === "getMe") return { username: "EminAITrading2026Bot" };
    if (method === "sendMessage") return { message_id: calls.length, chat: { id: body.chat_id } };
    return true;
  };
  tg.calls = calls;
  tg.edits = () => calls.filter((c) => c.method === "editMessageText");
  tg.sent = () => calls.filter((c) => c.method === "sendMessage");
  return tg;
}

const analysis = (direction, openTime, entry = 100) => ({
  direction,
  entry,
  candleOpenTime: openTime,
  candleCloseTime: openTime + 899_999,
  e50: 101,
  e200: 99,
  rsi: 55.2,
  macd: { line: 1, signal: 0.5 },
  atr: 1.2,
  volOK: true,
  takerBuyRatio: 0.55,
  levels: direction === "BEKLE" ? null : { sl: 98, tp1: 102, tp2: 104, risk: 2 },
});

// Synthetic Binance klines so on-demand commands run without network access.
function mockBinance() {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/api/v3/klines") || u.includes("/fapi/v1/klines")) {
      const interval = new URL(u).searchParams.get("interval") === "1h" ? 3600_000 : 900_000;
      const end = Math.floor(Date.now() / interval) * interval;
      const rows = [];
      for (let i = 1000; i >= 0; i--) {
        const t = end - i * interval;
        const p = 100 + Math.sin(i / 15) * 5 + (1000 - i) * 0.01;
        rows.push([t, p, p + 1, p - 1, p + 0.2, 10 + (i % 7), t + interval - 1, 1000, 50, 5, 500]);
      }
      return Response.json(rows);
    }
    if (u.includes("/fapi/v1/ticker/price")) return Response.json({ symbol: new URL(u).searchParams.get("symbol"), price: "100.2", time: Date.now() - 1000 });
    if (u.includes("/api/v3/ticker/24hr")) return Response.json([{ symbol: "BTCUSDT", lastPrice: "100", priceChangePercent: "1.5", quoteVolume: "1" }]);
    if (u.includes("api.telegram.org")) throw new Error("real Telegram must not be called in tests");
    return real(url, init);
  };
  return () => (globalThis.fetch = real);
}

test("parseCommand handles bot mentions and arguments", () => {
  assert.deepEqual(fmt.parseCommand("/sinyal 15m"), { cmd: "sinyal", args: ["15m"] });
  assert.deepEqual(fmt.parseCommand("/BTC@EminAITrading2026Bot"), { cmd: "btc", args: [] });
  assert.equal(fmt.parseCommand("/btc@OtherBot"), null);
  assert.equal(fmt.parseCommand("merhaba"), null);
  assert.equal(fmt.parseTf("1saat"), "1h");
  assert.equal(fmt.parseTf("15"), "15m");
  assert.equal(fmt.parseUsd("1.5m"), 1_500_000);
  assert.equal(fmt.parseUsd("750k"), 750_000);
  assert.equal(fmt.parseUsd("abc"), null);
});

test("messages escape HTML and show levels only for LONG/SHORT", () => {
  const long = fmt.signalBlock("BTC", "15m", analysis("LONG", 0));
  assert.match(long, /Stop: 98\.000/);
  const wait = fmt.signalBlock("BTC", "1h", analysis("BEKLE", 0));
  assert.doesNotMatch(wait, /Stop:/);
  assert.match(wait, /işlem seviyesi yok/);
  assert.equal(fmt.esc("<b>&"), "&lt;b&gt;&amp;");
});

test("webhook secret verification", () => {
  const s = tgLib.webhookSecret(FAKE_TOKEN);
  assert.ok(!s.includes(FAKE_TOKEN.split(":")[1]));
  assert.equal(tgLib.verifyWebhookSecret(FAKE_TOKEN, s), true);
  assert.equal(tgLib.verifyWebhookSecret(FAKE_TOKEN, s.slice(1) + "x"), false);
  assert.equal(tgLib.verifyWebhookSecret(FAKE_TOKEN, null), false);
});

test("Telegram network errors never expose the token", async () => {
  const tg = tgLib.createTelegram(FAKE_TOKEN, async () => {
    throw new Error(`connect failed https://api.telegram.org/bot${FAKE_TOKEN}/getMe`);
  });
  await assert.rejects(tg("getMe"), (e) => !String(e.message).includes(FAKE_TOKEN));
});

test("owner chat (TELEGRAM_CHAT_ID) is subscribed by default", async () => {
  await reset();
  const subs = await bot.listSubscribers();
  assert.equal(subs.length, 1);
  assert.equal(subs[0].chatId, OWNER);
  assert.ok(subs[0].signals);
  // Whale Telegram notifications are switched off (PR #23): not even the owner gets them by default.
  assert.equal(subs[0].whales, false);
});

test("spot LONG/SHORT/BEKLE changes are tracked but never pushed (only new signals go to Telegram)", async () => {
  await reset();
  const tg = fakeTelegram();
  const t0 = 1_700_000_100_000 - (1_700_000_100_000 % 900_000);
  const now = t0 + 1_800_000;
  const latest = { "BTC-15m": analysis("BEKLE", t0), "ETH-15m": analysis("LONG", t0) };
  let r = await bot.notifySubscribers({ newWhales: [], updated: ["BTC-15m", "ETH-15m"], latest }, now, tg);
  assert.equal(r.sent, 0, "first observation only sets the baseline");
  const t1 = t0 + 900_000;
  const latest2 = { "BTC-15m": analysis("LONG", t1), "ETH-15m": analysis("LONG", t1) };
  r = await bot.notifySubscribers({ newWhales: [], updated: ["BTC-15m", "ETH-15m"], latest: latest2 }, now, tg);
  assert.equal(r.pushPolicy.spotChanges, false);
  assert.equal(r.sent, 0);
  assert.equal(tg.sent().length, 0, "no spot change message is pushed");
});

test("whale buy/sell orders are never pushed to Telegram (PR #23)", async () => {
  await reset();
  const tg = fakeTelegram();
  const now = Date.now();
  const whales = [
    { s: "BTC", t: now - 60_000, side: "BUY", qty: 10, usd: 900_000, px: 90_000, id: 1 },
    { s: "SOL", t: now - 120_000, side: "SELL", qty: 1000, usd: 150_000, px: 150, id: 2 },
    { s: "ETH", t: now - 3600_000, side: "BUY", qty: 100, usd: 300_000, px: 3000, id: 3 },
  ];
  // Even a chat whose stored setting still says whales: true (from before the switch-off).
  await bot.saveSubscriber({ ...fmt.defaultSubscriber(OWNER, "private"), whales: true });
  const r = await bot.notifySubscribers({ newWhales: whales, updated: [], latest: {}, allWhales1h: whales }, now, tg);
  assert.equal(r.whaleTelegram, "disabled");
  assert.equal(r.whaleAlerts, 0);
  assert.equal(r.whaleMessages, 0);
  assert.equal(tg.sent().length, 0);
});

test("hourly summary is never pushed to Telegram", async () => {
  await reset();
  const tg = fakeTelegram();
  const h = 1_700_000_000_000 - (1_700_000_000_000 % 3600_000);
  const latest = Object.fromEntries(["BTC", "ETH", "XRP", "SOL"].flatMap((s) => [[`${s}-1h`, analysis("BEKLE", h)], [`${s}-15m`, analysis("LONG", h)]]));
  const r = await bot.notifySubscribers({ newWhales: [], updated: Object.keys(latest), latest, allWhales1h: [] }, h + 4000_000, tg);
  assert.equal(r.summary, false);
  assert.equal(r.pushPolicy.summaries, false);
  assert.equal(tg.sent().length, 0);
});

test("blocked chats are removed; owner /stop disables alerts instead", async () => {
  await reset();
  await bot.saveSubscriber(fmt.defaultSubscriber(555, "private"));
  // A new futures signal goes to every subscriber.
  const now = Date.now();
  const rec = { id: "BTC-15m-1", symbol: "BTC", tf: "15m", dir: "LONG", entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2, rr: [1, 2, 3], time: now - 30_000, validUntil: now + 4 * 3600_000, candleCloseTime: now - 60_001, status: "OPEN", hits: [false, false, false], stop: 98 };
  const tg = fakeTelegram();
  const tgWrap = async (m, b) => {
    if (m === "sendMessage" && b.chat_id === 555) throw new tgLib.TelegramError("sendMessage", 403, "blocked");
    return tg(m, b);
  };
  const r = await bot.notifySubscribers({ newWhales: [], updated: [], latest: {}, futures: { events: [{ type: "NEW", rec }], records: [rec], latest: {}, prices: {} } }, now, tgWrap);
  assert.equal(r.removed, 1);
  assert.equal(r.sent, 1);
  assert.equal(await bot.getSubscriber(555), null);

  const tg2 = fakeTelegram();
  await bot.handleUpdate({ message: { chat: { id: OWNER, type: "private" }, text: "/stop" } }, tg2);
  const owner = await bot.getSubscriber(OWNER);
  assert.equal(owner.signals, false);
  assert.equal(owner.whales, false);
  await bot.handleUpdate({ message: { chat: { id: OWNER, type: "private" }, text: "/start" } }, tg2);
  assert.equal((await bot.getSubscriber(OWNER)).signals, true);
});

test("commands: /start, /zaman, /esik, /durum, /sinyal, /btc", async () => {
  await reset();
  const restore = mockBinance();
  try {
    const tg = fakeTelegram();
    const send = (text) => bot.handleUpdate({ message: { chat: { id: 777, type: "private" }, text } }, tg);
    await send("/zaman 1h");
    assert.match(tg.sent().at(-1).body.text, /Önce \/start/);
    await send("/start");
    assert.ok(await bot.getSubscriber(777));
    await send("/zaman 1h");
    assert.deepEqual((await bot.getSubscriber(777)).tfs, ["1h"]);
    // Whale notifications are off on Telegram, so the personal whale minimum is not used.
    await send("/esik 2m");
    assert.equal((await bot.getSubscriber(777)).minWhaleUsd, null);
    assert.match(tg.sent().at(-1).body.text, /Balina bildirimleri <b>KAPALI<\/b>/);
    await send("/durum");
    assert.match(tg.sent().at(-1).body.text, /Otomatik işlem: <b>KAPALI<\/b>/);
    await send("/spot");
    const sig = tg.sent().at(-1).body.text;
    assert.match(sig, /SPOT GÖSTERGE ÖZETİ/);
    assert.match(sig, /15 dk/);
    assert.match(sig, /1 saat/);
    for (const s of ["BTC", "ETH", "XRP", "SOL"]) assert.match(sig, new RegExp(`<b>${s}</b> (LONG|SHORT|BEKLE)`));
    // /sinyal shows the futures signals: one message for 15 dakika, one for 1 saat.
    const before = tg.sent().length;
    await send("/sinyal");
    const fut = tg.sent().slice(before).map((c) => c.body.text);
    assert.equal(fut.length, 2);
    assert.match(fut[0], /VADELİ SİNYALLER[\s\S]*Zaman dilimi: 15 dakika/);
    assert.match(fut[1], /VADELİ SİNYALLER[\s\S]*Zaman dilimi: 1 saat/);
    for (const s of ["BTC", "ETH", "XRP", "SOL"]) for (const t of fut) assert.match(t, new RegExp(`(${s} BEKLE|— ${s}/USDT)`));
    await send("/sinyal15");
    assert.match(tg.sent().at(-1).body.text, /Zaman dilimi: 15 dakika/);
    await send("/btc");
    const coin = tg.sent().at(-1).body.text;
    assert.match(coin, /BTC\/USDT ANALİZ — Binance Vadeli/);
    assert.match(coin, /15 dakika[\s\S]*1 saat/);
    assert.match(coin, /Balina/);
    assert.ok(tg.sent().every((c) => c.body.parse_mode === "HTML"));
  } finally {
    restore();
  }
});

test("panel send: only waiting confirmed new-signal cards go to TELEGRAM_CHAT_ID; nothing else, with a cooldown", async () => {
  await reset();
  const restore = mockBinance();
  try {
    const tg = fakeTelegram();
    const now = Date.now();
    // Nothing waiting → no message at all (no overview, report or status).
    const r1 = await bot.sendPanelSignals(now, tg);
    assert.equal(r1.ok, true);
    assert.equal(r1.sent, 0);
    assert.match(r1.message, /hiçbir mesaj gönderilmedi/);
    assert.equal(tg.sent().length, 0);
    const r2 = await bot.sendPanelSignals(now + 10_000, tg);
    assert.equal(r2.ok, false);
    assert.equal(r2.status, 429);
    // A new signal whose delivery failed (Telegram 502) waits; the button delivers exactly that card.
    const rec = { id: "BTC-15m-p", symbol: "BTC", tf: "15m", dir: "LONG", entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2, rr: [1, 2, 3], time: now - 30_000, validUntil: now + 4 * 3600_000, candleCloseTime: now - 60_001, status: "OPEN", hits: [false, false, false], stop: 98 };
    const down = async (m, b) => {
      if (m === "sendMessage") throw new tgLib.TelegramError("sendMessage", 502, "Bad Gateway");
      return tg(m, b);
    };
    const n = await bot.notifySubscribers({ newWhales: [], updated: [], latest: {}, futures: { events: [{ type: "NEW", rec }], records: [rec], latest: {}, prices: {} } }, now, down);
    assert.equal(n.sent, 0);
    assert.equal(n.pendingNew, 1);
    const r3 = await bot.sendPanelSignals(now + PANEL_GAP, tg);
    assert.equal(r3.ok, true);
    assert.equal(r3.sent, 1);
    assert.equal(tg.sent().length, 1);
    assert.equal(tg.sent()[0].body.chat_id, OWNER);
    assert.match(tg.sent()[0].body.text, /YENİ SİNYAL/);
    // Pressed again later: the card is already delivered → nothing is sent.
    const r4 = await bot.sendPanelSignals(now + 2 * PANEL_GAP, tg);
    assert.equal(r4.sent, 0);
    assert.equal(tg.sent().length, 1);
  } finally {
    restore();
  }
});

test("invalid token is reported and blocks webhook registration", async () => {
  await reset();
  const tg = fakeTelegram({ fail: { getMe: () => new tgLib.TelegramError("getMe", 404, "Not Found") } });
  const check = await bot.checkBot(Date.now(), tg);
  assert.equal(check.ok, false);
  assert.equal(check.error, "Token geçersiz");
  const w = await bot.ensureWebhook(Date.now(), tg);
  assert.equal(w.skipped, "invalid token");
  assert.ok(!tg.calls.some((c) => c.method === "setWebhook"));
});

test("long messages are split on line boundaries under the Telegram limit", async () => {
  const text = Array.from({ length: 300 }, (_, i) => `<b>satır ${i}</b> ${"x".repeat(20)}`).join("\n");
  const parts = tgLib.splitMessage(text);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= tgLib.MAX_MESSAGE_CHARS));
  assert.equal(parts.join("\n"), text);
  const tg = fakeTelegram();
  await tgLib.sendMessage(tg, 1, text);
  assert.equal(tg.sent().length, parts.length);
});

test("valid token registers the webhook with a secret", async () => {
  await reset();
  const tg = fakeTelegram();
  const w = await bot.ensureWebhook(Date.now(), tg);
  assert.equal(w.registered, "https://example.netlify.app/api/telegram/webhook");
  const set = tg.calls.find((c) => c.method === "setWebhook");
  assert.equal(set.body.secret_token, tgLib.webhookSecret(FAKE_TOKEN));
  assert.ok(tg.calls.some((c) => c.method === "setMyCommands"));
});
