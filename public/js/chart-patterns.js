// EMIN AI TRADING — mathematical chart recognition and AI decision engine (LONG / SHORT / BEKLE).
// Runs unchanged in the browser and on the server. Analysis only: nothing here places an order.
//
// No look-ahead: every value at candle i is computed from candles 0..i only.
//   • Indicator series (EMA 20/50/200, RSI 14, MACD 12/26/9, ATR 14, Bollinger 20/2, volume) are causal.
//   • A swing point (pivot) at candle j needs PIVOT_K candles on each side, so it only becomes known at
//     candle j + PIVOT_K ("confirmedAt"). At candle i only pivots with confirmedAt ≤ i are used.
//   • analyzeAt(ctx, i) on the full history gives exactly the same result as on candles.slice(0, i + 1)
//     (tested), so the backtest cannot see future prices.
// Patterns carry a status: CONFIRMED (completed and confirmed by closed candles), PENDING (formed but not
// yet confirmed — never used as a signal) or FAILED (confirmation did not come, or a closed candle invalidated
// the formation). In the panel these are the three separate groups ONAYLI / ONAYSIZ / REDDEDİLDİ.
// Each piece of evidence is counted once in the scores (evidenceGroups).
import { STOP, emaSeries, tradeLevels } from "./engine.js";

export const PIVOT_K = 3;
export const MIN_CHART_CANDLES = 260;
export const SR_LOOKBACK = 200;
export const BREAKOUT_WINDOW = 12;
// Fake breakout (bear trap below support / bull trap above resistance): the closes may stay beyond the level for at
// most this many candles before the close back inside; a slower return is not a trap (PR #21).
export const FAKE_BREAKOUT_MAX_BARS = 3;
// Minimum distance (in ATR) of the break close beyond the level and of the return close back inside it.
export const FAKE_BREAKOUT_MIN_ATR = 0.1;

export const SCORE_NOTE = "Tahmini skor — kalibre edilmedi, gerçek başarı olasılığı değildir";

export const PATTERN_LABEL = {
  BULLISH_ENGULFING: "Yükseliş yutan (Bullish Engulfing)",
  BEARISH_ENGULFING: "Düşüş yutan (Bearish Engulfing)",
  BULLISH_PIN_BAR: "Pin Bar (yükseliş)",
  BEARISH_PIN_BAR: "Pin Bar (düşüş)",
  DOJI: "Doji (kararsızlık)",
  HAMMER: "Çekiç (Hammer)",
  SHOOTING_STAR: "Kayan yıldız (Shooting Star)",
  DOUBLE_TOP: "İkili tepe (Double Top)",
  DOUBLE_BOTTOM: "İkili dip (Double Bottom)",
  HEAD_AND_SHOULDERS: "Omuz-baş-omuz (Head and Shoulders)",
  INVERSE_HEAD_AND_SHOULDERS: "Ters omuz-baş-omuz",
  BREAKOUT_UP: "Direnç kırılımı (Breakout)",
  BREAKOUT_DOWN: "Destek kırılımı (Breakdown)",
  FAKE_BREAKOUT_UP: "Sahte kırılım — direnç üstü (Bull trap)",
  FAKE_BREAKOUT_DOWN: "Sahte kırılım — destek altı (Bear trap)",
  RETEST_SUPPORT: "Retest — kırılan direnç destek oldu",
  RETEST_RESISTANCE: "Retest — kırılan destek direnç oldu",
  TREND_REVERSAL_UP: "Trend dönüşü — yükselişe (yapı kırılımı)",
  TREND_REVERSAL_DOWN: "Trend dönüşü — düşüşe (yapı kırılımı)",
  VOLUME_SPIKE: "Hacim artışı",
  VOLUME_ANOMALY: "Hacim anomalisi",
};

export const STATUS_TR = { CONFIRMED: "onaylı", PENDING: "doğrulanmadı", FAILED: "onay gelmedi" };

// Contribution of a CONFIRMED pattern to the direction score (PENDING / FAILED contribute nothing).
export const PATTERN_WEIGHT = {
  BULLISH_ENGULFING: 0.5,
  BEARISH_ENGULFING: 0.5,
  BULLISH_PIN_BAR: 0.3,
  BEARISH_PIN_BAR: 0.3,
  HAMMER: 0.4,
  SHOOTING_STAR: 0.4,
  DOUBLE_TOP: 0.8,
  DOUBLE_BOTTOM: 0.8,
  HEAD_AND_SHOULDERS: 0.9,
  INVERSE_HEAD_AND_SHOULDERS: 0.9,
  BREAKOUT_UP: 0.6,
  BREAKOUT_DOWN: 0.6,
  FAKE_BREAKOUT_UP: 0.7,
  FAKE_BREAKOUT_DOWN: 0.7,
  RETEST_SUPPORT: 0.7,
  RETEST_RESISTANCE: 0.7,
  TREND_REVERSAL_UP: 0.6,
  TREND_REVERSAL_DOWN: 0.6,
  DOJI: 0,
  VOLUME_SPIKE: 0,
  VOLUME_ANOMALY: 0,
};

// Patterns strong enough to justify a trade against the prevailing trend (reversals).
export const REVERSAL_TYPES = new Set(["DOUBLE_TOP", "DOUBLE_BOTTOM", "HEAD_AND_SHOULDERS", "INVERSE_HEAD_AND_SHOULDERS", "TREND_REVERSAL_UP", "TREND_REVERSAL_DOWN", "FAKE_BREAKOUT_UP", "FAKE_BREAKOUT_DOWN"]);

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const round = (x, d = 4) => (Number.isFinite(x) ? Number(x.toFixed(d)) : null);

// ---------------------------------------------------------------------------
// Candle validation
// ---------------------------------------------------------------------------

