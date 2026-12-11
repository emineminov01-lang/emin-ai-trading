// 15m / 1h isolation of the chart AI: every coin and timeframe is analysed, validated and compared on its own.
//   • ETH 15m is only compared with ETH 15m math data, ETH 1h only with ETH 1h (same for BTC, XRP, SOL)
//   • a 15m and a 1h candle can open at the same moment: the open time alone never identifies a candle
//   • coin, timeframe or candle close time different → UYUŞMAZLIK, and the trade signal is BEKLE
//   • an old / cached Vision AI result is never shown as a new analysis
//   • a failure of one timeframe never changes the other one
//   • the 15m / 1h trend difference is information only (not a data mismatch, decision unchanged)
// Binance and the Vision model are mocked; Blobs runs locally. No real network call, no order, no key.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BlobsServer } from "@netlify/blobs/server";
import { TIMEFRAMES, fmtPrice } from "../public/js/engine.js";
import { PATTERN_LABEL, STATUS_TR, TREND_TR } from "../public/js/chart-patterns.js";
import { VISION_SCHEMA, bindVision, mathIdentityIssues, signalGate } from "../public/js/chart-vision.js";
import { mtfReport, tfCheck, visionDataCheck, expectedOpen } from "../public/js/chart-reliability.js";
import { klineRows, pinClock } from "./chart-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p) => readFileSync(join(here, "..", p), "utf8");
const COINS = ["BTC", "ETH", "XRP", "SOL"];
const TFS = ["15m", "1h"];
const MS = { "15m": 900_000, "1h": 3_600_000 };
const OTHER = { "15m": "1h", "1h": "15m" };
let server, dir, store, lib, vis, unpinClock;

before(async () => {
  // Fixed clock: the mocked candles, the server and the panel never depend on the real time of the run.
  unpinClock = pinClock();
  dir = mkdtempSync(join(tmpdir(), "blobs-tf-iso-"));
  server = new BlobsServer({ directory: dir, token: "local", port: 0 });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: "test-site", token: "local" })).toString("base64");
  store = await import("../netlify/lib/store.mts");
  lib = await import("../netlify/lib/chart-ai.mts");
  vis = await import("../netlify/lib/chart-vision.mts");
});

after(async () => {
  vis?.setVisionGenerator(null);
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
  unpinClock?.();
});

async function reset() {
  const { blobs } = await store.store().list();
  await Promise.all(blobs.map((b) => store.store().delete(b.key)));
}

// Binance spot klines mocked; `fail(symbol, interval)` → HTTP 500 for that coin / timeframe only.
function mockBinance(fail = () => false) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://localhost")) return real(url, init);
    if (u.includes("/api/v3/klines")) {
      const q = new URL(u).searchParams;
      if (fail(q.get("symbol").replace("USDT", ""), q.get("interval"))) return new Response("fail", { status: 500 });
      return Response.json(klineRows(q.get("interval"), Number(q.get("limit")), q.get("endTime") ? Number(q.get("endTime")) : undefined, Date.now()));
    }
    throw new Error(`unexpected network call in test: ${new URL(u).host}`);
  };
  return { restore: () => (globalThis.fetch = real) };
}

const modelFor = (a) => {
  const d = Math.sign(a.candle.close - a.candle.open);
  return JSON.stringify({ trend: "UP", patterns: [], support: [a.close * 0.99], resistance: [a.close * 1.01], long_zone: null, short_zone: null, bias: "LONG", confidence: 60, summary: "test", last_close: a.close, last_candle: d > 0 ? "green" : d < 0 ? "red" : "doji", volume: "NORMAL" });
};

async function runVisionAt(symbol, tf, t) {
  const v = await lib.chartCandles(symbol, tf, t);
  const a = lib.analyzeCandleSet(v.candles);
  let calls = 0;
  vis.setVisionGenerator(async () => (calls++, { text: modelFor(a) }));
  const r = await lib.visionFor(symbol, tf, v.candles, a, t, false, v.data);
  return { r, a, calls: () => calls };
}

