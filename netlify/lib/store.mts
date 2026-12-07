// Persistent storage on Netlify Blobs (no separate charge on credit-based plans).
//   state                 collector cursors and last processed candle per coin/timeframe
//   whales/YYYY-MM-DD     every whale order detected that UTC day (all coins)
//   signals               tracked LONG/SHORT signals + latest snapshot per coin/timeframe
//   signals/archive/YYYY-MM          older closed spot signals moved out of `signals` (never deleted)
//   futures/archive/YYYY-MM          older closed futures signals moved out of `futures/signals`
//   commentary/latest     most recent Turkish AI commentary
//   commentary-count/DAY  number of AI generations that day (daily cap)
import { getStore } from "@netlify/blobs";

export const STORE_NAME = "emin-ai-trading";
export const WHALE_RETENTION_DAYS = 30;
export const MAX_SIGNAL_RECORDS = 1000;

export function store(strong = false) {
  return getStore({ name: STORE_NAME, consistency: strong ? "strong" : "eventual" });
}

export type Whale = { s: string; t: number; side: "BUY" | "SELL"; qty: number; usd: number; px: number; id: number };

export type CollectorState = {
  cursors: Record<string, number>;
  lastCandle: Record<string, number>;
  lastRun: number | null;
  coverageFrom: number | null;
  lastPrune: string | null;
  gaps: Array<{ s: string; at: number }>;
};

export type SignalsDoc = {
  records: any[];
  // Compact copy of every archived closed record, so statistics always cover the whole history.
  ledger?: any[];
  latest: Record<string, any>;
  updatedAt: number | null;
};

export const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);

export async function readJSON<T>(key: string, fallback: T, strong = false): Promise<T> {
  const v = (await store(strong).get(key, { type: "json" })) as T | null;
  return v ?? fallback;
}

export async function writeJSON(key: string, value: unknown) {
  await store().setJSON(key, value);
}

export function emptyState(): CollectorState {
  return { cursors: {}, lastCandle: {}, lastRun: null, coverageFrom: null, lastPrune: null, gaps: [] };
}

export function emptySignals(): SignalsDoc {
  return { records: [], ledger: [], latest: {}, updatedAt: null };
}

// ---------------------------------------------------------------------------
// History that is never thrown away
// ---------------------------------------------------------------------------

const LEDGER_FIELDS = ["id", "symbol", "tf", "dir", "status", "scoring", "entry", "sl", "tp1", "tp2", "tp3", "risk", "rr", "hits", "tp1Hit", "r", "pnlPct", "exit", "time", "closedAt"];

// The fields statistics need from a closed record.
export function ledgerEntry(rec: any) {
  const out: Record<string, unknown> = {};
  for (const k of LEDGER_FIELDS) if (rec[k] !== undefined) out[k] = rec[k];
  return out;
}

// Records plus archived ledger entries, each signal once (the full record wins).
export function withLedger(records: any[], ledger: any[] = []) {
  const ids = new Set(records.map((r) => r.id));
  return [...ledger.filter((r) => !ids.has(r.id)), ...records];
}

// Keeps a working document small without losing history. When there are more than `max` records,
// the oldest CLOSED ones are appended in full to monthly archive blobs (`${prefix}/YYYY-MM`) and a
// compact copy is added to the ledger. Open records always stay. If archiving fails nothing moves.
export async function archiveOverflow(prefix: string, records: any[], ledger: any[] = [], max: number) {
  if (records.length <= max) return { records, ledger, archived: 0 };
  const open = records.filter((r) => r.status === "OPEN").length;
  const closed = records.filter((r) => r.status !== "OPEN").sort((a, b) => a.time - b.time);
  const overflow = closed.slice(0, Math.max(0, closed.length - Math.max(0, max - open)));
  if (!overflow.length) return { records, ledger, archived: 0 };
  const byMonth = new Map<string, any[]>();
  for (const r of overflow) {
    const m = new Date(Number.isFinite(r.time) ? r.time : Date.now()).toISOString().slice(0, 7);
    if (!byMonth.has(m)) byMonth.set(m, []);
    byMonth.get(m)!.push(r);
  }
  try {
    for (const [m, list] of byMonth) {
      const key = `${prefix}/${m}`;
      const existing = await readJSON<any[]>(key, [], true);
      const seen = new Set(existing.map((r) => r.id));
      await writeJSON(key, existing.concat(list.filter((r) => !seen.has(r.id))));
    }
  } catch (e: any) {
    console.error(`archive ${prefix} failed, records kept:`, e?.message ?? e);
    return { records, ledger, archived: 0 };
  }
  const moved = new Set(overflow.map((r) => r.id));
  const known = new Set(ledger.map((r) => r.id));
  return {
    records: records.filter((r) => !moved.has(r.id)),
    ledger: ledger.concat(overflow.filter((r) => !known.has(r.id)).map(ledgerEntry)),
    archived: overflow.length,
  };
}

// Whales from the last `hours` hours, newest first.
export async function recentWhales(hours: number, now = Date.now()): Promise<Whale[]> {
  const from = now - hours * 3600_000;
  const days = new Set<string>();
  for (let t = from; t <= now; t += 86_400_000) days.add(dayKey(t));
  days.add(dayKey(now));
  const lists = await Promise.all([...days].map((d) => readJSON<Whale[]>(`whales/${d}`, [])));
  return lists
    .flat()
    .filter((w) => w.t >= from)
    .sort((a, b) => b.t - a.t);
}
