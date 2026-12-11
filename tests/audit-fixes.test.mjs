// Post-audit fixes: Telegram delivery with safe retry and no duplicates, whale backups of every day in a separate
// store, concurrency-safe writes and global limits, independent math verification, Vision AI on the same futures
// candle, correct 15m / 1h / 4h labels, real net risk/reward, membership plans on the real endpoints and honest
// (negative) performance. Binance, Telegram and Gemini are faked; Netlify Blobs runs locally.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobsServer } from "@netlify/blobs/server";
import { analyzeCandles, parseKlines } from "../public/js/engine.js";
import { evaluateFutures, newFuturesRecord, realRiskReward } from "../public/js/futures.js";
import { assessSignal, calibrationTable, checkLabel, visionMatch } from "../public/js/signal-quality.js";
import { implementationCheck, markPriceCheck, verifyMath } from "../public/js/verify.js";

const OWNER = 424242;
const OTHER = 515151;
let server, dir, store, bot, tgLib, card, wd, auth, mem, fut, vis, sv;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-audit-"));
  server = new BlobsServer({ directory: dir, token: "local", port: 0 });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: "test-site", token: "local" })).toString("base64");
  process.env.TELEGRAM_CHAT_ID = String(OWNER);
  process.env.TELEGRAM_ALLOWED_CHAT_IDS = String(OTHER);
  process.env.TELEGRAM_BOT_TOKEN = "123456789:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz";
  delete process.env.PANEL_ALLOWED_EMAILS;
  store = await import("../netlify/lib/store.mts");
  bot = await import("../netlify/lib/telegram-bot.mts");
  tgLib = await import("../netlify/lib/telegram.mts");
  card = await import("../netlify/lib/signal-card.mts");
  wd = await import("../netlify/lib/whale-data.mts");
  auth = await import("../netlify/lib/auth.mts");
  mem = await import("../netlify/lib/membership.mts");
  fut = await import("../netlify/lib/futures.mts");
  vis = await import("../netlify/lib/chart-vision.mts");
  sv = await import("../netlify/lib/signal-vision.mts");
});

