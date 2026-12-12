// EMIN AI TRADING — Shadow engine Candidate V1: pure decision core (no I/O).
//
// The SAME function, processCandle(), drives both the frozen historical backtest and the hourly shadow run, so the
// shadow can only differ from the backtest where reality differs (a missed entry, K8). Only pure, read-only helpers of
// the shared public modules are used (indicators, chart levels, mark-price check, tick rounding); the live engine's
// own levels (0.5 ATR buffer, 1–3 ATR stop, TP1–TP3) are never used.
import { analyzeCandles } from "../../public/js/engine.js";
import { analyzeAt, buildContext } from "../../public/js/chart-patterns.js";
import { markPriceCheck } from "../../public/js/verify.js";
import { FUTURES_TICK, roundToTick } from "../../public/js/futures.js";
import { SPEC } from "./spec.mts";

export const H = SPEC.intervalMs;
export const W = SPEC.indicatorWindow;
export const FIRST_SIGNAL_INDEX = W;

export type Candle = { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number; takerBuyBase?: number; takerBuyQuote?: number; quoteVolume?: number };
export type MarkCandle = { openTime: number; open: number; close: number };
export type Funding = { t: number; rate: number; mark: number | null };
export type Dir = "LONG" | "SHORT";

export type Position = {
  id: string;
  version: string;
  symbol: string;
  dir: Dir;
  signalOpen: number;
  entryTime: number;
  entry: number;
  stop: number;
  risk: number;
  atr: number;
  capped: boolean;
};

export type Trade = Position & {
  exitReason: "STOP" | "GAP_STOP" | "EXPIRED" | "REVERSED";
  exit: number;
  exitTime: number;
  grossR: number;
  costR: number;
  fundingR: number;
  netR: number;
  fundingEvents: number;
};

export type SignalOutcome = "TAKEN" | "MISSED" | "IGNORED_SAME_DIR" | "REJECTED";
export type SignalRecord = { version: string; symbol: string; signalOpen: number; dir: Dir; outcome: SignalOutcome; reasons: string[]; detail: Record<string, unknown> };

export type EntryInfo = { open: number; time: number; onTime: boolean } | null;

export type Ctx = {
  symbol: string;
  candles: Candle[];
  // Direction of the 999-candle window ending at i (cached by the caller), null below the window.
  dir: (i: number) => string | null;
  analysis: (i: number) => any;
  markWindow: (i: number) => MarkCandle[] | null;
  // Entry candle after signal candle i: its open, its open time and whether the entry is on time (K8).
  // undefined = the entry candle does not exist yet in this data (end of a backtest): the signal is not judged.
  entry: (i: number) => EntryInfo | undefined;
  funding: Funding[];
  markOpenAt: (hourOpen: number) => number | undefined;
};

export type CandleEvent = { kind: "CLOSE"; trade: Trade } | { kind: "OPEN"; pos: Position } | { kind: "SIGNAL"; signal: SignalRecord };

export const tradeId = (symbol: string, signalOpen: number) => `${SPEC.version}-${symbol}-1h-${signalOpen}`;

// The last `n` candles up to i are one interval apart.
export function continuous(c: Candle[], i: number, n = SPEC.checks.continuousCandles) {
  if (i - n + 1 < 0) return false;
  for (let j = i - n + 2; j <= i; j++) if (c[j].openTime - c[j - 1].openTime !== H) return false;
  return true;
}

export const windowAt = (c: Candle[], i: number) => c.slice(i - W + 1, i + 1);

// Support / resistance levels known at the close of candle i (pivots of the last 200 candles, no look-ahead).
export function levelsAt(c: Candle[], i: number) {
  const win = windowAt(c, i);
  const lv = analyzeAt(buildContext(win), win.length - 1).levels;
  return { res: lv.resistance.map((l: any) => ({ p: l.price, t: l.touches })), sup: lv.support.map((l: any) => ({ p: l.price, t: l.touches })) };
}

// Stop level before the 4 ATR cap: 15-candle swing low/high (signal candle included) ∓ 1 ATR.
export function stopLevel(c: Candle[], i: number, dir: Dir, atr: number) {
  const sd = dir === "LONG" ? 1 : -1;
  const w = c.slice(i - SPEC.stop.swingLookback + 1, i + 1);
  const swing = sd === 1 ? Math.min(...w.map((x) => x.low)) : Math.max(...w.map((x) => x.high));
  return swing - sd * SPEC.stop.bufferAtr * atr;
}

