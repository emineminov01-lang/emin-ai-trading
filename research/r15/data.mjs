// R15 research — Binance USDⓈ-M public market data with a local cache (research/r15/data, not in git).
//
// PUBLIC MARKET DATA ONLY: GET, no API key, no signature, no headers, no body. Only the allowlisted hosts, paths,
// parameters, symbols and intervals are possible; anything else throws before a request is made.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { SPEC } from "./spec.mjs";

export const HOSTS = ["https://www.binance.com", "https://fapi.binance.com"]; // fapi answers HTTP 451 from US servers
const PATHS = { "/fapi/v1/klines": ["15m", "1h", "1m"], "/fapi/v1/markPriceKlines": ["15m"], "/fapi/v1/fundingRate": [null] };
const PARAMS = new Set(["symbol", "interval", "startTime", "endTime", "limit"]);
const SYMBOLS = new Set(SPEC.data.symbols.map((s) => `${s}USDT`));
export const DATA_DIR = new URL("./data/", import.meta.url);

export function assertAllowed(url, method = "GET") {
  if (method !== "GET") throw new Error(`method not allowed: ${method}`);
  const u = new URL(url);
  if (!HOSTS.includes(u.origin)) throw new Error(`host not allowed: ${u.origin}`);
  if (!(u.pathname in PATHS)) throw new Error(`path not allowed: ${u.pathname}`);
  for (const k of u.searchParams.keys()) if (!PARAMS.has(k)) throw new Error(`parameter not allowed: ${k}`);
  if (!SYMBOLS.has(u.searchParams.get("symbol") ?? "")) throw new Error("symbol not allowed");
  if (!PATHS[u.pathname].includes(u.searchParams.get("interval"))) throw new Error("interval not allowed");
  return u;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function getJSON(path, params) {
  const q = new URLSearchParams(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])));
  let last;
  for (const host of HOSTS) {
    const url = `${host}${path}?${q}`;
    assertAllowed(url, "GET");
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(15_000) });
        if (res.status === 429 || res.status === 418) {
          await sleep(5000 * (attempt + 1));
          throw new Error(`rate limited ${res.status}`);
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (e) {
        last = e;
        await sleep(400 * (attempt + 1));
      }
    }
  }
  throw last;
}

// Klines [openTime, o, h, l, c, v] from `from` (inclusive) to `to` (exclusive), paged by startTime.
async function klines(path, symbol, interval, from, to, step) {
  const out = [];
  let start = from;
  while (start < to) {
    const raw = await getJSON(path, { symbol: `${symbol}USDT`, interval, startTime: start, limit: 1000 });
    if (!Array.isArray(raw)) throw new Error(`invalid kline response ${symbol} ${interval}`);
    const rows = raw.map((k) => [Number(k[0]), Number(k[1]), Number(k[2]), Number(k[3]), Number(k[4]), Number(k[5])]).filter((r) => r.every(Number.isFinite) && r[0] < to);
    if (!rows.length) break;
    for (const r of rows) if (!out.length || r[0] > out[out.length - 1][0]) out.push(r);
    start = rows[rows.length - 1][0] + step;
    if (raw.length < 1000) break;
    await sleep(120);
  }
  return out;
}

async function funding(symbol, from, to) {
  const out = [];
  let start = from;
  for (;;) {
    const raw = await getJSON("/fapi/v1/fundingRate", { symbol: `${symbol}USDT`, startTime: start, limit: 1000 });
    if (!Array.isArray(raw) || !raw.length) break;
    for (const f of raw) {
      const t = Number(f.fundingTime);
      if (t < to && (!out.length || t > out[out.length - 1][0])) out.push([t, Number(f.fundingRate), Number(f.markPrice) || null]);
    }
    start = Number(raw[raw.length - 1].fundingTime) + 1;
    if (raw.length < 1000 || start >= to) break;
    await sleep(120);
  }
  return out;
}

const WARMUP_15M = 1100 * 15 * 60_000; // 999 indicator candles + margin
const WARMUP_1H = 320 * 3600_000;
const file = (symbol) => new URL(`${symbol}.json.gz`, DATA_DIR);

export async function fetchSymbol(symbol) {
  const from = SPEC.data.from;
  const to = SPEC.data.to + 5 * 3600_000; // tracking needs candles after the last signal
  const k15 = await klines("/fapi/v1/klines", symbol, "15m", from - WARMUP_15M, to, 15 * 60_000);
  const m15 = await klines("/fapi/v1/markPriceKlines", symbol, "15m", from - WARMUP_15M, to, 15 * 60_000);
  const k1h = await klines("/fapi/v1/klines", symbol, "1h", from - WARMUP_1H, to, 3600_000);
  const fund = await funding(symbol, from - 86_400_000, to);
  const doc = { symbol, fetchedAt: Date.now(), k15, m15, k1h, funding: fund };
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(file(symbol), gzipSync(JSON.stringify(doc)));
  return doc;
}

const toCandle = (step) => ([t, o, h, l, c, v]) => ({ openTime: t, open: o, high: h, low: l, close: c, volume: v, closeTime: t + step - 1, takerBuyBase: 0, takerBuyQuote: 0, quoteVolume: 0 });

export function loadSymbol(symbol) {
  if (!existsSync(file(symbol))) return null;
  const raw = gunzipSync(readFileSync(file(symbol))).toString("utf8");
  const d = JSON.parse(raw);
  return {
    symbol,
    hash: createHash("sha256").update(raw).digest("hex"),
    fetchedAt: d.fetchedAt,
    candles: d.k15.map(toCandle(15 * 60_000)),
    marks: d.m15.map(toCandle(15 * 60_000)),
    hours: d.k1h.map(toCandle(3600_000)),
    funding: d.funding.map(([t, rate, mark]) => ({ t, rate, mark })),
  };
}

// 1m candles of ambiguous 15m candles: { "SYM:openTime": [[t, o, h, l, c], ... 15] }
const MINUTES = new URL("minutes.json.gz", DATA_DIR);
export function loadMinutes() {
  return existsSync(MINUTES) ? JSON.parse(gunzipSync(readFileSync(MINUTES)).toString("utf8")) : {};
}
export function saveMinutes(m) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(MINUTES, gzipSync(JSON.stringify(m)));
}
export async function fetchMinutes(keys, minutes, concurrency = 6) {
  const queue = keys.filter((k) => minutes[k] === undefined);
  let failed = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (queue.length) {
        const key = queue.shift();
        const [symbol, t] = key.split(":");
        try {
          const raw = await getJSON("/fapi/v1/klines", { symbol: `${symbol}USDT`, interval: "1m", startTime: Number(t), endTime: Number(t) + 899_999, limit: 15 });
          minutes[key] = raw.map((k) => [Number(k[0]), Number(k[1]), Number(k[2]), Number(k[3]), Number(k[4])]);
        } catch {
          failed++;
        }
        await sleep(80);
      }
    }),
  );
  return { fetched: keys.length - failed, failed };
}
export function minuteCandles(minutes, symbol, t15) {
  const rows = minutes?.[`${symbol}:${t15}`];
  if (!Array.isArray(rows) || rows.length !== 15) return null;
  return rows.map(([t, o, h, l, c]) => ({ openTime: t, open: o, high: h, low: l, close: c, closeTime: t + 59_999 }));
}
