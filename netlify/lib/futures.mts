// Binance USDⓈ-M Futures signals, server side. Runs from the scheduled collector every 5 minutes.
// Reads only public futures market data — no API key, no order, no withdrawal.
//
// fapi.binance.com answers HTTP 451 from US servers (where Netlify Functions run), so Binance's own
// www.binance.com/fapi route — which serves the same USDⓈ-M futures market data — is the fallback.
//
// Blobs (store "emin-ai-trading"):
//   futures/signals   tracked futures signals, latest state per coin/timeframe, data source health
//   futures/archive/YYYY-MM  older closed signals moved out of futures/signals (never deleted)
import { TIMEFRAMES, parseKlines, closedOnly } from "../../public/js/engine.js";
import {
  FUTURES_SYMBOLS,
  evaluateFutures,
  futuresStats,
  newFuturesRecord,
  reverseFutures,
  trackFutures,
} from "../../public/js/futures.js";
import { archiveOverflow, readJSON, withLedger, writeJSON } from "./store.mts";

const HOSTS = [
  { base: "https://fapi.binance.com", name: "Binance Futures (fapi)" },
  { base: "https://www.binance.com", name: "Binance Futures (www.binance.com)" },
];
const KEY = "futures/signals";
export const MAX_FUTURES_RECORDS = 1000;
const FUTURES_KLINE_LIMIT = 1000;

export type FuturesDoc = {
  records: any[];
  // Compact copy of every archived closed signal: statistics always cover the whole history.
  ledger: any[];
  latest: Record<string, any>;
  lastCandle: Record<string, number>;
  lastRun: number | null;
  trackingSince: number | null;
  source: { name: string | null; ok: boolean; error: string | null; at: number | null };
};

export const emptyFuturesDoc = (): FuturesDoc => ({
  records: [],
  ledger: [],
  latest: {},
  lastCandle: {},
  lastRun: null,
  trackingSince: null,
  source: { name: null, ok: false, error: null, at: null },
});

export async function readFuturesDoc(strong = false): Promise<FuturesDoc> {
  return { ...emptyFuturesDoc(), ...(await readJSON<FuturesDoc>(KEY, emptyFuturesDoc(), strong)) };
}

// ---------------------------------------------------------------------------
// Public futures market data
// ---------------------------------------------------------------------------

export type FuturesApi = { get: <T>(path: string) => Promise<T>; source: () => string | null };

export function createFuturesApi(fetchImpl: typeof fetch = fetch): FuturesApi {
  let preferred = 0;
  let used: string | null = null;
  return {
    source: () => used,
    async get<T>(path: string): Promise<T> {
      let lastError: unknown;
      for (let i = 0; i < HOSTS.length; i++) {
        const h = HOSTS[(preferred + i) % HOSTS.length];
        try {
          const res = await fetchImpl(h.base + path, { signal: AbortSignal.timeout(8000) });
          if (!res.ok) throw new Error(`${h.name} HTTP ${res.status}`);
          const json = (await res.json()) as T;
          preferred = (preferred + i) % HOSTS.length;
          used = h.name;
          return json;
        } catch (e) {
          lastError = e;
        }
      }
      throw lastError instanceof Error ? lastError : new Error("Binance Futures unavailable");
    },
  };
}

export async function futuresKlines(api: FuturesApi, symbol: string, interval: string, opts: { limit?: number; startTime?: number } = {}) {
  const q = new URLSearchParams({ symbol: `${symbol}USDT`, interval, limit: String(opts.limit ?? FUTURES_KLINE_LIMIT) });
  if (opts.startTime !== undefined) q.set("startTime", String(opts.startTime));
  const raw = await api.get<unknown[][]>(`/fapi/v1/klines?${q}`);
  if (!Array.isArray(raw)) throw new Error("Invalid futures kline response");
  return parseKlines(raw);
}

