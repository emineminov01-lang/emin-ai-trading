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

const iso = (t: number) => new Date(t).toISOString().slice(0, 16) + "Z";

// Pages of closed candles from `from` up to (not including) `until`, oldest first. `complete` is true only when the
// pages reach `until`: hitting MAX_CATCHUP_PAGES, an empty page or a short page before `until` leaves it false, and
// the caller then refuses to process anything (the missing history is never skipped silently).
export async function pagesFrom(get: (start: number, limit: number) => Promise<any[]>, from: number, until: number, now: number) {
  const list: any[] = [];
  let start = from;
  let pages = 0;
  while (start < until) {
    if (pages >= MAX_CATCHUP_PAGES) return { list, complete: false, reason: `${MAX_CATCHUP_PAGES} sayfa sınırına ulaşıldı, ${iso(start)} sonrası okunamadı` };
    const page = await get(start, FETCH_LIMIT);
    pages++;
    const ok = page.filter((c) => c.closeTime < now && c.openTime < until);
    if (!ok.length) return { list, complete: false, reason: `${iso(start)} sonrası geçmiş veri yok` };
    list.push(...ok);
    const next = Math.max(...ok.map((c) => c.openTime)) + H;
    if (next <= start) return { list, complete: false, reason: `sırasız sayfa (${iso(start)})` };
    start = next;
    if (page.length < FETCH_LIMIT && start < until) return { list, complete: false, reason: `kısa sayfa, ${iso(start)} sonrası eksik` };
  }
  return { list, complete: true, reason: null };
}

// The items of `list` with from ≤ openTime ≤ to, which must be exactly one per hour, in order, from `from` to `to`.
// Returns the checked sequence, or the reason why it is not (missing, duplicate or out-of-order candle).
export function hourlySequence(list: any[], from: number, to: number, what: string): { ok: true; seq: any[] } | { ok: false; reason: string } {
  const seq = list.filter((c) => c.openTime >= from && c.openTime <= to);
  for (let i = 1; i < seq.length; i++) {
    if (seq[i].openTime <= seq[i - 1].openTime) return { ok: false, reason: `${what}: yinelenen veya sırasız mum (${iso(seq[i].openTime)})` };
  }
  let expect = from;
  for (const c of seq) {
    if (c.openTime !== expect) {
      return { ok: false, reason: c.openTime < expect ? `${what}: yinelenen veya sırasız mum (${iso(c.openTime)})` : `${what}: eksik mum (${iso(expect)})` };
    }
    expect += H;
  }
  if (expect !== to + H) return { ok: false, reason: `${what}: eksik mum (${iso(expect)})` };
  return { ok: true, seq };
}

type Fetched = { symbol: string; candles: any[]; marks: any[]; funding: Funding[] } | { symbol: string; error: string };

export async function fetchMarket(market: MarketData, now: number, fundingStarts: Record<string, number> = {}): Promise<Fetched[]> {
  return Promise.all(
    SPEC.symbols.map(async (symbol) => {
      try {
        const fundingStart = fundingStarts[symbol] ?? now - FUNDING_LOOKBACK_MS;
        const [candles, marks, funding] = await Promise.all([market.klines(symbol, FETCH_LIMIT), market.markKlines(symbol, FETCH_LIMIT), market.funding(symbol, fundingStart)]);
        return { symbol, candles, marks, funding };
      } catch (e) {
        return { symbol, error: redact(e) };
      }
    }),
  );
}

