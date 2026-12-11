// BTC 1h Görsel AI shown as ESKİ VERİ while the math analysis was current (live case 09.12.2026 14:48 UTC).
// The stored result was for the right coin, timeframe and newest closed 1h candle (13:00–14:00 UTC), but its
// last-candle colour check failed (VERİ UYUŞMAZLIĞI). The panel labelled that as "ESKİ VERİ", and its reload
// right after the run could read the previous hour's result. These tests pin:
//   • the newest closed 1h candle and its close time at any moment of the hour
//   • the BTC / 1h identity of the stored result and its binding to the math analysis
//   • a current-candle result that fails a data check is VERİ UYUŞMAZLIĞI (never ESKİ VERİ, never a signal)
//   • a result of an older candle is never shown as current; the panel waits for the new result after a run
//   • 15m behaves the same as before; no extra AI call for a candle that already has a result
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
import { bindVision, candleTimes } from "../public/js/chart-vision.js";
import { klineRows, pinClock } from "./chart-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p) => readFileSync(join(here, "..", p), "utf8");
const COINS = ["BTC", "ETH", "XRP", "SOL"];
const TFS = ["15m", "1h"];
const MS = { "15m": 900_000, "1h": 3_600_000 };
// Moment of the live BTC 1h test: newest closed 1h candle 13:00–14:00 UTC, newest closed 15m candle 14:30–14:45.
const NOW = Date.UTC(2026, 11, 9, 14, 48, 6, 249);
let server, dir, store, lib, vis, unpinClock;

before(async () => {
  // Fixed clock at the live case (NOW): the server stamps the Binance fetch time with the clock while the checks
  // run at NOW, so a real clock far from NOW made the data look hours old (ESKİ VERİ).
  unpinClock = pinClock(NOW);
  dir = mkdtempSync(join(tmpdir(), "blobs-v1h-"));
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

// Binance spot klines as they were at `at` (the still-forming candle included last, like Binance).
function mockBinance(at) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://localhost")) return real(url, init);
    if (u.includes("/api/v3/klines")) {
      const q = new URL(u).searchParams;
      return Response.json(klineRows(q.get("interval"), Number(q.get("limit")), q.get("endTime") ? Number(q.get("endTime")) : undefined, at));
    }
    throw new Error(`unexpected network call in test: ${new URL(u).host}`);
  };
  return { restore: () => (globalThis.fetch = real) };
}

// Model answer reading the last close correctly; `wrongColour` reproduces the live case (green on a red candle).
const modelFor = (a, wrongColour) => {
  const d = Math.sign(a.candle.close - a.candle.open);
  const colour = wrongColour ? (d < 0 ? "green" : "red") : d > 0 ? "green" : d < 0 ? "red" : "doji";
  return JSON.stringify({ trend: "UP", patterns: [], support: [a.close * 0.99], resistance: [a.close * 1.01], long_zone: null, short_zone: null, bias: "BEKLE", confidence: 55, summary: "test", last_close: a.close, last_candle: colour, volume: "HIGH" });
};

async function runVisionAt(symbol, tf, t, wrongColour = false) {
  const v = await lib.chartCandles(symbol, tf, t);
  const a = lib.analyzeCandleSet(v.candles);
  let calls = 0;
  vis.setVisionGenerator(async () => (calls++, { text: modelFor(a, wrongColour) }));
  const r = await lib.visionFor(symbol, tf, v.candles, a, t, false, v.data);
  return { r, a, v, calls: () => calls };
}

