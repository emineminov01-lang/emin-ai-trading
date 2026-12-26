// KM3 research — trade simulation of A, B and C on closed 1h candles (pure: no network, database, Blobs or Telegram).
//
// Per coin, candle by candle (k = 0 … n−1):
//   1) the open position is advanced with candle k (exits first),
//   2) a qualified signal of candle k that the variant accepts is handled like the live collector does:
//        same direction as the open position → ignored; opposite → the open position closes at the new entry
//        (open of k+1) and the new one opens there.
// Signals rejected by a variant (trend filter, wide stop) do not exist for that variant: they neither open nor reverse.
//
// A / B exits are the live rules. Non-ambiguous hours are tracked by the LIVE trackFutures() on the 1h candle itself;
// ambiguous hours (stop and a target, or a target and the stop it moves to, touched in the same hour) are tracked by
// trackFutures() on that hour's real 1m candles (mode M1), or bounded by CONS / OPT.
import { FUTURES_TICK, TARGET_SHARES, newFuturesRecord, roundToTick, trackFutures } from "../../public/js/futures.js";
import { minuteCandles } from "./data.mjs";
import { decisionTime, trendAllows, trendAt } from "./daily-trend.mjs";
import { trend4hAt } from "./four-hour-trend.mjs";
import { H, SPEC } from "./spec.mjs";

const PCT = (SPEC.costs.feePct + SPEC.costs.slippagePct) / 100;

// Funding events with entryTime < t <= exitTime (funding is sorted by time).
export function fundingBetween(funding, from, to) {
  let lo = 0;
  let hi = funding.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (funding[m].t <= from) lo = m + 1;
    else hi = m;
  }
  const out = [];
  for (let i = lo; i < funding.length && funding[i].t <= to; i++) out.push(funding[i]);
  return out;
}

// ------------------------------------------------------------------ helpers shared by A and C
const crossesDown = (low, level) => low <= level;
const crossesUp = (high, level) => high >= level;
const advTouch = (s, c, level) => (s === 1 ? crossesDown(c.low, level) : crossesUp(c.high, level));
const favTouch = (s, c, level) => (s === 1 ? crossesUp(c.high, level) : crossesDown(c.low, level));

// ------------------------------------------------------------------ A / B (live exits)
const realizedR = (rec) => rec.hits.reduce((sum, h, i) => sum + (h ? TARGET_SHARES[i] * rec.rr[i] : 0), 0);
const remainingShare = (rec) => rec.hits.reduce((sum, h, i) => sum - (h ? TARGET_SHARES[i] : 0), 1);

// Same formula as the live close() in public/js/futures.js (not exported there); checked against expectedR() in tests.
export function closeRec(rec, status, exitPrice, time) {
  const s = rec.dir === "LONG" ? 1 : -1;
  rec.status = status;
  rec.exit = exitPrice;
  rec.closedAt = time;
  rec.r = Number((realizedR(rec) + remainingShare(rec) * ((s * (exitPrice - rec.entry)) / rec.risk)).toFixed(4));
}
const stopStatus = (rec) => (!rec.hits[0] ? "SL" : !rec.hits[1] ? "BE_TP1" : "PS_TP2");

export function openA(sig) {
  const rec = newFuturesRecord({ ...sig, id: `${sig.symbol}-1h-${sig.signalOpen}`, tf: "1h", time: sig.entryTime, validUntil: sig.entryTime + SPEC.A.validityHours * H });
  rec.entryTime = sig.entryTime;
  rec.hitTimes = [null, null, null];
  rec.ambiguousHours = 0;
  rec.resolvedHours = 0;
  return rec;
}

