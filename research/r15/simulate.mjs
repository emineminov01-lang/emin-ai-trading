// R15 research — trade simulation of 15m-A and its filter variants on closed 15m candles (pure: no network,
// database, Blobs or Telegram).
//
// Per market, candle by candle: (1) the open position is advanced with candle k, (2) a qualified signal of candle k
// that the variant accepts is handled like the live collector does: same direction as the open position → ignored;
// opposite → the open position closes at the new entry (open of k+1) and the new one opens there. Signals rejected by
// a variant do not exist for it (they neither open nor reverse).
//
// Exits are the live rules via the LIVE trackFutures() on each 15m candle; a 15m candle in which the stop and a
// target (or a target and the stop it moves to) are both touched is tracked on its real 1m candles (M1) or with the
// stop first (CONS). Costs: fee and slippage per side on the entry and on each exit piece at its own price and market
// session; real funding on the part still open at each funding time.
import { TARGET_SHARES, newFuturesRecord, trackFutures } from "../../public/js/futures.js";
import { costCheck, costModel, marketSession, sessionCheck } from "../../public/js/risk-filters.js";
import { ambiguousA, closeRec, fundingBetween } from "../km3/simulate.mjs";
import { minuteCandles } from "./data.mjs";
import { M15, SPEC } from "./spec.mjs";

const advTouch = (s, c, level) => (s === 1 ? c.low <= level : c.high >= level);
const favTouch = (s, c, level) => (s === 1 ? c.high >= level : c.low <= level);
const stopStatus = (rec) => (!rec.hits[0] ? "SL" : !rec.hits[1] ? "BE_TP1" : "PS_TP2");

export function open15(sig) {
  const rec = newFuturesRecord({ ...sig, id: `${sig.symbol}-15m-${sig.signalOpen}`, tf: "15m", time: sig.entryTime, candleOpenTime: sig.signalOpen, validUntil: sig.entryTime + SPEC.A.validityMs });
  rec.entryTime = sig.entryTime;
  rec.hitTimes = [null, null, null];
  rec.ambiguous = 0;
  rec.resolved = 0;
  return rec;
}

function noteHits(rec, events) {
  for (const e of events) if (e.type === "TP1" || e.type === "TP2") rec.hitTimes[e.type === "TP1" ? 0 : 1] = e.time;
  if (rec.status === "TP3") rec.hitTimes[2] = rec.closedAt;
}

function consCandle(rec, c) {
  const s = rec.dir === "LONG" ? 1 : -1;
  const tps = [rec.tp1, rec.tp2, rec.tp3];
  if (advTouch(s, c, rec.stop)) return closeRec(rec, stopStatus(rec), rec.stop, c.closeTime);
  for (let i = 0; i < 3; i++) {
    if (rec.hits[i] || !favTouch(s, c, tps[i])) continue;
    rec.hits[i] = true;
    rec.hitTimes[i] = c.closeTime;
    if (i === 2) return closeRec(rec, "TP3", rec.tp3, c.closeTime);
    rec.stop = i === 0 ? rec.entry : rec.tp1;
    if (advTouch(s, c, rec.stop)) return closeRec(rec, stopStatus(rec), rec.stop, c.closeTime);
  }
  rec.lastEval = c.openTime;
}

export function step15(rec, c, mode, ctx) {
  if (rec.status !== "OPEN" || c.openTime < rec.entryTime) return;
  const s = rec.dir === "LONG" ? 1 : -1;
  if (c.openTime >= rec.validUntil) return closeRec(rec, "EXPIRED", c.open, c.openTime);
  if (c.openTime > rec.entryTime && (s === 1 ? c.open <= rec.stop : c.open >= rec.stop)) {
    rec.gap = true;
    return closeRec(rec, stopStatus(rec), c.open, c.openTime);
  }
  if (!ambiguousA(rec, c)) return noteHits(rec, trackFutures(rec, [c]));
  rec.ambiguous++;
  if (mode === "M1") {
    const mins = minuteCandles(ctx.minutes, rec.symbol, c.openTime);
    if (mins) {
      rec.resolved++;
      noteHits(rec, trackFutures(rec, mins));
      if (rec.status === "OPEN") rec.lastEval = c.openTime + M15 - 60_000;
      return;
    }
    ctx.missing?.add(`${rec.symbol}:${c.openTime}`);
  }
  consCandle(rec, c);
}

const slipAt = (symbol, t) => costModel({ symbol, time: t }, { session: marketSession(symbol, t) }).slippagePct;

