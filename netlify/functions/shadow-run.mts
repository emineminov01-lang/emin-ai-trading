// Shadow (gölge) engine Candidate V1 — scheduled hourly at minute 2 (scheduled functions only run on the published
// production deploy, i.e. only after a merge). Simulation only: reads Binance USDⓈ-M public data, writes only the
// shadow_* database tables. No order, no Telegram, no live signal records, no Blobs writes.
import type { Config } from "@netlify/functions";
import { runShadow } from "../shadow/runner.mts";

export default async () => {
  const r = await runShadow({ trigger: "schedule" });
  console.log(JSON.stringify({ shadow: r.status, error: r.error, ms: r.finishedAt - r.startedAt, symbols: r.stats?.symbols }));
};

export const config: Config = { schedule: "2 * * * *" };
