// EMIN AI TRADING — independent verification of the math engine (shared by the server, the dashboard and the tests).
//
// The signal engine (engine.js) computes EMA 50/200, RSI 14 and MACD 12/26/9 from Binance Futures LAST-TRADE candles.
// "Matematiksel analiz doğrulandı mı?" is answered by two checks that do NOT reuse the engine's code or data:
//
//   1) Hesap doğrulaması (implementation): the same indicators are recomputed here with a separately written
//      reference implementation that uses a different algorithm (EMA seeded with the first value instead of an SMA,
//      RSI from exponentially smoothed gains/losses, MACD from its own EMAs). After ~1000 candles both converge, so a
//      difference beyond the tolerance means a calculation error in one of them.
//   2) Bağımsız veri doğrulaması (data): the indicators are computed (with the reference implementation) from a
//      DIFFERENT Binance series — the MARK PRICE candles (/fapi/v1/markPriceKlines; Binance derives the mark price from
//      the index price of several spot exchanges plus the funding basis, not from the futures last trades). The same
//      candle must exist there, its close must be within MARK_CLOSE_TOLERANCE, and EMA 50 / EMA 200 must be on the
//      same side as in the engine.
//
// When the mark-price series cannot be read, check 2 is "YAPILAMADI": never shown as independently verified.

export const MARK_CLOSE_TOLERANCE = 0.01; // 1 % between last-trade and mark close of the same candle
export const MIN_VERIFY_CANDLES = 400;
const IMPL_TOL = { emaRel: 1e-3, rsiAbs: 0.75, macdAtr: 0.05 };

// Reference EMA: seeded with the first value (the engine seeds with an SMA of the first `period` values).
export function refEma(values, period) {
  if (!values.length) return null;
  const alpha = 2 / (period + 1);
  let v = values[0];
  for (let i = 1; i < values.length; i++) v += alpha * (values[i] - v);
  return v;
}

function refEmaSeries(values, period) {
  const out = [];
  const alpha = 2 / (period + 1);
  let v = values[0];
  for (let i = 0; i < values.length; i++) {
    v = i === 0 ? values[0] : v + alpha * (values[i] - v);
    out.push(v);
  }
  return out;
}

// Reference RSI: gains and losses smoothed with alpha = 1 / period from the first change on.
export function refRsi(values, period = 14) {
  if (values.length <= period + 1) return null;
  const a = 1 / period;
  let g = null;
  let l = null;
  for (let i = 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    const up = d > 0 ? d : 0;
    const dn = d < 0 ? -d : 0;
    g = g === null ? up : g + a * (up - g);
    l = l === null ? dn : l + a * (dn - l);
  }
  if (l === 0) return 100;
  return 100 - 100 / (1 + g / l);
}

export function refMacd(values, fast = 12, slow = 26, signal = 9) {
  if (values.length < slow + signal) return null;
  const f = refEmaSeries(values, fast);
  const s = refEmaSeries(values, slow);
  const line = f.map((x, i) => x - s[i]);
  const sig = refEmaSeries(line, signal);
  const l = line[line.length - 1];
  const g = sig[sig.length - 1];
  return { line: l, signal: g, hist: l - g };
}

export function refIndicators(closes) {
  return { e50: refEma(closes, 50), e200: refEma(closes, 200), rsi: refRsi(closes, 14), macd: refMacd(closes) };
}

