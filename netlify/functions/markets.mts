// GET /api/markets — every covered market with its real data source, last price and 15m / 1h candle delay.
// Any signed-in member (FREE included: feature "markets"). Read-only public market data.
import type { Config } from "@netlify/functions";
import { featureOnly } from "../lib/membership.mts";
import { cachedMarketStatus } from "../lib/markets.mts";

export default featureOnly("markets", async (req: Request) => {
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  try {
    return Response.json(await cachedMarketStatus());
  } catch (e: any) {
    console.error("markets endpoint failed:", e?.message ?? e);
    return Response.json({ error: "Piyasa verisi alınamadı." }, { status: 502 });
  }
});

export const config: Config = { path: "/api/markets" };
