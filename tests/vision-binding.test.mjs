// Vision AI ↔ math analysis binding: every Vision AI result is tied to coin, timeframe and candle open / close time.
//   • different candles → UYUŞMAZLIK (never a current result)
//   • no Vision AI result → ANALİZ YOK
//   • coin / timeframe change → the result of another coin / timeframe is never used
//   • an older deployment writing the shared legacy key can neither displace nor impersonate a current result
//   • while a new analysis runs, the previous result is not shown as the new one (panel)
// Every case is checked separately for BTC, ETH, XRP and SOL on 15m and 1h.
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
import { BINDING_TR, VISION_SCHEMA, bindVision, candleTimes } from "../public/js/chart-vision.js";
import { klineRows, pinClock } from "./chart-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p) => readFileSync(join(here, "..", p), "utf8");
const COINS = ["BTC", "ETH", "XRP", "SOL"];
const TFS = ["15m", "1h"];
const MS = { "15m": 900_000, "1h": 3_600_000 };
let server, dir, store, lib, vis, unpinClock;

before(async () => {
  // Fixed clock: the mocked candles, the server and the panel never depend on the real time of the run.
  unpinClock = pinClock();
  dir = mkdtempSync(join(tmpdir(), "blobs-binding-"));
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

// Binance spot klines (public, read-only endpoint) mocked; anything else except local Blobs fails the test.
function mockBinance() {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://localhost")) return real(url, init);
    calls.push(u);
    if (u.includes("/api/v3/klines")) {
      const q = new URL(u).searchParams;
      return Response.json(klineRows(q.get("interval"), Number(q.get("limit")), q.get("endTime") ? Number(q.get("endTime")) : undefined, Date.now()));
    }
    throw new Error(`unexpected network call in test: ${new URL(u).host}`);
  };
  return { calls, restore: () => (globalThis.fetch = real) };
}

// Model answer that reads the analysed candle correctly (close and colour), so the data check passes.
const modelFor = (a, extra = {}) => {
  const d = Math.sign(a.candle.close - a.candle.open);
  return JSON.stringify({ trend: "UP", patterns: [], support: [a.close * 0.99], resistance: [a.close * 1.01], long_zone: null, short_zone: null, bias: "LONG", confidence: 60, summary: "test", last_close: a.close, last_candle: d > 0 ? "green" : d < 0 ? "red" : "doji", volume: "NORMAL", ...extra });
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
// Pure binding rule, every coin and timeframe
// ---------------------------------------------------------------------------

for (const tf of TFS) {
  for (const symbol of COINS) {
    test(`binding ${symbol} ${tf}: same coin + timeframe + candle → EŞLEŞTİ; anything else → UYUŞMAZLIK / ANALİZ YOK / ESKİ VERİ`, () => {
      const ms = MS[tf];
      const now = Math.floor(Date.now() / ms) * ms + 7_000;
      const open = now - 7_000 - ms; // newest closed candle
      const math = { openTime: open, closeTime: open + ms - 1 };
      const good = { ok: true, schema: VISION_SCHEMA, symbol, tf, candleOpenTime: open, candleCloseTime: open + ms - 1 };
      const b = bindVision(math, good, symbol, tf, now);
      assert.equal(b.status, "MATCHED");
      assert.equal(b.label, "EŞLEŞTİ");
      assert.equal(b.matched, true);
      assert.deepEqual(b.vision, { openTime: open, endTime: open + ms - 1, closedAt: open + ms }, "start, end and close time of the analysed candle");
      assert.deepEqual(b.math, b.vision);
      // Different candle (previous one) → UYUŞMAZLIK.
      const prev = bindVision(math, { ...good, candleOpenTime: open - ms, candleCloseTime: open - 1 }, symbol, tf, now);
      assert.equal(prev.status, "CANDLE");
      assert.equal(prev.label, "UYUŞMAZLIK");
      assert.equal(prev.relation, "older");
      assert.match(prev.reasons[0], /farklı mumlar/);
      // Other coin, other timeframe → UYUŞMAZLIK.
      const other = COINS.find((c) => c !== symbol);
      assert.equal(bindVision(math, { ...good, symbol: other }, symbol, tf, now).status, "UNBOUND");
      assert.equal(bindVision(math, { ...good, symbol: other }, symbol, tf, now).label, "UYUŞMAZLIK");
      const otherTf = tf === "15m" ? "1h" : "15m";
      assert.equal(bindVision(math, { ...good, tf: otherTf }, symbol, tf, now).status, "UNBOUND");
      // Same open time but a close time of another timeframe → UYUŞMAZLIK.
      assert.equal(bindVision(math, { ...good, candleCloseTime: open + MS[otherTf] - 1 }, symbol, tf, now).status, "UNBOUND");
      // Missing close time, missing coin / timeframe, or no schema (written by an older version) → UYUŞMAZLIK.
      assert.equal(bindVision(math, { ...good, candleCloseTime: undefined }, symbol, tf, now).status, "UNBOUND");
      assert.equal(bindVision(math, { ...good, symbol: undefined, tf: undefined }, symbol, tf, now).status, "UNBOUND");
      assert.equal(bindVision(math, { ...good, schema: undefined }, symbol, tf, now).status, "UNBOUND");
      // No result → ANALİZ YOK.
      for (const none of [null, undefined, { ok: false, error: "x" }]) {
        const n = bindVision(math, none, symbol, tf, now);
        assert.equal(n.status, "NONE");
        assert.equal(n.label, "ANALİZ YOK");
        assert.equal(n.matched, false);
      }
      // A newer candle has closed since: both old → ESKİ VERİ, never matched.
      const later = bindVision(math, good, symbol, tf, now + ms);
      assert.equal(later.status, "STALE");
      assert.equal(later.matched, false);
      assert.equal(BINDING_TR.CANDLE, "UYUŞMAZLIK");
      assert.deepEqual(candleTimes(open, open + ms - 1, tf), { openTime: open, endTime: open + ms - 1, closedAt: open + ms });
    });
  }
}

// ---------------------------------------------------------------------------
// Server: stored result, dashboard view, every coin and timeframe separately
// ---------------------------------------------------------------------------

for (const tf of TFS) {
  for (const symbol of COINS) {
    test(`server ${symbol} ${tf}: result bound to coin/timeframe/candle; a newer candle → UYUŞMAZLIK; other charts → ANALİZ YOK`, async () => {
      await reset();
      const net = mockBinance();
      try {
        const ms = MS[tf];
        const now = Date.now();
        const earlier = now - ms;
        const { r, a } = await runVisionAt(symbol, tf, earlier);
        assert.equal(r.ok, true);
        assert.equal(r.schema, VISION_SCHEMA);
        assert.equal(r.symbol, symbol);
        assert.equal(r.tf, tf);
        assert.equal(r.candleOpenTime, a.openTime);
        assert.equal(r.candleCloseTime, a.closeTime);
        assert.deepEqual(r.candle, { openTime: a.openTime, endTime: a.closeTime, closedAt: a.closeTime + 1 });
        assert.equal(r.candleCloseTime - r.candleOpenTime, ms - 1, `${tf} candle`);
        // Stored under this version's key and (existing behaviour) the legacy key.
        assert.equal((await store.readJSON(lib.visionKey(symbol, tf), null, true)).at, r.at);
        assert.equal((await store.readJSON(lib.legacyVisionKey(symbol, tf), null, true)).at, r.at);

        // At the time of the analysis: matched and current.
        const v0 = await lib.chartView(earlier);
        const c0 = v0.combos.find((c) => c.key === `${symbol}-${tf}`);
        assert.equal(c0.math.openTime, a.openTime);
        assert.equal(c0.binding.status, "MATCHED", JSON.stringify(c0.binding.reasons));
        assert.equal(c0.visionStatus.current, true);
        assert.equal(c0.comparison.sameCandle, true);
        assert.notEqual(c0.comparison.status, "CANDLE_MISMATCH");
        assert.equal(c0.comparison.candleCloseTime, a.closeTime);
        assert.equal(c0.reliability.candles.aligned, true);

        // One candle later the math analysis is on the new candle; the Vision AI result is UYUŞMAZLIK.
        const v1 = await lib.chartView(now);
        const c1 = v1.combos.find((c) => c.key === `${symbol}-${tf}`);
        assert.equal(c1.math.openTime, a.openTime + ms, "math moved to the newest closed candle");
        assert.equal(c1.binding.status, "CANDLE");
        assert.equal(c1.binding.label, "UYUŞMAZLIK");
        assert.equal(c1.visionStatus.current, false, "old result never shown as current");
        assert.equal(c1.comparison.status, "CANDLE_MISMATCH");
        assert.equal(c1.comparison.label, "UYUŞMAZLIK");
        assert.equal(c1.comparison.current, false);
        assert.equal(c1.comparison.score, null, "no agreement score across different candles");
        assert.equal(c1.comparison.historical.status, r.comparison.status, "its own-candle comparison is kept as history");
        assert.equal(c1.reliability.candles.aligned, false);
        assert.equal(c1.reliability.candles.visionCloseTime, a.closeTime);
        assert.equal(c1.reliability.candles.mathCloseTime, a.closeTime + ms);
        assert.ok(c1.reliability.warnings.some((w) => /^UYUŞMAZLIK: farklı mumlar/.test(w.text)));
        // Coin / timeframe isolation: every other chart has no result of its own → ANALİZ YOK.
        for (const c of v1.combos.filter((x) => x.key !== `${symbol}-${tf}`)) {
          assert.equal(c.vision, null, `${c.key}: no foreign result`);
          assert.equal(c.binding.status, "NONE", c.key);
          assert.equal(c.binding.label, "ANALİZ YOK", c.key);
          assert.equal(c.reliability.vision.label, "ANALİZ YOK", c.key);
          assert.equal(c.visionStatus, null, c.key);
        }
        // The decision is always the math engine's; Vision AI creates no records.
        assert.equal((await lib.readChartDoc(true)).records.length, 0);
      } finally {
        vis.setVisionGenerator(null);
        net.restore();
      }
    });
  }
}

test("server: a result stored under the wrong coin / timeframe key is UYUŞMAZLIK, never current (all 8 charts)", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    for (const tf of TFS) {
      for (const symbol of COINS) {
        // A correct, current result of another coin and the other timeframe written under this chart's key.
        const other = COINS[(COINS.indexOf(symbol) + 1) % COINS.length];
        const otherTf = tf === "15m" ? "1h" : "15m";
        const v = await lib.chartCandles(symbol, tf, now);
        const a = lib.analyzeCandleSet(v.candles);
        for (const [wrong, why] of [[{ symbol: other }, "coin"], [{ tf: otherTf }, "zaman dilimi"]]) {
          await store.writeJSON(lib.visionKey(symbol, tf), { ok: true, schema: VISION_SCHEMA, symbol, tf, ...wrong, bias: "LONG", trend: "UP", patterns: [], support: [], resistance: [], at: now, candleOpenTime: a.openTime, candleCloseTime: a.closeTime, readClose: a.close, lastCandle: "UP", volume: "NORMAL", data: { imageTo: a.closeTime, lastClose: a.close, mathClose: a.close } });
          const view = await lib.chartView(now);
          const c = view.combos.find((x) => x.key === `${symbol}-${tf}`);
          assert.equal(c.binding.status, "UNBOUND", `${symbol} ${tf} (${why})`);
          assert.equal(c.comparison.label, "UYUŞMAZLIK");
          assert.equal(c.visionStatus.current, false);
          assert.ok(c.binding.reasons.some((x) => x.includes(why)), `${symbol} ${tf}: reason names the ${why}`);
        }
        await store.store().delete(lib.visionKey(symbol, tf));
      }
    }
  } finally {
    net.restore();
  }
});

