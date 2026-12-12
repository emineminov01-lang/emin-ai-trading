// EMIN AI TRADING — Shadow engine Candidate V1: historical backtest on closed 1h candles (pure, no I/O).
// Uses exactly the decision core of the hourly shadow run (processCandle), with every entry on time.
import { analysisCache, markLookup, processCandle, type Candle, type Funding, type MarkCandle, type Position, type SignalRecord, type Trade } from "./engine.mts";

export type SymbolData = { symbol: string; candles: Candle[]; marks: MarkCandle[]; funding: Funding[] };

// Closed trades (open positions at the end are left out: never counted as a result) and every judged signal.
export function backtestSymbol(d: SymbolData, opts: { signalsFrom?: number; collectSignals?: boolean } = {}) {
  const { candles } = d;
  const cache = analysisCache(candles);
  const marks = markLookup(d.marks);
  const from = opts.signalsFrom ?? -Infinity;
  const ctx = {
    symbol: d.symbol,
    candles,
    dir: (i: number) => cache.dir(i),
    analysis: (i: number) => cache.analysis(i),
    markWindow: (i: number) => marks.window(candles[i].openTime),
    entry: (i: number) => (i + 1 < candles.length && candles[i].openTime >= from ? { open: candles[i + 1].open, time: candles[i + 1].openTime, onTime: true } : undefined),
    funding: d.funding,
    markOpenAt: marks.openAt,
  };
  let pos: Position | null = null;
  const trades: Trade[] = [];
  const signals: SignalRecord[] = [];
  for (let k = 0; k < candles.length; k++) {
    const r = processCandle(ctx, k, pos);
    pos = r.pos;
    for (const e of r.events) {
      if (e.kind === "CLOSE") trades.push(e.trade);
      else if (e.kind === "SIGNAL" && opts.collectSignals) signals.push(e.signal);
    }
  }
  return { trades, signals, open: pos };
}

export function backtest(data: SymbolData[], opts: { signalsFrom?: number; collectSignals?: boolean } = {}) {
  const out = data.map((d) => backtestSymbol(d, opts));
  return { trades: out.flatMap((o) => o.trades), signals: out.flatMap((o) => o.signals), open: out.map((o) => o.open).filter(Boolean) as Position[] };
}