// RR_OK (the verified live definition, with the candidate's risk): of the 3 NEAREST levels on the signal's side, the
// nearest one with ≥ 2 touches must be at least 1.0 × risk away from the signal close. A strong level that is not among
// the 3 nearest is never used. No such level → pass. The 3-level limit is applied here, not left to the caller.
export function rrCheck(dir: Dir, close: number, atr: number, level: number, levels: { res: any[]; sup: any[] }) {
  const sd = dir === "LONG" ? 1 : -1;
  let risk = sd * (close - level);
  if (risk > SPEC.stop.maxAtr * atr) risk = SPEC.stop.maxAtr * atr;
  const nearest = (sd === 1 ? levels.res : levels.sup)
    .filter((l) => sd * (l.p - close) > 0)
    .sort((a, b) => Math.abs(a.p - close) - Math.abs(b.p - close))
    .slice(0, SPEC.checks.rrOk.nearestLevels);
  const opp = nearest.find((l) => l.t >= SPEC.checks.rrOk.minTouches);
  const effRR = opp && risk > 0 ? Math.abs(opp.p - close) / risk : null;
  return { ok: !(effRR !== null && effRR < SPEC.checks.rrOk.minRR), effRR, level: opp ? opp.p : null };
}

// Entry at the next candle's open; stop at the swing level, at most 4 ATR from the entry, rounded to the tick.
export function buildPosition(symbol: string, dir: Dir, signalOpen: number, atr: number, level: number, entry: number, entryTime: number): Position | null {
  const sd = dir === "LONG" ? 1 : -1;
  let risk = sd * (entry - level);
  const capped = risk > SPEC.stop.maxAtr * atr;
  if (capped) risk = SPEC.stop.maxAtr * atr;
  if (!(risk > 0)) return null;
  const tick = (FUTURES_TICK as any)[symbol];
  const stop = roundToTick(entry - sd * risk, tick, sd === 1 ? "down" : "up");
  const r = Math.abs(entry - stop);
  if (!(r > 0)) return null;
  return { id: tradeId(symbol, signalOpen), version: SPEC.version, symbol, dir, signalOpen, entryTime, entry, stop, risk: r, atr, capped };
}

// Exit on a candle at/after the entry candle: gap through the stop (open), stop, then expiry after 48 candles.
export function exitOn(pos: Position, c: Candle): { reason: Trade["exitReason"]; price: number; time: number } | null {
  if (c.openTime < pos.entryTime) return null;
  const long = pos.dir === "LONG";
  if (c.openTime !== pos.entryTime && (long ? c.open <= pos.stop : c.open >= pos.stop)) return { reason: "GAP_STOP", price: c.open, time: c.openTime };
  if (long ? c.low <= pos.stop : c.high >= pos.stop) return { reason: "STOP", price: pos.stop, time: c.closeTime };
  if (c.openTime >= pos.entryTime + (SPEC.exit.expiryCandles - 1) * H) return { reason: "EXPIRED", price: c.close, time: c.closeTime };
  return null;
}

// Result of a closed position: gross R, fee + slippage on entry and exit, real funding in (entryTime, exitTime].
export function settle(pos: Position, ex: { reason: Trade["exitReason"]; price: number; time: number }, funding: Funding[], markOpenAt: (h: number) => number | undefined): Trade {
  const sd = pos.dir === "LONG" ? 1 : -1;
  const grossR = (sd * (ex.price - pos.entry)) / pos.risk;
  const pct = (SPEC.costs.feePct + SPEC.costs.slippagePct) / 100;
  const costR = (pct * (pos.entry + ex.price)) / pos.risk;
  let fundingR = 0;
  let n = 0;
  for (const f of funding) {
    if (f.t > pos.entryTime && f.t <= ex.time) {
      const mark = f.mark ?? markOpenAt(Math.floor(f.t / H) * H) ?? pos.entry;
      fundingR += (-sd * f.rate * mark) / pos.risk;
      n++;
    }
  }
  return { ...pos, exitReason: ex.reason, exit: ex.price, exitTime: ex.time, grossR, costR, fundingR, netR: grossR - costR + fundingR, fundingEvents: n };
}

