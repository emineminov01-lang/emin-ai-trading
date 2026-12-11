// EMIN AI TRADING — signal checklist and quality score (shared by the server, the dashboard and the tests).
// Runs before every futures LONG / SHORT signal is recorded or announced.
//
//   Hard checks — any FAIL turns the signal into BEKLE (nothing is recorded, nothing is sent):
//     DATA_FRESH      the newest closed candle is the one the clock expects and the futures price is fresh
//     CANDLE_CLOSED   the analysed candle has closed
//     MATH_VERIFIED   engine values recomputed by a separate reference implementation (verify.js) AND the same
//                     indicators on an independent Binance series (mark price) agree with the signal side;
//                     when the independent series is unavailable → WARN "bağımsız doğrulama yapılamadı" (never PASS)
//     VOLUME_OK       real Binance volume of the signal candle ≥ its 20-candle average
//     RR_OK           no strong opposite level (≥ 2 touches) closer than MIN_EFFECTIVE_RR × risk
//   Soft checks — a WARN never creates or flips a direction, it lowers the score and is shown as a label:
//     VISION_SAME_CANDLE  the Vision AI read an image of exactly this coin / timeframe / closed FUTURES candle (and agrees)
//     MTF_ALIGNED         "15m ve 1h trendi uyumlu mu?" (15m signal) / "1h ve 4h trendi uyumlu mu?" (1h signal);
//                         a 15m signal also shows the 4h trend (information, not scored)
//     TREND_OK            chart trend (EMA 20/50/200 + HH/HL or LH/LL structure) is on the signal's side
//
// The Vision AI can never produce a LONG or SHORT on its own: it only adds or removes points.
// The score is an estimate; `calibrate()` relates it to the REAL results of closed signals.
import { TIMEFRAMES, emaSeries } from "./engine.js";
import { buildContext, analyzeAt, MIN_CHART_CANDLES } from "./chart-patterns.js";
import { verifyMath } from "./verify.js";
import { netR, realRiskReward } from "./futures.js";

export const QUALITY_VERSION = 2;
export const HIGHER_TF = { "15m": "1h", "1h": "4h" };
// Second, longer timeframe shown for information (15m signal → 4h trend as well).
export const SECOND_TF = { "15m": "4h" };
// Futures signals accept only a Vision AI result that read an image of the futures candles.
export const VISION_SOURCE_FUTURES = "binance-futures";
export const MIN_EFFECTIVE_RR = 1.0;
export const STRONG_LEVEL_TOUCHES = 2;
export const WEAK_BELOW = 50;
export const STRONG_FROM = 70;
export const MIN_CALIBRATION_N = 20;

export const CHECK_TR = {
  DATA_FRESH: "Veri güncel mi?",
  CANDLE_CLOSED: "Mum kapandı mı?",
  MATH_VERIFIED: "Matematiksel analiz doğrulandı mı?",
  VISION_SAME_CANDLE: "Görsel AI aynı mumu mu inceliyor?",
  MTF_ALIGNED: "Üst zaman dilimi trendi uyumlu mu?",
  VOLUME_OK: "Hacim yeterli mi?",
  TREND_OK: "Trend yönü uygun mu?",
  RR_OK: "Risk/Reward yeterli mi?",
};
export const CHECK_ORDER = Object.keys(CHECK_TR);
// The higher-timeframe question names the timeframes it really compares.
export const MTF_LABEL = { "15m": "15m ve 1h trendi uyumlu mu?", "1h": "1h ve 4h trendi uyumlu mu?" };
export const checkLabel = (id, tf) => (id === "MTF_ALIGNED" && MTF_LABEL[tf]) || CHECK_TR[id];
export const CHECK_STATUS_TR = { PASS: "GEÇTİ", FAIL: "BAŞARISIZ", WARN: "UYARI", NA: "YOK" };
export const GRADE_TR = { STRONG: "GÜÇLÜ", MEDIUM: "ORTA", WEAK: "ZAYIF" };

