// EMIN AI TRADING — reliability layer of the chart AI (shared by the server, the dashboard and the tests).
// Pure functions. Analysis only: nothing here places an order and nothing here changes a decision.
//
//   • volumeReport       real Binance volume of the closed candle against the 20 candles before it; breakout /
//                        retest volume confirmation
//   • trendAlignment     15m and 1h trend of the same coin; TREND FARKLI when they disagree (information only)
//   • tfCheck            validation of one timeframe's analysis on its own (coin, timeframe, candle length, freshness)
//   • decisionChecklist  the seven LONG/SHORT conditions (trend, confirmed pattern, momentum, volume, support /
//                        resistance distance, risk/reward, higher timeframe) for the math engine's candidate
//   • visionDataCheck    Vision AI read the same newest closed candle and the same close as Binance?
//                        → GÜNCEL / ESKİ VERİ / VERİ UYUŞMAZLIĞI
//   • disagreementReport why the math engine and the Vision AI differ (decision, trend, patterns, levels, volume,
//                        stale data)
//
// The math engine (chart-patterns.js decide) stays the only decision maker. The higher-timeframe check only
// lowers a separate, clearly labelled "adjusted" estimate score; the decision itself is never changed here.
// The Vision AI never produces a LONG / SHORT; when it disagrees on the same candle, the trade signal shown
// (chart-vision.js signalGate) is BEKLE while the math decision and its tracked record stay unchanged.
import { TIMEFRAMES, fmtPrice } from "./engine.js";
import { DECISION_RULES, PATTERN_LABEL, REVERSAL_TYPES, SCORE_NOTE, STATUS_TR, TREND_TR, VOLUME_TR } from "./chart-patterns.js";

export const VOLUME_AVG_BARS = 20;
// Same threshold the math engine uses to confirm a breakout (chart-patterns.js breakoutPatterns).
export const BREAKOUT_VOLUME_MIN = 1.2;
// A retest bounce candle is volume-confirmed at or above the 20-candle average.
export const RETEST_VOLUME_MIN = 1.0;
// Model-read close vs Binance close: more than 0.3 % apart = data mismatch.
export const CLOSE_TOLERANCE = 0.003;
// Candle body below 0.1 % of the close: its colour is hard to read in the chart image (named as the cause when the
// Vision AI misreads it; the check itself is never relaxed).
export const SMALL_BODY_PCT = 0.001;
// Fields of the newest candle as drawn in the image, compared with the Binance candle.
export const OHLCV_FIELDS = ["open", "high", "low", "close", "volume"];
// Higher timeframe of each analysed timeframe (1h is the highest analysed timeframe).
export const HIGHER_TF = { "15m": "1h" };
// Fixed a-priori weights of the adjusted estimate score (not fitted to any test result):
// higher timeframe supports → unchanged, sideways / unknown → ×0.85, against → ×0.6.
export const MTF_FACTOR = { SUPPORT: 1, NEUTRAL: 0.85, UNKNOWN: 0.85, AGAINST: 0.6, NA: 1 };

export const DATA_STATUS = { CURRENT: "GÜNCEL", STALE: "ESKİ VERİ", MISMATCH: "VERİ UYUŞMAZLIĞI", NONE: "ANALİZ YOK" };
export const VISION_VOLUME_TR = { HIGH: "YÜKSEK", NORMAL: "NORMAL", LOW: "DÜŞÜK" };

const round = (x, d = 4) => (Number.isFinite(x) ? Number(x.toFixed(d)) : null);
const sign = (x) => (x > 0 ? 1 : x < 0 ? -1 : 0);
const dirOf = (cand) => (cand === "LONG" ? 1 : cand === "SHORT" ? -1 : 0);
const trendOfDir = (d) => (d === 1 ? "UP" : d === -1 ? "DOWN" : "SIDEWAYS");
const fmtVol = (v) => (Number.isFinite(v) ? (v >= 1000 ? Math.round(v).toLocaleString("en-US") : v.toPrecision(4)) : "—");

// Newest closed candle's open time at `now` (Binance candles are UTC-aligned).
export const expectedOpen = (tf, now = Date.now()) => {
  const ms = TIMEFRAMES[tf];
  return Math.floor(now / ms) * ms - ms;
};

// ---------------------------------------------------------------------------
// Volume (real Binance base-asset volume of closed candles)
// ---------------------------------------------------------------------------

// Average volume of the VOLUME_AVG_BARS candles before candle i (candle i itself excluded, like the engine).
export function volumeAverage(candles, i, bars = VOLUME_AVG_BARS) {
  if (!Array.isArray(candles) || i < bars || i >= candles.length) return null;
  let s = 0;
  for (let k = i - bars; k < i; k++) s += candles[k].volume;
  return s / bars;
}
const volRatioAt = (candles, i) => {
  const avg = volumeAverage(candles, i);
  return avg > 0 ? candles[i].volume / avg : null;
};