export async function futuresPrice(api: FuturesApi, symbol: string) {
  const r = await api.get<{ symbol: string; price: string; time: number }>(`/fapi/v1/ticker/price?symbol=${symbol}USDT`);
  const price = Number(r?.price);
  const time = Number(r?.time);
  if (r?.symbol !== `${symbol}USDT` || !(price > 0) || !Number.isFinite(time)) throw new Error("Invalid futures price response");
  return { price, time };
}

// ---------------------------------------------------------------------------
// Collector step
// ---------------------------------------------------------------------------

export type FuturesEvent = { type: string; rec: any; time?: number; stop?: number };

// Events go straight into `events`: when a later page fails, what an earlier page already changed on
// the record (TP1, TP2…) is still reported, because those candles are never processed again.
async function track(api: FuturesApi, rec: any, now: number, events: FuturesEvent[]) {
  let start = Math.max(Math.ceil(rec.time / 60_000) * 60_000, (rec.lastEval ?? -Infinity) + 60_000);
  for (let page = 0; page < 3 && rec.status === "OPEN" && start < now; page++) {
    const candles = closedOnly(await futuresKlines(api, rec.symbol, "1m", { startTime: start, limit: 1000 }), now);
    if (!candles.length) break;
    events.push(...trackFutures(rec, candles));
    start = candles[candles.length - 1].openTime + 60_000;
    if (candles.length < 1000) break;
  }
}

export async function runFutures(now = Date.now(), api: FuturesApi = createFuturesApi()) {
  const doc = await readFuturesDoc(true);
  if (doc.trackingSince === null) doc.trackingSince = now;
  const events: FuturesEvent[] = [];
  const errors: string[] = [];
  const updated: string[] = [];
  const trackFailed = new Set<string>();

  // 1) Advance open signals with 1-minute futures candles (stop / targets / expiry).
  await Promise.all(
    doc.records
      .filter((r) => r.status === "OPEN")
      .map((rec) =>
        track(api, rec, now, events).catch((e) => {
          trackFailed.add(rec.id);
          errors.push(`takip ${rec.symbol}-${rec.tf}: ${e?.message ?? e}`);
        }),
      ),
  );

  // 2) Evaluate each coin/timeframe once per newly closed candle.
  const prices: Record<string, { price: number; time: number } | null> = {};
  await Promise.all(
    FUTURES_SYMBOLS.map(async (s) => {
      prices[s] = await futuresPrice(api, s).catch((e) => {
        errors.push(`fiyat ${s}: ${e?.message ?? e}`);
        return null;
      });
    }),
  );

  const jobs: Array<Promise<void>> = [];
  for (const [tf, ms] of Object.entries(TIMEFRAMES)) {
    const latestClosedOpen = Math.floor(now / ms) * ms - ms;
    for (const symbol of FUTURES_SYMBOLS) {
      const key = `${symbol}-${tf}`;
      if ((doc.lastCandle[key] ?? 0) >= latestClosedOpen && doc.latest[key]?.state !== "VERI_YOK") continue;
      jobs.push(
        (async () => {
          let ev: any;
          let retry = false;
          try {
            const closed = closedOnly(await futuresKlines(api, symbol, tf), now);
            ev = evaluateFutures(symbol, tf, closed, prices[symbol], now);
          } catch (e: any) {
            errors.push(`mum ${key}: ${e?.message ?? e}`);
            ev = { symbol, tf, checkedAt: now, state: "VERI_YOK", reasons: ["Binance Futures verisi alınamadı; sinyal gönderilmedi"] };
          }
          if (ev.state === "SIGNAL") {
            const sig = ev.signal;
            const open = doc.records.find((r) => r.symbol === symbol && r.tf === tf && r.status === "OPEN");
            if (doc.records.some((r) => r.id === sig.id)) {
              ev = { ...ev, state: "BEKLE", reasons: ["Bu mumun sinyali zaten gönderildi"], signal: undefined };
            } else if (open && trackFailed.has(open.id)) {
              // The open signal could not be brought up to date. Closing it as REVERSED now could hide a
              // stop or target that already happened, and treating it as still active could drop a valid
              // same-direction signal after a stop. Try again on the next run.
              ev = { ...ev, state: "BEKLE", reasons: ["Açık sinyalin takibi güncellenemedi; yeni sinyal bir sonraki taramada denenecek"], signal: undefined };
              retry = true;
            } else if (open && open.dir === sig.dir) {
              ev = { ...ev, state: "BEKLE", reasons: [`Aynı yönde aktif ${sig.dir} sinyali sürüyor; tekrar gönderilmedi`], signal: undefined };
            } else {
              if (open) {
                const r = reverseFutures(open, sig.entry, sig.time);
                if (r) events.push(r);
              }
              const rec = newFuturesRecord(sig);
              doc.records.push(rec);
              events.push({ type: "NEW", rec });
            }
          }
          doc.latest[key] = ev;
          if (ev.analysis && !retry) doc.lastCandle[key] = ev.candleOpenTime;
          updated.push(key);
        })(),
      );
    }
  }
  await Promise.all(jobs);

  // Old closed signals are archived, never deleted; statistics keep counting them through the ledger.
  const kept = await archiveOverflow("futures/archive", doc.records, doc.ledger ?? [], MAX_FUTURES_RECORDS);
  doc.records = kept.records;
  doc.ledger = kept.ledger;
  const anyOk = Object.values(prices).some(Boolean) || updated.some((k) => doc.latest[k]?.state !== "VERI_YOK");
  doc.source = { name: api.source(), ok: anyOk && errors.length === 0, error: errors.length ? errors.slice(0, 5).join(" · ") : null, at: now };
  doc.lastRun = now;
  await writeJSON(KEY, doc);
  return { doc, events, updated, errors, prices };
}

