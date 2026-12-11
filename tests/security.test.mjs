// Security and /durum tests: chat authorization, stale updates, webhook secret, dashboard guard,
// and the /durum system status. Telegram, Binance and Bitvavo are mocked; Blobs runs locally.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobsServer } from "@netlify/blobs/server";

const OWNER = 424242;
const STRANGER = 999001;
const FAKE_TOKEN = "123456789:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz";
let server, dir, bot, fmt, tgLib, store, auth, statusFmt, webhookFn, futuresFn;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-sec-"));
  server = new BlobsServer({ directory: dir, token: "local", port: 0 });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(
    JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: "test-site", token: "local" }),
  ).toString("base64");
  process.env.TELEGRAM_CHAT_ID = String(OWNER);
  process.env.TELEGRAM_ALLOWED_CHAT_IDS = "";
  process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
  process.env.URL = "https://example.netlify.app";
  delete process.env.BITVAVO_API_KEY;
  delete process.env.BITVAVO_API_SECRET;
  delete process.env.PANEL_ALLOWED_EMAILS;
  bot = await import("../netlify/lib/telegram-bot.mts");
  fmt = await import("../netlify/lib/telegram-format.mts");
  tgLib = await import("../netlify/lib/telegram.mts");
  store = await import("../netlify/lib/store.mts");
  auth = await import("../netlify/lib/auth.mts");
  statusFmt = await import("../netlify/lib/status-format.mts");
  webhookFn = (await import("../netlify/functions/telegram.mts")).default;
  futuresFn = (await import("../netlify/functions/futures.mts")).default;
});