// Keeps only finished, valid candles in time order. Never repairs prices: invalid candles are reported.
// Returns { ok, candles, issues: [{ code, openTime }], dropped }.
export function validateCandles(candles, tfMs, now = Date.now(), min = MIN_CHART_CANDLES) {
  const issues = [];
  if (!Array.isArray(candles)) return { ok: false, candles: [], issues: [{ code: "NOT_ARRAY" }], dropped: 0 };
  const out = [];
  let dropped = 0;
  const seen = new Set();
  for (const c of candles) {
    const nums = [c?.openTime, c?.open, c?.high, c?.low, c?.close, c?.volume];
    if (!nums.every(Number.isFinite)) {
      issues.push({ code: "NON_NUMERIC", openTime: c?.openTime ?? null });
      dropped++;
      continue;
    }
    const closeTime = Number.isFinite(c.closeTime) ? c.closeTime : c.openTime + tfMs - 1;
    if (closeTime >= now) {
      issues.push({ code: "FORMING", openTime: c.openTime });
      dropped++;
      continue;
    }
    if (c.low <= 0 || c.high < Math.max(c.open, c.close) || c.low > Math.min(c.open, c.close) || c.volume < 0) {
      issues.push({ code: "INCONSISTENT_OHLC", openTime: c.openTime });
      dropped++;
      continue;
    }
    if (tfMs && c.openTime % tfMs !== 0) {
      issues.push({ code: "MISALIGNED", openTime: c.openTime });
      dropped++;
      continue;
    }
    if (seen.has(c.openTime)) {
      issues.push({ code: "DUPLICATE", openTime: c.openTime });
      dropped++;
      continue;
    }
    seen.add(c.openTime);
    out.push({ ...c, closeTime });
  }
  out.sort((a, b) => a.openTime - b.openTime);
  let gaps = 0;
  for (let i = 1; i < out.length; i++) {
    if (tfMs && out[i].openTime - out[i - 1].openTime !== tfMs) {
      gaps++;
      issues.push({ code: "GAP", openTime: out[i].openTime });
    }
  }
  // A gap inside the analysed window would distort indicators: only the part after the last gap is used.
  let usable = out;
  if (gaps) {
    let lastGap = 0;
    for (let i = 1; i < out.length; i++) if (out[i].openTime - out[i - 1].openTime !== tfMs) lastGap = i;
    usable = out.slice(lastGap);
  }
  const ok = usable.length >= min;
  if (!ok) issues.push({ code: "TOO_FEW", openTime: null });
  return { ok, candles: usable, issues, dropped };
}

// ---------------------------------------------------------------------------
// Causal indicator series
// ---------------------------------------------------------------------------

export function rsiSeries(values, period = 14) {
  const out = new Array(values.length).fill(null);
  if (values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  const val = () => (loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss));
  out[period] = val();
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (period - 1) + (d > 0 ? d : 0)) / period;
    loss = (loss * (period - 1) + (d < 0 ? -d : 0)) / period;
    out[i] = val();
  }
  return out;
}

export function macdSeries(values, fast = 12, slow = 26, signalPeriod = 9) {
  const f = emaSeries(values, fast);
  const s = emaSeries(values, slow);
  const idx = [];
  const line = [];
  for (let i = 0; i < values.length; i++) {
    if (f[i] !== null && s[i] !== null) {
      idx.push(i);
      line.push(f[i] - s[i]);
    }
  }
  const sig = emaSeries(line, signalPeriod);
  const n = values.length;
  const out = { line: new Array(n).fill(null), signal: new Array(n).fill(null), hist: new Array(n).fill(null) };
  idx.forEach((i, k) => {
    out.line[i] = line[k];
    if (sig[k] !== null) {
      out.signal[i] = sig[k];
      out.hist[i] = line[k] - sig[k];
    }
  });
  return out;
}

export function atrSeries(candles, period = 14) {
  const out = new Array(candles.length).fill(null);
  if (candles.length <= period) return out;
  const tr = (i) => {
    const c = candles[i];
    const pc = candles[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
  };
  let atr = 0;
  for (let i = 1; i <= period; i++) atr += tr(i);
  atr /= period;
  out[period] = atr;
  for (let i = period + 1; i < candles.length; i++) {
    atr = (atr * (period - 1) + tr(i)) / period;
    out[i] = atr;
  }
  return out;
}

export function bollingerSeries(values, period = 20, mult = 2) {
  const n = values.length;
  const mid = new Array(n).fill(null);
  const upper = new Array(n).fill(null);
  const lower = new Array(n).fill(null);
  for (let i = period - 1; i < n; i++) {
    let sum = 0;
    for (let k = i - period + 1; k <= i; k++) sum += values[k];
    const m = sum / period;
    let v = 0;
    for (let k = i - period + 1; k <= i; k++) v += (values[k] - m) ** 2;
    const sd = Math.sqrt(v / period);
    mid[i] = m;
    upper[i] = m + mult * sd;
    lower[i] = m - mult * sd;
  }
  return { mid, upper, lower };
}

// Volume of candle i against the 20 previous candles (ratio) and the 50 previous (z-score of log volume).
export function volumeSeries(volumes) {
  const n = volumes.length;
  const ratio = new Array(n).fill(null);
  const z = new Array(n).fill(null);
  const lv = volumes.map((v) => Math.log(1 + Math.max(0, v)));
  for (let i = 20; i < n; i++) {
    let s = 0;
    for (let k = i - 20; k < i; k++) s += volumes[k];
    const avg = s / 20;
    ratio[i] = avg > 0 ? volumes[i] / avg : null;
  }
  for (let i = 50; i < n; i++) {
    let s = 0;
    for (let k = i - 50; k < i; k++) s += lv[k];
    const m = s / 50;
    let v = 0;
    for (let k = i - 50; k < i; k++) v += (lv[k] - m) ** 2;
    const sd = Math.sqrt(v / 50);
    z[i] = sd > 1e-6 ? (lv[i] - m) / sd : 0; // constant volume: no z-score
  }
  return { ratio, z };
}

// ---------------------------------------------------------------------------
// Swing points
// ---------------------------------------------------------------------------

// Fractal pivots: a high above the K candles before it and not exceeded by the K candles after it.
// Known only at confirmedAt = index + K.
export function findPivots(candles, k = PIVOT_K) {
  const out = [];
  for (let j = k; j < candles.length - k; j++) {
    const h = candles[j].high;
    const l = candles[j].low;
    let isH = true;
    let isL = true;
    for (let d = 1; d <= k && (isH || isL); d++) {
      if (!(h > candles[j - d].high && h >= candles[j + d].high)) isH = false;
      if (!(l < candles[j - d].low && l <= candles[j + d].low)) isL = false;
    }
    if (isH) out.push({ kind: "H", index: j, price: h, confirmedAt: j + k });
    if (isL) out.push({ kind: "L", index: j, price: l, confirmedAt: j + k });
  }
  return out;
}

// All series and pivots for one candle history (computed once; analyzeAt reads only indexes ≤ i).
export function buildContext(candles) {
  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);
  return {
    candles,
    ema20: emaSeries(closes, 20),
    ema50: emaSeries(closes, 50),
    ema200: emaSeries(closes, 200),
    rsi: rsiSeries(closes, 14),
    macd: macdSeries(closes),
    atr: atrSeries(candles, 14),
    bb: bollingerSeries(closes, 20, 2),
    vol: volumeSeries(volumes),
    pivots: findPivots(candles, PIVOT_K),
  };
}

