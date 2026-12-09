// Final safety check of PR #19 / #20: the four binding states of a Vision AI result.
//   MATCHED  same coin, timeframe and newest closed candle → the only state that is compared as current
//   STALE    same candle as the math analysis, but a newer candle has closed since (both results old)
//   UNBOUND  coin, timeframe or candle times missing / different, or written by an older version
//   CANDLE   math and Vision AI analysed different candles
// Only MATCHED (with passed data checks) may show an agreement label, a score, a verified (ONAYLI) Vision AI formation
// or a LONG / SHORT. STALE, UNBOUND and CANDLE are never UYUMLU, never verified, never a real 0 % and always BEKLE.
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
import { classifyFormations, patternAgreement, verifyVisionPatterns } from "../public/js/chart-consensus.js";
import { VISION_SCHEMA, bindVision, compareAnalyses, signalGate } from "../public/js/chart-vision.js";
import { klineRows } from "./chart-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p) => readFileSync(join(here, "..", p), "utf8");
const MS = { "15m": 900_000, "1h": 3_600_000 };
let server, dir, store, lib, vis;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-binding-states-"));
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
});

async function reset() {
  const { blobs } = await store.store().list();
  await Promise.all(blobs.map((b) => store.store().delete(b.key)));
}

// Binance mock; `fail()` true → HTTP 500 (the stored analysis then stays and gets old).
function mockBinance(fail = () => false) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://localhost")) return real(url, init);
    if (u.includes("/api/v3/klines")) {
      if (fail()) return new Response("fail", { status: 500 });
      const q = new URL(u).searchParams;
      return Response.json(klineRows(q.get("interval"), Number(q.get("limit")), q.get("endTime") ? Number(q.get("endTime")) : undefined, Date.now()));
    }
    throw new Error(`unexpected network call in test: ${new URL(u).host}`);
  };
  return { restore: () => (globalThis.fetch = real) };
}

// ---------------------------------------------------------------------------
// Pure rules: one math analysis with a confirmed DOUBLE_BOTTOM; the Vision AI claims the very same formation
// ---------------------------------------------------------------------------

const TF = "15m";
const T0 = Date.UTC(2026, 11, 9, 13, 0);
const NOW = T0 + MS[TF] + 60_000; // the candle opened at T0 is the newest closed one
const math = (over = {}) => ({
  symbol: "BTC",
  tf: TF,
  openTime: T0,
  closeTime: T0 + MS[TF] - 1,
  close: 100,
  checkedAt: T0 + MS[TF] + 20_000,
  candle: { open: 99, close: 100, high: 101, low: 98 },
  trend: { direction: "UP", score: 0.6 },
  indicators: { atr: 1 },
  support: [{ price: 99 }],
  resistance: [{ price: 103 }],
  patterns: [{ type: "DOUBLE_BOTTOM", label: PATTERN_LABEL.DOUBLE_BOTTOM, dir: 1, status: "CONFIRMED", detail: "test", time: T0 + MS[TF] - 1 }],
  data: { interval: TF, closedOnly: true, fetchedAt: T0 + MS[TF] + 20_000 },
  decision: { action: "LONG", candidate: "LONG", scores: { riskReward: 2, patternAlignment: 80 }, levels: { sl: 98, tp1: 101, tp2: 102, tp3: 103 } },
  ...over,
});
const vision = (over = {}) => ({
  ok: true,
  schema: VISION_SCHEMA,
  symbol: "BTC",
  tf: TF,
  candleOpenTime: T0,
  candleCloseTime: T0 + MS[TF] - 1,
  at: T0 + MS[TF] + 30_000,
  bias: "LONG",
  trend: "UP",
  patterns: [{ type: "DOUBLE_BOTTOM", label: "x", dir: 1, confirmed: true }],
  support: [99],
  resistance: [103],
  data: { interval: TF },
  ...over,
});

