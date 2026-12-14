// PR #20: formation agreement (HESAPLANMADI vs a real 0 %), candle close times (UTC) of both engines, engine
// state (UYUMLU / UYUŞMUYOR / DOĞRULAMA YOK) and old-data safety.
//   • no confirmed formation → HESAPLANMADI – Doğrulanmış formasyon yok (never 0 %)
//   • confirmed formations that do not match → a real 0 %
//   • different candle close time, coin or timeframe → UYUŞMAZLIK → BEKLE
//   • math and Vision AI directions differ → UYUŞMUYOR → BEKLE; the Vision AI alone never gives LONG / SHORT
//   • old / missing / not-yet-closed data never gives LONG / SHORT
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
import { ENGINE_STATE_TR, NOT_CALCULATED_TR, classifyFormations, formationScore, patternAgreement, verifyVisionPatterns } from "../public/js/chart-consensus.js";
import { VISION_SCHEMA, bindVision, compareAnalyses, signalGate } from "../public/js/chart-vision.js";
import { klineRows } from "./chart-helpers.mjs";
import { fmtFull } from "../public/js/time.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p) => readFileSync(join(here, "..", p), "utf8");
const MS = { "15m": 900_000, "1h": 3_600_000 };
const COINS = ["BTC", "ETH", "XRP", "SOL"];
const TFS = ["15m", "1h"];
let server, dir, store, lib, vis;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-pr20-"));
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

function mockBinance() {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://localhost")) return real(url, init);
    if (u.includes("/api/v3/klines")) {
      const q = new URL(u).searchParams;
      return Response.json(klineRows(q.get("interval"), Number(q.get("limit")), q.get("endTime") ? Number(q.get("endTime")) : undefined, Date.now()));
    }
    throw new Error(`unexpected network call in test: ${new URL(u).host}`);
  };
  return { restore: () => (globalThis.fetch = real) };
}

// 13:00 UTC: the 15m candle 13:00–13:15 and the 1h candle 13:00–14:00 open at the same moment.
const T0 = Date.UTC(2026, 11, 9, 13, 0);
const nowFor = (tf) => T0 + MS[tf] + 60_000;
const mathOf = (symbol = "BTC", tf = "15m", over = {}) => {
  const { decision = {}, ...rest } = over;
  return {
    symbol,
    tf,
    openTime: T0,
    closeTime: T0 + MS[tf] - 1,
    close: 100,
    checkedAt: T0 + MS[tf] + 20_000,
    candle: { open: 99, close: 100, high: 101, low: 98 },
    trend: { direction: "UP", score: 0.6 },
    indicators: { atr: 1 },
    support: [],
    resistance: [],
    patterns: [],
    data: { interval: tf, closedOnly: true, fetchedAt: T0 + MS[tf] + 20_000 },
    ...rest,
    decision: { action: "LONG", candidate: "LONG", scores: { riskReward: 2, patternAlignment: 0 }, levels: { sl: 98, tp1: 101, tp2: 102, tp3: 103, risk: 2 }, ...decision },
  };
};
const visionOf = (symbol = "BTC", tf = "15m", over = {}) => ({
  ok: true,
  schema: VISION_SCHEMA,
  symbol,
  tf,
  candleOpenTime: T0,
  candleCloseTime: T0 + MS[tf] - 1,
  at: T0 + MS[tf] + 30_000,
  bias: "LONG",
  trend: "UP",
  patterns: [],
  support: [],
  resistance: [],
  data: { interval: tf },
  ...over,
});
const gate = (m, v, symbol = "BTC", tf = "15m", { now = nowFor(tf), dataStatus = "CURRENT" } = {}) => signalGate(m, bindVision(m, v, symbol, tf, now), symbol, tf, { dataStatus, now, vision: v });
const P = (type, status, time, dir) => ({ type, label: PATTERN_LABEL[type], dir, status, detail: "test", time });

// ---------------------------------------------------------------------------
// 1. Formation agreement: HESAPLANMADI vs a real 0 %
// ---------------------------------------------------------------------------