// Volume of the analysed (closed) candle i, breakout / retest confirmation and the explanation that goes next
// to the decision. `a` is the analysis of candle i (analyzeAt).
export function volumeReport(candles, i, a) {
  const avg = volumeAverage(candles, i);
  const cur = candles?.[i]?.volume ?? null;
  const ratio = avg > 0 && Number.isFinite(cur) ? cur / avg : null;
  const state = a?.indicators?.volume?.state ?? (ratio === null ? "NORMAL" : ratio >= 3 ? "ANOMALY" : ratio >= 1.5 ? "SPIKE" : ratio < 0.6 ? "WEAK" : "NORMAL");
  const cand = a?.decision?.candidate ?? null;
  const d = dirOf(cand);
  const c = candles?.[i];
  const candleDir = c ? sign(c.close - c.open) : 0;
  const atr = a?.indicators?.atr ?? 0;
  const lines = [`Son ${VOLUME_AVG_BARS} mum ortalama hacmi ${fmtVol(avg)}, kapanan mumun hacmi ${fmtVol(cur)} → ${ratio === null ? "—" : ratio.toFixed(2)}× (${VOLUME_TR[state] ?? state})`];
  if (state === "SPIKE" || state === "ANOMALY") lines.push(`Hacim artışı: ortalamanın ${ratio.toFixed(2)} katı${state === "ANOMALY" ? " (anomali)" : ""}`);
  if (state === "WEAK") lines.push("Hacim zayıf: hareket düşük katılımla oluştu, tek başına güvenilir değil");
  if (ratio !== null && d) {
    if (candleDir === d && ratio >= 1) lines.push(`Kapanan mum ${cand} yönünde ve ortalama üstü hacimli: hacim ${cand} yönünü destekliyor`);
    else if (candleDir === -d && ratio >= 1) lines.push(`Ortalama üstü hacimli mum ${cand} yönüne TERS kapandı`);
    else lines.push(`Hacim ${cand} yönünü desteklemiyor (mum yönü ${candleDir === d ? "aynı ama hacim ortalamanın altında" : candleDir === 0 ? "nötr" : "ters"})`);
  }
  const breakouts = [];
  for (const p of a?.patterns ?? []) {
    if (p.type === "BREAKOUT_UP" || p.type === "BREAKOUT_DOWN") {
      const r = volRatioAt(candles, p.index);
      const ok = r !== null && r >= BREAKOUT_VOLUME_MIN;
      breakouts.push({ type: p.type, label: PATTERN_LABEL[p.type], index: p.index, time: candles[p.index]?.closeTime ?? null, ratio: round(r, 3), min: BREAKOUT_VOLUME_MIN, confirmed: ok });
      lines.push(`${PATTERN_LABEL[p.type]}: kırılım mumu hacmi ${r === null ? "—" : r.toFixed(2)}× → ${ok ? "hacim onayı VAR" : `hacim onayı YOK (en az ${BREAKOUT_VOLUME_MIN}× gerekir)`}`);
    } else if ((p.type === "RETEST_SUPPORT" || p.type === "RETEST_RESISTANCE") && Number.isFinite(p.level)) {
      const up = p.type === "RETEST_SUPPORT";
      // The original breakout candle of the retested level (within the engine's breakout window).
      let bt = null;
      for (let t = i; t >= Math.max(1, i - 12); t--) {
        const crossed = up ? candles[t - 1].close <= p.level && candles[t].close > p.level + 0.1 * atr : candles[t - 1].close >= p.level && candles[t].close < p.level - 0.1 * atr;
        if (crossed) {
          bt = t;
          break;
        }
      }
      const br = bt === null ? null : volRatioAt(candles, bt);
      const rr = volRatioAt(candles, i);
      const ok = rr !== null && rr >= RETEST_VOLUME_MIN;
      breakouts.push({ type: p.type, label: PATTERN_LABEL[p.type], index: i, time: candles[i]?.closeTime ?? null, ratio: round(rr, 3), breakoutRatio: round(br, 3), breakoutConfirmed: br !== null && br >= BREAKOUT_VOLUME_MIN, min: RETEST_VOLUME_MIN, confirmed: ok });
      lines.push(`${PATTERN_LABEL[p.type]}: ilk kırılım hacmi ${br === null ? "—" : br.toFixed(2) + "×"}${br !== null ? (br >= BREAKOUT_VOLUME_MIN ? " (onaylı)" : " (zayıf)") : ""}, retest mumu ${rr === null ? "—" : rr.toFixed(2)}× → ${ok ? "dönüş hacimle destekleniyor" : "dönüş mumu hacimsiz"}`);
    }
  }
  const volScore = a?.decision?.scores?.volume ?? null;
  const confirmed = Number.isFinite(volScore) && volScore >= DECISION_RULES.minVolume * 100;
  if (!confirmed && cand) lines.push(`Karar gerekçesi: ${cand} için hacim onayı yok (hacim skoru ${volScore ?? "—"}/100 < ${DECISION_RULES.minVolume * 100}) — matematiksel motor bu yüzden ${a?.decision?.action === "BEKLE" ? "BEKLE dedi" : "işlemi zayıf sayar"}`);
  return { avg20: round(avg, 6), current: round(cur, 6), ratio: round(ratio, 3), state, label: VOLUME_TR[state] ?? state, candleDir, candidate: cand, confirmed, volumeScore: volScore, breakouts, lines };
}

// ---------------------------------------------------------------------------
// 15m / 1h trend alignment
// ---------------------------------------------------------------------------

