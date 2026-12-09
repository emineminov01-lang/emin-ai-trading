// Chart AI integration tests: PNG chart, Vision AI parsing / comparison / failure handling, daily cap
// and cache, scheduled run (history preserved, no duplicates, Binance outage), dashboard endpoints and
// safety. Binance and the Vision model are mocked; Blobs runs locally. No real network call is made.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { BlobsServer } from "@netlify/blobs/server";
import { klineRows, randomCandles } from "./chart-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
let server, dir, store, lib, img, vis, shared, auth, fn, collectFn;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-chart-"));
  server = new BlobsServer({ directory: dir, token: "local", port: 0 });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: "test-site", token: "local" })).toString("base64");
  process.env.NETLIFY_AI_GATEWAY_KEY = "SECRET_GATEWAY_KEY_FOR_TEST";
  store = await import("../netlify/lib/store.mts");
  lib = await import("../netlify/lib/chart-ai.mts");
  img = await import("../netlify/lib/chart-image.mts");
  vis = await import("../netlify/lib/chart-vision.mts");
  shared = await import("../public/js/chart-vision.js");
  auth = await import("../netlify/lib/auth.mts");
  fn = (await import("../netlify/functions/chart-ai.mts")).default;
  collectFn = (await import("../netlify/functions/chart-ai-collect.mts")).default;
});

after(async () => {
  vis?.setVisionGenerator(null);
  auth?.setPanelUserResolver(null);
  delete process.env.NETLIFY_AI_GATEWAY_KEY;
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function reset() {
  const { blobs } = await store.store().list();
  await Promise.all(blobs.map((b) => store.store().delete(b.key)));
}

// Binance spot klines mocked (limit + endTime); anything else except local Blobs fails the test.
// `behind` > 0: a lagging Binance mirror whose newest closed candle is that many candles old.
function mockBinance({ fail = false, behind = 0 } = {}) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://localhost")) return real(url, init);
    calls.push(u);
    if (u.includes("/api/v3/klines")) {
      if (fail) throw new Error("Binance down");
      const q = new URL(u).searchParams;
      const ms = q.get("interval") === "1h" ? 3_600_000 : 900_000;
      const now = behind > 0 ? Date.now() - (behind + 1) * ms : Date.now();
      return Response.json(klineRows(q.get("interval"), Number(q.get("limit")), q.get("endTime") ? Number(q.get("endTime")) : undefined, now));
    }
    throw new Error(`unexpected network call in test: ${new URL(u).host}`);
  };
  return { calls, restore: () => (globalThis.fetch = real) };
}

const VISION_JSON = (extra = {}) =>
  JSON.stringify({ trend: "UP", patterns: [{ name: "DOUBLE_BOTTOM", direction: "bullish", confirmed: true }, { name: "NOT_A_PATTERN", direction: "bullish", confirmed: true }], support: [100, 5], resistance: [104], long_zone: { from: 101, to: 100 }, short_zone: null, bias: "LONG", confidence: 140, summary: "Görsel test özeti", ...extra });

// ---------------------------------------------------------------------------
// PNG chart image
// ---------------------------------------------------------------------------

test("chart image: valid PNG (signature, IHDR, CRC, pixel data) with candles drawn", () => {
  const cs = randomCandles(300);
  const { png, meta } = img.renderChartPng(cs);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let off = 8;
  const chunks = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8).toString("ascii");
    const data = png.subarray(off + 8, off + 8 + len);
    assert.equal(png.readUInt32BE(off + 8 + len), img.crc32(png.subarray(off + 4, off + 8 + len)), `${type} CRC`);
    chunks.push({ type, data });
    off += 12 + len;
  }
  assert.deepEqual(chunks.map((c) => c.type), ["IHDR", "IDAT", "IEND"]);
  const w = chunks[0].data.readUInt32BE(0);
  const h = chunks[0].data.readUInt32BE(4);
  assert.equal(w, img.CHART_W);
  assert.equal(h, img.CHART_H);
  const raw = inflateSync(chunks[1].data);
  assert.equal(raw.length, (w * 3 + 1) * h);
  let green = 0;
  let red = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * (w * 3 + 1) + 1 + x * 3;
      if (raw[p] === 57 && raw[p + 1] === 232 && raw[p + 2] === 121) green++;
      if (raw[p] === 255 && raw[p + 1] === 98 && raw[p + 2] === 98) red++;
    }
  }
  assert.ok(green > 500 && red > 500, "rising and falling candles are drawn");
  assert.equal(meta.candles, img.CHART_CANDLES);
  const shown = cs.slice(-img.CHART_CANDLES);
  assert.ok(meta.min <= Math.min(...shown.map((c) => c.low)) && meta.max >= Math.max(...shown.map((c) => c.high)));
  assert.ok(meta.gridPrices.length >= 3);
  assert.equal(meta.lastClose, cs[cs.length - 1].close);
});

// ---------------------------------------------------------------------------
// Vision AI parsing and comparison
// ---------------------------------------------------------------------------

