// Scheduled every 15 minutes (published deploys only): chart AI analysis of the newly closed 15m / 1h
// candles, forward tracking of its LONG/SHORT decisions, Vision AI for new decisions (daily cap) and,
// about once an hour, the learning / walk-forward backtest report.
// Separate from the 5-minute collector, so a failure here never affects spot, futures, whales or Telegram.
// Analysis and simulation only — no order is ever sent.
import type { Config } from "@netlify/functions";
import { LEARN_EVERY_MS, LEARN_KEY, runChartAi, runLearning } from "../lib/chart-ai.mts";
import { readJSON } from "../lib/store.mts";
import { redact } from "../lib/chart-vision.mts";
import { logErrors, recordRun } from "../lib/health.mts";

export default async () => {
  const started = Date.now();
  const out: Record<string, unknown> = {};
  try {
    const r = await runChartAi(started);
    out.chart = { updated: r.updated, added: r.added.map((x) => x.id), errors: r.errors.slice(0, 5) };
  } catch (e: any) {
    out.chart = { error: redact(e?.message ?? e) };
  }
  try {
    const prev = await readJSON<any>(LEARN_KEY, null, true);
    if (!prev?.generatedAt || started - prev.generatedAt >= LEARN_EVERY_MS) {
      const l = await runLearning(Date.now());
      out.learning = { combos: Object.keys(l.combos).length, errors: l.errors.slice(0, 5) };
    }
  } catch (e: any) {
    out.learning = { error: redact(e?.message ?? e) };
  }
  const errs = [...(((out.chart as any)?.errors ?? []) as string[]), (out.chart as any)?.error, (out.learning as any)?.error].filter(Boolean);
  await logErrors("chart-ai", errs).catch(() => {});
  await recordRun("chart-ai-collect", Date.now() - started, errs.length).catch(() => {});
  console.log(JSON.stringify({ ...out, ms: Date.now() - started }));
};

export const config: Config = { schedule: "1-59/15 * * * *" };
