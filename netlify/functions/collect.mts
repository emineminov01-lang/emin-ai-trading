// Scheduled every 5 minutes (published deploys only): records whale orders,
// closed-candle signals and their outcomes into Netlify Blobs, then pushes
// Telegram notifications for signal changes and whale orders. Analysis only.
import type { Config } from "@netlify/functions";
import { runCollector } from "../lib/collector.mts";
import { ensureWebhook, notifySubscribers } from "../lib/telegram-bot.mts";

export default async (req: Request) => {
  const started = Date.now();
  const { newWhales, latest, ...result } = await runCollector();

  let telegram: unknown = null;
  try {
    const webhook = await ensureWebhook();
    const notify = await notifySubscribers({ newWhales, updated: result.signalsUpdated, latest });
    telegram = { webhook, ...notify };
  } catch (e: any) {
    // Telegram problems must never break data collection.
    telegram = { error: e?.message ?? String(e) };
  }
  console.log(JSON.stringify({ ...result, telegram, ms: Date.now() - started }));
};

export const config: Config = {
  schedule: "*/5 * * * *",
};
