// Scheduled every 5 minutes (published deploys only): records whale orders, spot closed-candle
// signals and Binance Futures LONG/SHORT signals with their outcomes into Netlify Blobs, then pushes
// Telegram notifications (futures signals, target/stop results, hourly summary). Whale orders are
// still collected and stored here, but no whale notification is pushed to Telegram.
// Analysis and notifications only — no order is ever sent.
import type { Config } from "@netlify/functions";
import { runCollector } from "../lib/collector.mts";
import { runFutures } from "../lib/futures.mts";
import { ensureWebhook, notifySubscribers, type FuturesOutput } from "../lib/telegram-bot.mts";

export default async (req: Request) => {
  const started = Date.now();
  // Spot/whale collection and futures signals are independent: one failing never blocks the other.
  const [spot, fut] = await Promise.allSettled([runCollector(), runFutures()]);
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
  console.log(JSON.stringify({ ...result, futures: futuresLog, telegram, ms: Date.now() - started }));
};

export const config: Config = {
  schedule: "*/5 * * * *",
};