test("no formation: HESAPLANMADI – Doğrulanmış formasyon yok, never 0 % (two-engine and math-only score)", () => {
  const m = mathOf();
  const now = nowFor("15m");
  const f = classifyFormations(m, now);
  const pa = patternAgreement(f, verifyVisionPatterns(f, visionOf(), true));
  assert.deepEqual([pa.status, pa.score, pa.zero, pa.label], ["NOT_CALCULATED", null, false, NOT_CALCULATED_TR]);
  assert.equal(NOT_CALCULATED_TR, "HESAPLANMADI – Doğrulanmış formasyon yok");
  const fs = formationScore(m, f);
  assert.deepEqual([fs.status, fs.score, fs.label], ["NOT_CALCULATED", null, NOT_CALCULATED_TR]);
  // Only pending / rejected formations: still nothing verified → HESAPLANMADI.
  const close = m.closeTime;
  const g = classifyFormations(mathOf("BTC", "15m", { patterns: [P("DOUBLE_BOTTOM", "PENDING", close, 1), P("HAMMER", "FAILED", close, 1)] }), now);
  assert.equal(patternAgreement(g, verifyVisionPatterns(g, visionOf("BTC", "15m", { patterns: [{ type: "DOUBLE_BOTTOM", label: "x", dir: 1, confirmed: true }] }), true)).status, "NOT_CALCULATED");
  assert.equal(formationScore(m, g).status, "NOT_CALCULATED");
  // In the comparison the formation part is left out (not counted as 0 and not as 100).
  const cmp = compareAnalyses(m, visionOf(), { now });
  assert.deepEqual([cmp.patternStatus, cmp.patternScore, cmp.patternNote], ["NOT_CALCULATED", null, NOT_CALCULATED_TR]);
  assert.equal(cmp.score, 100, "decision + trend agree; the empty formation part is not scored");
  // Not the same candle → never calculated.
  const h = classifyFormations(mathOf("BTC", "15m", { patterns: [P("DOUBLE_BOTTOM", "CONFIRMED", close, 1)] }), now);
  assert.equal(patternAgreement(h, verifyVisionPatterns(h, visionOf(), false), false).status, "NOT_CALCULATED");
});

test("real 0 %: verified formations exist but do not match — reported as a real 0 %, kept apart from missing data", () => {
  const now = nowFor("15m");
  const close = T0 + MS["15m"] - 1;
  const m = mathOf("BTC", "15m", { patterns: [P("DOUBLE_BOTTOM", "CONFIRMED", close, 1)] });
  const f = classifyFormations(m, now);
  // The Vision AI saw no formation at all.
  const none = patternAgreement(f, verifyVisionPatterns(f, visionOf(), true));
  assert.deepEqual([none.status, none.score, none.zero], ["CALCULATED", 0, true]);
  assert.match(none.label, /^%0 — gerçek uyumsuzluk/);
  // The Vision AI saw another formation.
  const other = patternAgreement(f, verifyVisionPatterns(f, visionOf("BTC", "15m", { patterns: [{ type: "HAMMER", label: "x", dir: 1 }] }), true));
  assert.deepEqual([other.status, other.score, other.zero], ["CALCULATED", 0, true]);
  // The Vision AI saw it the wrong way round (rejected) → also a real 0 %.
  const wrong = patternAgreement(f, verifyVisionPatterns(f, visionOf("BTC", "15m", { patterns: [{ type: "DOUBLE_BOTTOM", label: "x", dir: -1 }] }), true));
  assert.deepEqual([wrong.status, wrong.score], ["CALCULATED", 0]);
  // A real match → 100 %.
  const same = patternAgreement(f, verifyVisionPatterns(f, visionOf("BTC", "15m", { patterns: [{ type: "DOUBLE_BOTTOM", label: "x", dir: 1 }] }), true));
  assert.deepEqual([same.status, same.score, same.zero], ["CALCULATED", 1, false]);
  // The comparison score drops for a real 0 % (but not for HESAPLANMADI).
  const cmp0 = compareAnalyses(m, visionOf(), { now });
  const cmpNone = compareAnalyses(mathOf(), visionOf(), { now });
  assert.deepEqual([cmp0.patternStatus, cmp0.patternScore, cmp0.patternZero], ["CALCULATED", 0, true]);
  assert.ok(cmp0.score < cmpNone.score);
  // Math-only score: confirmed formations against the candidate → a real 0 %; supporting ones → their %.
  const against = mathOf("BTC", "15m", { patterns: [P("DOUBLE_TOP", "CONFIRMED", close, -1)], decision: { scores: { riskReward: 2, patternAlignment: 0 } } });
  const fa = formationScore(against, classifyFormations(against, now));
  assert.deepEqual([fa.status, fa.score, fa.zero], ["CALCULATED", 0, true]);
  const pro = mathOf("BTC", "15m", { patterns: [P("DOUBLE_BOTTOM", "CONFIRMED", close, 1)], decision: { scores: { riskReward: 2, patternAlignment: 80 } } });
  assert.deepEqual([formationScore(pro, classifyFormations(pro, now)).status, formationScore(pro, classifyFormations(pro, now)).label], ["CALCULATED", "%80"]);
});

