// GET /api/signals — signal history (closed candles) and performance statistics.
// Members with the "performance" feature (PRO, PREMIUM) and panel operators.
import { featureOnly } from "../lib/membership.mts";
import type { Config } from "@netlify/functions";
import { SYMBOLS, TIMEFRAMES, auditSpot, performanceStats, realR, targetHits } from "../../public/js/engine.js";
import { emptySignals, emptyState, readJSON, withLedger, type CollectorState, type SignalsDoc } from "../lib/store.mts";

export default featureOnly("performance", async (req: Request) => {
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const [doc, state] = await Promise.all([
    readJSON<SignalsDoc>("signals", emptySignals()),
    readJSON<CollectorState>("state", emptyState()),
  ]);
  const records = doc.records ?? [];
  // Statistics cover archived history too; win rate and average R come from closed signals only.
  const all = withLedger(records, doc.ledger ?? []);
  const byTf: Record<string, unknown> = {};
  for (const tf of Object.keys(TIMEFRAMES)) byTf[tf] = performanceStats(all.filter((r) => r.tf === tf));
  const bySymbol: Record<string, unknown> = {};
  for (const s of SYMBOLS) bySymbol[s] = performanceStats(all.filter((r) => r.symbol === s));
  return Response.json(
    {
      overall: performanceStats(all),
      byTf,
      bySymbol,
      // Read-only consistency check of the stored spot records (nothing is changed).
      audit: auditSpot(records),
      // `realR` is the real result of a closed signal (older records were scored with rounded-up rules).
      records: records
        .slice(-200)
        .reverse()
        .map((r) => ({ ...r, realR: realR(r), hits: targetHits(r) })),
      latest: doc.latest ?? {},
      updatedAt: doc.updatedAt,
      lastRun: state.lastRun,
      trackingSince: state.coverageFrom,
    },
    { headers: { "Netlify-CDN-Cache-Control": "public, max-age=60, stale-while-revalidate=60", "Cache-Control": "no-cache" } },
  );
});

export const config: Config = { path: "/api/signals" };