// ---------------------------------------------------------------------------
// Pure rules (shared by the server, the panel and these tests)
// ---------------------------------------------------------------------------

// 13:00 UTC: the 15m candle 13:00–13:15 and the 1h candle 13:00–14:00 open at the same moment.
const T0 = Date.UTC(2026, 11, 9, 13, 0);
const mathOf = (symbol, tf, openTime, action = "LONG", trend = "UP") => ({
  symbol,
  tf,
  openTime,
  closeTime: openTime + MS[tf] - 1,
  close: 100,
  candle: { open: 99, close: 100, high: 101, low: 98 },
  trend: { direction: trend, score: trend === "UP" ? 0.6 : trend === "DOWN" ? -0.6 : 0 },
  decision: { action, candidate: action === "BEKLE" ? "LONG" : action, scores: { riskReward: 2 }, levels: action === "BEKLE" ? null : { sl: 98, tp1: 101, tp2: 102, tp3: 103, risk: 2 } },
  data: { interval: tf },
});
const visionOf = (symbol, tf, openTime, extra = {}) => ({
  ok: true,
  schema: VISION_SCHEMA,
  symbol,
  tf,
  candleOpenTime: openTime,
  candleCloseTime: openTime + MS[tf] - 1,
  at: openTime + MS[tf] + 30_000, // run after the candle closed
  bias: "LONG",
  trend: "UP",
  patterns: [],
  support: [],
  resistance: [],
  readClose: 100,
  lastCandle: "UP",
  volume: "NORMAL",
  data: { interval: tf, imageTo: openTime + MS[tf] - 1, lastClose: 100, mathClose: 100, lastCandleDir: 1 },
  ...extra,
});

