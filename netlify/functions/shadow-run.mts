// Shadow (gölge) engine Candidate V1 — scheduled hourly at minute 2 (scheduled functions only run on the published
// production deploy, i.e. only after a merge). Simulation only: reads Binance USDⓈ-M public data, writes only the
// shadow_* database tables. No order, no Telegram, no live signal records, no Blobs writes.
import type { Config } from "@netlify/functions";
import { runShadow } from "../shadow/runner.mts";
import { trackBE1 } from "../shadow/be1.mts";

export default async () => {
  const r = await runShadow({ trigger: "schedule" });
  console.log(JSON.stringify({ shadow: r.status, error: r.error, ms: r.finishedAt - r.startedAt, symbols: r.stats?.symbols }));
  // V2-BE1 research ledger: runs only after V1 has finished; reads V1 rows, writes only shadow_be1_trades, never throws.
  const b = await trackBE1();
  console.log(JSON.stringify({ shadowBE1: b.status, checked: b.checked, open: b.open, closed: b.closed, errors: b.errors.slice(0, 5) }));
};

export const config: Config = { schedule: "2 * * * *" };
