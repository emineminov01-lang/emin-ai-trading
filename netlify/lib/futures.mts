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
  CRYPTO_FUTURES,
  FUTURES_SYMBOLS,
  evaluateFutures,
  futuresStats,
  newFuturesRecord,
  reverseFutures,
  trackFutures,
} from "../../public/js/futures.js";
import { HIGHER_TF, SECOND_TF, VISION_SOURCE_FUTURES, assessSignal, calibrate, higherTrend } from "../../public/js/signal-quality.js";
import { SIGNAL_VISION_PER_RUN, SIGNAL_VISION_START_BEFORE_MS, SIGNAL_VISION_TIMEOUT_MS, futuresSignalVision } from "./signal-vision.mts";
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
      // The starting host is read once: parallel requests may change `preferred` meanwhile, and re-reading it
      // inside the loop could try the same (blocked) host twice and never the fallback.
      const start = preferred;
      for (let i = 0; i < HOSTS.length; i++) {
        const h = HOSTS[(start + i) % HOSTS.length];
        try {
          const res = await fetchImpl(h.base + path, { signal: AbortSignal.timeout(8000) });
          if (!res.ok) throw new Error(`${h.name} HTTP ${res.status}`);
          const json = (await res.json()) as T;
          preferred = (start + i) % HOSTS.length;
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

// Mark-price candles (Binance derives the mark price from the index of several spot exchanges plus the funding
// basis): an independent series of the same market used to verify the math engine. Volume fields are 0.
export async function markKlines(api: FuturesApi, symbol: string, interval: string, limit = FUTURES_KLINE_LIMIT) {
  const q = new URLSearchParams({ symbol: `${symbol}USDT`, interval, limit: String(limit) });
  const raw = await api.get<unknown[][]>(`/fapi/v1/markPriceKlines?${q}`);
  if (!Array.isArray(raw)) throw new Error("Invalid mark price kline response");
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

// Higher-timeframe trends (1h for 15m — plus 4h for information —, 4h for 1h) and the independent mark-price series
// are read only for a signal candidate, so normal runs make no extra requests. A failure leaves the row at "YOK" /
// "bağımsız doğrulama yapılamadı" — never at a pass.
async function trendFor(api: FuturesApi, symbol: string, htf: string, now: number) {
  try {
    return higherTrend(closedOnly(await futuresKlines(api, symbol, htf, { limit: 300 }), now), htf, now);
  } catch {
    return { trend: null, candleOpenTime: null, reason: "Üst zaman dilimi verisi alınamadı" };
  }
}

export async function withQuality(api: FuturesApi, ev: any, closed: any[], doc: FuturesDoc, now: number, opts: { vision?: any; visionNote?: string } = {}) {
  const sig = ev.signal;
  const htf = HIGHER_TF[sig.tf as keyof typeof HIGHER_TF];
  const stf = SECOND_TF[sig.tf as keyof typeof SECOND_TF];
  const [higher, second, mark] = await Promise.all([
    ev.context?.higher ?? trendFor(api, sig.symbol, htf, now),
    stf ? ev.context?.second ?? trendFor(api, sig.symbol, stf, now) : Promise.resolve(null),
    ev.context?.mark !== undefined ? ev.context.mark : markKlines(api, sig.symbol, sig.tf).then((m) => closedOnly(m, now)).catch(() => null),
  ]);
  const visionNote = opts.visionNote ?? "yeni sinyal kontrol listesinden geçtikten sonra çalışır";
  const q = assessSignal(sig, closed, ev.analysis, { higher, second, mark, vision: opts.vision ?? null, visionSource: VISION_SOURCE_FUTURES, visionNote, now });
  // Kept (not stored) so the Vision AI step of this run can re-assess the same candidate without new requests.
  const context = { higher, second, mark, closed };
  if (!q.ok) {
    const why = q.checks.filter((c: any) => c.hard && c.status === "FAIL").map((c: any) => `${c.label} ✗ ${c.detail}`);
    return { ...ev, state: "BEKLE", quality: q, reasons: [`${sig.dir} adayı kontrol listesinden geçemedi → BEKLE`, ...why], signal: undefined };
  }
  const conf = calibrate(q.score, withLedger(doc.records, doc.ledger ?? []));
  const signal = { ...sig, quality: q, qualityScore: q.score, weak: q.weak, againstTrend: q.againstTrend, confidence: conf };
  Object.defineProperty(signal, "context", { value: context, enumerable: false });
  return { ...ev, quality: q, signal };
}

// Vision AI for the new signals of this run (futures candles of the same closed candle), then the checklist is
// re-assessed with it. The Vision AI is soft: hard checks — and so the decision — stay the same.
async function visionForNewSignals(api: FuturesApi, events: FuturesEvent[], doc: FuturesDoc, started: number, now: number) {
  const fresh = events.filter((e) => e.type === "NEW" && e.rec?.context);
  let ran = 0;
  for (const e of fresh.sort((x, y) => (y.rec.qualityScore ?? 0) - (x.rec.qualityScore ?? 0))) {
    const rec = e.rec;
    const ctx = rec.context;
    const left = 30_000 - (Date.now() - started);
    let vision: any = null;
    let note: string | undefined;
    if (ran >= SIGNAL_VISION_PER_RUN) note = `bu çalışmada en fazla ${SIGNAL_VISION_PER_RUN} sinyal için çalışır (maliyet sınırı)`;
    else if (left < SIGNAL_VISION_START_BEFORE_MS) note = "çalışma süresi yetmedi";
    else {
      ran++;
      vision = await futuresSignalVision(rec, ctx.closed, now, Math.min(SIGNAL_VISION_TIMEOUT_MS, left - 6000)).catch(() => null);
      if (!vision?.ok) note = vision?.error ?? "görsel AI yanıt vermedi";
    }
    const ev = { signal: rec, analysis: doc.latest[`${rec.symbol}-${rec.tf}`]?.analysis, context: ctx };
    if (!ev.analysis) continue;
    const q = assessSignal(rec, ctx.closed, ev.analysis, { higher: ctx.higher, second: ctx.second, mark: ctx.mark, vision, visionSource: VISION_SOURCE_FUTURES, visionNote: note, now });
    if (!q.ok) continue; // cannot happen (vision is soft); the first assessment stays
    Object.assign(rec, { quality: q, qualityScore: q.score, weak: q.weak, againstTrend: q.againstTrend, confidence: calibrate(q.score, withLedger(doc.records, doc.ledger ?? [])) });
    const latest = doc.latest[`${rec.symbol}-${rec.tf}`];
    if (latest?.signal?.id === rec.id) Object.assign(latest, { quality: q, signal: { ...latest.signal, quality: q, qualityScore: q.score, weak: q.weak, againstTrend: q.againstTrend } });
  }
}

export async function runFutures(now = Date.now(), api: FuturesApi = createFuturesApi(), opts: { started?: number } = {}) {
  const started = opts.started ?? Date.now();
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
            // Checklist before any signal: a failed hard check turns it into BEKLE (nothing recorded or sent).
            if (ev.state === "SIGNAL") ev = await withQuality(api, ev, closed, doc, now);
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
              if (sig.context) Object.defineProperty(rec, "context", { value: sig.context, enumerable: false });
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
  // Vision AI on the futures candles of the new signals (soft check, time- and cost-capped).
  await visionForNewSignals(api, events, doc, started, now).catch((e) => errors.push(`görsel AI: ${e?.message ?? e}`));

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
          const closed = closedOnly(await futuresKlines(api, symbol, tf), now);
          let ev: any = evaluateFutures(symbol, tf, closed, prices[symbol], now);
          if (ev.state === "SIGNAL") ev = await withQuality(api, ev, closed, emptyFuturesDoc(), now);
          latest[key] = ev;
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