test("vision parsing: validated, clipped, unknown patterns and out-of-range prices dropped", () => {
  const v = shared.parseVisionResponse("```json\n" + VISION_JSON({ summary: "x".repeat(900) }) + "\n```", { min: 95, max: 106 });
  assert.equal(v.ok, true);
  assert.equal(v.trend, "UP");
  assert.equal(v.bias, "LONG");
  assert.equal(v.confidence, 100, "clamped to 0–100");
  assert.deepEqual(v.patterns.map((p) => p.type), ["DOUBLE_BOTTOM"]);
  assert.deepEqual(v.support, [100], "price 5 is outside the chart and dropped");
  assert.deepEqual(v.longZone, { from: 100, to: 101 });
  assert.equal(v.shortZone, null);
  assert.equal(v.summary.length, 600);
  assert.equal(v.dropped, 2);
  assert.equal(shared.parseVisionResponse("üzgünüm, yapamam").ok, false);
  const odd = shared.parseVisionResponse(JSON.stringify({ trend: "moon", bias: "BUY NOW" }));
  assert.equal(odd.trend, "SIDEWAYS");
  assert.equal(odd.bias, "BEKLE");
});

const MATH = (action = "LONG", dir = "UP") => ({
  decision: { action },
  trend: { direction: dir },
  indicators: { atr: 1 },
  patterns: [{ type: "DOUBLE_BOTTOM", status: "CONFIRMED", dir: 1 }],
  support: [{ price: 100.4 }],
  resistance: [{ price: 104.2 }],
});

test("vision comparison: agreement, partial agreement and opposite results are reported", () => {
  const v = shared.parseVisionResponse(VISION_JSON(), { min: 95, max: 106 });
  const same = shared.compareAnalyses(MATH(), v);
  assert.equal(same.status, "MATCH");
  assert.ok(same.matches.some((m) => /Karar aynı/.test(m)));
  const opposite = shared.compareAnalyses(MATH("SHORT", "DOWN"), v);
  assert.equal(opposite.status, "MISMATCH");
  assert.ok(opposite.mismatches.some((m) => /Karar ZIT/.test(m)));
  assert.ok(opposite.mismatches.some((m) => /Trend ZIT/.test(m)));
  const wait = shared.compareAnalyses(MATH("BEKLE", "UP"), v);
  assert.ok(wait.mismatches.some((m) => /Karar farklı: matematik BEKLE, görsel AI LONG/.test(m)));
  assert.equal(shared.compareAnalyses(MATH(), { ok: false }).status, "NONE");
});

test("vision call: image sent as PNG to the configured model; failure never throws", async () => {
  const { png, meta } = img.renderChartPng(randomCandles(300));
  let req = null;
  vis.setVisionGenerator(async (r) => ((req = r), { text: VISION_JSON() }));
  const ok = await vis.runVision(png, "BTC", "15m", { ...meta, min: 90, max: 110 });
  assert.equal(ok.ok, true);
  assert.equal(ok.model, vis.VISION_MODEL);
  assert.equal(req.model, vis.VISION_MODEL);
  const parts = req.contents[0].parts;
  assert.equal(parts[0].inlineData.mimeType, "image/png");
  assert.equal(Buffer.from(parts[0].inlineData.data, "base64").subarray(1, 4).toString(), "PNG");
  assert.match(parts[1].text, /BTC\/USDT 15 dakikalık/);
  assert.doesNotMatch(JSON.stringify(req), /SECRET_GATEWAY_KEY_FOR_TEST/, "no secret in the request body");
  vis.setVisionGenerator(async () => {
    throw new Error("503 model unavailable");
  });
  const bad = await vis.runVision(png, "BTC", "15m", meta);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /matematiksel analiz geçerli/);
  vis.setVisionGenerator(async () => ({ text: "not json" }));
  assert.equal((await vis.runVision(png, "BTC", "15m", meta)).ok, false);
  vis.setVisionGenerator(null);
});

