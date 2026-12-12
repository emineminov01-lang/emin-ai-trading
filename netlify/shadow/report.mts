// EMIN AI TRADING — Shadow engine: admin report (shadow results vs. the live 1h engine, side by side).
// Only CLOSED shadow positions are results; open ones are listed apart. Fewer than 30 closed trades is never shown
// as a reliable result.
import { liveBaseline } from "./baseline.mts";
import type { ShadowRepo } from "./repo.mts";
import { REFERENCE, SPEC, SPEC_HASH } from "./spec.mts";

export const MIN_RELIABLE = 30;

const r4 = (x: number | null) => (x === null || !Number.isFinite(x) ? null : Number(x.toFixed(4)));

export function summarize(trades: Array<{ netR?: number; grossR?: number; costR?: number; fundingR?: number; exitTime?: number; dir: string; symbol: string; exitReason?: string }>) {
  const closed = trades.filter((t) => Number.isFinite(t.netR)).sort((a, b) => a.exitTime! - b.exitTime!);
  const n = closed.length;
  const sum = (k: "netR" | "grossR" | "costR" | "fundingR") => closed.reduce((a, t) => a + (t[k] as number), 0);
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const t of closed) {
    eq += t.netR!;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  const wins = closed.filter((t) => t.netR! > 0).length;
  const exits: Record<string, number> = {};
  for (const t of closed) exits[t.exitReason!] = (exits[t.exitReason!] ?? 0) + 1;
  const sub = (f: (t: any) => boolean) => {
    const x = closed.filter(f);
    return { n: x.length, avgNetR: x.length ? r4(x.reduce((a, t) => a + t.netR!, 0) / x.length) : null };
  };
  return {
    closed: n,
    wins,
    losses: closed.filter((t) => t.netR! < 0).length,
    winRate: n ? r4(wins / n) : null,
    avgNetR: n ? r4(sum("netR") / n) : null,
    sumNetR: r4(sum("netR")),
    avgGrossR: n ? r4(sum("grossR") / n) : null,
    avgCostR: n ? r4(sum("costR") / n) : null,
    avgFundingR: n ? r4(sum("fundingR") / n) : null,
    maxDrawdownR: r4(dd),
    exits,
    LONG: sub((t) => t.dir === "LONG"),
    SHORT: sub((t) => t.dir === "SHORT"),
    bySymbol: Object.fromEntries(SPEC.symbols.map((s) => [s, sub((t) => t.symbol === s)])),
    reliable: n >= MIN_RELIABLE,
    label: n >= MIN_RELIABLE ? "yeterli örneklem" : `YETERSİZ ÖRNEKLEM (${n} < ${MIN_RELIABLE} kapanmış işlem)`,
  };
}

export async function buildReport(repo: ShadowRepo, now = Date.now()) {
  const snap = await repo.read(SPEC.version);
  const since = snap.strategy?.createdAt ?? null;
  const closed = snap.trades.filter((t) => t.status === "CLOSED");
  const open = snap.trades.filter((t) => t.status === "OPEN");
  let baseline: unknown;
  try {
    baseline = await liveBaseline(since);
  } catch (e: any) {
    baseline = { error: "Canlı motor kayıtları okunamadı." };
  }
  return {
    generatedAt: now,
    notice: "Gölge test: simülasyondur. Emir gönderilmez, Telegram'a ve üye ekranlarına yazılmaz.",
    strategy: { version: SPEC.version, specHash: SPEC_HASH, storedSpecHash: snap.strategy?.specHash ?? null, hashOk: !snap.strategy || snap.strategy.specHash === SPEC_HASH, since, spec: SPEC },
    reference: REFERENCE,
    shadow: {
      summary: summarize(closed as any),
      open,
      closed: closed.slice(-200).reverse(),
      signalCounts: snap.signalCounts,
      signals: snap.signals,
    },
    baseline,
    runs: snap.runs,
    cursors: snap.cursors,
  };
}
