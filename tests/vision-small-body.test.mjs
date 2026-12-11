// PR #21 — BTC/USDT 15m live test of 2026-12-11 (candle 07:00–07:15 UTC): the math engine and the Vision AI showed
// the same candle close time, coin / timeframe / close time matched, the math data was current, 15m / 1h were aligned
// (DÜŞÜŞ), the Vision AI result showed VERİ UYUŞMAZLIĞI, the signal was BEKLE (adjusted estimate score 19/100).
//
// Root cause (fixture: real Binance candles + the stored Vision AI result, read only):
//   • Every check passed except "Son mum yönü": the model answered green, the Binance candle was red
//     (open 46,849.14 → close 46,831.98, −0.037 %). The candle before it was red too, so this was not a misread of
//     the previous candle (the PR #20 fix): the colour of the newest candle itself was misread.
//   • In the image (version 2) that body was 3 px high and the EMA 20 line, drawn over the candles, ran through it.
//     Two candles to the left stood a large green candle (06:30, +0.63 %).
//   • Every stored colour mismatch made with the marked image (version ≥ 2) is on a candle with a body below 0.1 %.
//   • The math engine listed "Sahte kırılım — destek altı (Bear trap)" as ONAYLI although the closes stayed below
//     the broken support for 7 candles (04:45–06:15) before the return: no limit on the time beyond the level.
//
// Fix: image version 3 (candles over the EMA lines, close-up panel of the last candles on their own scale), the
// drawn OHLCV of the newest candle stored and compared with Binance, the small-body cause named, and a mathematical
// verification (four checks) for fake breakouts. The data check is not relaxed: a wrong colour is still
// VERİ UYUŞMAZLIĞI and the signal is still BEKLE.
// Binance and the Vision model are mocked; Blobs runs locally. No real network call, no order, no key.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { BlobsServer } from "@netlify/blobs/server";
import { parseKlines } from "../public/js/engine.js";
import { analyzeAt, buildContext, summarizeChart, validateCandles, FAKE_BREAKOUT_MAX_BARS } from "../public/js/chart-patterns.js";
import { bindVision, compareAnalyses, signalGate } from "../public/js/chart-vision.js";
import { SMALL_BODY_PCT, visionDataCheck, volumeReport } from "../public/js/chart-reliability.js";
import { classifyFormations, formationScore, patternAgreement, verifyVisionPatterns } from "../public/js/chart-consensus.js";
import { pinClock, warmup, zigzag } from "./chart-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p) => readFileSync(join(here, "..", p), "utf8");
const LIVE = JSON.parse(readFileSync(join(here, "fixtures/live-2026-12-11-btc15m.json"), "utf8"));

const TF = 900_000;
const OPEN = Date.parse("2026-12-11T07:00:00Z");
const CLOSE = OPEN + TF - 1; // 07:14:59.999 UTC → "Mum kapanışı 07:15 UTC"
const RUN_AT = LIVE.storedVision.at; // 07:19:47 UTC
const NOW = Date.parse("2026-12-11T07:21:00Z");

let server, dir, store, lib, vis, img, unpinClock;

before(async () => {
  // Fixed clock at the moment of the live run: the server stamps the Binance fetch time (fetchedAt) with the clock,
  // while the checks below are evaluated at NOW. With the real clock a run before 07:21 UTC saw the data as
  // "fetched hours ago" (ESKİ VERİ) and a run on another day as fetched in the future.
  unpinClock = pinClock(RUN_AT);
  dir = mkdtempSync(join(tmpdir(), "blobs-smallbody-"));
  server = new BlobsServer({ directory: dir, token: "local", port: 0 });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: "test-site", token: "local" })).toString("base64");
  store = await import("../netlify/lib/store.mts");
  lib = await import("../netlify/lib/chart-ai.mts");
  vis = await import("../netlify/lib/chart-vision.mts");
  img = await import("../netlify/lib/chart-image.mts");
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

