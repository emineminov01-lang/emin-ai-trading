// EMIN AI TRADING — V2-BE1 shadow ledger (research only), run after the Candidate V1 hourly step.
//
// Same entries as Candidate V1: every V1 position is read (SELECT only) from shadow_trades and followed again with
// one rule changed — once a CLOSED 1h candle has reached +1R, the stop moves to the entry price from the next candle.
// No take profit. Everything else is V1's: gap / stop / 48-candle expiry, reversal at V1's reversal, the same fee,
// slippage and funding (V1's own shadow_funding rows). Results go only to shadow_be1_trades.
// No order, no Telegram, no Blobs, no change to any V1 row, cursor, schedule or decision. Errors never reach V1.
import { getDatabase } from "@netlify/database";
import { shadowMarket, type MarketData } from "./market-data.mts";
import { H } from "./engine.mts";
import { SPEC } from "./spec.mts";

export const BE1 = { version: "V2-BE1", triggerR: 1, expiryCandles: SPEC.exit.expiryCandles, feePct: SPEC.costs.feePct, slippagePct: SPEC.costs.slippagePct } as const;

export type V1Trade = { id: string; symbol: string; dir: "LONG" | "SHORT"; signalOpen: number; entryTime: number; entry: number; stop: number; risk: number; status: "OPEN" | "CLOSED"; exitReason: string | null; exit: number | null; exitTime: number | null };
export type Candle = { openTime: number; open: number; high: number; low: number; close: number; closeTime: number };
export type FundingEvent = { t: number; rate: number; mark: number | null };
export type BE1Trade = {
  id: string; v1Id: string; symbol: string; dir: "LONG" | "SHORT"; signalOpen: number; entryTime: number; entry: number; initialStop: number; stop: number; risk: number;
  beMovedAt: number | null; lastCandle: number | null; status: "OPEN" | "CLOSED"; exitReason: string | null; exit: number | null; exitTime: number | null;
  grossR: number | null; feeR: number | null; slippageR: number | null; fundingR: number | null; netR: number | null; fundingEvents: number | null;
};

const r9 = (x: number) => Number(x.toFixed(9));

// Pure: follows one V1 position with closed 1h candles (oldest first, from its entry candle). Returns null when the
// candles do not form an unbroken hourly series from the entry (nothing is then written).
export function followBE1(v1: V1Trade, candles: Candle[], funding: FundingEvent[], now: number): BE1Trade | null {
  const s = v1.dir === "LONG" ? 1 : -1;
  const out: BE1Trade = { id: `BE1-${v1.id}`, v1Id: v1.id, symbol: v1.symbol, dir: v1.dir, signalOpen: v1.signalOpen, entryTime: v1.entryTime, entry: v1.entry, initialStop: v1.stop, stop: v1.stop, risk: v1.risk, beMovedAt: null, lastCandle: null, status: "OPEN", exitReason: null, exit: null, exitTime: null, grossR: null, feeR: null, slippageR: null, fundingR: null, netR: null, fundingEvents: null };
  // A V1 reversal closes at the open of the next candle: BE1 is followed up to (not including) that candle.
  const until = v1.status === "CLOSED" && v1.exitReason === "REVERSED" && v1.exitTime !== null ? v1.exitTime : Infinity;
  let expect = v1.entryTime;
  let ex: { reason: string; price: number; time: number } | null = null;
  for (const c of candles) {
    if (c.openTime < v1.entryTime) continue;
    if (c.openTime >= until || c.closeTime >= now) break;
    if (c.openTime !== expect) return null;
    expect += H;
    out.lastCandle = c.openTime;
    const atBe = out.beMovedAt !== null;
    if (c.openTime !== v1.entryTime && s * (c.open - out.stop) <= 0) { ex = { reason: atBe ? "GAP_BE" : "GAP_STOP", price: c.open, time: c.openTime }; break; }
    if (s * ((s === 1 ? c.low : c.high) - out.stop) <= 0) { ex = { reason: atBe ? "BE_STOP" : "STOP", price: out.stop, time: c.closeTime }; break; }
    if (c.openTime >= v1.entryTime + (BE1.expiryCandles - 1) * H) { ex = { reason: "EXPIRED", price: c.close, time: c.closeTime }; break; }
    // The candle has closed: from the next candle on, the stop is at the entry once +1R was reached.
    if (!atBe && s * ((s === 1 ? c.high : c.low) - v1.entry) >= BE1.triggerR * v1.risk) {
      out.stop = v1.entry;
      out.beMovedAt = c.closeTime;
    }
  }
  if (!ex && until !== Infinity && expect === until) ex = { reason: "REVERSED", price: v1.exit as number, time: v1.exitTime as number };
  if (!ex && v1.status === "CLOSED" && until === Infinity) return null; // V1 closed but the candles did not reach its exit
  if (!ex) return out;
  const fee = ((BE1.feePct / 100) * (v1.entry + ex.price)) / v1.risk;
  const slip = ((BE1.slippagePct / 100) * (v1.entry + ex.price)) / v1.risk;
  let fund = 0;
  let n = 0;
  for (const f of funding) {
    if (!(f.t > v1.entryTime && f.t <= ex.time)) continue;
    fund += (-s * f.rate * (f.mark ?? v1.entry)) / v1.risk;
    n++;
  }
  const gross = (s * (ex.price - v1.entry)) / v1.risk;
  Object.assign(out, { status: "CLOSED", exitReason: ex.reason, exit: ex.price, exitTime: ex.time, grossR: r9(gross), feeR: r9(fee), slippageR: r9(slip), fundingR: r9(fund), netR: r9(gross - fee - slip + fund), fundingEvents: n });
  return out;
}

type Q = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
const n = (v: any) => (v === null || v === undefined ? null : Number(v));

