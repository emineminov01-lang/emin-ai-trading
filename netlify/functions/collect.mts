// Scheduled every 5 minutes (published deploys only): records whale orders,
// closed-candle signals and their outcomes into Netlify Blobs. Analysis only.
import type { Config } from "@netlify/functions";
import { runCollector } from "../lib/collector.mts";

export default async (req: Request) => {
  const started = Date.now();
  const result = await runCollector();
  console.log(JSON.stringify({ ...result, ms: Date.now() - started }));
};

export const config: Config = {
  schedule: "*/5 * * * *",
};
