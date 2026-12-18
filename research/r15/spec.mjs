// EMIN AI TRADING — R15 historical research: "15m-A" = the LIVE 15m futures engine replayed on history, plus the
// research filters COST_OK, SESSION_OK and TREND_1H, each tested on its own and together.
//
// RESEARCH ONLY. This folder is not published (netlify.toml publishes `public/`, functions come from
// `netlify/functions/`). It is not a function, a scheduled job or an endpoint. It never places an order, reads an
// exchange key, writes to the database or Blobs, or sends a Telegram message. The live engine is only read: its pure
// functions are called unchanged.
//
// Every rule is tagged with its source:
//   LIVE        the current EMIN AI 15m futures engine (public/js/engine.js, futures.js, signal-quality.js, verify.js)
//   USER        stated by the user (COST_OK, session filter, 15m vs 1h trend, costs and funding included)
//   ASSUMPTION  not verifiable from the data; tested as variants or stated as a limit
import { createHash } from "node:crypto";

const M15 = 15 * 60_000;
const H = 3600_000;

function deepFreeze(o) {
  if (o && typeof o === "object") {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

export const SPEC = deepFreeze({
  name: "R15 — 15m-A tarihsel araştırma",
  version: "R15-1",
  data: {
    source: "Binance USDⓈ-M herkese açık piyasa verisi (GET): 15m mumlar, 15m mark-price mumları, 1h mumlar, fonlama, belirsiz 15m mumları için 1m mumlar",
    symbols: ["BTC", "ETH", "XRP", "SOL", "XAU", "XAG", "QQQ", "SPY"],
    timeframe: "15m kapanmış mumlar",
    // First signal candle per market; earlier candles are only indicator warm-up. TradFi contracts start at listing.
    from: Date.UTC(2023, 0, 1),
    to: Date.UTC(2026, 11, 18, 12),
    cache: "research/r15/data/ (git dışı; sha256 her çalışmada sonuçlara yazılır)",
  },
  periods: {
    // By entry time. The live tracking (records the filters were derived from in the 18.12.2026 audit) starts on
    // 2026-12-07; that period is reported apart as "live overlap" and is NOT part of the independent test.
    train: { from: Date.UTC(2023, 0, 1), to: Date.UTC(2025, 6, 1) },
    test: { from: Date.UTC(2025, 6, 1), to: Date.UTC(2026, 11, 7) },
    live: { from: Date.UTC(2026, 11, 7), to: Date.UTC(2026, 11, 18, 12) },
  },
  A: {
    source: "LIVE",
    signal: "evaluateFutures(symbol, '15m') + assessSignal() sert kontrolleri; MTF (1h trendi) canlıdaki gibi yalnızca yumuşak kontrol",
    window: "sinyal mumuyla biten 999 kapanmış 15m mum (canlı: 1000 mum isteği, son mum açık)",
    higherTrend: "higherTrend(): sinyal anında KAPANMIŞ son 300 1h mum (closeTime < an)",
    mark: "sinyal mumuyla biten 999 kapanmış 15m mark-price mumu (MATH_VERIFIED bağımsız seri)",
    entry: "sinyal mumundan sonraki 15m mumun açılışı (canlı: kapanıştan ~17 sn sonraki son fiyat; 18.12 denetiminde sapma medyanı 0,000 ATR)",
    levels: "futuresLevels(): 15 mum salınımı ± 0,5 ATR, 1–3 ATR, TP1/TP2/TP3 = 1R/2R/3R, fiyat adımına yuvarlama",
    exits: "1/3 TP1, 1/3 TP2, 1/3 TP3; TP1 → stop girişe, TP2 → stop TP1'e; 4 saat; ters sinyalde kapanış (canlı trackFutures)",
    validityMs: 4 * H,
    sameDirection: "yok sayılır",
    visionAi: "tarihsel olarak yok (yumuşak kontrol, karar değiştirmez)",
  },
  filters: {
    COST_OK: {
      source: "USER (eşik ASSUMPTION, yalnızca eğitim döneminde seçilir)",
      rule: "sinyal anında gidiş-dönüş (komisyon + kayma) / risk ≤ eşik; net TP1 R/R = (1 − c) / (1 + c) aynı eşikle tekdüzedir",
      variants: { C15: 0.15, C25: 0.25, C35: 0.35 },
      main: "C25",
    },
    SESSION_OK: {
      source: "USER (seans saatleri ASSUMPTION: borsa takvimi 2025–2027)",
      rule: "TradFi: sinyal mumunun açılışı VE giriş, dayanak piyasanın normal seansında (ABD hisse 09:30–16:00 ET; metaller Globex Paz 18:00 → Cum 17:00 ET, 17:00–18:00 arası yok); kripto etkilenmez; yaz saati America/New_York saat diliminden",
      variants: { REG: { allowExtended: false }, EXT: { allowExtended: true } },
      main: "REG",
    },
    TREND_1H: {
      source: "USER",
      rule: "15m sinyali, kapanmış 1h trendine (canlı MTF_ALIGNED) ters ise alınmaz; trend hesaplanamazsa alınır",
    },
  },
  costs: {
    source: "LIVE komisyon + USER 'gerçekçi kayma' (ölçüm: 18.12.2026 14:44 UTC bookTicker, 8 kontratın yarım makası %0,0001–%0,012)",
    feePct: 0.05,
    slippagePct: 0.02,
    slippageClosedPct: 0.1,
    slippageClosedSource: "ASSUMPTION: dayanak piyasa kapalıyken TradFi defteri ince; tarihsel makas ölçülemez",
    basis: "(komisyon + kayma) × (giriş + her payın çıkış fiyatı) / risk",
    stress: 2,
    funding: "gerçek fonlama zamanları; giriş < t ≤ çıkış; −yön × oran × mark × açık pay / risk",
  },
  ambiguity: {
    modes: {
      M1: "aynı 15m mumunda stop ve hedef (veya taşınan stop) dokunduysa o mumun gerçek 1m mumlarıyla canlı trackFutures()",
      CONS: "temkinli: önce stop",
    },
    mainMode: "M1",
  },
  risk: { perTradePct: 1, maxOpenPerSymbol: 1, equity: "basit toplama: her işlem başlangıç sermayesinin %1'i" },
  decision: {
    minTrades: 300,
    targetTrades: 500,
    noInterpretBelow: 30,
    criteria: [
      "bağımsız testte ≥ 300 kapanmış işlem",
      "işlem başına net R için %95 güven aralığının alt sınırı > 0",
      "2× maliyet ve fonlama dahil toplam net R > 0",
      "maksimum düşüş A'dan kötü değil",
      "en az 3 kriptoda testte net R > 0",
      "M1 ve CONS modlarının ikisinde de net R > 0",
    ],
    bootstrap: { resamples: 2000, seed: 20261218 },
  },
});

export const PERIOD_OF = (t) => (t >= SPEC.periods.live.from ? "live" : t >= SPEC.periods.test.from ? "test" : t >= SPEC.periods.train.from ? "train" : null);

export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
export const SPEC_HASH = createHash("sha256").update(canonical(SPEC)).digest("hex");

// Each filter alone, then all together. COST variants are only compared on the training period.
export function variants() {
  return [
    { id: "A", label: "15m-A — mevcut canlı 15m motoru" },
    { id: "A+TREND", label: "A + 1h trendi (ters trend yok)", trend: true },
    { id: "A+COST", label: "A + COST_OK (≤ 0,25R)", cost: 0.25 },
    { id: "A+COST15", label: "A + COST_OK (≤ 0,15R)", cost: 0.15 },
    { id: "A+COST35", label: "A + COST_OK (≤ 0,35R)", cost: 0.35 },
    { id: "A+SESSION", label: "A + SESSION_OK (normal seans)", session: "REG" },
    { id: "A+SESSION_EXT", label: "A + SESSION_OK (seans öncesi/sonrası dahil)", session: "EXT" },
    { id: "A+ALL", label: "A + TREND + COST_OK + SESSION_OK", trend: true, cost: 0.25, session: "REG" },
    { id: "ONLY_AGAINST", label: "Yalnızca 1h trendine TERS sinyaller (tanı)", onlyAgainst: true },
  ];
}

export { M15, H };
