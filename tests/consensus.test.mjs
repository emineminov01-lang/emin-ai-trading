// Formation verification and math / Vision AI consensus (chart-consensus.js, chart-vision.js signalGate,
// chart-patterns.js evidenceGroups):
//   1. formations are verified with closed candles only
//   2. confirmed (ONAYLI), unconfirmed (ONAYSIZ) and rejected (REDDEDİLDİ) formations are kept apart
//   3. the Vision AI is compared with the math engine only for the same coin, timeframe and candle close
//   4. the two engines disagree → BEKLE
//   5. the same evidence is never counted twice in the confidence score; only verified evidence counts
//   6. formation agreement comes from verified formations only (never a free 100 %)
//   7. risk / reward below 1.5 → BEKLE
//   8. stale data, time mismatch or missing data → no trade signal
//   9. existing data and history are kept
//  10. automatic trading, real orders and withdrawals stay disabled
// Binance and the Vision model are mocked; Blobs runs locally. No real network call, no order, no key.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BlobsServer } from "@netlify/blobs/server";
import { TIMEFRAMES, fmtPrice } from "../public/js/engine.js";
import { DECISION_RULES, PATTERN_LABEL, STATUS_TR, TREND_TR, analyzeAt, analyzeChart, buildContext, decide, evidenceGroups, summarizeChart } from "../public/js/chart-patterns.js";
import { FORMATION_TR, classifyFormations, engineAgreement, patternAgreement, verifyVisionPatterns } from "../public/js/chart-consensus.js";
import { GATE_TR, VISION_SCHEMA, bindVision, compareAnalyses, parseVisionResponse, signalGate } from "../public/js/chart-vision.js";
import { candle, klineRows, warmup, zigzag } from "./chart-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p) => readFileSync(join(here, "..", p), "utf8");
const MS = { "15m": 900_000, "1h": 3_600_000 };
let server, dir, store, lib, vis;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-consensus-"));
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

// ---------------------------------------------------------------------------
// Fixtures: one math analysis and one Vision AI result of the same 15m candle
// ---------------------------------------------------------------------------

const T0 = Date.UTC(2026, 11, 9, 13, 0);
const NOW = T0 + MS["15m"] + 60_000; // the candle opened at T0 is the newest closed one
const mathOf = (over = {}) => {
  const { decision = {}, ...rest } = over;
  return {
    symbol: "BTC",
    tf: "15m",
    openTime: T0,
    closeTime: T0 + MS["15m"] - 1,
    close: 100,
    candle: { open: 99, close: 100, high: 101, low: 98 },
    trend: { direction: "UP", score: 0.6 },
    indicators: { atr: 1 },
    support: [{ price: 99 }],
    resistance: [{ price: 103 }],
    patterns: [],
    data: { interval: "15m", closedOnly: true, fetchedAt: NOW - 30_000 },
    ...rest,
    decision: { action: "LONG", candidate: "LONG", scores: { riskReward: 2 }, levels: { sl: 98, tp1: 101, tp2: 102, tp3: 103, risk: 2 }, ...decision },
  };
};
const visionOf = (over = {}) => ({
  ok: true,
  schema: VISION_SCHEMA,
  symbol: "BTC",
  tf: "15m",
  candleOpenTime: T0,
  candleCloseTime: T0 + MS["15m"] - 1,
  at: T0 + MS["15m"] + 30_000, // run after the candle closed
  bias: "LONG",
  trend: "UP",
  patterns: [],
  support: [],
  resistance: [],
  ...over,
});
const gate = (math, vision, { dataStatus = "CURRENT", now = NOW } = {}) => signalGate(math, bindVision(math, vision, "BTC", "15m", now), "BTC", "15m", { dataStatus, now, vision });
const P = (type, status, time, extra = {}) => ({ type, label: PATTERN_LABEL[type], dir: type.includes("TOP") || type.includes("DOWN") || type.startsWith("BEARISH") ? -1 : 1, status, statusLabel: STATUS_TR[status], detail: "test", time, ...extra });

// ---------------------------------------------------------------------------
// 1 + 2. Closed candles only; confirmed / unconfirmed / rejected kept apart
// ---------------------------------------------------------------------------