// Path of one hour is unknown when (a) the stop in force and an open target are both touched, or (b) a target is
// touched that moves the stop and the moved stop is touched too.
export function ambiguousA(rec, c) {
  const s = rec.dir === "LONG" ? 1 : -1;
  const tps = [rec.tp1, rec.tp2, rec.tp3];
  const touched = tps.map((tp, i) => !rec.hits[i] && favTouch(s, c, tp));
  if (!touched.some(Boolean)) return false;
  if (advTouch(s, c, rec.stop)) return true;
  const h1 = rec.hits[0] || touched[0];
  const h2 = rec.hits[1] || touched[1];
  const newStop = h2 ? rec.tp1 : h1 ? rec.entry : rec.stop;
  return newStop !== rec.stop && advTouch(s, c, newStop);
}

function noteHits(rec, events) {
  for (const e of events) if (e.type === "TP1" || e.type === "TP2") rec.hitTimes[e.type === "TP1" ? 0 : 1] = e.time;
  if (rec.status === "TP3") rec.hitTimes[2] = rec.closedAt;
}

// Bounded tracking of an ambiguous hour: CONS = adverse order, OPT = favourable order.
function boundA(rec, c, mode) {
  const s = rec.dir === "LONG" ? 1 : -1;
  const tps = [rec.tp1, rec.tp2, rec.tp3];
  if (mode === "CONS") {
    if (advTouch(s, c, rec.stop)) return closeRec(rec, stopStatus(rec), rec.stop, c.closeTime);
    for (let i = 0; i < 3; i++) {
      if (rec.hits[i] || !favTouch(s, c, tps[i])) continue;
      rec.hits[i] = true;
      rec.hitTimes[i] = c.closeTime;
      if (i === 2) return closeRec(rec, "TP3", rec.tp3, c.closeTime);
      rec.stop = i === 0 ? rec.entry : rec.tp1;
      if (advTouch(s, c, rec.stop)) return closeRec(rec, stopStatus(rec), rec.stop, c.closeTime);
    }
  } else {
    let any = false;
    for (let i = 0; i < 3; i++) {
      if (rec.hits[i] || !favTouch(s, c, tps[i])) continue;
      any = true;
      rec.hits[i] = true;
      rec.hitTimes[i] = c.closeTime;
      if (i === 2) return closeRec(rec, "TP3", rec.tp3, c.closeTime);
      rec.stop = i === 0 ? rec.entry : rec.tp1;
    }
    if (!any && advTouch(s, c, rec.stop)) return closeRec(rec, stopStatus(rec), rec.stop, c.closeTime);
  }
}

export function stepA(rec, c, mode, ctx) {
  if (rec.status !== "OPEN" || c.openTime < rec.entryTime) return;
  const s = rec.dir === "LONG" ? 1 : -1;
  // Live expiry: the 1m candle that closes ≥ 24 h after the signal, i.e. right after the hour that ends exactly 24 h
  // after the entry. The position is still open when that hour's signal is judged (same direction → ignored,
  // opposite → reversed) and otherwise closes at the next open.
  if (c.openTime >= rec.validUntil) return closeRec(rec, "EXPIRED", c.open, c.openTime);
  // gap through the stop between two hourly candles: filled at the open
  if (c.openTime > rec.entryTime && (s === 1 ? c.open <= rec.stop : c.open >= rec.stop)) {
    rec.gap = true;
    return closeRec(rec, stopStatus(rec), c.open, c.openTime);
  }
  if (!ambiguousA(rec, c)) {
    noteHits(rec, trackFutures(rec, [c]));
    return;
  }
  rec.ambiguousHours++;
  if (mode === "M1") {
    const rows = ctx.minutes?.[rec.symbol]?.[c.openTime];
    if (rows === undefined) ctx.missing?.add(`${rec.symbol}:${c.openTime}`);
    const mins = minuteCandles(ctx.minutes, rec.symbol, c.openTime);
    if (mins) {
      rec.resolvedHours++;
      noteHits(rec, trackFutures(rec, mins));
      rec.lastEval = c.openTime + H - 60_000;
      // a level touched by the 1h candle but not by its minutes (data mismatch) is left to the next hour, as live would
      return;
    }
    return boundA(rec, c, "CONS");
  }
  boundA(rec, c, mode);
}