// Trend directions (UP / DOWN / SIDEWAYS) of the 15m and 1h analysis of one coin.
export function trendAlignment(t15, t1h) {
  if (!t15 || !t1h) return { status: "UNKNOWN", label: "VERİ YOK", t15: t15 ?? null, t1h: t1h ?? null };
  if (t15 === t1h) return { status: "ALIGNED", label: `UYUMLU (${TREND_TR[t15] ?? t15})`, t15, t1h, direction: t15 };
  if (t15 === "SIDEWAYS" || t1h === "SIDEWAYS") return { status: "NEUTRAL", label: "KISMİ — bir zaman dilimi yatay", t15, t1h };
  // Not a data error: 15m and 1h are separate analyses and their trends may legitimately differ.
  return { status: "CONFLICT", label: "TREND FARKLI (15m / 1h)", t15, t1h };
}

// Does the higher timeframe support the candidate direction of `tf`?
export function higherTfCheck(tf, candidate, higherTrend) {
  const htf = HIGHER_TF[tf] ?? null;
  if (!htf) return { status: "NA", label: "üst zaman dilimi yok (1h analiz edilen en üst zaman dilimi)", factor: MTF_FACTOR.NA, htf: null };
  if (!higherTrend) return { status: "UNKNOWN", label: `${htf} trendi bilinmiyor`, factor: MTF_FACTOR.UNKNOWN, htf };
  const want = trendOfDir(dirOf(candidate));
  if (higherTrend === want) return { status: "SUPPORT", label: `${htf} trendi ${TREND_TR[higherTrend]}: ${candidate} yönünü destekliyor`, factor: MTF_FACTOR.SUPPORT, htf, trend: higherTrend };
  if (higherTrend === "SIDEWAYS") return { status: "NEUTRAL", label: `${htf} trendi YATAY: üst zaman dilimi onayı yok`, factor: MTF_FACTOR.NEUTRAL, htf, trend: higherTrend };
  return { status: "AGAINST", label: `${htf} trendi ${TREND_TR[higherTrend]}: ${candidate} yönüne TERS`, factor: MTF_FACTOR.AGAINST, htf, trend: higherTrend };
}

// Validation of ONE timeframe's math entry on its own: it must be the analysis of `expectTf` (and of `symbol` when
// given), its candle must last exactly one `expectTf` candle and it must be on the newest closed candle at `now`.
//   CURRENT  valid and on the newest closed candle
//   STALE    valid, but an older candle (ESKİ VERİ)
//   INVALID  another coin / timeframe, or a candle of the wrong length → never used
//   MISSING  no analysis (e.g. the Binance request of that timeframe failed)
// A problem of one timeframe is reported for that timeframe only; it never changes the other one.
export const TF_CHECK_TR = { CURRENT: "GÜNCEL", STALE: "ESKİ VERİ", INVALID: "GEÇERSİZ", MISSING: "VERİ YOK" };
export function tfCheck(m, expectTf, symbol = null, now = Date.now()) {
  const ms = TIMEFRAMES[expectTf];
  const out = (status, reason = null) => ({ tf: expectTf, status, label: TF_CHECK_TR[status], ok: status === "CURRENT", usable: status === "CURRENT", reason, openTime: m?.openTime ?? null, closeTime: m?.closeTime ?? null });
  if (!m || !m.trend) return out("MISSING", `${expectTf} analizi yok`);
  if (m.tf !== undefined && m.tf !== expectTf) return out("INVALID", `${expectTf} yerine ${m.tf} analizi verildi`);
  if (symbol && m.symbol !== undefined && m.symbol !== symbol) return out("INVALID", `${symbol} yerine ${m.symbol} analizi verildi`);
  if (m.data?.interval !== undefined && m.data.interval !== null && m.data.interval !== expectTf) return out("INVALID", `${expectTf} analizi ${m.data.interval} mumlarıyla yapılmış`);
  if (!Number.isFinite(m.openTime) || (ms && m.openTime % ms !== 0)) return out("INVALID", `${expectTf} mum açılış zamanı geçersiz`);
  if (ms && Number.isFinite(m.closeTime) && m.closeTime !== m.openTime + ms - 1) return out("INVALID", `${expectTf} mum süresi hatalı`);
  if (m.openTime !== expectedOpen(expectTf, now)) return out("STALE", `${expectTf} analizi en son kapanan mumda değil`);
  return out("CURRENT");
}

// 15m / 1h report of one coin for timeframe `tf`. m15 / m1h are math entries (summarizeChart + openTime).
// Each timeframe is validated separately (tfCheck); only a current, valid analysis of the other timeframe is
// used for the trend comparison. The comparison is information only: it never changes the decision and never
// marks the data of `tf` as wrong.
export function mtfReport(tf, m15, m1h, now = Date.now(), symbol = null) {
  const sym = symbol ?? (tf === "15m" ? m15?.symbol : m1h?.symbol) ?? null;
  const c15 = tfCheck(m15, "15m", sym, now);
  const c1h = tfCheck(m1h, "1h", sym, now);
  const stale = [];
  if (c15.status === "STALE") stale.push("15m");
  if (c1h.status === "STALE") stale.push("1h");
  const invalid = [c15, c1h].filter((c) => c.status === "INVALID").map((c) => c.tf);
  const ok15 = c15.status === "CURRENT" || c15.status === "STALE";
  const ok1h = c1h.status === "CURRENT" || c1h.status === "STALE";
  const t15 = ok15 ? m15.trend.direction ?? null : null;
  const t1h = ok1h ? m1h.trend.direction ?? null : null;
  const own = tf === "15m" ? m15 : m1h;
  const ownCheck = tf === "15m" ? c15 : c1h;
  const otherCheck = tf === "15m" ? c1h : c15;
  const candidate = ownCheck.status === "INVALID" ? null : own?.decision?.candidate ?? null;
  // The trends are only compared when both analyses are valid and current.
  const align = c15.usable && c1h.usable ? trendAlignment(t15, t1h) : { ...trendAlignment(null, null), t15, t1h };
  const htf = higherTfCheck(tf, candidate, tf === "15m" ? (c1h.usable ? t1h : null) : null);
  return {
    ...align,
    informational: true,
    note: "15m ve 1h ayrı ayrı analiz edilir ve ayrı ayrı doğrulanır. Trend farkı veri hatası değildir; kararı değiştirmez.",
    score15: ok15 ? m15.trend.score ?? null : null,
    score1h: ok1h ? m1h.trend.score ?? null : null,
    candle15: ok15 ? m15.openTime : null,
    candle1h: ok1h ? m1h.openTime : null,
    checks: { "15m": c15, "1h": c1h },
    own: ownCheck,
    other: otherCheck,
    stale,
    invalid,
    candidate,
    higher: htf,
  };
}

