// BTC 15m live test of 2026-12-10 (candle 17:30–17:45 UTC = 18:30–18:45 local): the math engine said BEKLE
// (candidate SHORT), 15m / 1h trends were aligned (DOWN), and the Vision AI result showed VERİ UYUŞMAZLIĞI.
//
// Investigation of the stored result: coin (BTC), timeframe (15m), candle open / close time, the last candle of the
// image, the image close and the close the model read (47,632.38) all matched Binance. The only failed check was
// "Son mum yönü": the model answered green, the Binance candle was red (open 47,661.18 → close 47,632.38), and green
// was the colour of the previous candle (17:15–17:30). In the image the newest candle had a 3-pixel body and sat
// against the price axis, so the model read the candle before it.
//
// These tests cover:
//   • the exact live case: MATCHED binding, only the candle-colour check fails, the cause is named, signal BEKLE
//   • the Vision AI never turns BEKLE into LONG / SHORT on its own, and a mismatch holds a math LONG / SHORT too
//   • the stored result and its history never say UYUMLU when the data check failed (no score)
//   • a cached result of the same candle is labelled as cache and stays VERİ UYUŞMAZLIĞI; after the next candle
//     closes it is ESKİ VERİ, never a new result
//   • a correct read of the same chart is still GÜNCEL / UYUMLU (working behaviour unchanged)
//   • the chart image marks the newest closed candle and keeps it away from the axis; the prompt names that candle
//   • safety: automatic trading and withdrawals stay disabled, no order code, stored data kept
// Binance and the Vision model are mocked; Blobs runs locally. No real network call, no order, no key.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { BlobsServer } from "@netlify/blobs/server";
import { bindVision, signalGate } from "../public/js/chart-vision.js";
import { visionDataCheck } from "../public/js/chart-reliability.js";
import { klineRows, randomCandles, candle } from "./chart-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p) => readFileSync(join(here, "..", p), "utf8");
let server, dir, store, lib, vis, img;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-lastcandle-"));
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
});

async function reset() {
  const { blobs } = await store.store().list();
  await Promise.all(blobs.map((b) => store.store().delete(b.key)));
}

// ---------------------------------------------------------------------------
// The live case, field by field (values of the stored BTC 15m result)
// ---------------------------------------------------------------------------

const OPEN = Date.parse("2026-12-10T17:30:00Z");
const CLOSE = OPEN + 900_000 - 1; // 17:44:59.999 UTC
const RUN_AT = Date.parse("2026-12-10T17:49:59.155Z");
const NOW = Date.parse("2026-12-10T17:52:00Z");

const liveMath = (decision = { action: "BEKLE", candidate: "SHORT", blockers: ["hacim onayı yok"], scores: { riskReward: 1.1 } }) => ({
  symbol: "BTC",
  tf: "15m",
  openTime: OPEN,
  closeTime: CLOSE,
  close: 47632.38,
  checkedAt: RUN_AT,
  candle: { open: 47661.18, high: 47715.5, low: 47513.97, close: 47632.38, volume: 178.98375 },
  trend: { direction: "DOWN", score: -0.6 },
  indicators: { atr: 180 },
  support: [],
  resistance: [],
  patterns: [],
  decision,
  data: { interval: "15m", fetchedAt: Date.parse("2026-12-10T17:50:00.085Z"), closedOnly: true },
});

const liveVision = (extra = {}) => ({
  ok: true,
  schema: 2,
  symbol: "BTC",
  tf: "15m",
  candleOpenTime: OPEN,
  candleCloseTime: CLOSE,
  at: RUN_AT,
  model: "gemini-3.5-flash",
  trend: "DOWN",
  bias: "BEKLE",
  confidence: 55,
  patterns: [],
  support: [],
  resistance: [],
  readClose: 47632.38,
  lastCandle: "UP",
  volume: "LOW",
  fieldIssues: [],
  data: { market: "Binance spot", interval: "15m", imageCandles: 120, imageTo: CLOSE, lastClose: 47632.38, mathClose: 47632.38, lastCandleDir: -1, prevCandleDir: 1, lagCandles: 0 },
  ...extra,
});

