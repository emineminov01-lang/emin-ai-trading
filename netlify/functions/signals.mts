// GET /api/signals — signal history (closed candles) and performance statistics.
import { panelOnly } from "../lib/auth.mts";
import type { Config } from "@netlify/functions";
import { SYMBOLS, TIMEFRAMES, performanceStats } from "../../public/js/engine.js";
import { emptySignals, emptyState, readJSON, type CollectorState, type SignalsDoc } from "../lib/store.mts";

export default panelOnly(async (req: Request) => {
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const [doc, state] = await Promise.all([
    readJSON<SignalsDoc>("signals", emptySignals()),
    readJSON<CollectorState>("state", emptyState()),
  ]);
  const records = doc.records ?? [];
  const byTf: Record<string, unknown> = {};
  for (const tf of Object.keys(TIMEFRAMES)) byTf[tf] = performanceStats(records.filter((r) => r.tf === tf));
  const bySymbol: Record<string, unknown> = {};
  for (const s of SYMBOLS) bySymbol[s] = performanceStats(records.filter((r) => r.symbol === s));
  return Response.json(
    {
      overall: performanceStats(records),
      byTf,
      bySymbol,
      records: records.slice(-200).reverse(),
      latest: doc.latest ?? {},
      updatedAt: doc.updatedAt,
      lastRun: state.lastRun,
      trackingSince: state.coverageFrom,
    },
    { headers: { "Netlify-CDN-Cache-Control": "public, max-age=60, stale-while-revalidate=60", "Cache-Control": "no-cache" } },
  );
});

export const config: Config = { path: "/api/signals" };
