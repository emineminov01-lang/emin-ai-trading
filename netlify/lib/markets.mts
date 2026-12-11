// Market coverage check: for every market, the real data source, the newest closed 15m / 1h candle and its
// delay, and the last price. Markets without a real source are reported as DESTEKLENMİYOR — nothing is invented.
// Read-only public market data (no key, no order).
import { TIMEFRAMES, parseKlines, closedOnly } from "../../public/js/engine.js";
import { MARKETS, SOURCE_STATE_TR, candleDelay } from "../../public/js/markets.js";
import { createFuturesApi, type FuturesApi } from "./futures.mts";
import { binanceWithSource } from "./binance.mts";

const CACHE_MS = 30_000;
let cache: { at: number; data: any } | null = null;

async function spotGet<T>(path: string) {
  const r = await binanceWithSource<T>(path);
  return { data: r.data, host: r.host };
}

export async function marketStatus(now = Date.now(), api: FuturesApi = createFuturesApi(), spot: <T>(path: string) => Promise<{ data: T; host: string }> = spotGet) {
  const rows = await Promise.all(
    MARKETS.map(async (m) => {
      const base = { id: m.id, label: m.label, kind: m.kind, pair: m.pair, signals: m.signals, note: m.note ?? null };
      try {
        const get = async <T,>(path: string): Promise<{ data: T; host: string }> =>
          m.source === "binance-futures" ? { data: await api.get<T>(path), host: api.source() ?? "Binance Futures" } : spot<T>(path);
        const prefix = m.source === "binance-futures" ? "/fapi/v1" : "/api/v3";
        const tfs: Record<string, any> = {};
        let host = "";
        for (const tf of Object.keys(TIMEFRAMES)) {
          const r = await get<unknown[][]>(`${prefix}/klines?symbol=${m.pair}&interval=${tf}&limit=3`);
          host = r.host;
          if (!Array.isArray(r.data) || !r.data.length) throw new Error("boş mum yanıtı");
          const closed = closedOnly(parseKlines(r.data), now);
          const last = closed[closed.length - 1];
          const d = candleDelay(TIMEFRAMES[tf as keyof typeof TIMEFRAMES], last?.openTime ?? NaN, now);
          tfs[tf] = { ...d, label: SOURCE_STATE_TR[d.state as keyof typeof SOURCE_STATE_TR], lastOpenTime: last?.openTime ?? null, close: last?.close ?? null, volume: last?.volume ?? null };
        }
        const p = await get<any>(m.source === "binance-futures" ? `/fapi/v1/ticker/price?symbol=${m.pair}` : `/api/v3/ticker/price?symbol=${m.pair}`);
        const price = Number(p.data?.price);
        if (!(price > 0)) throw new Error("geçersiz fiyat");
        const priceAgeMs = Number.isFinite(Number(p.data?.time)) ? Math.max(0, now - Number(p.data.time)) : null;
        const worst = ["STALE", "DELAYED", "CURRENT"].find((s) => Object.values(tfs).some((t: any) => t.state === s)) ?? "CURRENT";
        return { ...base, source: m.source === "binance-futures" ? host : `Binance Spot (${host})`, state: worst, stateLabel: SOURCE_STATE_TR[worst as keyof typeof SOURCE_STATE_TR], price, priceAgeMs, tfs };
      } catch (e: any) {
        return { ...base, source: m.source, state: "DOWN", stateLabel: SOURCE_STATE_TR.DOWN, price: null, error: String(e?.message ?? e).slice(0, 120), tfs: {} };
      }
    }),
  );
  return { checkedAt: now, markets: rows };
}

export async function cachedMarketStatus(now = Date.now()) {
  if (cache && now - cache.at < CACHE_MS) return { ...cache.data, cached: true };
  const data = await marketStatus(now);
  cache = { at: now, data };
  return data;
}