test("formations: ONAYLI / ONAYSIZ / REDDEDİLDİ are separate groups; every formation in exactly one group", () => {
  const close = T0 + MS["15m"] - 1;
  const m = mathOf({
    patterns: [
      P("DOUBLE_BOTTOM", "CONFIRMED", close),
      P("BULLISH_ENGULFING", "PENDING", close),
      P("HAMMER", "FAILED", close - MS["15m"]),
      { type: "VOLUME_SPIKE", label: PATTERN_LABEL.VOLUME_SPIKE, dir: 1, status: "CONFIRMED", time: close },
    ],
  });
  const f = classifyFormations(m, NOW);
  assert.deepEqual(f.confirmed.map((p) => p.type), ["DOUBLE_BOTTOM"]);
  assert.deepEqual(f.unconfirmed.map((p) => p.type), ["BULLISH_ENGULFING"]);
  assert.deepEqual(f.rejected.map((p) => p.type), ["HAMMER"]);
  assert.deepEqual(f.volume.map((p) => p.type), ["VOLUME_SPIKE"], "a volume reading is not a formation");
  assert.deepEqual(f.counts, { confirmed: 1, unconfirmed: 1, rejected: 1 });
  assert.deepEqual([f.confirmed[0].classLabel, f.unconfirmed[0].classLabel, f.rejected[0].classLabel], [FORMATION_TR.CONFIRMED, FORMATION_TR.UNCONFIRMED, FORMATION_TR.REJECTED]);
  assert.deepEqual(Object.values(FORMATION_TR), ["ONAYLI", "ONAYSIZ", "REDDEDİLDİ"]);
  assert.equal(f.closedOnly, true);
});

test("formations: only closed candles verify — a formation on a not-yet-closed candle is rejected, never confirmed", () => {
  const close = T0 + MS["15m"] - 1;
  // Formation time after the analysed candle / at or after `now` → REDDEDİLDİ.
  const later = classifyFormations(mathOf({ patterns: [P("BREAKOUT_UP", "CONFIRMED", close + MS["15m"])] }), NOW);
  assert.equal(later.confirmed.length, 0);
  assert.equal(later.rejected.length, 1);
  assert.match(later.rejected[0].reason, /kapanmamış mum/);
  assert.equal(later.closedOnly, false);
  // The analysed candle itself still forming (closeTime ≥ now): nothing can be confirmed.
  const forming = classifyFormations(mathOf({ patterns: [P("BREAKOUT_UP", "CONFIRMED", close - MS["15m"])] }), close - 1000);
  assert.equal(forming.confirmed.length, 0);
  assert.equal(forming.unconfirmed.length, 1);
  assert.ok(forming.issues.some((x) => /henüz kapanmadı/.test(x)));
  // No candle time → cannot be checked against a closed candle → ONAYSIZ.
  const noTime = classifyFormations(mathOf({ patterns: [P("BREAKOUT_UP", "CONFIRMED", undefined)] }), NOW);
  assert.equal(noTime.confirmed.length, 0);
  assert.equal(noTime.unconfirmed.length, 1);
});

test("engine: the still-forming candle is dropped; every pattern lies on a closed candle", () => {
  const tf = MS["15m"];
  const cs = zigzag([...warmup(260), [275, 106], [285, 102], [295, 106], [305, 101]], { tf, start: T0 - 306 * tf });
  // The last candle is still forming at `now` (its close time is in the future).
  const now = cs[cs.length - 1].openTime + 60_000;
  const r = analyzeChart(cs, tf, now);
  assert.ok(r.ok);
  assert.ok(r.issues.some((x) => x.code === "FORMING"));
  assert.ok(r.analysis.closeTime < now, "analysed candle closed");
  for (const p of r.analysis.patterns) assert.ok(p.time <= r.analysis.closeTime && p.time < now, `${p.type} on a closed candle`);
  const f = classifyFormations(summarizeChart(r.analysis), now);
  assert.equal(f.closedOnly, true);
});