const sideOf = (dir) => (dir === "LONG" ? 1 : dir === "SHORT" ? -1 : 0);
const trendSide = (t) => (t === "UP" ? 1 : t === "DOWN" ? -1 : 0);

// Trend of a higher timeframe from its closed candles: EMA 50 vs. EMA 200 of the closes.
// Returns { trend: "UP" | "DOWN" | null, candleOpenTime, reason }.
export function higherTrend(closed, tf, now = Date.now()) {
  const ms = TIMEFRAMES[tf] ?? (tf === "4h" ? 4 * 3600_000 : null);
  if (!Array.isArray(closed) || closed.length < 210 || !ms) return { trend: null, candleOpenTime: null, reason: "Üst zaman dilimi verisi yetersiz" };
  const last = closed[closed.length - 1];
  const expected = Math.floor(now / ms) * ms - ms;
  if (last.openTime < expected - ms) return { trend: null, candleOpenTime: last.openTime, reason: "Üst zaman dilimi verisi eski" };
  const closes = closed.map((c) => c.close);
  const e50 = emaSeries(closes, 50).at(-1);
  const e200 = emaSeries(closes, 200).at(-1);
  if (!Number.isFinite(e50) || !Number.isFinite(e200)) return { trend: null, candleOpenTime: last.openTime, reason: "Üst zaman dilimi EMA hesaplanamadı" };
  return { trend: e50 > e200 ? "UP" : "DOWN", candleOpenTime: last.openTime, e50, e200, reason: null };
}

// Vision AI result usable for this signal: same coin, timeframe and closed candle, data check passed and — when
// `source` is given — read from the same market data (futures signal → image of the futures candles).
export function visionMatch(vision, symbol, tf, candleOpenTime, source = null) {
  if (!vision || !vision.ok) return { state: "NONE" };
  if (vision.symbol !== symbol || vision.tf !== tf) return { state: "MISMATCH" };
  if (source && vision.source !== source) return { state: "SOURCE" };
  if (vision.candleOpenTime !== candleOpenTime) return { state: vision.candleOpenTime < candleOpenTime ? "STALE" : "MISMATCH" };
  if (vision.dataCheck && vision.dataCheck.status !== "CURRENT") return { state: "DATA" };
  return { state: "MATCH", bias: vision.bias ?? null };
}

