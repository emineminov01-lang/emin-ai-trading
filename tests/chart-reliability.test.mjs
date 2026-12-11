// PR #15 reliability tests: real Binance volume, 15m / 1h alignment, LONG/SHORT checklist, Vision AI data check
// (same candle, same close → GÜNCEL / ESKİ VERİ / VERİ UYUŞMAZLIĞI), math vs Vision disagreement report, costs,
// net statistics, learned vs non-learning engine, walk-forward leakage, history preservation and the panel.
// Binance and the Vision model are mocked; Blobs runs locally. No real network call is made.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BlobsServer } from "@netlify/blobs/server";
import { TIMEFRAMES, fmtPrice } from "../public/js/engine.js";
import { DECISION_RULES, PATTERN_LABEL, STATUS_TR, TREND_TR, analyzeAt, buildContext, decide, summarizeChart } from "../public/js/chart-patterns.js";
import { COSTS, MIN_RELIABLE_N, buildDataset, calibration, compareEngines, datasetTable, htfSeries, htfTrendAt, learnCombo, learnFromTrades, maxDrawdown, mtfBreakdown, netSeries, netStats, simulateTrades, tradeCostR, walkForward } from "../public/js/chart-learning.js";
import { parseVisionResponse } from "../public/js/chart-vision.js";
import * as rel from "../public/js/chart-reliability.js";
import { candle, klineRows, pinClock, randomCandles, warmup, zigzag } from "./chart-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p) => readFileSync(join(here, "..", p), "utf8");
const W = warmup(260);
const at = (cs, i) => analyzeAt(buildContext(cs), i);

// ---------------------------------------------------------------------------
// Volume (real candle volume, 20-candle average)
// ---------------------------------------------------------------------------

test("volume: 20-candle average and ratio equal the engine's; breakout and retest volume confirmation explained", () => {
  const pts = [...W, [271, 101.1], [272, 102]];
  const cs = zigzag(pts, { vol: { 272: 250 } });
  const a = at(cs, 272);
  const v = rel.volumeReport(cs, 272, a);
  assert.equal(v.avg20, 100, "average of the 20 candles before the analysed one");
  assert.equal(v.current, 250);
  assert.equal(v.ratio, 2.5);
  assert.equal(v.ratio, a.indicators.volume.ratio, "same as the math engine");
  assert.equal(v.state, "SPIKE");
  const b = v.breakouts.find((x) => x.type === "BREAKOUT_UP");
  assert.equal(b.confirmed, true);
  assert.equal(b.min, rel.BREAKOUT_VOLUME_MIN);
  assert.ok(v.lines.some((l) => /hacim onayı VAR/.test(l)));
  // Same breakout without volume: not confirmed, and the explanation says so.
  const weak = zigzag(pts);
  const wv = rel.volumeReport(weak, 272, at(weak, 272));
  assert.equal(wv.breakouts.find((x) => x.type === "BREAKOUT_UP").confirmed, false);
  assert.ok(wv.lines.some((l) => /hacim onayı YOK \(en az 1\.2× gerekir\)/.test(l)));
  // Retest: the original breakout candle is found and its volume reported.
  const rcs = zigzag([...W, [271, 101.1], [272, 102], [276, 101.4], [277, 101.9]], { vol: { 272: 250 } });
  const rv = rel.volumeReport(rcs, 277, at(rcs, 277));
  const rt = rv.breakouts.find((x) => x.type === "RETEST_SUPPORT");
  assert.ok(rt, "retest reported");
  assert.equal(rt.breakoutRatio, 2.5);
  assert.equal(rt.breakoutConfirmed, true);
  // Weak volume: explained in the decision reasoning.
  const quiet = zigzag(W, { vol: Object.fromEntries([[259, 30]]) });
  const qv = rel.volumeReport(quiet, 259, at(quiet, 259));
  assert.equal(qv.state, "WEAK");
  assert.ok(qv.lines.some((l) => /Hacim zayıf/.test(l)));
  assert.ok(qv.lines.some((l) => /hacim onayı yok/.test(l)));
  assert.equal(rel.volumeAverage(cs, 5), null, "fewer than 20 earlier candles → no average");
});

// ---------------------------------------------------------------------------
// 15m / 1h trend alignment and the LONG/SHORT checklist
// ---------------------------------------------------------------------------

test("15m / 1h: aligned, neutral, conflict (TREND FARKLI, information only); higher timeframe support only for 15m", () => {
  assert.equal(rel.trendAlignment("UP", "UP").status, "ALIGNED");
  assert.equal(rel.trendAlignment("DOWN", "DOWN").status, "ALIGNED");
  assert.equal(rel.trendAlignment("UP", "SIDEWAYS").status, "NEUTRAL");
  const c = rel.trendAlignment("UP", "DOWN");
  assert.equal(c.status, "CONFLICT");
  // A trend difference between two separately analysed timeframes is not a data mismatch.
  assert.equal(c.label, "TREND FARKLI (15m / 1h)");
  assert.equal(rel.trendAlignment(null, "UP").status, "UNKNOWN");
  assert.equal(rel.higherTfCheck("15m", "LONG", "UP").status, "SUPPORT");
  assert.equal(rel.higherTfCheck("15m", "LONG", "DOWN").status, "AGAINST");
  assert.equal(rel.higherTfCheck("15m", "SHORT", "SIDEWAYS").status, "NEUTRAL");
  assert.equal(rel.higherTfCheck("1h", "LONG", "DOWN").status, "NA", "1h is the highest analysed timeframe");
  // A stale 1h analysis is not used as confirmation.
  const now = Date.UTC(2026, 11, 8, 12, 20);
  const m15 = { openTime: rel.expectedOpen("15m", now), trend: { direction: "UP", score: 0.6 }, decision: { candidate: "LONG" } };
  const m1hOld = { openTime: rel.expectedOpen("1h", now) - 3_600_000, trend: { direction: "UP", score: 0.6 } };
  const r = rel.mtfReport("15m", m15, m1hOld, now);
  assert.deepEqual(r.stale, ["1h"]);
  assert.equal(r.higher.status, "UNKNOWN");
  const m1h = { ...m1hOld, openTime: rel.expectedOpen("1h", now), trend: { direction: "DOWN", score: -0.6 } };
  const r2 = rel.mtfReport("15m", m15, m1h, now);
  assert.equal(r2.status, "CONFLICT");
  assert.equal(r2.higher.status, "AGAINST");
});