test("engine: a double top invalidated by a closed candle is REDDEDİLDİ (FAILED) and never evidence", () => {
  const cs = zigzag([...warmup(260), [275, 106], [285, 102], [295, 106], [300, 104], [306, 109]]);
  const ctx = buildContext(cs);
  assert.equal(analyzeAt(ctx, 300).patterns.find((p) => p.type === "DOUBLE_TOP")?.status, "PENDING");
  const a = analyzeAt(ctx, 305);
  const p = a.patterns.find((x) => x.type === "DOUBLE_TOP");
  assert.equal(p?.status, "FAILED");
  assert.match(p.detail, /reddedildi/);
  assert.ok(!a.confirmed.some((x) => x.type === "DOUBLE_TOP"));
  assert.ok(!a.decision.reasons.some((r) => /SHORT lehine: İkili tepe/.test(r)));
  // Same as on candles 0..305 only (no look-ahead).
  assert.deepEqual(analyzeAt(buildContext(cs.slice(0, 306)), 305).patterns.find((x) => x.type === "DOUBLE_TOP"), p);
  const f = classifyFormations({ ...summarizeChart(a), symbol: "X", tf: "15m" }, a.closeTime + 1);
  assert.ok(f.rejected.some((x) => x.type === "DOUBLE_TOP"));
});

// ---------------------------------------------------------------------------
// 3. Vision AI formations verified only for the same coin, timeframe and candle
// ---------------------------------------------------------------------------

test("vision formations: the model's 'confirmed' flag is never trusted; only the math engine's closed-candle check", () => {
  const close = T0 + MS["15m"] - 1;
  const f = classifyFormations(mathOf({ patterns: [P("DOUBLE_BOTTOM", "CONFIRMED", close), P("BULLISH_ENGULFING", "PENDING", close), P("HAMMER", "FAILED", close)] }), NOW);
  const v = visionOf({
    patterns: [
      { type: "DOUBLE_BOTTOM", label: "x", dir: 1, confirmed: false },
      { type: "BULLISH_ENGULFING", label: "x", dir: 1, confirmed: true },
      { type: "HAMMER", label: "x", dir: 1, confirmed: true },
      { type: "HEAD_AND_SHOULDERS", label: "x", dir: -1, confirmed: true },
      { type: "DOUBLE_TOP", label: "x", dir: 1, confirmed: true },
    ],
  });
  const r = verifyVisionPatterns(f, v, true);
  assert.deepEqual(r.confirmed.map((p) => p.type), ["DOUBLE_BOTTOM"], "verified by the math engine");
  assert.deepEqual(r.unconfirmed.map((p) => p.type).sort(), ["BULLISH_ENGULFING", "HEAD_AND_SHOULDERS"], "claims without a closed-candle confirmation");
  assert.deepEqual(r.rejected.map((p) => p.type).sort(), ["DOUBLE_TOP", "HAMMER"], "rejected by closed candles / contradicting direction");
  assert.equal(r.unconfirmed.find((p) => p.type === "HEAD_AND_SHOULDERS").visionClaimedConfirmed, true);
  // Not the same coin / timeframe / candle → nothing can be verified.
  const unbound = verifyVisionPatterns(f, v, false);
  assert.equal(unbound.confirmed.length, 0);
  assert.equal(unbound.unconfirmed.length, 5);
});

test("comparison: only same coin, timeframe and candle close; another candle / timeframe / coin is never compared", () => {
  const m = mathOf();
  assert.equal(bindVision(m, visionOf(), "BTC", "15m", NOW).status, "MATCHED");
  for (const v of [visionOf({ candleOpenTime: T0 - MS["15m"], candleCloseTime: T0 - 1 }), visionOf({ tf: "1h", candleCloseTime: T0 + MS["1h"] - 1 }), visionOf({ symbol: "ETH" }), visionOf({ candleCloseTime: T0 + MS["1h"] - 1 })]) {
    const g = gate(m, v);
    assert.equal(g.status, "MISMATCH", JSON.stringify(g.reasons));
    assert.equal(g.action, "BEKLE");
    assert.equal(g.held, true);
  }
});

// ---------------------------------------------------------------------------
// 4. The two engines disagree → BEKLE
// ---------------------------------------------------------------------------