for (const tf of TFS) {
  for (const symbol of COINS) {
    test(`rules ${symbol} ${tf}: only ${symbol} ${tf} math binds; other coin / timeframe / close time → UYUŞMAZLIK → BEKLE`, () => {
      const now = T0 + MS[tf] + 60_000; // the candle opened at T0 is the newest closed one
      const math = mathOf(symbol, tf, T0);
      // Same coin, timeframe and candle → EŞLEŞTİ; the math decision is the signal.
      const okVision = visionOf(symbol, tf, T0);
      const ok = bindVision(math, okVision, symbol, tf, now);
      assert.equal(ok.status, "MATCHED");
      const g = signalGate(math, ok, symbol, tf, { dataStatus: "CURRENT", now, vision: okVision });
      assert.deepEqual([g.status, g.action, g.held], ["MATCHED", "LONG", false]);
      // The other timeframe's result, same coin and same open time (13:00) → UYUŞMAZLIK, signal BEKLE.
      const o = OTHER[tf];
      const cross = bindVision(math, visionOf(symbol, o, T0), symbol, tf, now);
      assert.equal(cross.status, "UNBOUND");
      assert.ok(cross.reasons.some((r) => r.includes(`zaman dilimi farklı: görsel AI ${o}, seçili ${tf}`)), cross.reasons.join("; "));
      const gc = signalGate(math, cross, symbol, tf, { now });
      assert.deepEqual([gc.status, gc.label, gc.action, gc.held, gc.mathAction], ["MISMATCH", "UYUŞMAZLIK", "BEKLE", true, "LONG"]);
      // Another coin → UYUŞMAZLIK.
      for (const other of COINS.filter((c) => c !== symbol)) {
        const b = bindVision(math, visionOf(other, tf, T0), symbol, tf, now);
        assert.equal(b.status, "UNBOUND", other);
        assert.ok(b.reasons.some((r) => r.includes(`coin farklı: görsel AI ${other}, seçili ${symbol}`)));
        assert.equal(signalGate(math, b, symbol, tf, { now }).action, "BEKLE");
      }
      // Same open time, different close time → UYUŞMAZLIK.
      const badClose = bindVision(math, visionOf(symbol, tf, T0, { candleCloseTime: T0 + MS[o] - 1 }), symbol, tf, now);
      assert.equal(badClose.status, "UNBOUND");
      assert.equal(signalGate(math, badClose, symbol, tf, { now }).action, "BEKLE");
      // Image drawn from the other timeframe's candles → UYUŞMAZLIK.
      const badImg = bindVision(math, visionOf(symbol, tf, T0, { data: { interval: o } }), symbol, tf, now);
      assert.equal(badImg.status, "UNBOUND");
      // Math analysis of the other timeframe passed as this one → UYUŞMAZLIK, never compared.
      const wrongMath = mathOf(symbol, o, T0);
      assert.ok(mathIdentityIssues(wrongMath, symbol, tf).length > 0);
      const bm = bindVision(wrongMath, visionOf(symbol, tf, T0), symbol, tf, now);
      assert.equal(bm.status, "UNBOUND");
      assert.equal(signalGate(wrongMath, bm, symbol, tf, { now }).action, "BEKLE");
      // Older candle (old / cached result) → UYUŞMAZLIK → BEKLE; never current.
      const older = bindVision(math, visionOf(symbol, tf, T0 - MS[tf]), symbol, tf, now);
      assert.equal(older.status, "CANDLE");
      assert.equal(signalGate(math, older, symbol, tf, { now }).action, "BEKLE");
      // Newer candle closed since (both results old) → ESKİ VERİ → BEKLE.
      const later = now + MS[tf];
      const st = bindVision(math, visionOf(symbol, tf, T0), symbol, tf, later);
      assert.equal(st.status, "STALE");
      assert.deepEqual([signalGate(math, st, symbol, tf, { now: later }).status, signalGate(math, st, symbol, tf, { now: later }).action], ["STALE", "BEKLE"]);
      // Vision AI read other data on the same candle → VERİ UYUŞMAZLIĞI → BEKLE.
      assert.deepEqual([signalGate(math, ok, symbol, tf, { dataStatus: "MISMATCH", now }).status, signalGate(math, ok, symbol, tf, { dataStatus: "MISMATCH", now }).action], ["DATA", "BEKLE"]);
      // No Vision AI result → the two engines were not compared → BEKLE (GÖRSEL AI DOĞRULAMASI YOK).
      const none = bindVision(math, null, symbol, tf, now);
      assert.deepEqual([signalGate(math, none, symbol, tf, { now }).status, signalGate(math, none, symbol, tf, { now }).action], ["UNVERIFIED", "BEKLE"]);
      // The gate never invents a trade: a math BEKLE stays BEKLE and is not "held".
      const wait = mathOf(symbol, tf, T0, "BEKLE");
      const gw = signalGate(wait, bindVision(wait, visionOf(symbol, tf, T0 - MS[tf]), symbol, tf, now), symbol, tf, { now });
      assert.deepEqual([gw.action, gw.held], ["BEKLE", false]);
    });

    test(`data check ${symbol} ${tf}: a ${OTHER[tf]} result with the same open time is VERİ UYUŞMAZLIĞI, never the same candle`, () => {
      const now = T0 + MS[tf] + 60_000;
      const math = mathOf(symbol, tf, T0);
      assert.equal(visionDataCheck(math, visionOf(symbol, tf, T0), tf, now).status, "CURRENT");
      const cross = visionDataCheck(math, visionOf(symbol, OTHER[tf], T0), tf, now);
      assert.equal(cross.status, "MISMATCH");
      assert.equal(cross.checks.find((c) => c.key === "identity").ok, false);
      assert.equal(cross.checks.find((c) => c.key === "sameCandle").ok, false, "the open time alone does not make it the same candle");
      const otherCoin = visionDataCheck(math, visionOf(COINS.find((c) => c !== symbol), tf, T0), tf, now);
      assert.equal(otherCoin.status, "MISMATCH");
    });
  }
}

