// EMIN AI TRADING — Shadow engine Candidate V1: hourly run (scheduled after merge; admin-triggered on previews).
//
// 1) Reads Binance USDⓈ-M public 1h candles, mark-price candles and funding (GET, allowlisted) — outside the lock.
// 2) In ONE database transaction holding the shadow advisory lock: checks the frozen spec hash, then for each symbol
//    replays every newly closed candle through the same processCandle() as the backtest, and stores signals, opened /
//    closed shadow positions, funding events, the cursor and the run record in the shadow_* tables.
// A signal whose entry candle is already over when the run sees it is recorded as MISSED; no position is opened
// retroactively (K8). Nothing is sent anywhere: no Telegram, no live records, no Blobs, no order.
import { FIRST_SIGNAL_INDEX, H, W, analysisCache, markLookup, processCandle, type Candle, type Funding, type Position } from "./engine.mts";
import { shadowMarket, type MarketData } from "./market-data.mts";
import { redact, shadowRepo, type RunRecord, type ShadowRepo, type ShadowTx } from "./repo.mts";
import { SPEC, SPEC_HASH } from "./spec.mts";

export const FETCH_LIMIT = 1500; // ≥ 999-candle window + about 20 days of catch-up
export const FUNDING_LOOKBACK_MS = 72 * H;
export const MAX_CATCHUP_PAGES = 12; // 12 × 1500 h ≈ 2 years of 1h candles

// Pages of closed candles from `from` up to (not including) `until`, oldest first.
async function pagesFrom(get: (start: number, limit: number) => Promise<any[]>, from: number, until: number, now: number) {
  const out: any[] = [];
  let start = from;
  for (let p = 0; p < MAX_CATCHUP_PAGES && start < until; p++) {
    const page = (await get(start, FETCH_LIMIT)).filter((c) => c.closeTime < now);
    if (!page.length) break;
    out.push(...page);
    start = page[page.length - 1].openTime + H;
    if (page.length < FETCH_LIMIT) break;
  }
  return out;
}

type Fetched = { symbol: string; candles: any[]; marks: any[]; funding: Funding[] } | { symbol: string; error: string };

export async function fetchMarket(market: MarketData, now: number): Promise<Fetched[]> {
  return Promise.all(
    SPEC.symbols.map(async (symbol) => {
      try {
        const [candles, marks, funding] = await Promise.all([market.klines(symbol, FETCH_LIMIT), market.markKlines(symbol, FETCH_LIMIT), market.funding(symbol, now - FUNDING_LOOKBACK_MS)]);
        return { symbol, candles, marks, funding };
      } catch (e) {
        return { symbol, error: redact(e) };
      }
    }),
  );
}

const byOpen = (list: any[]) => [...new Map(list.map((c) => [c.openTime, c])).values()].sort((a, b) => a.openTime - b.openTime);