test("live BTC 15m case: same coin, timeframe and candle times; only the candle colour fails, the cause is named", () => {
  const math = liveMath();
  const vision = liveVision();
  // 1–3: same coin, same timeframe, open AND close time identical, newest closed candle.
  const b = bindVision(math, vision, "BTC", "15m", NOW);
  assert.equal(b.status, "MATCHED", "coin, timeframe, open and close time all match");
  assert.deepEqual(b.reasons, []);
  assert.equal(b.math.openTime, b.vision.openTime);
  assert.equal(b.math.endTime, b.vision.endTime);
  // 4 / 6: the image ends at this candle and the close read is identical; only the colour check fails.
  const dc = visionDataCheck(math, vision, "15m", NOW);
  assert.equal(dc.status, "MISMATCH");
  assert.equal(dc.label, "VERİ UYUŞMAZLIĞI");
  const failed = dc.checks.filter((c) => c.ok === false).map((c) => c.key);
  assert.deepEqual(failed, ["lastCandle"], "the only mismatching field is the last candle's colour");
  for (const k of ["identity", "newest", "sameCandle", "imageEnd", "imageClose", "readClose", "volumeField"]) assert.equal(dc.checks.find((c) => c.key === k).ok, true, k);
  const lc = dc.checks.find((c) => c.key === "lastCandle");
  assert.equal(lc.cause, "PREVIOUS_CANDLE");
  assert.match(lc.detail, /görsel AI yeşil, Binance kırmızı/);
  assert.match(lc.detail, /bir önceki mumu okumuş/);
  // A colour that is not the previous candle's is still a mismatch, without that cause.
  const other = visionDataCheck(math, liveVision({ data: { ...liveVision().data, prevCandleDir: -1 } }), "15m", NOW).checks.find((c) => c.key === "lastCandle");
  assert.equal(other.ok, false);
  // PR #21: not the previous candle's colour; the Binance body (−0.06 %) is very small, which is named instead.
  assert.notEqual(other.cause, "PREVIOUS_CANDLE");
  assert.equal(other.cause, "SMALL_BODY");
  assert.doesNotMatch(other.detail, /bir önceki/);
});

test("live BTC 15m case: VERİ UYUŞMAZLIĞI keeps BEKLE; the Vision AI alone never gives LONG / SHORT", () => {
  const math = liveMath();
  const dataStatus = visionDataCheck(math, liveVision(), "15m", NOW).status;
  const g = signalGate(math, bindVision(math, liveVision(), "BTC", "15m", NOW), "BTC", "15m", { dataStatus, now: NOW, vision: liveVision() });
  assert.equal(g.action, "BEKLE");
  assert.equal(g.status, "DATA");
  assert.equal(g.label, "VERİ UYUŞMAZLIĞI");
  assert.equal(g.engine.status, "UNVERIFIED");
  // The Vision AI says SHORT (same as the math candidate) and even reads the candle correctly: the math engine
  // said BEKLE, so the signal stays BEKLE.
  for (const bias of ["SHORT", "LONG"]) {
    const v = liveVision({ bias, lastCandle: "DOWN" });
    const ds = visionDataCheck(math, v, "15m", NOW).status;
    assert.equal(ds, "CURRENT");
    const s = signalGate(math, bindVision(math, v, "BTC", "15m", NOW), "BTC", "15m", { dataStatus: ds, now: NOW, vision: v });
    assert.equal(s.action, "BEKLE", `Vision AI ${bias} alone never becomes a trade signal`);
    assert.equal(s.visionAction, bias);
  }
  // A complete math SHORT with the same Vision AI SHORT is still held while the data check fails.
  const short = liveMath({ action: "SHORT", candidate: "SHORT", blockers: [], scores: { riskReward: 2.4 }, levels: { entry: 47632.38, sl: 47900, tp1: 47300, tp2: 47100, tp3: 46900 } });
  const v = liveVision({ bias: "SHORT" });
  const ds = visionDataCheck(short, v, "15m", NOW).status;
  assert.equal(ds, "MISMATCH");
  const held = signalGate(short, bindVision(short, v, "BTC", "15m", NOW), "BTC", "15m", { dataStatus: ds, now: NOW, vision: v });
  assert.equal(held.action, "BEKLE");
  assert.equal(held.held, true);
  assert.equal(held.status, "DATA");
});