function pivotsKnownAt(ctx, i, fromIndex = 0) {
  return ctx.pivots.filter((p) => p.confirmedAt <= i && p.index >= fromIndex);
}

// ---------------------------------------------------------------------------
// Candlestick patterns (candles i − 1 and i)
// ---------------------------------------------------------------------------

function candleShape(c) {
  const range = c.high - c.low;
  const body = Math.abs(c.close - c.open);
  return { range, body, upper: c.high - Math.max(c.open, c.close), lower: Math.min(c.open, c.close) - c.low, bull: c.close > c.open, bear: c.close < c.open };
}

function candlePatternsAt(ctx, j) {
  const cs = ctx.candles;
  if (j < 6) return [];
  const c = cs[j];
  const p = cs[j - 1];
  const atr = ctx.atr[j];
  if (!(atr > 0)) return [];
  const s = candleShape(c);
  const ps = candleShape(p);
  const out = [];
  if (s.range > 0 && s.body <= 0.1 * s.range && s.range >= 0.3 * atr) out.push({ type: "DOJI", dir: 0 });
  if (ps.bear && s.bull && c.open <= p.close + 0.05 * atr && c.close >= p.open && s.body > ps.body && s.body >= 0.3 * atr) out.push({ type: "BULLISH_ENGULFING", dir: 1 });
  if (ps.bull && s.bear && c.open >= p.close - 0.05 * atr && c.close <= p.open && s.body > ps.body && s.body >= 0.3 * atr) out.push({ type: "BEARISH_ENGULFING", dir: -1 });
  if (s.range >= 0.5 * atr) {
    const priorDown = cs[j - 1].close < cs[j - 6].close || (ctx.ema20[j] !== null && c.close < ctx.ema20[j]);
    const priorUp = cs[j - 1].close > cs[j - 6].close || (ctx.ema20[j] !== null && c.close > ctx.ema20[j]);
    if (s.lower >= 0.6 * s.range && s.body <= 0.3 * s.range && s.upper <= 0.2 * s.range) out.push({ type: priorDown ? "HAMMER" : "BULLISH_PIN_BAR", dir: 1 });
    if (s.upper >= 0.6 * s.range && s.body <= 0.3 * s.range && s.lower <= 0.2 * s.range) out.push({ type: priorUp ? "SHOOTING_STAR" : "BEARISH_PIN_BAR", dir: -1 });
  }
  return out;
}

// A candle pattern on the last closed candle is PENDING (needs the next candle). On candle i − 1 it is
// CONFIRMED when candle i closes beyond it in its direction, otherwise FAILED.
function candlePatterns(ctx, i) {
  const cs = ctx.candles;
  const out = [];
  for (const j of [i - 1, i]) {
    for (const p of candlePatternsAt(ctx, j)) {
      let status = "PENDING";
      let detail = "sonraki mum kapanışıyla onay bekleniyor";
      if (p.dir === 0) {
        status = "CONFIRMED";
        detail = "gövde mum aralığının ≤ %10'u: kararsızlık";
      } else if (j === i - 1) {
        const follow = p.dir === 1 ? cs[i].close > cs[j].close : cs[i].close < cs[j].close;
        status = follow ? "CONFIRMED" : "FAILED";
        detail = follow ? "sonraki mum yönü onayladı" : "sonraki mum yönü onaylamadı";
      }
      out.push({ ...p, index: j, time: cs[j].closeTime, status, detail });
    }
  }
  // The same type on both candles: keep the newest.
  const seen = new Set();
  return out.reverse().filter((p) => (seen.has(p.type) ? false : seen.add(p.type))).reverse();
}

// ---------------------------------------------------------------------------
// Market structure, trend and reversals
// ---------------------------------------------------------------------------

function structureAt(ctx, i) {
  const piv = pivotsKnownAt(ctx, i, i - 150);
  const highs = piv.filter((p) => p.kind === "H").slice(-3);
  const lows = piv.filter((p) => p.kind === "L").slice(-3);
  const labels = [];
  let hi = null;
  let lo = null;
  // Swing points within 0.1 ATR of each other are equal (range), not higher or lower.
  const tol = 0.1 * (ctx.atr[i] ?? 0);
  if (highs.length >= 2) {
    const d = highs[highs.length - 1].price - highs[highs.length - 2].price;
    hi = d > tol ? "HH" : d < -tol ? "LH" : null;
    if (hi) labels.push(hi);
  }
  if (lows.length >= 2) {
    const d = lows[lows.length - 1].price - lows[lows.length - 2].price;
    lo = d > tol ? "HL" : d < -tol ? "LL" : null;
    if (lo) labels.push(lo);
  }
  const state = hi === "HH" && lo === "HL" ? "UP" : hi === "LH" && lo === "LL" ? "DOWN" : "MIXED";
  return { state, labels, highs, lows };
}

const STRUCT_TR = { HH: "Higher High", HL: "Higher Low", LH: "Lower High", LL: "Lower Low" };
export const TREND_TR = { UP: "YÜKSELİŞ", DOWN: "DÜŞÜŞ", SIDEWAYS: "YATAY" };

