// Persistent storage on Netlify Blobs (no separate charge on credit-based plans).
//   state                 collector cursors and last processed candle per coin/timeframe
//   whales/YYYY-MM-DD     every whale order detected that UTC day (all coins)
//   signals               tracked LONG/SHORT signals + latest snapshot per coin/timeframe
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
  return { records: [], latest: {}, updatedAt: null };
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