test("15m / 1h validated separately: an invalid, missing or stale timeframe never changes the other one", () => {
  const now = Date.UTC(2026, 11, 9, 13, 20); // newest closed: 15m 13:00, 1h 12:00
  for (const symbol of COINS) {
    const m15 = mathOf(symbol, "15m", expectedOpen("15m", now), "LONG", "UP");
    const m1h = mathOf(symbol, "1h", expectedOpen("1h", now), "BEKLE", "DOWN");
    assert.equal(tfCheck(m15, "15m", symbol, now).status, "CURRENT");
    assert.equal(tfCheck(m1h, "1h", symbol, now).status, "CURRENT");
    // Trend difference: information only, not a data error, decision unchanged.
    const r = mtfReport("15m", m15, m1h, now, symbol);
    assert.equal(r.status, "CONFLICT");
    assert.equal(r.label, "TREND FARKLI (15m / 1h)");
    assert.equal(r.informational, true);
    assert.equal(r.own.status, "CURRENT");
    // 1h missing (Binance failed) / stale / of another coin / actually a 15m entry: 15m stays CURRENT.
    for (const [bad, want] of [[null, "MISSING"], [{ ...m1h, openTime: m1h.openTime - 3_600_000, closeTime: m1h.closeTime - 3_600_000 }, "STALE"], [{ ...m1h, symbol: symbol === "BTC" ? "ETH" : "BTC" }, "INVALID"], [m15, "INVALID"]]) {
      const x = mtfReport("15m", m15, bad, now, symbol);
      assert.equal(x.checks["1h"].status, want, `${symbol} 1h ${want}`);
      assert.equal(x.own.status, "CURRENT", `${symbol}: 15m unaffected by 1h ${want}`);
      assert.equal(x.candidate, "LONG");
      assert.notEqual(x.status, "CONFLICT", "no comparison with an unusable 1h analysis");
      assert.notEqual(x.higher.status, "AGAINST");
    }
    // 15m invalid (a 1h entry in the 15m slot): the 1h report keeps its own state.
    const y = mtfReport("1h", m1h, m1h, now, symbol);
    assert.equal(y.checks["15m"].status, "INVALID");
    assert.equal(y.own.status, "CURRENT");
    assert.equal(y.t15, null, "an invalid 15m analysis is never used as 15m trend");
  }
});

// ---------------------------------------------------------------------------
// Server (real Blobs, mocked Binance and model)
// ---------------------------------------------------------------------------