// Panel render code from index.html (AI GRAFİK ANALİZİ section, including the Vision AI run), with a DOM stub.
// `fetch` and `setTimeout` are injected; renderChartAi is replaced by a recorder of the shown state.
function panel(view, { fetch = null, wait = null } = {}) {
  const html = src("public/index.html");
  const seg = html.slice(html.indexOf("// ---------- AI GRAFİK ANALİZİ"), html.indexOf("// ---------- Wiring"));
  const els = {};
  const $ = (id) => (els[id] ??= { innerHTML: "", value: "", textContent: "", hidden: false, disabled: false, querySelectorAll: () => [] });
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const dateTR = (t) => new Date(t).toISOString().slice(5, 16);
  const statBox = (l, v) => `<div class="stat"><small>${l}</small><b>${v}</b></div>`;
  const rTxt = (r) => (r === null || r === undefined || !Number.isFinite(r) ? "—" : (r > 0 ? "+" : "") + r.toFixed(2) + "R");
  const rCls = (r) => (r > 0 ? "green" : r < 0 ? "red" : "");
  const timer = wait ?? ((fn) => (fn(), 0));
  const fn = new Function(
    "$", "esc", "dateTR", "statBox", "rTxt", "rCls", "fmtPrice", "TIMEFRAMES", "TREND_TR", "PATTERN_LABEL", "CAI_STATUS", "fetch", "setTimeout",
    `${seg}\nconst shown=[];renderChartAi=function(){shown.push(caiData?caiData.combos.map(c=>[c.key,caiVisionState(c)]):[])};\nreturn { caiRow, caiDetail, caiVisionState, caiSignal, runChartVision, shown, data: () => caiData, pending: () => caiPending, set: (d) => { caiData = d; } };`,
  );
  const api = fn($, esc, dateTR, statBox, rTxt, rCls, fmtPrice, TIMEFRAMES, TREND_TR, PATTERN_LABEL, STATUS_TR, fetch, timer);
  if (view) api.set(view);
  return { ...api, $ };
}

function detail(p, c) {
  p.$("caiSymbol").value = c.symbol;
  p.$("caiTf").value = c.tf;
  p.caiDetail();
  return p.$("caiDetail").innerHTML;
}

