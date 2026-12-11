// EMIN AI TRADING — Vision AI result handling (shared by the server, the dashboard and the tests).
// The model's answer is untrusted: it is parsed, validated and clipped here before anything uses it.
// The math engine proposes the decision; the visual result is compared with it on the same candle and
// disagreements are reported, never silently merged. A disagreement turns the trade signal into BEKLE
// (signalGate); the Vision AI itself never produces a LONG / SHORT.
import { DECISION_RULES, PATTERN_LABEL } from "./chart-patterns.js";
import { ENGINE_STATE_TR, classifyFormations, engineAgreement, patternAgreement, verifyVisionPatterns } from "./chart-consensus.js";

export const VISION_PATTERNS = Object.keys(PATTERN_LABEL).filter((k) => !k.startsWith("VOLUME_"));
const TRENDS = new Set(["UP", "DOWN", "SIDEWAYS"]);
const BIASES = new Set(["LONG", "SHORT", "BEKLE"]);
const VISION_VOLUMES = new Set(["HIGH", "NORMAL", "LOW"]);
const DIRS = { bullish: 1, bearish: -1, neutral: 0 };

export const AGREEMENT_TR = { MATCH: "UYUMLU", PARTIAL: "KISMEN UYUMLU", MISMATCH: "UYUMSUZ", NONE: "ANALİZ YOK", CANDLE_MISMATCH: "UYUŞMAZLIK", STALE: "ESKİ VERİ", DATA_MISMATCH: "VERİ UYUŞMAZLIĞI" };

// Version of the stored Vision AI result. Results written by older deployments (no or lower schema) can still
// be read and are kept in the history, but they are never bound to the current analysis.
export const VISION_SCHEMA = 2;

// Binding of a Vision AI result to the math analysis shown: same coin, same timeframe, same candle (open AND close
// time) and that candle is the newest closed one at `now`. Pure; used by the server, the panel and the tests.
//   NONE      ANALİZ YOK   no Vision AI result for this coin / timeframe
//   UNBOUND   UYUŞMAZLIK   coin, timeframe or candle times missing / different, or written by an older version
//   CANDLE    UYUŞMAZLIK   math and Vision AI analysed different candles
//   STALE     ESKİ VERİ    same candle, but a newer candle has closed since (both results are old)
//   MATCHED   EŞLEŞTİ      same coin, timeframe and newest closed candle
export const BINDING_TR = { NONE: "ANALİZ YOK", UNBOUND: "UYUŞMAZLIK", CANDLE: "UYUŞMAZLIK", STALE: "ESKİ VERİ", MATCHED: "EŞLEŞTİ" };
const BIND_TF_MS = { "15m": 900_000, "1h": 3_600_000 };
const isoMin = (t) => (Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "—");

// Start, end (last millisecond) and close moment of a candle.
export function candleTimes(openTime, closeTime, tf) {
  const ms = BIND_TF_MS[tf];
  if (!Number.isFinite(openTime)) return null;
  const end = Number.isFinite(closeTime) ? closeTime : ms ? openTime + ms - 1 : null;
  return { openTime, endTime: end, closedAt: Number.isFinite(end) ? end + 1 : null };
}

// The math analysis itself must belong to the requested coin / timeframe and its candle must last exactly one
// `tf` candle (a 15m and a 1h candle can share the same open time, so the open time alone never identifies a
// candle). Returns the reasons it does not (empty = valid). Older entries without symbol / tf are accepted.
export function mathIdentityIssues(math, symbol, tf) {
  if (!math) return [];
  const ms = BIND_TF_MS[tf];
  const out = [];
  if (math.symbol !== undefined && math.symbol !== symbol) out.push(`matematiksel analiz farklı coine ait: ${math.symbol}, seçili ${symbol}`);
  if (math.tf !== undefined && math.tf !== tf) out.push(`matematiksel analiz farklı zaman dilimine ait: ${math.tf}, seçili ${tf}`);
  if (math.data?.interval !== undefined && math.data.interval !== null && math.data.interval !== tf) out.push(`matematiksel analizin Binance verisi ${math.data.interval} mumları, seçili ${tf}`);
  if (!Number.isFinite(math.openTime)) out.push("matematiksel analizde mum açılış zamanı yok");
  else if (ms && Number.isFinite(math.closeTime) && math.closeTime !== math.openTime + ms - 1) out.push(`matematiksel analizin mum süresi ${tf} değil`);
  return out;
}