// ---------------------------------------------------------------------------
// 2. Candle close times, coins and timeframes
// ---------------------------------------------------------------------------

for (const tf of TFS) {
  for (const symbol of COINS) {
    test(`close time ${symbol} ${tf}: both close times reported in UTC; another close time, coin or timeframe → UYUŞMAZLIK → BEKLE`, () => {
      const now = nowFor(tf);
      const m = mathOf(symbol, tf);
      const ok = gate(m, visionOf(symbol, tf), symbol, tf, { now });
      assert.deepEqual([ok.status, ok.action, ok.engine.status, ok.engine.label], ["MATCHED", "LONG", "AGREE", "UYUMLU"]);
      assert.equal(ok.mathClosedAtUtc, new Date(T0 + MS[tf]).toISOString());
      assert.equal(ok.visionClosedAtUtc, new Date(T0 + MS[tf]).toISOString());
      assert.match(ok.mathClosedAtUtc, /Z$/, "UTC");
      const other = tf === "15m" ? "1h" : "15m";
      const cases = [
        ["previous candle", visionOf(symbol, tf, { candleOpenTime: T0 - MS[tf], candleCloseTime: T0 - 1 })],
        ["same open, other close", visionOf(symbol, tf, { candleCloseTime: T0 + MS[other] - 1 })],
        ["other timeframe, same open", visionOf(symbol, other, { candleCloseTime: T0 + MS[other] - 1, data: { interval: other } })],
        ...COINS.filter((c) => c !== symbol).map((c) => [`coin ${c}`, visionOf(c, tf)]),
      ];
      for (const [why, v] of cases) {
        const g = gate(m, v, symbol, tf, { now });
        assert.equal(g.status, "MISMATCH", why);
        assert.equal(g.label, "UYUŞMAZLIK", why);
        assert.equal(g.action, "BEKLE", why);
        assert.deepEqual([g.engine.status, g.engine.label], ["UNVERIFIED", "DOĞRULAMA YOK"], why);
      }
      // The math analysis of the other timeframe shown for this chart → UYUŞMAZLIK as well.
      const wrongMath = mathOf(symbol, other);
      assert.equal(gate(wrongMath, visionOf(symbol, tf), symbol, tf, { now }).status, "MISMATCH");
    });
  }
}

// ---------------------------------------------------------------------------
// 3. Engine state; the Vision AI alone never trades
// ---------------------------------------------------------------------------

test("engines: UYUMLU / UYUŞMUYOR / DOĞRULAMA YOK; every disagreement → BEKLE; Vision AI alone never LONG / SHORT", () => {
  assert.deepEqual(ENGINE_STATE_TR, { AGREE: "UYUMLU", DISAGREE: "UYUŞMUYOR", UNVERIFIED: "DOĞRULAMA YOK" });
  const m = mathOf();
  for (const v of [visionOf("BTC", "15m", { bias: "SHORT" }), visionOf("BTC", "15m", { bias: "BEKLE" }), visionOf("BTC", "15m", { trend: "DOWN" })]) {
    const g = gate(m, v);
    assert.deepEqual([g.status, g.action, g.held, g.engine.status, g.engine.label], ["DISAGREE", "BEKLE", true, "DISAGREE", "UYUŞMUYOR"]);
    assert.ok(g.engine.reasons.length > 0);
  }
  // SHORT math, LONG vision → UYUŞMUYOR → BEKLE.
  const s = mathOf("BTC", "15m", { trend: { direction: "DOWN", score: -0.6 }, decision: { action: "SHORT", candidate: "SHORT", levels: { sl: 102, tp1: 99, tp2: 98, tp3: 97 } } });
  assert.deepEqual([gate(s, visionOf()).action, gate(s, visionOf()).engine.label], ["BEKLE", "UYUŞMUYOR"]);
  // No Vision AI → DOĞRULAMA YOK → BEKLE.
  const n = gate(m, null);
  assert.deepEqual([n.action, n.engine.label], ["BEKLE", "DOĞRULAMA YOK"]);
  // The Vision AI says LONG / SHORT, the math engine BEKLE → BEKLE (never a Vision-only trade).
  for (const bias of ["LONG", "SHORT"]) {
    const w = gate(mathOf("BTC", "15m", { decision: { action: "BEKLE", levels: null } }), visionOf("BTC", "15m", { bias }));
    assert.deepEqual([w.action, w.held, w.engine.label], ["BEKLE", false, "UYUŞMUYOR"]);
  }
  // Risk / reward below 1.5 while both engines agree: UYUMLU, but still BEKLE.
  const rr = gate(mathOf("BTC", "15m", { decision: { scores: { riskReward: 1.2 } } }), visionOf());
  assert.deepEqual([rr.status, rr.action, rr.engine.label], ["RR", "BEKLE", "UYUMLU"]);
});