// The real closed candles, validated exactly like the server does, and the math entry of the 07:00 candle.
function liveCandles(now = NOW) {
  const v = validateCandles(parseKlines(LIVE.klines), TF, now);
  assert.ok(v.ok);
  return v.candles;
}
function liveMath(now = NOW) {
  const candles = liveCandles(now);
  const a = analyzeAt(buildContext(candles), candles.length - 1);
  const m = lib.mathEntry("BTC", "15m", { candles, issues: [], data: { interval: "15m", fetchedAt: RUN_AT, closedOnly: true, lagCandles: 0 } }, a, now);
  return { candles, a, m };
}

// The same analysis with a complete math SHORT (control): with a current, matching, agreeing Vision AI read the gate
// shows SHORT, so every BEKLE below comes from the gate and not from the math decision.
function shortMath(m) {
  return { ...m, decision: { ...m.decision, action: "SHORT", candidate: "SHORT", blockers: [], scores: { ...m.decision.scores, riskReward: 2.4 }, levels: { entry: 46831.98, sl: 47100, tp1: 46600, tp2: 46400, tp3: 46200 } } };
}
const gate = (m, v, now = NOW) => signalGate(m, bindVision(m, v, "BTC", "15m", now), "BTC", "15m", { dataStatus: v ? visionDataCheck(m, v, "15m", now).status : null, now, vision: v });

// Decodes our own PNG (filter 0, RGB).
function pixels(png) {
  let off = 8;
  const idat = [];
  let w = 0;
  let h = 0;
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8).toString("ascii");
    const data = png.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") [w, h] = [data.readUInt32BE(0), data.readUInt32BE(4)];
    if (type === "IDAT") idat.push(data);
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  return { w, h, at: (x, y) => { const i = y * (w * 3 + 1) + 1 + x * 3; return [raw[i], raw[i + 1], raw[i + 2]]; } };
}
const same = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const UP = [57, 232, 121];
const DOWN = [255, 98, 98];

// ---------------------------------------------------------------------------
// 1 — Root cause, from the real data
// ---------------------------------------------------------------------------

