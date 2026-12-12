// KM3 research — signal candidates of the live EMIN AI 1h futures engine, produced by the LIVE functions themselves.
//
// For every closed 1h candle k the live collector's decision is reproduced:
//   evaluateFutures(symbol, "1h", closed, price, now)   (public/js/futures.js, unchanged)
//   assessSignal(sig, closed, analysis, { mark, ... })  (public/js/signal-quality.js, unchanged; hard checks decide)
// with   closed = the 999 closed candles ending at k (the live request asks for 1000 candles, the last one is open)
//        mark   = the 999 closed mark-price candles ending at k (independent series of MATH_VERIFIED)
//        now    = 1 s after candle k closed, price = open of candle k+1 (the first traded price after the close)
// Every first-appearance signal is returned with `qualified` (all hard checks passed). A, B and C use only qualified
// signals; A0 (diagnostic: the engine before the checklist went live on 2026-12-11 20:52 UTC) uses all of them.
// Nothing after the close of candle k is used except that entry price. Vision AI and the higher-timeframe trend are
// soft checks (they only change the score) and are not available historically, so they are left out.
import { STOP, analyzeCandles } from "../../public/js/engine.js";
import { evaluateFutures } from "../../public/js/futures.js";
import { assessSignal, VISION_SOURCE_FUTURES } from "../../public/js/signal-quality.js";
import { H } from "./spec.mjs";

export const WINDOW = 999;

export function signalCandidates(data, { from = WINDOW, to = data.candles.length - 1, onProgress } = {}) {
  const { symbol, candles, marks } = data;
  const out = [];
  const stats = { evaluated: 0, rawDirection: 0, firstAppearance: 0, drift: 0, levels: 0, quality: {}, qualified: 0 };
  for (let k = Math.max(from, WINDOW); k < Math.min(to, candles.length - 1); k++) {
    const closed = candles.slice(k - WINDOW + 1, k + 1);
    // cheap pre-filter: only a LONG / SHORT direction on candle k can become a signal (evaluateFutures decides)
    const a = analyzeCandles(closed);
    stats.evaluated++;
    if (a.direction !== "LONG" && a.direction !== "SHORT") continue;
    stats.rawDirection++;
    const next = candles[k + 1];
    if (next.openTime !== candles[k].openTime + H) continue;
    const now = next.openTime + 1000;
    const ev = evaluateFutures(symbol, "1h", closed, { price: next.open, time: now }, now);
    if (ev.state !== "SIGNAL") {
      const why = ev.reasons?.[0] ?? "";
      if (why.includes("önceki mumdan beri")) continue;
      stats.firstAppearance++;
      if (why.includes("ATR'den fazla")) stats.drift++;
      else if (why.includes("Seviyeler")) stats.levels++;
      continue;
    }
    stats.firstAppearance++;
    const sig = ev.signal;
    const mark = marks.slice(k - WINDOW + 1, k + 1);
    const q = assessSignal(sig, closed, ev.analysis, { higher: null, second: null, mark, vision: null, visionSource: VISION_SOURCE_FUTURES, now });
    if (!q.ok) for (const f of q.failed) stats.quality[f] = (stats.quality[f] ?? 0) + 1;
    else stats.qualified++;
    // structural stop distance before the live 1–3 ATR clamp (for the wide-stop filter of C)
    const swing = closed.slice(-STOP.swingLookback);
    const s = sig.dir === "LONG" ? 1 : -1;
    const level = s === 1 ? Math.min(...swing.map((c) => c.low)) - STOP.bufferAtr * sig.atr : Math.max(...swing.map((c) => c.high)) + STOP.bufferAtr * sig.atr;
    const structPct = ((s * (sig.entry - level)) / sig.entry) * 100;
    out.push({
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
      structPct,
      atrPct: (sig.atr / sig.entry) * 100,
      score: q.score,
      // false = a hard check of the current checklist failed (kept only for the diagnostic pre-checklist variant A0)
      qualified: q.ok,
      failed: q.failed,
    });
    if (onProgress && out.length % 250 === 0) onProgress(symbol, k);
  }
  return { signals: out, stats };
}