// 1) Implementation cross-check: engine values `a` vs. the reference implementation on the same closes.
export function implementationCheck(a, closed) {
  if (!a || !Array.isArray(closed) || closed.length < MIN_VERIFY_CANDLES) return { ok: false, status: "YAPILAMADI", detail: "Hesap doğrulaması için yeterli mum yok", diffs: {} };
  const closes = closed.map((c) => c.close);
  const r = refIndicators(closes);
  const price = closes[closes.length - 1];
  const atr = Number.isFinite(a.atr) && a.atr > 0 ? a.atr : price * 0.002;
  const d = {
    e50: Math.abs(r.e50 - a.e50) / price,
    e200: Math.abs(r.e200 - a.e200) / price,
    rsi: Math.abs(r.rsi - a.rsi),
    macdLine: Math.abs(r.macd.line - a.macd?.line) / atr,
    macdSignal: Math.abs(r.macd.signal - a.macd?.signal) / atr,
  };
  const bad = [];
  if (!(d.e50 <= IMPL_TOL.emaRel)) bad.push("EMA 50");
  if (!(d.e200 <= IMPL_TOL.emaRel)) bad.push("EMA 200");
  if (!(d.rsi <= IMPL_TOL.rsiAbs)) bad.push("RSI 14");
  if (!(d.macdLine <= IMPL_TOL.macdAtr) || !(d.macdSignal <= IMPL_TOL.macdAtr)) bad.push("MACD");
  const ok = bad.length === 0;
  return {
    ok,
    status: ok ? "GEÇTİ" : "BAŞARISIZ",
    detail: ok ? "Ayrı referans hesaplama (farklı algoritma) aynı sonucu verdi" : `Referans hesaplama farklı sonuç verdi: ${bad.join(", ")}`,
    reference: r,
    diffs: Object.fromEntries(Object.entries(d).map(([k, v]) => [k, Number.isFinite(v) ? Number(v.toPrecision(3)) : null])),
  };
}

// 2) Independent data: Binance mark-price candles of the same market and timeframe.
//    markClosed: closed mark-price candles (oldest first), or null when they could not be read.
export function markPriceCheck(sig, a, markClosed) {
  if (!Array.isArray(markClosed) || markClosed.length < MIN_VERIFY_CANDLES) {
    return { ok: null, status: "YAPILAMADI", independent: false, detail: "Bağımsız veri (Binance mark price) alınamadı — bağımsız doğrulama yapılamadı" };
  }
  const last = markClosed[markClosed.length - 1];
  if (last.openTime !== sig.candleOpenTime) {
    return { ok: false, status: "BAŞARISIZ", independent: true, detail: "Mark price serisinde sinyal mumu yok (farklı son mum)" };
  }
  const closes = markClosed.map((c) => c.close);
  const r = refIndicators(closes);
  const ref = Number.isFinite(a.close) ? a.close : sig.entry;
  const closeDiff = Math.abs(last.close - ref) / ref;
  const sideEngine = Math.sign(a.e50 - a.e200);
  const sideMark = Math.sign(r.e50 - r.e200);
  const macdSame = Math.sign(r.macd.hist) === Math.sign(a.macd?.hist);
  const ok = closeDiff <= MARK_CLOSE_TOLERANCE && sideEngine === sideMark && sideMark !== 0;
  const parts = [
    `kapanış farkı %${(closeDiff * 100).toFixed(2)}`,
    `EMA 50/200 ${sideMark === sideEngine ? "aynı yönde" : "TERS yönde"}`,
    `RSI ${r.rsi.toFixed(1)} (motor ${Number(a.rsi).toFixed(1)})`,
    `MACD histogramı ${macdSame ? "aynı işarette" : "farklı işarette"}`,
  ];
  return {
    ok,
    status: ok ? "GEÇTİ" : "BAŞARISIZ",
    independent: true,
    detail: `Binance mark price serisi: ${parts.join(" · ")}`,
    mark: { close: last.close, e50: r.e50, e200: r.e200, rsi: r.rsi, macdHist: r.macd.hist },
    closeDiff: Number(closeDiff.toPrecision(3)),
    macdSame,
  };
}

// Both checks together → status of the MATH_VERIFIED checklist row.
//   PASS  implementation ok AND independent mark-price data agrees
//   WARN  implementation ok, independent data not available (never labelled independent)
//   FAIL  implementation differs, or the independent data disagrees
export function verifyMath(sig, a, closed, markClosed) {
  const impl = implementationCheck(a, closed);
  const mark = markPriceCheck(sig, a, markClosed);
  const status = !impl.ok || mark.ok === false ? "FAIL" : mark.ok === null ? "WARN" : "PASS";
  const detail =
    status === "PASS"
      ? `Bağımsız doğrulandı: ${impl.detail.toLowerCase()}; ${mark.detail}`
      : status === "WARN"
        ? `Yalnızca hesap doğrulaması yapıldı (${impl.detail.toLowerCase()}); ${mark.detail}`
        : !impl.ok
          ? impl.detail
          : `Bağımsız veri uyuşmuyor: ${mark.detail}`;
  return { status, independent: mark.independent && mark.ok === true, detail, implementation: impl, markPrice: mark };
}