export function settle(rec, funding) {
  const s = rec.dir === "LONG" ? 1 : -1;
  const tps = [rec.tp1, rec.tp2, rec.tp3];
  const fee = SPEC.costs.feePct / 100;
  let exitNotional = 0;
  let slip = (slipAt(rec.symbol, rec.entryTime) / 100) * rec.entry;
  let open = 1;
  rec.hits.forEach((h, i) => {
    if (!h) return;
    exitNotional += TARGET_SHARES[i] * tps[i];
    slip += (slipAt(rec.symbol, rec.hitTimes[i] ?? rec.closedAt) / 100) * TARGET_SHARES[i] * tps[i];
    open -= TARGET_SHARES[i];
  });
  exitNotional += open * rec.exit;
  slip += (slipAt(rec.symbol, rec.closedAt) / 100) * open * rec.exit;
  const feeR = (fee * (rec.entry + exitNotional)) / rec.risk;
  const slipR = slip / rec.risk;
  let fundingR = 0;
  let fundingEvents = 0;
  for (const f of fundingBetween(funding, rec.entryTime, rec.closedAt)) {
    let share = 1;
    rec.hitTimes.forEach((t, i) => (share -= t !== null && t < f.t ? TARGET_SHARES[i] : 0));
    fundingR += (-s * f.rate * (f.mark ?? rec.entry) * share) / rec.risk;
    fundingEvents++;
  }
  // the live engine's own cost figure for the same trade (entry price twice, fixed 0.05 % + 0.02 %)
  const liveCostR = (2 * 0.07 * rec.entry) / 100 / rec.risk;
  const costR = feeR + slipR;
  return {
    grossR: rec.r,
    feeR,
    slipR,
    costR,
    fundingR,
    fundingEvents,
    liveCostR,
    netR: rec.r - costR + fundingR,
    net2x: rec.r - SPEC.costs.stress * costR + fundingR,
    netNoFunding: rec.r - costR,
    exit: rec.exit,
    exitTime: rec.closedAt,
    status: rec.status,
    hits: rec.hits.slice(),
    gap: !!rec.gap,
  };
}

// Whether a variant takes a qualified signal. Returns { ok, why }.
export function accepts(variant, sig) {
  if (!sig.qualified) return { ok: false, why: "CHECKLIST" };
  const against = sig.mtf === "WARN";
  if (variant.onlyAgainst && !against) return { ok: false, why: "NOT_AGAINST" };
  if (variant.trend && against) return { ok: false, why: "TREND_AGAINST" };
  if (variant.session) {
    const sc = sessionCheck({ symbol: sig.symbol, time: sig.entryTime, candleOpenTime: sig.signalOpen }, { allowExtended: variant.session === "EXT" });
    if (!sc.ok) return { ok: false, why: "SESSION_CLOSED" };
  }
  if (variant.cost != null) {
    const cc = costCheck({ symbol: sig.symbol, entry: sig.entry, risk: sig.risk, tp1: sig.tp1, time: sig.entryTime }, { maxCostR: variant.cost });
    if (!cc.ok) return { ok: false, why: "COST" };
  }
  return { ok: true };
}

export function simulate(data, signals, variant, mode, ctx) {
  const { symbol, candles, funding } = data;
  const byK = new Map(signals.map((s) => [s.k, s]));
  const trades = [];
  const filtered = {};
  let pos = null;
  const finish = (p) =>
    trades.push({ variant: variant.id, symbol, dir: p.dir, signalOpen: p.signalOpen, entryTime: p.entryTime, entry: p.entry, risk: p.risk, riskPct: (p.risk / p.entry) * 100, riskAtr: p.risk / p.atr, mtf: p.mtf, ambiguous: p.ambiguous, resolved: p.resolved, ...settle(p, funding) });
  const first = signals.length ? signals[0].k : candles.length;
  for (let k = first; k < candles.length; k++) {
    if (pos) {
      step15(pos, candles[k], mode, ctx);
      if (pos.status !== "OPEN") {
        finish(pos);
        pos = null;
      }
    }
    const sig = byK.get(k);
    if (!sig) continue;
    const acc = accepts(variant, sig);
    if (!acc.ok) {
      filtered[acc.why] = (filtered[acc.why] ?? 0) + 1;
      continue;
    }
    if (pos && pos.dir === sig.dir) {
      filtered.SAME_DIR = (filtered.SAME_DIR ?? 0) + 1;
      continue;
    }
    if (pos) {
      closeRec(pos, "REVERSED", sig.entry, sig.entryTime);
      finish(pos);
      pos = null;
    }
    pos = open15(sig);
    pos.mtf = sig.mtf;
  }
  return { trades, filtered, open: pos ? 1 : 0 };
}