test("gate: LONG / SHORT only when both engines agree on the same closed candle; any disagreement → BEKLE", () => {
  const m = mathOf();
  const ok = gate(m, visionOf());
  assert.deepEqual([ok.status, ok.label, ok.action, ok.held, ok.visionAction], ["MATCHED", "EŞLEŞTİ", "LONG", false, "LONG"]);
  for (const [v, why] of [
    [visionOf({ bias: "SHORT" }), /karar farklı: matematik LONG, görsel AI SHORT/],
    [visionOf({ bias: "BEKLE" }), /karar farklı: matematik LONG, görsel AI BEKLE/],
    [visionOf({ trend: "DOWN" }), /trend ZIT/],
  ]) {
    const g = gate(m, v);
    assert.deepEqual([g.status, g.label, g.action, g.held, g.mathAction], ["DISAGREE", GATE_TR.DISAGREE, "BEKLE", true, "LONG"]);
    assert.ok(g.reasons.some((r) => why.test(r)), g.reasons.join("; "));
  }
  // A sideways trend on one side is not a contradiction.
  assert.equal(gate(m, visionOf({ trend: "SIDEWAYS" })).action, "LONG");
  // SHORT mirror.
  const s = mathOf({ trend: { direction: "DOWN", score: -0.6 }, decision: { action: "SHORT", candidate: "SHORT", levels: { sl: 102, tp1: 99, tp2: 98, tp3: 97, risk: 2 } } });
  assert.equal(gate(s, visionOf({ bias: "SHORT", trend: "DOWN" })).action, "SHORT");
  assert.equal(gate(s, visionOf({ bias: "LONG", trend: "DOWN" })).action, "BEKLE");
  // The Vision AI never creates a trade: math BEKLE stays BEKLE even when the model says LONG.
  const w = gate(mathOf({ decision: { action: "BEKLE", levels: null } }), visionOf({ bias: "LONG" }));
  assert.deepEqual([w.action, w.held], ["BEKLE", false]);
  assert.deepEqual(engineAgreement(m, visionOf()), { agree: true, reasons: [] });
});

test("gate: no Vision AI result for the newest closed candle → the engines were not compared → BEKLE", () => {
  const m = mathOf();
  const none = gate(m, null);
  assert.deepEqual([none.status, none.label, none.action, none.held], ["UNVERIFIED", "GÖRSEL AI DOĞRULAMASI YOK", "BEKLE", true]);
  // A MATCHED binding without the Vision AI result itself cannot be cross-checked either.
  const b = bindVision(m, visionOf(), "BTC", "15m", NOW);
  assert.equal(signalGate(m, b, "BTC", "15m", { dataStatus: "CURRENT", now: NOW }).status, "UNVERIFIED");
});

// ---------------------------------------------------------------------------
// 5. Each piece of evidence counted once; only verified evidence
// ---------------------------------------------------------------------------

function base({ patterns = [], trend = 0.8, ratio = 1.4, close = 100, atr = 1 } = {}) {
  const pats = patterns.map((p) => ({ label: p.type, detail: "test", ...p }));
  return {
    close,
    indicators: { ema20: 101, ema50: 100, ema200: 99, rsi: 60, macd: { line: 1, signal: 0.5, hist: 0.5 }, atr, bb: { pctB: 0.6 }, volume: { ratio, label: "ARTIŞ" } },
    trend: { score: trend, label: "YÜKSELİŞ", labels: ["HH", "HL"], direction: "UP" },
    levels: { support: [], resistance: [] },
    patterns: pats,
    confirmed: pats.filter((p) => p.status === "CONFIRMED"),
    pending: pats.filter((p) => p.status === "PENDING"),
    swingLow: close - 1.5 * atr,
    swingHigh: close + 1.5 * atr,
    candle: { open: close - 0.5, close },
  };
}

test("confidence: patterns from the same closed candle or the same level are one piece of evidence (counted once)", () => {
  const brk = { type: "BREAKOUT_UP", dir: 1, status: "CONFIRMED", weight: 0.6, index: 300, level: 100 };
  const alone = decide(base({ patterns: [brk] }));
  // Same candle: the engulfing candle IS the breakout candle.
  const sameCandle = decide(base({ patterns: [brk, { type: "BULLISH_ENGULFING", dir: 1, status: "CONFIRMED", weight: 0.5, index: 300 }] }));
  assert.equal(sameCandle.scores.patternAlignment, alone.scores.patternAlignment);
  assert.equal(sameCandle.scores.confidence, alone.scores.confidence);
  assert.equal(sameCandle.scores.duplicateEvidence, 1);
  assert.ok(sameCandle.reasons.some((r) => /Aynı kanıt, bir kez sayıldı/.test(r)));
  // Same level: breakout of a level, its retest and the neckline break of a double bottom at that level.
  const sameLevel = decide(
    base({
      patterns: [
        { type: "DOUBLE_BOTTOM", dir: 1, status: "CONFIRMED", weight: 0.8, index: 296, level: 100.2 },
        { ...brk, index: 297, level: 100 },
        { type: "RETEST_SUPPORT", dir: 1, status: "CONFIRMED", weight: 0.7, index: 300, level: 100.1 },
      ],
    }),
  );
  assert.equal(sameLevel.scores.patternAlignment, 80, "only the strongest (double bottom 0.8) counts");
  assert.equal(sameLevel.scores.duplicateEvidence, 2);
  // Independent evidence (other candle, other level) is added.
  const two = decide(base({ patterns: [{ ...brk, weight: 0.3 }, { type: "HAMMER", dir: 1, status: "CONFIRMED", weight: 0.4, index: 280 }] }));
  assert.equal(two.scores.patternAlignment, 70);
  assert.equal(two.scores.duplicateEvidence, 0);
  // Opposite directions are never merged.
  assert.equal(evidenceGroups([{ ...brk }, { type: "BEARISH_ENGULFING", dir: -1, status: "CONFIRMED", weight: 0.5, index: 300 }], 1).length, 2);
});