export function bindVision(math, vision, symbol, tf, now = Date.now()) {
  const ms = BIND_TF_MS[tf];
  const expected = ms ? Math.floor(now / ms) * ms - ms : null;
  const base = { symbol, tf, expectedOpenTime: expected, math: math ? candleTimes(math.openTime, math.closeTime, tf) : null, vision: null, reasons: [] };
  const out = (status, extra = {}) => ({ ...base, ...extra, status, label: BINDING_TR[status], matched: status === "MATCHED" });
  if (!vision || !vision.ok) return out("NONE", { reasons: ["Bu coin / zaman dilimi için görsel AI analizi yapılmadı"] });
  const vt = candleTimes(vision.candleOpenTime, vision.candleCloseTime, tf);
  const reasons = [];
  if (vision.symbol !== symbol) reasons.push(vision.symbol ? `coin farklı: görsel AI ${vision.symbol}, seçili ${symbol}` : "görsel AI sonucunda coin bilgisi yok");
  if (vision.tf !== tf) reasons.push(vision.tf ? `zaman dilimi farklı: görsel AI ${vision.tf}, seçili ${tf}` : "görsel AI sonucunda zaman dilimi bilgisi yok");
  if (vision.data?.interval && vision.data.interval !== tf) reasons.push(`görsel AI görüntüsü ${vision.data.interval} mumlarından çizilmiş, seçili ${tf}`);
  if (!Number.isFinite(vision.candleOpenTime) || !Number.isFinite(vision.candleCloseTime)) reasons.push("görsel AI sonucunda mum açılış / kapanış zamanı yok");
  else if (ms && vision.candleCloseTime !== vision.candleOpenTime + ms - 1) reasons.push(`mum süresi ${tf} değil`);
  if (!(vision.schema >= VISION_SCHEMA)) reasons.push("sonuç eski bir sürüm tarafından yazılmış; doğrulanamaz");
  // The math side must be the analysis of this very coin / timeframe as well.
  reasons.push(...mathIdentityIssues(math, symbol, tf));
  if (reasons.length) return out("UNBOUND", { vision: vt, reasons });
  if (!math) return out("CANDLE", { vision: vt, reasons: ["matematiksel analiz yok; görsel AI sonucu bir mumla eşleştirilemedi"] });
  if (vision.candleOpenTime !== math.openTime || vision.candleCloseTime !== math.closeTime) {
    return out("CANDLE", {
      vision: vt,
      relation: vision.candleOpenTime < math.openTime ? "older" : "newer",
      reasons: [`farklı mumlar: matematik ${isoMin(math.closeTime + 1)} kapanışlı, görsel AI ${isoMin(vision.candleCloseTime + 1)} kapanışlı mumu analiz etti`],
    });
  }
  if (math.openTime !== expected) return out("STALE", { vision: vt, reasons: [`aynı mum, ancak en son kapanan mum ${isoMin(expected + ms)} kapanışlı; sonuç eski`] });
  return out("MATCHED", { vision: vt, reasons: [] });
}