async function runSymbol(tx: ShadowTx, market: MarketData, f: Exclude<Fetched, { error: string }>, cursorIn: number | undefined, posIn: Position | null, now: number) {
  const st = { candles: 0, signals: 0, opened: 0, closed: 0, missed: 0, error: null as string | null };
  const stop = (why: string) => ({ ...st, error: `${why}; imleç ilerletilmedi` });
  const rawCandles = f.candles.filter((c) => c.closeTime < now);
  if (!rawCandles.length) return { ...st, error: "kapanmış mum yok" };
  const lastOpen = Math.max(...rawCandles.map((c) => c.openTime));
  const forming = f.candles.find((c) => c.openTime === lastOpen + H && c.closeTime >= now) ?? null;
  let funding = f.funding.filter((x) => x.t <= now);
  let cursor = cursorIn ?? lastOpen - H; // first run: start with the newest closed candle
  let pos = posIn;
  if (lastOpen <= cursor) {
    // nothing new has closed: nothing is judged, the cursor stays
    await tx.insertFunding(f.symbol, funding);
    await tx.setCursor(SPEC.version, f.symbol, cursor);
    return { ...st, cursor };
  }

  // Everything the candles to process need, exactly as in the backtest:
  //   candles      from W candles before the first one to process (its own 999-candle window and the previous
  //                candle's window) — or from the open position's entry when that is earlier — up to the newest
  //   mark prices  the 999-candle mark window of every candle to process (and the hours of the open position, for the
  //                funding mark fallback)
  // Both are read page by page when they reach beyond the recent fetch, and both must be one candle per hour, in
  // order, without a gap or a duplicate. Otherwise the symbol is not processed and its cursor does not move.
  const firstOpen = cursor + H;
  const candleFrom = Math.min(pos ? pos.entryTime : Infinity, firstOpen - W * H);
  const markFrom = Math.min(pos ? pos.entryTime : Infinity, firstOpen - (W - 1) * H);

  let candleList = rawCandles;
  const recentFrom = Math.min(...rawCandles.map((c) => c.openTime));
  if (candleFrom < recentFrom) {
    const older = await pagesFrom((s, l) => market.klinesFrom(f.symbol, s, l), candleFrom, recentFrom, now);
    if (!older.complete) return stop(`mum geçmişi eksik: ${older.reason}`);
    candleList = [...older.list, ...rawCandles];
    if (pos) funding = [...new Map([...(await market.funding(f.symbol, pos.entryTime)), ...funding].map((x) => [x.t, x])).values()].sort((a, b) => a.t - b.t);
  }
  const candles = hourlySequence(candleList, candleFrom, lastOpen, "mum");
  if (!candles.ok) return stop(candles.reason);

  let markRaw = f.marks.filter((m) => m.closeTime < now);
  const markRecentFrom = markRaw.length ? Math.min(...markRaw.map((m) => m.openTime)) : lastOpen + H;
  if (markFrom < markRecentFrom) {
    const older = await pagesFrom((s, l) => market.markKlinesFrom(f.symbol, s, l), markFrom, markRecentFrom, now);
    if (!older.complete) return stop(`mark-price geçmişi eksik: ${older.reason}`);
    markRaw = [...older.list, ...markRaw];
  }
  const markSeq = hourlySequence(markRaw, markFrom, lastOpen, "mark-price");
  if (!markSeq.ok) return stop(markSeq.reason);

  const closed: Candle[] = candles.seq;
  const markList = markSeq.seq;
  // Defensive: never judge a candle without its full history.
  const first = closed.findIndex((c) => c.openTime > cursor);
  if (first < FIRST_SIGNAL_INDEX) return stop(`işlenecek ilk mumdan önce ${FIRST_SIGNAL_INDEX} mum yok (${first})`);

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
    // Read the last committed cursor before fetching funding. During a catch-up, funding is needed from the
    // first unprocessed candle (or the open position's entry) — not merely the last 72 hours.
    const snapshot = await repo.read(SPEC.version);
    const fundingStarts = Object.fromEntries(SPEC.symbols.map((symbol) => {
      const cursor = snapshot.cursors[symbol];
      const open = snapshot.trades.find((t) => t.symbol === symbol && t.status === "OPEN");
      const start = Math.min(
        cursor === undefined ? now - FUNDING_LOOKBACK_MS : cursor + H,
        open?.entryTime ?? Infinity,
      );
      return [symbol, start];
    }));
    const fetched = await fetchMarket(market, now, fundingStarts);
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