test("confidence: only verified evidence — PENDING (ONAYSIZ) and FAILED (REDDEDİLDİ) patterns add nothing", () => {
  const brk = { type: "BREAKOUT_UP", dir: 1, status: "CONFIRMED", weight: 0.6, index: 300, level: 100 };
  const alone = decide(base({ patterns: [brk] }));
  const noisy = decide(
    base({
      patterns: [
        brk,
        { type: "DOUBLE_BOTTOM", dir: 1, status: "PENDING", weight: 0.8, index: 250, level: 90 },
        { type: "INVERSE_HEAD_AND_SHOULDERS", dir: 1, status: "FAILED", weight: 0.9, index: 260, level: 95 },
      ],
    }),
  );
  assert.equal(noisy.scores.confidence, alone.scores.confidence);
  assert.equal(noisy.scores.patternAlignment, alone.scores.patternAlignment);
  assert.equal(evidenceGroups(noisy && base({ patterns: [{ ...brk, status: "PENDING" }] }).patterns, 1).length, 0);
  // The Vision AI's own confidence never enters the math score.
  const m = mathOf();
  const g1 = gate(m, visionOf({ confidence: 5 }));
  const g2 = gate(m, visionOf({ confidence: 99 }));
  assert.deepEqual([g1.action, g2.action], ["LONG", "LONG"]);
});

// ---------------------------------------------------------------------------
// 6. Formation agreement from verified formations only
// ---------------------------------------------------------------------------

test("formation agreement: from verified formations only; nothing to compare is null, never a free 100 %", () => {
  const close = T0 + MS["15m"] - 1;
  const empty = classifyFormations(mathOf(), NOW);
  assert.equal(patternAgreement(empty, verifyVisionPatterns(empty, visionOf(), true)).score, null);
  const f = classifyFormations(mathOf({ patterns: [P("DOUBLE_BOTTOM", "CONFIRMED", close)] }), NOW);
  const same = patternAgreement(f, verifyVisionPatterns(f, visionOf({ patterns: [{ type: "DOUBLE_BOTTOM", label: "x", dir: 1, confirmed: true }] }), true));
  assert.equal(same.score, 1);
  // The model calls a pending formation "confirmed": nothing verified → HESAPLANMADI (not 0 %), claim listed.
  const pend = classifyFormations(mathOf({ patterns: [P("DOUBLE_BOTTOM", "PENDING", close)] }), NOW);
  const claim = patternAgreement(pend, verifyVisionPatterns(pend, visionOf({ patterns: [{ type: "DOUBLE_BOTTOM", label: "x", dir: 1, confirmed: true }] }), true));
  assert.deepEqual([claim.status, claim.score], ["NOT_CALCULATED", null]);
  assert.deepEqual(claim.unverified, ["DOUBLE_BOTTOM"]);
  // Half verified.
  const half = patternAgreement(f, verifyVisionPatterns(f, visionOf({ patterns: [{ type: "DOUBLE_BOTTOM", label: "x", dir: 1 }, { type: "HAMMER", label: "x", dir: 1 }] }), true));
  assert.equal(half.score, 0.5);
});