// Runs `fn` with the browser clock at `t`.
async function at(t, fn) {
  const real = Date.now;
  Date.now = () => t;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

// ---------------------------------------------------------------------------
// 1. Close time of the 1h candle
// ---------------------------------------------------------------------------

test("1h candle close time: at any moment of 14:00–15:00 UTC the newest closed 1h candle is 13:00–14:00 (close 14:00)", () => {
  const h13 = Date.UTC(2026, 11, 9, 13);
  for (const t of [Date.UTC(2026, 11, 9, 14, 0, 0, 1), Date.UTC(2026, 11, 9, 14, 1), NOW, Date.UTC(2026, 11, 9, 14, 59, 59, 999)]) {
    assert.equal(lib.expectedLastOpen("1h", t), h13, new Date(t).toISOString());
    assert.deepEqual(candleTimes(h13, h13 + 3_600_000 - 1, "1h"), { openTime: h13, endTime: h13 + 3_599_999, closedAt: h13 + 3_600_000 });
  }
  // At 15:00:00.000 the 14:00 candle has closed: the 13:00 candle is one candle behind.
  assert.equal(lib.expectedLastOpen("1h", Date.UTC(2026, 11, 9, 15)), Date.UTC(2026, 11, 9, 14));
  assert.equal(lib.candleLag("1h", h13, Date.UTC(2026, 11, 9, 15)), 1);
  // 15m at the same moment: 14:30–14:45 (unchanged).
  assert.equal(lib.expectedLastOpen("15m", NOW), Date.UTC(2026, 11, 9, 14, 30));
});

// ---------------------------------------------------------------------------
// 2. + 3. Live case replay, every coin and timeframe
// ---------------------------------------------------------------------------

for (const tf of TFS) {
  for (const symbol of COINS) {
    test(`${symbol} ${tf}: newest-candle result with a failed colour check → VERİ UYUŞMAZLIĞI (BEKLE), never ESKİ VERİ`, async () => {
      await reset();
      const net = mockBinance(NOW);
      try {
        const ms = MS[tf];
        const exp = lib.expectedLastOpen(tf, NOW);
        const { r, a } = await runVisionAt(symbol, tf, NOW, true);
        // Identity of the stored result: coin, timeframe, candle open / close, image of that timeframe.
        assert.deepEqual([r.ok, r.symbol, r.tf, r.candleOpenTime, r.candleCloseTime, r.data.interval, r.data.imageTo], [true, symbol, tf, exp, exp + ms - 1, tf, exp + ms - 1]);
        assert.equal(a.openTime, exp);
        assert.equal(r.dataCheck.status, "MISMATCH");
        const view = JSON.parse(JSON.stringify(await lib.chartView(NOW)));
        const c = view.combos.find((x) => x.key === `${symbol}-${tf}`);
        assert.equal(c.math.openTime, exp, "math analysis on the newest closed candle (GÜNCEL)");
        assert.equal(c.reliability.math.label, "GÜNCEL");
        assert.equal(c.binding.status, "MATCHED", "same coin, timeframe and candle");
        assert.equal(c.reliability.vision.status, "MISMATCH");
        assert.equal(c.reliability.vision.label, "VERİ UYUŞMAZLIĞI");
        assert.notEqual(c.reliability.vision.label, "ESKİ VERİ");
        assert.equal(c.visionStatus.current, false);
        assert.deepEqual([c.signal.status, c.signal.action], ["DATA", "BEKLE"]);
        await at(NOW + 5_000, () => {
          const p = panel(view);
          assert.equal(p.caiVisionState(c), "DATA");
          const row = p.caiRow(c);
          assert.match(row, /VERİ UYUŞMAZLIĞI · en son kapanan mum/);
          assert.doesNotMatch(row, /eski mum|ESKİ VERİ/);
          const out = detail(p, c);
          assert.match(out, /Görsel AI — VERİ UYUŞMAZLIĞI/);
          assert.match(out, /aynı coin, zaman dilimi ve en son kapanan mum<\/span> · <span class="red">VERİ UYUŞMAZLIĞI — Son mum yönü/);
          assert.doesNotMatch(out, /ESKİ VERİ — |Geçmiş görsel analiz \(güncel değil\)|\(tarihsel\)<\/small>/);
          assert.match(out, new RegExp(`Eşleştirme</b> · ${symbol} ${tf}`));
          assert.doesNotMatch(out, /undefined|NaN/);
        });
        // The same candle again: cached, the model is not called a second time.
        const again = await runVisionAt(symbol, tf, NOW + 60_000);
        assert.equal(again.r.cached, true);
        assert.equal(again.calls(), 0, "no extra AI call");
      } finally {
        vis.setVisionGenerator(null);
        net.restore();
      }
    });

    test(`${symbol} ${tf}: correct result → EŞLEŞTİ; one candle later the loaded result turns ESKİ VERİ, never current`, async () => {
      await reset();
      const net = mockBinance(NOW);
      try {
        const ms = MS[tf];
        await runVisionAt(symbol, tf, NOW);
        const view = JSON.parse(JSON.stringify(await lib.chartView(NOW)));
        const c = view.combos.find((x) => x.key === `${symbol}-${tf}`);
        assert.deepEqual([c.binding.status, c.reliability.vision.status, c.visionStatus.current], ["MATCHED", "CURRENT", true]);
        await at(NOW + 5_000, () => {
          const p = panel(view);
          assert.equal(p.caiVisionState(c), "CURRENT");
          assert.match(detail(p, c), /EŞLEŞTİ \(aynı coin, zaman dilimi ve en son kapanan mum\)/);
        });
        // Data still on screen after the next candle of this timeframe closed.
        const next = Math.floor(NOW / ms) * ms + ms + 1_000;
        await at(next, () => {
          const p = panel(view);
          assert.equal(p.caiVisionState(c), "STALE");
          const out = detail(p, c);
          assert.match(out, /ESKİ VERİ — en son kapanan mumun sonucu değil/);
          assert.doesNotMatch(out, /EŞLEŞTİ \(aynı coin/);
          assert.equal(p.caiSignal(c).action, "BEKLE");
        });
        // Server one candle later: the math moved on, the old result is UYUŞMAZLIK (not current).
        net.restore();
        const net2 = mockBinance(next);
        try {
          const v2 = await lib.chartView(next);
          const c2 = v2.combos.find((x) => x.key === `${symbol}-${tf}`);
          assert.equal(c2.binding.status, "CANDLE");
          assert.equal(c2.visionStatus.current, false);
        } finally {
          net2.restore();
        }
      } finally {
        vis.setVisionGenerator(null);
        net.restore();
      }
    });
  }
}

test("1h result never matches the 15m math of the same open time, and vice versa (BTC 14:00 / 13:00)", () => {
  const h13 = Date.UTC(2026, 11, 9, 13);
  const math15 = { symbol: "BTC", tf: "15m", openTime: h13, closeTime: h13 + 899_999, decision: { action: "BEKLE" } };
  const vis1h = { ok: true, schema: 2, symbol: "BTC", tf: "1h", candleOpenTime: h13, candleCloseTime: h13 + 3_599_999, data: { interval: "1h" } };
  assert.equal(bindVision(math15, vis1h, "BTC", "15m", Date.UTC(2026, 11, 9, 13, 16)).status, "UNBOUND");
  const math1h = { symbol: "BTC", tf: "1h", openTime: h13, closeTime: h13 + 3_599_999, decision: { action: "BEKLE" } };
  assert.equal(bindVision(math1h, vis1h, "BTC", "1h", NOW).status, "MATCHED");
  assert.equal(bindVision(math1h, { ...vis1h, candleCloseTime: h13 + 899_999 }, "BTC", "1h", NOW).status, "UNBOUND");
});

// ---------------------------------------------------------------------------
// 3. Reload after a Vision AI run: an old result is never used in place of the new one
// ---------------------------------------------------------------------------

test("server view reads the latest Vision AI result with strong consistency (no previous result right after a write)", () => {
  assert.match(src("netlify/lib/chart-ai.mts"), /readLatestVision\(s, tf, true\)/);
});

async function views() {
  await reset();
  const net = mockBinance(NOW);
  try {
    await runVisionAt("BTC", "1h", NOW - 3_600_000); // previous hour (12:00 candle)
    const oldView = JSON.parse(JSON.stringify(await lib.chartView(NOW)));
    const { r } = await runVisionAt("BTC", "1h", NOW);
    const newView = JSON.parse(JSON.stringify(await lib.chartView(NOW)));
    return { oldView, newView, r: JSON.parse(JSON.stringify(r)) };
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
}

function fakeFetch(r, sequence) {
  let gets = 0;
  const f = async (url) => {
    if (url === "/api/chart-ai/vision") return Response.json(r);
    if (url === "/api/chart-ai") return Response.json(sequence[Math.min(gets++, sequence.length - 1)]);
    throw new Error("unexpected " + url);
  };
  return { f, gets: () => gets };
}

test("panel BTC 1h run: the previous hour's result in the first reload is not shown; the panel reloads until the new one is there", async () => {
  const { oldView, newView, r } = await views();
  const old = oldView.combos.find((x) => x.key === "BTC-1h");
  assert.equal(old.vision.candleOpenTime, Date.UTC(2026, 11, 9, 12), "first view still has the 12:00 candle result");
  assert.equal(r.candleOpenTime, Date.UTC(2026, 11, 9, 13));
  await at(NOW + 5_000, async () => {
    const net = fakeFetch(r, [oldView, newView]);
    const p = panel(oldView, { fetch: net.f });
    p.$("caiSymbol").value = "BTC";
    p.$("caiTf").value = "1h";
    await p.runChartVision();
    assert.equal(net.gets(), 2, "reloaded once more because the first view still had the previous result");
    // While the view still carried the previous result, BTC 1h was shown as ANALİZ SÜRÜYOR, never EŞLEŞTİ.
    const first = Object.fromEntries(p.shown[1]);
    assert.equal(first["BTC-1h"], "PENDING");
    const last = Object.fromEntries(p.shown[p.shown.length - 1]);
    assert.equal(last["BTC-1h"], "CURRENT");
    assert.equal(p.pending(), null);
    assert.equal(p.data().combos.find((x) => x.key === "BTC-1h").vision.at, r.at);
    // Other charts keep their own state (15m unaffected).
    assert.equal(last["BTC-15m"], "NONE");
  });
});

test("panel BTC 1h run: when the server keeps returning the previous result, it is never shown as current and the message says so", async () => {
  const { oldView, r } = await views();
  await at(NOW + 5_000, async () => {
    const net = fakeFetch(r, [oldView]);
    const p = panel(oldView, { fetch: net.f });
    p.$("caiSymbol").value = "BTC";
    p.$("caiTf").value = "1h";
    await p.runChartVision();
    assert.equal(net.gets(), 3, "at most three reloads, no extra Vision AI call");
    const last = Object.fromEntries(p.shown[p.shown.length - 1]);
    assert.notEqual(last["BTC-1h"], "CURRENT");
    assert.match(p.$("caiMeta").textContent, /BTC 1h: yeni görsel AI sonucu kaydedildi .* önceki sonuç güncel olarak gösterilmiyor/);
  });
});

test("panel 15m run is unchanged: the new result is in the first reload, one reload only", async () => {
  await reset();
  const net = mockBinance(NOW);
  let r, view;
  try {
    r = JSON.parse(JSON.stringify((await runVisionAt("BTC", "15m", NOW)).r));
    view = JSON.parse(JSON.stringify(await lib.chartView(NOW)));
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
  await at(NOW + 5_000, async () => {
    const f = fakeFetch(r, [view]);
    const p = panel(view, { fetch: f.f });
    p.$("caiSymbol").value = "BTC";
    p.$("caiTf").value = "15m";
    await p.runChartVision();
    assert.equal(f.gets(), 1);
    assert.equal(Object.fromEntries(p.shown[p.shown.length - 1])["BTC-15m"], "CURRENT");
  });
});

test("panel: a failed or limited Vision AI run reloads once and keeps the message (no waiting for a result that was not made)", async () => {
  const { oldView } = await views();
  await at(NOW + 5_000, async () => {
    const f = fakeFetch({ ok: false, limited: true, symbol: "BTC", tf: "1h", error: "Günlük görsel AI limiti (40) doldu; matematiksel analiz geçerli." }, [oldView]);
    const p = panel(oldView, { fetch: f.f });
    p.$("caiSymbol").value = "BTC";
    p.$("caiTf").value = "1h";
    await p.runChartVision();
    assert.equal(f.gets(), 1);
    assert.match(p.$("caiMeta").textContent, /BTC 1h: Günlük görsel AI limiti/);
    assert.notEqual(Object.fromEntries(p.shown[p.shown.length - 1])["BTC-1h"], "CURRENT");
  });
});

test("safety: automatic trading, real orders and withdrawals stay disabled", () => {
  assert.match(src("netlify/lib/bitvavo.mts"), /export const TRADING_ENABLED = false;/);
  assert.match(src("netlify/lib/bitvavo.mts"), /export const WITHDRAWALS_ENABLED = false;/);
  for (const f of ["public/js/chart-vision.js", "netlify/lib/chart-ai.mts"]) {
    assert.doesNotMatch(src(f), /\/order|newOrder|\/sapi\/|withdraw|X-MBX-APIKEY|signature=/i, f);
  }
  const html = src("public/index.html");
  const seg = html.slice(html.indexOf("// ---------- AI GRAFİK ANALİZİ"), html.indexOf("// ---------- Wiring"));
  assert.doesNotMatch(seg, /\/order|withdraw/i);
});