test("live case: coin, timeframe and candle close time match; only the colour of a −0.037 % candle fails (SMALL_BODY)", () => {
  const { m } = liveMath();
  const v = LIVE.storedVision;
  // Same candle on both engines: open 07:00, close 07:14:59.999 UTC, newest closed candle at NOW.
  assert.equal(m.openTime, OPEN);
  assert.equal(m.closeTime, CLOSE);
  assert.equal(v.candleOpenTime, m.openTime);
  assert.equal(v.candleCloseTime, m.closeTime);
  assert.equal(v.symbol, "BTC");
  assert.equal(v.tf, "15m");
  const b = bindVision(m, v, "BTC", "15m", NOW);
  assert.equal(b.status, "MATCHED");
  assert.deepEqual(b.reasons, []);
  // The real Binance candle: red, body 0.037 % of the close (below SMALL_BODY_PCT); the previous one red as well.
  assert.deepEqual(m.candle, { open: 46849.14, high: 46890, low: 46779.04, close: 46831.98, volume: 170.4876 });
  const body = Math.abs(m.candle.close - m.candle.open) / m.candle.close;
  assert.ok(body < SMALL_BODY_PCT && body > 0.0003, `body ${body}`);
  assert.equal(v.data.prevCandleDir, -1, "previous candle red too: not a previous-candle misread");
  // Close read by the model and drawn in the image: identical to Binance.
  assert.equal(v.readClose, m.close);
  assert.equal(v.data.lastClose, m.close);
  // Data check of the stored result: the colour is the only failing field, named as a small body.
  const dc = visionDataCheck(m, v, "15m", NOW);
  assert.equal(dc.status, "MISMATCH");
  assert.deepEqual(dc.checks.filter((c) => c.ok === false).map((c) => c.key), ["lastCandle"]);
  const lc = dc.checks.find((c) => c.key === "lastCandle");
  assert.equal(lc.cause, "SMALL_BODY");
  assert.match(lc.detail, /görsel AI yeşil, Binance kırmızı — son mumun gövdesi çok küçük \(%0\.037/);
  assert.doesNotMatch(lc.detail, /bir önceki mumu/);
  // Image of version 2: the drawn OHLCV was not stored → not verifiable, never counted as passed.
  assert.equal(dc.checks.find((c) => c.key === "imageOhlcv").ok, null);
});

test("history audit: every colour mismatch made with the marked image (version ≥ 2) is on a candle body below 0.1 %", () => {
  const rows = LIVE.audit.map((r) => {
    const dir = Math.sign(r.close - r.open);
    const vDir = r.visionColour === "UP" ? 1 : r.visionColour === "DOWN" ? -1 : 0;
    return { ...r, colourFail: !(vDir === dir || vDir === 0 || dir === 0), body: Math.abs(r.close - r.open) / r.close };
  });
  const marked = rows.filter((r) => r.imageVersion >= 2);
  assert.ok(marked.length >= 3);
  const fails = marked.filter((r) => r.colourFail);
  assert.ok(fails.length >= 1);
  for (const r of fails) assert.ok(r.body < SMALL_BODY_PCT, `${r.symbol} ${r.tf} ${new Date(r.candleOpenTime).toISOString()} body ${r.body}`);
  for (const r of marked.filter((x) => x.body >= SMALL_BODY_PCT)) assert.equal(r.colourFail, false, "larger bodies were read correctly");
  // Across all coins: small bodies fail far more often than larger ones.
  const small = rows.filter((r) => r.body < SMALL_BODY_PCT);
  const big = rows.filter((r) => r.body >= SMALL_BODY_PCT);
  assert.ok(small.filter((r) => r.colourFail).length / small.length > 0.5);
  assert.ok(big.filter((r) => r.colourFail).length / big.length < 0.2);
});

// ---------------------------------------------------------------------------
// 2–3 — Image: the newest closed candle and its real OHLCV
// ---------------------------------------------------------------------------

test("image v3: the newest closed candle is the 07:00 candle with Binance's OHLCV, red, and no line covers its body", () => {
  const { candles, m } = liveMath();
  const { png, meta } = img.renderChartPng(candles);
  assert.equal(meta.version, 3);
  assert.equal(meta.to, CLOSE, "the image ends at the analysed candle");
  assert.ok(meta.to < RUN_AT, "only closed candles are drawn");
  // Exactly the OHLCV the math engine analysed.
  assert.deepEqual({ open: meta.last.open, high: meta.last.high, low: meta.last.low, close: meta.last.close, volume: meta.last.volume }, m.candle);
  assert.equal(meta.last.openTime, OPEN);
  assert.equal(meta.last.closeTime, CLOSE);
  assert.equal(meta.last.dir, -1);
  const px = pixels(png);
  assert.equal(px.w, img.CHART_W);
  // Main chart: every pixel of the newest candle's column between open and close is red (no EMA pixel over it).
  const y = (p) => Math.round(Math.round(px.h * 0.76) - ((p - meta.min) / (meta.max - meta.min)) * (Math.round(px.h * 0.76) - 12));
  const [t, b] = [y(m.candle.open), y(m.candle.close)].sort((p, q) => p - q);
  for (let yy = t; yy <= b; yy++) assert.ok(same(px.at(meta.lastX, yy), DOWN), `main body pixel ${yy} is red`);
  // Close-up panel: the newest candle's body is large and red; the 06:30 candle is green.
  const z = meta.zoom;
  assert.equal(z.candles, img.ZOOM_CANDLES);
  assert.ok(z.x0 > meta.plotR, "the panel is right of the main chart");
  assert.ok(z.bodyBottom - z.bodyTop >= 10, `zoom body ${z.bodyBottom - z.bodyTop}px`);
  let red = 0;
  for (let yy = z.bodyTop; yy <= z.bodyBottom; yy++) if (same(px.at(z.lastX, yy), DOWN)) red++;
  assert.ok(red >= z.bodyBottom - z.bodyTop, "zoom body is red");
  let mark = 0;
  for (let yy = z.top; yy < z.bodyTop; yy++) for (let x = z.lastX - 7; x <= z.lastX + 7; x++) if (same(px.at(x, yy), img.LAST_MARK)) mark++;
  assert.ok(mark >= 20, "white marker over the newest candle in the panel");
  const slot = (z.x1 - z.x0 - 8) / z.candles;
  const greenX = Math.round(z.lastX - 2 * slot);
  let green = 0;
  for (let yy = z.top; yy <= z.bottom; yy++) if (same(px.at(greenX, yy), UP)) green++;
  assert.ok(green > 50, "06:30 candle (+0.63 %) is green in the panel");
  // A doji keeps a thin line; a non-zero body is at least ZOOM_MIN_BODY_PX high.
  const flat = candles.slice(0, -1).concat([{ ...candles.at(-1), close: candles.at(-1).open + 0.01 }]);
  const fz = img.renderChartPng(flat).meta.zoom;
  assert.ok(fz.bodyBottom - fz.bodyTop >= img.ZOOM_MIN_BODY_PX - 1);
});

test("prompt: the close-up panel is described and the colour is read from its rightmost candle", () => {
  const { meta } = img.renderChartPng(liveCandles());
  const p = vis.visionPrompt("BTC", "15m", meta);
  assert.match(p, /YAKIN GÖRÜNÜM/);
  assert.match(p, /son 6 kapanmış mumu/);
  assert.match(p, /AYNISIDIR/);
  assert.match(p, /trend, formasyon ve seviyeleri ana grafikten oku/);
  assert.match(p, /last_candle: YALNIZCA vurgulu sütundaki işaretli son mumun gövde rengi \(yakın görünüm kutusunda en sağdaki mum\)/);
});

// Binance mock: the real candles of the fixture plus the forming 07:15 candle. Anything else except local Blobs fails.
function mockBinance() {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://localhost")) return real(url, init);
    if (u.includes("/api/v3/klines")) {
      const last = LIVE.klines.at(-1);
      const forming = [OPEN + TF, last[4], last[4], last[4], last[4], "1.0", OPEN + 2 * TF - 1, "1.0", 1, "0.5", "0.5", "0"];
      return Response.json([...LIVE.klines, forming]);
    }
    throw new Error(`unexpected network call in test: ${new URL(u).host}`);
  };
  return { restore: () => (globalThis.fetch = real) };
}
const answer = (colour, extra = {}) => JSON.stringify({ trend: "DOWN", patterns: [], support: [46500], resistance: [47100], long_zone: null, short_zone: null, bias: "BEKLE", confidence: 70, summary: "test", last_close: 46831.98, last_candle: colour, volume: "LOW", ...extra });