// One closed candle k: exits of the open position first, then the first-appearance signal of candle k.
export function processCandle(ctx: Ctx, k: number, pos: Position | null): { pos: Position | null; events: CandleEvent[] } {
  const c = ctx.candles;
  const events: CandleEvent[] = [];
  if (pos && c[k].openTime >= pos.entryTime) {
    const ex = exitOn(pos, c[k]);
    if (ex) {
      events.push({ kind: "CLOSE", trade: settle(pos, ex, ctx.funding, ctx.markOpenAt) });
      pos = null;
    }
  }
  // First judgeable signal candle: index W (= 999, the 1000th candle). Its own 999-candle window is 0…999 and the
  // window of the previous candle (needed for "first appearance") is 0…998, the first complete one.
  const d = ctx.dir(k);
  if ((d !== "LONG" && d !== "SHORT") || k < FIRST_SIGNAL_INDEX) return { pos, events };
  const prev = ctx.dir(k - 1);
  if (prev === null || prev === d) return { pos, events };
  const entry = ctx.entry(k);
  if (entry === undefined) return { pos, events };
  const a = ctx.analysis(k);
  const dir = d as Dir;
  const base = { version: SPEC.version, symbol: ctx.symbol, signalOpen: c[k].openTime, dir };
  const detail: Record<string, unknown> = { close: a.entry, atr: a.atr, rsi: a.rsi, e50: a.e50, e200: a.e200 };
  const record = (outcome: SignalOutcome, reasons: string[]) => events.push({ kind: "SIGNAL", signal: { ...base, outcome, reasons, detail } });

  if (!continuous(c, k)) {
    record("REJECTED", ["CONTINUITY: son 261 mumda boşluk var"]);
    return { pos, events };
  }
  const mark = markPriceCheck({ entry: a.entry, candleOpenTime: a.candleOpenTime }, a, ctx.markWindow(k));
  detail.markPrice = mark.status;
  if (mark.ok === false) {
    record("REJECTED", [`MARK_PRICE: ${mark.detail}`]);
    return { pos, events };
  }
  if (pos && pos.dir === dir) {
    record("IGNORED_SAME_DIR", [`aynı yönde açık pozisyon: ${pos.id}`]);
    return { pos, events };
  }
  const level = stopLevel(c, k, dir, a.atr);
  const rr = rrCheck(dir, a.entry, a.atr, level, levelsAt(c, k));
  detail.rrOk = { effRR: rr.effRR, level: rr.level };
  if (!rr.ok) {
    record("REJECTED", [`RR_OK: en yakın güçlü seviye ${rr.effRR!.toFixed(2)}R (< ${SPEC.checks.rrOk.minRR}R)`]);
    return { pos, events };
  }
  if (!entry || !entry.onTime) {
    record("MISSED", [entry ? "giriş mumu kaçırıldı (geriye dönük pozisyon açılmaz)" : "giriş mumu verisi yok"]);
    return { pos, events };
  }
  const next = buildPosition(ctx.symbol, dir, c[k].openTime, a.atr, level, entry.open, entry.time);
  if (!next) {
    record("REJECTED", ["RISK: giriş ile stop arasında geçerli risk yok"]);
    return { pos, events };
  }
  if (pos) {
    events.push({ kind: "CLOSE", trade: settle(pos, { reason: "REVERSED", price: entry.open, time: entry.time }, ctx.funding, ctx.markOpenAt) });
  }
  detail.capped = next.capped;
  record("TAKEN", pos ? [`ters sinyal: ${pos.id} kapatıldı`] : []);
  events.push({ kind: "OPEN", pos: next });
  return { pos: next, events };
}

// Direction cache over a candle array (window of 999 closed candles ending at i).
export function analysisCache(c: Candle[]) {
  const cache = new Map<number, any>();
  const analysis = (i: number) => {
    if (i < W - 1 || i >= c.length) return null;
    let a = cache.get(i);
    if (!a) {
      a = analyzeCandles(windowAt(c, i));
      cache.set(i, a);
      if (cache.size > 8) cache.delete(cache.keys().next().value!);
    }
    return a;
  };
  return { analysis, dir: (i: number) => analysis(i)?.direction ?? null };
}

export function markLookup(marks: MarkCandle[]) {
  const idx = new Map(marks.map((m, i) => [m.openTime, i]));
  return {
    window: (openTime: number) => {
      const i = idx.get(openTime);
      return i === undefined ? null : marks.slice(Math.max(0, i - W + 1), i + 1);
    },
    openAt: (hourOpen: number) => {
      const i = idx.get(hourOpen);
      return i === undefined ? undefined : marks[i].open;
    },
  };
}
