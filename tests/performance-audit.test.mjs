// Performance and futures tracking audit (2026-12-08).
// Covers the "12 kapanan, 4 kazanç / 8 kayıp, ama TP1/TP2/TP3/Stop = 6" mismatch, 1/3 partial exits,
// R for every exit path, open signals staying out of the results, 15m / 1h separation, spot and
// futures staying apart, and the read-only record audit (duplicates, wrong closes, wrong R).
// Binance is never called (fetch is stubbed); Blobs runs locally; stored data is only read.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BlobsServer } from "@netlify/blobs/server";
import {
  EXIT_KINDS,
  auditFutures,
  expectedR,
  futuresStats,
  newFuturesRecord,
  openR,
  reverseFutures,
  trackFutures,
} from "../public/js/futures.js";
import { auditSpot, evaluateRecord, newSignalRecord, performanceStats } from "../public/js/engine.js";

const here = dirname(fileURLToPath(import.meta.url));
const LIVE = JSON.parse(readFileSync(join(here, "fixtures/live-2026-12-08.json"), "utf8"));
const SNAPSHOT_AT = Date.parse("2026-12-08T05:12:00Z");
const clone = (x) => JSON.parse(JSON.stringify(x));

let server, dir, store, fut, auth, futuresFn, signalsFn, fmt;
const realFetch = globalThis.fetch;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-audit-"));
  server = new BlobsServer({ directory: dir, token: "local", port: 0 });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(
    JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: "test-site", token: "local" }),
  ).toString("base64");
  // Binance is never reached from these tests: only the local Blobs server answers.
  globalThis.fetch = (input, init) => {
    const u = String(input?.url ?? input);
    if (u.startsWith(url)) return realFetch(input, init);
    return Promise.reject(new Error("network disabled in tests"));
  };
  store = await import("../netlify/lib/store.mts");
  fut = await import("../netlify/lib/futures.mts");
  auth = await import("../netlify/lib/auth.mts");
  fmt = await import("../netlify/lib/futures-format.mts");
  futuresFn = (await import("../netlify/functions/futures.mts")).default;
  signalsFn = (await import("../netlify/functions/signals.mts")).default;
  auth.setPanelUserResolver(async () => ({ id: "u1", email: "admin@example.com", roles: ["admin"] }));
});