// ---------------------------------------------------------------------------
// Server: stored result, cache and panel view
// ---------------------------------------------------------------------------

// Binance mock whose candle before the newest closed one is green and whose newest closed candle is a small red one
// (like 17:15 and 17:30 in the live test). Anything else except local Blobs fails the test.
function mockBinance() {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://localhost")) return real(url, init);
    if (u.includes("/api/v3/klines")) {
      const q = new URL(u).searchParams;
      const rows = klineRows(q.get("interval"), Number(q.get("limit")), q.get("endTime") ? Number(q.get("endTime")) : undefined, Date.now());
      // rows[-1] is the forming candle, rows[-2] the newest closed one, rows[-3] the one before it.
      const prev = rows[rows.length - 3];
      const last = rows[rows.length - 2];
      const po = Number(prev[1]);
      prev[4] = po + 1.2; // green
      prev[2] = po + 1.5;
      prev[3] = po - 0.3;
      last[1] = prev[4];
      last[4] = prev[4] - 0.06; // small red body
      last[2] = prev[4] + 0.4;
      last[3] = prev[4] - 0.5;
      const f = rows[rows.length - 1];
      f[1] = last[4];
      return Response.json(rows);
    }
    throw new Error(`unexpected network call in test: ${new URL(u).host}`);
  };
  return { restore: () => (globalThis.fetch = real) };
}

// Model answer: exact close, colour of the previous candle (green) or of the newest candle (red).
const answer = (a, colour) => JSON.stringify({ trend: "DOWN", patterns: [], support: [a.close * 0.99], resistance: [a.close * 1.01], long_zone: null, short_zone: null, bias: "SHORT", confidence: 60, summary: "test", last_close: a.close, last_candle: colour, volume: "NORMAL" });

