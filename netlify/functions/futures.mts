// GET /api/futures — Binance Futures LONG/SHORT/BEKLE per coin and timeframe, tracked signals and
// performance (wins, losses, success rate). Read only: no order is ever placed.
// When the scheduled collector has not run recently (e.g. on a Deploy Preview), the latest state is
// computed live from Binance Futures without storing anything.
// Members with the signals feature (PRO, PREMIUM) and panel operators.
import { featureOnly } from "../lib/membership.mts";
import type { Config } from "@netlify/functions";
import { liveFuturesView, readFuturesDoc, statsBundle, createFuturesApi, futuresPrice } from "../lib/futures.mts";
import { FUTURES_SYMBOLS, FUTURES_TICK, VALIDITY_MS, auditFutures, performanceReport } from "../../public/js/futures.js";
import { calibrationTable } from "../../public/js/signal-quality.js";
import { panelPerformance } from "../../public/js/risk-filters.js";
import { withLedger } from "../lib/store.mts";

const STALE_MS = 12 * 60_000;

export default featureOnly("signals", async (req: Request) => {
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const now = Date.now();
  try {
    const doc = await readFuturesDoc();
    const fresh = !!doc.lastRun && now - doc.lastRun < STALE_MS;
    let latest = doc.latest;
    let source = doc.source;
    let prices: Record<string, any> = {};
    if (!fresh) {
      const live = await liveFuturesView(now);
      latest = live.latest;
      source = live.source;
      prices = live.prices;
    } else {
      const api = createFuturesApi();
      await Promise.all(FUTURES_SYMBOLS.map(async (s) => (prices[s] = await futuresPrice(api, s).catch(() => null))));
    }
    return Response.json(
      {
        mode: fresh ? "stored" : "live",
        latest,
        prices,
        source,
        lastRun: doc.lastRun,
        trackingSince: doc.trackingSince,
        stats: statsBundle(doc.records, doc.ledger),
        // Net of fees and slippage, LONG / SHORT apart, per market and timeframe (closed signals only).
        report: performanceReport(withLedger(doc.records, doc.ledger ?? [])),
        // Real results per quality-score bucket: how the confidence score relates to what really happened.
        calibration: calibrationTable(withLedger(doc.records, doc.ledger ?? [])),
        // Gross / net R, commission and slippage apart, win rate, profit factor, max drawdown, research-filter "what if"
        // groups and the Gemini verdict of every closed signal. Read only: computed from the stored records, nothing
        // is filtered or written, and the live engine does not use these filters.
        perf: panelPerformance(withLedger(doc.records, doc.ledger ?? [])),
        // Read-only consistency check of the stored futures records (nothing is changed).
        audit: auditFutures(doc.records, now),
        open: doc.records.filter((r) => r.status === "OPEN"),
        history: doc.records.filter((r) => r.status !== "OPEN").slice(-100).reverse(),
        rules: { tick: FUTURES_TICK, validityMs: VALIDITY_MS },
        now,
      },
      { headers: { "Netlify-CDN-Cache-Control": "public, max-age=30, stale-while-revalidate=30", "Cache-Control": "no-cache" } },
    );
  } catch (e: any) {
    console.error("futures endpoint failed:", e?.message ?? e);
    return Response.json({ error: "Vadeli sinyal verisi alınamadı." }, { status: 502 });
  }
});

export const config: Config = { path: "/api/futures" };
