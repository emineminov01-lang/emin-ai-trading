// EMIN AI TRADING — Shadow engine: Binance USDⓈ-M PUBLIC market data client (GET only, allowlisted).
// No API key, no signature, no headers, no body. Any other host, path, parameter or method is refused before a
// request is made, so this client cannot reach an order, account, Telegram or exchange-key endpoint.
import { parseKlines } from "../../public/js/engine.js";
import { SPEC } from "./spec.mts";

// fapi.binance.com answers HTTP 451 from US servers; www.binance.com serves the same public futures data.
export const HOSTS = ["https://fapi.binance.com", "https://www.binance.com"];
export const ALLOWED_PATHS = new Set(["/fapi/v1/klines", "/fapi/v1/markPriceKlines", "/fapi/v1/fundingRate"]);
const ALLOWED_PARAMS = new Set(["symbol", "interval", "limit", "startTime", "endTime"]);
const SYMBOLS = new Set(SPEC.symbols.map((s) => `${s}USDT`));

// Throws unless `url` is an allowed public market-data GET.
export function assertAllowed(url: string, method = "GET") {
  if (method !== "GET") throw new Error(`shadow market data: method not allowed (${method})`);
  const u = new URL(url);
  if (!HOSTS.includes(u.origin)) throw new Error(`shadow market data: host not allowed (${u.origin})`);
  if (!ALLOWED_PATHS.has(u.pathname)) throw new Error(`shadow market data: path not allowed (${u.pathname})`);
  for (const k of u.searchParams.keys()) if (!ALLOWED_PARAMS.has(k)) throw new Error(`shadow market data: parameter not allowed (${k})`);
  if (!SYMBOLS.has(u.searchParams.get("symbol") ?? "")) throw new Error("shadow market data: symbol not allowed");
  const iv = u.searchParams.get("interval");
  if (u.pathname !== "/fapi/v1/fundingRate" && iv !== "1h") throw new Error("shadow market data: interval not allowed");
  return u;
}

export type MarketData = {
  klines: (symbol: string, limit: number) => Promise<any[]>;
  klinesFrom: (symbol: string, startTime: number, limit: number) => Promise<any[]>;
  markKlines: (symbol: string, limit: number) => Promise<any[]>;
  markKlinesFrom: (symbol: string, startTime: number, limit: number) => Promise<any[]>;
  funding: (symbol: string, startTime: number) => Promise<Array<{ t: number; rate: number; mark: number | null }>>;
  source: () => string | null;
};

let marketOverride: MarketData | null = null;
// Tests only: replaces the Binance client.
export function setShadowMarket(m: MarketData | null) {
  marketOverride = m;
}
export const shadowMarket = (): MarketData => marketOverride ?? createMarketData();

export function createMarketData(fetchImpl: typeof fetch = fetch): MarketData {
  let preferred = 0;
  let used: string | null = null;
  async function get(path: string, params: Record<string, string | number>) {
    const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    let lastError: unknown;
    const start = preferred;
    for (let i = 0; i < HOSTS.length; i++) {
      const host = HOSTS[(start + i) % HOSTS.length];
      const url = `${host}${path}?${q}`;
      assertAllowed(url, "GET");
      try {
        const res = await fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`${new URL(host).host} HTTP ${res.status}`);
        const json = await res.json();
        preferred = (start + i) % HOSTS.length;
        used = new URL(host).host;
        return json;
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Binance USDⓈ-M public data unavailable");
  }
  const candles = async (path: string, params: Record<string, string | number>) => {
    const raw = await get(path, params);
    if (!Array.isArray(raw)) throw new Error("invalid kline response");
    return parseKlines(raw);
  };
  return {
    klines: (s, limit) => candles("/fapi/v1/klines", { symbol: `${s}USDT`, interval: "1h", limit }),
    klinesFrom: (s, startTime, limit) => candles("/fapi/v1/klines", { symbol: `${s}USDT`, interval: "1h", startTime, limit }),
    markKlines: (s, limit) => candles("/fapi/v1/markPriceKlines", { symbol: `${s}USDT`, interval: "1h", limit }),
    markKlinesFrom: (s, startTime, limit) => candles("/fapi/v1/markPriceKlines", { symbol: `${s}USDT`, interval: "1h", startTime, limit }),
    async funding(s, startTime) {
      // Binance caps each funding-rate response at 1,000 rows. Page forward so a long shadow catch-up
      // does not silently omit historical funding events and overstate net R.
      const all: Array<{ t: number; rate: number; mark: number | null }> = [];
      let cursor = startTime;
      for (let page = 0; page < 12; page++) {
        const raw = await get("/fapi/v1/fundingRate", { symbol: `${s}USDT`, startTime: cursor, limit: 1000 });
        if (!Array.isArray(raw)) throw new Error("invalid funding response");
        const rows = raw
          .map((f: any) => ({ t: Number(f.fundingTime), rate: Number(f.fundingRate), mark: Number(f.markPrice) || null }))
          .filter((f: any) => Number.isFinite(f.t) && Number.isFinite(f.rate))
          .sort((a, b) => a.t - b.t);
        all.push(...rows);
        if (raw.length < 1000) break;
        const last = rows.at(-1)?.t;
        if (last === undefined || last < cursor) throw new Error("funding pagination did not advance");
        cursor = last + 1;
        if (page === 11) throw new Error("funding history exceeds 12 pages; refusing incomplete catch-up");
      }
      return [...new Map(all.map((f) => [f.t, f])).values()].sort((a, b) => a.t - b.t);
    },
    source: () => used,
  };
}
