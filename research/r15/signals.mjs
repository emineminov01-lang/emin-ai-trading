// R15 research — 15m signal candidates of the LIVE engine, produced by the live functions themselves.
//
// For every closed 15m candle k the live collector's decision is reproduced:
//   evaluateFutures(symbol, "15m", closed, price, now)    (public/js/futures.js, unchanged)
//   assessSignal(sig, closed, analysis, { higher, mark })  (public/js/signal-quality.js, unchanged; hard checks decide)
// with   closed = the 999 closed 15m candles ending at k
//        mark   = the 999 closed 15m mark-price candles ending at the same candle (independent series of MATH_VERIFIED)
//        higher = higherTrend() of the last 300 1h candles that had CLOSED at `now` (no 1h candle that is still open)
//        now    = 1 s after candle k closed, price = open of candle k+1
// Nothing after `now` is used. The leakage test (tests/r15-research.test.mjs) changes every candle after k and checks
// that the decision for k does not change.
import { analyzeCandles } from "../../public/js/engine.js";
import { evaluateFutures } from "../../public/js/futures.js";
import { assessSignal, higherTrend, VISION_SOURCE_FUTURES } from "../../public/js/signal-quality.js";
import { M15 } from "./spec.mjs";

export const WINDOW = 999;
export const HTF_CANDLES = 300;

// Index of the last element with closeTime < t (arrays sorted by openTime), or -1.
export function lastClosedBefore(list, t) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (list[m].closeTime < t) lo = m + 1;
    else hi = m;
  }
  return lo - 1;
}

// Decision for candle k alone (exported for the leakage test). Returns null when there is no first-appearance signal.
export function decideAt(data, k, markIdx) {
  const { symbol, candles, marks, hours } = data;
  if (k < WINDOW - 1 || k + 1 >= candles.length) return null;
  const next = candles[k + 1];
  if (next.openTime !== candles[k].openTime + M15) return null;
  const closed = candles.slice(k - WINDOW + 1, k + 1);
  const a = analyzeCandles(closed);
  if (a.direction !== "LONG" && a.direction !== "SHORT") return null;
  const now = next.openTime + 1000;
  const ev = evaluateFutures(symbol, "15m", closed, { price: next.open, time: now }, now);
  if (ev.state !== "SIGNAL") return { rejected: ev.reasons?.[0] ?? "" };
  const sig = ev.signal;
  const mi = markIdx.get(candles[k].openTime);
  const mark = mi !== undefined && mi >= WINDOW - 1 ? marks.slice(mi - WINDOW + 1, mi + 1) : null;
  const hi = lastClosedBefore(hours, now);
  const higher = hi >= 0 ? higherTrend(hours.slice(Math.max(0, hi - HTF_CANDLES + 1), hi + 1), "1h", now) : null;
  const q = assessSignal(sig, closed, ev.analysis, { higher, second: null, mark, vision: null, visionSource: VISION_SOURCE_FUTURES, visionNote: "tarihsel araştırma", now });
  const mtf = q.checks.find((c) => c.id === "MTF_ALIGNED")?.status ?? "NA";
  return {
    symbol,
    k,
    signalOpen: candles[k].openTime,
    entryTime: next.openTime,
    dir: sig.dir,
    entry: sig.entry,
    sl: sig.sl,
    tp1: sig.tp1,
    tp2: sig.tp2,
    tp3: sig.tp3,
    risk: sig.risk,
    rr: sig.rr,
    atr: sig.atr,
    riskPct: sig.riskPct,
    riskAtr: sig.risk / sig.atr,
    score: q.score,
    qualified: q.ok,
    failed: q.failed,
    mtf, // PASS = with the closed 1h trend, WARN = against it, NA = 1h trend not available
    higherTrend: higher?.trend ?? null,
    higherCandle: higher?.candleOpenTime ?? null,
  };
}

export function signalCandidates(data, { from, to }) {
  const markIdx = new Map(data.marks.map((m, i) => [m.openTime, i]));
  const out = [];
  const stats = { evaluated: 0, firstAppearance: 0, qualified: 0, failed: {}, noMark: 0 };
  for (let k = WINDOW - 1; k < data.candles.length - 1; k++) {
    const t = data.candles[k].openTime;
    if (t < from || t >= to) continue;
    stats.evaluated++;
    const d = decideAt(data, k, markIdx);
    if (!d || d.rejected !== undefined) {
      if (d && !String(d.rejected).includes("önceki mumdan beri")) stats.firstAppearance++;
      continue;
    }
    stats.firstAppearance++;
    if (!markIdx.has(t)) stats.noMark++;
    if (d.qualified) stats.qualified++;
    else for (const f of d.failed) stats.failed[f] = (stats.failed[f] ?? 0) + 1;
    out.push(d);
  }
  return { signals: out, stats };
}