// Builds the checklist and score for a futures signal candidate.
//   sig     { symbol, tf, dir, entry, sl, tp1, risk, candleOpenTime, candleCloseTime, priceTime }
//   closed  closed futures candles of `tf` (oldest first)
//   a       indicator analysis of the last closed candle (engine.analyzeCandles)
//   opts    { higher: higherTrend() result, second: 4h trend for a 15m signal (information), vision: Vision AI result,
//             visionSource: required vision source (futures signals: "binance-futures"), visionNote: why vision did not run,
//             mark: closed Binance mark-price candles of `tf` (independent series; null = could not be read), now }
export function assessSignal(sig, closed, a, { higher = null, second = null, vision = null, visionSource = null, visionNote = null, mark = null, now = Date.now() } = {}) {
  const s = sideOf(sig.dir);
  const checks = [];
  const add = (id, status, hard, detail, extra = {}) => checks.push({ id, label: checkLabel(id, sig.tf), status, hard, detail, ...extra });
  const tfMs = TIMEFRAMES[sig.tf];
  const last = closed?.[closed.length - 1];
  let chart = null;
  try {
    if (closed.length >= MIN_CHART_CANDLES) chart = analyzeAt(buildContext(closed), closed.length - 1);
  } catch {
    chart = null;
  }

  // 1) Data fresh
  const expected = Math.floor(now / tfMs) * tfMs - tfMs;
  const fresh = !!last && last.openTime === expected && Number.isFinite(sig.priceTime) && Math.abs(now - sig.priceTime) <= 60_000;
  add("DATA_FRESH", fresh ? "PASS" : "FAIL", true, fresh ? "Son kapanan mum ve vadeli fiyat güncel" : "Mum veya fiyat verisi eski / eksik");

  // 2) Candle closed
  const closedOk = !!last && last.closeTime < now && last.openTime === sig.candleOpenTime;
  add("CANDLE_CLOSED", closedOk ? "PASS" : "FAIL", true, closedOk ? "Analiz edilen mum kapanmış" : "Analiz edilen mum kapanmamış veya farklı mum");

  // 3) Math verified: separate reference implementation + independent Binance series (mark price), see verify.js.
  const ind = chart?.indicators;
  const finite = [a?.e50, a?.e200, a?.rsi, a?.macd?.line, a?.macd?.signal, a?.atr].every(Number.isFinite);
  const engineSide = finite && Math.sign(a.e50 - a.e200) === s;
  const vm0 = finite ? verifyMath(sig, a, closed, mark) : null;
  const mathStatus = !engineSide ? "FAIL" : vm0.status;
  add(
    "MATH_VERIFIED",
    mathStatus,
    true,
    !finite ? "Göstergeler hesaplanamadı" : !engineSide ? "EMA 50/200 yönü sinyal yönüyle uyuşmuyor" : vm0.detail,
    { independent: !!vm0?.independent, verification: vm0 ? { implementation: vm0.implementation.status, markPrice: vm0.markPrice.status, closeDiff: vm0.markPrice.closeDiff ?? null } : null },
  );

  // 4) Vision AI on the same candle (soft, never decides)
  const vm = visionMatch(vision, sig.symbol, sig.tf, sig.candleOpenTime, visionSource);
  const vBias = vm.state === "MATCH" ? (vm.bias === "LONG" ? 1 : vm.bias === "SHORT" ? -1 : 0) : null;
  const visionStatus = vm.state === "MATCH" ? (vBias === s ? "PASS" : "WARN") : vm.state === "NONE" ? "NA" : "WARN";
  const visionDetail = {
    NONE: `Görsel AI bu mum için çalıştırılmadı${visionNote ? ` (${visionNote})` : vision?.error ? ` (${vision.error})` : " (maliyet tasarrufu)"}; karar matematiksel motordan`,
    MISMATCH: "UYUŞMAZLIK: görsel AI başka coin / zaman dilimi / mum okumuş, kullanılmadı",
    SOURCE: "UYUŞMAZLIK: görsel AI başka piyasa verisinin (spot) grafiğini okumuş; vadeli sinyal için kullanılmadı",
    STALE: "ESKİ VERİ: görsel AI önceki bir mumu okumuş, kullanılmadı",
    DATA: "VERİ UYUŞMAZLIĞI: görsel AI'ın okuduğu mum Binance verisiyle tutmuyor, kullanılmadı",
    MATCH: vBias === s ? "Görsel AI aynı mumu okudu ve aynı yönde" : `UYUŞMAZLIK: görsel AI aynı mumda ${vm.bias ?? "BEKLE"} görüyor`,
  }[vm.state];
  add("VISION_SAME_CANDLE", visionStatus, false, visionDetail);

  // 5) Higher timeframe alignment
  const hs = trendSide(higher?.trend);
  const htf = HIGHER_TF[sig.tf];
  const mtfStatus = !higher?.trend ? "NA" : hs === s ? "PASS" : "WARN";
  const stf = SECOND_TF[sig.tf] ?? null;
  const trTr = (t) => (t === "UP" ? "yükseliş" : t === "DOWN" ? "düşüş" : "bilinmiyor");
  const secondNote = stf ? ` · ${stf} trendi: ${second?.trend ? `${trTr(second.trend)}${trendSide(second.trend) === s ? " (aynı yönde)" : " (ters yönde)"}` : "alınamadı"} (bilgi)` : "";
  add(
    "MTF_ALIGNED",
    mtfStatus,
    false,
    (!higher?.trend ? `${htf} trendi alınamadı (${higher?.reason ?? "veri yok"})` : hs === s ? `${sig.tf} sinyali ${htf} trendiyle aynı yönde (${trTr(higher.trend)})` : `TRENDE TERS (${htf}): ${sig.tf} ${sig.dir}, ${htf} trendi ${trTr(higher.trend)}`) + secondNote,
    { compared: `${sig.tf}/${htf}` },
  );

  // 6) Volume (real Binance futures volume of the closed candle)
  const volX = a?.avgVol > 0 ? a.volume / a.avgVol : null;
  const volOk = volX !== null && volX >= 1;
  const anomaly = ind?.volume?.state === "ANOMALY" || ind?.volume?.state === "SPIKE";
  add("VOLUME_OK", volOk ? "PASS" : "FAIL", true, volX === null ? "Hacim hesaplanamadı" : `Hacim 20 mum ortalamasının ${volX.toFixed(2)}×${anomaly ? ` · ${ind.volume.label}` : ""}`);

  // 7) Trend (chart engine: EMA 20/50/200 + market structure)
  const ct = chart?.trend;
  const cs = trendSide(ct?.direction);
  const trendStatus = !ct ? "NA" : cs === s ? "PASS" : "WARN";
  const structure = ct?.structure === "UP" ? "HH/HL" : ct?.structure === "DOWN" ? "LH/LL" : "yatay yapı";
  add("TREND_OK", trendStatus, false, !ct ? "Grafik trendi hesaplanamadı" : `Grafik trendi ${ct.label} (${structure})${cs !== s ? " — sinyal yönüne ters veya yatay" : ""}`);

  // 8) Risk / reward against the nearest strong opposite level
  const levels = s === 1 ? chart?.levels?.resistance ?? [] : chart?.levels?.support ?? [];
  const opp = levels
    .filter((l) => l.touches >= STRONG_LEVEL_TOUCHES && (s === 1 ? l.price > sig.entry : l.price < sig.entry))
    .sort((x, y) => Math.abs(x.price - sig.entry) - Math.abs(y.price - sig.entry))[0];
  const effRR = opp && sig.risk > 0 ? Math.abs(opp.price - sig.entry) / sig.risk : null;
  const rrOk = effRR === null || effRR >= MIN_EFFECTIVE_RR;
  const real = realRiskReward(sig);
  const netTxt = real ? `net R/R (maliyet dahil) ${real.net.map((x) => `1:${x.toFixed(2)}`).join(" · ")}` : "net R/R hesaplanamadı";
  add(
    "RR_OK",
    rrOk ? "PASS" : "FAIL",
    true,
    (effRR === null ? "Önünde güçlü seviye yok" : `En yakın güçlü ${s === 1 ? "direnç" : "destek"} ${effRR.toFixed(2)}R uzakta${rrOk ? "" : ` (< ${MIN_EFFECTIVE_RR}R, hedefe yer yok)`}${real && effRR < 3 ? ` — ${effRR < 2 ? "TP2 ve TP3" : "TP3"} bu seviyenin ötesinde` : ""}`) + ` · ${netTxt}`,
    { rr: real },
  );

  // Score (0–100, estimate)
  let score = 0;
  score += mtfStatus === "PASS" ? 20 : mtfStatus === "NA" ? 10 : 0;
  score += trendStatus === "PASS" ? 20 : ct?.direction === "SIDEWAYS" ? 8 : 0;
  score += volX >= 1.5 ? 15 : volX >= 1.2 ? 10 : volX >= 1 ? 6 : 0;
  const rsi = a?.rsi;
  score += s === 1 ? (rsi > 50 && rsi <= 65 ? 10 : 4) : rsi < 50 && rsi >= 35 ? 10 : 4;
  const hist = ind?.macd?.hist;
  score += Number.isFinite(hist) && Math.sign(hist) === s ? 10 : 3;
  const confirmed = (chart?.confirmed ?? []).filter((p) => p.dir !== 0 && !String(p.type).startsWith("VOLUME_"));
  const withDir = confirmed.some((p) => p.dir === s);
  const against = confirmed.some((p) => p.dir === -s);
  score += withDir && !against ? 10 : against && !withDir ? 0 : 5;
  score += visionStatus === "PASS" ? 10 : visionStatus === "NA" ? 5 : 0;
  if (mathStatus === "WARN") score -= 5; // not independently verified
  score += effRR === null || effRR >= 2 ? 5 : effRR >= MIN_EFFECTIVE_RR ? 2 : 0;
  score = Math.max(0, Math.min(100, Math.round(score)));

  const grade = score >= STRONG_FROM ? "STRONG" : score >= WEAK_BELOW ? "MEDIUM" : "WEAK";
  const failed = checks.filter((c) => c.hard && c.status === "FAIL");
  const againstTrend = mtfStatus === "WARN" || (trendStatus === "WARN" && cs === -s);
  return {
    version: QUALITY_VERSION,
    ok: failed.length === 0,
    action: failed.length ? "BEKLE" : sig.dir,
    checks,
    failed: failed.map((c) => c.id),
    score,
    grade,
    gradeLabel: GRADE_TR[grade],
    weak: grade === "WEAK",
    againstTrend,
    visionState: vm.state,
    higherTrend: higher?.trend ?? null,
    higherTf: htf,
    secondTrend: second?.trend ?? null,
    secondTf: stf,
    mathIndependent: !!vm0?.independent,
    rr: real,
    patterns: confirmed.slice(0, 5).map((p) => ({ type: p.type, label: p.label, dir: p.dir })),
    structure: ct?.structure ?? null,
    nearestOpposite: opp ? { price: opp.price, touches: opp.touches, rr: Number(effRR.toFixed(2)) } : null,
  };
}

