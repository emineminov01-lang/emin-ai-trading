// EMIN AI TRADING — formation verification and math / Vision AI consensus (shared by the server, the dashboard
// and the tests). Pure functions. Analysis only: nothing here places an order.
//
//   • classifyFormations     every formation of the math analysis in exactly one group, verified with closed
//                            candles only: ONAYLI (confirmed) / ONAYSIZ (not confirmed yet) / REDDEDİLDİ (rejected)
//   • verifyVisionPatterns   every formation the Vision AI claims, checked against the math engine's closed-candle
//                            verification of the SAME coin, timeframe and candle. The model's own "confirmed" flag is
//                            never trusted: it cannot see whether a candle has closed.
//   • patternAgreement       formation agreement computed from verified formations only (null when there is
//                            nothing verified to compare, never a free 100 %)
//   • engineAgreement        do the two engines agree on the decision and the trend direction?
//
// Volume markers (VOLUME_SPIKE / VOLUME_ANOMALY) are volume readings, not formations; they are listed apart.
import { PATTERN_LABEL } from "./chart-patterns.js";

export const FORMATION_TR = { CONFIRMED: "ONAYLI", UNCONFIRMED: "ONAYSIZ", REJECTED: "REDDEDİLDİ" };

// Direction every formation type stands for (1 bullish, -1 bearish, 0 neutral).
export const FORMATION_DIR = {
  BULLISH_ENGULFING: 1,
  BEARISH_ENGULFING: -1,
  BULLISH_PIN_BAR: 1,
  BEARISH_PIN_BAR: -1,
  DOJI: 0,
  HAMMER: 1,
  SHOOTING_STAR: -1,
  DOUBLE_TOP: -1,
  DOUBLE_BOTTOM: 1,
  HEAD_AND_SHOULDERS: -1,
  INVERSE_HEAD_AND_SHOULDERS: 1,
  BREAKOUT_UP: 1,
  BREAKOUT_DOWN: -1,
  FAKE_BREAKOUT_UP: -1,
  FAKE_BREAKOUT_DOWN: 1,
  RETEST_SUPPORT: 1,
  RETEST_RESISTANCE: -1,
  TREND_REVERSAL_UP: 1,
  TREND_REVERSAL_DOWN: -1,
};

const isVolumeMarker = (t) => typeof t === "string" && t.startsWith("VOLUME_");
const item = (p, cls, reason) => ({ type: p.type, label: p.label ?? PATTERN_LABEL[p.type] ?? p.type, dir: p.dir ?? 0, status: p.status ?? null, class: cls, classLabel: FORMATION_TR[cls], reason, time: p.time ?? null, level: p.level ?? null });

// `math` = summarizeChart entry (patterns carry `time` = close time of their candle). Only closed candles count:
// a formation is ONAYLI only when the engine confirmed it AND its candle closed at or before the analysed candle
// AND before `now`. A formation on a candle that has not closed (or later than the analysed one) is REDDEDİLDİ.
export function classifyFormations(math, now = Date.now()) {
  const out = { confirmed: [], unconfirmed: [], rejected: [], volume: [], closedOnly: true, issues: [] };
  if (!math) return { ...out, closedOnly: false, issues: ["matematiksel analiz yok"], counts: { confirmed: 0, unconfirmed: 0, rejected: 0 } };
  const analysedClosed = Number.isFinite(math.closeTime) && math.closeTime < now;
  if (!analysedClosed) {
    out.closedOnly = false;
    out.issues.push(Number.isFinite(math.closeTime) ? "analiz edilen mum henüz kapanmadı" : "analiz edilen mumun kapanış zamanı yok");
  }
  for (const p of math.patterns ?? []) {
    if (!p || !p.type) continue;
    if (isVolumeMarker(p.type)) {
      out.volume.push(item(p, p.status === "CONFIRMED" ? "CONFIRMED" : "UNCONFIRMED", "hacim okuması (formasyon değil)"));
      continue;
    }
    const t = p.time;
    if (Number.isFinite(t) && (t >= now || (Number.isFinite(math.closeTime) && t > math.closeTime))) {
      out.rejected.push(item(p, "REJECTED", "kapanmamış mum üzerinde: kapanmış mumla doğrulanamaz"));
      out.closedOnly = false;
      continue;
    }
    if (p.status === "FAILED") out.rejected.push(item(p, "REJECTED", p.detail || "kapanmış mumlar formasyonu onaylamadı"));
    else if (p.status === "CONFIRMED") {
      if (!Number.isFinite(t)) out.unconfirmed.push(item(p, "UNCONFIRMED", "mum zamanı yok: kapanmış mumla doğrulanamadı"));
      else if (!analysedClosed) out.unconfirmed.push(item(p, "UNCONFIRMED", "analiz edilen mum kapanmadı: onay geçerli değil"));
      else out.confirmed.push(item(p, "CONFIRMED", p.detail || "kapanmış mumla onaylandı"));
    } else out.unconfirmed.push(item(p, "UNCONFIRMED", p.detail || "sonraki mum kapanışıyla onay bekleniyor"));
  }
  return { ...out, counts: { confirmed: out.confirmed.length, unconfirmed: out.unconfirmed.length, rejected: out.rejected.length } };
}

