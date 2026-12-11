// Frozen Binance USDⓈ-M history for the shadow V1 tests (2021-01-01 → 2026-12-11 23:00 UTC, BTC ETH XRP SOL).
// Read only; the data hash is checked so the frozen data can never change unnoticed.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";

const DIR = new URL("./fixtures/shadow-v1/", import.meta.url);
export const SYMBOLS = ["BTC", "ETH", "XRP", "SOL"];

export function loadRaw(symbol) {
  return gunzipSync(readFileSync(new URL(`${symbol}.json.gz`, DIR))).toString("utf8");
}

export const rawHash = (symbol) => createHash("sha256").update(loadRaw(symbol)).digest("hex");

export function loadSymbol(symbol) {
  const d = JSON.parse(loadRaw(symbol));
  const candles = [];
  const marks = [];
  for (let i = 0; i < d.n; i++) {
    const t = d.start + i * d.step;
    candles.push({ openTime: t, open: d.o[i], high: d.h[i], low: d.l[i], close: d.c[i], volume: d.v[i], closeTime: t + d.step - 1, takerBuyBase: 0, takerBuyQuote: 0, quoteVolume: 0 });
    marks.push({ openTime: t, open: d.markOpen[i], close: d.markClose[i] });
  }
  const funding = d.funding.map(([t, rate, mark]) => ({ t, rate, mark }));
  return { symbol, candles, marks, funding, start: d.start, end: d.end };
}

let cache = null;
export function loadAll() {
  cache ??= SYMBOLS.map(loadSymbol);
  return cache;
}