// Trade signal shown for one coin / timeframe. The math engine proposes; this gate only ever turns its LONG / SHORT
// into BEKLE, never the other way round, and never touches another coin / timeframe. A LONG / SHORT is shown only
// when the math engine and the Vision AI analysed the same coin, timeframe and newest closed candle, the Vision AI
// read the same data as Binance, both engines agree and risk / reward is at least DECISION_RULES.minRR.
//   NO_DATA     VERİ YOK                  no valid math analysis of this chart
//   MISMATCH    UYUŞMAZLIK                coin, timeframe or candle close time differ, or not verifiable
//   INCOMPLETE  EKSİK VERİ                the analysis lacks the closed candle, its OHLCV, the close or the trade levels
//   STALE       ESKİ VERİ                 the math analysis is not on the newest closed candle / old Binance data
//   RR          RİSK/ÖDÜL YETERSİZ        risk / reward below DECISION_RULES.minRR (1.5)
//   UNVERIFIED  GÖRSEL AI DOĞRULAMASI YOK no Vision AI result for this very candle → not cross-checked
//   DATA        VERİ UYUŞMAZLIĞI          the Vision AI read other data than Binance, or the check is missing
//   DISAGREE    MOTORLAR UYUŞMUYOR        same candle, but the two engines disagree (decision or opposite trend)
//   (INCOMPLETE also covers an analysis — math or Vision AI — made before its candle closed)
//   MATCHED     EŞLEŞTİ                   same coin, timeframe and newest closed candle; both engines agree
//   NONE        ANALİZ YOK                kept for older stored notes only; the gate no longer returns it
// `binding` = bindVision(math, vision, symbol, tf, now); `dataStatus` = visionDataCheck(...).status;
// `vision` = the parsed Vision AI result the binding was made with.
export const GATE_TR = {
  NONE: "ANALİZ YOK",
  MATCHED: "EŞLEŞTİ",
  MISMATCH: "UYUŞMAZLIK",
  DATA: "VERİ UYUŞMAZLIĞI",
  STALE: "ESKİ VERİ",
  NO_DATA: "VERİ YOK",
  INCOMPLETE: "EKSİK VERİ",
  RR: "RİSK/ÖDÜL YETERSİZ",
  UNVERIFIED: "GÖRSEL AI DOĞRULAMASI YOK",
  DISAGREE: "MOTORLAR UYUŞMUYOR",
};
export const GATE_HOLD = new Set(["MISMATCH", "DATA", "STALE", "NO_DATA", "INCOMPLETE", "RR", "UNVERIFIED", "DISAGREE"]);
export const GATE_RULE =
  "İşlem sinyali yalnızca matematiksel motor ve görsel AI aynı coin, zaman dilimi ve en son kapanan mumda aynı kararı verdiğinde gösterilir. Motorlar uyuşmuyorsa, risk/ödül 1.5'in altındaysa, veri eski, eksik ya da zaman damgası uyuşmuyorsa sinyal BEKLE olur. Otomatik işlem kapalıdır; emir gönderilmez.";
