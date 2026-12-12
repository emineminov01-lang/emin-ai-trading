// EMIN AI TRADING — Shadow (gölge) engine, Candidate V1: frozen strategy specification.
//
// Shadow test only: simulated trades from Binance USDⓈ-M PUBLIC market data. Nothing here sends an order, uses an
// exchange key, writes to the live signal records, notifies Telegram or is shown to members. The live 1h engine
// (public/js/futures.js, netlify/lib/futures.mts) is NOT changed; it is only read as a separate comparison baseline.
//
// Every rule the engine applies is read from SPEC, and SPEC_HASH (sha256 of SPEC in canonical JSON) is stored with
// the strategy row in the database. A run refuses to write when the stored hash differs, so the rules of V1 can never
// change silently: a different rule set must be a new version.
import { createHash } from "node:crypto";

const HOUR = 3600_000;

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object") {
    for (const v of Object.values(o as any)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

export const SPEC = deepFreeze({
  version: "V1",
  name: "Aday V1 — 1h hedefsiz strateji (gölge test)",
  market: "Binance USDⓈ-M Futures, herkese açık piyasa verisi (GET)",
  symbols: ["BTC", "ETH", "XRP", "SOL"],
  timeframe: "1h",
  intervalMs: HOUR,
  // Indicators are computed on the 999 closed candles that end at the signal candle (as the live engine does).
  indicatorWindow: 999,
  entry: {
    conditions:
      "LONG: EMA50 > EMA200, MACD(12/26/9) çizgisi > sinyal, 50 < RSI14 (Wilder) < 70, hacim ≥ önceki 20 mum ortalaması; SHORT: tersi, 30 < RSI14 < 50",
    firstAppearanceOnly: true,
    price: "sinyal mumundan sonraki 1h mumun açılışı",
  },
  checks: {
    continuousCandles: 261,
    markPrice: "Binance mark-price serisi: kapanış farkı ≤ %1 ve EMA50/200 yönü aynı (seri okunamazsa uyarı, ret değil)",
    volume: true,
    rrOk: { minRR: 1.0, minTouches: 2, nearestLevels: 3, lookbackCandles: 200, measuredAt: "sinyal kapanışı", risk: "adayın riski (en fazla 4 ATR)" },
    higherTimeframeFilter: false,
    visionAi: false,
  },
  stop: { swingLookback: 15, bufferAtr: 1, maxAtr: 4, overMax: "cap", minAtr: null, atr: "Wilder ATR 14 (sinyal mumu)", tickRounding: "LONG aşağı, SHORT yukarı" },
  targets: null,
  partialExits: false,
  breakeven: false,
  trailingStop: false,
  exit: { tracking: "1h mumlar", order: ["gap: açılış stopun ötesinde → açılıştan", "stop", "süre"], expiryCandles: 48, gapExit: "open" },
  reverse: "kontrollerden geçen ters sinyal: pozisyon sonraki mumun açılışında kapanır ve aynı fiyattan ters yöne girilir",
  sameDirection: "yok sayılır",
  maxOpenPerSymbol: 1,
  reentryOnExitCandle: true,
  costs: { feePct: 0.05, slippagePct: 0.02, basis: "(fee + kayma) × (giriş + çıkış) / risk" },
  funding: {
    source: "/fapi/v1/fundingRate (gerçek zamanlar, 8 saat varsayılmaz)",
    window: "giriş zamanı < fonlama zamanı ≤ çıkış zamanı",
    formula: "−yön × oran × mark fiyatı / risk",
    markFallback: "o saatin mark-price 1h mum açılışı, yoksa giriş fiyatı",
  },
  missedSignal: { graceMs: 15 * 60_000, action: "MISSED olarak kaydedilir, geriye dönük pozisyon açılmaz" },
});

// Canonical JSON: object keys sorted, so the hash only depends on the content.
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

export const SPEC_HASH = createHash("sha256").update(canonical(SPEC)).digest("hex");

// Frozen historical reference (tests/fixtures/shadow-v1, Binance USDⓈ-M 2021-01-01 → 2026-12-11 23:00 UTC).
// Reproduced exactly, trade ID by trade ID, by tests/shadow-golden.test.mjs.
export const REFERENCE = deepFreeze({
  dataFrom: "2021-01-01T00:00:00Z",
  dataTo: "2026-12-11T23:00:00Z",
  full: { trades: 1652, avgNetR: 0.089 },
  from20221215: { trades: 1113, avgNetR: 0.138, entryFrom: "2022-12-15T00:00:00Z" },
});