// ---------------------------------------------------------------------------
// 4. Old / missing / not-yet-closed data never gives LONG / SHORT
// ---------------------------------------------------------------------------

test("old data: an old math or Vision AI analysis, or one made before the candle closed, never gives LONG / SHORT", () => {
  const tf = "15m";
  const now = nowFor(tf);
  const m = mathOf();
  const cases = [
    ["math one candle behind", m, visionOf(), { now: now + MS[tf] }, "STALE"],
    ["old Vision AI (previous candle)", m, visionOf("BTC", tf, { candleOpenTime: T0 - MS[tf], candleCloseTime: T0 - 1 }), {}, "MISMATCH"],
    ["old Binance data", mathOf("BTC", tf, { data: { interval: tf, closedOnly: true, fetchedAt: now - MS[tf] - 6 * 60_000 } }), visionOf(), {}, "STALE"],
    ["math made before the candle closed", mathOf("BTC", tf, { checkedAt: T0 + MS[tf] - 1000 }), visionOf(), {}, "INCOMPLETE"],
    ["Vision AI made before the candle closed", m, visionOf("BTC", tf, { at: T0 + MS[tf] - 1000 }), {}, "INCOMPLETE"],
    ["Vision AI run time missing", m, visionOf("BTC", tf, { at: undefined }), {}, "INCOMPLETE"],
    ["Vision AI run time in the future", m, visionOf("BTC", tf, { at: now + 60_000 }), {}, "INCOMPLETE"],
    ["forming candle in the data", mathOf("BTC", tf, { data: { interval: tf, closedOnly: false, fetchedAt: now } }), visionOf(), {}, "INCOMPLETE"],
    ["missing trade levels", mathOf("BTC", tf, { decision: { levels: null } }), visionOf(), {}, "INCOMPLETE"],
    ["Vision AI data check failed", m, visionOf(), { dataStatus: "MISMATCH" }, "DATA"],
    ["Vision AI data check missing", m, visionOf(), { dataStatus: null }, "DATA"],
    ["no math analysis", null, visionOf(), {}, "NO_DATA"],
  ];
  for (const [why, mm, v, opt, status] of cases) {
    const g = gate(mm, v, "BTC", tf, opt);
    assert.equal(g.status, status, `${why}: ${g.reasons.join("; ")}`);
    assert.equal(g.action, "BEKLE", why);
    assert.notEqual(g.engine.status, "AGREE", why);
  }
});

// ---------------------------------------------------------------------------
// Server + panel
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
  const fn = new Function("$", "esc", "dateTR", "statBox", "rTxt", "rCls", "fmtPrice", "TIMEFRAMES", "TREND_TR", "PATTERN_LABEL", "CAI_STATUS", `${seg}\nreturn { caiRow, caiDetail, caiSignal, caiEngine, caiCloseCheck, set: (d) => { caiData = d; } };`);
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
const modelFor = (a, extra = {}) => {
  const d = Math.sign(a.candle.close - a.candle.open);
  return JSON.stringify({ trend: "UP", patterns: [], support: [], resistance: [], long_zone: null, short_zone: null, bias: "LONG", confidence: 60, summary: "test", last_close: a.close, last_candle: d > 0 ? "green" : d < 0 ? "red" : "doji", volume: "NORMAL", ...extra });
};