test("server: the stored result carries the drawn OHLCV; red read → GÜNCEL, green read → VERİ UYUŞMAZLIĞI + BEKLE", async () => {
  await reset();
  const net = mockBinance();
  try {
    const v = await lib.chartCandles("BTC", "15m", RUN_AT);
    const a = lib.analyzeCandleSet(v.candles);
    assert.equal(a.openTime, OPEN);
    vis.setVisionGenerator(async () => ({ text: answer("red") }));
    const ok = await lib.visionFor("BTC", "15m", v.candles, a, RUN_AT, false, v.data);
    assert.equal(ok.ok, true);
    assert.equal(ok.data.imageVersion, 3);
    assert.deepEqual(ok.data.imageLast, { openTime: OPEN, closeTime: CLOSE, open: 46849.14, high: 46890, low: 46779.04, close: 46831.98, volume: 170.4876, dir: -1 });
    assert.equal(ok.data.zoomCandles, 6);
    assert.equal(ok.dataCheck.status, "CURRENT");
    const ohlcv = ok.dataCheck.checks.find((c) => c.key === "imageOhlcv");
    assert.equal(ohlcv.ok, true);
    assert.match(ohlcv.detail, /görüntüde kırmızı çizildi/);

    // The same chart read green (the live answer): VERİ UYUŞMAZLIĞI with the cause, never UYUMLU, signal BEKLE.
    vis.setVisionGenerator(async () => ({ text: answer("green") }));
    const bad = await lib.visionFor("BTC", "15m", v.candles, a, RUN_AT + 1000, true, v.data);
    assert.equal(bad.dataCheck.status, "MISMATCH");
    assert.deepEqual(bad.dataCheck.checks.filter((c) => c.ok === false).map((c) => c.key), ["lastCandle"]);
    assert.equal(bad.dataCheck.checks.find((c) => c.key === "lastCandle").cause, "SMALL_BODY");
    assert.equal(bad.comparison.status, "DATA_MISMATCH");
    assert.equal(bad.comparison.score, null);
    const view = await lib.chartView(NOW);
    const c = view.combos.find((x) => x.key === "BTC-15m");
    assert.equal(c.binding.status, "MATCHED");
    assert.equal(c.visionStatus.current, false);
    assert.equal(c.signal.action, "BEKLE");
    assert.equal(c.signal.label, "VERİ UYUŞMAZLIĞI");
    assert.equal(c.visionFormations.counts.confirmed, 0);
    // The Bear trap is not presented as ONAYLI anywhere in the panel view.
    assert.ok(!c.formations.confirmed.some((p) => p.type === "FAKE_BREAKOUT_DOWN"));
    assert.ok(c.formations.rejected.some((p) => p.type === "FAKE_BREAKOUT_DOWN" && Array.isArray(p.checks)));
    assert.ok(!(c.comparison.mismatches ?? []).some((x) => /Bear trap/.test(x) && /onayladı/.test(x)));
  } finally {
    net.restore();
    vis.setVisionGenerator(null);
  }
});