function decisionBase({ trend = 0.8, patterns = [], rsi = 60, hist = 0.5, ratio = 1.4, bull = true, support = [], resistance = [], close = 100, atr = 1 } = {}) {
  const pats = patterns.map((p) => ({ label: PATTERN_LABEL[p.type] ?? p.type, detail: "test", weight: p.weight ?? 0.6, index: 0, time: 0, ...p }));
  return {
    openTime: 0,
    closeTime: 899_999,
    close,
    indicators: { ema20: 101, ema50: 100, ema200: 99, rsi, macd: { line: 1, signal: 0.5, hist }, atr, bb: { pctB: 0.6 }, volume: { ratio, label: "ARTIŞ", state: "NORMAL" } },
    trend: { score: trend, emaScore: 1, structure: "UP", label: "YÜKSELİŞ", labels: ["HH", "HL"], direction: trend >= 0.3 ? "UP" : trend <= -0.3 ? "DOWN" : "SIDEWAYS" },
    levels: { support, resistance, nearestSupport: support[0] ?? null, nearestResistance: resistance[0] ?? null },
    patterns: pats,
    confirmed: pats.filter((p) => p.status === "CONFIRMED"),
    pending: pats.filter((p) => p.status === "PENDING"),
    swingLow: close - 1.5 * atr,
    swingHigh: close + 1.5 * atr,
    candle: { open: bull ? close - 0.5 : close + 0.5, high: close + 1, low: close - 1, close, volume: 100 },
  };
}
const withDecision = (b) => ({ ...b, decision: decide(b) });

test("checklist: seven LONG/SHORT conditions; higher timeframe lowers only the adjusted score, never the decision", () => {
  const b = withDecision(decisionBase({ patterns: [{ type: "BREAKOUT_UP", dir: 1, status: "CONFIRMED" }] }));
  const m = summarizeChart(b);
  assert.equal(m.decision.action, "LONG");
  const keys = ["trend", "pattern", "momentum", "volume", "levels", "rr", "htf"];
  const up = rel.decisionChecklist(m, { mtf: { higher: rel.higherTfCheck("15m", "LONG", "UP"), stale: [] } });
  assert.deepEqual(up.checks.map((c) => c.key), keys);
  assert.equal(up.grade, "STRONG");
  assert.equal(up.adjustedConfidence, m.decision.scores.confidence);
  const against = rel.decisionChecklist(m, { mtf: { higher: rel.higherTfCheck("15m", "LONG", "DOWN"), stale: [] } });
  assert.equal(against.action, "LONG", "the decision is unchanged");
  assert.equal(against.grade, "WEAK");
  assert.match(against.gradeLabel, /1h trendi aday yöne ters/);
  assert.equal(against.checks.find((c) => c.key === "htf").ok, false);
  assert.equal(against.adjustedConfidence, Math.round(m.decision.scores.confidence * rel.MTF_FACTOR.AGAINST));
  assert.ok(against.adjustedConfidence < against.rawConfidence);
  assert.match(against.scoreNote, /kalibre edilmedi/, "never presented as a win probability");
  // Poor risk/reward: BEKLE is kept and the checklist says why.
  const poor = withDecision(decisionBase({ patterns: [{ type: "BREAKOUT_UP", dir: 1, status: "CONFIRMED" }], resistance: [{ price: 101.5, touches: 3 }] }));
  const pm = summarizeChart(poor);
  assert.equal(pm.decision.action, "BEKLE");
  assert.equal(pm.decision.scores.riskReward, 0.75);
  const pc = rel.decisionChecklist(pm, { mtf: { higher: rel.higherTfCheck("15m", "LONG", "UP"), stale: [] } });
  assert.equal(pc.grade, "NO_TRADE");
  assert.equal(pc.checks.find((c) => c.key === "rr").ok, false);
  assert.match(pc.checks.find((c) => c.key === "rr").detail, /BEKLE korunur/);
  assert.ok(pc.failedBlocking.includes("rr"));
  // A resistance 0.6 ATR away (closer than the engine's target filter) is flagged as information only.
  const close = summarizeChart(withDecision(decisionBase({ patterns: [{ type: "BREAKOUT_UP", dir: 1, status: "CONFIRMED" }], resistance: [{ price: 100.6, touches: 3 }] })));
  assert.equal(close.decision.action, "LONG", "decision unchanged");
  const cc = rel.decisionChecklist(close, { mtf: { higher: rel.higherTfCheck("15m", "LONG", "UP"), stale: [] } });
  assert.equal(cc.checks.find((c) => c.key === "levels").ok, false);
  assert.equal(cc.checks.find((c) => c.key === "levels").blocking, false);
  assert.equal(cc.grade, "MEDIUM");
  // The engine's rules are untouched.
  assert.deepEqual(DECISION_RULES, { minComposite: 0.35, minRR: 1.5, minVolume: 0.3, rsiLongMax: 75, rsiShortMin: 25 });
});

// ---------------------------------------------------------------------------
// Vision AI data check and disagreement report
// ---------------------------------------------------------------------------

const NOW = Date.UTC(2026, 11, 8, 12, 20, 30);
const OPEN = rel.expectedOpen("15m", NOW);
const mathAt = (openTime = OPEN, close = 100) => ({
  openTime,
  closeTime: openTime + 899_999,
  close,
  candle: { open: close - 0.4, close },
  trend: { direction: "SIDEWAYS", score: 0.1, emaScore: 0.3, structure: "MIXED" },
  indicators: { atr: 1, volume: { state: "WEAK", ratio: 0.5 } },
  patterns: [
    { type: "DOUBLE_BOTTOM", status: "PENDING", dir: 1 },
    { type: "DOJI", status: "CONFIRMED", dir: 0 },
  ],
  support: [{ price: 99 }],
  resistance: [{ price: 101.5 }],
  nearestSupport: 99,
  nearestResistance: 101.5,
  decision: { action: "BEKLE", candidate: "LONG", blockers: ["Hacim onayı yok", "Risk/ödül yetersiz (0.65 < 1.5)"], scores: { confidence: 30 } },
});
const visionAt = (openTime = OPEN, extra = {}) => ({
  ok: true,
  bias: "LONG",
  trend: "SIDEWAYS",
  patterns: [
    { type: "DOUBLE_BOTTOM", confirmed: true, dir: 1 },
    { type: "HAMMER", confirmed: true, dir: 1 },
  ],
  support: [99.2, 100.3],
  resistance: [104],
  summary: "İkili dip görülüyor",
  readClose: 100.05,
  lastCandle: "UP",
  volume: "HIGH",
  candleOpenTime: openTime,
  candleCloseTime: openTime + 899_999,
  data: { imageTo: openTime + 899_999, lastClose: 100, mathClose: 100, lastCandleDir: 1 },
  ...extra,
});