// Vision AI formations against the math verification. `bound` = the Vision AI result belongs to the same coin,
// timeframe and candle as `math` (bindVision MATCHED or STALE). Otherwise nothing can be verified.
export function verifyVisionPatterns(formations, vision, bound = true) {
  const res = { confirmed: [], unconfirmed: [], rejected: [] };
  const list = vision?.ok ? vision.patterns ?? [] : [];
  const byType = (arr) => new Map((arr ?? []).map((p) => [p.type, p]));
  const mc = byType(formations?.confirmed);
  const mu = byType(formations?.unconfirmed);
  const mr = byType(formations?.rejected);
  for (const p of list) {
    if (!p?.type || isVolumeMarker(p.type)) continue;
    const base = { type: p.type, label: p.label ?? PATTERN_LABEL[p.type] ?? p.type, dir: p.dir ?? 0, visionClaimedConfirmed: p.confirmed === true };
    const put = (cls, reason) => res[cls === "CONFIRMED" ? "confirmed" : cls === "REJECTED" ? "rejected" : "unconfirmed"].push({ ...base, class: cls, classLabel: FORMATION_TR[cls], reason });
    const inherent = FORMATION_DIR[p.type];
    if (!bound) put("UNCONFIRMED", "görsel AI sonucu bu mumun matematiksel analiziyle eşleşmiyor: doğrulanamaz");
    else if (inherent !== undefined && inherent !== 0 && p.dir !== 0 && p.dir !== inherent) put("REJECTED", "görsel AI'nin verdiği yön formasyonun kendi yönüyle çelişiyor");
    else if (mc.has(p.type)) {
      const m = mc.get(p.type);
      if (p.dir && m.dir && p.dir !== m.dir) put("REJECTED", "matematik aynı formasyonu ters yönde onayladı");
      else put("CONFIRMED", "matematiksel motor kapanmış mumlarla onayladı");
    } else if (mr.has(p.type)) put("REJECTED", `kapanmış mumlar reddetti: ${mr.get(p.type).reason}`);
    else if (mu.has(p.type)) put("UNCONFIRMED", "matematiksel motor gördü, henüz kapanmış mumla onaylanmadı");
    else put("UNCONFIRMED", p.confirmed === true ? "yalnızca görsel AI gördü; 'onaylı' demesi kapanmış mum verisiyle doğrulanmadı" : "yalnızca görsel AI gördü; doğrulanmadı");
  }
  return { ...res, counts: { confirmed: res.confirmed.length, unconfirmed: res.unconfirmed.length, rejected: res.rejected.length } };
}

// Formation agreement from verified data only:
//   score = formations the Vision AI saw AND the math engine confirmed with closed candles
//           / (math-confirmed directional formations ∪ every formation the Vision AI claimed)
// A claim the closed candles rejected or could not verify lowers the score; nothing verified → null.
export function patternAgreement(formations, visionCheck) {
  const mathTypes = new Set((formations?.confirmed ?? []).filter((p) => p.dir).map((p) => p.type));
  const claimed = [...(visionCheck?.confirmed ?? []), ...(visionCheck?.unconfirmed ?? []), ...(visionCheck?.rejected ?? [])].map((p) => p.type);
  const verified = (visionCheck?.confirmed ?? []).map((p) => p.type);
  const union = new Set([...mathTypes, ...claimed]);
  const onlyMath = [...mathTypes].filter((t) => !claimed.includes(t));
  if (!union.size) return { score: null, verified: [], onlyMath: [], unverified: [], rejected: [], label: "karşılaştırılacak doğrulanmış formasyon yok" };
  const score = verified.length / union.size;
  return {
    score: Number(score.toFixed(3)),
    verified,
    onlyMath,
    unverified: (visionCheck?.unconfirmed ?? []).map((p) => p.type),
    rejected: (visionCheck?.rejected ?? []).map((p) => p.type),
    label: `${verified.length}/${union.size} formasyon kapanmış mumlarla doğrulanarak iki motorda ortak`,
  };
}

// Do the math engine and the Vision AI agree? Same decision, and the trends are not opposite (UP vs DOWN).
export function engineAgreement(math, vision) {
  const action = math?.decision?.action ?? null;
  if (!action || !vision?.ok) return { agree: false, reasons: ["karşılaştırılacak iki sonuç yok"] };
  const reasons = [];
  if (vision.bias !== action) reasons.push(`karar farklı: matematik ${action}, görsel AI ${vision.bias}`);
  const mt = math.trend?.direction ?? null;
  if ((mt === "UP" && vision.trend === "DOWN") || (mt === "DOWN" && vision.trend === "UP")) reasons.push(`trend ZIT: matematik ${mt}, görsel AI ${vision.trend}`);
  return { agree: reasons.length === 0, reasons };
}