test("data check: a drawn OHLCV or colour that differs from Binance fails; an old record without it is not counted", () => {
  const { m } = liveMath();
  const base = { ...LIVE.storedVision, bias: "SHORT", lastCandle: "DOWN", data: { ...LIVE.storedVision.data, imageVersion: 3, imageLast: { openTime: OPEN, closeTime: CLOSE, ...m.candle, dir: -1 } } };
  assert.equal(visionDataCheck(m, base, "15m", NOW).status, "CURRENT");
  const ms = shortMath(m);
  assert.equal(gate(ms, base).action, "SHORT", "control: everything matches → the math SHORT is shown");
  for (const [name, patch] of [["open", { open: 46849.15 }], ["volume", { volume: 170 }], ["colour", { dir: 1 }], ["time", { openTime: OPEN - TF }]]) {
    const v = { ...base, data: { ...base.data, imageLast: { ...base.data.imageLast, ...patch } } };
    const dc = visionDataCheck(m, v, "15m", NOW);
    assert.equal(dc.status, "MISMATCH", name);
    assert.equal(dc.checks.find((c) => c.key === "imageOhlcv").ok, false, name);
    assert.equal(gate(ms, v).action, "BEKLE", name);
  }
  // The live answer (green) on the same candle holds a complete math SHORT as well.
  assert.equal(gate(ms, { ...base, lastCandle: "UP" }).action, "BEKLE");
  const old = { ...base, data: { ...base.data, imageLast: undefined } };
  assert.equal(visionDataCheck(m, old, "15m", NOW).status, "CURRENT");
});

// ---------------------------------------------------------------------------
// 4–5 — Bear trap: mathematical verification
// ---------------------------------------------------------------------------

