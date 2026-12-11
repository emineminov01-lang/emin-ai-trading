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
  updateJSON,
  writeJSON,
  type CollectorState,
  type SignalsDoc,
  type Whale,
} from "./store.mts";
import { backupWhaleDays, safeToPrune, trackSources, type WhaleIntegrityState } from "./whale-data.mts";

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

async function appendWhales(whales: Whale[]): Promise<number> {
  let duplicates = 0;
  const byDay = new Map<string, Whale[]>();
  for (const w of whales) {
    const d = dayKey(w.t);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d)!.push(w);
  }
  for (const [d, list] of byDay) {
    // CAS write: an overlapping run (or a restore) adding orders to the same day file is never overwritten.
    let dup = 0;
    await updateJSON<Whale[]>(`whales/${d}`, [], (existing) => {
      const seen = new Set(existing.map(whaleKey));
      const fresh = list.filter((w) => !seen.has(whaleKey(w)));
      dup = list.length - fresh.length;
      if (!fresh.length) return undefined;
      return existing.concat(fresh).sort((a, b) => a.t - b.t);
    });
    duplicates += dup;
  }
  return duplicates;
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

const BACKUP_EVERY_MS = 3600_000;

// Expired rate-limit windows and abandoned locks are removed once a day.
async function cleanupCounters(state: CollectorState & { lastCleanup?: string }, now: number) {
  if (state.lastCleanup === dayKey(now)) return;
  for (const prefix of ["ratelimit/", "locks/"]) {
    const { blobs } = await store().list({ prefix });
    for (const b of blobs) {
      const start = Number(b.key.split("/").pop());
      if (prefix === "locks/" || (Number.isFinite(start) && now - start > 86_400_000)) {
        if (prefix === "locks/") {
          const lock = (await store(true).get(b.key, { type: "json" })) as { until?: number } | null;
          if (lock && Number(lock.until) > Date.now()) continue;
        }
        await store().delete(b.key);
      }
    }
  }
  state.lastCleanup = dayKey(now);
}

async function pruneOldWhales(state: CollectorState, now: number) {
  const today = dayKey(now);
  if (state.lastPrune === today) return 0;
  const cutoff = dayKey(now - WHALE_RETENTION_DAYS * 86_400_000);
  const { blobs } = await store().list({ prefix: "whales/" });
  const old = blobs.filter((b) => b.key.slice("whales/".length) < cutoff);
  // A day is deleted from the live files only when its backup holds every order of it (never lost).
  let pruned = 0;
  for (const b of old) {
    const day = b.key.slice("whales/".length);
    if (await safeToPrune(day)) {
      await store().delete(b.key);
      pruned++;
    }
  }
  state.lastPrune = today;
  return pruned;
}

export async function runCollector(now = Date.now()) {
  const state: CollectorState & WhaleIntegrityState & { backupPending?: boolean; lastCleanup?: string } = { ...emptyState(), ...(await readJSON<CollectorState>("state", emptyState(), true)) };
  const signals = { ...emptySignals(), ...(await readJSON<SignalsDoc>("signals", emptySignals(), true)) };

  const failures: Record<string, string> = {};
  const results = await Promise.all(
    SYMBOLS.map((s) =>
      collectWhales(s, state, now).catch((e) => {
        console.error(`whales ${s} failed:`, e?.message ?? e);
        failures[s] = String(e?.message ?? e);
        return null;
      }),
    ),
  );
  // Source health per coin: outages are recorded with start and end; the fromId cursor resumes after them.
  trackSources(state, SYMBOLS.map((s, i) => (results[i] ? { symbol: s, gap: results[i]!.gap } : { symbol: s, error: failures[s] })), now);

  const whales: Whale[] = [];
  for (const r of results) {
    if (!r) continue;
    whales.push(...r.whales);
    if (r.nextCursor !== undefined) state.cursors[r.symbol] = r.nextCursor;
    if (r.gap) state.gaps = [...state.gaps, { s: r.symbol, at: now }].slice(-50);
  }
  const duplicates = whales.length ? await appendWhales(whales) : 0;
  state.duplicatesSkipped = (state.duplicatesSkipped ?? 0) + duplicates;
  if (state.coverageFrom === null && results.some(Boolean)) state.coverageFrom = now - FIRST_RUN_LOOKBACK_MS;

  const updated = await updateSignals(state, signals, now);
  if (updated.length) await writeJSON("signals", signals);

  // Hourly backup of every stored day (today's running copy included) into the separate backup store, before any
  // pruning. Unchanged days are skipped; a run that hits its time budget continues on the next run.
  if (!state.lastBackupAt || now - state.lastBackupAt >= BACKUP_EVERY_MS || state.backupPending) {
    const res = await backupWhaleDays(now, { state, budgetMs: 6000 }).catch((e) => (console.error("whale backup failed:", e?.message ?? e), null));
    if (res) {
      state.lastBackupAt = now;
      state.lastBackup = dayKey(now);
      state.backupPending = res.remaining.length > 0;
    }
  }
  await cleanupCounters(state, now).catch(() => {});
  const pruned = await pruneOldWhales(state, now).catch(() => 0);
  state.lastRun = now;
  await writeJSON("state", state);

  return {
    whales: whales.length,
    trades: Object.fromEntries(results.filter(Boolean).map((r) => [r!.symbol, r!.trades])),
    signalsUpdated: updated,
    openSignals: signals.records.filter((r) => r.status === "OPEN").length,
    pruned,
    duplicates,
    sourcesDown: Object.keys(failures),
    newWhales: whales,
    latest: signals.latest,
  };
}