test("same candle timestamp and close: GÜNCEL; older candle: ESKİ VERİ; image / close / colour mismatch: VERİ UYUŞMAZLIĞI", () => {
  const ok = rel.visionDataCheck(mathAt(), visionAt(), "15m", NOW);
  assert.equal(ok.status, "CURRENT");
  assert.equal(ok.label, "GÜNCEL");
  assert.equal(ok.current, true);
  assert.ok(ok.checks.filter((c) => c.ok !== null).every((c) => c.ok), JSON.stringify(ok.checks));
  // Vision AI from the previous candle: old data, kept as history, never current.
  const old = rel.visionDataCheck(mathAt(), visionAt(OPEN - 900_000, { data: { imageTo: OPEN - 1, lastClose: 99.5, mathClose: 99.5, lastCandleDir: 1 }, readClose: 99.5 }), "15m", NOW);
  assert.equal(old.status, "STALE");
  assert.equal(old.label, "ESKİ VERİ");
  assert.equal(old.current, false);
  // The close the model read is 2 % away from Binance.
  const off = rel.visionDataCheck(mathAt(), visionAt(OPEN, { readClose: 102 }), "15m", NOW);
  assert.equal(off.status, "MISMATCH");
  assert.equal(off.label, "VERİ UYUŞMAZLIĞI");
  assert.equal(off.checks.find((c) => c.key === "readClose").ok, false);
  // Within the 0.3 % tolerance → fine.
  assert.equal(rel.visionDataCheck(mathAt(), visionAt(OPEN, { readClose: 100.2 }), "15m", NOW).status, "CURRENT");
  // The image did not end at the analysed candle.
  assert.equal(rel.visionDataCheck(mathAt(), visionAt(OPEN, { data: { imageTo: OPEN - 1, lastClose: 100 } }), "15m", NOW).status, "MISMATCH");
  // The image's last close differs from the math close of the same candle.
  assert.equal(rel.visionDataCheck(mathAt(), visionAt(OPEN, { data: { imageTo: OPEN + 899_999, lastClose: 100.4 } }), "15m", NOW).status, "MISMATCH");
  // Wrong last-candle colour.
  assert.equal(rel.visionDataCheck(mathAt(), visionAt(OPEN, { lastCandle: "DOWN" }), "15m", NOW).status, "MISMATCH");
  // Newer than the math analysis (math refresh failed): not current.
  const newer = rel.visionDataCheck(mathAt(OPEN - 900_000), visionAt(), "15m", NOW);
  assert.equal(newer.status, "MISMATCH");
  // Math analysis behind too: Vision on the math candle but not the newest closed one → ESKİ VERİ.
  assert.equal(rel.visionDataCheck(mathAt(OPEN - 900_000), visionAt(OPEN - 900_000, { data: { imageTo: OPEN - 1, lastClose: 100 } }), "15m", NOW).status, "STALE");
  // Results without the data-check fields (stored before PR #15) cannot be verified → never current.
  const legacy = visionAt(OPEN, { readClose: undefined, lastCandle: undefined, volume: undefined });
  const lg = rel.visionDataCheck(mathAt(), legacy, "15m", NOW);
  assert.equal(lg.status, "MISMATCH");
  assert.equal(lg.current, false);
  assert.match(lg.checks.find((c) => c.key === "readClose").detail, /eski kayıt/);
  // An old candle without those fields stays ESKİ VERİ (history), also not current.
  assert.equal(rel.visionDataCheck(mathAt(), visionAt(OPEN - 900_000, { readClose: undefined, lastCandle: undefined, volume: undefined }), "15m", NOW).status, "STALE");
  assert.equal(rel.visionDataCheck(mathAt(), { ok: false }, "15m", NOW).status, "NONE");
});

test("Vision AI fields: missing or invalid last_close / last_candle / volume → VERİ UYUŞMAZLIĞI with the reason, never current", () => {
  const range = { min: 95, max: 106 };
  const answer = (extra = {}) => ({ trend: "SIDEWAYS", patterns: [], support: [], resistance: [], bias: "LONG", confidence: 60, summary: "x", last_close: 100, last_candle: "green", volume: "HIGH", ...extra });
  const run = (extra) => {
    const parsed = parseVisionResponse(JSON.stringify(answer(extra)), range);
    return { parsed, check: rel.visionDataCheck(mathAt(), { ...parsed, candleOpenTime: OPEN, candleCloseTime: OPEN + 899_999, data: { imageTo: OPEN + 899_999, lastClose: 100, mathClose: 100, lastCandleDir: 1 } }, "15m", NOW) };
  };
  const good = run({});
  assert.deepEqual(good.parsed.fieldIssues, []);
  assert.equal(good.check.status, "CURRENT");
  const cases = [
    [{ last_close: undefined }, "last_close", "MISSING", "readClose", /eksik/],
    [{ last_close: null }, "last_close", "MISSING", "readClose", /eksik/],
    [{ last_close: "abc" }, "last_close", "INVALID", "readClose", /geçersiz/],
    [{ last_close: 5 }, "last_close", "INVALID", "readClose", /geçersiz/], // outside the drawn price range
    [{ last_candle: undefined }, "last_candle", "MISSING", "lastCandle", /eksik/],
    [{ last_candle: "blue" }, "last_candle", "INVALID", "lastCandle", /geçersiz/],
    [{ volume: undefined }, "volume", "MISSING", "volumeField", /eksik/],
    [{ volume: "LOTS" }, "volume", "INVALID", "volumeField", /geçersiz/],
  ];
  for (const [extra, field, issue, key, re] of cases) {
    const { parsed, check } = run(extra);
    assert.deepEqual(parsed.fieldIssues, [{ field, issue }], JSON.stringify(extra));
    assert.equal(check.status, "MISMATCH", JSON.stringify(extra));
    assert.equal(check.label, "VERİ UYUŞMAZLIĞI");
    assert.equal(check.current, false);
    const c = check.checks.find((x) => x.key === key);
    assert.equal(c.ok, false);
    assert.match(c.detail, re);
  }
});

