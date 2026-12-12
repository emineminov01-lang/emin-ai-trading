// Independent reference implementation of the candidate-V1 research run (the in-memory sensitivity script of
// 2026-12-11, base configuration), kept separate from netlify/shadow so the shadow engine can be checked against
// it trade ID by trade ID. Differences from the shadow engine are deliberate implementation choices only:
// chart levels come from ONE context over the full history (the engine uses the 999-candle window), signals are
// pre-computed in a first pass, and a stop exit is timed at the middle of the candle.
import { analyzeCandles } from "../public/js/engine.js";
import { analyzeAt, buildContext } from "../public/js/chart-patterns.js";
import { markPriceCheck } from "../public/js/verify.js";
import { FUTURES_TICK, roundToTick } from "../public/js/futures.js";

const H = 3600_000;
const W = 999;
const CFG = { N: 15, buf: 1, max: 4, expiry: 48, fee: 0.05, slip: 0.02 };

export function referenceSymbol({ symbol: s, candles: C, marks: M, funding: F }) {
  const n = C.length;
  const markIdx = new Map(M.map((c, i) => [c.openTime, i]));
  const gapAt = new Uint8Array(n);
  for (let i = 1; i < n; i++) if (C[i].openTime - C[i - 1].openTime !== H) gapAt[i] = 1;
  const gapPrefix = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) gapPrefix[i + 1] = gapPrefix[i] + gapAt[i];
  const ctx = buildContext(C);
  const dirs = new Array(n).fill(null);
  const sigAt = new Map();
  for (let i = W - 1; i < n; i++) {
    const a = analyzeCandles(C.slice(i - W + 1, i + 1));
    dirs[i] = a.direction;
    if ((a.direction === "LONG" || a.direction === "SHORT") && dirs[i - 1] !== null && dirs[i - 1] !== a.direction) {
      const contOk = gapPrefix[i + 1] - gapPrefix[i - 260 + 1] === 0;
      const mi = markIdx.get(C[i].openTime);
      const mk = mi !== undefined && mi >= 400 ? M.slice(Math.max(0, mi - W + 1), mi + 1) : null;
      const mc = markPriceCheck({ entry: a.entry, candleOpenTime: a.candleOpenTime }, a, mk);
      const lv = analyzeAt(ctx, i).levels;
      sigAt.set(i, { dir: a.direction, close: a.entry, atr: a.atr, contOk, markOk: mc.ok !== false, res: lv.resistance.map((l) => ({ p: l.price, t: l.touches })), sup: lv.support.map((l) => ({ p: l.price, t: l.touches })) });
    }
  }
  const tick = FUTURES_TICK[s];
  const out = [];
  let pos = null;
  const exit = (px, t, why) => {
    const sd = pos.dir === "LONG" ? 1 : -1;
    const gross = (sd * (px - pos.entry)) / pos.risk;
    const cost = (((CFG.fee + CFG.slip) / 100) * (pos.entry + px)) / pos.risk;
    let fund = 0;
    for (const f of F) if (f.t > pos.entryT && f.t <= t) fund += (-sd * f.rate * (f.mark ?? M[markIdx.get(Math.floor(f.t / H) * H)]?.open ?? pos.entry)) / pos.risk;
    out.push({ id: pos.id, symbol: s, dir: pos.dir, entryTime: pos.entryT, why, gross, net: gross - cost + fund });
    pos = null;
  };
  for (let k = 0; k < n; k++) {
    if (pos && k >= pos.e) {
      const c = C[k];
      const L = pos.dir === "LONG";
      if (k > pos.e && (L ? c.open <= pos.stop : c.open >= pos.stop)) exit(c.open, c.openTime, "GAP_STOP");
      else if (L ? c.low <= pos.stop : c.high >= pos.stop) exit(pos.stop, c.openTime + 1800_000, "STOP");
      else if (k === pos.e + CFG.expiry - 1) exit(c.close, c.closeTime, "EXPIRED");
    }
    const g = sigAt.get(k);
    if (!g || k + 1 >= n || !g.contOk || !g.markOk) continue;
    if (pos) {
      if (g.dir === pos.dir) continue;
      exit(C[k + 1].open, C[k + 1].openTime, "REVERSED");
    }
    const sd = g.dir === "LONG" ? 1 : -1;
    const w = C.slice(k - CFG.N + 1, k + 1);
    const level = (sd === 1 ? Math.min(...w.map((x) => x.low)) : Math.max(...w.map((x) => x.high))) - sd * CFG.buf * g.atr;
    let rk = sd * (g.close - level);
    if (rk > CFG.max * g.atr) rk = CFG.max * g.atr;
    const opp = (sd === 1 ? g.res : g.sup).filter((l) => l.t >= 2 && sd * (l.p - g.close) > 0).sort((a, b) => Math.abs(a.p - g.close) - Math.abs(b.p - g.close))[0];
    if (opp && rk > 0 && Math.abs(opp.p - g.close) / rk < 1) continue;
    const entry = C[k + 1].open;
    let risk = sd * (entry - level);
    if (risk > CFG.max * g.atr) risk = CFG.max * g.atr;
    if (!(risk > 0)) continue;
    const stop = roundToTick(entry - sd * risk, tick, sd === 1 ? "down" : "up");
    risk = Math.abs(entry - stop);
    if (!(risk > 0)) continue;
    pos = { id: `V1-${s}-1h-${C[k].openTime}`, dir: g.dir, e: k + 1, entry, stop, risk, entryT: C[k + 1].openTime };
  }
  return out;
}