function settleA(rec, funding, markOpenAt) {
  const s = rec.dir === "LONG" ? 1 : -1;
  const tps = [rec.tp1, rec.tp2, rec.tp3];
  let exitNotional = 0;
  rec.hits.forEach((h, i) => (exitNotional += h ? TARGET_SHARES[i] * tps[i] : 0));
  exitNotional += remainingShare(rec) * rec.exit;
  const costR = (PCT * (rec.entry + exitNotional)) / rec.risk;
  let fundingR = 0;
  for (const f of fundingBetween(funding, rec.entryTime, rec.closedAt)) {
    let open = 1;
    rec.hitTimes.forEach((t, i) => (open -= t !== null && t < f.t ? TARGET_SHARES[i] : 0));
    const mark = f.mark ?? markOpenAt(Math.floor(f.t / H) * H) ?? rec.entry;
    fundingR += (-s * f.rate * mark * open) / rec.risk;
  }
  return { grossR: rec.r, costR, fundingR, exit: rec.exit, exitTime: rec.closedAt, status: rec.status, hits: rec.hits.slice() };
}

// ------------------------------------------------------------------ C (fixed 2.5 % TP / SL, whole position)
export function openC(sig, hours) {
  const s = sig.dir === "LONG" ? 1 : -1;
  const tick = FUTURES_TICK[sig.symbol];
  const mode = s === 1 ? "down" : "up";
  const tp = roundToTick(sig.entry * (1 + (s * SPEC.C.takeProfitPct) / 100), tick, mode);
  const sl = roundToTick(sig.entry * (1 - (s * SPEC.C.stopLossPct) / 100), tick, mode);
  return { symbol: sig.symbol, dir: sig.dir, signalOpen: sig.signalOpen, entryTime: sig.entryTime, entry: sig.entry, tp, sl, risk: Math.abs(sig.entry - sl), expiry: sig.entryTime + hours * H, status: "OPEN", ambiguousHours: 0, resolvedHours: 0 };
}

const closeC = (pos, status, price, time) => Object.assign(pos, { status, exit: price, closedAt: time });

export function stepC(pos, c, mode, ctx) {
  if (pos.status !== "OPEN" || c.openTime < pos.entryTime) return;
  const s = pos.dir === "LONG" ? 1 : -1;
  if (c.openTime >= pos.expiry) return closeC(pos, "EXPIRED", c.open, c.openTime); // same timing as A
  if (c.openTime > pos.entryTime) {
    if (s === 1 ? c.open <= pos.sl : c.open >= pos.sl) return closeC(pos, "SL", c.open, c.openTime);
    if (s === 1 ? c.open >= pos.tp : c.open <= pos.tp) return closeC(pos, "TP", pos.tp, c.openTime);
  }
  const slT = advTouch(s, c, pos.sl);
  const tpT = favTouch(s, c, pos.tp);
  if (slT && tpT) {
    pos.ambiguousHours++;
    let first = mode === "OPT" ? "TP" : "SL";
    let t = c.closeTime;
    if (mode === "M1") {
      const rows = ctx.minutes?.[pos.symbol]?.[c.openTime];
      if (rows === undefined) ctx.missing?.add(`${pos.symbol}:${c.openTime}`);
      const mins = minuteCandles(ctx.minutes, pos.symbol, c.openTime);
      if (mins) {
        pos.resolvedHours++;
        for (const m of mins) {
          if (m.openTime < pos.entryTime) continue;
          const a = advTouch(s, m, pos.sl);
          const f = favTouch(s, m, pos.tp);
          if (a || f) {
            first = a ? "SL" : "TP"; // same minute → SL
            t = m.closeTime;
            break;
          }
        }
      }
    }
    return closeC(pos, first, first === "SL" ? pos.sl : pos.tp, t);
  }
  if (slT) return closeC(pos, "SL", pos.sl, c.closeTime);
  if (tpT) return closeC(pos, "TP", pos.tp, c.closeTime);
}

