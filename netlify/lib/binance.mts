// Binance public market data, server side.
// Netlify Functions run in the US, where api.binance.com answers HTTP 451, so the
// Binance Vision market-data mirror is tried first and the main API is the fallback.
import { parseKlines, KLINE_LIMIT } from "../../public/js/engine.js";

const HOSTS = ["https://data-api.binance.vision", "https://api.binance.com"];

export async function binance<T = unknown>(path: string, timeoutMs = 8000): Promise<T> {
  let lastError: unknown;
  for (const host of HOSTS) {
    try {
      const res = await fetch(host + path, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`${host} HTTP ${res.status}`);
      return (await res.json()) as T;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Binance unavailable");
}

export type AggTrade = { a: number; p: string; q: string; f: number; l: number; T: number; m: boolean };

export function aggTrades(symbol: string, params: { fromId?: number; startTime?: number }) {
  const q = new URLSearchParams({ symbol: `${symbol}USDT`, limit: "1000" });
  if (params.fromId !== undefined) q.set("fromId", String(params.fromId));
  else if (params.startTime !== undefined) q.set("startTime", String(params.startTime));
  return binance<AggTrade[]>(`/api/v3/aggTrades?${q}`);
}

export async function klines(symbol: string, interval: string, limit = KLINE_LIMIT) {
  const raw = await binance<unknown[][]>(`/api/v3/klines?symbol=${symbol}USDT&interval=${interval}&limit=${limit}`);
  if (!Array.isArray(raw)) throw new Error("Invalid kline response");
  return parseKlines(raw);
}

export async function tickers24h(symbols: string[]) {
  const list = encodeURIComponent(JSON.stringify(symbols.map((s) => `${s}USDT`)));
  return binance<Array<{ symbol: string; lastPrice: string; priceChangePercent: string; quoteVolume: string }>>(
    `/api/v3/ticker/24hr?symbols=${list}`,
  );
}