test("server: a result whose data check failed is stored and kept in history as VERİ UYUŞMAZLIĞI, never UYUMLU", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    const v = await lib.chartCandles("BTC", "15m", now);
    const a = lib.analyzeCandleSet(v.candles);
    assert.equal(Math.sign(a.candle.close - a.candle.open), -1, "newest closed candle is red");
    assert.equal(Math.sign(v.candles.at(-2).close - v.candles.at(-2).open), 1, "the candle before it is green");
    let calls = 0;
    vis.setVisionGenerator(async () => (calls++, { text: answer(a, "green") }));
    const r = await lib.visionFor("BTC", "15m", v.candles, a, now, false, v.data);
    assert.equal(r.ok, true);
    assert.equal(calls, 1);
    assert.equal(r.symbol, "BTC");
    assert.equal(r.tf, "15m");
    assert.equal(r.candleOpenTime, a.openTime);
    assert.equal(r.candleCloseTime, a.closeTime);
    assert.equal(r.data.imageTo, a.closeTime, "the image ends at the analysed candle");
    assert.equal(r.data.prevCandleDir, 1);
    assert.equal(r.data.lastCandleDir, -1);
    assert.equal(r.data.imageVersion, img.CHART_VERSION);
    assert.equal(r.dataCheck.status, "MISMATCH");
    assert.deepEqual(r.dataCheck.checks.filter((c) => c.ok === false).map((c) => c.key), ["lastCandle"]);
    assert.equal(r.dataCheck.checks.find((c) => c.key === "lastCandle").cause, "PREVIOUS_CANDLE");
    // Stored comparison: no agreement label and no score; the computed values only under `unverified`.
    assert.equal(r.comparison.status, "DATA_MISMATCH");
    assert.equal(r.comparison.label, "VERİ UYUŞMAZLIĞI");
    assert.equal(r.comparison.score, null);
    assert.deepEqual(r.comparison.matches, []);
    assert.ok(r.comparison.unverified && Number.isFinite(r.comparison.unverified.score));
    const saved = await store.readJSON(lib.visionKey("BTC", "15m"), null, true);
    assert.equal(saved.comparison.status, "DATA_MISMATCH");
    const hist = await lib.readVisionHistory("BTC", "15m", now);
    assert.equal(hist.length, 1);
    assert.equal(hist[0].comparison.label, "VERİ UYUŞMAZLIĞI");
    assert.equal(hist[0].dataCheck.label, "VERİ UYUŞMAZLIĞI");

    // Panel view: never current, never UYUMLU, no verified formation, signal BEKLE, the failed field is reported.
    const view = await lib.chartView(now);
    const c = view.combos.find((x) => x.key === "BTC-15m");
    assert.equal(c.binding.status, "MATCHED");
    assert.equal(c.visionStatus.current, false);
    assert.equal(c.visionStatus.dataStatus, "MISMATCH");
    assert.equal(c.comparison.status, "DATA_MISMATCH");
    assert.equal(c.comparison.score, null);
    assert.equal(c.signal.action, "BEKLE");
    assert.equal(c.signal.status, "DATA");
    assert.equal(c.signal.label, "VERİ UYUŞMAZLIĞI");
    assert.equal(c.visionFormations.bound, false, "an unverified result cannot verify a formation");
    assert.equal(c.visionFormations.counts.confirmed, 0, "no Vision AI formation is ONAYLI");
    assert.ok(c.reliability.warnings.some((w) => /VERİ UYUŞMAZLIĞI: Son mum yönü — görsel AI yeşil, Binance kırmızı — .*bir önceki mumu okumuş/.test(w.text)));

    // 5: asking again for the same candle returns the stored result marked as cache (no new model call); it is
    // still VERİ UYUŞMAZLIĞI, never a new result.
    const again = await lib.visionFor("BTC", "15m", v.candles, a, now + 5000, false, v.data);
    assert.equal(again.cached, true);
    assert.equal(calls, 1);
    assert.equal(again.at, r.at);
    assert.equal(again.dataCheck.status, "MISMATCH");
    assert.equal(again.comparison.status, "DATA_MISMATCH");

    // After the next candle closes the result is old: never current, never UYUMLU, BEKLE.
    const later = await lib.chartView(now + 900_000);
    const cl = later.combos.find((x) => x.key === "BTC-15m");
    assert.notEqual(cl.binding.status, "MATCHED");
    assert.equal(cl.visionStatus.current, false);
    assert.ok(!["MATCH", "PARTIAL"].includes(cl.comparison.status));
    assert.equal(cl.comparison.score, null);
    assert.equal(cl.signal.action, "BEKLE");
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("server: a correct read of the same chart stays GÜNCEL and is compared as current (working path unchanged)", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    const v = await lib.chartCandles("BTC", "15m", now);
    const a = lib.analyzeCandleSet(v.candles);
    vis.setVisionGenerator(async () => ({ text: answer(a, "red") }));
    const r = await lib.visionFor("BTC", "15m", v.candles, a, now, false, v.data);
    assert.equal(r.dataCheck.status, "CURRENT");
    assert.ok(["MATCH", "PARTIAL", "MISMATCH"].includes(r.comparison.status), "a verified result keeps its real comparison");
    assert.ok(Number.isFinite(r.comparison.score));
    assert.equal(r.comparison.unverified, undefined);
    const c = (await lib.chartView(now)).combos.find((x) => x.key === "BTC-15m");
    assert.equal(c.binding.status, "MATCHED");
    assert.equal(c.visionStatus.dataStatus, "CURRENT");
    assert.equal(c.visionStatus.current, true);
    assert.notEqual(c.comparison.status, "DATA_MISMATCH");
    // The math engine still decides: a LONG / SHORT only when it said so and both engines agree.
    if (c.math.decision.action === "BEKLE") assert.equal(c.signal.action, "BEKLE");
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

// ---------------------------------------------------------------------------
// Chart image and prompt: the newest closed candle is marked
// ---------------------------------------------------------------------------

function pixels(png) {
  let off = 8;
  let w = 0;
  let h = 0;
  const idat = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8).toString("ascii");
    const data = png.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
    }
    if (type === "IDAT") idat.push(data);
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  return { w, h, at: (x, y) => [...raw.subarray(y * (w * 3 + 1) + 1 + x * 3, y * (w * 3 + 1) + 1 + x * 3 + 3)] };
}
const same = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const UP = [57, 232, 121];
const DOWN = [255, 98, 98];