test("live Bear trap: 7 candles below support before the return → REDDEDİLDİ, never ONAYLI, not used by the decision", () => {
  const { m } = liveMath();
  const trap = m.patterns.find((p) => p.type === "FAKE_BREAKOUT_DOWN");
  assert.ok(trap);
  assert.equal(trap.status, "FAILED");
  assert.equal(trap.level, 46717.53);
  assert.equal(trap.barsBeyond, 7);
  assert.ok(trap.barsBeyond > FAKE_BREAKOUT_MAX_BARS);
  assert.deepEqual(Object.fromEntries(trap.checks.map((c) => [c.key, c.ok])), { break: true, quick: false, back: true, hold: true });
  assert.match(trap.detail, /7 mum seviyenin altında kapandı \(sahte kırılım için en fazla 3\) — reddedildi/);
  assert.equal(trap.breakTime, Date.parse("2026-12-11T05:00:00Z") - 1, "the break close was the 04:45 candle");
  // Groups: rejected with its checks, never confirmed; no confirmed formation → HESAPLANMADI, never a fake 0 %.
  const F = classifyFormations(m, NOW);
  assert.ok(!F.confirmed.some((p) => p.type === "FAKE_BREAKOUT_DOWN"));
  const r = F.rejected.find((p) => p.type === "FAKE_BREAKOUT_DOWN");
  assert.equal(r.classLabel, "REDDEDİLDİ");
  assert.equal(r.checks.length, 4);
  assert.equal(formationScore(m, F).status, "NOT_CALCULATED");
  // The decision no longer counts it as LONG evidence.
  assert.equal(m.decision.action, "BEKLE");
  assert.notEqual(m.decision.primaryPattern, "FAKE_BREAKOUT_DOWN");
  assert.ok(!m.decision.reasons.some((x) => /lehine: Sahte kırılım/.test(x)));
  // A Vision AI claiming a confirmed Bear trap on this candle is rejected by the closed candles.
  const claim = { ...LIVE.storedVision, lastCandle: "DOWN", patterns: [{ type: "FAKE_BREAKOUT_DOWN", label: "Bear trap", dir: 1, confirmed: true }] };
  const VF = verifyVisionPatterns(F, claim, true);
  assert.equal(VF.counts.confirmed, 0);
  assert.equal(VF.rejected[0].type, "FAKE_BREAKOUT_DOWN");
  assert.equal(patternAgreement(F, VF).status, "NOT_CALCULATED");
  const cmp = compareAnalyses(m, claim, { now: NOW, binding: bindVision(m, claim, "BTC", "15m", NOW) });
  assert.ok(!(cmp.matches ?? []).some((x) => /Bear trap|Sahte kırılım/.test(x)));
});

// Support ≈ 98.8 tested many times (warm-up zigzag), then a break below and a return.
const W = warmup(260, 100, 1.2, 20);
const at = (cs, i) => analyzeAt(buildContext(cs), i);
const trapOf = (a) => a.patterns.find((p) => p.type === "FAKE_BREAKOUT_DOWN");

test("Bear trap verification: quick return that holds → ONAYLI (4/4); slow return, lost hold or shallow return → not ONAYLI", () => {
  // Quick: 2 candles below, return well inside, holds.
  const quick = trapOf(at(zigzag([...W, [261, 98.9], [262, 98], [263, 98.6], [264, 99.6]]), 264));
  assert.equal(quick?.status, "CONFIRMED");
  assert.ok(quick.checks.every((c) => c.ok));
  assert.ok(quick.barsBeyond <= FAKE_BREAKOUT_MAX_BARS);
  assert.match(quick.detail, /matematiksel doğrulama 4\/4/);
  const level = quick.level;
  // Slow: 7 candles below before the return → FAILED (quick).
  const slow = trapOf(at(zigzag([...W, [261, 98.9], [262, 98], [268, 98.2], [269, 99.6]]), 269));
  assert.equal(slow?.status, "FAILED");
  assert.equal(slow.checks.find((c) => c.key === "quick").ok, false);
  // Lost hold: back inside, then the next close is below the level again (within 0.1 ATR, so no new event).
  const lostCs = zigzag([...W, [261, 98.9], [262, 98], [263, 98.6], [264, 99.6]]);
  const prev = lostCs[264];
  lostCs.push({ ...prev, openTime: prev.openTime + TF, closeTime: prev.closeTime + TF, open: prev.close, close: level - 0.005, high: prev.close + 0.1, low: level - 0.1 });
  const lost = trapOf(at(lostCs, 265));
  assert.equal(lost?.status, "FAILED");
  assert.equal(lost.checks.find((c) => c.key === "hold").ok, false);
  // Shallow: the return close is only just inside the level → PENDING (ONAYSIZ), the next close decides.
  const shCs = zigzag([...W, [261, 98.9], [262, 98], [263, 98.4]]);
  const p2 = shCs[263];
  shCs.push({ ...p2, openTime: p2.openTime + TF, closeTime: p2.closeTime + TF, open: p2.close, close: level + 0.005, high: level + 0.2, low: p2.close - 0.1 });
  const sh = trapOf(at(shCs, 264));
  assert.equal(sh?.status, "PENDING");
  assert.equal(sh.checks.find((c) => c.key === "back").ok, false);
  for (const p of [slow, lost, sh]) {
    const F = classifyFormations(summarizeChart({ ...at(zigzag(W), 259), patterns: [{ ...p, time: Date.parse("2026-01-01") }] }), Date.parse("2027-01-01"));
    assert.equal(F.confirmed.length, 0, `${p.status} is never ONAYLI`);
  }
});