// ---------------------------------------------------------------------------
// LONG / SHORT checklist (math engine candidate)
// ---------------------------------------------------------------------------

// math = summarizeChart entry; volume = volumeReport; mtf = mtfReport. Never changes the decision.
export function decisionChecklist(math, { volume = null, mtf = null } = {}) {
  if (!math?.decision) return null;
  const dec = math.decision;
  const s = dec.scores;
  const cand = dec.candidate;
  const d = dirOf(cand);
  const R = DECISION_RULES;
  const atr = math.indicators?.atr ?? null;
  const conf = (math.patterns ?? []).filter((p) => p.status === "CONFIRMED" && p.dir === d && (p.type ?? "") && !p.type.startsWith("VOLUME_") && p.type !== "DOJI");
  const reversal = conf.some((p) => REVERSAL_TYPES.has(p.type));
  const ind = math.indicators ?? {};
  const room = (lvl) => (Number.isFinite(lvl) && atr > 0 ? round(Math.abs(lvl - math.close) / atr, 2) : null);
  const opp = d === 1 ? math.nearestResistance : math.nearestSupport;
  const own = d === 1 ? math.nearestSupport : math.nearestResistance;
  const oppRoom = room(opp);
  const ownRoom = room(own);
  const htf = mtf?.higher ?? null;
  const checks = [
    {
      key: "trend",
      label: "Trend yönü",
      ok: s.trend > 0 ? true : reversal,
      blocking: true,
      detail: `${TREND_TR[math.trend?.direction] ?? "—"} (trend uyumu ${s.trend}/100)${s.trend <= 0 && reversal ? " — trend ters ama onaylı dönüş formasyonu var" : s.trend <= 0 ? ` — trend ${cand} yönünü desteklemiyor` : ""}`,
    },
    {
      key: "pattern",
      label: "Onaylanmış formasyon",
      ok: s.patternAlignment > 0,
      blocking: true,
      detail: conf.length ? conf.map((p) => p.label ?? PATTERN_LABEL[p.type]).join(", ") : `${cand} yönünde onaylı formasyon yok`,
    },
    {
      key: "momentum",
      label: "Momentum",
      ok: s.momentum > 0,
      blocking: false,
      detail: `momentum ${s.momentum}/100 · RSI ${Number.isFinite(ind.rsi) ? ind.rsi.toFixed(1) : "—"} · MACD histogram ${Number.isFinite(ind.macd?.hist) ? (ind.macd.hist >= 0 ? "pozitif" : "negatif") : "—"}`,
    },
    {
      key: "volume",
      label: "Hacim onayı",
      ok: s.volume >= R.minVolume * 100,
      blocking: true,
      detail: volume ? `${volume.ratio ?? "—"}× ${VOLUME_AVG_BARS} mum ortalaması (${volume.label}) · hacim skoru ${s.volume}/100` : `hacim skoru ${s.volume}/100`,
    },
    {
      key: "levels",
      label: "Destek / direnç mesafesi",
      ok: oppRoom === null ? true : oppRoom >= 1,
      blocking: false,
      detail: `${d === 1 ? "en yakın direnç" : "en yakın destek"} ${fmtPrice(opp)}${oppRoom === null ? "" : ` (${oppRoom} ATR)`}${oppRoom !== null && oppRoom < 1 ? " — hedef yönündeki seviye çok yakın" : ""} · ${d === 1 ? "destek" : "direnç"} ${fmtPrice(own)}${ownRoom === null ? "" : ` (${ownRoom} ATR)`}`,
    },
    {
      key: "rr",
      label: "Risk / ödül",
      ok: Number.isFinite(s.riskReward) && s.riskReward >= R.minRR,
      blocking: true,
      detail: `${s.riskReward ?? "—"} (en az ${R.minRR})${!(s.riskReward >= R.minRR) ? " — yetersiz: BEKLE korunur" : ""}`,
    },
    {
      key: "htf",
      label: "Üst zaman dilimi uyumu",
      ok: !htf ? null : htf.status === "SUPPORT" ? true : htf.status === "AGAINST" ? false : null,
      blocking: false,
      detail: htf ? htf.label + (mtf?.stale?.length ? ` · ${mtf.stale.join(", ")} analizi güncel değil` : "") : "—",
    },
  ];
  const factor = htf?.factor ?? MTF_FACTOR.UNKNOWN;
  const adjusted = Math.round(s.confidence * factor);
  const failed = checks.filter((c) => c.ok === false);
  let grade;
  let gradeLabel;
  if (dec.action === "BEKLE") {
    grade = "NO_TRADE";
    gradeLabel = "İŞLEM YOK (BEKLE)";
  } else if (htf?.status === "AGAINST") {
    grade = "WEAK";
    gradeLabel = "ZAYIF — 1h trendi aday yöne ters";
  } else if (!failed.length && checks.every((c) => c.ok === true || c.key === "htf")) {
    grade = htf?.status === "SUPPORT" || htf?.status === "NA" ? "STRONG" : "MEDIUM";
    gradeLabel = grade === "STRONG" ? "GÜÇLÜ" : "ORTA — üst zaman dilimi onayı yok";
  } else {
    grade = "MEDIUM";
    gradeLabel = "ORTA";
  }
  return {
    action: dec.action,
    candidate: cand,
    checks,
    passed: checks.filter((c) => c.ok === true).length,
    total: checks.length,
    failedBlocking: failed.filter((c) => c.blocking).map((c) => c.key),
    grade,
    gradeLabel,
    rawConfidence: s.confidence,
    adjustedConfidence: adjusted,
    factor,
    scoreNote: `${SCORE_NOTE}. Düzeltilmiş skor yalnızca üst zaman dilimi uyumuna göre sabit bir katsayıyla (×${factor}) küçültülür; o da kalibre edilmemiştir.`,
  };
}