test("server: an older deployment writing the legacy key cannot impersonate or displace a current result; nothing is lost", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    for (const tf of TFS) {
      for (const symbol of COINS) {
        const v = await lib.chartCandles(symbol, tf, now);
        const a = lib.analyzeCandleSet(v.candles);
        // Exactly the shape the PR #13 deployment wrote (seen in production at 05:42 UTC on 2026-12-09): no schema,
        // no data-check fields, no history entry.
        const old = { ok: true, trend: "UP", bias: "LONG", confidence: 70, patterns: [], support: [], resistance: [], longZone: null, shortZone: null, dropped: 0, model: "gemini", at: now - 1000, ms: 100, candleOpenTime: a.openTime, candleCloseTime: a.closeTime, symbol, tf, data: { market: "Binance spot", imageTo: a.closeTime, lastClose: a.close, mathClose: a.close }, comparison: { status: "MATCH", label: "UYUMLU", score: 90 } };
        await store.writeJSON(lib.legacyVisionKey(symbol, tf), old);
        let view = await lib.chartView(now);
        let c = view.combos.find((x) => x.key === `${symbol}-${tf}`);
        assert.equal(c.vision.at, old.at, "legacy result is still shown (as history)");
        assert.equal(c.binding.status, "UNBOUND");
        assert.ok(c.binding.reasons.some((x) => /eski bir sürüm/.test(x)));
        assert.equal(c.visionStatus.current, false, `${symbol} ${tf}: old-version result never current`);
        assert.equal(c.comparison.label, "UYUŞMAZLIK");
        assert.equal(c.comparison.historical.label, "UYUMLU", "its stored comparison is kept, marked historical");
        // A legacy result of the same candle is not reused from cache: the model is called for this version.
        const { r, calls } = await runVisionAt(symbol, tf, now);
        assert.equal(r.cached, undefined);
        assert.equal(calls(), 1);
        // The legacy result was preserved in the append-only history before being overwritten.
        const hist = await lib.readVisionHistory(symbol, tf, now);
        assert.ok(hist.some((h) => h.at === old.at), `${symbol} ${tf}: legacy result kept in history`);
        assert.ok(hist.some((h) => h.at === r.at));
        // The old deployment writes the legacy key again: the panel keeps this version's matched result.
        await store.writeJSON(lib.legacyVisionKey(symbol, tf), { ...old, at: now + 500, bias: "SHORT" });
        view = await lib.chartView(now);
        c = view.combos.find((x) => x.key === `${symbol}-${tf}`);
        assert.equal(c.vision.at, r.at, "this version's result wins over a later legacy write");
        assert.equal(c.binding.status, "MATCHED");
        assert.equal(c.visionStatus.current, true);
        // Same candle again → cached (no extra credit), still bound.
        const again = await runVisionAt(symbol, tf, now);
        assert.equal(again.r.cached, true);
        assert.equal(again.calls(), 0);
      }
    }
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("server: a vision request names its coin, timeframe and candle on every answer (also stale / failed answers)", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    for (const tf of TFS) {
      for (const symbol of COINS) {
        const v = await lib.chartCandles(symbol, tf, now);
        const a = lib.analyzeCandleSet(v.candles);
        // Analysis that is one candle behind → stale answer, model not called, but identified.
        const st = await lib.visionFor(symbol, tf, v.candles, { ...a, openTime: a.openTime - MS[tf], closeTime: a.closeTime - MS[tf] }, now, false, v.data);
        assert.equal(st.ok, false);
        assert.equal(st.stale, true);
        assert.equal(st.symbol, symbol);
        assert.equal(st.tf, tf);
        assert.equal(st.candleCloseTime, a.closeTime - MS[tf]);
        // Model failure → not stored, identified.
        vis.setVisionGenerator(async () => {
          throw new Error("down");
        });
        const fail = await lib.visionFor(symbol, tf, v.candles, a, now, false, v.data);
        assert.equal(fail.ok, false);
        assert.equal(fail.symbol, symbol);
        assert.equal(fail.tf, tf);
        assert.equal(fail.candleOpenTime, a.openTime);
        assert.equal(await store.readJSON(lib.visionKey(symbol, tf), null, true), null, "a failed analysis is never stored as a result");
      }
    }
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

// ---------------------------------------------------------------------------
// Panel (index.html render code on real server data)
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
  const fn = new Function("$", "esc", "dateTR", "statBox", "rTxt", "rCls", "fmtPrice", "TIMEFRAMES", "TREND_TR", "PATTERN_LABEL", "CAI_STATUS", `${seg}\nreturn { caiRow, caiDetail, caiVisionCurrent, set: (d) => { caiData = d; }, pending: (p) => { caiPending = p; } };`);
  const api = fn($, esc, dateTR, statBox, rTxt, rCls, fmtPrice, TIMEFRAMES, TREND_TR, PATTERN_LABEL, STATUS_TR);
  api.set(view);
  return { ...api, $ };
}

// Columns of a panel row: Coin, TF, formasyon, Trend, Destek / Direnç, Matematik, Görsel AI, Karar, skor, başarı.
// The Matematik column always shows the math engine's own proposal (it may be a green LONG); the Vision AI and
// trade-decision checks below look only at the Görsel AI and Karar columns, so they never depend on that proposal.
function cells(row) {
  const out = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
  assert.equal(out.length, 10, "panel row has 10 columns");
  return { vision: out[6], karar: out[7] };
}

function detail(p, c) {
  p.$("caiSymbol").value = c.symbol;
  p.$("caiTf").value = c.tf;
  p.caiDetail();
  return p.$("caiDetail").innerHTML;
}

for (const tf of TFS) {
  for (const symbol of COINS) {
    test(`panel ${symbol} ${tf}: EŞLEŞTİ with candle start / end / close; ANALİZ SÜRÜYOR while running; UYUŞMAZLIK after the next candle; others ANALİZ YOK`, async () => {
      await reset();
      const net = mockBinance();
      try {
        const ms = MS[tf];
        const now = Date.now();
        const earlier = now - ms;
        const { r } = await runVisionAt(symbol, tf, earlier);
        const key = `${symbol}-${tf}`;
        // Rendered at the time of the analysis (browser clock pinned to it).
        const realNow = Date.now;
        Date.now = () => earlier;
        try {
          const view0 = JSON.parse(JSON.stringify(await lib.chartView(earlier)));
          const p0 = panel(view0);
          const c0 = view0.combos.find((c) => c.key === key);
          assert.equal(p0.caiVisionCurrent(c0), true);
          const row0 = cells(p0.caiRow(c0));
          assert.match(row0.vision, /<b class="green">LONG<\/b>/, "current result shown");
          const out0 = detail(p0, c0);
          assert.match(out0, /EŞLEŞTİ \(aynı coin, zaman dilimi ve en son kapanan mum\)/);
          assert.match(out0, /Analiz edilen mum \(görsel AI\): başlangıç [^<]+ · bitiş [^<]+ · kapanış /);
          assert.match(out0, /Analiz edilen mum \(matematik\): başlangıç /);
          assert.doesNotMatch(out0, /undefined|NaN/);
          // A new analysis of this chart is running: the previous result is not used as the new one.
          p0.pending({ key, seq: 1, symbol, tf });
          assert.equal(p0.caiVisionCurrent(c0), false);
          const rowP = cells(p0.caiRow(c0));
          assert.match(rowP.vision, /ANALİZ SÜRÜYOR/);
          assert.doesNotMatch(rowP.vision, /LONG|SHORT/, "the previous result is not shown while a new analysis runs");
          assert.match(detail(p0, c0), /ANALİZ SÜRÜYOR<\/b> · [A-Z]+ (15m|1h) için yeni görsel AI analizi tamamlanmadı/);
          // A running analysis of another chart does not affect this one.
          p0.pending({ key: "XXX-15m", seq: 2, symbol: "XXX", tf: "15m" });
          assert.equal(p0.caiVisionCurrent(c0), true);
          p0.pending(null);
          // Every other chart: ANALİZ YOK, never this chart's result.
          for (const c of view0.combos.filter((x) => x.key !== key)) {
            assert.match(p0.caiRow(c), /ANALİZ YOK/, c.key);
            const o = detail(p0, c);
            assert.match(o, /<b>ANALİZ YOK<\/b> · [A-Z]+ (15m|1h) için görsel AI analizi yapılmadı/, c.key);
            assert.doesNotMatch(o, new RegExp(String(r.at)), c.key);
          }
        } finally {
          Date.now = realNow;
        }
        // One candle later: UYUŞMAZLIK, no coloured LONG/SHORT, historical comparison only as history.
        const view1 = JSON.parse(JSON.stringify(await lib.chartView(now)));
        const p1 = panel(view1);
        const c1 = view1.combos.find((c) => c.key === key);
        const row1 = cells(p1.caiRow(c1));
        assert.match(row1.vision, /UYUŞMAZLIK · farklı mum: görsel AI \d\d:\d\d CES?T, matematik \d\d:\d\d CES?T kapanışlı · güncel değil/);
        assert.doesNotMatch(row1.vision, /<b class="(green|red)">(LONG|SHORT)<\/b>/, "old Vision AI bias not shown as current");
        // Karar: always BEKLE for a different candle, whatever the math engine proposes.
        assert.match(row1.karar, /^<span class="tag neutral">BEKLE<\/span>/);
        assert.doesNotMatch(row1.karar, /tag (buy|sell)/);
        if (c1.math.decision.action !== "BEKLE") assert.match(row1.karar, new RegExp(`UYUŞMAZLIK → BEKLE <span class="muted">\\(matematik ${c1.math.decision.action}\\)</span>`));
        const out1 = detail(p1, c1);
        assert.match(out1, /Matematik \/ görsel AI eşleştirmesi \([^)]+\): <span class="red">UYUŞMAZLIK<\/span>/);
        assert.match(out1, /tarihsel karşılaştırma: [^<]+ — güncel karar için kullanılmaz/);
        assert.match(out1, /UYUŞMAZLIK — farklı mum/);
        assert.doesNotMatch(out1, /undefined|NaN/);
      } finally {
        vis.setVisionGenerator(null);
        net.restore();
      }
    });
  }
}

