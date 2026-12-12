// Telegram close catch-up: a stop / target / expiry whose close event never reached Telegram (the Telegram step
// of that run failed after the futures record was already saved as closed) is caught up by a later scheduled
// run as an EDIT of the card that was delivered. Never a new message, exactly once (also after retries and
// failed runs), only for cards Telegram confirmed, only for closes of the last 6 hours, and never for old
// signals whose delivery record was pruned (such as the 8 Dec SOL 1h SHORT). The push policy is unchanged.
// Telegram is faked; Netlify Blobs runs locally.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobsServer } from "@netlify/blobs/server";
import { newFuturesRecord } from "../public/js/futures.js";

const OWNER = 434343;
let server, dir, store, bot, tgLib;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-catchup-"));
  server = new BlobsServer({ directory: dir, token: "local", port: 0 });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: "test-site", token: "local" })).toString("base64");
  process.env.TELEGRAM_CHAT_ID = String(OWNER);
  delete process.env.TELEGRAM_ALLOWED_CHAT_IDS;
  process.env.TELEGRAM_BOT_TOKEN = "123456789:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz";
  store = await import("../netlify/lib/store.mts");
  bot = await import("../netlify/lib/telegram-bot.mts");
  tgLib = await import("../netlify/lib/telegram.mts");
});