test("vision: cached per closed candle and limited per day; math result unaffected", async () => {
  await reset();
  const net = mockBinance();
  let calls = 0;
  vis.setVisionGenerator(async () => (calls++, { text: VISION_JSON() }));
  try {
    const v = await lib.chartCandles("BTC", "15m");
    const a = lib.analyzeCandleSet(v.candles);
    const first = await lib.visionFor("BTC", "15m", v.candles, a);
    assert.equal(first.ok, true);
    assert.ok(first.comparison && first.comparison.label);
    const second = await lib.visionFor("BTC", "15m", v.candles, a);
    assert.equal(second.cached, true);
    assert.equal(calls, 1, "same candle → no second model call");
    await store.writeJSON(`chart-ai/vision-count/${store.dayKey(Date.now())}`, vis.VISION_DAILY_LIMIT);
    const limited = await lib.visionFor("ETH", "15m", v.candles, a);
    assert.equal(limited.ok, false);
    assert.equal(limited.limited, true);
    assert.equal(calls, 1, "no model call over the daily cap");
    assert.equal(a.decision.action, lib.analyzeCandleSet(v.candles).decision.action);
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

// ---------------------------------------------------------------------------
// Scheduled run: history preserved, no duplicates, outage handling
// ---------------------------------------------------------------------------

test("scheduled run keeps every existing record untouched and adds only chart-ai keys", async () => {
  await reset();
  // (The local file-based Blobs server cannot hold both "signals" and "signals/archive/…"; production can.)
  const existing = {
    signals: { records: [{ id: "BTC-15m-1", status: "SL", r: -1 }], ledger: [{ id: "old" }], latest: {}, updatedAt: 1 },
    "futures/signals": { records: [{ id: "f1", status: "OPEN" }], ledger: [], latest: {}, lastCandle: {}, lastRun: 1, trackingSince: 1, source: {} },
    "futures/archive/2026-11": [{ id: "a1", status: "TP3", r: 2 }],
    state: { cursors: { BTC: 5 }, lastCandle: {}, lastRun: 1, coverageFrom: 1, lastPrune: null, gaps: [] },
    "whales/2026-12-08": [{ s: "BTC", t: 1, side: "BUY", qty: 1, usd: 1, px: 1, id: 1 }],
  };
  for (const [k, v] of Object.entries(existing)) await store.writeJSON(k, v);
  const net = mockBinance();
  vis.setVisionGenerator(async () => ({ text: VISION_JSON() }));
  try {
    const r = await lib.runChartAi(Date.now());
    assert.equal(r.updated.length, 8, "BTC/ETH/XRP/SOL × 15m/1h");
    await lib.runLearning(Date.now());
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
  for (const [k, v] of Object.entries(existing)) assert.deepEqual(await store.readJSON(k, null, true), v, `${k} unchanged`);
  const { blobs } = await store.store().list();
  const added = blobs.map((b) => b.key).filter((k) => !(k in existing));
  assert.ok(added.length > 0);
  assert.ok(added.every((k) => k.startsWith("chart-ai/")), `only chart-ai keys added: ${added.join(", ")}`);
  for (const k of ["chart-ai/signals", "chart-ai/learning/latest"]) assert.ok(added.includes(k), k);
  assert.ok(added.some((k) => k.startsWith("chart-ai/learning/history/")));
  assert.ok(added.some((k) => k.startsWith("chart-ai/dataset/")));
});

test("scheduled run: same candle analysed once, no duplicate decisions even when forced", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    await lib.runChartAi(now, { autoVision: false });
    const doc1 = await lib.readChartDoc(true);
    const again = await lib.runChartAi(now + 1000, { autoVision: false });
    assert.equal(again.updated.length, 0, "nothing new to analyse");
    // Forced re-analysis of the same candles must not add a second record for the same candle.
    const doc = await lib.readChartDoc(true);
    doc.lastCandle = {};
    await store.writeJSON(lib.DOC_KEY, doc);
    const forced = await lib.runChartAi(now + 2000, { autoVision: false });
    assert.equal(forced.updated.length, 8);
    assert.equal(forced.added.length, 0);
    const doc2 = await lib.readChartDoc(true);
    assert.deepEqual(doc2.records.map((r) => r.id), doc1.records.map((r) => r.id));
    assert.equal(new Set(doc2.records.map((r) => r.id)).size, doc2.records.length);
    for (const s of ["BTC", "ETH", "XRP", "SOL"]) for (const tf of ["15m", "1h"]) assert.ok(doc2.records.filter((r) => r.symbol === s && r.tf === tf && r.status === "OPEN").length <= 1);
    // Every latest analysis comes from closed candles only.
    for (const a of Object.values(doc2.latest)) assert.ok(a.closeTime < now);
  } finally {
    net.restore();
  }
});

test("scheduled run: Binance outage changes nothing and is retried; learning keeps the previous report", async () => {
  await reset();
  let net = mockBinance();
  const now = Date.now();
  try {
    await lib.runLearning(now - 3_600_000);
  } finally {
    net.restore();
  }
  net = mockBinance({ fail: true });
  try {
    const r = await lib.runChartAi(now, { autoVision: false });
    assert.equal(r.updated.length, 0);
    assert.equal(r.errors.length, 8);
    const doc = await lib.readChartDoc(true);
    assert.deepEqual(doc.lastCandle, {}, "no candle marked as processed");
    assert.equal(doc.records.length, 0);
    const l = await lib.runLearning(now);
    assert.equal(l.errors.length, 8);
    assert.equal(Object.keys(l.combos).length, 8, "previous reports kept");
    assert.ok(Object.values(l.combos).every((c) => c.stale));
  } finally {
    net.restore();
  }
  net = mockBinance();
  try {
    assert.equal((await lib.runChartAi(now + 1000, { autoVision: false })).updated.length, 8, "recovers on the next run");
  } finally {
    net.restore();
  }
  const hist = await lib.readLearningHistory(now);
  assert.equal(hist.length, 2, "every learning run is appended, none overwritten");
});

test("scheduled function runs collection and learning without throwing", async () => {
  await reset();
  const net = mockBinance();
  const logs = [];
  const log = console.log;
  console.log = (x) => logs.push(x);
  try {
    await collectFn(new Request("https://example.netlify.app/.netlify/functions/chart-ai-collect", { method: "POST", body: "{}" }));
  } finally {
    console.log = log;
    net.restore();
  }
  const out = JSON.parse(logs.at(-1));
  assert.equal(out.chart.updated.length, 8);
  assert.equal(out.learning.combos, 8);
});

// ---------------------------------------------------------------------------
// Dashboard endpoints
// ---------------------------------------------------------------------------

test("endpoints: panel sign-in required, private responses, PNG image, input validation, no secrets", async () => {
  await reset();
  const net = mockBinance();
  vis.setVisionGenerator(async () => ({ text: VISION_JSON() }));
  const U = (p) => `https://example.netlify.app${p}`;
  try {
    auth.setPanelUserResolver(async () => null);
    assert.equal((await fn(new Request(U("/api/chart-ai")))).status, 401);
    auth.setPanelUserResolver(async () => ({ id: "u", email: "x@example.com", roles: [] }));
    assert.equal((await fn(new Request(U("/api/chart-ai")))).status, 403);
    auth.setPanelUserResolver(async () => ({ id: "a", email: "owner@example.com", roles: ["admin"] }));

    const r = await fn(new Request(U("/api/chart-ai")));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "private, no-store");
    const body = await r.text();
    assert.doesNotMatch(body, /SECRET_GATEWAY_KEY_FOR_TEST/);
    const j = JSON.parse(body);
    assert.equal(j.mode, "live", "no scheduled run yet → computed live");
    assert.equal(j.combos.length, 8);
    for (const c of j.combos) {
      assert.ok(["LONG", "SHORT", "BEKLE"].includes(c.math.decision.action));
      assert.match(c.math.decision.scoreNote, /Tahmini skor/);
    }
    assert.equal(j.vision.model, vis.VISION_MODEL);

    const im = await fn(new Request(U("/api/chart-ai/image?symbol=ETH&tf=1h")));
    assert.equal(im.status, 200);
    assert.equal(im.headers.get("content-type"), "image/png");
    assert.equal(Buffer.from(await im.arrayBuffer()).subarray(1, 4).toString(), "PNG");
    assert.equal((await fn(new Request(U("/api/chart-ai/image?symbol=DOGE&tf=1h")))).status, 400);

    const post = (path, b, headers = {}) => fn(new Request(U(path), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(b) }));
    assert.equal((await post("/api/chart-ai/vision", { symbol: "BTC", tf: "4h" })).status, 400);
    assert.equal((await post("/api/chart-ai/vision", { symbol: "BTC", tf: "15m" }, { origin: "https://evil.example" })).status, 403);
    const v = await post("/api/chart-ai/vision", { symbol: "BTC", tf: "15m" });
    assert.equal(v.status, 200);
    const vj = await v.json();
    assert.equal(vj.ok, true);
    assert.ok(vj.comparison);

    const view = await (await fn(new Request(U("/api/chart-ai")))).json();
    const btc = view.combos.find((c) => c.key === "BTC-15m");
    assert.equal(btc.vision.ok, true);
    assert.ok(btc.comparison.label);

    const l1 = await (await post("/api/chart-ai/learn", {})).json();
    assert.equal(l1.ok, true);
    assert.equal(l1.cached, false);
    const l2 = await (await post("/api/chart-ai/learn", {})).json();
    assert.equal(l2.cached, true, "10-minute cooldown");
    assert.equal((await fn(new Request(U("/api/chart-ai/learn")))).status, 405);
  } finally {
    auth.setPanelUserResolver(null);
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("endpoints: Vision AI unavailable → math analysis still served", async () => {
  await reset();
  const net = mockBinance();
  vis.setVisionGenerator(async () => {
    throw new Error("gateway down");
  });
  auth.setPanelUserResolver(async () => ({ id: "a", email: "owner@example.com", roles: ["admin"] }));
  try {
    const v = await fn(new Request("https://example.netlify.app/api/chart-ai/vision", { method: "POST", body: JSON.stringify({ symbol: "SOL", tf: "1h" }) }));
    assert.equal(v.status, 200);
    const vj = await v.json();
    assert.equal(vj.ok, false);
    assert.match(vj.error, /matematiksel analiz geçerli/);
    const view = await (await fn(new Request("https://example.netlify.app/api/chart-ai"))).json();
    const sol = view.combos.find((c) => c.key === "SOL-1h");
    assert.ok(sol.math && sol.math.decision);
    assert.equal(sol.vision, null, "a failed vision call is not stored");
  } finally {
    auth.setPanelUserResolver(null);
    vis.setVisionGenerator(null);
    net.restore();
  }
});

// ---------------------------------------------------------------------------
// Safety: analysis only
// ---------------------------------------------------------------------------

test("safety: chart AI code sends no orders, uses no exchange keys or leverage, keeps secrets off the frontend", () => {
  const src = (p) => readFileSync(join(here, "..", p), "utf8");
  const files = ["netlify/lib/chart-ai.mts", "netlify/lib/chart-image.mts", "netlify/lib/chart-vision.mts", "netlify/functions/chart-ai.mts", "netlify/functions/chart-ai-collect.mts", "public/js/chart-patterns.js", "public/js/chart-learning.js", "public/js/chart-vision.js"];
  for (const f of files) {
    const s = src(f);
    assert.doesNotMatch(s, /\/order|newOrder|\/fapi\/v1\/(order|leverage|marginType|positionSide)|\/sapi\//i, `${f}: no order / leverage endpoint`);
    assert.doesNotMatch(s, /BITVAVO|bitvavo|createBitvavo/, `${f}: no Bitvavo access`);
    assert.doesNotMatch(s, /telegram\.mts|telegram-bot|api\.telegram\.org|sendMessage/i, `${f}: no Telegram sending`);
    assert.doesNotMatch(s, /X-MBX-APIKEY|apiKey\s*:/, `${f}: no exchange or AI key in code`);
  }
  // Frontend never reads server environment variables or the AI Gateway key (the existing Bitvavo note only
  // names its variables to explain they stay on the server).
  const front = [src("public/index.html"), ...readdirSync(join(here, "../public/js")).map((f) => src(`public/js/${f}`))].join("\n");
  assert.doesNotMatch(front, /NETLIFY_AI_GATEWAY|GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL|process\.env|Netlify\.env/);
  assert.doesNotMatch(front, /@google\/genai|generativelanguage/, "the model is only called from the server");
  // Trading stays disabled.
  assert.match(src("netlify/lib/bitvavo.mts"), /export const TRADING_ENABLED = false;/);
  assert.match(src("public/index.html"), /<tr><td>Otomatik işlem<\/td><td class="green">KAPALI<\/td><\/tr>/);
});

test("secrets: a provider error that contains the key is redacted in logs and responses", async () => {
  const { png, meta } = img.renderChartPng(randomCandles(300));
  const logged = [];
  const err = console.error;
  console.error = (...a) => logged.push(a.join(" "));
  vis.setVisionGenerator(async () => {
    throw new Error("401 https://gw.example/v1?key=SECRET_GATEWAY_KEY_FOR_TEST Bearer SECRET_GATEWAY_KEY_FOR_TEST");
  });
  try {
    const r = await vis.runVision(png, "BTC", "15m", meta);
    assert.equal(r.ok, false);
    assert.doesNotMatch(JSON.stringify(r), /SECRET_GATEWAY_KEY_FOR_TEST/);
  } finally {
    console.error = err;
    vis.setVisionGenerator(null);
  }
  assert.ok(logged.length > 0);
  assert.ok(logged.every((l) => !l.includes("SECRET_GATEWAY_KEY_FOR_TEST")), "key never logged");
  assert.match(logged.join("\n"), /\[gizli\]/);
  assert.equal(vis.redact("x?api_key=abc123&y=1"), "x?api_key=[gizli]&y=1");
});

// ---------------------------------------------------------------------------
// Data provenance, freshness and candle/time consistency
// ---------------------------------------------------------------------------

test("data provenance: source host, closed candles only, newest closed candle, forming candle dropped", async () => {
  await reset();
  const net = mockBinance();
  try {
    const now = Date.now();
    const v = await lib.chartCandles("BTC", "15m", now);
    const d = v.data;
    assert.equal(d.market, "Binance spot");
    assert.equal(d.source, "data-api.binance.vision", "first (read-only) market-data host");
    assert.equal(d.interval, "15m");
    assert.equal(d.closedOnly, true);
    assert.equal(d.formingDropped, 1, "the still-forming candle Binance returns is removed");
    assert.equal(d.lastOpenTime, lib.expectedLastOpen("15m", now));
    assert.equal(d.lagCandles, 0);
    assert.ok(d.lastCloseTime < now);
    assert.equal(d.candles, v.candles.length);
    // A view one hour later sees the same data as 4 candles behind.
    assert.equal(lib.dataInfo("15m", v.candles, {}, [], now + 3_600_000).lagCandles, 4);
  } finally {
    net.restore();
  }
});

test("view: a stored analysis older than the newest closed candle is recomputed live; old Vision AI is not compared with a newer candle", async () => {
  await reset();
  const net = mockBinance();
  vis.setVisionGenerator(async () => ({ text: VISION_JSON() }));
  try {
    const now = Date.now();
    const ms = 900_000;
    // Scheduled run and Vision AI one 15m candle ago.
    const earlier = now - ms;
    await lib.runChartAi(earlier, { autoVision: false });
    const v0 = await lib.chartCandles("BTC", "15m", earlier);
    const a0 = lib.analyzeCandleSet(v0.candles);
    const vr = await lib.visionFor("BTC", "15m", v0.candles, a0, earlier, false, v0.data);
    assert.equal(vr.ok, true);
    assert.equal(vr.candleOpenTime, a0.openTime);
    assert.equal(vr.candleCloseTime, a0.closeTime);
    assert.equal(vr.data.imageTo, a0.closeTime, "the image ends with the analysed candle");
    assert.equal(vr.data.source, "data-api.binance.vision");
    assert.equal(vr.comparison.candleOpenTime, a0.openTime);
    // Keep the scheduled run "fresh" but one candle behind.
    const doc = await lib.readChartDoc(true);
    doc.lastRun = now - 60_000;
    await store.writeJSON(lib.DOC_KEY, doc);
    const view = await lib.chartView(now);
    assert.equal(view.mode, "stored");
    const btc = view.combos.find((c) => c.key === "BTC-15m");
    assert.equal(btc.math.openTime, lib.expectedLastOpen("15m", now), "newest closed candle shown");
    assert.equal(btc.math.live, true);
    assert.equal(btc.freshness.lagCandles, 0);
    assert.ok(view.refreshed.includes("BTC-15m"));
    assert.equal(btc.comparison.sameCandle, false);
    assert.equal(btc.comparison.candleOpenTime, a0.openTime, "comparison belongs to the Vision AI candle");
    // Different candles → UYUŞMAZLIK; the comparison made with its own candle is kept, marked as historical.
    assert.equal(btc.comparison.status, "CANDLE_MISMATCH");
    assert.equal(btc.comparison.label, "UYUŞMAZLIK");
    assert.equal(btc.comparison.historical.status, vr.comparison.status, "stored same-candle comparison kept, not recomputed against a newer candle");
    assert.equal(btc.binding.status, "CANDLE");
    // Nothing from the live refresh is stored.
    assert.equal((await lib.readChartDoc(true)).latest["BTC-15m"].openTime, a0.openTime);
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("image endpoint: `end` pins the chart to the analysed candle and reports it in headers", async () => {
  await reset();
  const net = mockBinance();
  auth.setPanelUserResolver(async () => ({ id: "a", email: "owner@example.com", roles: ["admin"] }));
  try {
    const now = Date.now();
    const end = lib.expectedLastOpen("1h", now) - 2 * 3_600_000;
    const im = await fn(new Request(`https://example.netlify.app/api/chart-ai/image?symbol=ETH&tf=1h&end=${end}`));
    assert.equal(im.status, 200);
    assert.equal(im.headers.get("content-type"), "image/png");
    assert.equal(Number(im.headers.get("x-candle-open-time")), end);
    const latest = await fn(new Request("https://example.netlify.app/api/chart-ai/image?symbol=ETH&tf=1h"));
    assert.equal(Number(latest.headers.get("x-candle-open-time")), lib.expectedLastOpen("1h", now), "without end: newest closed candle");
    assert.equal(lib.candlesUntil([{ openTime: 1 }, { openTime: 2 }], 1).length, 1);
    assert.equal(lib.candlesUntil([{ openTime: 1 }], null).length, 1);
  } finally {
    auth.setPanelUserResolver(null);
    net.restore();
  }
});

test("dashboard: chart analysis load retries, times out, keeps stale data labelled, shows data timestamps; mobile overflow rules", () => {
  const html = readFileSync(join(here, "../public/index.html"), "utf8");
  const authJs = readFileSync(join(here, "../public/js/auth.js"), "utf8");
  assert.match(html, /fetch\("\/api\/chart-ai",\{cache:"no-store",signal:AbortSignal\.timeout\(30000\)\}\)/);
  assert.match(html, /caiRetry=setTimeout\(loadChartAi,60000\)/, "automatic retry after a failure");
  assert.match(html, /son başarılı yüklemeye ait ve <b>güncel olmayabilir<\/b>/, "old data is never presented as current");
  assert.match(html, /visibilitychange[\s\S]{0,120}loadChartAi/, "reload when a paused Safari tab becomes visible");
  assert.match(html, /\/api\/chart-ai\/image\?symbol=\$\{encodeURIComponent\(c\.symbol\)\}&tf=\$\{encodeURIComponent\(c\.tf\)\}&end=\$\{m\.openTime\}/);
  assert.match(html, /Veri ve zaman damgası/);
  assert.match(html, /Kapanmış mum kontrolü/);
  assert.match(html, /Görsel AI'nin mumu/);
  assert.match(html, /\.coins>\*,\.cards>\*,\.stats>\*,\.cai-grid>\*,\.cai-scores>\*\{min-width:0\}/);
  assert.match(html, /-webkit-text-size-adjust:100%/);
  assert.match(authJs, /if \(u\.origin === location\.origin && \/\^\\\/api\\\/\(\?!auth\\\/\)\/\.test\(u\.pathname\)\) await renewSession\(\);/, "session renewed before panel API calls");
});

// ---------------------------------------------------------------------------
// Reliability audit fixes: stale data (B), history (C), old results never shown as current (A)
// ---------------------------------------------------------------------------

const allKeys = async () => (await store.store().list()).blobs.map((b) => b.key).sort();

test("B: Binance data behind the newest closed candle → model not called, no credit used, nothing stored", async () => {
  await reset();
  const net = mockBinance({ behind: 2 });
  let calls = 0;
  vis.setVisionGenerator(async () => (calls++, { text: VISION_JSON() }));
  auth.setPanelUserResolver(async () => ({ id: "a", email: "owner@example.com", roles: ["admin"] }));
  try {
    const now = Date.now();
    const v = await lib.chartCandles("BTC", "15m", now);
    assert.equal(v.data.lagCandles, 2, "mock really is two candles behind");
    const a = lib.analyzeCandleSet(v.candles);
    const r = await lib.visionFor("BTC", "15m", v.candles, a, now, false, v.data);
    assert.equal(r.ok, false);
    assert.equal(r.stale, true);
    assert.equal(r.lagCandles, 2);
    assert.match(r.error, /2 mum geride[\s\S]*kredi harcanmadı/);
    // Forced runs are refused too.
    assert.equal((await lib.visionFor("BTC", "15m", v.candles, a, now, true, v.data)).stale, true);
    // Endpoint: 409, no model call.
    const res = await fn(new Request("https://example.netlify.app/api/chart-ai/vision", { method: "POST", body: JSON.stringify({ symbol: "ETH", tf: "1h" }) }));
    assert.equal(res.status, 409);
    assert.equal((await res.json()).stale, true);
    // Scheduled run on stale data: math still runs, but no Vision AI call.
    await lib.runChartAi(now);
    assert.equal(calls, 0, "Gemini never called on stale data");
    assert.equal(await lib.visionUsedToday(now), 0, "daily cap counter untouched (no credit used)");
    const keys = await allKeys();
    assert.ok(!keys.some((k) => k.startsWith("chart-ai/vision")), `no vision result or history stored: ${keys.join(", ")}`);
  } finally {
    auth.setPanelUserResolver(null);
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("B: newest closed candle → Vision AI runs and stores its freshness (lag 0)", async () => {
  await reset();
  const net = mockBinance();
  let calls = 0;
  vis.setVisionGenerator(async () => (calls++, { text: VISION_JSON() }));
  try {
    const now = Date.now();
    const v = await lib.chartCandles("SOL", "15m", now);
    const a = lib.analyzeCandleSet(v.candles);
    assert.equal(a.openTime, lib.expectedLastOpen("15m", now));
    const r = await lib.visionFor("SOL", "15m", v.candles, a, now, false, v.data);
    assert.equal(r.ok, true);
    assert.equal(calls, 1);
    assert.equal(r.data.lagCandles, 0);
    assert.equal(r.data.expectedLastOpenTime, a.openTime);
    assert.equal(await lib.visionUsedToday(now), 1);
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("C: every Vision AI result is kept in an append-only history; a pre-history result is preserved before overwrite", async () => {
  await reset();
  const net = mockBinance();
  vis.setVisionGenerator(async () => ({ text: VISION_JSON() }));
  try {
    const now = Date.now();
    const ms = 900_000;
    // A latest result stored before the history existed (like the live data today), 3 candles ago.
    const tOld = now - 3 * ms;
    const vOld = await lib.chartCandles("BTC", "15m", tOld);
    const aOld = lib.analyzeCandleSet(vOld.candles);
    const legacy = { ok: true, bias: "LONG", trend: "UP", patterns: [], support: [], resistance: [], model: vis.VISION_MODEL, at: tOld, candleOpenTime: aOld.openTime, candleCloseTime: aOld.closeTime, comparison: { status: "MISMATCH", label: "UYUMSUZ", score: 20 } };
    await store.writeJSON("chart-ai/vision/BTC-15m", legacy);
    // Two newer candles.
    const results = [];
    for (const t of [now - ms, now]) {
      const v = await lib.chartCandles("BTC", "15m", t);
      results.push(await lib.visionFor("BTC", "15m", v.candles, lib.analyzeCandleSet(v.candles), t, false, v.data));
    }
    // Same candle again from cache: no duplicate history entry.
    const vNow = await lib.chartCandles("BTC", "15m", now);
    const aNow = lib.analyzeCandleSet(vNow.candles);
    assert.equal((await lib.visionFor("BTC", "15m", vNow.candles, aNow, now, false, vNow.data)).cached, true);
    // Forced re-run of the same candle: a new run, also kept.
    const forced = await lib.visionFor("BTC", "15m", vNow.candles, aNow, now + 1000, true, vNow.data);
    const hist = await lib.readVisionHistory("BTC", "15m", now);
    const ids = hist.map((h) => `${h.candleOpenTime}-${h.at}`);
    assert.deepEqual(ids, [legacy, ...results, forced].map((h) => `${h.candleOpenTime}-${h.at}`), "legacy + every new result, oldest first, no duplicates");
    assert.equal(hist[0].bias, "LONG", "legacy entry unchanged");
    assert.ok(hist.every((h) => h.cached === undefined), "history stores results, not cache flags");
    // Latest key still holds the newest result (existing behaviour).
    assert.equal((await store.readJSON("chart-ai/vision/BTC-15m", null, true)).at, forced.at);
    // History only grows: nothing in the code deletes or rewrites vision history.
    const src = readFileSync(join(here, "../netlify/lib/chart-ai.mts"), "utf8");
    assert.doesNotMatch(src, /\.delete\(/, "chart AI code deletes nothing");
    assert.match(src, /list\.push\(entry\)/);
    // The view exposes it as history.
    const view = await lib.chartView(now);
    const btc = view.combos.find((c) => c.key === "BTC-15m");
    assert.equal(btc.visionHistory.total, 4);
    assert.equal(btc.visionHistory.recent[0].at, forced.at, "newest first");
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("A: a Vision AI result from an older (or newer) candle is never current; same newest candle is", async () => {
  await reset();
  const net = mockBinance();
  vis.setVisionGenerator(async () => ({ text: VISION_JSON() }));
  try {
    const now = Date.now();
    const ms = 900_000;
    const earlier = now - 2 * ms;
    const v0 = await lib.chartCandles("XRP", "15m", earlier);
    await lib.visionFor("XRP", "15m", v0.candles, lib.analyzeCandleSet(v0.candles), earlier, false, v0.data);
    const v1 = await lib.chartCandles("ETH", "15m", now);
    const a1 = lib.analyzeCandleSet(v1.candles);
    // PR #15: a current result must also carry a verifiable close, last-candle colour and volume reading.
    const dir1 = Math.sign(a1.candle.close - a1.candle.open);
    vis.setVisionGenerator(async () => ({ text: VISION_JSON({ last_close: a1.close, last_candle: dir1 > 0 ? "green" : dir1 < 0 ? "red" : "doji", volume: "NORMAL" }) }));
    await lib.visionFor("ETH", "15m", v1.candles, a1, now, false, v1.data);
    // A result whose candle is newer than the math analysis shown (math refresh failed).
    const newer = { ok: true, bias: "SHORT", trend: "DOWN", patterns: [], support: [], resistance: [], at: now, candleOpenTime: lib.expectedLastOpen("15m", now) + ms };
    await store.writeJSON("chart-ai/vision/SOL-15m", newer);
    const view = await lib.chartView(now);
    const xrp = view.combos.find((c) => c.key === "XRP-15m");
    assert.equal(xrp.visionStatus.current, false);
    assert.equal(xrp.visionStatus.relation, "older");
    assert.equal(xrp.visionStatus.lagCandles, 2);
    assert.equal(xrp.comparison.current, false);
    assert.equal(xrp.comparison.sameCandle, false);
    const eth = view.combos.find((c) => c.key === "ETH-15m");
    assert.equal(eth.visionStatus.current, true);
    assert.equal(eth.visionStatus.relation, "same");
    assert.equal(eth.comparison.sameCandle, true);
    const sol = view.combos.find((c) => c.key === "SOL-15m");
    assert.equal(sol.visionStatus.relation, "newer");
    assert.equal(sol.visionStatus.current, false);
    // Vision AI never creates a decision: records come only from the math engine.
    const doc = await lib.readChartDoc(true);
    assert.equal(doc.records.length, 0);
  } finally {
    vis.setVisionGenerator(null);
    net.restore();
  }
});

test("A: dashboard shows old-candle Vision AI as history, never as a coloured LONG/SHORT", () => {
  const html = readFileSync(join(here, "../public/index.html"), "utf8");
  const row = html.slice(html.indexOf("function caiRow"), html.indexOf("function caiStatsLine"));
  assert.match(row, /const vSt=caiVisionState\(c\),vCur=vSt==="CURRENT";/);
  assert.match(row, /vis=v\?\.ok\?\(vCur\?`<b class="\$\{actCls\(v\.bias\)\}">/, "coloured bias only when current");
  assert.match(row, /güncel değil/);
  assert.match(row, /const warn=vCur&&/);
  assert.match(html, /function caiVisionCurrent\(c\)\{\s*return caiVisionState\(c\)==="CURRENT";/);
  assert.match(html, /function caiVisionState\(c\)\{[\s\S]{0,200}Math\.floor\(Date\.now\(\)\/ms\)\*ms-ms\)return "STALE";[\s\S]{0,120}c\.visionStatus\?\.current===true\)return "CURRENT";\s*return "STALE";/, "server flag and browser clock both required");
  assert.match(html, /const bCls=vCur\?actCls\(v\?\.bias\):"muted";/);
  assert.match(html, /Geçmiş görsel analiz \(güncel değil\)/);
  assert.match(html, /Görsel AI geçmişi/);
  assert.match(html, /farklı \(daha yeni\) mum/);
});

test("decision rules unchanged by the audit fixes", async () => {
  const { DECISION_RULES } = await import("../public/js/chart-patterns.js");
  assert.deepEqual(DECISION_RULES, { minComposite: 0.35, minRR: 1.5, minVolume: 0.3, rsiLongMax: 75, rsiShortMin: 25 });
});