// Binance data older than one candle plus this margin is ESKİ VERİ.
export const FETCH_MAX_AGE_MS = 5 * 60_000;
export function signalGate(math, binding, symbol, tf, { dataStatus = null, now = Date.now(), vision = null } = {}) {
  const ms = BIND_TF_MS[tf];
  const mathAction = math?.decision?.action ?? null;
  const trade = mathAction === "LONG" || mathAction === "SHORT";
  const ident = mathIdentityIssues(math, symbol, tf);
  const expected = ms ? Math.floor(now / ms) * ms - ms : null;
  const lv = math?.decision?.levels ?? null;
  const rr = math?.decision?.scores?.riskReward;
  const fetchedAt = math?.data?.fetchedAt;
  let status;
  let reasons = [];
  const incomplete = [];
  if (math && mathAction) {
    if (!Number.isFinite(math.closeTime)) incomplete.push("analiz edilen mumun kapanış zamanı yok");
    else if (math.closeTime >= now) incomplete.push("analiz edilen mum henüz kapanmadı");
    if (math.data && math.data.closedOnly === false) incomplete.push("analizde oluşmakta olan mum var");
    if (!Number.isFinite(math.close)) incomplete.push("kapanış fiyatı yok");
    // PR #21: the OHLCV of the analysed candle is what the Vision AI result is checked against; without it a LONG /
    // SHORT cannot be verified.
    const oc = math.candle;
    if (trade && !(oc && ["open", "high", "low", "close"].every((f) => Number.isFinite(oc[f])))) incomplete.push("analiz edilen mumun OHLCV verisi yok");
    // An analysis made before its candle closed is never confirmed.
    if (Number.isFinite(math.checkedAt) && Number.isFinite(math.closeTime) && math.checkedAt <= math.closeTime) incomplete.push("matematiksel analiz mum kapanmadan yapılmış; onaylanmaz");
    if (trade && !(lv && [lv.sl, lv.tp1, lv.tp2, lv.tp3].every(Number.isFinite))) incomplete.push("stop / hedef seviyeleri eksik");
  }
  if (!math || !mathAction || !ms) {
    status = "NO_DATA";
    reasons = [`${symbol} ${tf} için geçerli matematiksel analiz yok`];
  } else if (ident.length) {
    status = "MISMATCH";
    reasons = ident;
  } else if (incomplete.length) {
    status = "INCOMPLETE";
    reasons = incomplete;
  } else if (math.openTime !== expected || binding?.status === "STALE") {
    status = "STALE";
    const lag = Math.max(0, Math.round((expected - math.openTime) / ms));
    reasons = [`matematiksel analiz en son kapanan ${tf} mumunda değil (${lag} mum geride)`];
  } else if (Number.isFinite(fetchedAt) && now - fetchedAt > ms + FETCH_MAX_AGE_MS) {
    status = "STALE";
    reasons = [`Binance verisi ${Math.round((now - fetchedAt) / 60_000)} dk önce alındı`];
  } else if (trade && !(Number.isFinite(rr) && rr >= DECISION_RULES.minRR)) {
    status = "RR";
    reasons = [`risk/ödül ${Number.isFinite(rr) ? rr : "—"} < ${DECISION_RULES.minRR}`];
  } else if (binding?.status === "CANDLE" || binding?.status === "UNBOUND") {
    status = "MISMATCH";
    reasons = binding.reasons?.length ? binding.reasons : ["görsel AI ile matematiksel analiz eşleştirilemedi"];
  } else if (binding?.status !== "MATCHED") {
    status = "UNVERIFIED";
    reasons = [`${symbol} ${tf} en son kapanan mum için görsel AI analizi yok; iki motor karşılaştırılmadan işlem sinyali verilmez`];
  } else if (dataStatus !== "CURRENT") {
    status = "DATA";
    reasons = [dataStatus === "MISMATCH" ? "görsel AI'nin okuduğu veri Binance verisiyle uyuşmuyor" : "görsel AI veri kontrolü yapılmadı (eksik veri)"];
  } else if (!vision?.ok || vision.symbol !== symbol || vision.tf !== tf || vision.candleOpenTime !== math.openTime || vision.candleCloseTime !== math.closeTime) {
    status = "UNVERIFIED";
    reasons = ["görsel AI kararı bu mumun matematiksel analiziyle karşılaştırılamadı"];
  } else if (!(Number.isFinite(vision.at) && vision.at > vision.candleCloseTime && vision.at <= now)) {
    status = "INCOMPLETE";
    reasons = [Number.isFinite(vision.at) ? "görsel AI analizi mum kapanmadan yapılmış (ya da zamanı geçersiz); onaylanmaz" : "görsel AI çalıştırma zamanı yok; mum kapanışından sonra yapıldığı doğrulanamadı"];
  } else {
    const ag = engineAgreement(math, vision);
    status = ag.agree ? "MATCHED" : "DISAGREE";
    reasons = ag.agree ? [] : ag.reasons;
  }
  const hold = GATE_HOLD.has(status);
  // Engine state: compared only on the same coin, timeframe, newest closed candle and verified data. RR does not
  // prevent the comparison (the engines may agree while risk / reward still holds the signal).
  let engine = "UNVERIFIED";
  let engineReasons = reasons;
  if (status === "MATCHED") engine = "AGREE";
  else if (status === "DISAGREE") engine = "DISAGREE";
  else if (status === "RR" && binding?.status === "MATCHED" && dataStatus === "CURRENT" && vision?.ok && vision.symbol === symbol && vision.tf === tf && vision.candleOpenTime === math.openTime && vision.candleCloseTime === math.closeTime && Number.isFinite(vision.at) && vision.at > vision.candleCloseTime && vision.at <= now) {
    const ag = engineAgreement(math, vision);
    engine = ag.agree ? "AGREE" : "DISAGREE";
    engineReasons = ag.reasons;
  }
  return {
    symbol,
    tf,
    action: hold || !trade ? "BEKLE" : mathAction,
    mathAction,
    visionAction: vision?.ok ? vision.bias ?? null : null,
    held: hold && trade,
    status,
    label: GATE_TR[status],
    reasons,
    engine: { status: engine, label: ENGINE_STATE_TR[engine], reasons: engine === "AGREE" ? [] : engineReasons },
    candleOpenTime: math?.openTime ?? null,
    candleCloseTime: math?.closeTime ?? null,
    // Close moments in UTC (math and Vision AI) for the panel's candle-close comparison.
    mathClosedAtUtc: Number.isFinite(math?.closeTime) ? new Date(math.closeTime + 1).toISOString() : null,
    visionClosedAtUtc: vision?.ok && Number.isFinite(vision.candleCloseTime) ? new Date(vision.candleCloseTime + 1).toISOString() : null,
    rule: GATE_RULE,
  };
}