// The four states, each produced by bindVision itself.
const STATES = {
  MATCHED: { m: math(), v: vision(), now: NOW },
  STALE: { m: math(), v: vision(), now: NOW + MS[TF] }, // a newer candle has closed since
  UNBOUND: { m: math(), v: vision({ symbol: "ETH" }), now: NOW },
  CANDLE: { m: math(), v: vision({ candleOpenTime: T0 - MS[TF], candleCloseTime: T0 - 1 }), now: NOW },
};

for (const [name, { m, v, now }] of Object.entries(STATES)) {
  test(`binding ${name}: comparison, formation verification, formation agreement and signal`, () => {
    const b = bindVision(m, v, "BTC", TF, now);
    assert.equal(b.status, name);
    const current = name === "MATCHED";
    // compareAnalyses with the binding.
    const cmp = compareAnalyses(m, v, { now, binding: b });
    // verifyVisionPatterns / patternAgreement: bound only when MATCHED.
    const f = classifyFormations(m, now);
    const vf = verifyVisionPatterns(f, v, b.status === "MATCHED");
    const pa = patternAgreement(f, vf); // default bound comes from the check itself
    const g = signalGate(m, b, "BTC", TF, { dataStatus: current ? "CURRENT" : "STALE", now, vision: v });
    if (current) {
      assert.equal(cmp.status, "MATCH");
      assert.equal(cmp.label, "UYUMLU");
      assert.ok(Number.isFinite(cmp.score));
      assert.deepEqual([cmp.patternStatus, cmp.patternScore], ["CALCULATED", 100]);
      assert.deepEqual(vf.confirmed.map((p) => p.type), ["DOUBLE_BOTTOM"], "verified by the math engine on this very candle");
      assert.deepEqual([pa.status, pa.score], ["CALCULATED", 1]);
      assert.deepEqual([g.status, g.action, g.engine.label], ["MATCHED", "LONG", "UYUMLU"]);
      return;
    }
    // Old or not matching: never UYUMLU, no score, no verified formation, not a real 0 %, BEKLE.
    assert.notEqual(cmp.label, "UYUMLU");
    assert.notEqual(cmp.label, "KISMEN UYUMLU");
    assert.ok(!["MATCH", "PARTIAL", "MISMATCH"].includes(cmp.status), cmp.status);
    assert.equal(cmp.label, name === "STALE" ? "ESKİ VERİ" : "UYUŞMAZLIK");
    assert.equal(cmp.score, null);
    assert.deepEqual(cmp.matches, []);
    assert.equal(cmp.current, false);
    assert.deepEqual([cmp.patternStatus, cmp.patternScore, cmp.patternZero], ["NOT_CALCULATED", null, false]);
    assert.equal(cmp.formations.vision.confirmed, 0);
    assert.equal(vf.confirmed.length, 0, "an old / foreign Vision AI formation is never ONAYLI");
    assert.equal(vf.bound, false);
    assert.deepEqual([pa.status, pa.score, pa.zero], ["NOT_CALCULATED", null, false], "not shown as verified, not as a real 0 %");
    // Even if a caller forgets to pass `bound`, an unbound check is never read as verified.
    assert.equal(patternAgreement(f, vf, true).status, "NOT_CALCULATED");
    assert.equal(g.action, "BEKLE");
    assert.equal(g.held, true);
    assert.notEqual(g.engine.status, "AGREE");
    assert.equal(g.engine.label, "DOĞRULAMA YOK");
    assert.equal(g.status, name === "STALE" ? "STALE" : "MISMATCH");
  });
}

test("binding MATCHED, but a disagreement or a failed data check: never UYUMLU / LONG", () => {
  const { m, v, now } = STATES.MATCHED;
  const b = bindVision(m, v, "BTC", TF, now);
  // The engines disagree on the same closed candle.
  const g = signalGate(m, b, "BTC", TF, { dataStatus: "CURRENT", now, vision: { ...v, bias: "SHORT" } });
  assert.deepEqual([g.action, g.engine.label], ["BEKLE", "UYUŞMUYOR"]);
  // Data check failed or missing.
  for (const ds of ["MISMATCH", "STALE", null]) {
    const d = signalGate(m, b, "BTC", TF, { dataStatus: ds, now, vision: v });
    assert.deepEqual([d.status, d.action, d.engine.label], ["DATA", "BEKLE", "DOĞRULAMA YOK"], String(ds));
  }
});