// Score bucket of a closed signal: 0–49, 50–69, 70–100.
export const scoreBucket = (score) => (!Number.isFinite(score) ? null : score >= STRONG_FROM ? "STRONG" : score >= WEAK_BELOW ? "MEDIUM" : "WEAK");

// Real results per score bucket, from CLOSED signals only (open signals never count as wins).
export function calibrationTable(records) {
  const out = { WEAK: { n: 0, wins: 0, sumR: 0, sumNetR: 0, netN: 0 }, MEDIUM: { n: 0, wins: 0, sumR: 0, sumNetR: 0, netN: 0 }, STRONG: { n: 0, wins: 0, sumR: 0, sumNetR: 0, netN: 0 } };
  for (const r of records) {
    if (r.status === "OPEN" || !Number.isFinite(r.r)) continue;
    const b = scoreBucket(r.qualityScore);
    if (!b) continue;
    out[b].n++;
    out[b].sumR += r.r;
    if (r.r > 0) out[b].wins++;
    const net = netR(r);
    if (net !== null) {
      out[b].netN++;
      out[b].sumNetR += net;
    }
  }
  for (const b of Object.values(out)) {
    b.winRate = b.n ? b.wins / b.n : null;
    b.avgR = b.n ? b.sumR / b.n : null;
    // Average R after fees and slippage: the number that says whether this score level made or lost money.
    b.avgNetR = b.netN ? Number((b.sumNetR / b.netN).toFixed(4)) : null;
    b.reliable = b.n >= MIN_CALIBRATION_N;
  }
  return out;
}

// The real track record of signals with a similar score.
export function calibrate(score, records) {
  const b = scoreBucket(score);
  const t = calibrationTable(records)[b];
  return { bucket: b, n: t?.n ?? 0, winRate: t?.winRate ?? null, avgR: t?.avgR ?? null, avgNetR: t?.avgNetR ?? null, reliable: !!t?.reliable };
}