// ---------------------------------------------------------------------------
// Vision AI data check: same newest closed candle, same close as Binance
// ---------------------------------------------------------------------------

// `math` = current math entry (may belong to another candle). `vision` = stored Vision AI result.
// For an older Vision AI candle the prices are checked against what was stored for that candle when it ran.
export function visionDataCheck(math, vision, tf, now = Date.now()) {
  if (!vision?.ok) return { status: "NONE", label: DATA_STATUS.NONE, current: false, checks: [] };
  const ms = TIMEFRAMES[tf];
  const exp = expectedOpen(tf, now);
  const vd = vision.data ?? {};
  // Coin and timeframe of the result: a 15m and a 1h candle can open at the same moment, so the open time alone
  // never identifies the candle. A result of another coin / timeframe is always VERİ UYUŞMAZLIĞI.
  const wrongTf = (vision.tf !== undefined && vision.tf !== tf) || (!!vd.interval && vd.interval !== tf);
  const wrongSym = !!math?.symbol && vision.symbol !== undefined && vision.symbol !== math.symbol;
  const wrongClose = !!math && Number.isFinite(vision.candleCloseTime) && Number.isFinite(math.closeTime) && vision.candleOpenTime === math.openTime && vision.candleCloseTime !== math.closeTime;
  const same = !!math && !wrongTf && !wrongSym && !wrongClose && vision.candleOpenTime === math.openTime;
  // Binance reference of the Vision AI candle: the current math analysis when it is the same candle, otherwise
  // what was stored for that candle when the Vision AI ran.
  const refClose = same ? math.close : Number.isFinite(vd.mathClose) ? vd.mathClose : null;
  const refDir = same && math.candle ? sign(math.candle.close - math.candle.open) : Number.isFinite(vd.lastCandleDir) ? vd.lastCandleDir : null;
  const checks = [];
  const add = (key, label, ok, detail) => checks.push({ key, label, ok, detail });
  add("identity", "Coin / zaman dilimi / kapanış", !(wrongTf || wrongSym || wrongClose), wrongTf ? `görsel AI ${vision.tf ?? vd.interval} grafiğini analiz etti, seçili ${tf}` : wrongSym ? `görsel AI ${vision.symbol}, matematik ${math.symbol}` : wrongClose ? "aynı açılış zamanı, farklı mum kapanış zamanı" : `${vision.symbol ?? math?.symbol ?? "—"} ${tf}`);
  add("newest", "En son kapanan mum", vision.candleOpenTime === exp, vision.candleOpenTime === exp ? "görsel AI en son kapanan mumu analiz etti" : `görsel AI'nin mumu ${Math.max(0, Math.round((exp - vision.candleOpenTime) / ms))} mum geride`);
  add("sameCandle", "Matematikle aynı mum", math ? same : null, !math ? "matematiksel analiz yok" : same ? "aynı mum zaman damgası" : `matematik ${new Date(math.openTime).toISOString().slice(11, 16)} UTC, görsel AI ${new Date(vision.candleOpenTime).toISOString().slice(11, 16)} UTC açılışlı mum`);
  if (Number.isFinite(vd.imageTo)) {
    const imgOpen = vd.imageTo + 1 - ms;
    add("imageEnd", "Görüntünün son mumu", imgOpen === vision.candleOpenTime, imgOpen === vision.candleOpenTime ? "görüntü analiz edilen mumda bitiyor" : "görüntünün son mumu analiz edilen mum değil");
  } else add("imageEnd", "Görüntünün son mumu", false, "eski kayıt: görüntü aralığı saklanmamış — doğrulanamadı");
  // A check that cannot be verified (field missing, invalid or not stored) fails: the result is then
  // VERİ UYUŞMAZLIĞI and never shown as a current signal.
  const issue = (field) => (vision.fieldIssues ?? []).find((x) => x.field === field)?.issue ?? null;
  const why = (field, legacy) => (issue(field) === "INVALID" ? "görsel AI geçersiz değer verdi" : issue(field) === "MISSING" ? "görsel AI bu alanı vermedi (eksik)" : legacy ? "eski kayıt: bu alan saklanmamış, doğrulanamadı" : "doğrulanamadı");
  if (Number.isFinite(vd.lastClose) && Number.isFinite(refClose)) {
    const ok = Math.abs(vd.lastClose - refClose) <= Math.abs(refClose) * 1e-9;
    add("imageClose", "Görüntü kapanışı = Binance", ok, `görüntü ${fmtPrice(vd.lastClose)}, Binance ${fmtPrice(refClose)}`);
  } else add("imageClose", "Görüntü kapanışı = Binance", false, "karşılaştırılacak kapanış yok — doğrulanamadı");
  // OHLCV of the newest candle exactly as drawn in the image (stored since image version 3) against the Binance
  // candle the math engine analysed: the image shows the same closed candle, with the same colour.
  const il = vd.imageLast;
  const refCandle = same ? math.candle ?? null : null;
  if (il && refCandle) {
    const diff = OHLCV_FIELDS.filter((f) => !(Number.isFinite(il[f]) && Number.isFinite(refCandle[f]) && Math.abs(il[f] - refCandle[f]) <= Math.abs(refCandle[f]) * 1e-9));
    const timeOk = il.openTime === vision.candleOpenTime && (!Number.isFinite(vision.candleCloseTime) || il.closeTime === vision.candleCloseTime);
    const colourOk = il.dir === sign(refCandle.close - refCandle.open);
    const ok = !diff.length && timeOk && colourOk;
    add("imageOhlcv", "Görüntüdeki son mum OHLCV = Binance", ok, ok ? `açılış ${fmtPrice(il.open)} · yüksek ${fmtPrice(il.high)} · düşük ${fmtPrice(il.low)} · kapanış ${fmtPrice(il.close)} · hacim ${il.volume} — görüntüde ${il.dir > 0 ? "yeşil" : il.dir < 0 ? "kırmızı" : "nötr"} çizildi` : [diff.length ? `farklı alan: ${diff.join(", ")}` : null, timeOk ? null : "mum zamanı farklı", colourOk ? null : "çizilen renk Binance rengiyle aynı değil"].filter(Boolean).join("; "));
  } else if (il && !refCandle) add("imageOhlcv", "Görüntüdeki son mum OHLCV = Binance", null, "karşılaştırılacak Binance mumu yok");
  else add("imageOhlcv", "Görüntüdeki son mum OHLCV = Binance", null, "eski kayıt: görüntüdeki mumun OHLCV değerleri saklanmamış (kapanış ayrıca kontrol edildi)");
  if (Number.isFinite(vision.readClose) && Number.isFinite(refClose)) {
    const diff = Math.abs(vision.readClose - refClose) / refClose;
    add("readClose", "Görsel AI'nin okuduğu kapanış", diff <= CLOSE_TOLERANCE, `okunan ${fmtPrice(vision.readClose)}, Binance ${fmtPrice(refClose)} (fark %${(diff * 100).toFixed(2)}; en fazla %${(CLOSE_TOLERANCE * 100).toFixed(1)})`);
  } else add("readClose", "Görsel AI'nin okuduğu kapanış", false, `last_close: ${why("last_close", vision.readClose === undefined)}`);
  if (vision.lastCandle && refDir !== null) {
    const vDir = vision.lastCandle === "UP" ? 1 : vision.lastCandle === "DOWN" ? -1 : 0;
    const ok = vDir === refDir || refDir === 0 || vDir === 0;
    // The colour of the candle before it (stored when the Vision AI ran): when the model's colour is that one, it
    // most likely read the previous candle. The check still fails; this only names the cause.
    const prevRead = !ok && Number.isFinite(vd.prevCandleDir) && vd.prevCandleDir === vDir;
    // Body of the Binance candle as a share of its close: a very small body (BTC 15m 2026-12-11 07:00 UTC:
    // −0.037 %, 3 px in an image before version 3) is easy to misread. The check still fails; this only names it.
    const rc = same ? math.candle : null;
    const bodyPct = rc && Number.isFinite(rc.open) && Number.isFinite(rc.close) && rc.close ? Math.abs(rc.close - rc.open) / Math.abs(rc.close) : null;
    const smallBody = !ok && !prevRead && bodyPct !== null && bodyPct < SMALL_BODY_PCT;
    const cause = prevRead ? " — görsel AI'nin rengi bir önceki mumun rengiyle aynı: son mum yerine bir önceki mumu okumuş" : smallBody ? ` — son mumun gövdesi çok küçük (%${(bodyPct * 100).toFixed(3)}, %${(SMALL_BODY_PCT * 100).toFixed(1)} altı): rengi görüntüden yanlış okunmuş` : "";
    add("lastCandle", "Son mum yönü", ok, `görsel AI ${vision.lastCandle === "UP" ? "yeşil" : vision.lastCandle === "DOWN" ? "kırmızı" : "nötr"}, Binance ${refDir > 0 ? "yeşil" : refDir < 0 ? "kırmızı" : "nötr"}${cause}`);
    if (prevRead) checks[checks.length - 1].cause = "PREVIOUS_CANDLE";
    else if (smallBody) checks[checks.length - 1].cause = "SMALL_BODY";
    if (bodyPct !== null) checks[checks.length - 1].bodyPct = Number(bodyPct.toFixed(6));
  } else add("lastCandle", "Son mum yönü", false, vision.lastCandle ? "Binance mum yönü bilinmiyor — doğrulanamadı" : `last_candle: ${why("last_candle", vision.lastCandle === undefined)}`);
  add("volumeField", "Görsel AI hacim yorumu", !!VISION_VOLUME_TR[vision.volume], VISION_VOLUME_TR[vision.volume] ? `${VISION_VOLUME_TR[vision.volume]} (geçerli)` : `volume: ${why("volume", vision.volume === undefined)}`);
  const dataKeys = ["sameCandle", "imageEnd", "imageClose", "imageOhlcv", "readClose", "lastCandle", "volumeField"];
  const mismatch = checks.some((c) => dataKeys.includes(c.key) && c.ok === false && !(c.key === "sameCandle" && vision.candleOpenTime < (math?.openTime ?? 0)));
  const older = vision.candleOpenTime < exp || (!!math && vision.candleOpenTime < math.openTime);
  const newer = vision.candleOpenTime > exp || (!!math && vision.candleOpenTime > math.openTime);
  const status = wrongTf || wrongSym || wrongClose ? "MISMATCH" : older ? "STALE" : mismatch || newer ? "MISMATCH" : "CURRENT";
  return { status, label: DATA_STATUS[status], current: status === "CURRENT", checks, candleOpenTime: vision.candleOpenTime, expectedOpenTime: exp };
}

