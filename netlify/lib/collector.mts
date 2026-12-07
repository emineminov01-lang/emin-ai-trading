// Whale + signal collector. Runs every 5 minutes from the scheduled function `collect`.
// Reads only public Binance market data. It never places, modifies or cancels orders.
import {
  SYMBOLS,
  TIMEFRAMES,
  analyzeCandles,
  closedOnly,
  evaluateRecord,
  groupTakerOrders,
  isWhale,
  newSignalRecord,
  reverseRecord,
  toWhale,
  whaleKey,
} from "../../public/js/engine.js";
import { aggTrades, klines, type AggTrade } from "./binance.mts";
import {
  MAX_SIGNAL_RECORDS,
  WHALE_RETENTION_DAYS,
  archiveOverflow,
  dayKey,
  emptySignals,
  emptyState,
  readJSON,
  store,
  writeJSON,
  type CollectorState,
  type SignalsDoc,
  type Whale,
} from "./store.mts";

const MAX_PAGES = 10; // up to 10,000 aggregated trades per coin per run
const MAX_LAG_MS = 60 * 60 * 1000; // if the cursor is more than 1h behind, skip ahead and record a gap
const FIRST_RUN_LOOKBACK_MS = 5 * 60 * 1000;

async function collectWhales(symbol: string, state: CollectorState, now: number) {
  let cursor = state.cursors[symbol];
  let params: { fromId?: number; startTime?: number } =
    cursor !== undefined ? { fromId: cursor } : { startTime: now - FIRST_RUN_LOOKBACK_MS };
  const trades: AggTrade[] = [];
  let gap = false;

  for (let page = 0; page < MAX_PAGES; page++) {
    const batch = await aggTrades(symbol, params);
    if (!batch.length) break;
    if (page === 0 && params.fromId !== undefined && batch[0].T < now - MAX_LAG_MS) {
      gap = true;
      params = { startTime: now - FIRST_RUN_LOOKBACK_MS };
      page = -1;
      continue;
    }
    trades.push(...batch);
    if (batch.length < 1000) break;
    params = { fromId: batch[batch.length - 1].a + 1 };
  }

  const orders = groupTakerOrders(trades);
  // The newest order may still be receiving fills with the same timestamp: keep it for the next run.
  const pending = orders.pop();
  const nextCursor = pending ? pending.firstId : cursor;
  const whales: Whale[] = orders.filter((o: any) => isWhale(symbol, o.usd)).map((o: any) => toWhale(symbol, o));
  return { symbol, whales, nextCursor, trades: trades.length, gap };
}

async function appendWhales(whales: Whale[]) {
  const byDay = new Map<string, Whale[]>();
  for (const w of whales) {
    const d = dayKey(w.t);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d)!.push(w);
  }
  for (const [d, list] of byDay) {
    const existing = await readJSON<Whale[]>(`whales/${d}`, [], true);
    const seen = new Set(existing.map(whaleKey));
    const merged = existing.concat(list.filter((w) => !seen.has(whaleKey(w))));
    merged.sort((a, b) => a.t - b.t);
    await writeJSON(`whales/${d}`, merged);
  }
}

function summarize(a: any) {
  return {
    direction: a.direction,
    entry: a.entry,
    candleOpenTime: a.candleOpenTime,
    candleCloseTime: a.candleCloseTime,
    e50: a.e50,
    e200: a.e200,
    rsi: a.rsi,
    macd: a.macd,
    atr: a.atr,
    volOK: a.volOK,
    takerBuyRatio: a.takerBuyRatio,
    buyQuote: a.buyQuote,
    sellQuote: a.sellQuote,
    levels: a.levels,
  };
}

async function updateSignals(state: CollectorState, signals: SignalsDoc, now: number) {
  const jobs: Array<Promise<void>> = [];
  const updated: string[] = [];
  for (const [tf, ms] of Object.entries(TIMEFRAMES)) {
    const latestClosedOpen = Math.floor(now / ms) * ms - ms;
    for (const symbol of SYMBOLS) {
      const key = `${symbol}-${tf}`;
      if ((state.lastCandle[key] ?? 0) >= latestClosedOpen) continue;
      jobs.push(
        (async () => {
          const closed = closedOnly(await klines(symbol, tf), now);
          const a = analyzeCandles(closed);
          for (const rec of signals.records) {
            if (rec.symbol === symbol && rec.tf === tf && rec.status === "OPEN") evaluateRecord(rec, closed);
          }
          if (a.direction === "LONG" || a.direction === "SHORT") {
            const id = `${symbol}-${tf}-${a.candleOpenTime}`;
            const open = signals.records.find((r) => r.symbol === symbol && r.tf === tf && r.status === "OPEN");
            if (!signals.records.some((r) => r.id === id) && (!open || open.dir !== a.direction)) {
              if (open) reverseRecord(open, a.entry, a.candleCloseTime);
              signals.records.push(newSignalRecord(symbol, tf, a));
            }
          }
          signals.latest[key] = summarize(a);
          state.lastCandle[key] = a.candleOpenTime;
          updated.push(key);
        })().catch((e) => console.error(`signal ${key} failed:`, e?.message ?? e)),
      );
    }
  }
  await Promise.all(jobs);
  // Old closed signals are archived, never deleted (open signals always stay in the document).
  const kept = await archiveOverflow("signals/archive", signals.records, signals.ledger ?? [], MAX_SIGNAL_RECORDS);
  signals.records = kept.records;
  signals.ledger = kept.ledger;
  signals.updatedAt = now;
  return updated;
}

async function pruneOldWhales(state: CollectorState, now: number) {
  const today = dayKey(now);
  if (state.lastPrune === today) return 0;
  const cutoff = dayKey(now - WHALE_RETENTION_DAYS * 86_400_000);
  const { blobs } = await store().list({ prefix: "whales/" });
  const old = blobs.filter((b) => b.key.slice("whales/".length) < cutoff);
  await Promise.all(old.map((b) => store().delete(b.key)));
  state.lastPrune = today;
  return old.length;
}

export async function runCollector(now = Date.now()) {
  const state = { ...emptyState(), ...(await readJSON<CollectorState>("state", emptyState(), true)) };
  const signals = { ...emptySignals(), ...(await readJSON<SignalsDoc>("signals", emptySignals(), true)) };

  const results = await Promise.all(
    SYMBOLS.map((s) =>
      collectWhales(s, state, now).catch((e) => {
        console.error(`whales ${s} failed:`, e?.message ?? e);
        return null;
      }),
    ),
  );

  const whales: Whale[] = [];
  for (const r of results) {
    if (!r) continue;
    whales.push(...r.whales);
    if (r.nextCursor !== undefined) state.cursors[r.symbol] = r.nextCursor;
    if (r.gap) state.gaps = [...state.gaps, { s: r.symbol, at: now }].slice(-50);
  }
  if (whales.length) await appendWhales(whales);
  if (state.coverageFrom === null && results.some(Boolean)) state.coverageFrom = now - FIRST_RUN_LOOKBACK_MS;

  const updated = await updateSignals(state, signals, now);
  if (updated.length) await writeJSON("signals", signals);

  const pruned = await pruneOldWhales(state, now).catch(() => 0);
  state.lastRun = now;
  await writeJSON("state", state);

  return {
    whales: whales.length,
    trades: Object.fromEntries(results.filter(Boolean).map((r) => [r!.symbol, r!.trades])),
    signalsUpdated: updated,
    openSignals: signals.records.filter((r) => r.status === "OPEN").length,
    pruned,
    newWhales: whales,
    latest: signals.latest,
  };
}