// One BE1 step: every V1 position without a CLOSED BE1 row is followed again from its entry (deterministic and
// idempotent; at most 60 candles per position). Never throws.
export async function trackBE1(opts: { now?: number; db?: Q; market?: MarketData } = {}) {
  const now = opts.now ?? Date.now();
  const stats = { checked: 0, open: 0, closed: 0, errors: [] as string[] };
  try {
    const db = opts.db ?? getDatabase().pool;
    const market = opts.market ?? shadowMarket();
    const { rows } = await db.query(
      "SELECT t.* FROM shadow_trades t WHERE t.version = $1 AND NOT EXISTS (SELECT 1 FROM shadow_be1_trades b WHERE b.v1_id = t.id AND b.status = 'CLOSED') ORDER BY t.entry_time",
      [SPEC.version],
    );
    for (const r of rows) {
      const v1: V1Trade = { id: r.id, symbol: r.symbol, dir: r.dir, signalOpen: Number(r.signal_open), entryTime: Number(r.entry_time), entry: Number(r.entry), stop: Number(r.stop), risk: Number(r.risk), status: r.status, exitReason: r.exit_reason ?? null, exit: n(r.exit), exitTime: n(r.exit_time) };
      stats.checked++;
      try {
        const candles = (await market.klinesFrom(v1.symbol, v1.entryTime, BE1.expiryCandles + 12)) as Candle[];
        const f = await db.query("SELECT funding_time, rate, mark FROM shadow_funding WHERE symbol = $1 AND funding_time > $2 ORDER BY funding_time", [v1.symbol, v1.entryTime]);
        const funding = f.rows.map((x: any) => ({ t: Number(x.funding_time), rate: Number(x.rate), mark: n(x.mark) }));
        const b = followBE1(v1, candles, funding, now);
        if (!b) {
          stats.errors.push(`${v1.id}: 1h mum serisi eksik`);
          continue;
        }
        await db.query(
          "INSERT INTO shadow_be1_trades (id, v1_id, symbol, dir, signal_open, entry_time, entry, initial_stop, stop, risk, be_moved_at, last_candle, status, exit_reason, exit, exit_time, gross_r, fee_r, slippage_r, funding_r, net_r, funding_events) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22) ON CONFLICT (id) DO UPDATE SET stop = EXCLUDED.stop, be_moved_at = EXCLUDED.be_moved_at, last_candle = EXCLUDED.last_candle, status = EXCLUDED.status, exit_reason = EXCLUDED.exit_reason, exit = EXCLUDED.exit, exit_time = EXCLUDED.exit_time, gross_r = EXCLUDED.gross_r, fee_r = EXCLUDED.fee_r, slippage_r = EXCLUDED.slippage_r, funding_r = EXCLUDED.funding_r, net_r = EXCLUDED.net_r, funding_events = EXCLUDED.funding_events, updated_at = now() WHERE shadow_be1_trades.status = 'OPEN'",
          [b.id, b.v1Id, b.symbol, b.dir, b.signalOpen, b.entryTime, b.entry, b.initialStop, b.stop, b.risk, b.beMovedAt, b.lastCandle, b.status, b.exitReason, b.exit, b.exitTime, b.grossR, b.feeR, b.slippageR, b.fundingR, b.netR, b.fundingEvents],
        );
        if (b.status === "OPEN") stats.open++;
        else stats.closed++;
      } catch (e: any) {
        stats.errors.push(`${v1.id}: ${String(e?.message ?? e).slice(0, 120)}`);
      }
    }
    return { status: stats.errors.length ? ("PARTIAL" as const) : ("OK" as const), ...stats };
  } catch (e: any) {
    return { status: "ERROR" as const, ...stats, errors: [...stats.errors, String(e?.message ?? e).slice(0, 200)] };
  }
}

// Read-only comparison of V1 and V2-BE1 on the same positions (closed in both).
export async function compareBE1(db: Q = getDatabase().pool) {
  const { rows } = await db.query(
    "SELECT t.id, t.symbol, t.status AS v1_status, t.net_r AS v1_net, t.exit_reason AS v1_exit, b.status AS be1_status, b.net_r AS be1_net, b.exit_reason AS be1_exit, b.entry, b.initial_stop, b.stop, b.exit, b.fee_r, b.slippage_r, b.funding_r, b.be_moved_at, t.entry_time FROM shadow_trades t LEFT JOIN shadow_be1_trades b ON b.v1_id = t.id WHERE t.version = $1 ORDER BY t.entry_time DESC",
    [SPEC.version],
  );
  const both = rows.filter((r: any) => r.v1_status === "CLOSED" && r.be1_status === "CLOSED");
  const summary = (xs: number[]) => {
    const pos = xs.filter((x) => x > 0).reduce((a, b) => a + b, 0);
    const neg = -xs.filter((x) => x < 0).reduce((a, b) => a + b, 0);
    let cum = 0, pk = 0, mdd = 0;
    for (const x of xs) { cum += x; pk = Math.max(pk, cum); mdd = Math.max(mdd, pk - cum); }
    return { trades: xs.length, winRate: xs.length ? xs.filter((x) => x > 0).length / xs.length : null, avgNetR: xs.length ? cum / xs.length : null, totalNetR: cum, profitFactor: neg ? pos / neg : null, maxDrawdownR: mdd };
  };
  const chrono = [...both].reverse();
  return {
    note: "Araştırma / gölge sonucudur: aynı V1 girişleri, yalnızca çıkış farklı (+1R'de stop girişe). Emir, Telegram veya canlı karar yoktur.",
    v1: summary(chrono.map((r: any) => Number(r.v1_net))),
    be1: summary(chrono.map((r: any) => Number(r.be1_net))),
    positions: rows.slice(0, 200),
  };
}
