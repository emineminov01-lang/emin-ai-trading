// KM3 research — read-only data access: the frozen 1h fixture (sha256-checked) and the cached 1m candles of
// ambiguous hours. No network here; 1m candles are fetched separately by fetch-minutes.mjs.
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { SPEC } from "./spec.mjs";

const FIXTURE = new URL("../../tests/fixtures/shadow-v1/", import.meta.url);
export const MINUTES_FILE = new URL("./data/minutes.json.gz", import.meta.url);

export function loadSymbol(symbol, { checkHash = true } = {}) {
  const raw = gunzipSync(readFileSync(new URL(`${symbol}.json.gz`, FIXTURE))).toString("utf8");
  const hash = createHash("sha256").update(raw).digest("hex");
  if (checkHash && hash !== SPEC.data.sha256[symbol]) throw new Error(`${symbol}: dondurulmuş veri değişmiş (sha256 ${hash})`);
  const d = JSON.parse(raw);
  const candles = new Array(d.n);
  const marks = new Array(d.n);
  for (let i = 0; i < d.n; i++) {
    const t = d.start + i * d.step;
    candles[i] = { openTime: t, open: d.o[i], high: d.h[i], low: d.l[i], close: d.c[i], volume: d.v[i], closeTime: t + d.step - 1, takerBuyBase: 0, takerBuyQuote: 0, quoteVolume: 0 };
    marks[i] = { openTime: t, open: d.markOpen[i], close: d.markClose[i], closeTime: t + d.step - 1 };
  }
  const funding = d.funding.map(([t, rate, mark]) => ({ t, rate, mark }));
  return { symbol, candles, marks, funding, hash };
}

export const loadAll = (opts) => SPEC.data.symbols.map((s) => loadSymbol(s, opts));

// { BTC: { "<hourOpenMs>": [[openTime, o, h, l, c], ... 60] }, ... }
export function loadMinutes() {
  if (!existsSync(MINUTES_FILE)) return {};
  return JSON.parse(gunzipSync(readFileSync(MINUTES_FILE)).toString("utf8"));
}

// 1m candles of one hour as candle objects, or null when not cached / incomplete.
export function minuteCandles(minutes, symbol, hourOpen) {
  const rows = minutes?.[symbol]?.[hourOpen];
  if (!Array.isArray(rows) || rows.length !== 60) return null;
  return rows.map(([t, o, h, l, c]) => ({ openTime: t, open: o, high: h, low: l, close: c, closeTime: t + 59_999 }));
}