test("comparison score: the formation part uses verified data; an empty part is left out instead of counting as 100 %", () => {
  const close = T0 + MS["15m"] - 1;
  // No formation and no level on either side: decision + trend only (both agree) → 100, part left out.
  const bare = compareAnalyses(mathOf({ support: [], resistance: [] }), visionOf(), { now: NOW });
  assert.equal(bare.score, 100);
  assert.equal(bare.patternScore, null);
  assert.equal(bare.patternNote, "HESAPLANMADI – Doğrulanmış formasyon yok");
  // The model claims a formation the closed candles did not confirm: HESAPLANMADI (never 0 %, never 100 %);
  // the unverified claim is still reported.
  const claimed = compareAnalyses(mathOf({ support: [], resistance: [], patterns: [P("DOUBLE_BOTTOM", "PENDING", close)] }), visionOf({ patterns: [{ type: "DOUBLE_BOTTOM", label: "x", dir: 1, confirmed: true }] }), { now: NOW });
  assert.deepEqual([claimed.patternStatus, claimed.patternScore], ["NOT_CALCULATED", null]);
  assert.ok(claimed.mismatches.some((x) => /kapanmış mumla doğrulanmadı/.test(x)));
  // A confirmed formation the Vision AI did not see: a real 0 %, which lowers the score.
  const real0 = compareAnalyses(mathOf({ support: [], resistance: [], patterns: [P("DOUBLE_BOTTOM", "CONFIRMED", close)] }), visionOf(), { now: NOW });
  assert.deepEqual([real0.patternStatus, real0.patternScore, real0.patternZero], ["CALCULATED", 0, true]);
  assert.ok(real0.score < bare.score);
  // Verified common formation.
  const verified = compareAnalyses(mathOf({ support: [], resistance: [], patterns: [P("DOUBLE_BOTTOM", "CONFIRMED", close)] }), visionOf({ patterns: [{ type: "DOUBLE_BOTTOM", label: "x", dir: 1 }] }), { now: NOW });
  assert.equal(verified.patternScore, 100);
  assert.ok(verified.matches.some((x) => /Doğrulanmış ortak formasyon/.test(x)));
  assert.deepEqual(verified.formations, { math: { confirmed: 1, unconfirmed: 0, rejected: 0 }, vision: { confirmed: 1, unconfirmed: 0, rejected: 0 } });
});

// ---------------------------------------------------------------------------
// 7. Risk / reward below 1.5 → BEKLE
// ---------------------------------------------------------------------------

test("risk / reward: below 1.5 the engine says BEKLE, and the gate keeps BEKLE even for an inconsistent LONG", () => {
  assert.equal(DECISION_RULES.minRR, 1.5);
  const brk = { type: "BREAKOUT_UP", dir: 1, status: "CONFIRMED", weight: 0.6, index: 300, level: 100 };
  const low = decide({ ...base({ patterns: [brk] }), levels: { support: [], resistance: [{ price: 101.6, touches: 3 }] } });
  assert.equal(low.action, "BEKLE");
  assert.ok(low.blockers.some((b) => /Risk\/ödül yetersiz/.test(b)));
  for (const rr of [1.49, 1.2, null, undefined, NaN]) {
    const g = gate(mathOf({ decision: { scores: { riskReward: rr } } }), visionOf());
    assert.deepEqual([g.status, g.label, g.action, g.held], ["RR", "RİSK/ÖDÜL YETERSİZ", "BEKLE", true], String(rr));
  }
  assert.equal(gate(mathOf({ decision: { scores: { riskReward: 1.5 } } }), visionOf()).action, "LONG");
});

// ---------------------------------------------------------------------------
// 8. Stale data, time mismatch, missing data → no trade signal
// ---------------------------------------------------------------------------

