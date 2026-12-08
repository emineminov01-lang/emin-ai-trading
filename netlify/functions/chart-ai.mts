// AI GRAFİK ANALİZİ endpoints (signed-in panel users only). Analysis and simulation only: no order,
// no leverage, no exchange key. The AI Gateway key stays on the server.
//   GET  /api/chart-ai          math analysis, Vision AI result + comparison, learning report, live tracking
//   GET  /api/chart-ai/image    PNG chart the Vision AI reads (?symbol=BTC&tf=15m[&end=<candle openTime>])
//   POST /api/chart-ai/vision   run Vision AI for one coin/timeframe ({ symbol, tf }); newest closed candle only
//                               (Binance data behind → 409, model not called), cached per candle, daily cap
//   POST /api/chart-ai/learn    refresh the learning / walk-forward report (10-minute cooldown)
import type { Config } from "@netlify/functions";
import { panelOnly } from "../lib/auth.mts";
import { LEARN_COOLDOWN_MS, LEARN_KEY, analyzeCandleSet, candlesUntil, chartCandles, chartView, isCombo, runLearning, visionFor } from "../lib/chart-ai.mts";
import { renderChartPng } from "../lib/chart-image.mts";
import { redact } from "../lib/chart-vision.mts";
import { readJSON } from "../lib/store.mts";

const sameOrigin = (req: Request) => {
  const o = req.headers.get("origin");
  return !o || o === new URL(req.url).origin;
};

export default panelOnly(async (req: Request) => {
  const url = new URL(req.url);
  const action = url.pathname.replace(/\/+$/, "").split("/").pop();
  const now = Date.now();
  try {
    if (action === "chart-ai") {
      if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
      return Response.json(await chartView(now));
    }

    if (action === "image") {
      if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
      const symbol = url.searchParams.get("symbol");
      const tf = url.searchParams.get("tf");
      if (!isCombo(symbol, tf)) return Response.json({ error: "Geçersiz coin veya zaman dilimi." }, { status: 400 });
      const v = await chartCandles(symbol!, tf!, now);
      // `end` = open time of the analysed candle: the image then shows exactly the candles of that analysis.
      const endRaw = url.searchParams.get("end");
      const cs = candlesUntil(v.candles, endRaw === null ? null : Number(endRaw));
      const { png, meta } = renderChartPng(cs);
      const last = cs[cs.length - 1];
      return new Response(new Uint8Array(png), {
        headers: { "Content-Type": "image/png", "X-Candle-Open-Time": String(last.openTime), "X-Candle-Close-Time": String(last.closeTime), "X-Chart-Candles": String(meta.candles) },
      });
    }

    if (action === "vision") {
      if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
      if (!sameOrigin(req)) return new Response("Forbidden", { status: 403 });
      const body = await req.json().catch(() => ({}));
      if (!isCombo(body?.symbol, body?.tf)) return Response.json({ error: "Geçersiz coin veya zaman dilimi." }, { status: 400 });
      const v = await chartCandles(body.symbol, body.tf, now);
      const a = analyzeCandleSet(v.candles);
      const res = await visionFor(body.symbol, body.tf, v.candles, a, now, false, v.data);
      // stale: Binance data is behind the newest closed candle → the model was not called (no credit used).
      return Response.json(res, { status: res.ok ? 200 : res.limited ? 429 : (res as any).stale ? 409 : 200 });
    }

    if (action === "learn") {
      if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
      if (!sameOrigin(req)) return new Response("Forbidden", { status: 403 });
      const prev = await readJSON<any>(LEARN_KEY, null, true);
      if (prev?.generatedAt && now - prev.generatedAt < LEARN_COOLDOWN_MS) return Response.json({ ok: true, cached: true, generatedAt: prev.generatedAt });
      const r = await runLearning(now);
      return Response.json({ ok: true, cached: false, generatedAt: r.generatedAt, combos: Object.keys(r.combos).length, errors: r.errors });
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  } catch (e: any) {
    console.error("chart-ai endpoint failed:", redact(e?.message ?? e));
    return Response.json({ error: "Grafik analizi şu anda yapılamadı." }, { status: 502 });
  }
});

export const config: Config = { path: ["/api/chart-ai", "/api/chart-ai/image", "/api/chart-ai/vision", "/api/chart-ai/learn"] };