after(async () => {
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function reset() {
  const s = store.store();
  const { blobs } = await s.list();
  await Promise.all(blobs.map((b) => s.delete(b.key)));
}

// Behaves like Telegram: editing a message to the text it already has is refused with "message is not modified".
function fakeTelegram(fail = {}) {
  const calls = [];
  const texts = new Map();
  let n = 0;
  const tg = async (method, body = {}) => {
    calls.push({ method, body });
    const f = fail[method]?.(body, calls);
    if (f) throw f;
    if (method === "getMe") return { username: "EminAITrading2026Bot" };
    if (method === "sendMessage") {
      const id = 7000 + ++n;
      texts.set(`${body.chat_id}:${id}`, body.text);
      return { message_id: id, chat: { id: body.chat_id } };
    }
    if (method === "editMessageText") {
      const k = `${body.chat_id}:${body.message_id}`;
      if (texts.get(k) === body.text) throw new tgLib.TelegramError("editMessageText", 400, "Bad Request: message is not modified");
      texts.set(k, body.text);
    }
    return true;
  };
  tg.sent = () => calls.filter((c) => c.method === "sendMessage");
  tg.edits = () => calls.filter((c) => c.method === "editMessageText");
  tg.texts = texts;
  return tg;
}

const T0 = Date.now();
const REC = (o = {}) => ({
  ...newFuturesRecord({ id: "BTC-15m-CU", symbol: "BTC", tf: "15m", dir: "LONG", entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2, riskPct: 2, rr: [1, 2, 3], time: T0 - 20_000, validUntil: T0 + 4 * 3600_000, candleCloseTime: T0 - 60_001 }),
  ...o,
});
const stopped = (rec, closedAt) => ({ ...rec, status: "SL", exit: rec.sl, closedAt, r: -1, pnlPct: -2 });
const out = (events, records) => ({ newWhales: [], updated: [], latest: {}, futures: { events, records: records ?? events.map((e) => e.rec), latest: {}, prices: {} } });

// Announces the signal (delivered to the owner) and returns the Telegram fake that holds its message.
async function announce(rec) {
  const tg = fakeTelegram();
  const r = await bot.notifySubscribers(out([{ type: "NEW", rec }]), T0, tg);
  assert.equal(r.sent, 1);
  return tg;
}

test("policy unchanged: new signals and edits only; catch-up window is 6 hours", () => {
  assert.deepEqual({ ...bot.PUSH_POLICY }, { newSignals: true, editUpdates: true, summaries: false, spotChanges: false, whales: false, systemStatus: false });
  assert.equal(bot.CLOSE_CATCHUP_MS, 6 * 3600_000);
});

test("lost close event: the next run edits the delivered card once; no new message; later runs do nothing", async () => {
  await reset();
  const rec = REC();
  const tg = await announce(rec);
  const closed = stopped(rec, T0 + 30 * 60_000);
  // The run that closed the record lost its Telegram step: the next run gets no SL event, only the records.
  const r2 = await bot.notifySubscribers(out([], [closed]), T0 + 35 * 60_000, tg);
  assert.deepEqual(r2.futuresCaughtUp, [`${rec.id}:SL`]);
  assert.equal(r2.edited, 1);
  assert.equal(r2.sent, 0);
  assert.equal(tg.sent().length, 1, "still only the original card");
  const edit = tg.edits()[0].body;
  assert.equal(edit.chat_id, OWNER);
  assert.equal(edit.message_id, 7001, "the message id stored at delivery");
  assert.match(edit.text, /SİNYAL · KAPANDI/);
  assert.match(edit.text, /STOP/);
  const state = await bot.readTgState();
  assert.ok(state.sentFutures.includes(`${rec.id}:SL`));
  assert.deepEqual(state.pendingEdits, {});
  // Following runs: nothing more is edited or sent.
  for (const at of [T0 + 40 * 60_000, T0 + 45 * 60_000, T0 + 2 * 3600_000]) {
    const r = await bot.notifySubscribers(out([], [closed]), at, tg);
    assert.deepEqual(r.futuresCaughtUp, []);
    assert.equal(r.edited, 0);
  }
  // The lost SL event turning up late is a duplicate: skipped.
  const late = await bot.notifySubscribers(out([{ type: "SL", rec: closed }]), T0 + 50 * 60_000, tg);
  assert.ok(late.futuresSkipped.includes(`${rec.id}:SL:tekrar`));
  assert.equal(tg.edits().length, 1);
  assert.equal(tg.sent().length, 1);
});

test("normal close event in the same run: one edit, the catch-up does not queue it again", async () => {
  await reset();
  const rec = REC({ id: "ETH-15m-CU", symbol: "ETH" });
  const tg = await announce(rec);
  const closed = { ...rec, status: "EXPIRED", exit: 101, closedAt: T0 + 3600_000, r: 0.5 };
  const r = await bot.notifySubscribers(out([{ type: "EXPIRED", rec: closed }]), T0 + 3600_000 + 30_000, tg);
  assert.deepEqual(r.futuresCaughtUp, []);
  assert.equal(r.edited, 1);
  const r2 = await bot.notifySubscribers(out([], [closed]), T0 + 3600_000 + 330_000, tg);
  assert.deepEqual(r2.futuresCaughtUp, []);
  assert.equal(tg.edits().length, 1);
  assert.equal(tg.sent().length, 1);
});

test("a deferred close event (another delivery held the lock) is not queued twice by the catch-up", async () => {
  await reset();
  const rec = REC({ id: "XRP-15m-CU", symbol: "XRP" });
  const tg = await announce(rec);
  const closed = stopped(rec, T0 + 20 * 60_000);
  // The deferred path stores the event in the queue (sentFutures + pendingEdits) without delivering.
  const held = await store.withLock("telegram-notify", 60_000, async () =>
    bot.notifySubscribers(out([{ type: "SL", rec: closed }]), T0 + 21 * 60_000, tg),
  );
  assert.equal(held.value.deferred, true);
  assert.equal(tg.edits().length, 0);
  const r = await bot.notifySubscribers(out([], [closed]), T0 + 25 * 60_000, tg);
  assert.deepEqual(r.futuresCaughtUp, [], "already queued by the normal path");
  assert.equal(r.edited, 1);
  assert.equal(tg.edits().length, 1);
});

test("a failing catch-up edit is retried, then applied once; never a new message", async () => {
  await reset();
  const rec = REC({ id: "SOL-15m-CU", symbol: "SOL" });
  const tg = await announce(rec);
  const closed = stopped(rec, T0 + 10 * 60_000);
  const down = fakeTelegram({ editMessageText: () => new tgLib.TelegramError("editMessageText", 502, "Bad Gateway") });
  down.texts = tg.texts;
  const r1 = await bot.notifySubscribers(out([], [closed]), T0 + 15 * 60_000, down);
  assert.deepEqual(r1.futuresCaughtUp, [`${rec.id}:SL`]);
  assert.equal(r1.edited, 0);
  assert.equal(r1.editFailed, 1);
  let state = await bot.readTgState();
  assert.ok(state.pendingEdits[rec.id], "kept for a retry");
  // Timeout on the retry (maybe applied): an edit is idempotent, so it is tried again.
  const timeout = fakeTelegram({ editMessageText: () => new tgLib.TelegramError("editMessageText", 0, "timeout") });
  await bot.notifySubscribers(out([], [closed]), T0 + 20 * 60_000, timeout);
  state = await bot.readTgState();
  assert.ok(state.pendingEdits[rec.id]);
  const r3 = await bot.notifySubscribers(out([], [closed]), T0 + 25 * 60_000, tg);
  assert.deepEqual(r3.futuresCaughtUp, [], "retried from the queue, not caught up again");
  assert.equal(r3.edited, 1);
  state = await bot.readTgState();
  assert.deepEqual(state.pendingEdits, {});
  await bot.notifySubscribers(out([], [closed]), T0 + 30 * 60_000, tg);
  assert.equal(tg.edits().length, 1);
  assert.equal(tg.sent().length + down.sent().length + timeout.sent().length, 1, "only the original card was ever sent");
});

test("run fails after editing but before saving: the next run repeats the same edit, Telegram reports no change", async () => {
  await reset();
  const rec = REC({ id: "XAU-15m-CU", symbol: "XAU" });
  const tg = await announce(rec);
  const closed = stopped(rec, T0 + 10 * 60_000);
  const s = store.store();
  const snapshot = {};
  for (const k of ["telegram/state", "telegram/messages"]) snapshot[k] = await s.get(k, { type: "json" });
  const r1 = await bot.notifySubscribers(out([], [closed]), T0 + 15 * 60_000, tg);
  assert.equal(r1.edited, 1);
  // Simulate a crash before anything of that run was saved: both Telegram blobs go back to the snapshot.
  for (const [k, v] of Object.entries(snapshot)) await s.setJSON(k, v);
  const r2 = await bot.notifySubscribers(out([], [closed]), T0 + 20 * 60_000, tg);
  assert.deepEqual(r2.futuresCaughtUp, [`${rec.id}:SL`]);
  assert.equal(r2.edited, 0, "same text: Telegram did not change the message again");
  assert.equal(r2.editFailed, 0);
  assert.equal(tg.sent().length, 1);
  const r3 = await bot.notifySubscribers(out([], [closed]), T0 + 25 * 60_000, tg);
  assert.deepEqual(r3.futuresCaughtUp, []);
  // Crash after the message record was saved (close already marked on the card): nothing is repeated.
  await s.setJSON("telegram/state", snapshot["telegram/state"]);
  const r4 = await bot.notifySubscribers(out([], [closed]), T0 + 30 * 60_000, tg);
  assert.deepEqual(r4.futuresCaughtUp, []);
  assert.equal(tg.edits().length, 2, "one real edit and one no-op repeat, no third attempt");
});

test("ignored: no delivered card, a card without a message id, a failed delivery, and closes older than 6 hours", async () => {
  await reset();
  const tg = fakeTelegram();
  const s = store.store();
  const base = REC({ id: "QQQ-15m-CU", symbol: "QQQ" });
  const recs = [
    stopped({ ...base, id: "QQQ-15m-NONE" }, T0 + 60_000), // never announced
    stopped({ ...base, id: "QQQ-15m-ZERO" }, T0 + 60_000), // message id unknown (0)
    stopped({ ...base, id: "QQQ-15m-FAIL" }, T0 + 60_000), // delivery failed for good
    stopped({ ...base, id: "QQQ-15m-OLD" }, T0 + 60_000 - bot.CLOSE_CATCHUP_MS - 1), // closed more than 6 h ago
    stopped({ ...base, id: "QQQ-15m-FUTURE" }, T0 + 60_000 + 5 * 60_000), // close time in the future (clock skew)
    { ...base, id: "QQQ-15m-OPEN" }, // still open
    { ...stopped({ ...base, id: "QQQ-15m-NOCLOSE" }, null) }, // no close time
  ];
  await s.setJSON("telegram/messages", {
    "QQQ-15m-ZERO": { at: T0, chats: { [OWNER]: 0 }, failed: {} },
    "QQQ-15m-FAIL": { at: T0, chats: {}, failed: { [OWNER]: { reason: "Telegram mesajı reddetti", at: T0 } } },
    "QQQ-15m-OLD": { at: T0, chats: { [OWNER]: 9001 }, failed: {} },
    "QQQ-15m-FUTURE": { at: T0, chats: { [OWNER]: 9002 }, failed: {} },
    "QQQ-15m-OPEN": { at: T0, chats: { [OWNER]: 9003 }, failed: {} },
    "QQQ-15m-NOCLOSE": { at: T0, chats: { [OWNER]: 9004 }, failed: {} },
  });
  const r = await bot.notifySubscribers(out([], recs), T0 + 60_000, tg);
  assert.deepEqual(r.futuresCaughtUp, []);
  assert.equal(tg.edits().length, 0);
  assert.equal(tg.sent().length, 0);
  // Inside the window by a minute: caught up.
  const inside = stopped({ ...base, id: "QQQ-15m-IN" }, T0 + 60_000 - bot.CLOSE_CATCHUP_MS + 60_000);
  const msgs = await s.get("telegram/messages", { type: "json" });
  await s.setJSON("telegram/messages", { ...msgs, "QQQ-15m-IN": { at: T0, chats: { [OWNER]: 9005 }, failed: {} } });
  const r2 = await bot.notifySubscribers(out([], [...recs, inside]), T0 + 60_000, tg);
  assert.deepEqual(r2.futuresCaughtUp, ["QQQ-15m-IN:SL"]);
  assert.deepEqual(tg.edits().map((e) => e.body.message_id), [9005]);
});

test("historical SOL 1h SHORT (8 Dec, delivery record pruned): never resent or edited", async () => {
  await reset();
  const tg = fakeTelegram();
  const sol = {
    ...newFuturesRecord({ id: "SOL-1h-1796742000000", symbol: "SOL", tf: "1h", dir: "SHORT", entry: 58.68, sl: 60.99, tp1: 56.37, tp2: 54.06, tp3: 51.75, risk: 2.31, riskPct: 3.94, rr: [1, 2, 3], time: Date.UTC(2026, 11, 8, 16, 0, 19), validUntil: Date.UTC(2026, 11, 9, 16, 0, 19), candleCloseTime: Date.UTC(2026, 11, 8, 15, 59, 59) }),
    status: "SL", exit: 60.99, closedAt: Date.UTC(2026, 11, 8, 18, 11, 59, 999), r: -1,
  };
  const s = store.store();
  await s.setJSON("telegram/state", { sentFutures: [`${sol.id}:NEW`], pendingNew: {}, pendingEdits: {} });
  const now = Date.UTC(2026, 11, 12, 17, 0);
  const r = await bot.notifySubscribers(out([], [sol]), now, tg);
  assert.deepEqual(r.futuresCaughtUp, []);
  assert.equal(tg.edits().length + tg.sent().length, 0);
  // Even if a stale message record were still there, the close is days old: left alone.
  await s.setJSON("telegram/messages", { [sol.id]: { at: now - 60_000, chats: { [OWNER]: 1234 }, failed: {} } });
  const r2 = await bot.notifySubscribers(out([], [sol]), now + 300_000, tg);
  assert.deepEqual(r2.futuresCaughtUp, []);
  assert.equal(tg.edits().length + tg.sent().length, 0);
  const state = await bot.readTgState();
  assert.ok(!state.sentFutures.includes(`${sol.id}:SL`), "the old record is not touched");
});

test("dashboard button does not run the catch-up (still only waiting new cards)", async () => {
  await reset();
  const rec = REC({ id: "SPY-15m-CU", symbol: "SPY" });
  const tg = await announce(rec);
  const closed = stopped(rec, T0 + 10 * 60_000);
  await store.store().setJSON("futures/signals", { records: [closed], latest: {}, lastCandle: {}, lastRun: T0, source: null, trackingSince: T0, ledger: [] });
  const r = await bot.sendPanelSignals(T0 + 15 * 60_000, tg);
  assert.equal(r.ok, true);
  assert.equal(r.sent, 0);
  assert.equal(r.edited, 0);
  assert.equal(tg.edits().length, 0);
});

test("catchUpCloseEdits is pure queueing: no network, only pendingEdits and the handled key", () => {
  const state = { sentFutures: [], pendingNew: {}, pendingEdits: {} };
  const rec = stopped(REC({ id: "BTC-1h-PURE", tf: "1h" }), T0);
  const caught = bot.catchUpCloseEdits(state, { [rec.id]: { at: T0, chats: { 1: 55 } } }, [rec], T0 + 60_000);
  assert.deepEqual(caught, [`${rec.id}:SL`]);
  assert.deepEqual(Object.keys(state.pendingEdits), [rec.id]);
  assert.deepEqual(state.sentFutures, [`${rec.id}:SL`]);
  assert.deepEqual(bot.catchUpCloseEdits(state, { [rec.id]: { at: T0, chats: { 1: 55 } } }, [rec], T0 + 120_000), [], "same state: not queued twice");
  const src = bot.catchUpCloseEdits.toString();
  assert.ok(!/sendMessage|editMessageText|fetch\(/.test(src));
});
