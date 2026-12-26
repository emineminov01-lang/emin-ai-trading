// KM3 research — fetches Binance USDⓈ-M 1m candles for the ambiguous hours listed by run.mjs (results/missing-minutes.json)
// and adds them to data/minutes.json.gz.
//
// PUBLIC MARKET DATA ONLY: GET, no API key, no signature, no headers, no body. Only the allowlisted host, path,
// parameters, symbols and the 1m interval are possible; anything else throws before a request is made.
// Usage: node research/km3/fetch-minutes.mjs
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { MINUTES_FILE, loadMinutes } from "./data.mjs";
import { SPEC } from "./spec.mjs";

export const HOSTS = ["https://www.binance.com", "https://fapi.binance.com"]; // fapi answers HTTP 451 from US servers
const PATH = "/fapi/v1/klines";
const PARAMS = new Set(["symbol", "interval", "startTime", "endTime", "limit"]);
const SYMBOLS = new Set(SPEC.data.symbols.map((s) => `${s}USDT`));

export function assertAllowed(url, method = "GET") {
  if (method !== "GET") throw new Error(`method not allowed: ${method}`);
  const u = new URL(url);
  if (!HOSTS.includes(u.origin)) throw new Error(`host not allowed: ${u.origin}`);
  if (u.pathname !== PATH) throw new Error(`path not allowed: ${u.pathname}`);
  for (const k of u.searchParams.keys()) if (!PARAMS.has(k)) throw new Error(`parameter not allowed: ${k}`);
  if (!SYMBOLS.has(u.searchParams.get("symbol") ?? "")) throw new Error("symbol not allowed");
  if (u.searchParams.get("interval") !== "1m") throw new Error("interval not allowed");
  return u;
}

async function fetchHour(symbol, hourOpen) {
  const q = new URLSearchParams({ symbol: `${symbol}USDT`, interval: "1m", startTime: String(hourOpen), endTime: String(hourOpen + 3_599_999), limit: "60" });
  let last;
  for (const host of HOSTS) {
    const url = `${host}${PATH}?${q}`;
    assertAllowed(url, "GET");
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(10_000) });
        if (res.status === 429 || res.status === 418) throw new Error(`rate limited ${res.status}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const raw = await res.json();
        if (!Array.isArray(raw)) throw new Error("invalid response");
        const rows = raw
          .map((k) => [Number(k[0]), Number(k[1]), Number(k[2]), Number(k[3]), Number(k[4])])
          .filter((r) => r[0] >= hourOpen && r[0] < hourOpen + 3_600_000 && r.every(Number.isFinite))
          .sort((a, b) => a[0] - b[0]);
        if (rows.length !== 60 || rows.some((r, i) => r[0] !== hourOpen + i * 60_000)) {
          throw new Error(`incomplete 1m hour: ${rows.length}/60`);
        }
        return rows;
      } catch (e) {
        last = e;
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
  }
  throw last;
}

async function main() {
  const listFile = new URL("./results/missing-minutes.json", import.meta.url);
  if (!existsSync(listFile)) return console.log("eksik saat listesi yok");
  const missing = JSON.parse(readFileSync(listFile, "utf8"));
  const minutes = loadMinutes();
  let done = 0;
  let failed = 0;
  const queue = missing.filter(([s, h]) => !Array.isArray(minutes?.[s]?.[h]) || minutes[s][h].length !== 60 || minutes[s][h].some((r, i) => r?.[0] !== h + i * 60_000));
  const CONCURRENCY = 8;
  async function worker() {
    while (queue.length) {
      const [s, h] = queue.shift();
      try {
        (minutes[s] ??= {})[h] = await fetchHour(s, h);
        done++;
      } catch (e) {
        failed++;
        console.error(`${s} ${new Date(h).toISOString()}: ${e.message}`);
      }
      if ((done + failed) % 200 === 0) console.log(`${done + failed}/${missing.length}`);
      await new Promise((r) => setTimeout(r, 60)); // ≈ 8 × 15 req/s, far below the public weight limit
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  writeFileSync(MINUTES_FILE, gzipSync(JSON.stringify(minutes)));
  console.log(`alındı ${done}, başarısız ${failed}`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
