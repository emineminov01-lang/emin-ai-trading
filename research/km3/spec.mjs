// EMIN AI TRADING — KM3 V3 historical research: frozen rules of systems A, B and C and their variants.
//
// RESEARCH ONLY. This folder is not published (netlify.toml publishes `public/`, functions come from
// `netlify/functions/`), it is not a function, a scheduled job or an endpoint, and it never places an order,
// reads an exchange key, writes to the database or Blobs, or sends a Telegram message.
//
// Every rule is tagged with its source:
//   LIVE        — the current EMIN AI 1h futures engine (public/js/engine.js, futures.js, signal-quality.js, verify.js),
//                 used unchanged as reference A
//   USER        — stated by the user in the research request (KM3 V3 as summarised from the two videos)
//   ASSUMPTION  — NOT verified from the videos; tested as variants and never presented as the video's rule
import { createHash } from "node:crypto";

const H = 3600_000;
const DAY = 24 * H;

function deepFreeze(o) {
  if (o && typeof o === "object") {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

export const SPEC = deepFreeze({
  name: "KM3 V3 tarihsel araştırma",
  version: "R1",
  data: {
    source: "Binance USDⓈ-M herkese açık piyasa verisi, dondurulmuş (tests/fixtures/shadow-v1, yalnızca okunur)",
    symbols: ["BTC", "ETH", "XRP", "SOL"],
    timeframe: "1h kapanmış mumlar",
    // sha256 of the decompressed fixture JSON; a run refuses to start when the data differ.
    sha256: {
      BTC: "d104b4ad92a40742106e36cb46c6b9e74431716a2fbe951a45e9382ab1d80472",
      ETH: "3c6d467636ed21cd5deda7fb92cfb541fda72e0360e69641d0cb830359b04e8a",
      XRP: "13a6a10abc6b8a2006ecb91c775c771ac296dba446ac0987c9a4c94989b4018a",
      SOL: "d30eb9dcd517b735224995e28098b09d457ca604d3d61d4d191d7652765b9d7e",
    },
    minuteData: "Binance USDⓈ-M /fapi/v1/klines 1m, yalnızca belirsiz saatler için, GET, research/km3/data/minutes-*.json.gz",
  },
  periods: {
    // Assigned by ENTRY time. Indicators need 999 candles, so the first possible entry is 2021-02-11.
    train: { from: Date.UTC(2021, 1, 11), to: Date.UTC(2024, 6, 1) },
    test: { from: Date.UTC(2024, 6, 1), to: Date.UTC(2026, 11, 12) },
  },
  // ---------------------------------------------------------------- A (LIVE, unchanged)
  A: {
    source: "LIVE",
    signal: "evaluateFutures() + assessSignal() sert kontrolleri (canlı fonksiyonlar, değiştirilmeden çağrılır)",
    window: "sinyal mumuyla biten 999 kapanmış mum (canlı: 1000 mum isteği, son mum açık)",
    entry: "sinyal mumundan sonraki 1h mumun açılışı (canlı: sinyal anındaki vadeli son fiyat)",
    levels: "futuresLevels(): 15 mum salınımı ± 0,5 ATR, 1–3 ATR, TP1/TP2/TP3 = 1R/2R/3R, fiyat adımına yuvarlama",
    exits: "1/3 TP1, 1/3 TP2, 1/3 TP3; TP1 → stop girişe, TP2 → stop TP1'e; 24 saat; ters sinyalde kapanış",
    validityHours: 24,
    sameDirection: "yok sayılır",
    reverse: "kontrollerden geçen ters sinyal, açık pozisyonu yeni girişte kapatır ve ters yöne girer",
  },
  A0: {
    source: "LIVE (tanı amaçlı)",
    rule: "A, ama kontrol listesinin sert kontrolleri (MATH_VERIFIED, RR_OK) olmadan: 11.12.2026 20:52 UTC öncesi canlı motor; canlı 11 kaydın tekrar oynatılması için",
  },
  // ---------------------------------------------------------------- B
  B: {
    source: "USER",
    rule: "A'nın sinyalleri; BTC 7 günlük trendine ters yöndekiler elenir (elenen sinyal pozisyon açmaz ve ters sinyal sayılmaz)",
    exits: "A ile aynı",
  },
  trend: {
    source: "USER: BTC 7 günlük trend, yalnızca kapanmış günlük mumlar · ASSUMPTION: trendin kesin tanımı",
    daily: "UTC günü, 24 kapanmış 1h BTC mumundan; gün yalnızca son mumu kapandıktan sonra kullanılabilir",
    variants: {
      T1: { source: "ASSUMPTION", rule: "son kapanmış günlük kapanış > 7 gün önceki kapanış → YUKARI, < → AŞAĞI" },
      T2: { source: "ASSUMPTION", rule: "son kapanmış günlük kapanış > son 7 kapanışın ortalaması (SMA7) → YUKARI, < → AŞAĞI" },
      T3: { source: "ASSUMPTION", rule: "T1; 7 günlük değişim |%1|'den küçükse NÖTR → işlem yok", neutralPct: 1 },
      NONE: { source: "ASSUMPTION", rule: "trend filtresi yok (yalnızca C'de, çıkış kurallarının etkisini ayırmak için tanı amaçlı)" },
    },
    mainVariant: "T1",
  },
  // ---------------------------------------------------------------- C
  C: {
    source: "USER: BTC trend filtresi, %2,5 TP, %2,5 SL, geniş stop gerektiren işlemleri eleme, risk yönetimi",
    signal: "ASSUMPTION: B'nin filtresinden geçen A sinyalleri (KM3 V3'ün kendi giriş kuralı doğrulanamadı)",
    takeProfitPct: 2.5,
    stopLossPct: 2.5,
    exits: "pozisyonun tamamı TP veya SL'de; kısmi çıkış ve stop taşıma yok",
    wideStop: {
      source: "ASSUMPTION (eşik videolardan doğrulanamadı)",
      structural: "canlı yapısal stop mesafesi = girişten 15 mum salınımı ± 0,5 ATR (sınırsız) uzaklığı; girişin %X'inden büyükse işlem yok",
      variants: { W20: { pct: 2.0 }, W25: { pct: 2.5 }, W30: { pct: 3.0 }, W40: { pct: 4.0 }, WOFF: { pct: null }, ATR125: { atrPct: 1.25 }, ATR250: { atrPct: 2.5 } },
      mainVariant: "W25",
    },
    duration: { source: "ASSUMPTION", variantsHours: [24, 72, 168], mainHours: 24, reverse: "kontrollerden geçen ve alınan ters sinyal pozisyonu sonraki açılışta kapatır" },
    gap: "mum açılışı SL'nin ötesindeyse çıkış açılıştan; TP'nin ötesindeyse TP fiyatından (temkinli)",
  },
  risk: {
    source: "ASSUMPTION (videolardaki risk yönetimi kuralları doğrulanamadı)",
    perTradePct: 1,
    maxOpenPerSymbol: 1,
    maxTotalRiskPct: 4,
    equity: "basit (bileşik olmayan) toplama: her işlem başlangıç sermayesinin %1'ini riske eder",
  },
  costs: {
    source: "LIVE (FUTURES_COSTS)",
    feePct: 0.05,
    slippagePct: 0.02,
    basis: "(komisyon + kayma) × (giriş + her payın çıkış fiyatı) / risk",
    stress: 2,
    funding: "gerçek fonlama zamanları; giriş < t ≤ çıkış; −yön × oran × mark × açık pay / risk",
  },
  ambiguity: {
    modes: {
      M1: "belirsiz saat Binance 1m mumlarıyla çözülür (A: canlı trackFutures() 1m mumlarla; C: ilk dokunulan seviye, aynı dakikada ikisi → SL)",
      CONS: "temkinli: önce stop; hedef sonrası yeni stop aynı saatte dokunulduysa stop",
      OPT: "iyimser üst sınır: önce hedef; yalnızca belirsizliğin büyüklüğü için, karar için kullanılmaz",
    },
    mainMode: "M1",
  },
  decision: {
    minTrades: 200,
    noInterpretBelow: 30,
    selection: "varyant yalnızca eğitim döneminde seçilir: eğitimde ≥ 200 işlem ve en yüksek toplam net R (M1, fonlama dahil, 1× maliyet)",
    criteria: [
      "bağımsız testte ≥ 200 kapanmış işlem",
      "aylık getiri farkı (%1 risk) için %95 blok-bootstrap güven aralığı > 0 ve Holm düzeltmeli p < 0,05",
      "2× maliyet ve fonlama dahil net sonuç > 0",
      "maksimum düşüş (%1 risk) A'dan kötü değil",
      "en az 3 coinde ve hem eğitimde hem testte net R > 0",
      "M1 ve CONS modlarının ikisinde de sağlanır",
    ],
    bootstrap: { resamples: 5000, blockMonths: 3, seed: 20261212 },
  },
});

export const PERIOD_OF = (entryTime) =>
  entryTime >= SPEC.periods.test.from ? "test" : entryTime >= SPEC.periods.train.from ? "train" : null;

export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
export const SPEC_HASH = createHash("sha256").update(canonical(SPEC)).digest("hex");

// Every variant that is simulated. B uses A's exits; C uses fixed 2.5 % TP / SL.
export function variants() {
  const out = [{ id: "A", system: "A" }, { id: "A0", system: "A0" }];
  for (const t of ["T1", "T2", "T3"]) out.push({ id: `B-${t}`, system: "B", trend: t });
  for (const t of ["T1", "T2", "T3", "NONE"])
    for (const w of Object.keys(SPEC.C.wideStop.variants))
      for (const h of SPEC.C.duration.variantsHours) out.push({ id: `C-${t}-${w}-${h}h`, system: "C", trend: t, wide: w, hours: h });
  return out;
}

export const MAIN_IDS = { A: "A", B: `B-${SPEC.trend.mainVariant}`, C: `C-${SPEC.trend.mainVariant}-${SPEC.C.wideStop.mainVariant}-${SPEC.C.duration.mainHours}h` };
export { H, DAY };