test("panel: candle close times of both engines in Amsterdam time (CET/CEST), UYUŞMAZLIK for another close, engine state, HESAPLANMADI instead of %0", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    const v = await lib.chartCandles("SOL", "1h", now);
    const a = lib.analyzeCandleSet(v.candles);
    vis.setVisionGenerator(async () => ({ text: modelFor(a) }));
    await lib.visionFor("SOL", "1h", v.candles, a, now, false, v.data);
    const view = JSON.parse(JSON.stringify(await lib.chartView(now)));
    const c = view.combos.find((x) => x.key === "SOL-1h");
    assert.ok(c.formationScore && c.formationScore.status);
    assert.ok(["AGREE", "DISAGREE", "UNVERIFIED"].includes(c.signal.engine.status));
    const ams = (t) => fmtFull(t); // Amsterdam time with CET / CEST (stored values stay UTC)
    let p = panel(view);
    let out = detail(p, c);
    assert.match(out, /Mum kapanış zamanı<\/b> · saatler Amsterdam saatiyle \(CET\/CEST\) gösterilir; kayıtlar UTC olarak saklanır/);
    assert.ok(out.includes(`Matematik motoru</td><td>SOL · 1h · kapanış <b>${ams(c.math.closeTime + 1)}</b></td>`), "math close in Amsterdam time");
    assert.ok(out.includes(`Görsel AI</td><td>SOL · 1h · kapanış <b>${ams(c.vision.candleCloseTime + 1)}</b></td>`), "vision close in Amsterdam time");
    assert.match(ams(c.math.closeTime + 1), / CES?T$/);
    assert.doesNotMatch(out, / UTC<\/b>/);
    assert.match(out, /Coin \/ zaman dilimi \/ kapanış<\/td><td class="green"><b>EŞLEŞTİ<\/b>/);
    assert.match(out, /Motorların uyum durumu<\/td><td class="(green|red|warn)"><b>(UYUMLU|UYUŞMUYOR|DOĞRULAMA YOK)<\/b>/);
    assert.doesNotMatch(out, /undefined|NaN/);
    // No confirmed formation → "HESAPLANMADI", never "%0".
    c.formations = { confirmed: [], unconfirmed: [], rejected: [] };
    c.formationScore = { status: "NOT_CALCULATED", score: null, zero: false };
    out = detail(panel(view), c);
    assert.match(out, /<small>Formasyon uyumu<\/small><b><span class="muted">HESAPLANMADI<\/span> <small>Doğrulanmış formasyon yok<\/small><\/b>/);
    assert.doesNotMatch(out, /<small>Formasyon uyumu<\/small><b>%0/);
    // Real 0 % is shown as such.
    c.formationScore = { status: "CALCULATED", score: 0, zero: true };
    assert.match(detail(panel(view), c), /<small>Formasyon uyumu<\/small><b><span class="red">%0<\/span> <small>gerçek uyumsuzluk<\/small>/);
    // Force both engines to agree on a LONG: UYUMLU and LONG.
    c.math.decision.action = "LONG";
    c.math.decision.scores.riskReward = 2;
    c.math.trend.direction = "UP";
    c.vision.bias = "LONG";
    c.vision.trend = "UP";
    c.visionStatus.dataStatus = "CURRENT";
    c.signal = { ...c.signal, status: "MATCHED", action: "LONG", mathAction: "LONG" };
    p = panel(view);
    assert.deepEqual([p.caiSignal(c).action, p.caiEngine(c).label], ["LONG", "UYUMLU"]);
    assert.match(p.caiRow(c), /<span class="tag buy">LONG<\/span>[\s\S]*<small class="green" title="Motorların uyum durumu \(matematik \/ görsel AI\)">UYUMLU<\/small>/);
    // Directions differ → UYUŞMUYOR → BEKLE.
    c.vision.bias = "SHORT";
    p = panel(view);
    assert.deepEqual([p.caiSignal(c).action, p.caiEngine(c).label], ["BEKLE", "UYUŞMUYOR"]);
    // Another close time → UYUŞMAZLIK, BEKLE, DOĞRULAMA YOK.
    c.vision.bias = "LONG";
    c.vision.candleOpenTime -= MS["1h"];
    c.vision.candleCloseTime -= MS["1h"];
    p = panel(view);
    const k = p.caiCloseCheck(c);
    assert.equal(k.label, "UYUŞMAZLIK");
    assert.ok(k.reasons.some((r) => r.includes(`matematik ${ams(c.math.closeTime + 1)}, görsel AI ${ams(c.vision.candleCloseTime + 1)}`)));
    assert.deepEqual([p.caiSignal(c).action, p.caiSignal(c).label, p.caiEngine(c).label], ["BEKLE", "UYUŞMAZLIK", "DOĞRULAMA YOK"]);
    // Other coin / timeframe → UYUŞMAZLIK.
    c.vision.candleOpenTime += MS["1h"];
    c.vision.candleCloseTime += MS["1h"];
    c.vision.symbol = "ETH";
    assert.equal(panel(view).caiCloseCheck(c).label, "UYUŞMAZLIK");
    assert.equal(panel(view).caiSignal(c).action, "BEKLE");
    c.vision.symbol = "SOL";
    c.vision.tf = "15m";
    assert.equal(panel(view).caiCloseCheck(c).label, "UYUŞMAZLIK");
    assert.equal(panel(view).caiSignal(c).action, "BEKLE");
    // Vision AI made before the candle closed → BEKLE.
    c.vision.tf = "1h";
    c.vision.at = c.vision.candleCloseTime - 1000;
    assert.deepEqual([panel(view).caiSignal(c).action, panel(view).caiSignal(c).label], ["BEKLE", "EKSİK VERİ"]);
    // Loaded data after the next candle closed (browser clock) → ESKİ VERİ → BEKLE.
    c.vision.at = c.vision.candleCloseTime + 30_000;
    assert.equal(panel(view).caiSignal(c).action, "LONG");
    const realNow = Date.now;
    Date.now = () => now + MS["1h"];
    try {
      const s = panel(view).caiSignal(c);
      assert.deepEqual([s.action, s.label], ["BEKLE", "ESKİ VERİ"]);
    } finally {
      Date.now = realNow;
    }
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

// ---------------------------------------------------------------------------
// 6. Data safety
// ---------------------------------------------------------------------------

test("data safety: tracked decisions, statistics and Vision AI history unchanged; no order, leverage, withdrawal or key change", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    await lib.runChartAi(now, { autoVision: false });
    const before = await store.readJSON(lib.DOC_KEY, null, true);
    const v = await lib.chartCandles("BTC", "15m", now);
    const a = lib.analyzeCandleSet(v.candles);
    vis.setVisionGenerator(async () => ({ text: modelFor(a, { bias: "SHORT" }) }));
    await lib.visionFor("BTC", "15m", v.candles, a, now, false, v.data);
    const histBefore = await lib.readVisionHistory("BTC", "15m", now);
    const view1 = await lib.chartView(now + 1000);
    await lib.chartView(now + 2000);
    const after = await store.readJSON(lib.DOC_KEY, null, true);
    assert.deepEqual(after.records, before.records, "tracked decisions unchanged");
    assert.deepEqual(after.ledger ?? [], before.ledger ?? [], "statistics ledger unchanged");
    assert.deepEqual(await lib.readVisionHistory("BTC", "15m", now), histBefore, "Vision AI history unchanged");
    assert.ok(view1.live && view1.live.overall, "performance statistics still served");
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
  for (const f of ["public/js/chart-consensus.js", "public/js/chart-vision.js", "netlify/lib/chart-ai.mts"]) {
    const s = src(f);
    assert.doesNotMatch(s, /\/order|newOrder|\/fapi\/v1\/order|\/sapi\/|leverage\s*[:=]|marginType|withdraw/i, `${f}: no order / leverage / withdrawal`);
    assert.doesNotMatch(s, /X-MBX-APIKEY|signature=|API_KEY|API_SECRET/, `${f}: no exchange key`);
  }
  assert.match(src("netlify/lib/bitvavo.mts"), /export const TRADING_ENABLED = false;/);
  assert.match(src("netlify/lib/bitvavo.mts"), /export const WITHDRAWALS_ENABLED = false;/);
  assert.match(src("public/index.html"), /<tr><td>Otomatik işlem<\/td><td class="green">KAPALI<\/td><\/tr>/);
});