function trendAt(ctx, i, structure) {
  const c = ctx.candles[i].close;
  const e20 = ctx.ema20[i];
  const e50 = ctx.ema50[i];
  const e200 = ctx.ema200[i];
  const sgn = (x) => (x > 0 ? 1 : x < 0 ? -1 : 0);
  const emaScore = 0.4 * sgn(c - e200) + 0.3 * sgn(e50 - e200) + 0.3 * sgn(e20 - e50);
  const structScore = structure.state === "UP" ? 1 : structure.state === "DOWN" ? -1 : 0;
  const score = round(0.6 * emaScore + 0.4 * structScore, 3);
  const direction = score >= 0.3 ? "UP" : score <= -0.3 ? "DOWN" : "SIDEWAYS";
  // EMA 20 / 50 crossover within the last 3 candles.
  let cross = null;
  for (let t = Math.max(1, i - 2); t <= i; t++) {
    const a0 = ctx.ema20[t - 1] - ctx.ema50[t - 1];
    const a1 = ctx.ema20[t] - ctx.ema50[t];
    if (a0 <= 0 && a1 > 0) cross = "UP";
    if (a0 >= 0 && a1 < 0) cross = "DOWN";
  }
  return { direction, label: TREND_TR[direction], score, emaScore: round(emaScore, 3), structure: structure.state, labels: structure.labels, emaCross: cross };
}