async function runSymbol(tx: ShadowTx, market: MarketData, f: Exclude<Fetched, { error: string }>, cursorIn: number | undefined, posIn: Position | null, now: number) {
  const st = { candles: 0, signals: 0, opened: 0, closed: 0, missed: 0, error: null as string | null };
  let closed: Candle[] = f.candles.filter((c) => c.closeTime < now);
  if (!closed.length) return { ...st, error: "kapanmış mum yok" };
  const last = closed[closed.length - 1];
  const forming = f.candles.find((c) => c.openTime === last.openTime + H && c.closeTime >= now) ?? null;
  let funding = f.funding.filter((x) => x.t <= now);
  let cursor = cursorIn ?? last.openTime - H; // first run: start with the newest closed candle
  let pos = posIn;

  // Catch-up beyond the fetched window (long outage). The first candle still to process needs the W candles before it
  // (its own 999-candle window and the previous candle's window), exactly like in the backtest; an open position needs
  // its candles from the entry on. Candles and mark-price candles are read from there, page by page.
  let markList = f.marks.filter((m) => m.closeTime < now);
  const needFrom = Math.min(pos ? pos.entryTime : Infinity, cursor + H - W * H);
  if (needFrom < closed[0].openTime) {
    closed = byOpen([...(await pagesFrom((s, l) => market.klinesFrom(f.symbol, s, l), needFrom, closed[0].openTime, now)), ...closed]);
    if (markList.length && needFrom < markList[0].openTime) {
      markList = byOpen([...(await pagesFrom((s, l) => market.markKlinesFrom(f.symbol, s, l), needFrom, markList[0].openTime, now)), ...markList]);
    }
    if (pos) funding = [...new Map([...(await market.funding(f.symbol, pos.entryTime)), ...funding].map((x) => [x.t, x])).values()].sort((a, b) => a.t - b.t);
  }
  if (pos && pos.entryTime < closed[0].openTime) return { ...st, error: `açık pozisyon ${pos.id} için mum verisi yok; imleç ilerletilmedi` };
  // Never judge a candle without its full history: stop without moving the cursor instead of skipping its signal.
  const first = closed.findIndex((c) => c.openTime > cursor);
  if (first !== -1 && first < FIRST_SIGNAL_INDEX) return { ...st, error: `işlenecek ilk mumdan önce ${FIRST_SIGNAL_INDEX} mum yok (${first}); imleç ilerletilmedi` };

  const marks = markLookup(markList);
  const cache = analysisCache(closed);
  const ctx = {
    symbol: f.symbol,
    candles: closed,
    dir: (i: number) => cache.dir(i),
    analysis: (i: number) => cache.analysis(i),
    markWindow: (i: number) => marks.window(closed[i].openTime),
    entry: (i: number) => {
      if (i + 1 < closed.length) return { open: closed[i + 1].open, time: closed[i + 1].openTime, onTime: false };
      if (!forming) return null;
      return { open: forming.open, time: forming.openTime, onTime: now - forming.openTime <= SPEC.missedSignal.graceMs };
    },
    funding,
    markOpenAt: marks.openAt,
  };
  for (let k = 0; k < closed.length; k++) {
    if (closed[k].openTime <= cursor) continue;
    st.candles++;
    const r = processCandle(ctx, k, pos);
    pos = r.pos;
    for (const e of r.events) {
      if (e.kind === "CLOSE") {
        await tx.closeTrade(e.trade);
        st.closed++;
      } else if (e.kind === "OPEN") {
        await tx.insertPosition(e.pos);
        st.opened++;
      } else {
        await tx.insertSignal(e.signal);
        st.signals++;
        if (e.signal.outcome === "MISSED") st.missed++;
      }
    }
    cursor = closed[k].openTime;
  }
  await tx.insertFunding(f.symbol, funding);
  await tx.setCursor(SPEC.version, f.symbol, cursor);
  return { ...st, cursor };
}

export async function runShadow(opts: { now?: number; market?: MarketData; repo?: ShadowRepo; trigger?: string } = {}) {
  const now = opts.now ?? Date.now();
  const startedAt = Date.now();
  const market = opts.market ?? shadowMarket();
  const trigger = opts.trigger ?? "schedule";
  const run = (status: RunRecord["status"], stats: Record<string, unknown>, error: string | null): RunRecord => ({ version: SPEC.version, trigger, startedAt, finishedAt: Date.now(), status, stats, error });
  let repo: ShadowRepo | undefined;
  try {
    repo = opts.repo ?? shadowRepo();
    const fetched = await fetchMarket(market, now);
    const res = await repo.transaction(async (tx) => {
      const s = await tx.strategy(SPEC.version);
      if (!s) await tx.insertStrategy(SPEC.version, SPEC_HASH, SPEC);
      else if (s.specHash !== SPEC_HASH) throw new Error(`SPEC_HASH_MISMATCH: kayıtlı ${s.specHash.slice(0, 12)}…, kod ${SPEC_HASH.slice(0, 12)}… — kurallar değişmiş; yeni sürüm gerekir`);
      const cursors = await tx.cursors(SPEC.version);
      const open = await tx.openPositions(SPEC.version);
      const symbols: Record<string, unknown> = {};
      let failed = 0;
      for (const f of fetched) {
        if ("error" in f) {
          symbols[f.symbol] = { error: f.error };
          failed++;
          continue;
        }
        try {
          const r = await runSymbol(tx, market, f, cursors[f.symbol], open[f.symbol] ?? null, now);
          symbols[f.symbol] = r;
          if (r.error) failed++;
        } catch (e) {
          // A symbol-level failure aborts the whole transaction: nothing half-written is ever kept.
          throw new Error(`${f.symbol}: ${redact(e)}`);
        }
      }
      const stats = { now, specHash: SPEC_HASH, source: market.source(), symbols };
      const record = run(failed ? "PARTIAL" : "OK", stats, failed ? `${failed} sembol işlenemedi` : null);
      await tx.insertRun(record);
      return record;
    });
    if (!res.locked) {
      const record = run("LOCKED", { now }, "başka bir gölge çalışması sürüyor; bu çalışma hiçbir şey yazmadı");
      await repo.insertRun(record).catch(() => {});
      return record;
    }
    return res.value;
  } catch (e) {
    const record = run("ERROR", { now }, redact(e));
    if (repo) await repo.insertRun(record).catch(() => {});
    return record;
  }
}