// ---------------------------------------------------------------------------
// 6–9 — Binding, BEKLE and safety
// ---------------------------------------------------------------------------

test("binding: other coin, timeframe or close time → UYUŞMAZLIK; next candle closed → ESKİ VERİ; always BEKLE", () => {
  const m = shortMath(liveMath().m);
  const ok = { ...LIVE.storedVision, bias: "SHORT", lastCandle: "DOWN" };
  assert.equal(visionDataCheck(m, ok, "15m", NOW).status, "CURRENT");
  assert.equal(gate(m, ok).action, "SHORT", "control: same coin, timeframe and candle, agreeing → SHORT");
  const cases = [
    ["coin", { ...ok, symbol: "ETH" }, "UNBOUND"],
    ["timeframe", { ...ok, tf: "1h" }, "UNBOUND"],
    ["close time", { ...ok, candleCloseTime: CLOSE - 1 }, "UNBOUND"],
    ["older candle", { ...ok, candleOpenTime: OPEN - TF, candleCloseTime: CLOSE - TF }, "CANDLE"],
  ];
  for (const [name, v, status] of cases) {
    assert.equal(bindVision(m, v, "BTC", "15m", NOW).status, status, name);
    assert.equal(gate(m, v).action, "BEKLE", name);
  }
  // After 07:30 the 07:00 analysis is no longer the newest closed candle: ESKİ VERİ, BEKLE.
  const later = NOW + TF;
  const b = bindVision(m, ok, "BTC", "15m", later);
  assert.equal(b.status, "STALE");
  assert.equal(gate(m, ok, later).action, "BEKLE");
  // Missing data (no Vision AI result, no analysed candle, Vision AI field missing) → BEKLE.
  assert.equal(gate(m, null).action, "BEKLE");
  assert.equal(gate({ ...m, candle: null }, ok).action, "BEKLE");
  assert.equal(gate(m, { ...ok, lastCandle: undefined, fieldIssues: [{ field: "last_candle", issue: "MISSING" }] }).action, "BEKLE");
  // Different decision of the Vision AI on the same data → MOTORLAR UYUŞMUYOR, BEKLE.
  assert.equal(gate(m, { ...ok, bias: "LONG" }).action, "BEKLE");
});

test("the Vision AI alone never gives LONG / SHORT: math BEKLE stays BEKLE even with a correct read", () => {
  const { m } = liveMath();
  assert.equal(m.decision.action, "BEKLE");
  for (const bias of ["LONG", "SHORT"]) {
    const v = { ...LIVE.storedVision, lastCandle: "DOWN", bias };
    const ds = visionDataCheck(m, v, "15m", NOW).status;
    assert.equal(ds, "CURRENT");
    const g = signalGate(m, bindVision(m, v, "BTC", "15m", NOW), "BTC", "15m", { dataStatus: ds, now: NOW, vision: v });
    assert.equal(g.action, "BEKLE", bias);
    assert.equal(g.visionAction, bias);
  }
});

test("safety: trading and withdrawals stay disabled; the changed files send no order and use no exchange key", () => {
  assert.match(src("netlify/lib/bitvavo.mts"), /export const TRADING_ENABLED = false;/);
  assert.match(src("netlify/lib/bitvavo.mts"), /export const WITHDRAWALS_ENABLED = false;/);
  for (const f of ["netlify/lib/chart-image.mts", "netlify/lib/chart-vision.mts", "netlify/lib/chart-ai.mts", "public/js/chart-reliability.js", "public/js/chart-patterns.js", "public/js/chart-consensus.js"]) {
    const s = src(f);
    assert.doesNotMatch(s, /\/api\/v3\/order|\/order\b|newOrder|placeOrder|withdraw\(/i, f);
    assert.doesNotMatch(s, /BINANCE_API_KEY|BITVAVO_API_KEY|BITVAVO_API_SECRET|X-MBX-APIKEY/, f);
  }
});
