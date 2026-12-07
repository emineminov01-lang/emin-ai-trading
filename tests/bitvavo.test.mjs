// Bitvavo read-only integration tests. Bitvavo is replaced by a fake fetch and Netlify Blobs by the
// local Blobs server, so no real credentials or network access are needed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobsServer } from "@netlify/blobs/server";

const OWNER = 555666777;
const KEY = "a".repeat(64);
const SECRET = "b".repeat(128);
let server, dir, bv, svc, bot, store;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-bv-"));
  server = new BlobsServer({ directory: dir, token: "local", port: 0 });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(
    JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: "test-site", token: "local" }),
  ).toString("base64");
  process.env.TELEGRAM_CHAT_ID = String(OWNER);
  // Extra chats the tests talk to; every other chat is unauthorized.
  process.env.TELEGRAM_ALLOWED_CHAT_IDS = "777,5,42,555";
  process.env.TELEGRAM_BOT_TOKEN = "123456789:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz";
  process.env.BITVAVO_API_KEY = KEY;
  process.env.BITVAVO_API_SECRET = SECRET;
  bv = await import("../netlify/lib/bitvavo.mts");
  svc = await import("../netlify/lib/bitvavo-service.mts");
  bot = await import("../netlify/lib/telegram-bot.mts");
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

function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const { status = 200, body } = handler(String(url), init);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  f.calls = calls;
  return f;
}

const BALANCE = [
  { symbol: "EUR", available: "150.50", inOrder: "0" },
  { symbol: "BTC", available: "0.01", inOrder: "0.005" },
  { symbol: "XRP", available: "0", inOrder: "0" },
];

test("signs requests exactly as Bitvavo specifies", () => {
  const ts = "1700000000000";
  const expected = createHmac("sha256", SECRET).update(ts + "GET" + "/v2/balance").digest("hex");
  assert.equal(bv.signRequest(SECRET, ts, "GET", "/balance"), expected);
});

test("read-only client sends a signed GET with the required headers", async () => {
  const f = fakeFetch(() => ({ body: BALANCE }));
  const client = bv.createBitvavo({ key: KEY, secret: SECRET }, f);
  const rows = await bv.readBalance(client);
  assert.equal(rows.length, 3);
  assert.equal(rows[1].inOrder, 0.005);
  const [{ url, init }] = f.calls;
  assert.equal(url, "https://api.bitvavo.com/v2/balance");
  assert.equal(init.method, "GET");
  assert.equal(init.body, undefined);
  const h = init.headers;
  assert.equal(h["Bitvavo-Access-Key"], KEY);
  assert.equal(h["Bitvavo-Access-Signature"], bv.signRequest(SECRET, h["Bitvavo-Access-Timestamp"], "GET", "/balance"));
  assert.ok(!JSON.stringify(init).includes(SECRET), "secret must never be sent");
});

test("trading, cancel and withdrawal endpoints are refused before any request", async () => {
  const f = fakeFetch(() => ({ body: {} }));
  const client = bv.createBitvavo({ key: KEY, secret: SECRET }, f);
  for (const path of ["/order", "/orders", "/ordersOpen", "/withdrawal", "/deposit", "/balance?x=1", "/../order"]) {
    await assert.rejects(client(path), /not allowed/);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(bv.TRADING_ENABLED, false);
  assert.equal(bv.WITHDRAWALS_ENABLED, false);
  assert.deepEqual([...bv.READ_ONLY_ENDPOINTS].sort(), ["/account", "/balance"]);
});

test("maps Bitvavo auth errors to Turkish messages without leaking credentials", async () => {
  const f = fakeFetch(() => ({ status: 403, body: { errorCode: 306, error: "No active API key found." } }));
  const client = bv.createBitvavo({ key: KEY, secret: SECRET }, f);
  const err = await client("/balance").catch((e) => e);
  assert.ok(err instanceof bv.BitvavoError);
  assert.equal(err.code, 306);
  assert.match(err.messageTR, /onay e-postası/);
  assert.ok(!err.message.includes(KEY) && !err.messageTR.includes(KEY));
});

test("balance test stores only success and counts, never amounts", async () => {
  await reset();
  const f = fakeFetch(() => ({ body: BALANCE }));
  const client = bv.createBitvavo({ key: KEY, secret: SECRET }, f);
  const st = await svc.publicBitvavoStatus(1_000_000, client);
  assert.equal(st.check.ok, true);
  assert.equal(st.check.assetCount, 3);
  assert.equal(st.check.nonZeroCount, 2);
  assert.equal(st.tradingEnabled, false);
  assert.equal(st.withdrawalsEnabled, false);
  const raw = JSON.stringify(st);
  assert.ok(!raw.includes("150.5") && !raw.includes("0.005"), "amounts must not be public");
  assert.ok(!raw.includes(KEY) && !raw.includes(SECRET));

  // Cached within 5 minutes; manual test has a 20 s cooldown.
  await svc.publicBitvavoStatus(1_060_000, client);
  assert.equal(f.calls.length, 1);
  assert.equal((await svc.manualBalanceTest(1_010_000, client)).cached, true);
  assert.equal((await svc.manualBalanceTest(1_100_000, client)).cached, false);
  assert.equal(f.calls.length, 2);
});

test("balance test reports a failure clearly", async () => {
  await reset();
  const f = fakeFetch(() => ({ status: 403, body: { errorCode: 307, error: "IP not allowed" } }));
  const st = await svc.publicBitvavoStatus(2_000_000, bv.createBitvavo({ key: KEY, secret: SECRET }, f));
  assert.equal(st.check.ok, false);
  assert.equal(st.check.errorCode, 307);
  assert.match(st.check.error, /IP/);
});

test("balance message lists holdings with EUR estimate", async () => {
  await reset();
  const f = fakeFetch((url) =>
    url.endsWith("/ticker/price") ? { body: [{ market: "BTC-EUR", price: "80000" }, { market: "ETH-EUR", price: "3000" }] } : { body: BALANCE },
  );
  const msg = await svc.balanceMessage(3_000_000, bv.createBitvavo({ key: KEY, secret: SECRET }, f), f);
  assert.match(msg, /BITVAVO BAKİYESİ/);
  assert.match(msg, /<b>BTC<\/b>: 0\.015 \(kullanılabilir 0\.01 · emirde 0\.005\) ≈ €1,200\.00/);
  assert.match(msg, /<b>EUR<\/b>: 150\.5 ≈ €150\.50/);
  assert.ok(!msg.includes("XRP"), "zero balances are hidden");
  assert.match(msg, /Tahmini toplam: <b>€1,350\.50<\/b>/);
  assert.match(msg, /alım-satım ve para çekme KAPALI/);
});

function fakeTelegram() {
  const calls = [];
  const tg = async (method, body = {}) => {
    calls.push({ method, body });
    return true;
  };
  tg.sent = () => calls.filter((c) => c.method === "sendMessage");
  return tg;
}

test("/bakiye is refused outside the owner chat", async () => {
  await reset();
  const tg = fakeTelegram();
  await bot.handleUpdate({ message: { chat: { id: 42, type: "private" }, text: "/bakiye" } }, tg);
  const [m] = tg.sent();
  assert.equal(m.body.chat_id, 42);
  assert.match(m.body.text, /yalnızca bot sahibinin/);
  assert.equal(await svc.lastCheck(), null, "no Bitvavo call for other chats");
});
