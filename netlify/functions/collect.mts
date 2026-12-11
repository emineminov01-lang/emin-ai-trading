// Scheduled every 5 minutes (published deploys only): records whale orders, spot closed-candle
// signals and Binance Futures LONG/SHORT signals with their outcomes into Netlify Blobs, then pushes
// Telegram notifications: only new futures signal cards (delivery confirmed, retried while fresh); target / stop
// results edit the same message. No summary, report, status or whale message is pushed.
// Analysis and notifications only — no order is ever sent.
import type { Config } from "@netlify/functions";
import { runCollector } from "../lib/collector.mts";
import { runFutures } from "../lib/futures.mts";
import { ensureWebhook, notifySubscribers, type FuturesOutput } from "../lib/telegram-bot.mts";
import { logErrors, recordRun } from "../lib/health.mts";

export default async (req: Request) => {
  const started = Date.now();
  // Spot/whale collection and futures signals are independent: one failing never blocks the other.
  const [spot, fut] = await Promise.allSettled([runCollector(), runFutures(started, undefined, { started })]);
  if (spot.status === "rejected") console.error("spot collector failed:", spot.reason?.message ?? spot.reason);
  if (fut.status === "rejected") console.error("futures collector failed:", fut.reason?.message ?? fut.reason);
  const { newWhales = [], latest = {}, ...result } = spot.status === "fulfilled" ? spot.value : ({} as any);

  const futures: FuturesOutput =
    fut.status === "fulfilled"
      ? { events: fut.value.events, records: fut.value.doc.records, ledger: fut.value.doc.ledger, latest: fut.value.doc.latest, prices: fut.value.prices }
      : { events: [], records: [], latest: {}, prices: {} };
  const futuresLog =
    fut.status === "fulfilled"
      ? {
          updated: fut.value.updated,
          events: fut.value.events.map((e) => `${e.rec.symbol}-${e.rec.tf}:${e.type}`),
          open: fut.value.doc.records.filter((r) => r.status === "OPEN").length,
          source: fut.value.doc.source.name,
          errors: fut.value.errors.slice(0, 5),
        }
      : { error: String(fut.reason?.message ?? fut.reason) };

  let telegram: unknown = null;
  try {
    const webhook = await ensureWebhook();
    const notify = await notifySubscribers({ newWhales, updated: result.signalsUpdated ?? [], latest, futures });
    telegram = { webhook, ...notify };
  } catch (e: any) {
    // Telegram problems must never break data collection.
    telegram = { error: e?.message ?? String(e) };
  }
  // Error log and run metrics (shown on the dashboard); never break the run.
  const errs = [
    spot.status === "rejected" ? `spot: ${spot.reason?.message ?? spot.reason}` : null,
    fut.status === "rejected" ? `futures: ${fut.reason?.message ?? fut.reason}` : null,
    ...(fut.status === "fulfilled" ? fut.value.errors.slice(0, 10) : []),
    ...((result as any).sourcesDown ?? []).map((s: string) => `balina kaynağı ${s} alınamadı`),
    (telegram as any)?.error ? `telegram: ${(telegram as any).error}` : null,
  ].filter(Boolean);
  await logErrors("collect", errs).catch(() => {});
  await recordRun("collect", Date.now() - started, errs.length).catch(() => {});
  console.log(JSON.stringify({ ...result, futures: futuresLog, telegram, ms: Date.now() - started }));
};

export const config: Config = {
  schedule: "*/5 * * * *",
};
