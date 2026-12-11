// GET /api/whales?hours=24 — stored whale orders (newest first) for BTC, ETH, XRP, SOL.
// Members with the "whales" feature (PRO, PREMIUM) and panel operators.
import { featureOnly } from "../lib/membership.mts";
import type { Config } from "@netlify/functions";
import { WHALE_THRESHOLDS } from "../../public/js/engine.js";
import { emptyState, readJSON, recentWhales, type CollectorState } from "../lib/store.mts";

export default featureOnly("whales", async (req: Request) => {
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const hours = Math.min(48, Math.max(1, Number(new URL(req.url).searchParams.get("hours")) || 24));
  const [whales, state] = await Promise.all([recentWhales(hours), readJSON<CollectorState>("state", emptyState())]);
  return Response.json(
    {
      whales: whales.slice(0, 2000),
      hours,
      thresholds: WHALE_THRESHOLDS,
      coverageFrom: state.coverageFrom,
      lastRun: state.lastRun,
      gaps: state.gaps?.slice(-10) ?? [],
    },
    { headers: { "Netlify-CDN-Cache-Control": "public, max-age=60, stale-while-revalidate=60", "Cache-Control": "no-cache" } },
  );
});

export const config: Config = { path: "/api/whales" };