test("disagreement report: math BEKLE vs Vision LONG, both sideways, no volume, R/R 0.65 — every question answered", () => {
  const vol = { state: "WEAK", ratio: 0.5, label: "ZAYIF" };
  const d = rel.disagreementReport(mathAt(), visionAt(), { volume: vol, stale: ["öğrenme raporu 5 saat önce oluşturuldu"] });
  assert.equal(d.differs, true);
  assert.equal(d.finalDecision, "BEKLE", "the math engine's decision stays");
  assert.match(d.rule, /görsel AI kararı hiçbir zaman değiştirmez/);
  // Why the decisions differ.
  assert.equal(d.decision.math, "BEKLE");
  assert.equal(d.decision.vision, "LONG");
  assert.ok(d.decision.why.some((x) => /aday yönü de LONG/.test(x)));
  assert.ok(d.decision.why.some((x) => /Hacim onayı yok/.test(x)));
  assert.ok(d.decision.why.some((x) => /Risk\/ödül yetersiz \(0\.65 < 1\.5\)/.test(x)));
  assert.ok(d.decision.why.some((x) => /kurallarını uygulamaz/.test(x)));
  // Trend: the same (YATAY).
  assert.equal(d.trend.math, "SIDEWAYS");
  assert.equal(d.trend.vision, "SIDEWAYS");
  assert.ok(d.trend.why.some((x) => /Trend aynı/.test(x)));
  // Common patterns, only-math, only-vision and status differences.
  assert.deepEqual(d.patterns.common.map((p) => p.type), ["DOUBLE_BOTTOM"]);
  assert.equal(d.patterns.statusDiff.length, 1, "math PENDING, vision says confirmed");
  assert.deepEqual(d.patterns.onlyMath.map((p) => p.type), ["DOJI"]);
  assert.deepEqual(d.patterns.onlyVision.map((p) => p.type), ["HAMMER"]);
  // Levels: 99.2 near math support 99; 100.3 is a "support" above the close (wrong side); 104 far from 101.5.
  const lv = Object.fromEntries(d.levels.items.map((x) => [x.price, x]));
  assert.equal(lv[99.2].ok, true);
  assert.equal(lv[100.3].wrongSide, true);
  assert.match(lv[100.3].verdict, /yanlış tarafta/);
  assert.equal(lv[104].ok, false);
  assert.equal(lv[104].distAtr, 2.5);
  assert.deepEqual(d.levels.unseenMath.map((x) => x.price), [101.5]);
  // Volume: numerical WEAK vs visual HIGH → opposite.
  assert.equal(d.volume.math, "LOW");
  assert.equal(d.volume.vision, "HIGH");
  assert.ok(d.volume.why.some((x) => /ZIT/.test(x)));
  // Stale data listed.
  assert.ok(d.summary.some((x) => /Güncel olmayan veri: öğrenme raporu/.test(x)));
  // Same everything → no difference.
  const same = rel.disagreementReport(
    { ...mathAt(), decision: { action: "LONG", candidate: "LONG", blockers: [] }, patterns: [{ type: "HAMMER", status: "CONFIRMED", dir: 1 }], support: [{ price: 99.2 }], resistance: [{ price: 104 }], indicators: { atr: 1, volume: { state: "SPIKE", ratio: 1.8 } } },
    visionAt(OPEN, { patterns: [{ type: "HAMMER", confirmed: true, dir: 1 }], support: [99.2], resistance: [104] }),
    { volume: { state: "SPIKE", ratio: 1.8 } },
  );
  assert.equal(same.differs, false);
  assert.equal(rel.disagreementReport(null, visionAt()), null);
});

test("vision parsing: the close, last-candle colour and volume read from the image; prompt no longer gives the close", () => {
  const v = parseVisionResponse(JSON.stringify({ trend: "UP", patterns: [], support: [], resistance: [], bias: "BEKLE", confidence: 50, summary: "x", last_close: "100,5", last_candle: "red", volume: "high" }), { min: 95, max: 106 });
  assert.equal(v.readClose, 100.5);
  assert.equal(v.lastCandle, "DOWN");
  assert.equal(v.volume, "HIGH");
  assert.equal(v.dropped, 0);
  const missing = parseVisionResponse(JSON.stringify({ trend: "UP", bias: "LONG" }), { min: 95, max: 106 });
  assert.equal(missing.readClose, null);
  assert.equal(missing.lastCandle, null);
  assert.equal(missing.volume, null);
  assert.equal(missing.dropped, 0, "missing optional fields are not counted as dropped");
  const outside = parseVisionResponse(JSON.stringify({ trend: "UP", bias: "LONG", last_close: 5 }), { min: 95, max: 106 });
  assert.equal(outside.readClose, null);
  const vm = src("netlify/lib/chart-vision.mts");
  assert.doesNotMatch(vm, /Son kapanış: \$\{meta\.lastClose\}/, "the model must read the close itself");
  assert.match(vm, /last_close: \{ type: Type\.NUMBER \}/);
  assert.match(vm, /VISION_MODEL = "gemini-3\.5-flash"/, "same Gemini model");
});

// ---------------------------------------------------------------------------
// Learning: costs, net statistics, learned vs non-learning engine, leakage
// ---------------------------------------------------------------------------

const CS = randomCandles(1600, { seed: 3 });
const DS = buildDataset(CS, "15m");

test("costs: fee and slippage per side reduce every simulated trade; net = gross − cost", () => {
  assert.deepEqual(COSTS, { feePct: 0.1, slippagePct: 0.05 });
  assert.equal(tradeCostR({ entry: 100, risk: 1 }), 0.3, "100 × 2 × 0.15 % / 1");
  assert.equal(tradeCostR({ entry: 100, sl: 98 }), 0.15);
  const trades = simulateTrades(CS, DS.analyses, "BTC", "15m");
  assert.ok(trades.length > 10);
  for (const t of trades) {
    assert.ok(t.costR > 0);
    if (t.rec.status === "OPEN") assert.equal(t.netR, null, "open trades have no result");
    else assert.ok(Math.abs(t.netR - (t.rec.r - t.costR)) < 1e-6);
  }
});

test("net statistics: count, win rate, average / total R, maximum drawdown, sample warning", () => {
  const T = (i, r) => ({ i, closeIndex: i, netR: r, costR: 0.1, rec: { status: "SL", r: r + 0.1 } });
  const st = netStats([T(1, 1), T(2, -1), T(3, -1), T(4, 2), T(5, -1), { i: 6, closeIndex: null, netR: null, rec: { status: "OPEN", r: null } }]);
  assert.equal(st.closed, 5);
  assert.equal(st.open, 1, "open trades are not counted as results");
  assert.equal(st.wins, 2);
  assert.equal(st.winRate, 0.4);
  assert.equal(st.avgR, 0);
  assert.equal(st.sumR, 0);
  assert.equal(st.maxDrawdownR, 2, "peak +1 → trough −1");
  assert.equal(st.sufficient, false);
  assert.match(st.sampleLabel, /YETERSİZ ÖRNEKLEM \(5 < 30 işlem\)/);
  assert.ok(st.winRateCI[0] < 0.4 && st.winRateCI[1] > 0.4);
  const many = netStats(Array.from({ length: 30 }, (_, k) => T(k, k % 2 ? 1 : -0.5)));
  assert.equal(many.sufficient, true);
  assert.equal(MIN_RELIABLE_N, 30);
});

test("learned vs non-learning: never 'better' without enough trades and a clear margin; worse is said plainly", () => {
  const S = (closed, avgR, se = 0.1, maxDD = 3) => ({ closed, avgR, sumR: closed * avgR, se, maxDrawdownR: maxDD });
  assert.equal(compareEngines(S(10, 0.8), S(40, 0.1)).status, "INSUFFICIENT");
  assert.match(compareEngines(S(10, 0.8), S(40, 0.1)).label, /YETERSİZ VERİ/);
  assert.match(compareEngines(S(10, -0.2), S(12, 0.1)).label, /öğrenen motor daha iyi değil/);
  assert.equal(compareEngines(S(50, 0.6, 0.1), S(60, 0.1, 0.1)).status, "BETTER");
  assert.equal(compareEngines(S(50, 0.2, 0.2), S(60, 0.1, 0.2)).status, "NOT_SIGNIFICANT");
  const worse = compareEngines(S(50, 0.05), S(60, 0.2));
  assert.equal(worse.status, "NOT_BETTER");
  assert.equal(worse.label, "ÖĞRENEN MOTOR DAHA İYİ DEĞİL");
});