test("panel: vision request fixes coin / timeframe at start, rejects a foreign answer, coin / timeframe change clears the message", () => {
  const html = src("public/index.html");
  const run = html.slice(html.indexOf("async function runChartVision"), html.indexOf("async function runChartLearn"));
  assert.match(run, /const symbol=\$\("caiSymbol"\)\.value,tf=\$\("caiTf"\)\.value,key=symbol\+"-"\+tf/);
  assert.match(run, /body:JSON\.stringify\(\{symbol,tf\}\)/, "the request uses the coin / timeframe of the click, not of the current selection");
  assert.match(run, /if\(j\.ok&&\(j\.symbol!==symbol\|\|j\.tf!==tf\)\)msg=/, "an answer for another coin / timeframe is rejected");
  assert.match(run, /caiPending=\{key,seq,symbol,tf\}/);
  assert.match(html, /\$\("caiSymbol"\)\.addEventListener\("change",caiSelectionChanged\)/);
  assert.match(html, /\$\("caiTf"\)\.addEventListener\("change",caiSelectionChanged\)/);
  assert.match(html, /caiScheduleCandleTick\(\);/, "screen re-evaluated at every candle close");
});

test("safety: binding code sends no orders, uses no exchange key; Binance access stays public read-only; trading disabled", () => {
  for (const f of ["public/js/chart-vision.js", "netlify/lib/chart-ai.mts", "netlify/functions/chart-ai.mts", "netlify/lib/binance.mts"]) {
    const s = src(f);
    assert.doesNotMatch(s, /\/order|newOrder|\/fapi\/v1\/order|\/sapi\/|leverage\s*[:=]|marginType/i, `${f}: no order / leverage endpoint`);
    assert.doesNotMatch(s, /X-MBX-APIKEY|signature=/, `${f}: no exchange key or signed request`);
  }
  assert.match(src("netlify/lib/bitvavo.mts"), /export const TRADING_ENABLED = false;/);
  assert.match(src("netlify/lib/bitvavo.mts"), /export const WITHDRAWALS_ENABLED = false;/);
});