after(async () => {
  auth?.setPanelUserResolver(null);
  vis?.setVisionGenerator(null);
  mem?.setAdminApi(null);
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function reset() {
  for (const s of [store.store(), wd.backupStore()]) {
    const { blobs } = await s.list();
    await Promise.all(blobs.map((b) => s.delete(b.key)));
  }
  auth.resetRateLimits();
}

function fakeTelegram(fail = {}) {
  const calls = [];
  let n = 0;
  const tg = async (method, body = {}) => {
    calls.push({ method, body });
    const f = fail[method]?.(body, calls);
    if (f) throw f;
    if (method === "getMe") return { username: "EminAITrading2026Bot" };
    if (method === "sendMessage") return { message_id: 5000 + ++n, chat: { id: body.chat_id } };
    return true;
  };
  tg.sent = () => calls.filter((c) => c.method === "sendMessage");
  tg.edits = () => calls.filter((c) => c.method === "editMessageText");
  return tg;
}

const REC = (o = {}) => {
  const now = Date.now();
  return { ...newFuturesRecord({ id: "BTC-15m-A", symbol: "BTC", tf: "15m", dir: "LONG", entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2, riskPct: 2, rr: [1, 2, 3], time: now - 20_000, validUntil: now + 4 * 3600_000, candleCloseTime: now - 60_001 }), ...o };
};
const out = (events, records) => ({ newWhales: [], updated: [], latest: {}, futures: { events, records: records ?? events.map((e) => e.rec), latest: {}, prices: {} } });

// ---------------------------------------------------------------------------
// 1 + 8. Telegram delivery
// ---------------------------------------------------------------------------

test("Telegram: a failed send is NOT marked sent; it is retried and delivered exactly once per chat", async () => {
  await reset();
  const rec = REC();
  const now = Date.now();
  // Chat OTHER fails with 502 (Telegram did not take it), the owner gets the card.
  const down = fakeTelegram({ sendMessage: (b) => (b.chat_id === OTHER ? new tgLib.TelegramError("sendMessage", 502, "Bad Gateway") : null) });
  await bot.saveSubscriber({ chatId: OTHER, chatType: "private", tfs: ["15m", "1h"], signals: true, whales: false, minWhaleUsd: null, summary: false, subscribedAt: now });
  const r1 = await bot.notifySubscribers(out([{ type: "NEW", rec }]), now, down);
  assert.equal(r1.sent, 1);
  assert.equal(r1.failed, 1);
  assert.equal(r1.pendingNew, 1, "waits for a retry");
  let state = await bot.readTgState();
  assert.ok(!state.sentFutures.includes(`${rec.id}:NEW`), "not marked as sent while a chat is missing it");
  // Next run (no new events): only the missing chat gets the card; the owner is NOT sent a duplicate.
  const up = fakeTelegram();
  const r2 = await bot.notifySubscribers(out([], [rec]), now + 60_000, up);
  assert.equal(r2.sent, 1);
  assert.deepEqual(up.sent().map((c) => c.body.chat_id), [OTHER]);
  state = await bot.readTgState();
  assert.ok(state.sentFutures.includes(`${rec.id}:NEW`));
  assert.deepEqual(state.pendingNew, {});
  // Later runs and the same NEW event again → nothing more.
  const again = fakeTelegram();
  await bot.notifySubscribers(out([{ type: "NEW", rec }]), now + 120_000, again);
  assert.equal(again.sent().length, 0);
  // Both chats' message ids are stored, so TP1 edits both messages.
  const ed = fakeTelegram();
  const r3 = await bot.notifySubscribers(out([{ type: "TP1", rec: { ...rec, hits: [true, false, false], stop: rec.entry } }]), now + 180_000, ed);
  assert.equal(r3.edited, 2);
  assert.equal(ed.sent().length, 0);
});

test("Telegram: a timeout (maybe delivered) is never re-sent; an expired or closed pending card is dropped", async () => {
  await reset();
  const now = Date.now();
  const rec = REC({ id: "ETH-15m-T", symbol: "ETH" });
  const t1 = fakeTelegram({ sendMessage: () => new tgLib.TelegramError("sendMessage", 0, "timeout") });
  const r1 = await bot.notifySubscribers(out([{ type: "NEW", rec }]), now, t1);
  assert.equal(r1.uncertain, 1);
  const t2 = fakeTelegram();
  await bot.notifySubscribers(out([], [rec]), now + 60_000, t2);
  assert.equal(t2.sent().length, 0, "no second card after an ambiguous timeout");

  const rec2 = REC({ id: "SOL-15m-X", symbol: "SOL" });
  const fail = fakeTelegram({ sendMessage: () => new tgLib.TelegramError("sendMessage", 0, "network error") });
  await bot.notifySubscribers(out([{ type: "NEW", rec: rec2 }]), now, fail);
  // The signal hit its stop before the retry: the "new signal" card is not sent late.
  const t3 = fakeTelegram();
  const r3 = await bot.notifySubscribers(out([], [{ ...rec2, status: "SL" }]), now + 60_000, t3);
  assert.equal(t3.sent().length, 0);
  assert.ok(r3.futuresSkipped.some((x) => /SOL-15m-X:NEW:kapandı/.test(x)));
  // Past the freshness window: dropped, not sent with an outdated entry.
  const rec3 = REC({ id: "XRP-15m-Y", symbol: "XRP" });
  await bot.notifySubscribers(out([{ type: "NEW", rec: rec3 }]), now, fail);
  const t4 = fakeTelegram();
  const r4 = await bot.notifySubscribers(out([], [rec3]), rec3.time + bot.MAX_NEW_SIGNAL_AGE_MS + 1, t4);
  assert.equal(t4.sent().length, 0);
  assert.ok(r4.futuresSkipped.some((x) => /XRP-15m-Y:NEW:eski/.test(x)));
});

// Note: the local Blobs emulator checks the ETag and then writes with awaits in between, so truly parallel
// conditional writes are not atomic THERE (Netlify Blobs in production performs them atomically). These tests
// therefore interleave the competing writer deterministically, which exercises the same code paths.
test("Telegram: while another delivery holds the lock, a run only queues; the card still goes out exactly once", async () => {
  await reset();
  const now = Date.now();
  const rec = REC({ id: "XAU-15m-C", symbol: "XAU" });
  const tg = fakeTelegram();
  let during;
  const held = await store.withLock("telegram-notify", 60_000, async () => {
    during = await bot.notifySubscribers(out([{ type: "NEW", rec }]), now, tg);
  });
  assert.equal(held.locked, true);
  assert.equal(during.deferred, true, "the lock was busy: nothing sent, only queued");
  assert.equal(tg.sent().length, 0);
  assert.ok((await bot.readTgState()).pendingNew[rec.id]);
  // Next run (lock free) delivers it; a repeat of the NEW event, or a second run, sends nothing more.
  await bot.notifySubscribers(out([{ type: "NEW", rec }]), now + 1000, tg);
  await bot.notifySubscribers(out([], [rec]), now + 2000, tg);
  assert.equal(tg.sent().filter((c) => c.body.chat_id === OWNER).length, 1);
});

test("Telegram: a failed edit is retried on the next run; panel button sends nothing when nothing waits", async () => {
  await reset();
  const now = Date.now();
  const rec = REC({ id: "SPY-15m-E", symbol: "SPY" });
  await bot.notifySubscribers(out([{ type: "NEW", rec }]), now, fakeTelegram());
  const tp1 = { ...rec, hits: [true, false, false], stop: rec.entry };
  const bad = fakeTelegram({ editMessageText: () => new tgLib.TelegramError("editMessageText", 500, "Internal") });
  const r1 = await bot.notifySubscribers(out([{ type: "TP1", rec: tp1 }]), now + 60_000, bad);
  assert.equal(r1.editFailed, 1);
  assert.ok((await bot.readTgState()).pendingEdits[rec.id], "edit waits for a retry");
  const good = fakeTelegram();
  const r2 = await bot.notifySubscribers(out([], [tp1]), now + 120_000, good);
  assert.equal(r2.edited, 1);
  assert.match(good.edits()[0].body.text, /TP1 gerçekleşti/);
  assert.deepEqual((await bot.readTgState()).pendingEdits, {});
  const panel = fakeTelegram();
  const p = await bot.sendPanelSignals(now + 10 * 60_000, panel);
  assert.equal(p.ok, true);
  assert.equal(panel.sent().length, 0, "no overview / report / status message");
});

// ---------------------------------------------------------------------------
// 2 + 3. Whale backup
// ---------------------------------------------------------------------------

test("whales: every stored day is backed up (4–30 days old and today too) into the SEPARATE backup store", async () => {
  await reset();
  const now = Date.UTC(2026, 11, 11, 12);
  const days = [0, 1, 3, 4, 10, 20, 29].map((d) => store.dayKey(now - d * 86_400_000));
  for (const [i, d] of days.entries()) await store.writeJSON(`whales/${d}`, [{ s: "BTC", t: Date.parse(`${d}T06:00:00Z`), side: "BUY", qty: 1, usd: 600_000 + i, px: 90_000, id: i + 1 }]);
  // An old in-store backup copy of the first version holds an order the live file lost: it is kept.
  await store.writeJSON(`backup/whales/${days[5]}`, { day: days[5], items: [{ s: "ETH", t: Date.parse(`${days[5]}T07:00:00Z`), side: "SELL", qty: 9, usd: 400_000, px: 3000, id: 99 }] });
  const state = {};
  const r = await wd.backupWhaleDays(now, { state });
  assert.deepEqual([...r.done].sort(), [...days].sort(), "all days, not only the last 3");
  assert.equal((await wd.readBackup(days[0])).complete, false, "today's running copy");
  assert.equal((await wd.readBackup(days[1])).complete, true);
  assert.equal((await wd.readBackup(days[5])).count, 2, "live + old in-store backup merged");
  assert.equal(await store.readJSON(`backup/whales/${days[2]}`, null, true), null, "nothing new written to the live store");
  // Unchanged days are skipped (ETag manifest) — no rewrite on the next run.
  assert.equal((await wd.backupWhaleDays(now, { state })).done.length, 0);
  // Losing the live store does not touch the backups.
  for (const d of days) await store.store().delete(`whales/${d}`);
  for (const d of days) assert.ok(await wd.readBackup(d), d);
  const rep = await wd.whaleIntegrityReport({ ...store.emptyState(), coverageFrom: now - 30 * 86_400_000 }, now);
  assert.equal(rep.storage.backup, "emin-ai-trading-backup");
  assert.equal(rep.storage.offSite, false, "reported honestly: same Netlify account / region");
  assert.equal(rep.restore.enabled, false);
});

test("whales: the backup run respects its time budget and continues later; pruning needs the separate backup", async () => {
  await reset();
  const now = Date.UTC(2026, 11, 11, 12);
  const old = store.dayKey(now - 35 * 86_400_000);
  await store.writeJSON(`whales/${old}`, [{ s: "SOL", t: Date.parse(`${old}T01:00:00Z`), side: "BUY", qty: 1, usd: 300_000, px: 150, id: 7 }]);
  await store.writeJSON(`whales/${store.dayKey(now - 86_400_000)}`, [{ s: "SOL", t: now - 86_400_000, side: "BUY", qty: 1, usd: 300_000, px: 150, id: 8 }]);
  const r = await wd.backupWhaleDays(now, { budgetMs: -1 });
  assert.equal(r.done.length, 0);
  assert.equal(r.remaining.length, 2, "nothing lost: left for the next run");
  assert.equal(await wd.safeToPrune(old), false, "no separate backup yet → never pruned");
  await wd.backupWhaleDays(now);
  assert.equal(await wd.safeToPrune(old), true);
  // A tampered backup does not allow pruning.
  const b = await wd.readBackup(old);
  await wd.backupStore().setJSON(`whales/${old}`, { ...b, checksum: "00000000" });
  assert.equal(await wd.safeToPrune(old), false);
  assert.throws(() => (delete process.env.NODE_TEST_CONTEXT, wd.setRestoreTestMode(true)), /test runner/);
  process.env.NODE_TEST_CONTEXT = "child-v8";
});

// ---------------------------------------------------------------------------
// 9. Concurrency and global limits
// ---------------------------------------------------------------------------

test("concurrency: a write that happens between read and write is never overwritten (CAS retry); lock and global limit", async () => {
  await reset();
  await store.writeJSON("t/doc", { items: ["a"] });
  let tries = 0;
  const r = await store.updateJSON("t/doc", { items: [] }, async (cur) => {
    tries++;
    // Another instance writes after our read, the first time only.
    if (tries === 1) await store.store().setJSON("t/doc", { items: [...cur.items, "other"] });
    return { items: [...cur.items, "mine"] };
  });
  assert.equal(r.tries, 2, "the conditional write failed once and was retried on the fresh value");
  assert.deepEqual((await store.readJSON("t/doc", null, true)).items, ["a", "other", "mine"]);
  // A writer that never stops changing the blob → ConflictError, nothing overwritten.
  let k = 0;
  await assert.rejects(store.updateJSON("t/doc", { items: [] }, async (cur) => (await store.store().setJSON("t/doc", { items: [...cur.items, `x${k++}`] }), { items: ["LOST"] }), { attempts: 3 }), store.ConflictError);
  assert.notDeepEqual((await store.readJSON("t/doc", null, true)).items, ["LOST"]);
  // Lock: a second holder is refused while the first holds it; an abandoned (expired) lock is taken over.
  const inner = await store.withLock("t", 5000, async () => store.withLock("t", 5000, async () => "second"));
  assert.equal(inner.locked, true);
  assert.equal(inner.value.locked, false);
  await store.store().setJSON("locks/t2", { token: "crashed", until: Date.now() - 1 });
  assert.equal((await store.withLock("t2", 5000, async () => "ok")).value, "ok");
  // Global window: counted in Blobs, so it holds across instances (sequential calls here).
  const now = Date.now();
  const waits = [];
  for (let i = 0; i < 7; i++) waits.push(await store.globalRateLimit("t", 5, 60_000, now));
  assert.equal(waits.filter((w) => w === 0).length, 5);
  // AI usage: the plan limit is checked inside the atomic update.
  const pro = { id: "44444444-4444-4444-4444-444444444444", email: "p@example.com", roles: ["pro"] };
  const res = [];
  for (let i = 0; i < 7; i++) res.push(await mem.consumeAi(pro, now));
  assert.equal(res.filter((x) => x.ok).length, 5);
  await mem.refundAi(pro, now);
  assert.equal((await mem.aiUsage(pro, now)).used, 4, "a reserved call can be given back");
});

test("global POST limit: requests beyond the per-user limit are refused even across instances", async () => {
  await reset();
  const fn = auth.panelOnly(async () => Response.json({ ok: true }));
  auth.setPanelUserResolver(async () => ({ id: "admin-1", email: "a@example.com", roles: ["admin"] }));
  try {
    let last;
    for (let i = 0; i <= auth.RATE_LIMIT.postPerMinute; i++) {
      // A fresh instance each time: the memory window is empty, only the Blobs window counts.
      auth.resetRateLimits();
      last = await fn(new Request("https://example.netlify.app/api/x", { method: "POST" }));
    }
    assert.equal(last.status, 429);
  } finally {
    auth.setPanelUserResolver(null);
  }
});

// ---------------------------------------------------------------------------
// 4. Independent verification
// ---------------------------------------------------------------------------

const M15 = 900_000;
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
function series(n, { seed = 7, start = 100, drift = 0.0004, ms = M15, t0 = 1_700_000_000_000 - (1_700_000_000_000 % M15) } = {}) {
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
  return parseKlines(raw);
}
const FULL = series(1400);
const AT = (() => {
  for (let i = 1000; i < FULL.length; i++) {
    const a = analyzeCandles(FULL.slice(i - 1000, i));
    const p = analyzeCandles(FULL.slice(i - 1000, i - 1));
    if (a.direction === "LONG" && p.direction !== "LONG") return i;
  }
  throw new Error("no LONG");
})();
const CANDLES = FULL.slice(AT - 1000, AT);
const LAST = CANDLES.at(-1);
const NOW = LAST.closeTime + 1 + 60_000;
const EV = evaluateFutures("SOL", "15m", CANDLES, { price: LAST.close, time: NOW - 1000 }, NOW);
// Mark price: same market, slightly different prices (index-based), no volume.
const MARK = CANDLES.map((c, i) => ({ ...c, close: c.close * (1 + 0.0004 * Math.sin(i)), volume: 0 }));
// A mark series trending the other way.
const MIRROR = CANDLES.map((c) => ({ ...c, close: 200 - c.close }));

test("math check: a separate implementation (different algorithm) agrees with the engine and catches a wrong value", () => {
  assert.equal(EV.state, "SIGNAL");
  const ok = implementationCheck(EV.analysis, CANDLES);
  assert.equal(ok.ok, true, JSON.stringify(ok.diffs));
  const broken = implementationCheck({ ...EV.analysis, e200: EV.analysis.e200 * 1.01 }, CANDLES);
  assert.equal(broken.ok, false);
  assert.match(broken.detail, /EMA 200/);
});

test("math check: PASS only with the independent mark-price series; unavailable → WARN (never 'independent'); disagreement → BEKLE", () => {
  const pass = verifyMath(EV.signal, EV.analysis, CANDLES, MARK);
  assert.equal(pass.status, "PASS");
  assert.equal(pass.independent, true);
  const none = verifyMath(EV.signal, EV.analysis, CANDLES, null);
  assert.equal(none.status, "WARN");
  assert.equal(none.independent, false);
  assert.equal(markPriceCheck(EV.signal, EV.analysis, MIRROR).ok, false);
  const q = assessSignal(EV.signal, CANDLES, EV.analysis, { higher: { trend: "UP" }, mark: MARK, now: NOW });
  const m = q.checks.find((c) => c.id === "MATH_VERIFIED");
  assert.equal(m.status, "PASS");
  assert.equal(m.independent, true);
  assert.match(m.detail, /Bağımsız doğrulandı[\s\S]*mark price/);
  const qBad = assessSignal(EV.signal, CANDLES, EV.analysis, { higher: { trend: "UP" }, mark: MIRROR, now: NOW });
  assert.equal(qBad.action, "BEKLE");
  assert.ok(qBad.failed.includes("MATH_VERIFIED"));
  const qNone = assessSignal(EV.signal, CANDLES, EV.analysis, { higher: { trend: "UP" }, mark: null, now: NOW });
  assert.ok(qNone.score < q.score, "not independently verified → lower score");
});

test("Vision AI: a spot-chart result is never used for a futures signal; the futures vision reads the same futures candle", async () => {
  await reset();
  const base = { ok: true, symbol: "SOL", tf: "15m", candleOpenTime: LAST.openTime, dataCheck: { status: "CURRENT" }, bias: "LONG" };
  assert.equal(visionMatch({ ...base, source: undefined }, "SOL", "15m", LAST.openTime, "binance-futures").state, "SOURCE");
  const qSpot = assessSignal(EV.signal, CANDLES, EV.analysis, { vision: base, visionSource: "binance-futures", now: NOW });
  assert.equal(qSpot.checks.find((c) => c.id === "VISION_SAME_CANDLE").status, "WARN");
  // The stored chart-AI (spot) result is not read by the futures checklist.
  await store.writeJSON("chart-ai/vision-v2/SOL-15m", { ...base, source: "spot" });
  const api = { source: () => "fake", get: async () => { throw new Error("offline"); } };
  const w = await fut.withQuality(api, EV, CANDLES, fut.emptyFuturesDoc(), NOW);
  const v = w.quality.checks.find((c) => c.id === "VISION_SAME_CANDLE");
  assert.equal(v.status, "NA");
  // Futures vision: image drawn from the futures candles of exactly this candle; the model is faked.
  const d = Math.sign(LAST.close - LAST.open);
  vis.setVisionGenerator(async () => ({ text: JSON.stringify({ trend: "UP", patterns: [], support: [], resistance: [], long_zone: null, short_zone: null, bias: "LONG", confidence: 60, summary: "test", last_close: LAST.close, last_candle: d > 0 ? "green" : d < 0 ? "red" : "doji", volume: "NORMAL" }) }));
  try {
    const res = await sv.futuresSignalVision(EV.signal, CANDLES, NOW);
    assert.equal(res.ok, true);
    assert.equal(res.source, "binance-futures");
    assert.equal(res.candleOpenTime, LAST.openTime);
    assert.equal(res.data.market, "Binance vadeli");
    const q = assessSignal(EV.signal, CANDLES, EV.analysis, { vision: res, visionSource: "binance-futures", mark: MARK, now: NOW });
    const row = q.checks.find((c) => c.id === "VISION_SAME_CANDLE");
    assert.equal(res.dataCheck.status, "CURRENT", JSON.stringify(res.dataCheck.checks.filter((c) => c.ok === false)));
    assert.equal(row.status, "PASS");
    assert.equal(q.action, "LONG", "vision only scores; the decision stays with the math engine");
  } finally {
    vis.setVisionGenerator(null);
  }
});

// ---------------------------------------------------------------------------
// 5 + 6. Labels and real risk / reward
// ---------------------------------------------------------------------------

test("labels: 15m compares with 1h (4h shown), 1h compares with 4h; the card names the timeframe it is against", () => {
  assert.equal(checkLabel("MTF_ALIGNED", "15m"), "15m ve 1h trendi uyumlu mu?");
  assert.equal(checkLabel("MTF_ALIGNED", "1h"), "1h ve 4h trendi uyumlu mu?");
  const q = assessSignal(EV.signal, CANDLES, EV.analysis, { higher: { trend: "DOWN" }, second: { trend: "UP" }, now: NOW });
  const row = q.checks.find((c) => c.id === "MTF_ALIGNED");
  assert.match(row.detail, /TRENDE TERS \(1h\): 15m LONG, 1h trendi düşüş · 4h trendi: yükseliş \(aynı yönde\) \(bilgi\)/);
  const h = assessSignal({ ...EV.signal, tf: "1h" }, CANDLES, EV.analysis, { higher: { trend: "DOWN" }, now: NOW });
  assert.equal(h.checks.find((c) => c.id === "MTF_ALIGNED").label, "1h ve 4h trendi uyumlu mu?");
  assert.equal(h.higherTf, "4h");
  const c = card.signalCard({ ...EV.signal, ...newFuturesRecord(EV.signal), tf: "1h", againstTrend: true, quality: { ...h, score: 40, gradeLabel: "ZAYIF" } });
  assert.match(c.split("\n")[0], /TRENDE TERS \(4h\)/);
});

test("risk/reward: computed from the rounded prices, net of costs — not a fixed 1:1 · 1:2 · 1:3", () => {
  const rr = realRiskReward({ entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106 });
  assert.deepEqual(rr.gross, [1, 2, 3]);
  assert.deepEqual(rr.net, [0.87, 1.8, 2.74]);
  assert.equal(rr.costPct, 0.14);
  const uneven = realRiskReward({ entry: 100, sl: 99, tp1: 101.5, tp2: 102, tp3: 104 });
  assert.deepEqual(uneven.gross, [1.5, 2, 4]);
  const text = card.signalCard(REC());
  assert.match(text, /Risk\/Reward \(net\): 1:0\.87 · 1:1\.80 · 1:2\.74/);
  assert.doesNotMatch(text, /1:1\.0 · 1:2\.0 · 1:3\.0/);
  const withLevel = card.signalCard(REC({ quality: { score: 60, gradeLabel: "ORTA", nearestOpposite: { price: 103, touches: 3, rr: 1.5 } } }));
  assert.match(withLevel, /Güçlü direnç 1\.50R'de \(TP2–TP3 ötesinde\)/);
});

// ---------------------------------------------------------------------------
// 10. Performance honesty
// ---------------------------------------------------------------------------

test("performance: a losing score level is shown as losing (net of costs) on the card and in the calibration", () => {
  const recs = Array.from({ length: 25 }, (_, i) => ({ status: i < 12 ? "TP3" : "SL", r: i < 12 ? 0.8 : -1, entry: 100, risk: 1, qualityScore: 80 }));
  const t = calibrationTable(recs);
  assert.ok(t.STRONG.avgNetR < 0, String(t.STRONG.avgNetR));
  const conf = { n: 25, reliable: true, winRate: t.STRONG.winRate, avgNetR: t.STRONG.avgNetR };
  const text = card.signalCard(REC({ confidence: conf, quality: { score: 80, gradeLabel: "GÜÇLÜ" } }));
  assert.match(text, /ort\. net -0\.\d\dR/);
  assert.match(text, /şu ana kadar net zararda/);
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(html.replace(/kârlı olduğu gösterilmemiştir|kârlı bir sistem olarak sunulmaz|kârlılık kanıtı değildir|garanti etmez/g, ""), /kârlı|garantili|kesin kazanç/i);
});

// ---------------------------------------------------------------------------
// 7. Membership on the real endpoints (no payment)
// ---------------------------------------------------------------------------

test("membership: FREE / PRO / PREMIUM / ADMIN on every dashboard endpoint, without any payment", async () => {
  await reset();
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(typeof input === "string" ? input : input.url);
    if (url.startsWith("http://localhost")) return real(input, init);
    return new Response("offline", { status: 503 });
  };
  mem.setAdminApi({ listUsers: async () => [], getUser: async () => ({ roles: [] }), updateUser: async () => ({}) });
  const fns = {};
  for (const n of ["futures", "signals", "whales", "chart-ai", "commentary", "telegram", "system", "admin", "markets", "auth"]) fns[n] = (await import(`../netlify/functions/${n}.mts`)).default;
  const req = (path, init = {}) => new Request(`https://example.netlify.app${path}`, { ...init, headers: { origin: "https://example.netlify.app", "content-type": "application/json" } });
  const ENDPOINTS = [
    ["futures", "/api/futures", "signals"],
    ["signals", "/api/signals", "performance"],
    ["whales", "/api/whales", "whales"],
    ["chart-ai", "/api/chart-ai", "chartAi"],
    ["chart-ai", "/api/chart-ai/vision", "visionAi", { method: "POST", body: JSON.stringify({ symbol: "BTC", tf: "15m" }) }],
    ["commentary", "/api/commentary", "aiCommentary"],
    ["markets", "/api/markets", "markets"],
    ["telegram", "/api/telegram/status", "admin"],
    ["system", "/api/system", "admin"],
    ["admin", "/api/admin/members", "admin"],
  ];
  const expect = {
    FREE: ["markets"],
    PRO: ["markets", "signals", "performance", "whales", "aiCommentary"],
    PREMIUM: ["markets", "signals", "performance", "whales", "aiCommentary", "chartAi", "visionAi"],
    ADMIN: ["markets", "signals", "performance", "whales", "aiCommentary", "chartAi", "visionAi", "admin"],
  };
  const roles = { FREE: [], PRO: ["pro"], PREMIUM: ["premium"], ADMIN: ["admin"] };
  try {
    for (const [plan, allowed] of Object.entries(expect)) {
      const id = { FREE: "a", PRO: "b", PREMIUM: "c", ADMIN: "d" }[plan].repeat(8) + "-1111-1111-1111-111111111111";
      auth.setPanelUserResolver(async () => ({ id, email: `${plan.toLowerCase()}@example.com`, roles: roles[plan] }));
      auth.resetRateLimits();
      const me = await (await fns.auth(req("/api/auth/me"))).json();
      assert.equal(me.plan, plan);
      for (const [fn, path, feature, init] of ENDPOINTS) {
        const res = await fns[fn](req(path, init));
        const blocked = res.status === 401 || res.status === 403;
        assert.equal(blocked, !allowed.includes(feature), `${plan} ${path} → ${res.status}`);
        if (res.status === 403 && feature !== "admin") assert.equal((await res.json()).auth, "plan");
        assert.equal(res.headers.get("netlify-cdn-cache-control"), null, `${plan} ${path}: never cached for another user`);
        assert.equal(res.headers.get("cache-control"), "private, no-store");
      }
      // A failed Vision AI call (Binance offline) gives the reserved AI credit back.
      if (plan === "PREMIUM") assert.equal((await mem.aiUsage({ id, roles: roles[plan] })).used, 0);
    }
    assert.equal(mem.PAYMENTS_ENABLED, false);
  } finally {
    globalThis.fetch = real;
    auth.setPanelUserResolver(null);
    mem.setAdminApi(null);
  }
});

// ---------------------------------------------------------------------------
// Safety switches
// ---------------------------------------------------------------------------

test("safety: trading, withdrawals, payments, whale Telegram alerts and whale restore stay off", async () => {
  const sysLib = await import("../netlify/lib/system.mts");
  const fmt = await import("../netlify/lib/telegram-format.mts");
  assert.equal(fmt.WHALE_TELEGRAM_ALERTS_ENABLED, false);
  assert.equal(wd.WHALE_RESTORE_ENABLED, false);
  assert.equal(mem.PAYMENTS_ENABLED, false);
  assert.equal(bot.PUSH_POLICY.whales, false);
  assert.equal(bot.PUSH_POLICY.summaries, false);
  const view = await sysLib.systemView();
  assert.equal(view.safety.TRADING_ENABLED, false);
  assert.equal(view.safety.WITHDRAWALS_ENABLED, false);
  const src = ["netlify/lib/telegram-bot.mts", "netlify/lib/store.mts", "netlify/lib/whale-data.mts", "netlify/lib/signal-vision.mts", "public/js/verify.js", "netlify/functions/system.mts"].map((p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8")).join("\n");
  assert.doesNotMatch(src, /\/fapi\/v1\/order|\/api\/v3\/order|withdraw\(|\/sapi\/v1\/capital\/withdraw/i);
});
