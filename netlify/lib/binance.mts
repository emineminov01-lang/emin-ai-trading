// Binance public market data, server side.
// Netlify Functions run in the US, where api.binance.com answers HTTP 451, so the
// Binance Vision market-data mirror is tried first and the main API is the fallback.
import { parseKlines, KLINE_LIMIT } from "../../public/js/engine.js";

const HOSTS = ["https://data-api.binance.vision", "https://api.binance.com"];

export async function binance<T = unknown>(path: string, timeoutMs = 8000): Promise<T> {
  return (await binanceWithSource<T>(path, timeoutMs)).data;
}

// Same as binance(), but also reports which host answered and when (data provenance for the dashboard).
export async function binanceWithSource<T = unknown>(path: string, timeoutMs = 8000): Promise<{ data: T; host: string; fetchedAt: number }> {
  let lastError: unknown;
  for (const host of HOSTS) {
    try {
      const res = await fetch(host + path, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`${host} HTTP ${res.status}`);
      return { data: (await res.json()) as T, host: new URL(host).host, fetchedAt: Date.now() };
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

// Spot klines plus their source host and fetch time (read-only public market data).
export async function klinesWithSource(symbol: string, interval: string, limit = KLINE_LIMIT) {
  const r = await binanceWithSource<unknown[][]>(`/api/v3/klines?symbol=${symbol}USDT&interval=${interval}&limit=${limit}`);
  if (!Array.isArray(r.data)) throw new Error("Invalid kline response");
  return { candles: parseKlines(r.data), host: r.host, fetchedAt: r.fetchedAt };
}

export async function tickers24h(symbols: string[]) {
  const list = encodeURIComponent(JSON.stringify(symbols.map((s) => `${s}USDT`)));
  return binance<Array<{ symbol: string; lastPrice: string; priceChangePercent: string; quoteVolume: string }>>(
    `/api/v3/ticker/24hr?symbols=${list}`,
  );
}

// Older history for learning/backtests: pages of 1000 closed spot candles going back from now,
// oldest first, without duplicates. Read-only public market data.
export async function klinesHistory(symbol: string, interval: string, total: number, intervalMs: number, now = Date.now()) {
  const pages: any[][] = [];
  let endTime = Math.floor(now / intervalMs) * intervalMs - 1; // last fully closed candle
  let left = total;
  while (left > 0) {
    const limit = Math.min(1000, left);
    const raw = await binance<unknown[][]>(`/api/v3/klines?symbol=${symbol}USDT&interval=${interval}&limit=${limit}&endTime=${endTime}`);
    if (!Array.isArray(raw) || !raw.length) break;
    const page = parseKlines(raw);
    pages.unshift(page);
    left -= page.length;
    endTime = page[0].openTime - 1;
    if (page.length < limit) break;
  }
  const seen = new Set<number>();
  return pages.flat().filter((c) => (seen.has(c.openTime) ? false : (seen.add(c.openTime), true)));
}
