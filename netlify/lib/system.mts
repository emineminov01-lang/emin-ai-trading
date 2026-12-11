// System health for the dashboard: scheduled jobs, data sources and delays, error log, usage, safety switches.
// Read only — nothing is changed, nothing is sent.
import { TIMEFRAMES } from "../../public/js/engine.js";
import { FUTURES_SYMBOLS } from "../../public/js/futures.js";
import { MARKET_BY_ID, SOURCE_STATE_TR, candleDelay } from "../../public/js/markets.js";
import { TRADING_ENABLED, WITHDRAWALS_ENABLED } from "./bitvavo.mts";
import { DOC_KEY, LEARN_KEY } from "./chart-ai.mts";
import { readFuturesDoc } from "./futures.mts";
import { recentErrors, usageReport } from "./health.mts";
import { PAYMENTS_ENABLED } from "./membership.mts";
import { emptyState, readJSON, type CollectorState } from "./store.mts";
import { PUSH_POLICY, readTgState } from "./telegram-bot.mts";
import { WHALE_TELEGRAM_ALERTS_ENABLED } from "./telegram-format.mts";
import { WHALE_RESTORE_ENABLED, whaleIntegrityReport } from "./whale-data.mts";

const job = (name: string, lastRun: number | null | undefined, maxAgeMs: number, now: number, note = "") => {
  const age = lastRun ? now - lastRun : null;
  return { name, lastRun: lastRun ?? null, ageMs: age, ok: age !== null && age <= maxAgeMs, status: age === null ? "ÇALIŞMADI" : age <= maxAgeMs ? "ÇALIŞIYOR" : "GECİKMELİ", note };
};

export async function systemView(now = Date.now()) {
  const safe = <T,>(p: Promise<T>, fb: T) => p.catch(() => fb);
  const [state, fdoc, chart, learning, tg, errors, usage] = await Promise.all([
    safe(readJSON<CollectorState & any>("state", emptyState()), emptyState() as any),
    safe(readFuturesDoc(), null as any),
    safe(readJSON<any>(DOC_KEY, null), null),
    safe(readJSON<any>(LEARN_KEY, null), null),
    safe(readTgState(), null as any),
    safe(recentErrors(now), []),
    safe(usageReport(now), null as any),
  ]);
  const jobs = [
    job("Balina + spot toplayıcı (5 dk)", state?.lastRun, 12 * 60_000, now),
    job("Vadeli sinyal taraması (5 dk)", fdoc?.lastRun, 12 * 60_000, now),
    job("AI grafik analizi (15 dk)", chart?.lastRun, 35 * 60_000, now),
    job("Öğrenme / walk-forward raporu (~1 saat)", learning?.generatedAt, 3 * 3600_000, now),
  ];
  // Delay of the newest analysed candle per market and timeframe (from the stored futures scan).
  const sources = FUTURES_SYMBOLS.map((s: string) => {
    const tfs: Record<string, any> = {};
    for (const [tf, ms] of Object.entries(TIMEFRAMES)) {
      const l = fdoc?.latest?.[`${s}-${tf}`];
      const d = candleDelay(ms, l?.candleOpenTime ?? NaN, now);
      tfs[tf] = { ...d, label: SOURCE_STATE_TR[d.state as keyof typeof SOURCE_STATE_TR], scanState: l?.state ?? null, checkedAt: l?.checkedAt ?? null };
    }
    return { id: s, label: MARKET_BY_ID[s]?.label ?? s, source: fdoc?.source?.name ?? "Binance Futures", tfs };
  });
  const errorLines = [
    ...errors,
    ...(fdoc?.source?.error ? [{ at: fdoc.source.at, component: "futures", message: fdoc.source.error }] : []),
    ...((chart?.errors ?? []) as string[]).map((m) => ({ at: chart.lastRun, component: "chart-ai", message: m })),
  ].slice(0, 100);
  return {
    now,
    safety: {
      TRADING_ENABLED,
      WITHDRAWALS_ENABLED,
      WHALE_TELEGRAM_ALERTS_ENABLED,
      WHALE_RESTORE_ENABLED,
      PAYMENTS_ENABLED,
      pushPolicy: PUSH_POLICY,
    },
    jobs,
    sources,
    whales: await safe(whaleIntegrityReport(state, now), null as any),
    telegram: { lastNotifyAt: tg?.lastNotifyAt ?? null, webhook: !!tg?.webhook },
    learning: learning ? { generatedAt: learning.generatedAt, errors: (learning.errors ?? []).slice(0, 5) } : null,
    errors: errorLines,
    usage,
  };
}