test("walk-forward: both engines trade the same fold candles and trades; learning uses net results; leakage check passes", () => {
  const r = learnCombo(CS, "BTC", "15m", 1);
  const w = r.walkForward;
  assert.ok(w.testNet && w.baselineNet && w.comparison);
  assert.equal(w.integrity.ok, true);
  assert.equal(w.integrity.learnedOutsideCandidates, 0);
  assert.equal(w.integrity.baselineOutsideCandidates, 0);
  for (const f of w.integrity.folds) {
    assert.equal(f.trainInTest, 0);
    assert.equal(f.testBeforeStart, 0);
    if (f.trainLatestClose !== null) assert.ok(f.trainLatestClose < f.testStart);
  }
  // Same fold windows for both engines; the learned engine trades a subset of the same candidate trades.
  const wf = walkForward(CS, DS.analyses, "BTC", "15m");
  const pool = new Set(wf.trades.map((t) => t.rec.id));
  assert.ok(wf.picked.every((t) => pool.has(t.rec.id)) && wf.baseline.every((t) => pool.has(t.rec.id)));
  for (const f of wf.folds) assert.ok(f.testNet && f.baselineNet && Number.isFinite(f.windowTrades));
  // Gross figures are kept next to the net ones (existing reports stay comparable).
  assert.equal(w.test.closed, w.testNet.closed);
  assert.ok(w.testNet.sumR <= w.test.sumR + 1e-9, "costs can only lower the result");
  assert.equal(r.calibration.label === "KALİBRE EDİLMEDİ" || r.calibration.calibrated, true);
  assert.ok(Array.isArray(r.calibration.uncalibrated));
});

test("walk-forward leakage: changing future prices never changes what earlier folds learned", () => {
  const base = walkForward(CS, DS.analyses, "BTC", "15m");
  const f = 2; // fold #3
  const S = base.integrity.folds[f].testStart;
  // Every candle from fold #3 on is replaced with very different prices (OHLC stay consistent).
  const changed = CS.map((c, i) => {
    if (i < S) return c;
    const k = 1 + 0.06 * Math.sin(i * 1.3);
    return { ...c, open: c.open * k, high: c.high * k * 1.01, low: c.low * k * 0.99, close: c.close * k, volume: c.volume * (2 - k) };
  });
  const ds2 = buildDataset(changed, "15m");
  const other = walkForward(changed, ds2.analyses, "BTC", "15m");
  for (let k = 0; k <= f; k++) {
    assert.deepEqual(other.folds[k].learned, base.folds[k].learned, `fold ${k + 1} learned from future prices`);
    assert.equal(other.folds[k].trainClosedTrades, base.folds[k].trainClosedTrades);
  }
  // The change is real: later results differ.
  assert.notDeepEqual(other.trades.filter((t) => t.i >= S).map((t) => t.rec.r), base.trades.filter((t) => t.i >= S).map((t) => t.rec.r));
  // The 1h trend lookup only uses candles closed by then.
  const htf = [[1000, "UP"], [2000, "DOWN"]];
  assert.equal(htfTrendAt(htf, 999), null);
  assert.equal(htfTrendAt(htf, 1000), "UP");
  assert.equal(htfTrendAt(htf, 1999), "UP");
  assert.equal(htfTrendAt(htf, 2000), "DOWN");
});

test("calibration: KALİBRE EDİLMEDİ kept for every bucket below 30 trades (net results)", () => {
  const T = (confidence, r) => ({ confidence, netR: r, rec: { status: "SL", r: r + 0.2 } });
  const c = calibration([T(80, 1), T(80, -1), T(45, 1)]);
  assert.equal(c.calibrated, false);
  assert.equal(c.label, "KALİBRE EDİLMEDİ");
  assert.deepEqual(c.uncalibrated, ["0–40", "40–55", "55–70", "70–100"]);
  assert.equal(c.buckets.find((b) => b.from === 70).avgR, 0, "net R used");
});