after(async () => {
  auth?.setPanelUserResolver(null);
  globalThis.fetch = realFetch;
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const T0 = Date.UTC(2026, 11, 8, 0, 0, 15); // signal time (15 s into the minute)
const M1 = Math.ceil(T0 / 60_000) * 60_000; // first tracked 1-minute candle
const c1 = (i, low, high, close = (low + high) / 2) => ({ openTime: M1 + i * 60_000, closeTime: M1 + i * 60_000 + 59_999, open: close, high, low, close, volume: 1 });

// LONG: entry 100, SL 98 → risk 2, TP 102 / 104 / 106 (1R / 2R / 3R)
const longRec = (over = {}) =>
  newFuturesRecord({ id: `BTC-15m-${T0}`, symbol: "BTC", tf: "15m", dir: "LONG", entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2, riskPct: 2, rr: [1, 2, 3], time: T0, validUntil: T0 + 4 * 3600_000, ...over });
// SHORT: entry 100, SL 102 → risk 2, TP 98 / 96 / 94
const shortRec = (over = {}) =>
  newFuturesRecord({ id: `ETH-1h-${T0}`, symbol: "ETH", tf: "1h", dir: "SHORT", entry: 100, sl: 102, tp1: 98, tp2: 96, tp3: 94, risk: 2, riskPct: 2, rr: [1, 2, 3], time: T0, validUntil: T0 + 24 * 3600_000, ...over });

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-3, `${msg ?? ""} expected ${b}, got ${a}`);

// ---------------------------------------------------------------------------
// 1. The reported mismatch, reproduced with the real stored records
// ---------------------------------------------------------------------------

test("live snapshot: 12 closed = 5 STOP + 7 SÜRE DOLDU; the old TP1/TP2/TP3/Stop box only reached 6", () => {
  const st = futuresStats(LIVE.futures);
  assert.equal(st.closed, 12);
  assert.equal(st.wins, 4);
  assert.equal(st.losses, 8);
  assert.equal(st.open, 4);
  // What the dashboard used to show: reached-target counts + initial stops only.
  assert.equal(st.tp1 + st.tp2 + st.tp3 + st.sl, 6);
  // Why: 7 signals ended at expiry (one of them after TP1) and were in no bucket of that box.
  assert.equal(st.expired, 7);
  assert.equal(st.reversed, 0);
  assert.deepEqual(st.exits, { SL: 5, BE_TP1: 0, BE_TP2: 0, PS_TP2: 0, TP3: 0, EXPIRED: 7, REVERSED: 0 });
  assert.equal(st.exitSum, st.closed, "every closed signal has exactly one exit reason");
  assert.equal(st.tp1, 1, "XRP 15m reached TP1 and then expired: counted as TP1 reached AND as expired");
  const xrp = LIVE.futures.find((r) => r.id === "XRP-15m-1796623200000");
  assert.equal(xrp.status, "EXPIRED");
  assert.deepEqual(xrp.hits, [true, false, false]);
  near(st.sumR, -4.4047);
  near(st.avgR, -4.4047 / 12);
});

test("live snapshot: the record audit finds no duplicate signal, wrong close or wrong R", () => {
  const before = JSON.stringify(LIVE.futures);
  const a = auditFutures(LIVE.futures, SNAPSHOT_AT);
  assert.deepEqual(a.issues, []);
  assert.equal(a.ok, true);
  assert.equal(a.checked, 16);
  // Every stored R equals the R recomputed from the targets reached and the exit price.
  for (const r of LIVE.futures.filter((x) => x.status !== "OPEN")) assert.equal(expectedR(r), r.r, r.id);
  assert.equal(JSON.stringify(LIVE.futures), before, "the audit never changes a record");

  const sp = auditSpot(LIVE.spot);
  assert.deepEqual(sp.issues, []);
  assert.deepEqual(sp.legacyScoring, ["ETH-15m-1796608800000", "BTC-15m-1796608800000"]);
});

test("live snapshot spot: exit reasons add up to closed (8), the old box gave 3+1+0+5 = 9", () => {
  const st = performanceStats(LIVE.spot);
  assert.equal(st.closed, 8);
  assert.equal(st.open, 6);
  assert.equal(st.tp1 + st.tp2 + st.tp3 + st.sl, 9);
  assert.deepEqual(st.exits, { SL: 5, BE_TP1: 0, PS_TP2: 0, TP3: 0, EXPIRED: 0, REVERSED: 0, TP1: 2, TP2: 1 });
  assert.equal(st.exitSum, 8);
  assert.equal(st.wins + st.losses + st.flat, st.closed);
  assert.deepEqual([st.wins, st.losses, st.flat], [1, 5, 2]);
});

// ---------------------------------------------------------------------------
// 2. 1/3 partial exits
// ---------------------------------------------------------------------------

test("each target closes exactly 1/3 of the position (checked with non-integer R/R)", () => {
  // Rounded levels: TP1 = 0.95R, TP2 = 1.9R, TP3 = 2.85R.
  const mk = () => longRec({ tp1: 101.9, tp2: 103.8, tp3: 105.7, rr: [0.95, 1.9, 2.85] });
  const a = mk();
  trackFutures(a, [c1(0, 99.5, 101.95)]);
  assert.deepEqual(a.hits, [true, false, false]);
  near(openR(a, 100), 0.95 / 3, "after TP1, at entry only the closed third counts");
  near(openR(a, 98), 0.95 / 3 - 2 / 3, "the remaining 2/3 still moves with the price");
  trackFutures(a, [c1(1, 101, 103.85)]);
  near(openR(a, 100), (0.95 + 1.9) / 3, "after TP2, 2/3 are closed");
  near(openR(a, 102), (0.95 + 1.9) / 3 + 1 / 3, "the last third moves with the price");
  trackFutures(a, [c1(2, 103, 105.8)]);
  assert.equal(a.status, "TP3");
  near(a.r, (0.95 + 1.9 + 2.85) / 3, "TP3 = average of the three targets");
  near(a.r, 1.9);
});

// ---------------------------------------------------------------------------
// 3. R of every exit path, LONG and SHORT
// ---------------------------------------------------------------------------

for (const [dir, mk, up] of [
  ["LONG", longRec, 1],
  ["SHORT", shortRec, -1],
]) {
  // Price `k` R away from entry in the favourable direction.
  const px = (k) => 100 + up * 2 * k;
  const bar = (i, fromK, toK) => (up === 1 ? c1(i, px(fromK), px(toK)) : c1(i, px(toK), px(fromK)));

  test(`${dir}: stop before TP1 = −1R; TP1 then stop at entry = +0.33R; TP2 then stop at TP1 = +1.33R; TP3 = +2R`, () => {
    const sl = mk();
    trackFutures(sl, [bar(0, -0.5, 0.5), bar(1, -1.1, 0)]);
    assert.equal(sl.status, "SL");
    assert.equal(sl.exit, sl.sl);
    near(sl.r, -1);

    const be = mk();
    const ev = trackFutures(be, [bar(0, -0.2, 1.1), bar(1, -0.1, 0.8)]);
    assert.deepEqual(ev.map((e) => e.type), ["TP1", "BE_TP1"]);
    assert.equal(be.exit, be.entry);
    near(be.r, 1 / 3);

    const ps = mk();
    const ev2 = trackFutures(ps, [bar(0, 0, 1.2), bar(1, 1.1, 2.1), bar(2, 0.9, 1.5)]);
    assert.deepEqual(ev2.map((e) => e.type), ["TP1", "TP2", "PS_TP2"]);
    assert.equal(ps.exit, ps.tp1);
    near(ps.r, (1 + 2 + 1) / 3);

    const tp3 = mk();
    trackFutures(tp3, [bar(0, 0, 1.2), bar(1, 1.1, 2.1), bar(2, 1.5, 3.1)]);
    assert.equal(tp3.status, "TP3");
    assert.equal(tp3.exit, tp3.tp3);
    near(tp3.r, 2);

    for (const r of [sl, be, ps, tp3]) assert.equal(expectedR(r), r.r);
    const st = futuresStats([sl, be, ps, tp3]);
    assert.deepEqual([st.wins, st.losses, st.closed], [3, 1, 4]);
    assert.equal(st.exitSum, 4);
    assert.deepEqual([st.exits.SL, st.exits.BE_TP1, st.exits.PS_TP2, st.exits.TP3], [1, 1, 1, 1]);
    assert.deepEqual([st.tp1, st.tp2, st.tp3, st.stops], [3, 2, 1, 3]);
  });

  test(`${dir}: same candle touches stop and TP1 → stop first (−1R); TP1+TP2 in one candle then stop at TP1 → +1.33R`, () => {
    const a = mk();
    trackFutures(a, [up === 1 ? c1(0, 97.9, 102.1) : c1(0, 97.9, 102.1)]);
    assert.equal(a.status, "SL");
    near(a.r, -1);
    const b = mk();
    trackFutures(b, [bar(0, 0, 2.05), bar(1, 0.9, 1.5)]);
    assert.equal(b.status, "PS_TP2");
    near(b.r, 4 / 3);
  });

  test(`${dir}: after TP1, expiry and opposite signal close the remaining 2/3 at that price`, () => {
    const ex = mk();
    const n = Math.ceil((ex.validUntil - M1) / 60_000);
    trackFutures(ex, [bar(0, 0, 1.1), ...Array.from({ length: n }, (_, i) => bar(i + 1, 0.4, 0.6))]);
    assert.equal(ex.status, "EXPIRED");
    assert.ok(ex.closedAt >= ex.validUntil);
    near(ex.r, 1 / 3 + (2 / 3) * 0.5, "TP1 third + 2/3 at +0.5R");

    const rv = mk();
    trackFutures(rv, [bar(0, 0, 1.1), bar(1, 1.2, 2.1)]);
    reverseFutures(rv, px(1.5), M1 + 5 * 60_000);
    assert.equal(rv.status, "REVERSED");
    near(rv.r, 1 / 3 + 2 / 3 + (1 / 3) * 1.5, "TP1 + TP2 thirds + last third at +1.5R");
    assert.equal(expectedR(ex), ex.r);
    assert.equal(expectedR(rv), rv.r);
  });
}

// ---------------------------------------------------------------------------
// 4. Open signals stay out of the results
// ---------------------------------------------------------------------------

test("open signals (even after TP1 and TP2) never count as closed, win, loss, exit or reached target", () => {
  const open = longRec();
  trackFutures(open, [c1(0, 99.5, 102.1), c1(1, 101, 104.2)]);
  assert.equal(open.status, "OPEN");
  assert.deepEqual(open.hits, [true, true, false]);
  const lost = shortRec();
  trackFutures(lost, [c1(0, 99, 102.5)]);
  const st = futuresStats([open, lost]);
  assert.equal(st.open, 1);
  assert.equal(st.openTp1, 1);
  assert.equal(st.closed, 1);
  assert.deepEqual([st.wins, st.losses], [0, 1]);
  assert.deepEqual([st.tp1, st.tp2, st.tp3], [0, 0, 0]);
  assert.equal(st.exitSum, 1);
  near(st.avgR, -1);

  // The live snapshot: the 4 open signals are excluded everywhere.
  const live = futuresStats(LIVE.futures.filter((r) => r.status !== "OPEN"));
  const all = futuresStats(LIVE.futures);
  for (const k of ["closed", "wins", "losses", "sumR", "tp1", "sl", "exitSum"]) assert.equal(all[k], live[k], k);
});

// ---------------------------------------------------------------------------
// 5. 15m and 1h separately
// ---------------------------------------------------------------------------

test("15m and 1h statistics are separate and add up to the overall numbers", () => {
  const b = fut.statsBundle(LIVE.futures, []);
  assert.equal(b.byTf["15m"].closed, 12);
  assert.equal(b.byTf["15m"].open, 1);
  assert.equal(b.byTf["1h"].closed, 0);
  assert.equal(b.byTf["1h"].open, 3);
  assert.equal(b.byTf["1h"].winRate, null, "no closed 1h signal → no win rate");
  assert.equal(b.byTf["1h"].avgR, null);
  for (const k of ["closed", "open", "wins", "losses", "exitSum", "tp1"]) assert.equal(b.byTf["15m"][k] + b.byTf["1h"][k], b.overall[k], k);
  for (const tf of ["15m", "1h"]) assert.equal(b.byTf[tf].exitSum, b.byTf[tf].closed, tf);

  // Synthetic mix: a 1h TP3 and a 15m stop never leak into each other.
  const a = longRec();
  trackFutures(a, [c1(0, 97, 99)]);
  const c = shortRec();
  trackFutures(c, [c1(0, 97.9, 100.5), c1(1, 95.9, 98.5), c1(2, 93.9, 96.5)]);
  const m = fut.statsBundle([a, c], []);
  assert.deepEqual([m.byTf["15m"].closed, m.byTf["15m"].losses, m.byTf["15m"].exits.SL], [1, 1, 1]);
  assert.deepEqual([m.byTf["1h"].closed, m.byTf["1h"].wins, m.byTf["1h"].exits.TP3], [1, 1, 1]);
  near(m.byTf["15m"].avgR, -1);
  near(m.byTf["1h"].avgR, 2);
  assert.equal(m.bySymbolTf["BTC-1h"].closed, 0);
  assert.equal(m.bySymbolTf["ETH-15m"].closed, 0);
});

// ---------------------------------------------------------------------------
// 6. Spot and futures never mix
// ---------------------------------------------------------------------------

test("API: /api/futures only uses futures records and /api/signals only spot records, even with the same ids", async () => {
  // 8 ids exist in both stores (same coin/timeframe/candle) with different results.
  const shared = LIVE.spot.filter((s) => LIVE.futures.some((f) => f.id === s.id)).map((s) => s.id);
  assert.equal(shared.length, 8);
  const s = store.store();
  await s.setJSON("futures/signals", { ...fut.emptyFuturesDoc(), records: clone(LIVE.futures), lastRun: Date.now() });
  await s.setJSON("signals", { records: clone(LIVE.spot), ledger: [], latest: {}, updatedAt: Date.now() });

  const fj = await (await futuresFn(new Request("https://x/api/futures"))).json();
  assert.equal(fj.stats.overall.total, 16);
  assert.equal(fj.stats.overall.closed, 12);
  assert.equal(fj.stats.overall.exitSum, 12);
  assert.deepEqual(fj.stats.overall.exits, futuresStats(LIVE.futures).exits);
  // The endpoint audits with the current clock: once the snapshot's open signals are past their
  // validity the only allowed finding is "tracking fell behind" (the collector does not run in tests).
  assert.deepEqual(fj.audit.issues.filter((i) => i.code !== "OPEN_PAST_VALIDITY"), []);
  assert.equal(fj.audit.checked, 16);
  assert.equal(fj.open.length, 4);
  assert.ok(fj.history.every((r) => r.status !== "OPEN"), "history lists closed signals only");
  assert.ok(fj.open.every((r) => r.status === "OPEN"));

  const sj = await (await signalsFn(new Request("https://x/api/signals"))).json();
  assert.equal(sj.overall.total, 14);
  assert.equal(sj.overall.closed, 8);
  assert.equal(sj.overall.exitSum, 8);
  assert.equal(sj.audit.ok, true);
  // ETH-15m-1796657400000: spot STOP (−1R), futures SÜRE DOLDU (−0.40R) — each stays in its own stats.
  const id = "ETH-15m-1796657400000";
  assert.equal(sj.records.find((r) => r.id === id).status, "SL");
  assert.equal(fj.history.find((r) => r.id === id).status, "EXPIRED");

  // Nothing was written back: both stored documents are byte-for-byte what was put there.
  assert.deepEqual((await s.get("futures/signals", { type: "json" })).records, LIVE.futures);
  assert.deepEqual((await s.get("signals", { type: "json" })).records, LIVE.spot);
});

test("source: futures statistics never read the spot store and spot statistics never read futures", () => {
  const src = (p) => readFileSync(join(here, "..", p), "utf8");
  const futFn = src("netlify/functions/futures.mts");
  const sigFn = src("netlify/functions/signals.mts");
  const futLib = src("netlify/lib/futures.mts");
  // (the plan feature gate `featureOnly("signals", …)` names a membership feature, not the spot store)
  assert.doesNotMatch(futFn.replace('featureOnly("signals"', ""), /readJSON|"signals"|performanceStats/);
  assert.doesNotMatch(sigFn, /futures/i);
  assert.match(futLib, /const KEY = "futures\/signals"/);
  assert.doesNotMatch(futLib.replace(/futures\/signals/g, ""), /"signals"/);
  // Telegram /performans formats futures stats only.
  const bot = src("netlify/lib/telegram-bot.mts");
  assert.match(bot, /futuresPerformanceMessage\(statsBundle\(doc\.records, doc\.ledger\)/);
});

// ---------------------------------------------------------------------------
// 7. Audit: duplicates, wrong closes, wrong R
// ---------------------------------------------------------------------------

test("audit flags duplicate, overlapping and simultaneous open signals", () => {
  const a = longRec();
  trackFutures(a, [c1(0, 97, 99)]); // closes at M1 + 59.999 s
  const dup = clone(a);
  const overlap = longRec({ id: `BTC-15m-${T0 + 30_000}`, time: T0 + 30_000 }); // opened before `a` closed
  const open1 = shortRec();
  const open2 = shortRec({ id: `ETH-1h-${T0 + 3600_000}`, time: T0 + 3600_000, validUntil: T0 + 25 * 3600_000 });
  const codes = auditFutures([a, dup, overlap, open1, open2], T0).issues.map((i) => i.code);
  assert.ok(codes.includes("DUPLICATE_ID"));
  assert.ok(codes.includes("OVERLAP"));
  assert.ok(codes.includes("MULTIPLE_OPEN"));
  // A reversal closes the old signal exactly when the new one opens: not an overlap.
  const r1 = longRec();
  reverseFutures(r1, 101, T0 + 600_000);
  const r2 = longRec({ id: `BTC-15m-${T0 + 600_000}`, dir: "SHORT", sl: 102, tp1: 98, tp2: 96, tp3: 94, time: T0 + 600_000, validUntil: T0 + 600_000 + 4 * 3600_000 });
  assert.deepEqual(auditFutures([r1, r2], T0 + 600_000).issues, []);
});

test("audit flags wrong closes and wrong results without changing the records", () => {
  const good = () => {
    const r = longRec();
    trackFutures(r, [c1(0, 99.5, 102.1), c1(1, 99.9, 101)]); // TP1 then breakeven: +0.33R
    return r;
  };
  const badR = good();
  badR.r = 1; // the old "+1R after TP1" rule
  const badStatus = good();
  badStatus.status = "SL"; // a stop after TP1 recorded as a full loss
  const badExit = good();
  badExit.exit = 98;
  const openWithR = longRec();
  openWithR.r = 0.5;
  const early = longRec();
  early.status = "EXPIRED";
  early.exit = 100;
  early.r = 0;
  early.closedAt = T0 + 3600_000;
  const late = good();
  late.closedAt = late.validUntil + 3600_000;
  const snapshot = JSON.stringify([badR, badStatus, badExit, openWithR, early, late]);
  const issues = (r) => auditFutures([r], T0).issues.map((i) => i.code);
  assert.ok(issues(badR).includes("R_MISMATCH"));
  assert.ok(issues(badStatus).includes("STATUS_HITS_MISMATCH"));
  assert.ok(issues(badExit).includes("WRONG_EXIT_PRICE"));
  assert.ok(issues(openWithR).includes("OPEN_WITH_RESULT"));
  assert.ok(issues(early).includes("EARLY_EXPIRY"));
  assert.ok(issues(late).includes("LATE_CLOSE"));
  assert.deepEqual(auditFutures([good()], T0).issues, []);
  assert.equal(JSON.stringify([badR, badStatus, badExit, openWithR, early, late]), snapshot);
  // Open signal far past its validity: tracking has fallen behind.
  assert.ok(auditFutures([longRec()], T0 + 5 * 3600_000).issues.some((i) => i.code === "OPEN_PAST_VALIDITY"));
});

test("spot audit: duplicate and wrong-R records are flagged; older rule records are kept and listed apart", () => {
  const a = { candleOpenTime: 0, candleCloseTime: 899_999, entry: 100, direction: "LONG", atr: 1, rsi: 55, levels: { sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2 } };
  const r = newSignalRecord("BTC", "15m", a);
  evaluateRecord(r, [{ openTime: 900_000, closeTime: 1_799_999, open: 100, high: 101, low: 97, close: 98, volume: 1 }]);
  assert.equal(r.status, "SL");
  assert.deepEqual(auditSpot([r]).issues, []);
  const wrong = { ...clone(r), r: 0 };
  assert.ok(auditSpot([wrong]).issues.some((i) => i.code === "R_MISMATCH"));
  assert.ok(auditSpot([r, clone(r)]).issues.some((i) => i.code === "DUPLICATE_ID"));
  const legacy = LIVE.spot.find((x) => x.id === "BTC-15m-1796608800000");
  assert.equal(legacy.r, 1, "stored value of the older rule is kept");
  assert.deepEqual(auditSpot([legacy]).legacyScoring, [legacy.id]);
  assert.equal(performanceStats([legacy]).flat, 1, "statistics count its real result (0R)");
});

// ---------------------------------------------------------------------------
// Display: the exit breakdown always adds up
// ---------------------------------------------------------------------------

test("exit kinds cover every closing status; Telegram /performans shows the breakdown per timeframe", () => {
  const closedStatuses = ["SL", "BE_TP1", "BE_TP2", "PS_TP2", "TP3", "EXPIRED", "REVERSED"];
  assert.deepEqual([...EXIT_KINDS].sort(), [...closedStatuses].sort());
  const b = fut.statsBundle(LIVE.futures, []);
  const msg = fmt.futuresPerformanceMessage(b, LIVE.futures, SNAPSHOT_AT);
  assert.match(msg, /Kapanış nedeni: 5 Stop \(TP1 öncesi\) · 7 Süre doldu \(toplam 12\) · hedefe ulaşan: TP1 1 \/ TP2 0 \/ TP3 0/);
  assert.match(msg, /12 kapanan · ✅ 4 kazanç · ❌ 8 kayıp/);
  assert.equal(fmt.exitLine(b.byTf["1h"]), null, "no closed 1h signal → no breakdown line");
  const html = readFileSync(join(here, "../public/index.html"), "utf8");
  assert.doesNotMatch(html, /TP1 \/ TP2 \/ TP3 \/ Stop/, "the overlapping box is gone from the dashboard");
  assert.match(html, /Kapanış nedeni/);
  assert.match(html, /Hedefe ulaşan \(kapanan\)/);
});