// Change of character: in a falling structure a close above the last lower high (or the mirror).
function reversalPatterns(ctx, i, structure) {
  const cs = ctx.candles;
  const out = [];
  const lastH = structure.highs[structure.highs.length - 1];
  const lastL = structure.lows[structure.lows.length - 1];
  const breakAt = (level, up) => {
    for (let t = Math.max(1, i - 2); t <= i; t++) {
      const crossed = up ? cs[t - 1].close <= level && cs[t].close > level : cs[t - 1].close >= level && cs[t].close < level;
      if (crossed) return t;
    }
    return -1;
  };
  if (structure.state === "DOWN" && lastH) {
    const t = breakAt(lastH.price, true);
    if (t >= 0 && t > lastH.confirmedAt - PIVOT_K && cs[i].close > lastH.price) {
      out.push({ type: "TREND_REVERSAL_UP", dir: 1, index: t, time: cs[t].closeTime, status: "CONFIRMED", level: lastH.price, detail: `düşüş yapısında son Lower High (${lastH.price}) kapanışla kırıldı` });
    }
  }
  if (structure.state === "UP" && lastL) {
    const t = breakAt(lastL.price, false);
    if (t >= 0 && t > lastL.confirmedAt - PIVOT_K && cs[i].close < lastL.price) {
      out.push({ type: "TREND_REVERSAL_DOWN", dir: -1, index: t, time: cs[t].closeTime, status: "CONFIRMED", level: lastL.price, detail: `yükseliş yapısında son Higher Low (${lastL.price}) kapanışla kırıldı` });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Chart patterns: double top / bottom, head and shoulders
// ---------------------------------------------------------------------------

function minLowBetween(cs, a, b) {
  let m = Infinity;
  let at = a;
  for (let t = a + 1; t < b; t++) if (cs[t].low < m) [m, at] = [cs[t].low, t];
  return { price: m, index: at };
}
function maxHighBetween(cs, a, b) {
  let m = -Infinity;
  let at = a;
  for (let t = a + 1; t < b; t++) if (cs[t].high > m) [m, at] = [cs[t].high, t];
  return { price: m, index: at };
}

// Status after the second peak: CONFIRMED when a close breaks the neckline (within the last 10 candles),
// PENDING while price is between neckline and peaks, INVALID (at candle `at`) when a close went beyond the
// pattern's invalidation level, STALE when it already played out. Only closed candles are ever read.
function neckStatus(cs, from, i, neckAt, invalid, dir) {
  for (let t = from + 1; t <= i; t++) {
    const c = cs[t].close;
    if (dir === -1 ? c > invalid : c < invalid) return { status: "INVALID", at: t };
    if (dir === -1 ? c < neckAt(t) : c > neckAt(t)) return t >= i - 10 ? { status: "CONFIRMED", at: t } : { status: "STALE" };
  }
  return { status: "PENDING" };
}

// A chart formation that a closed candle invalidated (status FAILED = REDDEDİLDİ).
const rejected = (type, dir, cs, at, level, why) => ({ type, dir, index: at, time: cs[at].closeTime, status: "FAILED", level: round(level, 8), detail: `formasyon geçersiz: ${why} — reddedildi` });

function doublePatterns(ctx, i, atr) {
  const cs = ctx.candles;
  const out = [];
  const piv = pivotsKnownAt(ctx, i, i - 120);
  const price = cs[i].close;
  const tol = Math.max(0.6 * atr, 0.004 * price);
  for (const [kind, dir, type] of [["H", -1, "DOUBLE_TOP"], ["L", 1, "DOUBLE_BOTTOM"]]) {
    const list = piv.filter((p) => p.kind === kind);
    if (list.length < 2) continue;
    const a = list[list.length - 2];
    const b = list[list.length - 1];
    if (b.index < i - 60 || b.index - a.index < 5 || Math.abs(a.price - b.price) > tol) continue;
    const neck = dir === -1 ? minLowBetween(cs, a.index, b.index) : maxHighBetween(cs, a.index, b.index);
    const extreme = dir === -1 ? Math.max(a.price, b.price) : Math.min(a.price, b.price);
    const height = Math.abs(extreme - neck.price);
    if (height < 1.5 * atr) continue;
    const invalidLevel = extreme - dir * 0.25 * atr;
    const st = neckStatus(cs, b.index, i, () => neck.price, invalidLevel, dir);
    if (st.status === "STALE") continue;
    if (st.status === "INVALID") {
      // Rejected by a closed candle: shown as REDDEDİLDİ for the 10 candles after, never used as evidence.
      if (st.at >= i - 10) out.push(rejected(type, dir, cs, st.at, invalidLevel, `kapanış formasyonun geçersizlik seviyesinin (${round(invalidLevel, 6)}) ötesine geçti`));
      continue;
    }
    out.push({
      type,
      dir,
      index: st.at ?? b.index,
      time: cs[st.at ?? b.index].closeTime,
      status: st.status,
      level: round(neck.price, 8),
      target: round(neck.price + dir * height, 8),
      detail: st.status === "CONFIRMED" ? `boyun çizgisi (${round(neck.price, 6)}) kapanışla kırıldı` : `boyun çizgisi (${round(neck.price, 6)}) henüz kırılmadı`,
    });
  }
  return out;
}

function headShoulders(ctx, i, atr) {
  const cs = ctx.candles;
  const out = [];
  const piv = pivotsKnownAt(ctx, i, i - 160);
  const price = cs[i].close;
  const tol = Math.max(0.8 * atr, 0.006 * price);
  for (const [kind, dir, type] of [["H", -1, "HEAD_AND_SHOULDERS"], ["L", 1, "INVERSE_HEAD_AND_SHOULDERS"]]) {
    const list = piv.filter((p) => p.kind === kind);
    if (list.length < 3) continue;
    const [A, B, C] = list.slice(-3);
    if (C.index < i - 80) continue;
    const headOK = dir === -1 ? B.price > A.price + 0.5 * atr && B.price > C.price + 0.5 * atr : B.price < A.price - 0.5 * atr && B.price < C.price - 0.5 * atr;
    if (!headOK || Math.abs(A.price - C.price) > tol) continue;
    const n1 = dir === -1 ? minLowBetween(cs, A.index, B.index) : maxHighBetween(cs, A.index, B.index);
    const n2 = dir === -1 ? minLowBetween(cs, B.index, C.index) : maxHighBetween(cs, B.index, C.index);
    const slope = n2.index !== n1.index ? (n2.price - n1.price) / (n2.index - n1.index) : 0;
    const neckAt = (t) => n1.price + slope * (t - n1.index);
    const height = Math.abs(B.price - neckAt(B.index));
    if (height < 1.5 * atr) continue;
    const st = neckStatus(cs, C.index, i, neckAt, B.price, dir);
    if (st.status === "STALE") continue;
    if (st.status === "INVALID") {
      if (st.at >= i - 10) out.push(rejected(type, dir, cs, st.at, B.price, `kapanış baş seviyesinin (${round(B.price, 6)}) ötesine geçti`));
      continue;
    }
    const neckNow = neckAt(i);
    out.push({
      type,
      dir,
      index: st.at ?? C.index,
      time: cs[st.at ?? C.index].closeTime,
      status: st.status,
      level: round(neckNow, 8),
      target: round(neckNow + dir * height, 8),
      detail: st.status === "CONFIRMED" ? "boyun çizgisi kapanışla kırıldı" : "sağ omuz oluştu, boyun çizgisi henüz kırılmadı",
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Support / resistance and breakouts
// ---------------------------------------------------------------------------

// Pivot prices clustered within 0.5 ATR. Strength = number of touches.
export function clusterLevels(pivots, atr) {
  const pts = pivots.map((p) => ({ price: p.price, index: p.index })).sort((a, b) => a.price - b.price);
  const groups = [];
  for (const p of pts) {
    const g = groups[groups.length - 1];
    if (g && p.price - g.sum / g.n <= 0.5 * atr) {
      g.sum += p.price;
      g.n++;
      g.last = Math.max(g.last, p.index);
    } else groups.push({ sum: p.price, n: 1, last: p.index });
  }
  return groups.map((g) => ({ price: g.sum / g.n, touches: g.n, lastIndex: g.last }));
}

function levelsAt(ctx, i, atr, knownBy = i) {
  return clusterLevels(pivotsKnownAt(ctx, knownBy, i - SR_LOOKBACK), atr);
}

export function supportResistance(levels, close, n = 3) {
  const rank = (a, b) => Math.abs(a.price - close) - Math.abs(b.price - close);
  const support = levels.filter((l) => l.price < close).sort(rank).slice(0, n);
  const resistance = levels.filter((l) => l.price > close).sort(rank).slice(0, n);
  const pick = (list) => list.find((l) => l.touches >= 2) ?? list[0] ?? null;
  return { support, resistance, nearestSupport: pick(support), nearestResistance: pick(resistance) };
}

// Mathematical verification of a fake breakout on closed candles only (no look-ahead: candles ≤ i).
// `broken` = -1 when support was broken downwards (bear trap, bullish), 1 when resistance was broken upwards
// (bull trap, bearish). breakAt = candle that closed beyond the level, backAt = candle that closed back inside.
// Four checks, every one shown in the panel:
//   break  the break close is at least FAKE_BREAKOUT_MIN_ATR beyond the level
//   quick  at most FAKE_BREAKOUT_MAX_BARS candles closed beyond the level before the return
//   back   the return close is at least FAKE_BREAKOUT_MIN_ATR back inside the level
//   hold   every close after the return stays inside the level
// CONFIRMED only when all four pass. A failed break / quick / hold check rejects the formation (FAILED): the closed
// candles say it is not a trap. A return that is still too shallow is PENDING (the next close may confirm it).
export function verifyFakeBreakout(cs, i, level, breakAt, backAt, broken, atr) {
  const d = broken < 0 ? -1 : 1;
  const tol = FAKE_BREAKOUT_MIN_ATR * atr;
  const side = d < 0 ? "altında" : "üstünde";
  const beyond = d * (cs[breakAt].close - level);
  const bars = backAt - breakAt;
  const inside = -d * (cs[backAt].close - level);
  let holdFail = null;
  for (let t = backAt + 1; t <= i; t++) {
    if (-d * (cs[t].close - level) <= 0) {
      holdFail = t;
      break;
    }
  }
  const atrTxt = (x) => (atr > 0 ? round(x / atr, 2) : "—");
  const checks = [
    { key: "break", label: "Kırılım kapanışı", ok: beyond > tol, detail: `kapanış ${round(cs[breakAt].close, 8)}, seviyenin (${round(level, 8)}) ${atrTxt(beyond)} ATR ${side} (en az ${FAKE_BREAKOUT_MIN_ATR} ATR)` },
    { key: "quick", label: "Seviye dışında kalma süresi", ok: bars <= FAKE_BREAKOUT_MAX_BARS, detail: `${bars} mum seviyenin ${side} kapandı (sahte kırılım için en fazla ${FAKE_BREAKOUT_MAX_BARS})` },
    { key: "back", label: "Geri dönüş kapanışı", ok: inside > tol, detail: `kapanış ${round(cs[backAt].close, 8)}, seviyenin ${atrTxt(inside)} ATR içinde (en az ${FAKE_BREAKOUT_MIN_ATR} ATR)` },
    { key: "hold", label: "Dönüş sonrası tutunma", ok: holdFail === null, detail: holdFail !== null ? `dönüşten sonra kapanış tekrar seviyenin ${d < 0 ? "altına" : "üstüne"} geçti` : backAt < i ? `dönüşten sonraki ${i - backAt} kapanış seviyenin içinde kaldı` : "dönüş mumu en son kapanan mum" },
  ];
  const failed = checks.filter((c) => !c.ok);
  const status = failed.some((c) => c.key !== "back") ? "FAILED" : failed.length ? "PENDING" : "CONFIRMED";
  const why = failed.map((c) => `${c.label}: ${c.detail}`).join("; ");
  const detail =
    status === "CONFIRMED"
      ? `kırılımdan ${bars} mum sonra kapanış tekrar seviyenin içine döndü ve tutundu (matematiksel doğrulama ${checks.length}/${checks.length})`
      : status === "FAILED"
      ? `formasyon geçersiz: ${why} — reddedildi`
      : `doğrulanmadı: ${why} — sonraki kapanış bekleniyor`;
  return { status, detail, checks, barsBeyond: bars, breakTime: cs[breakAt].closeTime };
}

// Levels known BREAKOUT_WINDOW candles ago, then what price did around them since.
function breakoutPatterns(ctx, i, atr) {
  const cs = ctx.candles;
  const out = [];
  const from = i - BREAKOUT_WINDOW + 1;
  if (from < 2) return out;
  const levels = levelsAt(ctx, i, atr, from - 1).filter((l) => l.touches >= 2 && Math.abs(l.price - cs[i].close) <= 4 * atr);
  const vr = ctx.vol.ratio;
  for (const lv of levels) {
    const p = lv.price;
    const events = [];
    for (let t = from; t <= i; t++) {
      if (cs[t - 1].close <= p && cs[t].close > p + 0.1 * atr) events.push({ t, dir: 1 });
      else if (cs[t - 1].close >= p && cs[t].close < p - 0.1 * atr) events.push({ t, dir: -1 });
    }
    if (!events.length) continue;
    const level = round(p, 8);
    // A cross straight back through a level that was just broken is a fake breakout, not a new breakout.
    const lastEv = events[events.length - 1];
    const prevEv = events[events.length - 2];
    if (prevEv && prevEv.dir === -lastEv.dir) {
      if (lastEv.t >= i - 2) {
        const upFirst = prevEv.dir === 1;
        const v = verifyFakeBreakout(cs, i, p, prevEv.t, lastEv.t, prevEv.dir, atr);
        out.push({ type: upFirst ? "FAKE_BREAKOUT_UP" : "FAKE_BREAKOUT_DOWN", dir: -prevEv.dir, index: lastEv.t, time: cs[lastEv.t].closeTime, level, ...v });
      }
      continue;
    }
    const ev = lastEv;
    const up = ev.dir === 1;
    const close = cs[i].close;
    if (ev.t === i) {
      const volOK = (vr[i] ?? 0) >= 1.2;
      out.push({ type: up ? "BREAKOUT_UP" : "BREAKOUT_DOWN", dir: ev.dir, index: i, time: cs[i].closeTime, status: volOK ? "CONFIRMED" : "PENDING", level, detail: volOK ? `${lv.touches} kez test edilen seviye hacimle (${(vr[i] ?? 0).toFixed(2)}×) kırıldı` : "kapanış seviyenin ötesinde ama hacim onayı yok" });
      continue;
    }
    const back = up ? close < p : close > p;
    if (back) {
      let backAt = i;
      for (let t = ev.t + 1; t <= i; t++) if (up ? cs[t].close < p : cs[t].close > p) {
        backAt = t;
        break;
      }
      if (backAt >= i - 2) {
        const v = verifyFakeBreakout(cs, i, p, ev.t, backAt, ev.dir, atr);
        out.push({ type: up ? "FAKE_BREAKOUT_UP" : "FAKE_BREAKOUT_DOWN", dir: -ev.dir, index: backAt, time: cs[backAt].closeTime, level, ...v });
      }
      continue;
    }
    let touched = false;
    for (let t = ev.t + 1; t <= i; t++) if (up ? cs[t].low <= p + 0.3 * atr : cs[t].high >= p - 0.3 * atr) touched = true;
    if (touched) {
      const bounce = up ? cs[i].close > cs[i].open && close > p : cs[i].close < cs[i].open && close < p;
      out.push({ type: up ? "RETEST_SUPPORT" : "RETEST_RESISTANCE", dir: ev.dir, index: i, time: cs[i].closeTime, status: bounce ? "CONFIRMED" : "PENDING", level, detail: bounce ? "kırılan seviye test edildi ve kapanış yönü onayladı" : "seviye test ediliyor, dönüş mumu bekleniyor" });
    } else if (ev.t >= i - 3) {
      out.push({ type: up ? "BREAKOUT_UP" : "BREAKOUT_DOWN", dir: ev.dir, index: ev.t, time: cs[ev.t].closeTime, status: (vr[ev.t] ?? 0) >= 1.2 ? "CONFIRMED" : "PENDING", level, detail: "kırılım sürüyor" });
    }
  }
  // One entry per type: the most recent.
  const best = new Map();
  for (const p of out) if (!best.has(p.type) || best.get(p.type).index < p.index) best.set(p.type, p);
  return [...best.values()];
}

// ---------------------------------------------------------------------------
// Volume
// ---------------------------------------------------------------------------

export const VOLUME_TR = { ANOMALY: "ANOMALİ", SPIKE: "ARTIŞ", NORMAL: "NORMAL", WEAK: "ZAYIF" };

function volumeAt(ctx, i) {
  const ratio = ctx.vol.ratio[i];
  const z = ctx.vol.z[i];
  const state = ratio === null ? "NORMAL" : (z ?? 0) >= 3 || ratio >= 3 ? "ANOMALY" : ratio >= 1.5 ? "SPIKE" : ratio < 0.6 ? "WEAK" : "NORMAL";
  return { ratio: round(ratio, 3), z: round(z, 2), state, label: VOLUME_TR[state] };
}

// ---------------------------------------------------------------------------
// Full analysis of candle i
// ---------------------------------------------------------------------------

export function analyzeAt(ctx, i) {
  const cs = ctx.candles;
  if (i < MIN_CHART_CANDLES - 1 || i >= cs.length) throw new Error("Grafik analizi için yeterli mum yok");
  const c = cs[i];
  const atr = ctx.atr[i];
  const structure = structureAt(ctx, i);
  const trend = trendAt(ctx, i, structure);
  const vol = volumeAt(ctx, i);
  const sr = supportResistance(levelsAt(ctx, i, atr), c.close);
  const patterns = [
    ...candlePatterns(ctx, i),
    ...doublePatterns(ctx, i, atr),
    ...headShoulders(ctx, i, atr),
    ...breakoutPatterns(ctx, i, atr),
    ...reversalPatterns(ctx, i, structure),
  ];
  if (vol.state === "ANOMALY" || vol.state === "SPIKE") {
    const dir = c.close > c.open ? 1 : c.close < c.open ? -1 : 0;
    patterns.push({ type: vol.state === "ANOMALY" ? "VOLUME_ANOMALY" : "VOLUME_SPIKE", dir, index: i, time: c.closeTime, status: "CONFIRMED", detail: `hacim 20 mum ortalamasının ${vol.ratio}× katı (z ${vol.z})` });
  }
  for (const p of patterns) {
    p.label = PATTERN_LABEL[p.type];
    p.weight = PATTERN_WEIGHT[p.type] ?? 0;
  }
  const bbU = ctx.bb.upper[i];
  const bbL = ctx.bb.lower[i];
  const indicators = {
    ema20: ctx.ema20[i],
    ema50: ctx.ema50[i],
    ema200: ctx.ema200[i],
    rsi: ctx.rsi[i],
    macd: { line: ctx.macd.line[i], signal: ctx.macd.signal[i], hist: ctx.macd.hist[i] },
    atr,
    bb: { mid: ctx.bb.mid[i], upper: bbU, lower: bbL, pctB: bbU > bbL ? round((c.close - bbL) / (bbU - bbL), 3) : null, width: ctx.bb.mid[i] ? round((bbU - bbL) / ctx.bb.mid[i], 4) : null },
    volume: vol,
  };
  const swing = cs.slice(Math.max(0, i - STOP.swingLookback + 1), i + 1);
  const base = {
    index: i,
    openTime: c.openTime,
    closeTime: c.closeTime,
    close: c.close,
    indicators,
    trend,
    levels: sr,
    patterns,
    confirmed: patterns.filter((p) => p.status === "CONFIRMED"),
    pending: patterns.filter((p) => p.status === "PENDING"),
    swingLow: Math.min(...swing.map((x) => x.low)),
    swingHigh: Math.max(...swing.map((x) => x.high)),
    candle: { open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume },
  };
  return { ...base, decision: decide(base) };
}

// Convenience: validate, then analyse the last closed candle.
export function analyzeChart(candles, tfMs, now = Date.now()) {
  const v = validateCandles(candles, tfMs, now);
  if (!v.ok) return { ok: false, issues: v.issues, analysis: null };
  const ctx = buildContext(v.candles);
  return { ok: true, issues: v.issues, analysis: analyzeAt(ctx, v.candles.length - 1), candles: v.candles, ctx };
}

// ---------------------------------------------------------------------------
// Decision engine
// ---------------------------------------------------------------------------

export const DECISION_RULES = { minComposite: 0.35, minRR: 1.5, minVolume: 0.3, rsiLongMax: 75, rsiShortMin: 25 };

// One piece of market evidence is counted once. Confirmed patterns of the same direction that come from the
// same closed candle (e.g. an engulfing candle that is also the breakout candle) or from the same price level
// within EVIDENCE_LEVEL_ATR (e.g. a double-bottom neckline break, the breakout and the retest of that very
// level) are one evidence group; only its strongest pattern contributes. Only CONFIRMED patterns with a direction
// and a weight are evidence — PENDING (ONAYSIZ) and FAILED (REDDEDİLDİ) patterns never are.
export const EVIDENCE_LEVEL_ATR = 0.5;
export function evidenceGroups(patterns, atr) {
  const list = (patterns ?? []).filter((p) => p && p.status === "CONFIRMED" && p.dir && (p.weight ?? PATTERN_WEIGHT[p.type] ?? 0) > 0);
  const w = (p) => p.weight ?? PATTERN_WEIGHT[p.type] ?? 0;
  const tol = Number.isFinite(atr) && atr > 0 ? EVIDENCE_LEVEL_ATR * atr : 0;
  const groups = [];
  for (const p of [...list].sort((x, y) => w(y) - w(x))) {
    const g = groups.find((g) =>
      g.dir === p.dir &&
      g.members.some((q) => (Number.isFinite(p.index) && p.index === q.index) || (tol > 0 && Number.isFinite(p.level) && Number.isFinite(q.level) && Math.abs(p.level - q.level) <= tol)),
    );
    if (g) g.members.push(p);
    else groups.push({ dir: p.dir, primary: p, weight: w(p), members: [p] });
  }
  return groups.map((g) => ({ ...g, duplicates: g.members.slice(1) }));
}

function sideScores(a, d) {
  const ind = a.indicators;
  const trendAlign = clamp(d * a.trend.score, -1, 1);
  let pat = 0;
  const support = [];
  const against = [];
  const duplicates = [];
  for (const g of evidenceGroups(a.confirmed, ind.atr)) {
    pat += g.dir * d * g.weight;
    (g.dir === d ? support : against).push(g.primary);
    for (const q of g.duplicates) duplicates.push({ pattern: q, of: g.primary });
  }
  const patAlign = clamp(pat, -1, 1);
  const hist = ind.macd.hist ?? 0;
  const rsiComp = Number.isFinite(ind.rsi) ? clamp((ind.rsi - 50) / 20, -1, 1) : 0;
  const momAlign = clamp(d * (0.5 * Math.sign(hist) + 0.5 * rsiComp), -1, 1);
  const candleDir = Math.sign(a.candle.close - a.candle.open);
  const ratio = ind.volume.ratio ?? 0;
  const volume = ratio >= 1 ? (candleDir === d ? 1 : 0.3) : ratio >= 0.8 && candleDir === d ? 0.3 : 0;
  const dirStr = d === 1 ? "LONG" : "SHORT";
  const levels = Number.isFinite(ind.atr) && ind.atr > 0 ? tradeLevels(dirStr, a.close, ind.atr, a.swingLow, a.swingHigh) : null;
  let rr = null;
  let target = null;
  if (levels) {
    const opp = d === 1 ? a.levels.resistance : a.levels.support;
    const next = opp.filter((l) => d * (l.price - a.close) >= 0.5 * levels.risk).sort((x, y) => d * (x.price - y.price))[0];
    target = next ? next.price : levels.tp2;
    rr = round(Math.min(Math.abs(target - a.close), 3 * levels.risk) / levels.risk, 2);
  }
  const composite = 0.35 * trendAlign + 0.3 * patAlign + 0.2 * momAlign + 0.15 * (volume * 2 - 1);
  const confidence = Math.round(100 * clamp(0.3 * Math.max(0, trendAlign) + 0.3 * Math.max(0, patAlign) + 0.15 * Math.max(0, momAlign) + 0.15 * volume + 0.1 * Math.min((rr ?? 0) / 3, 1), 0, 1));
  return { d, dir: dirStr, trendAlign, patAlign, momAlign, volume, rr, target, levels, composite, confidence, support, against, duplicates };
}

// LONG / SHORT only when trend (or a confirmed reversal), a confirmed pattern, volume and risk/reward agree.
export function decide(a) {
  const L = sideScores(a, 1);
  const S = sideScores(a, -1);
  const best = L.composite >= S.composite ? L : S;
  const R = DECISION_RULES;
  const blockers = [];
  const reversal = best.support.some((p) => REVERSAL_TYPES.has(p.type));
  if (best.composite < R.minComposite) blockers.push(`Toplam yön skoru zayıf (${best.composite.toFixed(2)} < ${R.minComposite})`);
  if (best.trendAlign <= 0 && !reversal) blockers.push(`Trend ${best.dir} yönünü desteklemiyor ve onaylı dönüş formasyonu yok`);
  if (best.patAlign <= 0) blockers.push(best.against.length ? "Ters yönde onaylı formasyon var" : `${best.dir} yönünde onaylı formasyon yok`);
  if (best.volume < R.minVolume) blockers.push("Hacim onayı yok");
  if (best.rr === null || best.rr < R.minRR) blockers.push(`Risk/ödül yetersiz (${best.rr ?? "—"} < ${R.minRR})`);
  const rsi = a.indicators.rsi;
  if (best.d === 1 && rsi >= R.rsiLongMax) blockers.push(`RSI ${rsi.toFixed(1)}: aşırı alım`);
  if (best.d === -1 && rsi <= R.rsiShortMin) blockers.push(`RSI ${rsi.toFixed(1)}: aşırı satım`);
  const action = blockers.length ? "BEKLE" : best.dir;
  const ind = a.indicators;
  const reasons = [
    `Trend: ${a.trend.label} (skor ${a.trend.score}; EMA 20/50/200 ${ind.ema20 > ind.ema50 ? "20>50" : "20<50"}, ${ind.ema50 > ind.ema200 ? "50>200" : "50<200"}; yapı ${a.trend.labels.map((l) => STRUCT_TR[l]).join(" + ") || "belirsiz"})`,
    ...best.support.map((p) => `${best.dir} lehine: ${p.label} — ${p.detail}`),
    ...best.against.map((p) => `Ters yönde: ${p.label} — ${p.detail}`),
    ...best.duplicates.map((x) => `Aynı kanıt, bir kez sayıldı: ${x.pattern.label} → ${x.of.label} ile aynı ${Number.isFinite(x.pattern.index) && x.pattern.index === x.of.index ? "mum" : "seviye"}`),
    ...a.pending.filter((p) => p.dir).map((p) => `Doğrulanmamış (sinyale dahil değil): ${p.label} — ${p.detail}`),
    `RSI 14: ${Number.isFinite(rsi) ? rsi.toFixed(1) : "—"} · MACD histogram ${ind.macd.hist >= 0 ? "pozitif" : "negatif"} · Bollinger %B ${ind.bb.pctB ?? "—"}`,
    `Hacim: ${ind.volume.label} (${ind.volume.ratio ?? "—"}× 20 mum ortalaması)`,
    best.rr !== null ? `Risk/ödül ${best.rr} (hedef ${round(best.target, 8)} — en yakın ${best.d === 1 ? "direnç" : "destek"} veya 2R)` : "Risk/ödül hesaplanamadı",
  ];
  return {
    action,
    candidate: best.dir,
    scores: {
      confidence: best.confidence,
      patternAlignment: Math.round(100 * Math.max(0, best.patAlign)),
      trend: Math.round(100 * best.trendAlign),
      momentum: Math.round(100 * best.momAlign),
      volume: Math.round(100 * best.volume),
      riskReward: best.rr,
      composite: round(best.composite, 3),
      // Confirmed patterns that were the same evidence as a stronger one and therefore not counted again.
      duplicateEvidence: best.duplicates.length,
    },
    scoreNote: SCORE_NOTE,
    levels: action === "BEKLE" ? null : best.levels,
    target: action === "BEKLE" ? null : round(best.target, 8),
    primaryPattern: [...best.support].sort((x, y) => y.weight - x.weight)[0]?.type ?? null,
    reasons,
    blockers,
  };
}

// Compact, JSON-friendly summary for storage and the dashboard.
export function summarizeChart(a) {
  if (!a) return null;
  // `checks` (fake breakouts): the mathematical verification, shown in the panel.
  const pat = (p) => ({ type: p.type, label: p.label, dir: p.dir, status: p.status, statusLabel: STATUS_TR[p.status], detail: p.detail, level: p.level ?? null, time: p.time, ...(p.checks ? { checks: p.checks, barsBeyond: p.barsBeyond, breakTime: p.breakTime } : {}) });
  return {
    openTime: a.openTime,
    closeTime: a.closeTime,
    close: a.close,
    trend: a.trend,
    indicators: a.indicators,
    support: a.levels.support.map((l) => ({ price: round(l.price, 8), touches: l.touches })),
    resistance: a.levels.resistance.map((l) => ({ price: round(l.price, 8), touches: l.touches })),
    nearestSupport: a.levels.nearestSupport ? round(a.levels.nearestSupport.price, 8) : null,
    nearestResistance: a.levels.nearestResistance ? round(a.levels.nearestResistance.price, 8) : null,
    patterns: a.patterns.map(pat),
    decision: a.decision,
  };
}