test("chart-learning: one definition each (learnFromTrades avg, calibration wins, walkForward return, learnCombo)", () => {
  const f = src("public/js/chart-learning.js");
  const body = (name) => f.slice(f.indexOf(`export function ${name}(`), f.indexOf("\nexport function", f.indexOf(`export function ${name}(`) + 1));
  assert.equal((f.match(/export function learnCombo\(/g) ?? []).length, 1);
  assert.equal((body("learnFromTrades").match(/const avg\b/g) ?? []).length, 1);
  assert.equal((body("calibration").match(/const wins\b/g) ?? []).length, 1);
  const wf = body("walkForward");
  assert.equal((wf.match(/return \{\s*insufficient: false/g) ?? []).length, 1, "a single final return");
  assert.match(wf, /return \{\s*insufficient: false,\s*folds,\s*picked,\s*baseline,\s*trades,\s*integrity:/);
  // The returned object really carries the integrity check and the new per-fold fields.
  const r = walkForward(CS, DS.analyses, "BTC", "15m");
  assert.deepEqual(Object.keys(r), ["insufficient", "folds", "picked", "baseline", "trades", "integrity"]);
  assert.equal(r.integrity.folds.length, r.folds.length);
  for (const fo of r.folds) for (const k of ["test", "baseline", "testNet", "baselineNet", "windowTrades"]) assert.ok(k in fo, k);
});

test("gross and net statistics stay apart: gross = engine R, net = gross − costs; learning uses net", () => {
  const r = learnCombo(CS, "SOL", "15m", 1);
  const w = r.walkForward;
  const wf = walkForward(CS, DS.analyses, "SOL", "15m");
  const closed = wf.picked.filter((t) => t.rec.status !== "OPEN");
  const gross = closed.reduce((a, t) => a + t.rec.r, 0);
  const cost = closed.reduce((a, t) => a + t.costR, 0);
  assert.ok(Math.abs(w.test.sumR - gross) < 1e-3, "gross statistics use the engine's R (as before PR #15)");
  assert.ok(Math.abs(w.testNet.sumR - (gross - cost)) < 1e-3, "net = gross − costs");
  assert.equal(w.test.closed, w.testNet.closed);
  assert.ok(!("maxDrawdownR" in w.test) && "maxDrawdownR" in w.testNet, "new fields only in the net block");
  // Learning ranks thresholds by net R: a trade that wins 0.2R gross but costs 0.3R counts as a loss.
  const T = (i, conf, gross, cost) => ({ i, closeIndex: i, confidence: conf, pattern: "X", costR: cost, netR: gross - cost, rec: { status: "SL", r: gross } });
  const tr = [...[1, 2, 3, 4, 5].map((i) => T(i * 10, 30, 0.2, 0.3)), ...[6, 7, 8, 9, 10].map((i) => T(i * 10, 65, 0.5, 0.1))];
  assert.equal(learnFromTrades(tr).threshold, 40);
  assert.equal(learnFromTrades(tr).trainAvgR, 0.4);
  // Series for pooling: closed trades only, in close order, net R.
  const series = w.testSeries;
  assert.equal(series.length, w.testNet.closed);
  for (let k = 1; k < series.length; k++) assert.ok(series[k][0] >= series[k - 1][0]);
  assert.equal(maxDrawdown(series.map((x) => x[1])), w.testNet.maxDrawdownR);
  assert.deepEqual(netSeries([{ rec: { status: "OPEN", closedAt: null }, netR: null }]), []);
});

test("1h → 15m: chronological, no look-ahead — changing later 1h candles never changes earlier 15m groupings", () => {
  const H = 3_600_000;
  const start15 = 1_700_000_000_000 - (1_700_000_000_000 % H);
  const cs15 = randomCandles(1400, { seed: 21, start: start15 });
  const cs1h = randomCandles(700, { seed: 9, tf: H, start: start15 - 400 * H });
  const series = htfSeries(datasetTable(buildDataset(cs1h, "1h").rows), H);
  for (let k = 1; k < series.length; k++) assert.ok(series[k][0] > series[k - 1][0], "oldest first");
  for (const [closeTime] of series) assert.equal((closeTime + 1) % H, 0, "1h close times");
  // A 15m candle sees the 1h trend of the last 1h candle closed by its own close — never a later one.
  const t15 = cs15[800].closeTime;
  const used = series.filter(([ct]) => ct <= t15).pop();
  assert.equal(htfTrendAt(series, t15), used[1]);
  assert.ok(used[0] <= t15 && !series.some(([ct]) => ct > used[0] && ct <= t15));
  // Rewrite every 1h candle that closes after the 15m candle at index 800.
  const cut = cs1h.findIndex((c) => c.closeTime > t15);
  const changed = cs1h.map((c, i) => (i < cut ? c : { ...c, open: c.open * 1.2, high: c.high * 1.25, low: c.low * 1.15, close: c.close * (i % 2 ? 1.3 : 0.9) }));
  const series2 = htfSeries(datasetTable(buildDataset(changed, "1h").rows), H);
  assert.deepEqual(series2.filter(([ct]) => ct <= t15), series.filter(([ct]) => ct <= t15), "1h trends up to the 15m close unchanged");
  assert.notDeepEqual(series2, series, "later 1h trends did change");
  const ds15 = buildDataset(cs15, "15m");
  const trades = simulateTrades(cs15, ds15.analyses, "BTC", "15m").filter((t) => t.rec.time <= t15);
  const group = (srs) => trades.map((t) => htfTrendAt(srs, t.rec.time));
  assert.ok(trades.length > 0);
  assert.deepEqual(group(series2), group(series), "earlier 15m trades keep their 1h grouping");
  assert.ok(mtfBreakdown(trades, series));
  // runLearning uses this same helper.
  assert.match(src("netlify/lib/chart-ai.mts"), /if \(tf === "1h"\) htf = htfSeries\(table, ms\);/);
});

// ---------------------------------------------------------------------------
// Server integration (local Blobs, Binance and the model mocked)
// ---------------------------------------------------------------------------

let server, dir, store, lib, vis, unpinClock;

before(async () => {
  // Fixed clock: the mocked candles (and so the math decision) never depend on the real time of the run.
  unpinClock = pinClock();
  dir = mkdtempSync(join(tmpdir(), "blobs-rel-"));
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

function mockBinance({ behind = 0 } = {}) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://localhost")) return real(url, init);
    if (u.includes("/api/v3/klines")) {
      const q = new URL(u).searchParams;
      const ms = q.get("interval") === "1h" ? 3_600_000 : 900_000;
      const now = behind > 0 ? Date.now() - (behind + 1) * ms : Date.now();
      return Response.json(klineRows(q.get("interval"), Number(q.get("limit")), q.get("endTime") ? Number(q.get("endTime")) : undefined, now));
    }
    throw new Error(`unexpected network call in test: ${new URL(u).host}`);
  };
  return { restore: () => (globalThis.fetch = real) };
}

// Model answer; `close` is what the model "reads" on the chart.
const MODEL = (close, extra = {}) => ({ text: JSON.stringify({ trend: "UP", patterns: [{ name: "DOUBLE_BOTTOM", direction: "bullish", confirmed: true }], support: [close * 0.99], resistance: [close * 1.02], long_zone: null, short_zone: null, bias: "LONG", confidence: 70, summary: "Görsel test", last_close: close, last_candle: "green", volume: "HIGH", ...extra }) });

test("server: Vision result on the newest candle with the Binance close → GÜNCEL; a wrong close → VERİ UYUŞMAZLIĞI, never current", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    const v = await lib.chartCandles("ETH", "15m", now);
    const a = lib.analyzeCandleSet(v.candles);
    const dir = Math.sign(a.candle.close - a.candle.open);
    vis.setVisionGenerator(async () => MODEL(a.close, { last_candle: dir > 0 ? "green" : dir < 0 ? "red" : "doji" }));
    const r = await lib.visionFor("ETH", "15m", v.candles, a, now, false, v.data);
    assert.equal(r.ok, true);
    assert.equal(r.readClose, a.close);
    assert.equal(r.dataCheck.status, "CURRENT", JSON.stringify(r.dataCheck.checks));
    assert.ok(r.disagreement, "disagreement report stored with the result");
    assert.equal(r.disagreement.finalDecision, a.decision.action);
    const view = await lib.chartView(now);
    const eth = view.combos.find((c) => c.key === "ETH-15m");
    assert.equal(eth.reliability.vision.status, "CURRENT");
    assert.equal(eth.visionStatus.current, true);
    assert.equal(eth.reliability.candles.aligned, true);
    assert.equal(eth.reliability.candles.imageLastOpenTime, a.openTime);
    // Same candle, the model read a close 3 % off.
    vis.setVisionGenerator(async () => MODEL(a.close * 1.03));
    const bad = await lib.visionFor("ETH", "15m", v.candles, a, now, true, v.data);
    assert.equal(bad.dataCheck.status, "MISMATCH");
    const view2 = await lib.chartView(now);
    const eth2 = view2.combos.find((c) => c.key === "ETH-15m");
    assert.equal(eth2.reliability.vision.status, "MISMATCH");
    assert.equal(eth2.reliability.vision.label, "VERİ UYUŞMAZLIĞI");
    assert.equal(eth2.visionStatus.current, false, "a mismatching result is not shown as a current LONG/SHORT");
    assert.ok(eth2.reliability.warnings.some((w) => /VERİ UYUŞMAZLIĞI/.test(w.text)));
    // The decision is the math engine's in every case.
    assert.equal(eth2.math.decision.action, a.decision.action);
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("server: Binance data behind → math analysis flagged ESKİ VERİ, model never called", async () => {
  await reset();
  const net = mockBinance({ behind: 2 });
  let calls = 0;
  vis.setVisionGenerator(async () => (calls++, MODEL(100)));
  try {
    const now = Date.now();
    const view = await lib.chartView(now);
    for (const c of view.combos) {
      assert.ok(c.math, c.key);
      assert.ok(c.reliability.math.lagCandles >= 2, `${c.key} lag`);
      assert.equal(c.reliability.math.status, "STALE");
      assert.equal(c.reliability.math.label, "ESKİ VERİ");
      assert.ok(c.reliability.warnings.some((w) => /^ESKİ VERİ/.test(w.text)));
    }
    const v = await lib.chartCandles("BTC", "15m", now);
    const r = await lib.visionFor("BTC", "15m", v.candles, lib.analyzeCandleSet(v.candles), now, false, v.data);
    assert.equal(r.stale, true);
    assert.equal(calls, 0, "no AI credit spent on old data");
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("server: fresh data → 15m / 1h report, checklist, volume report for all 4 coins; Vision LONG never creates a decision", async () => {
  await reset();
  const net = mockBinance();
  vis.setVisionGenerator(async () => MODEL(100));
  try {
    const now = Date.now();
    const run = await lib.runChartAi(now, { autoVision: false });
    assert.equal(run.updated.length, 8);
    const before = (await lib.readChartDoc(true)).records.length;
    for (const s of ["BTC", "ETH", "XRP", "SOL"]) {
      const v = await lib.chartCandles(s, "15m", now);
      await lib.visionFor(s, "15m", v.candles, lib.analyzeCandleSet(v.candles), now, false, v.data);
    }
    assert.equal((await lib.readChartDoc(true)).records.length, before, "Vision AI LONG adds no decision record");
    const view = await lib.chartView(now);
    for (const c of view.combos) {
      const R = c.reliability;
      assert.equal(R.math.status, "CURRENT", c.key);
      assert.ok(["ALIGNED", "NEUTRAL", "CONFLICT"].includes(R.mtf.status), c.key);
      assert.equal(R.mtf.t15, view.combos.find((x) => x.key === `${c.symbol}-15m`).math.trend.direction);
      assert.equal(R.mtf.t1h, view.combos.find((x) => x.key === `${c.symbol}-1h`).math.trend.direction);
      assert.equal(R.mtf.higher.status === "NA", c.tf === "1h");
      assert.equal(R.math.checklist.checks.length, 7);
      assert.equal(R.math.checklist.action, c.math.decision.action);
      assert.ok(R.volume && Number.isFinite(R.volume.avg20) && Number.isFinite(R.volume.ratio), c.key);
      if (c.tf === "15m") assert.ok(R.disagreement && R.disagreement.finalDecision === c.math.decision.action);
    }
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("history preserved: existing records untouched; Vision and learning histories only grow, earlier entries unchanged", async () => {
  await reset();
  const existing = {
    signals: { records: [{ id: "BTC-15m-1", status: "SL", r: -1 }], ledger: [{ id: "old" }], latest: {}, updatedAt: 1 },
    "futures/signals": { records: [{ id: "f1", status: "OPEN" }], ledger: [], latest: {}, lastCandle: {}, lastRun: 1, trackingSince: 1, source: {} },
    "futures/archive/2026-11": [{ id: "a1", status: "TP3", r: 2 }],
    "chart-ai/archive/2026-11": [{ id: "CAI-old", status: "SL", r: -1 }],
    "chart-ai/vision-history/BTC-15m/2026-11": [{ ok: true, at: 1, candleOpenTime: 0, bias: "SHORT" }],
    "chart-ai/learning/history/2026-11": [{ at: 1, combos: {} }],
  };
  for (const [k, v] of Object.entries(existing)) await store.writeJSON(k, v);
  const net = mockBinance();
  vis.setVisionGenerator(async () => MODEL(100));
  try {
    const now = Date.now();
    await lib.runChartAi(now);
    const v = await lib.chartCandles("BTC", "15m", now);
    const a = lib.analyzeCandleSet(v.candles);
    await lib.visionFor("BTC", "15m", v.candles, a, now, true, v.data);
    const h1 = await lib.readVisionHistory("BTC", "15m", now);
    await lib.visionFor("BTC", "15m", v.candles, a, now + 1, true, v.data);
    const h2 = await lib.readVisionHistory("BTC", "15m", now + 1);
    assert.ok(h2.length > h1.length, "history grows");
    assert.deepEqual(h2.slice(0, h1.length), h1, "earlier entries unchanged");
    await lib.runLearning(now);
    const lh1 = await lib.readLearningHistory(now);
    await lib.runLearning(now + 1);
    const lh2 = await lib.readLearningHistory(now + 1);
    assert.equal(lh2.length, lh1.length + 1);
    assert.deepEqual(lh2.slice(0, lh1.length), lh1);
    const latest = await store.readJSON(lib.LEARN_KEY, null, true);
    for (const [k, r] of Object.entries(latest.combos)) {
      assert.ok(r.walkForward.testNet && r.walkForward.baselineNet && r.walkForward.comparison, k);
      assert.equal(r.walkForward.integrity.ok, true, `${k}: no leakage`);
      if (k.endsWith("-15m")) assert.ok(r.walkForward.mtf, `${k}: 15m / 1h breakdown`);
    }
    const view = await lib.chartView(now + 1);
    assert.ok(view.learningOverall && view.learningOverall.comparison.status);
    assert.ok(view.combos.every((c) => c.learning.testNet && c.learning.comparison));
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
  for (const [k, v] of Object.entries(existing)) assert.deepEqual(await store.readJSON(k, null, true), v, `${k} unchanged`);
  // No delete call in the chart-AI server code or the shared modules it uses.
  for (const f of ["netlify/lib/chart-ai.mts", "public/js/chart-learning.js", "public/js/chart-reliability.js", "public/js/chart-vision.js"]) assert.doesNotMatch(src(f), /\.delete\(|deleteBlob|removeItem/, f);
});

test("pooledNet: maximum drawdown on one chronological equity curve; missing series → null with an explicit note", () => {
  const A = { closed: 3, wins: 1, losses: 2, sumR: -1, sumSq: 3 };
  const B = { closed: 2, wins: 2, losses: 0, sumR: 2, sumSq: 2 };
  // A: t1 +1, t3 −1, t5 −1; B: t2 +1, t4 +1 → in time order equity 1, 2, 1, 2, 1 → drawdown 1.
  const p = lib.pooledNet([A, B], [[[1, 1], [3, -1], [5, -1]], [[2, 1], [4, 1]]]);
  assert.equal(p.closed, 5);
  assert.equal(p.sumR, 1);
  assert.equal(p.maxDrawdownR, 1);
  assert.match(p.maxDrawdownNote, /kapanış zamanı sırasıyla/);
  // Per chart separately the drawdown would be 2 (A); pooling in time order is what is reported.
  assert.equal(maxDrawdown([1, -1, -1]), 2);
  const missing = lib.pooledNet([A, B], [[[1, 1], [3, -1], [5, -1]], null]);
  assert.equal(missing.maxDrawdownR, null);
  assert.match(missing.maxDrawdownNote, /hesaplanamadı/);
  assert.equal(lib.pooledNet([A, B], [[[1, 1]], [[2, 1], [4, 1]]]).maxDrawdownR, null, "incomplete series is not used");
  assert.equal(lib.pooledNet([null]), null);
});

test("run drift: net runs are only compared with net runs; older gross runs stay in history but are not mixed in", () => {
  const H = (avgR, netAvgR) => ({ combos: { "BTC-15m": { closed: 10, avgR, ...(netAvgR === undefined ? {} : { netAvgR }) } } });
  const gross = [H(0.5), H(0.5), H(0.5)];
  assert.equal(lib.runDrift(gross, "BTC-15m").basis, "brüt");
  assert.equal(lib.runDrift(gross, "BTC-15m").status, "STABLE");
  const mixed = [...gross, H(0.4, -0.2)];
  const d = lib.runDrift(mixed, "BTC-15m");
  assert.equal(d.basis, "net");
  assert.equal(d.status, "INSUFFICIENT", "one net run is not compared with gross runs");
  const d2 = lib.runDrift([...mixed, H(0.4, -0.1), H(0.4, -0.15)], "BTC-15m");
  assert.equal(d2.runs, 3);
  assert.equal(d2.status, "STABLE");
});

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

// Runs the panel's chart-AI render code (from index.html) on a real server view, with a minimal DOM stub.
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
  const fn = new Function("$", "esc", "dateTR", "statBox", "rTxt", "rCls", "fmtPrice", "TIMEFRAMES", "TREND_TR", "PATTERN_LABEL", "CAI_STATUS", `${seg}\nreturn { caiRow, caiDetail, set: (d) => { caiData = d; } };`);
  const api = fn($, esc, dateTR, statBox, rTxt, rCls, fmtPrice, TIMEFRAMES, TREND_TR, PATTERN_LABEL, STATUS_TR);
  api.set(view);
  return { ...api, $ };
}

test("dashboard: reliability report renders for every chart (all sections) with real server data; table stays 10 columns", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    await lib.runChartAi(now, { autoVision: false });
    const v = await lib.chartCandles("XRP", "15m", now);
    const a = lib.analyzeCandleSet(v.candles);
    vis.setVisionGenerator(async () => MODEL(a.close * 1.05));
    await lib.visionFor("XRP", "15m", v.candles, a, now, false, v.data);
    await lib.runLearning(now);
    const view = JSON.parse(JSON.stringify(await lib.chartView(now)));
    const p = panel(view);
    for (const c of view.combos) {
      const row = p.caiRow(c);
      assert.equal((row.match(/<td[\s>]/g) ?? []).length, 10, `${c.key}: 10 columns`);
      p.$("caiSymbol").value = c.symbol;
      p.$("caiTf").value = c.tf;
      p.caiDetail();
      const out = p.$("caiDetail").innerHTML;
      for (const t of ["Güvenilirlik raporu", "Matematiksel AI güvenilirlik kontrolü", "Görsel AI güvenilirlik kontrolü", "Mum zaman damgası uyumu", "Hacim uyumu", "15m / 1h trend uyumu", "Öğrenen motor ve öğrenmesiz motor", "Veri kalitesi uyarıları", "Karar uyuşmazlığı nedeni"]) assert.ok(out.includes(t), `${c.key}: ${t}`);
      assert.doesNotMatch(out, /undefined|NaN/, `${c.key}: no undefined / NaN in the panel`);
    }
    const xrp = view.combos.find((c) => c.key === "XRP-15m");
    // Görsel AI and Karar columns only: the Matematik column shows the math engine's own proposal (maybe LONG).
    const [, , , , , , visCell, kararCell] = [...p.caiRow(xrp).matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    assert.match(visCell, /VERİ UYUŞMAZLIĞI/, "row shows the data mismatch, not a coloured LONG");
    assert.doesNotMatch(visCell, /<b class="(green|red)">(LONG|SHORT)<\/b>/);
    assert.match(kararCell, /^<span class="tag neutral">BEKLE<\/span>/, "Karar BEKLE");
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("dashboard: mobile Safari rules for the new report (grid items shrink, tables wrap or scroll in their own box)", () => {
  const html = src("public/index.html");
  assert.match(html, /\.cai-rel\{display:grid;grid-template-columns:repeat\(auto-fit,minmax\(280px,1fr\)\);gap:12px\}/);
  assert.match(html, /\.cai-rel>\*\{min-width:0\}/);
  assert.match(html, /@media\(max-width:450px\)\{\.cai-rel\{grid-template-columns:1fr\}\}/);
  assert.match(html, /\.cai-badge\{[^}]*max-width:100%;overflow-wrap:anywhere\}/);
  assert.match(html, /\.cai-grid \.compact td,\.compact\.kv td\{white-space:normal;overflow-wrap:anywhere\}/, "key/value tables wrap");
  // The only wide table in the report (engine comparison) scrolls inside its own box.
  const relFn = html.slice(html.indexOf("function caiReliability"), html.indexOf("function caiDetail"));
  assert.match(relFn, /<div class="scroll"><table class="compact"><thead><tr><th><\/th><th class="num">Öğrenen/);
  assert.equal((relFn.match(/<table class="compact">/g) ?? []).length, 1, "every other table is a wrapping key/value table");
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1/);
});

test("safety: new reliability code sends no orders, no leverage, no keys; trading stays disabled", () => {
  for (const f of ["public/js/chart-reliability.js", "public/js/chart-learning.js", "netlify/lib/chart-ai.mts", "netlify/lib/chart-vision.mts"]) {
    const s = src(f);
    assert.doesNotMatch(s, /\/order|newOrder|\/fapi\/|\/sapi\/|leverage\s*[:=]|marginType/i, `${f}: no order / leverage endpoint`);
    assert.doesNotMatch(s, /X-MBX-APIKEY|apiKey\s*:|signature=/, `${f}: no exchange key or signed request`);
    assert.doesNotMatch(s, /bitvavo|telegram/i, `${f}: no Bitvavo / Telegram`);
  }
  assert.match(src("netlify/lib/bitvavo.mts"), /export const TRADING_ENABLED = false;/);
  assert.match(src("netlify/lib/bitvavo.mts"), /export const WITHDRAWALS_ENABLED = false;/);
});