test("chart image: the newest closed candle has its own column, a white marker and empty space up to the axis", () => {
  // A green candle followed by a tiny red one at the end, like the live BTC chart.
  const cs = randomCandles(300);
  const p = cs[cs.length - 2];
  cs[cs.length - 2] = candle(p.openTime, 900_000, p.open, p.open + 1.6, p.open - 0.2, p.open + 1.4, p.volume);
  const q = cs[cs.length - 1];
  const o = cs[cs.length - 2].close;
  cs[cs.length - 1] = candle(q.openTime, 900_000, o, o + 0.3, o - 0.4, o - 0.05, q.volume);
  const { png, meta } = img.renderChartPng(cs);
  assert.equal(meta.version, img.CHART_VERSION);
  assert.equal(meta.to, cs.at(-1).closeTime, "the image ends at the newest closed candle");
  const px = pixels(png);
  // PR #21: the close-up panel is drawn right of the axis, so the main chart's right edge comes from the meta.
  const plotR = meta.plotR;
  assert.equal(plotR, img.MAIN_W - 92);
  // Highlighted column behind the newest candle (top of the price area and the volume area).
  assert.ok(same(px.at(meta.lastX, 14), img.LAST_BAND), "column at the top of the price area");
  assert.ok(same(px.at(meta.lastX, px.h - 12), img.LAST_BAND) || same(px.at(meta.lastX - 3, px.h - 12), img.LAST_BAND), "column in the volume area");
  // White triangle at the newest candle.
  let mark = 0;
  for (let y = 0; y < px.h; y++) for (let x = meta.lastX - 6; x <= meta.lastX + 6; x++) if (same(px.at(x, y), img.LAST_MARK)) mark++;
  assert.ok(mark >= 20, `white marker drawn (${mark} px)`);
  // The newest candle is drawn in its own colour (red) in that column.
  let red = 0;
  for (let y = 0; y < px.h; y++) if (same(px.at(meta.lastX, y), DOWN)) red++;
  assert.ok(red > 3, "newest candle is red in its column");
  // Empty space between the newest candle and the axis line: no candle pixel there.
  const slot = (plotR - 8) / (img.CHART_CANDLES + img.RIGHT_GAP_SLOTS);
  assert.ok(plotR - meta.lastX >= slot * img.RIGHT_GAP_SLOTS, "newest candle is away from the axis");
  let stray = 0;
  for (let y = 0; y < Math.round(px.h * 0.76); y++) for (let x = Math.ceil(meta.lastX + slot); x < plotR; x++) if (same(px.at(x, y), UP) || same(px.at(x, y), DOWN)) stray++;
  assert.equal(stray, 0, "no candle between the newest candle and the axis");
});

test("prompt: the Vision AI is told which candle is the newest one and to read its colour, not the previous one", () => {
  const { meta } = img.renderChartPng(randomCandles(300));
  const p = vis.visionPrompt("BTC", "15m", meta);
  assert.match(p, /BTC\/USDT 15 dakikalık/);
  assert.match(p, /EN SON KAPANAN MUM İŞARETLİDİR/);
  assert.match(p, /beyaz bir üçgen/);
  assert.match(p, /last_candle: YALNIZCA vurgulu sütundaki işaretli son mumun gövde rengi/);
  assert.match(p, /bir önceki mumun rengi değil/);
});

// ---------------------------------------------------------------------------
// Safety
// ---------------------------------------------------------------------------

test("safety: trading and withdrawals stay disabled; the changed files send no order and use no exchange key", () => {
  assert.match(src("netlify/lib/bitvavo.mts"), /export const TRADING_ENABLED = false;/);
  assert.match(src("netlify/lib/bitvavo.mts"), /export const WITHDRAWALS_ENABLED = false;/);
  for (const f of ["netlify/lib/chart-image.mts", "netlify/lib/chart-vision.mts", "netlify/lib/chart-ai.mts", "public/js/chart-reliability.js"]) {
    const s = src(f);
    assert.doesNotMatch(s, /\/api\/v3\/order|\/order\b|newOrder|placeOrder|withdraw/i, `${f}: no order / withdrawal code`);
    assert.doesNotMatch(s, /BITVAVO_API|X-MBX-APIKEY|apiSecret/i, `${f}: no exchange key`);
  }
});