test("server: BTC / ETH / XRP / SOL × 15m / 1h each compared only with their own math analysis; no mixing", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    const runs = {};
    for (const tf of TFS) for (const s of COINS) runs[`${s}-${tf}`] = await runVisionAt(s, tf, now);
    const view = await lib.chartView(now);
    assert.equal(view.combos.length, 8);
    for (const c of view.combos) {
      const { r, a } = runs[c.key];
      assert.equal(c.math.symbol, c.symbol, c.key);
      assert.equal(c.math.tf, c.tf, c.key);
      assert.equal(c.math.data.interval, c.tf, `${c.key}: math from ${c.tf} candles`);
      assert.equal(c.math.closeTime - c.math.openTime + 1, MS[c.tf], `${c.key}: candle length`);
      assert.equal(c.vision.symbol, c.symbol);
      assert.equal(c.vision.tf, c.tf);
      assert.equal(c.vision.at, r.at);
      assert.equal(c.vision.data.interval, c.tf, `${c.key}: image drawn from ${c.tf} candles`);
      assert.equal(c.binding.status, "MATCHED", c.key);
      assert.equal(c.comparison.candleOpenTime, c.math.openTime);
      assert.equal(c.comparison.candleCloseTime, c.math.closeTime);
      assert.equal(c.math.openTime, a.openTime);
      const agree = c.vision.bias === c.math.decision.action && !((c.math.trend.direction === "UP" && c.vision.trend === "DOWN") || (c.math.trend.direction === "DOWN" && c.vision.trend === "UP"));
      assert.equal(c.signal.status, c.reliability.vision.status !== "CURRENT" ? "DATA" : agree ? "MATCHED" : "DISAGREE", c.key);
      if (c.signal.status !== "MATCHED") assert.equal(c.signal.action, "BEKLE", c.key);
      assert.equal(c.signal.symbol, c.symbol);
      assert.equal(c.signal.tf, c.tf);
      assert.equal(c.signal.candleCloseTime, c.math.closeTime);
      if (c.signal.status === "MATCHED") assert.equal(c.signal.action, c.math.decision.action);
      // 15m and 1h of the same coin are different candles (they may close at the same moment on the hour, but
      // never with the same open AND close time), never the same analysis.
      const twin = view.combos.find((x) => x.symbol === c.symbol && x.tf === OTHER[c.tf]);
      assert.notDeepEqual([twin.math.openTime, twin.math.closeTime], [c.math.openTime, c.math.closeTime]);
      assert.notDeepEqual([twin.vision.candleOpenTime, twin.vision.candleCloseTime], [c.vision.candleOpenTime, c.vision.candleCloseTime]);
    }
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

for (const tf of TFS) {
  for (const symbol of COINS) {
    test(`server ${symbol} ${tf}: a result stored under the wrong key or from an older candle → UYUŞMAZLIK, signal BEKLE; other charts untouched`, async () => {
      await reset();
      const net = mockBinance();
      try {
        const now = Date.now();
        const key = `${symbol}-${tf}`;
        // The other timeframe's result of the same coin written to this chart's key.
        const { r: otherTf } = await runVisionAt(symbol, OTHER[tf], now);
        await store.writeJSON(lib.visionKey(symbol, tf), otherTf);
        let view = await lib.chartView(now);
        let c = view.combos.find((x) => x.key === key);
        assert.equal(c.binding.status, "UNBOUND");
        assert.equal(c.signal.status, "MISMATCH");
        assert.equal(c.signal.label, "UYUŞMAZLIK");
        assert.equal(c.signal.action, "BEKLE");
        assert.ok(c.reliability.vision.status === "MISMATCH", "data check: VERİ UYUŞMAZLIĞI");
        assert.equal(c.visionStatus.current, false);
        assert.equal(c.comparison.status, "CANDLE_MISMATCH");
        // The other timeframe's own chart keeps its own, correctly bound result.
        const twin = view.combos.find((x) => x.key === `${symbol}-${OTHER[tf]}`);
        assert.equal(twin.binding.status, "MATCHED");
        // Charts of other coins: nothing of this coin.
        for (const o of view.combos.filter((x) => x.symbol !== symbol)) {
          assert.equal(o.binding.status, "NONE", o.key);
          // No Vision AI result for that chart: never a trade signal, and nothing of this coin is used.
          assert.equal(o.signal.action, "BEKLE", `${o.key}: not cross-checked`);
          assert.equal(o.signal.status, "UNVERIFIED", o.key);
        }
        // Another coin's result written to this key → UYUŞMAZLIK, BEKLE.
        const foreign = COINS.find((x) => x !== symbol);
        const { r: f } = await runVisionAt(foreign, tf, now);
        await store.writeJSON(lib.visionKey(symbol, tf), f);
        view = await lib.chartView(now);
        c = view.combos.find((x) => x.key === key);
        assert.ok(c.binding.reasons.some((x) => x.includes(`coin farklı: görsel AI ${foreign}, seçili ${symbol}`)));
        assert.equal(c.signal.action, "BEKLE");
        // Own result one candle ago (old / cached): never current, comparison not presented as current, BEKLE.
        await reset();
        const { r: old } = await runVisionAt(symbol, tf, now - MS[tf]);
        view = await lib.chartView(now);
        c = view.combos.find((x) => x.key === key);
        assert.equal(c.vision.at, old.at);
        assert.equal(c.binding.status, "CANDLE");
        assert.equal(c.visionStatus.current, false);
        assert.equal(c.signal.status, "MISMATCH");
        assert.equal(c.signal.action, "BEKLE");
        assert.ok(c.reliability.warnings.some((w) => w.level === "error" && /UYUŞMAZLIK/.test(w.text)));
        // The cached result is not reused for the new candle: the model runs again for it.
        const again = await runVisionAt(symbol, tf, now);
        assert.equal(again.calls(), 1, "old candle's cached result not served as the new analysis");
        assert.notEqual(again.r.cached, true);
        assert.equal(again.r.candleOpenTime, c.math.openTime);
      } finally {
        vis.setVisionGenerator(null);
        net.restore();
      }
    });
  }
}

for (const tf of TFS) {
  test(`server: a Binance failure of ${tf} never breaks ${OTHER[tf]} (all coins)`, async () => {
    await reset();
    const now = Date.now();
    // Baseline at the same (fixed) time with both timeframes healthy.
    const okNet = mockBinance();
    let base;
    try {
      base = await lib.chartView(now);
    } finally {
      okNet.restore();
    }
    const net = mockBinance((_s, interval) => interval === tf);
    try {
      const view = await lib.chartView(now);
      assert.equal(view.errors.filter((e) => e.includes(`-${tf}:`)).length, 4, view.errors.join(" | "));
      for (const s of COINS) {
        const bad = view.combos.find((c) => c.key === `${s}-${tf}`);
        const good = view.combos.find((c) => c.key === `${s}-${OTHER[tf]}`);
        assert.equal(bad.math, null);
        assert.equal(bad.signal.action, "BEKLE");
        assert.equal(bad.signal.status, "NO_DATA");
        assert.ok(good.math, `${s} ${OTHER[tf]} still analysed`);
        assert.equal(good.reliability.math.status, "CURRENT");
        // The healthy timeframe is unaffected: same candle, same math decision, same trade signal as without the
        // failure. No Vision AI result is stored, so that signal is BEKLE (UNVERIFIED) even when math says LONG / SHORT.
        const ref = base.combos.find((c) => c.key === good.key);
        assert.deepEqual([good.math.openTime, good.math.closeTime], [ref.math.openTime, ref.math.closeTime], `${s} ${OTHER[tf]}: same candle`);
        assert.equal(good.math.decision.action, ref.math.decision.action, `${s} ${OTHER[tf]}: math decision unaffected`);
        assert.deepEqual([good.signal.action, good.signal.status], [ref.signal.action, ref.signal.status], `${s} ${OTHER[tf]}: signal unaffected`);
        assert.deepEqual([good.signal.action, good.signal.status], ["BEKLE", "UNVERIFIED"], `${s} ${OTHER[tf]}: no Vision AI result → BEKLE`);
        assert.equal(good.signal.mathAction, good.math.decision.action);
        assert.equal(good.reliability.mtf.own.status, "CURRENT");
        assert.equal(good.reliability.mtf.checks[tf].status, "MISSING");
        // No error caused by the failure: the same errors as without it (when math says LONG / SHORT, that is only
        // the "GÖRSEL AI DOĞRULAMASI YOK → BEKLE" safety warning), and none of them about the failed timeframe.
        const errs = (c) => c.reliability.warnings.filter((w) => w.level === "error").map((w) => w.text);
        assert.deepEqual(errs(good), errs(ref), `${s} ${OTHER[tf]}: no error caused by ${tf}`);
        assert.ok(!errs(good).some((t) => t.includes(tf)), `${s} ${OTHER[tf]}: no ${tf} error`);
        if (good.math.decision.action === "BEKLE") assert.deepEqual(errs(good), [], `${s} ${OTHER[tf]}: math BEKLE → no error`);
        else assert.ok(errs(good).every((t) => /GÖRSEL AI DOĞRULAMASI YOK/.test(t)), `${s} ${OTHER[tf]}: only the missing Vision AI check`);
        assert.deepEqual(good.reliability.stale, [], `${s} ${OTHER[tf]}: ${tf} failure is not its stale data`);
      }
      // The scheduled run keeps going for the healthy timeframe and stores nothing for the failed one.
      const run = await lib.runChartAi(now, { autoVision: false });
      assert.equal(run.updated.length, 4);
      assert.ok(run.updated.every((k) => k.endsWith(`-${OTHER[tf]}`)));
      assert.equal(run.errors.length, 4);
    } finally {
      net.restore();
    }
  });
}

test("server: a trend difference between 15m and 1h is reported as information, not as an error", async () => {
  await reset();
  const net = mockBinance();
  try {
    const view = await lib.chartView(Date.now());
    for (const c of view.combos) {
      const M = c.reliability.mtf;
      assert.equal(M.informational, true);
      assert.ok(!c.reliability.warnings.some((w) => /ZAMAN DİLİMİ UYUMSUZLUĞU/.test(w.text)));
      for (const w of c.reliability.warnings.filter((x) => /trend farklı/.test(x.text))) assert.equal(w.level, "info");
    }
  } finally {
    net.restore();
  }
});

// ---------------------------------------------------------------------------
// Panel (index.html render code)
// ---------------------------------------------------------------------------

function panel(view) {
  const html = src("public/index.html");
  const seg = html.slice(html.indexOf("// ---------- AI GRAFİK ANALİZİ"), html.indexOf("function renderChartAi(){"));
  const els = {};
  const $ = (id) => (els[id] ??= { innerHTML: "", value: "", textContent: "" });
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const dateTR = (t) => new Date(t).toISOString().slice(5, 16);
  const statBox = (l, v) => `<div class="stat"><small>${l}</small><b>${v}</b></div>`;
  const rTxt = (r) => (r === null || r === undefined || !Number.isFinite(r) ? "—" : (r > 0 ? "+" : "") + r.toFixed(2) + "R");
  const rCls = (r) => (r > 0 ? "green" : r < 0 ? "red" : "");
  const fn = new Function("$", "esc", "dateTR", "statBox", "rTxt", "rCls", "fmtPrice", "TIMEFRAMES", "TREND_TR", "PATTERN_LABEL", "CAI_STATUS", `${seg}\nreturn { caiRow, caiDetail, caiSignal, set: (d) => { caiData = d; } };`);
  const api = fn($, esc, dateTR, statBox, rTxt, rCls, fmtPrice, TIMEFRAMES, TREND_TR, PATTERN_LABEL, STATUS_TR);
  api.set(view);
  return { ...api, $ };
}

const kararCell = (row) => row.match(/<td><span class="tag (buy|sell|neutral)">(LONG|SHORT|BEKLE)<\/span>/);

for (const tf of TFS) {
  for (const symbol of COINS) {
    test(`panel ${symbol} ${tf}: math LONG + UYUŞMAZLIK → Karar BEKLE with the reason; EŞLEŞTİ → LONG; other charts keep their own decision`, async () => {
      await reset();
      const net = mockBinance();
      try {
        const ms = MS[tf];
        const now = Date.now();
        const key = `${symbol}-${tf}`;
        await runVisionAt(symbol, tf, now - ms); // result of the previous candle
        const view = JSON.parse(JSON.stringify(await lib.chartView(now)));
        const c = view.combos.find((x) => x.key === key);
        c.math.decision.action = "LONG"; // force a trade decision of the math engine
        c.signal = { ...c.signal, mathAction: "LONG", held: true };
        const p = panel(view);
        const sig = p.caiSignal(c);
        assert.deepEqual([sig.action, sig.label, sig.held], ["BEKLE", "UYUŞMAZLIK", true]);
        const row = p.caiRow(c);
        assert.deepEqual(kararCell(row).slice(1), ["neutral", "BEKLE"], "Karar column shows BEKLE");
        assert.match(row, /UYUŞMAZLIK → BEKLE <span class="muted">\(matematik LONG\)<\/span>/);
        assert.doesNotMatch(row, /<span class="tag buy">LONG<\/span>/);
        p.$("caiSymbol").value = symbol;
        p.$("caiTf").value = tf;
        p.caiDetail();
        const out = p.$("caiDetail").innerHTML;
        assert.match(out, /<div class="signal">BEKLE <small>· UYUŞMAZLIK<\/small><\/div>/);
        assert.match(out, /İşlem sinyali BEKLE<\/b> · matematik LONG dedi/);
        assert.match(out, /15m veri doğrulaması/);
        assert.match(out, /1h veri doğrulaması/);
        assert.match(out, new RegExp(`Görsel AI ${symbol} ${tf} sonucu yalnızca ${symbol} ${tf} matematiksel analiziyle karşılaştırılır`));
        assert.doesNotMatch(out, /undefined|NaN/);
        // Charts without a Vision AI result are not cross-checked: never a LONG / SHORT.
        for (const o of view.combos.filter((x) => x.key !== key && x.math)) assert.equal(kararCell(p.caiRow(o))[2], "BEKLE", o.key);
        // Matched result on the current candle → the math decision LONG is shown.
        await runVisionAt(symbol, tf, now);
        const v2 = JSON.parse(JSON.stringify(await lib.chartView(now)));
        const c2 = v2.combos.find((x) => x.key === key);
        if (c2.signal.status === "MATCHED") {
          c2.math.decision.action = "LONG";
          c2.signal = { ...c2.signal, action: "LONG", mathAction: "LONG" };
          const p2 = panel(v2);
          assert.deepEqual(kararCell(p2.caiRow(c2)).slice(1), ["buy", "LONG"]);
        }
        // A 15m / 1h trend difference is never shown as a red TF error.
        assert.doesNotMatch(row, /TF UYUMSUZ/);
      } finally {
        vis.setVisionGenerator(null);
        net.restore();
      }
    });
  }
}

test("panel: loaded data after a candle close turns a LONG into BEKLE (ESKİ VERİ) without reloading", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    await runVisionAt("ETH", "15m", now); // both engines on the newest closed candle (model says LONG / UP)
    const view = JSON.parse(JSON.stringify(await lib.chartView(now)));
    const c = view.combos.find((x) => x.key === "ETH-15m");
    assert.equal(c.binding.status, "MATCHED");
    c.math.decision.action = "LONG";
    c.math.decision.scores.riskReward = 2;
    c.math.trend.direction = "UP";
    c.visionStatus.dataStatus = "CURRENT";
    c.signal = { ...c.signal, action: "LONG", mathAction: "LONG", status: "MATCHED" };
    const p = panel(view);
    assert.equal(p.caiSignal(c).action, "LONG");
    const realNow = Date.now;
    Date.now = () => now + 900_000;
    try {
      const s = p.caiSignal(c);
      assert.deepEqual([s.action, s.label], ["BEKLE", "ESKİ VERİ"]);
    } finally {
      Date.now = realNow;
    }
  } finally {
    net.restore();
  }
});

test("safety: isolation code sends no orders, uses no exchange key; trading and withdrawals stay disabled", () => {
  for (const f of ["public/js/chart-vision.js", "public/js/chart-reliability.js", "netlify/lib/chart-ai.mts"]) {
    const s = src(f);
    assert.doesNotMatch(s, /\/order|newOrder|\/fapi\/v1\/order|\/sapi\/|leverage\s*[:=]|marginType|withdraw/i, `${f}: no order / leverage / withdrawal`);
    assert.doesNotMatch(s, /X-MBX-APIKEY|signature=/, `${f}: no exchange key or signed request`);
  }
  assert.match(src("netlify/lib/bitvavo.mts"), /export const TRADING_ENABLED = false;/);
  assert.match(src("netlify/lib/bitvavo.mts"), /export const WITHDRAWALS_ENABLED = false;/);
});