test("gate: stale data, time mismatch or missing data never gives a trade signal", () => {
  const v = visionOf();
  const cases = [
    ["STALE", mathOf(), { now: NOW + MS["15m"] }],
    ["STALE", mathOf({ data: { interval: "15m", closedOnly: true, fetchedAt: NOW - MS["15m"] - 6 * 60_000 } }), {}],
    ["INCOMPLETE", mathOf({ data: { interval: "15m", closedOnly: false, fetchedAt: NOW } }), {}],
    ["INCOMPLETE", mathOf({ decision: { levels: null } }), {}],
    ["INCOMPLETE", mathOf({ decision: { levels: { sl: 98, tp1: 101, tp2: NaN, tp3: 103 } } }), {}],
    ["INCOMPLETE", mathOf({ close: NaN }), {}],
    ["INCOMPLETE", mathOf({ closeTime: undefined }), {}],
    ["MISMATCH", mathOf({ closeTime: T0 + MS["1h"] - 1 }), {}],
    ["MISMATCH", mathOf({ tf: "1h" }), {}],
    ["NO_DATA", null, {}],
    ["DATA", mathOf(), { dataStatus: "MISMATCH" }],
    ["DATA", mathOf(), { dataStatus: null }],
    ["DATA", mathOf(), { dataStatus: "STALE" }],
  ];
  for (const [status, m, opt] of cases) {
    const g = gate(m, v, opt);
    assert.equal(g.status, status, `${status}: ${g.reasons.join("; ")}`);
    assert.equal(g.action, "BEKLE", status);
    assert.ok(g.reasons.length > 0, `${status}: reason given`);
  }
  // The analysed candle still forming at `now`.
  const forming = mathOf();
  const g = signalGate(forming, bindVision(forming, v, "BTC", "15m", T0 + 1000), "BTC", "15m", { dataStatus: "CURRENT", now: T0 + 1000, vision: v });
  assert.deepEqual([g.status, g.action], ["INCOMPLETE", "BEKLE"]);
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
  const fn = new Function("$", "esc", "dateTR", "statBox", "rTxt", "rCls", "fmtPrice", "TIMEFRAMES", "TREND_TR", "PATTERN_LABEL", "CAI_STATUS", `${seg}\nreturn { caiRow, caiDetail, caiSignal, set: (d) => { caiData = d; } };`);
  const api = fn($, esc, dateTR, statBox, rTxt, rCls, fmtPrice, TIMEFRAMES, TREND_TR, PATTERN_LABEL, STATUS_TR);
  api.set(view);
  return { ...api, $ };
}

const modelFor = (a, extra = {}) => {
  const d = Math.sign(a.candle.close - a.candle.open);
  return JSON.stringify({ trend: "UP", patterns: [{ name: "DOUBLE_BOTTOM", direction: "bullish", confirmed: true }], support: [a.close * 0.99], resistance: [a.close * 1.01], long_zone: null, short_zone: null, bias: "LONG", confidence: 60, summary: "test", last_close: a.close, last_candle: d > 0 ? "green" : d < 0 ? "red" : "doji", volume: "NORMAL", ...extra });
};

test("server + panel: formations in three groups, vision formations verified, disagreement → BEKLE, agreement → LONG", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    const v = await lib.chartCandles("BTC", "15m", now);
    const a = lib.analyzeCandleSet(v.candles);
    vis.setVisionGenerator(async () => ({ text: modelFor(a) }));
    await lib.visionFor("BTC", "15m", v.candles, a, now, false, v.data);
    const view = JSON.parse(JSON.stringify(await lib.chartView(now)));
    const c = view.combos.find((x) => x.key === "BTC-15m");
    assert.equal(c.binding.status, "MATCHED");
    // Three separate groups; every math formation (volume readings aside) is in exactly one.
    const groups = [...c.formations.confirmed, ...c.formations.unconfirmed, ...c.formations.rejected];
    assert.equal(groups.length, c.math.patterns.filter((p) => !p.type.startsWith("VOLUME_")).length);
    // The model's "confirmed: true" for DOUBLE_BOTTOM counts only when the math engine confirmed it.
    const vb = [...c.visionFormations.confirmed, ...c.visionFormations.unconfirmed, ...c.visionFormations.rejected].find((p) => p.type === "DOUBLE_BOTTOM");
    const mathConfirmed = c.formations.confirmed.some((p) => p.type === "DOUBLE_BOTTOM");
    assert.equal(vb.class === "CONFIRMED", mathConfirmed);
    assert.ok(c.comparison.patternNote);
    // Server gate: the model says LONG; the math engine's own decision decides whether they agree.
    if (c.signal.status !== "DATA") assert.equal(c.signal.status, c.math.decision.action === "LONG" && c.math.trend.direction !== "DOWN" ? "MATCHED" : "DISAGREE");
    // Panel: force a math LONG with valid R/R and current data.
    c.math.decision.action = "LONG";
    c.math.decision.scores.riskReward = 2;
    c.math.trend.direction = "UP";
    c.visionStatus.dataStatus = "CURRENT";
    c.signal = { ...c.signal, status: "MATCHED", action: "LONG", mathAction: "LONG" };
    let p = panel(view);
    assert.deepEqual([p.caiSignal(c).action, p.caiSignal(c).label], ["LONG", "EŞLEŞTİ"]);
    p.$("caiSymbol").value = "BTC";
    p.$("caiTf").value = "15m";
    p.caiDetail();
    const out = p.$("caiDetail").innerHTML;
    assert.match(out, /Onaylı formasyonlar/);
    assert.match(out, /Onaysız formasyonlar \(sinyale dahil değil\)/);
    assert.match(out, /Reddedilen formasyonlar/);
    assert.match(out, /yalnızca kapanmış mumlarla doğrulanır/);
    assert.match(out, /Formasyon uyumu \(yalnızca doğrulanmış formasyonlar\)/);
    assert.doesNotMatch(out, /undefined|NaN/);
    // Vision AI says SHORT on the same candle → MOTORLAR UYUŞMUYOR → BEKLE.
    c.vision.bias = "SHORT";
    p = panel(view);
    const s = p.caiSignal(c);
    assert.deepEqual([s.action, s.label, s.held], ["BEKLE", "MOTORLAR UYUŞMUYOR", true]);
    assert.match(p.caiRow(c), /MOTORLAR UYUŞMUYOR → BEKLE <span class="muted">\(matematik LONG\)<\/span>/);
    // R/R below 1.5 → BEKLE in the panel as well.
    c.vision.bias = "LONG";
    c.math.decision.scores.riskReward = 1.2;
    assert.deepEqual([panel(view).caiSignal(c).action, panel(view).caiSignal(c).label], ["BEKLE", "RİSK/ÖDÜL YETERSİZ"]);
    // No Vision AI result → BEKLE.
    c.math.decision.scores.riskReward = 2;
    c.vision = null;
    assert.deepEqual([panel(view).caiSignal(c).action, panel(view).caiSignal(c).label], ["BEKLE", "GÖRSEL AI DOĞRULAMASI YOK"]);
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

// ---------------------------------------------------------------------------
// 9. Existing data and history kept
// ---------------------------------------------------------------------------

test("history: the gate never changes or removes tracked decisions; Vision AI history is append-only", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    await lib.runChartAi(now, { autoVision: false });
    const before = await store.readJSON(lib.DOC_KEY, null, true);
    const v = await lib.chartCandles("ETH", "1h", now);
    const a = lib.analyzeCandleSet(v.candles);
    vis.setVisionGenerator(async () => ({ text: modelFor(a, { bias: "SHORT" }) }));
    await lib.visionFor("ETH", "1h", v.candles, a, now, false, v.data);
    vis.setVisionGenerator(async () => ({ text: modelFor(a, { bias: "BEKLE" }) }));
    await lib.visionFor("ETH", "1h", v.candles, a, now + 1000, true, v.data);
    await lib.chartView(now + 2000);
    const after = await store.readJSON(lib.DOC_KEY, null, true);
    assert.deepEqual(after.records, before.records, "tracked decisions unchanged by the gate and the panel view");
    const hist = await lib.readVisionHistory("ETH", "1h", now + 2000);
    assert.equal(hist.length, 2, "both Vision AI results kept");
    for (const f of ["public/js/chart-consensus.js", "public/js/chart-vision.js", "netlify/lib/chart-ai.mts"]) assert.doesNotMatch(src(f), /\.delete\(|removeItem|\.splice\(/, `${f}: deletes nothing`);
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

// ---------------------------------------------------------------------------
// 10. No automatic trading, no orders, no withdrawals
// ---------------------------------------------------------------------------

test("safety: consensus code sends no orders and uses no exchange key; trading and withdrawals stay disabled", () => {
  for (const f of ["public/js/chart-consensus.js", "public/js/chart-vision.js", "public/js/chart-patterns.js", "netlify/lib/chart-ai.mts"]) {
    const s = src(f);
    assert.doesNotMatch(s, /\/order|newOrder|\/fapi\/v1\/order|\/sapi\/|leverage\s*[:=]|marginType|withdraw/i, `${f}: no order / leverage / withdrawal`);
    assert.doesNotMatch(s, /X-MBX-APIKEY|signature=|fetch\(/, `${f}: no exchange key, signed request or network call`);
  }
  assert.match(src("netlify/lib/bitvavo.mts"), /export const TRADING_ENABLED = false;/);
  assert.match(src("netlify/lib/bitvavo.mts"), /export const WITHDRAWALS_ENABLED = false;/);
  assert.match(src("public/js/chart-vision.js"), /Otomatik işlem kapalıdır; emir gönderilmez\./);
  assert.match(src("public/index.html"), /<tr><td>Otomatik işlem<\/td><td class="green">KAPALI<\/td><\/tr>/);
});