function firstJson(text) {
  if (typeof text !== "string") return null;
  const t = text.replace(/```(?:json)?/gi, "").trim();
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(t.slice(a, b + 1));
  } catch {
    return null;
  }
}

const num = (x) => (typeof x === "number" ? x : typeof x === "string" ? Number(x.replace(",", ".")) : NaN);

// Returns { ok, trend, bias, confidence, patterns, support, resistance, longZone, shortZone, summary, readClose,
// lastCandle, volume, fieldIssues, dropped }.
// Prices outside the drawn range (±10 %) are dropped; unknown pattern names are dropped.
export function parseVisionResponse(text, range) {
  const j = typeof text === "object" && text !== null ? text : firstJson(text);
  if (!j || typeof j !== "object") return { ok: false, error: "Görsel AI yanıtı okunamadı (JSON yok)" };
  const lo = range ? range.min - (range.max - range.min) * 0.1 : -Infinity;
  const hi = range ? range.max + (range.max - range.min) * 0.1 : Infinity;
  let dropped = 0;
  const price = (x) => {
    const v = num(x);
    if (!Number.isFinite(v) || v <= 0 || v < lo || v > hi) {
      dropped++;
      return null;
    }
    return v;
  };
  const prices = (list) => (Array.isArray(list) ? list.slice(0, 6).map(price).filter((v) => v !== null) : []);
  const zone = (z) => {
    if (!z || typeof z !== "object") return null;
    const a = price(z.from);
    const b = price(z.to);
    return a !== null && b !== null ? { from: Math.min(a, b), to: Math.max(a, b) } : null;
  };
  const trend = String(j.trend ?? "").toUpperCase();
  const bias = String(j.bias ?? "").toUpperCase();
  const patterns = (Array.isArray(j.patterns) ? j.patterns : [])
    .slice(0, 10)
    .map((p) => {
      const name = String(p?.name ?? "").toUpperCase().replace(/[^A-Z_]/g, "");
      if (!VISION_PATTERNS.includes(name)) {
        dropped++;
        return null;
      }
      const d = String(p?.direction ?? "").toLowerCase();
      return { type: name, label: PATTERN_LABEL[name], dir: d in DIRS ? DIRS[d] : 0, confirmed: p?.confirmed === true };
    })
    .filter(Boolean);
  const conf = num(j.confidence);
  // Data check fields (PR #15): the close the model reads on the chart, the colour of the last candle and its
  // volume reading. Missing fields are null (never counted as dropped); a read close outside the chart is dropped.
  const readClose = j.last_close === undefined || j.last_close === null ? null : price(j.last_close);
  const lc = String(j.last_candle ?? "").toLowerCase();
  const vol = String(j.volume ?? "").toUpperCase();
  const lastCandle = lc === "green" || lc === "up" ? "UP" : lc === "red" || lc === "down" ? "DOWN" : lc === "doji" || lc === "neutral" ? "FLAT" : null;
  // Missing or invalid data-check fields are listed; the server then reports VERİ UYUŞMAZLIĞI (never current).
  const fieldIssues = [];
  const miss = (v) => v === undefined || v === null || v === "";
  if (miss(j.last_close)) fieldIssues.push({ field: "last_close", issue: "MISSING" });
  else if (readClose === null) fieldIssues.push({ field: "last_close", issue: "INVALID" });
  if (miss(j.last_candle)) fieldIssues.push({ field: "last_candle", issue: "MISSING" });
  else if (lastCandle === null) fieldIssues.push({ field: "last_candle", issue: "INVALID" });
  if (miss(j.volume)) fieldIssues.push({ field: "volume", issue: "MISSING" });
  else if (!VISION_VOLUMES.has(vol)) fieldIssues.push({ field: "volume", issue: "INVALID" });
  return {
    ok: true,
    trend: TRENDS.has(trend) ? trend : "SIDEWAYS",
    bias: BIASES.has(bias) ? bias : "BEKLE",
    confidence: Number.isFinite(conf) ? Math.round(Math.min(100, Math.max(0, conf))) : null,
    patterns,
    support: prices(j.support),
    resistance: prices(j.resistance),
    longZone: zone(j.long_zone ?? j.longZone),
    shortZone: zone(j.short_zone ?? j.shortZone),
    summary: String(j.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 600),
    readClose,
    lastCandle,
    volume: VISION_VOLUMES.has(vol) ? vol : null,
    fieldIssues,
    dropped,
  };
}

// Compares the math analysis (summarizeChart output) with a parsed vision result of the SAME candle.
// Weights: decision 40 %, trend 30 %, formations 15 %, levels 15 %. Formations are compared on verified data only
// (chart-consensus.js): a formation agrees only when the Vision AI saw it and the math engine confirmed it with
// closed candles. A part with nothing to compare (no formation / no level on either side) is left out and the
// other weights are rescaled — it never adds a free 100 %.
// When `binding` (bindVision result) is given, only MATCHED is compared. STALE (both results on an older candle),
// UNBOUND, CANDLE or NONE return a non-current result: no agreement label, no score, no verified formation.
export function compareAnalyses(math, vision, { now = Date.now(), bound = true, binding = null } = {}) {
  if (!math) return { status: "NONE", label: AGREEMENT_TR.NONE, score: null, mismatches: ["Matematiksel analiz yok"], matches: [] };
  if (!vision || !vision.ok) return { status: "NONE", label: AGREEMENT_TR.NONE, score: null, mismatches: [], matches: [] };
  if (binding && binding.status !== "MATCHED") {
    const st = binding.status === "STALE" ? "STALE" : binding.status === "NONE" ? "NONE" : "CANDLE_MISMATCH";
    const formations = classifyFormations(math, now);
    const vf = verifyVisionPatterns(formations, vision, false);
    const pa = patternAgreement(formations, vf, false);
    return {
      status: st,
      label: AGREEMENT_TR[st],
      score: null,
      matches: [],
      mismatches: binding.reasons?.length ? [...binding.reasons] : ["görsel AI sonucu güncel matematiksel analizle eşleşmiyor"],
      patternScore: null,
      patternStatus: pa.status,
      patternZero: false,
      patternNote: pa.label,
      formations: { math: formations.counts, vision: vf.counts },
      current: false,
    };
  }
  const mismatches = [];
  const matches = [];
  const action = math.decision?.action ?? "BEKLE";
  // Direction (40 %).
  let dir = 0;
  if (vision.bias === action) {
    dir = 1;
    matches.push(`Karar aynı: ${action}`);
  } else if (action === "BEKLE" || vision.bias === "BEKLE") {
    dir = 0.4;
    mismatches.push(`Karar farklı: matematik ${action}, görsel AI ${vision.bias}`);
  } else mismatches.push(`Karar ZIT: matematik ${action}, görsel AI ${vision.bias}`);
  // Trend (30 %).
  const mt = math.trend?.direction ?? "SIDEWAYS";
  let tr = 0;
  if (mt === vision.trend) {
    tr = 1;
    matches.push(`Trend aynı: ${mt}`);
  } else if (mt === "SIDEWAYS" || vision.trend === "SIDEWAYS") {
    tr = 0.4;
    mismatches.push(`Trend farklı: matematik ${mt}, görsel AI ${vision.trend}`);
  } else mismatches.push(`Trend ZIT: matematik ${mt}, görsel AI ${vision.trend}`);
  // Formations (15 %): verified with closed candles only.
  const formations = classifyFormations(math, now);
  const visionFormations = verifyVisionPatterns(formations, vision, bound);
  const pa = patternAgreement(formations, visionFormations, bound);
  const lbl = (t) => PATTERN_LABEL[t] ?? t;
  if (pa.verified.length) matches.push(`Doğrulanmış ortak formasyon: ${pa.verified.map(lbl).join(", ")}`);
  if (pa.onlyMath.length) mismatches.push(`Yalnızca matematik onayladı: ${pa.onlyMath.map(lbl).join(", ")}`);
  if (pa.unverified.length) mismatches.push(`Görsel AI gördü, kapanmış mumla doğrulanmadı: ${pa.unverified.map(lbl).join(", ")}`);
  if (pa.rejected.length) mismatches.push(`Görsel AI gördü, kapanmış mumlar reddetti: ${pa.rejected.map(lbl).join(", ")}`);
  // Levels (15 %): visual levels within 1 ATR of a math level.
  const atr = math.indicators?.atr ?? 0;
  const mathLv = [...(math.support ?? []), ...(math.resistance ?? [])].map((l) => l.price);
  const visLv = [...(vision.support ?? []), ...(vision.resistance ?? [])];
  const near = visLv.filter((v) => mathLv.some((m) => Math.abs(m - v) <= Math.max(atr, v * 0.002)));
  const lv = visLv.length ? near.length / visLv.length : mathLv.length ? 0 : null;
  if (visLv.length && near.length) matches.push(`Destek/direnç: ${near.length}/${visLv.length} görsel seviye matematik seviyelerine yakın`);
  if (visLv.length && near.length < visLv.length) mismatches.push(`${visLv.length - near.length} görsel seviye matematik seviyeleriyle örtüşmüyor`);
  const parts = [[0.4, dir], [0.3, tr], [0.15, pa.score], [0.15, lv]].filter(([, v]) => v !== null);
  const wsum = parts.reduce((a, [w]) => a + w, 0);
  const score = Math.round((100 * parts.reduce((a, [w, v]) => a + w * v, 0)) / wsum);
  const status = dir === 0 ? "MISMATCH" : score >= 70 ? "MATCH" : score >= 40 ? "PARTIAL" : "MISMATCH";
  return {
    status,
    label: AGREEMENT_TR[status],
    score,
    mismatches,
    matches,
    patternScore: pa.score === null ? null : Math.round(pa.score * 100),
    patternStatus: pa.status,
    patternZero: pa.zero,
    patternNote: pa.label,
    formations: { math: formations.counts, vision: visionFormations.counts },
  };
}