after(async () => {
  auth?.setPanelUserResolver(null);
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function reset() {
  const { blobs } = await store.store().list();
  await Promise.all(blobs.map((b) => store.store().delete(b.key)));
}

function fakeTelegram(webhookInfo = { url: "https://example.netlify.app/api/telegram/webhook", pending_update_count: 0 }) {
  const calls = [];
  const tg = async (method, body = {}) => {
    calls.push({ method, body });
    if (method === "getMe") return { username: "EminAITrading2026Bot" };
    if (method === "getWebhookInfo") return webhookInfo;
    if (method === "sendMessage") return { message_id: calls.length, chat: { id: body.chat_id } };
    return true;
  };
  tg.calls = calls;
  tg.edits = () => calls.filter((c) => c.method === "editMessageText");
  tg.sent = () => calls.filter((c) => c.method === "sendMessage");
  return tg;
}

// Binance Futures + spot mocked; any other host (real Telegram, Bitvavo, …) fails the test.
function mockNetwork() {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://localhost")) return real(url, init); // local Blobs server
    if (u.includes("/fapi/v1/klines") || u.includes("/api/v3/klines")) {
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
    throw new Error(`unexpected network call in test: ${new URL(u).host}`);
  };
  return () => (globalThis.fetch = real);
}

const msg = (chatId, text, extra = {}) => ({ message: { chat: { id: chatId, type: "private" }, text, date: Math.floor(Date.now() / 1000), ...extra } });

test("/durum is routed to the system status, not to a whale message", async () => {
  await reset();
  const restore = mockNetwork();
  try {
    const now = Date.now();
    // Recent whale + futures state so every section has data.
    await store.writeJSON(`whales/${store.dayKey(now)}`, [
      { s: "BTC", t: now - 60_000, side: "BUY", qty: 10, usd: 900_000, px: 90_000, id: 1 },
      { s: "ETH", t: now - 120_000, side: "SELL", qty: 300, usd: 600_000, px: 2_000, id: 2 },
    ]);
    await store.writeJSON("state", { ...store.emptyState(), lastRun: now - 2 * 60_000, coverageFrom: now - 5 * 3600_000 });
    await store.writeJSON("futures/signals", {
      records: [{ id: "x", symbol: "BTC", tf: "15m", dir: "LONG", status: "OPEN", entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106, time: now - 600_000 }],
      latest: {
        "BTC-15m": { state: "BEKLE", checkedAt: now - 60_000, reasons: ["Aynı yönde aktif LONG sinyali sürüyor"] },
        "ETH-1h": { state: "VERI_YOK", checkedAt: now - 60_000, reasons: ["eski veri"] },
        "SOL-1h": { state: "BEKLE", checkedAt: now - 60_000, reasons: ["Hacim ortalamanın altında"] },
      },
      lastCandle: {},
      lastRun: now - 3 * 60_000,
      trackingSince: now - 86_400_000,
      source: { name: "Binance Futures (www.binance.com)", ok: true, error: null, at: now - 3 * 60_000 },
    });
    const tg = fakeTelegram();
    await bot.handleUpdate(msg(OWNER, "/durum"), tg, now);
    const sent = tg.sent();
    assert.equal(sent.length, 1, "exactly one reply");
    const t = sent[0].body.text;
    assert.equal(sent[0].body.chat_id, OWNER);
    assert.doesNotMatch(t, /BALİNA (HAREKETLERİ|BİLDİRİMİ)/);
    assert.match(t, /SİSTEM DURUMU/);
    assert.match(t, /Bot bağlantısı[\s\S]*Telegram: ✅ bağlı \(@EminAITrading2026Bot\)/);
    assert.match(t, /Webhook: ✅ aktif · bekleyen komut 0/);
    assert.match(t, /Binance Futures taraması[\s\S]*Son tarama: .*3 dk önce ✅/);
    assert.match(t, /Kaynak: Binance Futures \(www\.binance\.com\) · ✅ sorunsuz/);
    for (const s of ["BTC", "ETH", "XRP", "SOL"]) assert.match(t, new RegExp(`<b>${s}</b> <code>`));
    assert.match(t, /15 dk: 🟢 LONG \(aktif\)/);
    assert.match(t, /1 saat: ⚠️ BEKLE \(veri eksik\)/);
    assert.match(t, /<b>15 dk<\/b>: BTC LONG/);
    assert.match(t, /<b>1 saat<\/b>: aktif sinyal yok/);
    assert.match(t, /Veri eksik: ETH/);
    assert.match(t, /Balina takibi[\s\S]*Son tarama: 2 dk önce ✅ aktif/);
    assert.match(t, /Son 1 saat: 2 büyük işlem · 🟢 1 alım \$900K \/ 🔴 1 satış \$600K/);
    assert.match(t, /Bitvavo bağlantısı[\s\S]*❌ API anahtarı tanımlı değil/);
    assert.match(t, /İşlem: <b>KAPALI<\/b> · Para çekme: <b>KAPALI<\/b>/);
    assert.match(t, /Otomatik işlem: <b>KAPALI<\/b>/);
    assert.ok(!tg.calls.some((c) => /order|withdraw/i.test(c.method)));
    // Mention form in groups works too.
    await bot.handleUpdate({ message: { chat: { id: OWNER, type: "group" }, text: "/durum@EminAITrading2026Bot", date: Math.floor(now / 1000) } }, tg, now);
    assert.match(tg.sent().at(-1).body.text, /SİSTEM DURUMU/);
  } finally {
    restore();
  }
});

test("/durum reports a stale scan and webhook errors", () => {
  const now = Date.now();
  const t = statusFmt.systemStatusMessage({
    now,
    sub: null,
    bot: { ok: false, username: null, error: "Token geçersiz" },
    webhook: { url: "https://example.netlify.app/api/telegram/webhook", pending_update_count: 7, last_error_date: Math.floor((now - 120_000) / 1000), last_error_message: "Wrong response from the webhook: 401 Unauthorized" },
    expectedWebhookUrl: "https://example.netlify.app/api/telegram/webhook",
    lastNotifyAt: null,
    futures: { lastRun: now - 40 * 60_000, source: { name: "x", ok: false, error: "fiyat BTC: HTTP 451" }, live: true, latest: {}, open: [], statsByTf: {}, prices: {} },
    whales: { lastRun: null, coverageFrom: null, lastHour: null, lastGapAt: null },
    bitvavo: { keyConfigured: true, secretConfigured: true, tradingEnabled: false, withdrawalsEnabled: false, check: { ok: true, checkedAt: now - 60_000, latencyMs: 120, error: null } },
  });
  assert.match(t, /Telegram: ❌ Token geçersiz/);
  assert.match(t, /bekleyen komut 7/);
  assert.match(t, /Son webhook hatası .*401 Unauthorized/);
  assert.match(t, /40 dk önce ⚠️ gecikmeli/);
  assert.match(t, /canlı okundu/);
  assert.match(t, /fiyat alınamadı/);
  assert.match(t, /Balina takibi<\/b>\nSon tarama: henüz yok ⚠️/);
  assert.match(t, /✅ Bağlı \(salt okuma\)/);
  assert.match(t, /Bildirim aboneliğin yok/);
});

test("unauthorized chats cannot run commands; groups get no reply", async () => {
  await reset();
  const tg = fakeTelegram();
  for (const cmd of ["/durum", "/start", "/sinyal", "/balina", "/bakiye"]) await bot.handleUpdate(msg(STRANGER, cmd), tg);
  const sent = tg.sent();
  assert.equal(sent.length, 5);
  assert.ok(sent.every((c) => c.body.chat_id === STRANGER && /özel kullanım/.test(c.body.text)));
  assert.equal(await bot.getSubscriber(STRANGER), null, "/start did not subscribe");
  const tg2 = fakeTelegram();
  await bot.handleUpdate({ message: { chat: { id: -100555, type: "supergroup" }, text: "/durum", date: Math.floor(Date.now() / 1000) } }, tg2);
  await bot.handleUpdate(msg(STRANGER, "merhaba"), tg2);
  assert.equal(tg2.sent().length, 0);
  // TELEGRAM_ALLOWED_CHAT_IDS grants access.
  process.env.TELEGRAM_ALLOWED_CHAT_IDS = String(STRANGER);
  try {
    await bot.handleUpdate(msg(STRANGER, "/yardim"), tg2);
    assert.match(tg2.sent().at(-1).body.text, /EMIN AI TRADING Bot/);
  } finally {
    process.env.TELEGRAM_ALLOWED_CHAT_IDS = "";
  }
});

test("queued old updates are ignored", async () => {
  await reset();
  const tg = fakeTelegram();
  const r = await bot.handleUpdate(msg(OWNER, "/durum", { date: Math.floor((Date.now() - 30 * 60_000) / 1000) }), tg);
  assert.deepEqual(r, { ignored: "old" });
  assert.equal(tg.sent().length, 0);
});

test("notifications reach the owner only; unauthorized subscribers get nothing; no whale alerts", async () => {
  await reset();
  await bot.saveSubscriber({ ...fmt.defaultSubscriber(STRANGER, "private"), whales: true });
  const now = Date.now();
  const whales = [{ s: "BTC", t: now, side: "BUY", qty: 10, usd: 900_000, px: 90_000, id: 9 }];
  // A new futures signal, so there is something to deliver.
  const rec = { id: "BTC-15m-sec", symbol: "BTC", tf: "15m", dir: "LONG", entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2, rr: [1, 2, 3], time: now - 30_000, validUntil: now + 4 * 3600_000, candleCloseTime: now - 60_001, status: "OPEN", hits: [false, false, false], stop: 98 };
  const tg = fakeTelegram();
  const r = await bot.notifySubscribers({ newWhales: whales, updated: [], latest: {}, allWhales1h: whales, futures: { events: [{ type: "NEW", rec }], records: [rec], latest: {}, prices: {} } }, now, tg);
  assert.equal(r.sent, 1);
  assert.equal(r.whaleMessages, 0);
  assert.equal(tg.sent()[0].body.chat_id, OWNER);
  assert.match(tg.sent()[0].body.text, /YENİ SİNYAL/);
  assert.doesNotMatch(tg.sent()[0].body.text, /BALİNA|🐋/);
});

test("webhook requires the secret token header", async () => {
  await reset();
  const real = globalThis.fetch;
  const telegramCalls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://localhost")) return real(url, init);
    if (u.startsWith("https://api.telegram.org/")) {
      telegramCalls.push(u.split("/").pop());
      return Response.json({ ok: true, result: true });
    }
    throw new Error("unexpected network call");
  };
  try {
    const body = JSON.stringify(msg(OWNER, "/yardim"));
    const call = (headers) => webhookFn(new Request("https://example.netlify.app/api/telegram/webhook", { method: "POST", headers, body }));
    assert.equal((await call({})).status, 403);
    assert.equal((await call({ "x-telegram-bot-api-secret-token": "wrong" })).status, 403);
    assert.equal(telegramCalls.length, 0, "nothing is processed without the secret");
    const ok = await call({ "x-telegram-bot-api-secret-token": tgLib.webhookSecret(FAKE_TOKEN) });
    assert.equal(ok.status, 200);
    assert.deepEqual(telegramCalls, ["sendMessage"]);
    const get = await webhookFn(new Request("https://example.netlify.app/api/telegram/webhook"));
    assert.equal(get.status, 405);
  } finally {
    globalThis.fetch = real;
  }
});

test("dashboard endpoints need a signed-in user with panel access", async () => {
  await reset();
  const restore = mockNetwork();
  try {
    auth.setPanelUserResolver(async () => null);
    let r = await webhookFn(new Request("https://example.netlify.app/api/telegram/status"));
    assert.equal(r.status, 401);
    r = await webhookFn(new Request("https://example.netlify.app/api/telegram/send", { method: "POST" }));
    assert.equal(r.status, 401);
    r = await futuresFn(new Request("https://example.netlify.app/api/futures"));
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("cache-control"), "private, no-store");

    // Signed in, but signup alone does not grant access.
    auth.setPanelUserResolver(async () => ({ id: "u1", email: "someone@example.com", roles: [] }));
    r = await futuresFn(new Request("https://example.netlify.app/api/futures"));
    assert.equal(r.status, 403);

    // Email allow-list grants access.
    process.env.PANEL_ALLOWED_EMAILS = "Someone@Example.com, other@example.com";
    r = await futuresFn(new Request("https://example.netlify.app/api/futures"));
    assert.equal(r.status, 200);
    delete process.env.PANEL_ALLOWED_EMAILS;

    // admin role grants access; responses are never cached by the CDN.
    auth.setPanelUserResolver(async () => ({ id: "u2", email: "owner@example.com", roles: ["admin"] }));
    r = await futuresFn(new Request("https://example.netlify.app/api/futures"));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "private, no-store");
    assert.equal(r.headers.get("netlify-cdn-cache-control"), null);
    const status = await (await webhookFn(new Request("https://example.netlify.app/api/telegram/status"))).json();
    assert.equal(status.tokenConfigured, true);
    assert.doesNotMatch(JSON.stringify(status), /TEST_TOKEN/, "token never leaves the server");
  } finally {
    auth.setPanelUserResolver(null);
    restore();
  }
});