// ---------------------------------------------------------------------------
// Server view + panel: STALE, CANDLE, UNBOUND and data mismatch are never presented as UYUMLU / ONAYLI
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
  const fn = new Function("$", "esc", "dateTR", "statBox", "rTxt", "rCls", "fmtPrice", "TIMEFRAMES", "TREND_TR", "PATTERN_LABEL", "CAI_STATUS", `${seg}\nreturn { caiRow, caiDetail, caiSignal, caiEngine, caiCmpHtml, caiVisionState, set: (d) => { caiData = d; } };`);
  const api = fn($, esc, dateTR, statBox, rTxt, rCls, fmtPrice, TIMEFRAMES, TREND_TR, PATTERN_LABEL, STATUS_TR);
  api.set(view);
  return { ...api, $ };
}
const detail = (p, c) => {
  p.$("caiSymbol").value = c.symbol;
  p.$("caiTf").value = c.tf;
  p.caiDetail();
  return p.$("caiDetail").innerHTML;
};
// The comparison box of the detail (from its title to the end of the note).
const cmpBox = (html) => {
  const i = html.search(/<div class="note"><b>(Karşılaştırma|Tarihsel karşılaştırma|Matematik \/ görsel AI eşleştirmesi)/);
  return i < 0 ? "" : html.slice(i, html.indexOf("</div>", i) + 6);
};
// The model claims every formation the math engine confirmed (plus a double bottom), so a verification would show.
const modelFor = (a, extra = {}) => {
  const d = Math.sign(a.candle.close - a.candle.open);
  const claimed = a.patterns.filter((p) => p.status === "CONFIRMED" && p.dir && !p.type.startsWith("VOLUME_")).map((p) => ({ name: p.type, direction: p.dir > 0 ? "bullish" : "bearish", confirmed: true }));
  return JSON.stringify({ trend: a.trend.direction, patterns: [...claimed, { name: "DOUBLE_BOTTOM", direction: "bullish", confirmed: true }], support: [a.close * 0.99], resistance: [a.close * 1.01], long_zone: null, short_zone: null, bias: a.decision.action, confidence: 60, summary: "test", last_close: a.close, last_candle: d > 0 ? "green" : d < 0 ? "red" : "doji", volume: "NORMAL", ...extra });
};
const assertNotPresentedAsCurrent = (c, out, why) => {
  assert.ok(!["MATCH", "PARTIAL", "MISMATCH"].includes(c.comparison.status), `${why}: comparison status ${c.comparison.status}`);
  assert.notEqual(c.comparison.label, "UYUMLU", why);
  assert.equal(c.comparison.score, null, why);
  assert.deepEqual(c.comparison.matches, [], why);
  assert.equal(c.visionFormations.confirmed.length, 0, `${why}: no ONAYLI Vision AI formation`);
  assert.equal(c.signal.action, "BEKLE", why);
  assert.notEqual(c.signal.engine.status, "AGREE", why);
  const box = cmpBox(out);
  assert.ok(box, `${why}: comparison box rendered`);
  assert.doesNotMatch(box, /UYUMLU|class="green"|\(uyum \d+\/100\)/, `${why}: ${box}`);
  assert.doesNotMatch(out, /Görülen formasyon[^]*?· ONAYLI<\/span>/, `${why}: no Vision AI formation shown as ONAYLI`);
  assert.doesNotMatch(out, /undefined|NaN/, why);
};