function settleC(pos, funding, markOpenAt) {
  const s = pos.dir === "LONG" ? 1 : -1;
  const grossR = (s * (pos.exit - pos.entry)) / pos.risk;
  const costR = (PCT * (pos.entry + pos.exit)) / pos.risk;
  let fundingR = 0;
  for (const f of fundingBetween(funding, pos.entryTime, pos.closedAt)) {
    const mark = f.mark ?? markOpenAt(Math.floor(f.t / H) * H) ?? pos.entry;
    fundingR += (-s * f.rate * mark) / pos.risk;
  }
  return { grossR, costR, fundingR, exit: pos.exit, exitTime: pos.closedAt, status: pos.status };
}

// ------------------------------------------------------------------ variant filter
export function accepts(variant, sig, btcDays, fourHourBars) {
  if (variant.system === "A" || variant.system === "A0") return { ok: true };
  const decision = decisionTime(sig.signalOpen);
  if (variant.system === "D") {
    const h4 = trend4hAt(fourHourBars ?? [], decision, variant.fourHour);
    if (h4 === null) return { ok: false, why: "TREND4H_NA" };
    if (!trendAllows(h4, sig.dir)) return { ok: false, why: h4 === "NEUTRAL" ? "TREND4H_NEUTRAL" : "TREND4H_AGAINST" };
    if (variant.daily) {
      const d1 = trendAt(btcDays, decision, variant.daily);
      if (d1 === null) return { ok: false, why: "TREND1D_NA" };
      if (!trendAllows(d1, sig.dir)) return { ok: false, why: d1 === "NEUTRAL" ? "TREND1D_NEUTRAL" : "TREND1D_AGAINST" };
    }
    return { ok: true };
  }
  const trend = trendAt(btcDays, decision, variant.trend);
  if (trend === null) return { ok: false, why: "TREND_NA" };
  if (!trendAllows(trend, sig.dir)) return { ok: false, why: trend === "NEUTRAL" ? "TREND_NEUTRAL" : "TREND_AGAINST" };
  if (variant.system === "C") {
    const w = SPEC.C.wideStop.variants[variant.wide];
    if (w.pct != null && sig.structPct > w.pct) return { ok: false, why: "WIDE_STOP" };
    if (w.atrPct != null && sig.atrPct > w.atrPct) return { ok: false, why: "WIDE_ATR" };
  }
  return { ok: true };
}

// ------------------------------------------------------------------ one coin, one variant, one mode
export function simulate(data, signals, variant, mode, ctx) {
  const { symbol, candles, funding } = data;
  const markIdx = ctx.markIdx?.[symbol];
  const markOpenAt = (h) => {
    const i = markIdx?.get(h);
    return i === undefined ? undefined : data.marks[i].open;
  };
  const usable = variant.system === "A0" ? signals : signals.filter((s) => s.qualified !== false);
  const byK = new Map(usable.map((s) => [s.k, s]));
  const isC = variant.system === "C";
  const trades = [];
  const filtered = {};
  let pos = null;
  const finish = (p) => {
    const st = isC ? settleC(p, funding, markOpenAt) : settleA(p, funding, markOpenAt);
    trades.push({
      variant: variant.id,
      symbol,
      dir: p.dir,
      signalOpen: p.signalOpen,
      entryTime: p.entryTime,
      entry: p.entry,
      risk: p.risk,
      riskPct: (p.risk / p.entry) * 100,
      ...st,
      ambiguousHours: p.ambiguousHours,
      resolvedHours: p.resolvedHours,
    });
  };
  const first = usable.length ? usable[0].k : candles.length;
  for (let k = first; k < candles.length; k++) {
    const c = candles[k];
    if (pos) {
      if (isC) stepC(pos, c, mode, ctx);
      else stepA(pos, c, mode, ctx);
      if (pos.status !== "OPEN") {
        finish(pos);
        pos = null;
      }
    }
    const sig = byK.get(k);
    if (!sig) continue;
    const acc = accepts(variant, sig, ctx.btcDays, ctx.fourHourBySymbol?.[symbol]);
    if (!acc.ok) {
      filtered[acc.why] = (filtered[acc.why] ?? 0) + 1;
      continue;
    }
    if (pos && pos.dir === sig.dir) {
      filtered.SAME_DIR = (filtered.SAME_DIR ?? 0) + 1;
      continue;
    }
    if (pos) {
      if (isC) closeC(pos, "REVERSED", sig.entry, sig.entryTime);
      else closeRec(pos, "REVERSED", sig.entry, sig.entryTime);
      finish(pos);
      pos = null;
    }
    pos = isC ? openC(sig, variant.hours) : openA(sig);
  }
  return { trades, filtered, open: pos ? 1 : 0, openEntryTime: pos ? pos.entryTime : null };
}

