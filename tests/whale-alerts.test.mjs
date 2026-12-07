// Whale alert spam protection: verification, importance, per-coin cooldown and the end-to-end
// Telegram path (no duplicate order, one alert per coin per window). Offline: Telegram is faked and
// Netlify Blobs runs locally.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobsServer } from "@netlify/blobs/server";

const OWNER = 111222333;
let server;
let dir;
let wa;
let bot;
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
  delete process.env.TELEGRAM_ALLOWED_CHAT_IDS;
  delete process.env.WHALE_COOLDOWN_MIN;
  wa = await import("../netlify/lib/whale-alerts.mts");
  bot = await import("../netlify/lib/telegram-bot.mts");
  store = await import("../netlify/lib/store.mts");
});

after(async () => {
  await server.stop();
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
  tg.sent = () => calls.filter((c) => c.method === "sendMessage");
  return tg;
}

const btc = (t, extra = {}) => ({ s: "BTC", t, side: "BUY", qty: 10, usd: 900_000, px: 90_000, id: t, ...extra });

test("cooldown: WHALE_COOLDOWN_MIN default 60, clamped to 5–1440", () => {
  assert.equal(wa.whaleCooldownMs(), 60 * 60_000);
  process.env.WHALE_COOLDOWN_MIN = "2";
  assert.equal(wa.whaleCooldownMs(), 5 * 60_000);
  process.env.WHALE_COOLDOWN_MIN = "99999";
  assert.equal(wa.whaleCooldownMs(), 1440 * 60_000);
  process.env.WHALE_COOLDOWN_MIN = "abc";
  assert.equal(wa.whaleCooldownMs(), 60 * 60_000);
  delete process.env.WHALE_COOLDOWN_MIN;
});

test("severity: below threshold is not important; ORTA / YÜKSEK / KRİTİK", () => {
  assert.equal(wa.whaleSeverity("BTC", 499_999), null);
  assert.equal(wa.whaleSeverity("BTC", 500_000).label, "ORTA");
  assert.equal(wa.whaleSeverity("BTC", 1_000_000).label, "YÜKSEK");
  assert.equal(wa.whaleSeverity("BTC", 2_500_000).label, "KRİTİK");
  assert.equal(wa.whaleSeverity("DOGE", 9e9), null);
});

test("verification: only new, important, consistent and market-priced orders pass", () => {
  const now = 2_000_000_000_000;
  const refs = { BTC: [90_100], SOL: [150] };
  const sent = new Set(["BTC-" + (now - 1000) + "-BUY"]);
  const list = [
    btc(now - 60_000), // ok
    btc(now - 60_000), // same order twice in one batch
    btc(now - 1000), // already announced
    btc(now - 21 * 60_000), // too old
    btc(now + 5 * 60_000), // in the future
    btc(now - 30_000, { usd: 400_000, qty: 400_000 / 90_000 }), // below threshold
    btc(now - 40_000, { usd: 900_000, qty: 5 }), // qty × px ≠ usd
    btc(now - 50_000, { px: 50_000, qty: 18 }), // price far from the market
    btc(now - 55_000, { qty: NaN }), // incomplete
    { s: "DOGE", t: now, side: "BUY", qty: 1, usd: 1e7, px: 1e7 }, // unknown coin
  ];
  const r = wa.screenWhales(list, refs, sent, now);
  assert.equal(r.verified.length, 1);
  assert.deepEqual(r.rejected.map((x) => x.reason), [
    "tekrar",
    "tekrar",
    "eski",
    "zaman hatalı",
    "eşik altı",
    "hacim tutarsız",
    "fiyat piyasayla uyuşmuyor",
    "eksik veri",
    "geçersiz",
  ]);
});

test("applyCooldown: one alert per coin and chat per window; suppressed orders are carried, never sent late", () => {
  const map = {};
  const cd = 60 * 60_000;
  const t0 = 2_000_000_000_000;
  let r = wa.applyCooldown([btc(t0), { ...btc(t0 + 1), side: "SELL" }], 1, map, t0, cd);
  assert.equal(r.send.length, 2); // buys and sells of the same coin go out together, once
  r = wa.applyCooldown([btc(t0 + 10 * 60_000)], 1, map, t0 + 10 * 60_000, cd);
  assert.equal(r.send.length, 0);
  assert.equal(r.suppressed, 1);
  // Another chat has its own window.
  r = wa.applyCooldown([btc(t0 + 10 * 60_000)], 2, map, t0 + 10 * 60_000, cd);
  assert.equal(r.send.length, 1);
  // After the window the next order goes out and mentions the suppressed one.
  r = wa.applyCooldown([btc(t0 + 61 * 60_000)], 1, map, t0 + 61 * 60_000, cd);
  assert.equal(r.send.length, 1);
  assert.deepEqual(r.carried.BTC, { count: 1, usd: 900_000 });
  wa.pruneCooldowns(map, t0 + 200 * 60_000, cd);
  assert.deepEqual(Object.keys(map), []);
});

test("message: big buys and big sells shown apart with coin, volume, direction, time and importance", () => {
  const t = 2_000_000_000_000;
  const ev = wa.buildWhaleEvents([btc(t), { ...btc(t + 1), side: "SELL", usd: 3_000_000, qty: 3_000_000 / 90_000 }]);
  const text = wa.whaleEventMessage(ev, {}, 60 * 60_000);
  assert.match(text, /BALİNA BİLDİRİMİ/);
  assert.match(text, /<b>BTC\/USDT<\/b> · Önem derecesi: 🔴 <b>KRİTİK<\/b>/);
  assert.ok(text.indexOf("BÜYÜK ALIM") > 0 && text.indexOf("BÜYÜK SATIŞ") > text.indexOf("BÜYÜK ALIM"));
  assert.match(text, /Yön: <b>ALIM/);
  assert.match(text, /Yön: <b>SATIŞ/);
  assert.match(text, /Hacim: <b>\$900K<\/b> \(10 BTC\)/);
  assert.match(text, /Zaman: .*\(TSİ\)/);
  assert.match(text, /en erken 60 dakika sonra/);
});

test("notifySubscribers: same order never twice; same coin at most once per 60 minutes", async () => {
  await reset();
  const now = Date.now();
  const w1 = btc(now - 60_000);

  let tg = fakeTelegram();
  let r = await bot.notifySubscribers({ newWhales: [w1], updated: [], latest: {}, allWhales1h: [w1] }, now, tg);
  assert.equal(r.whaleMessages, 1);
  assert.equal(tg.sent().length, 1);

  // The collector reports the same order again → not sent.
  tg = fakeTelegram();
  r = await bot.notifySubscribers({ newWhales: [w1], updated: [], latest: {}, allWhales1h: [w1] }, now + 60_000, tg);
  assert.equal(tg.sent().length, 0);
  assert.ok(r.whaleRejected.some((x) => x.endsWith(":tekrar")));

  // A new BTC order 10 minutes later → inside the cooldown, counted but not sent.
  const t2 = now + 10 * 60_000;
  const w2 = btc(t2 - 30_000);
  tg = fakeTelegram();
  r = await bot.notifySubscribers({ newWhales: [w2], updated: [], latest: {}, allWhales1h: [w1, w2] }, t2, tg);
  assert.equal(tg.sent().length, 0);
  assert.equal(r.whaleSuppressed, 1);

  // A SOL order at the same time is a different coin → sent.
  const sol = { s: "SOL", t: t2 - 20_000, side: "SELL", qty: 1000, usd: 150_000, px: 150, id: 77 };
  tg = fakeTelegram();
  r = await bot.notifySubscribers({ newWhales: [sol], updated: [], latest: {}, allWhales1h: [sol] }, t2, tg);
  assert.equal(tg.sent().length, 1);
  assert.match(tg.sent()[0].body.text, /SOL\/USDT/);

  // 61 minutes after the first alert, a new BTC order goes out and mentions the suppressed one.
  const t3 = now + 61 * 60_000;
  const w3 = btc(t3 - 30_000);
  tg = fakeTelegram();
  r = await bot.notifySubscribers({ newWhales: [w3], updated: [], latest: {}, allWhales1h: [w3] }, t3, tg);
  assert.equal(tg.sent().length, 1);
  assert.match(tg.sent()[0].body.text, /Önceki bekleme süresinde 1 işlem daha görüldü/);
});