test("server + panel STALE: an old Vision AI result of the same old candle is ESKİ VERİ — never UYUMLU, never ONAYLI, BEKLE", async () => {
  await reset();
  let down = false;
  const net = mockBinance(() => down);
  try {
    const now = Date.now();
    await lib.runChartAi(now, { autoVision: false });
    const v = await lib.chartCandles("BTC", TF, now);
    const a = lib.analyzeCandleSet(v.candles);
    vis.setVisionGenerator(async () => ({ text: modelFor(a) }));
    await lib.visionFor("BTC", TF, v.candles, a, now, false, v.data);
    // Current view first: MATCHED.
    const fresh = JSON.parse(JSON.stringify(await lib.chartView(now)));
    const c0 = fresh.combos.find((x) => x.key === `BTC-${TF}`);
    assert.equal(c0.binding.status, "MATCHED");
    // One candle later Binance is down: the stored math analysis and the Vision AI result are both on the old candle.
    down = true;
    const later = now + MS[TF];
    const view = JSON.parse(JSON.stringify(await lib.chartView(later)));
    const c = view.combos.find((x) => x.key === `BTC-${TF}`);
    assert.equal(c.binding.status, "STALE");
    assert.equal(c.comparison.status, "STALE");
    assert.equal(c.comparison.label, "ESKİ VERİ");
    assert.equal(c.comparison.patternStatus, "NOT_CALCULATED");
    assert.equal(c.signal.status, "STALE");
    assert.equal(c.reliability.disagreement.historical, true, "the disagreement report is marked as an old-candle report");
    // The panel at that later moment.
    const realNow = Date.now;
    Date.now = () => later;
    try {
      const p = panel(view);
      const out = detail(p, c);
      assertNotPresentedAsCurrent(c, out, "STALE");
      assert.match(cmpBox(out), /ESKİ VERİ — güncel değil/);
      assert.equal(p.caiSignal(c).action, "BEKLE");
      assert.equal(p.caiEngine(c).label, "DOĞRULAMA YOK");
    } finally {
      Date.now = realNow;
    }
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("server + panel CANDLE / UNBOUND / VERİ UYUŞMAZLIĞI: never UYUMLU, never ONAYLI, BEKLE", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    const v = await lib.chartCandles("ETH", TF, now);
    const a = lib.analyzeCandleSet(v.candles);
    // CANDLE: the result of the previous candle.
    const vp = await lib.chartCandles("ETH", TF, now - MS[TF]);
    const ap = lib.analyzeCandleSet(vp.candles);
    vis.setVisionGenerator(async () => ({ text: modelFor(ap) }));
    await lib.visionFor("ETH", TF, vp.candles, ap, now - MS[TF], false, vp.data);
    let view = JSON.parse(JSON.stringify(await lib.chartView(now)));
    let c = view.combos.find((x) => x.key === `ETH-${TF}`);
    assert.equal(c.binding.status, "CANDLE");
    assertNotPresentedAsCurrent(c, detail(panel(view), c), "CANDLE");
    // UNBOUND: another coin's current result stored under this chart's key.
    await reset();
    const vx = await lib.chartCandles("XRP", TF, now);
    const ax = lib.analyzeCandleSet(vx.candles);
    vis.setVisionGenerator(async () => ({ text: modelFor(ax) }));
    const rx = await lib.visionFor("XRP", TF, vx.candles, ax, now, false, vx.data);
    await store.writeJSON(lib.visionKey("ETH", TF), rx);
    view = JSON.parse(JSON.stringify(await lib.chartView(now)));
    c = view.combos.find((x) => x.key === `ETH-${TF}`);
    assert.equal(c.binding.status, "UNBOUND");
    assertNotPresentedAsCurrent(c, detail(panel(view), c), "UNBOUND");
    // MATCHED binding, but the model read another close (VERİ UYUŞMAZLIĞI).
    await reset();
    vis.setVisionGenerator(async () => ({ text: modelFor(a, { last_close: a.close * 1.05 }) }));
    await lib.visionFor("ETH", TF, v.candles, a, now, false, v.data);
    view = JSON.parse(JSON.stringify(await lib.chartView(now)));
    c = view.combos.find((x) => x.key === `ETH-${TF}`);
    assert.equal(c.binding.status, "MATCHED");
    assert.equal(c.reliability.vision.status, "MISMATCH");
    assert.equal(c.comparison.status, "DATA_MISMATCH");
    assert.equal(c.comparison.label, "VERİ UYUŞMAZLIĞI");
    assert.ok(c.comparison.unverified, "computed values kept apart, not presented");
    assertNotPresentedAsCurrent(c, detail(panel(view), c), "VERİ UYUŞMAZLIĞI");
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("server + panel MATCHED: current result is compared; after the next candle closes the panel shows ESKİ VERİ, not UYUMLU", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    const v = await lib.chartCandles("SOL", TF, now);
    const a = lib.analyzeCandleSet(v.candles);
    vis.setVisionGenerator(async () => ({ text: modelFor(a) }));
    await lib.visionFor("SOL", TF, v.candles, a, now, false, v.data);
    const view = JSON.parse(JSON.stringify(await lib.chartView(now)));
    const c = view.combos.find((x) => x.key === `SOL-${TF}`);
    assert.equal(c.binding.status, "MATCHED");
    assert.equal(c.visionStatus.current, true);
    assert.ok(["MATCH", "PARTIAL", "MISMATCH"].includes(c.comparison.status));
    // Every Vision AI formation the math engine confirmed on this candle is ONAYLI; the rest is not.
    const mathConfirmed = new Set(c.formations.confirmed.filter((p) => p.dir).map((p) => p.type));
    for (const p of c.visionFormations.confirmed) assert.ok(mathConfirmed.has(p.type), p.type);
    // The model agrees with the math decision and trend → UYUMLU only when the math engine says LONG / SHORT itself.
    if (c.signal.status === "MATCHED") assert.equal(c.signal.engine.label, "UYUMLU");
    // Same loaded data after the next candle closed (browser clock): ESKİ VERİ, no agreement label, BEKLE.
    const realNow = Date.now;
    Date.now = () => now + MS[TF];
    try {
      const p = panel(view);
      assert.equal(p.caiVisionState(c), "STALE");
      const box = cmpBox(detail(p, c));
      assert.match(box, /ESKİ VERİ — güncel değil/);
      assert.doesNotMatch(box, /UYUMLU|class="green"|\(uyum \d+\/100\)/);
      assert.equal(p.caiSignal(c).action, "BEKLE");
      assert.notEqual(p.caiEngine(c).label, "UYUMLU");
    } finally {
      Date.now = realNow;
    }
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

// ---------------------------------------------------------------------------
// Data safety
// ---------------------------------------------------------------------------

test("data safety: tracked decisions, statistics and Vision AI history unchanged by every binding state; trading and withdrawals off", async () => {
  await reset();
  let down = false;
  const net = mockBinance(() => down);
  try {
    const now = Date.now();
    await lib.runChartAi(now, { autoVision: false });
    const v = await lib.chartCandles("BTC", TF, now);
    const a = lib.analyzeCandleSet(v.candles);
    vis.setVisionGenerator(async () => ({ text: modelFor(a, { bias: "SHORT" }) }));
    await lib.visionFor("BTC", TF, v.candles, a, now, false, v.data);
    const before = await store.readJSON(lib.DOC_KEY, null, true);
    const histBefore = await lib.readVisionHistory("BTC", TF, now);
    await lib.chartView(now);
    down = true;
    await lib.chartView(now + MS[TF]);
    const after = await store.readJSON(lib.DOC_KEY, null, true);
    assert.deepEqual(after.records, before.records);
    assert.deepEqual(after.ledger ?? [], before.ledger ?? []);
    assert.deepEqual(await lib.readVisionHistory("BTC", TF, now), histBefore);
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
  for (const f of ["public/js/chart-consensus.js", "public/js/chart-vision.js", "netlify/lib/chart-ai.mts"]) {
    assert.doesNotMatch(src(f), /\/order|newOrder|\/fapi\/v1\/order|\/sapi\/|leverage\s*[:=]|marginType|withdraw/i, f);
    assert.doesNotMatch(src(f), /X-MBX-APIKEY|signature=/, f);
  }
  assert.match(src("netlify/lib/bitvavo.mts"), /export const TRADING_ENABLED = false;/);
  assert.match(src("netlify/lib/bitvavo.mts"), /export const WITHDRAWALS_ENABLED = false;/);
});