// ------------------------------------------------------------------ portfolio risk limits (all four coins together)
// Every position risks SPEC.risk.perTradePct of the starting capital (entry → stop). A position counts as open from
// its entry until its exit; a position still open at the end of the data counts as open until the end. Returns the
// largest number of positions open at the same time, per coin and in total, and the largest total open risk in %.
// Exits are processed before entries at the same moment (a reversal closes the old position, then opens the new one).
export function peakOpenRisk(positions) {
  const ev = [];
  for (const p of positions) {
    ev.push([p.entryTime, 1, p.symbol]);
    if (p.exitTime != null) ev.push([p.exitTime, -1, p.symbol]);
  }
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const per = {};
  const peakPerSymbol = {};
  let total = 0;
  let peakTotal = 0;
  for (const [, d, sym] of ev) {
    per[sym] = (per[sym] ?? 0) + d;
    total += d;
    peakPerSymbol[sym] = Math.max(peakPerSymbol[sym] ?? 0, per[sym]);
    peakTotal = Math.max(peakTotal, total);
  }
  return { peakPerSymbol, peakTotal, peakRiskPct: peakTotal * SPEC.risk.perTradePct };
}

// Throws when the positions break SPEC.risk.maxOpenPerSymbol or SPEC.risk.maxTotalRiskPct at any moment.
export function assertRiskLimits(positions, label = "") {
  const p = peakOpenRisk(positions);
  for (const [sym, n] of Object.entries(p.peakPerSymbol))
    if (n > SPEC.risk.maxOpenPerSymbol) throw new Error(`${label} ${sym}: aynı anda ${n} açık pozisyon (sınır ${SPEC.risk.maxOpenPerSymbol})`);
  if (p.peakRiskPct > SPEC.risk.maxTotalRiskPct + 1e-9) throw new Error(`${label}: toplam açık risk %${p.peakRiskPct} (sınır %${SPEC.risk.maxTotalRiskPct})`);
  return p;
}

// net figures of a settled trade
export function withNet(t) {
  return {
    ...t,
    netR: t.grossR - t.costR + t.fundingR,
    netNoFunding: t.grossR - t.costR,
    net2x: t.grossR - SPEC.costs.stress * t.costR + t.fundingR,
  };
}

// One signal tracked on its own (no other position, no reversal): used to replay the live records one by one.
export function trackAlone(data, sig, mode, ctx) {
  const rec = openA(sig);
  const k0 = data.candles.findIndex((c) => c.openTime === sig.entryTime);
  for (let k = k0; k >= 0 && k < data.candles.length && rec.status === "OPEN"; k++) stepA(rec, data.candles[k], mode, ctx);
  return rec.status === "OPEN" ? null : { status: rec.status, r: rec.r, exit: rec.exit, closedAt: rec.closedAt, hits: rec.hits.slice() };
}