// ---------------------------------------------------------------------------
// Disagreement report: math engine vs Vision AI
// ---------------------------------------------------------------------------

const VOL_CLASS = { ANOMALY: "HIGH", SPIKE: "HIGH", NORMAL: "NORMAL", WEAK: "LOW" };

// math = summarizeChart entry of the SAME candle; vision = parsed result. `extra.volume` = volumeReport,
// `extra.stale` = list of stale-data notes. The final decision is always the math engine's.
export function disagreementReport(math, vision, extra = {}) {
  if (!math || !vision?.ok) return null;
  const dec = math.decision ?? {};
  const action = dec.action ?? "BEKLE";
  const bias = vision.bias;
  const why = [];
  if (action === bias) why.push(`İki motor da ${action} dedi`);
  else {
    if (action === "BEKLE") {
      if (dec.candidate === bias) {
        why.push(`Matematiksel motorun aday yönü de ${bias}, ancak işlem koşulları sağlanmadı:`);
        for (const b of dec.blockers ?? []) why.push(`• ${b}`);
      } else why.push(`Matematiksel motorun aday yönü ${dec.candidate}; görsel AI ${bias} gördü. Matematik BEKLE nedenleri: ${(dec.blockers ?? []).join("; ") || "—"}`);
      why.push("Görsel AI risk/ödül (en az " + DECISION_RULES.minRR + "), hacim onayı ve formasyon onayı kurallarını uygulamaz; yalnızca görüntüyü yorumlar");
    } else if (bias === "BEKLE") why.push(`Görsel AI net bir yön görmedi (BEKLE); matematik ${action} koşullarının tamamını sağladı`);
    else why.push(`Kararlar ZIT: matematik ${action}, görsel AI ${bias}`);
    if (vision.summary) why.push(`Görsel AI gerekçesi: "${vision.summary}"`);
  }
  // Trend.
  const mt = math.trend?.direction ?? "SIDEWAYS";
  const tWhy = [];
  if (mt === vision.trend) tWhy.push(`Trend aynı: ${TREND_TR[mt]}`);
  else {
    tWhy.push(`Matematik trendi EMA 20/50/200 dizilimi (EMA skoru ${math.trend?.emaScore ?? "—"}) ve swing yapısından (${math.trend?.structure ?? "—"}) hesaplar: toplam skor ${math.trend?.score ?? "—"} → ${TREND_TR[mt]} (eşik ±0.3)`);
    tWhy.push(`Görsel AI trendi son ${vision.data?.imageCandles ?? 120} mumun görünen eğiminden okudu: ${TREND_TR[vision.trend] ?? vision.trend}`);
    if (Number.isFinite(math.trend?.score) && Math.abs(Math.abs(math.trend.score) - 0.3) <= 0.1) tWhy.push(`Matematiksel trend skoru eşiğe yakın (${math.trend.score}); küçük bir değişiklik etiketi değiştirebilir`);
  }
  // Patterns.
  const mathP = (math.patterns ?? []).filter((p) => p.status !== "FAILED" && !p.type.startsWith("VOLUME_"));
  const mathTypes = new Map(mathP.map((p) => [p.type, p]));
  const visTypes = new Map((vision.patterns ?? []).map((p) => [p.type, p]));
  const common = [...visTypes.keys()].filter((t) => mathTypes.has(t)).map((t) => ({ type: t, label: PATTERN_LABEL[t], math: STATUS_TR[mathTypes.get(t).status], vision: visTypes.get(t).confirmed ? "onaylı" : "doğrulanmamış" }));
  const onlyMath = [...mathTypes.keys()].filter((t) => !visTypes.has(t)).map((t) => ({ type: t, label: PATTERN_LABEL[t], status: STATUS_TR[mathTypes.get(t).status] }));
  const onlyVision = [...visTypes.keys()].filter((t) => !mathTypes.has(t)).map((t) => ({ type: t, label: PATTERN_LABEL[t], status: visTypes.get(t).confirmed ? "onaylı" : "doğrulanmamış" }));
  const statusDiff = common.filter((p) => (p.math === "onaylı") !== (p.vision === "onaylı"));
  // Levels: every visual level against the nearest math level (ATR distance) and the side of the close.
  const atr = math.indicators?.atr ?? 0;
  const close = math.close;
  const mathLv = [...(math.support ?? []).map((l) => ({ kind: "destek", price: l.price })), ...(math.resistance ?? []).map((l) => ({ kind: "direnç", price: l.price }))];
  const items = [];
  for (const [kind, list] of [["destek", vision.support ?? []], ["direnç", vision.resistance ?? []]]) {
    for (const v of list) {
      const nearest = mathLv.slice().sort((a, b) => Math.abs(a.price - v) - Math.abs(b.price - v))[0] ?? null;
      const dist = nearest && atr > 0 ? round(Math.abs(nearest.price - v) / atr, 2) : null;
      const wrongSide = Number.isFinite(close) && (kind === "destek" ? v > close : v < close);
      const verdict = wrongSide ? `yanlış tarafta: ${kind} fiyatın ${kind === "destek" ? "üstünde" : "altında"}` : dist === null ? "matematik seviyesi yok" : dist <= 1 ? "yakın (≤ 1 ATR)" : `farklı (${dist} ATR uzakta)`;
      items.push({ kind, price: v, nearest: nearest?.price ?? null, nearestKind: nearest?.kind ?? null, distAtr: dist, wrongSide, ok: !wrongSide && dist !== null && dist <= 1, verdict });
    }
  }
  const visAll = [...(vision.support ?? []), ...(vision.resistance ?? [])];
  const unseenMath = mathLv.filter((m) => !visAll.some((v) => atr > 0 && Math.abs(v - m.price) <= atr)).map((m) => ({ kind: m.kind, price: m.price }));
  // Volume.
  const vol = extra.volume ?? null;
  const mathVol = VOL_CLASS[vol?.state ?? math.indicators?.volume?.state] ?? null;
  const vv = vision.volume ?? null;
  const vWhy = [];
  if (!vv) vWhy.push("Görsel AI hacim yorumu vermedi (eski kayıt veya okunamadı)");
  else if (vv === mathVol) vWhy.push(`Hacim yorumu aynı: ${VISION_VOLUME_TR[vv]}`);
  else {
    vWhy.push(`Matematik: kapanan mumun hacmi ${VOLUME_AVG_BARS} mum ortalamasının ${vol?.ratio ?? math.indicators?.volume?.ratio ?? "—"}× katı (${VOLUME_TR[vol?.state ?? math.indicators?.volume?.state] ?? "—"})`);
    vWhy.push(`Görsel AI: ${VISION_VOLUME_TR[vv]} — hacim çubuklarını göz kararı okur, sayısal ortalama hesaplamaz`);
    if ((vv === "HIGH" && mathVol === "LOW") || (vv === "LOW" && mathVol === "HIGH")) vWhy.push("Hacim yorumları ZIT; sayısal Binance hacmi esas alınır");
  }
  const differs = action !== bias || mt !== vision.trend || onlyMath.length > 0 || onlyVision.length > 0 || items.some((x) => !x.ok) || (vv && vv !== mathVol);
  const summary = [];
  if (action !== bias) summary.push(`Karar: matematik ${action}, görsel AI ${bias}`);
  if (mt !== vision.trend) summary.push(`Trend: matematik ${TREND_TR[mt]}, görsel AI ${TREND_TR[vision.trend] ?? vision.trend}`);
  if (onlyVision.length) summary.push(`Yalnızca görsel AI: ${onlyVision.map((p) => p.label).join(", ")}`);
  if (onlyMath.length) summary.push(`Yalnızca matematik: ${onlyMath.map((p) => p.label).join(", ")}`);
  const badLv = items.filter((x) => !x.ok);
  if (badLv.length) summary.push(`${badLv.length}/${items.length} görsel seviye matematik seviyelerinden farklı veya yanlış tarafta`);
  if (vv && mathVol && vv !== mathVol) summary.push(`Hacim: matematik ${VISION_VOLUME_TR[mathVol]}, görsel AI ${VISION_VOLUME_TR[vv]}`);
  for (const s of extra.stale ?? []) summary.push(`Güncel olmayan veri: ${s}`);
  return {
    differs: !!differs,
    finalDecision: action,
    rule: "Karar matematiksel motordan gelir; görsel AI kararı hiçbir zaman değiştirmez ve kendi başına LONG/SHORT üretmez. İki motor aynı mumda anlaşmazsa işlem sinyali BEKLE olur.",
    decision: { math: action, candidate: dec.candidate ?? null, vision: bias, why },
    trend: { math: mt, mathScore: math.trend?.score ?? null, vision: vision.trend, why: tWhy },
    patterns: { common, onlyMath, onlyVision, statusDiff },
    levels: { items, unseenMath },
    volume: { math: mathVol, mathRatio: vol?.ratio ?? math.indicators?.volume?.ratio ?? null, vision: vv, why: vWhy },
    stale: extra.stale ?? [],
    summary,
  };
}