// Read-only live view for the dashboard when the scheduled collector has not run recently
// (for example on a Deploy Preview, where scheduled functions do not run). Nothing is stored.
export async function liveFuturesView(now = Date.now(), api: FuturesApi = createFuturesApi(), symbols: string[] = FUTURES_SYMBOLS) {
  const latest: Record<string, any> = {};
  const errors: string[] = [];
  const prices: Record<string, any> = {};
  await Promise.all(
    symbols.map(async (s) => {
      prices[s] = await futuresPrice(api, s).catch((e) => {
        errors.push(`fiyat ${s}: ${e?.message ?? e}`);
        return null;
      });
    }),
  );
  await Promise.all(
    Object.keys(TIMEFRAMES).flatMap((tf) =>
      symbols.map(async (symbol) => {
        const key = `${symbol}-${tf}`;
        try {
          latest[key] = evaluateFutures(symbol, tf, closedOnly(await futuresKlines(api, symbol, tf), now), prices[symbol], now);
        } catch (e: any) {
          errors.push(`mum ${key}: ${e?.message ?? e}`);
          latest[key] = { symbol, tf, checkedAt: now, state: "VERI_YOK", reasons: ["Binance Futures verisi alınamadı"] };
        }
      }),
    ),
  );
  return { latest, prices, source: { name: api.source(), ok: errors.length === 0, error: errors.length ? errors.slice(0, 5).join(" · ") : null, at: now } };
}

// Overall, per timeframe (15m and 1h computed separately), per coin and per coin+timeframe.
// `ledger` holds archived closed signals so the numbers cover the whole history.
export function statsBundle(records: any[], ledger: any[] = []) {
  const all = withLedger(records, ledger);
  const byTf: Record<string, any> = {};
  for (const tf of Object.keys(TIMEFRAMES)) byTf[tf] = futuresStats(all.filter((r) => r.tf === tf));
  const bySymbol: Record<string, any> = {};
  for (const s of FUTURES_SYMBOLS) bySymbol[s] = futuresStats(all.filter((r) => r.symbol === s));
  const bySymbolTf: Record<string, any> = {};
  for (const s of FUTURES_SYMBOLS) for (const tf of Object.keys(TIMEFRAMES)) bySymbolTf[`${s}-${tf}`] = futuresStats(all.filter((r) => r.symbol === s && r.tf === tf));
  return { overall: futuresStats(all), byTf, bySymbol, bySymbolTf };
}
