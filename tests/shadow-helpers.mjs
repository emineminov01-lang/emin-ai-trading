// Test helpers for the shadow engine: an in-memory repository with the same semantics as the SQL one (one
// transaction with rollback, advisory lock, primary / unique keys, ON CONFLICT DO NOTHING, cursor only forward) and a
// fake Binance USDⓈ-M public data client that serves the frozen fixture "as of" a given time.
const H = 3600_000;
const clone = (x) => structuredClone(x);

export function memoryRepo({ failOn = null } = {}) {
  let db = { strategy: {}, cursor: {}, signals: {}, trades: {}, funding: {}, runs: [] };
  const state = { locked: false, writes: 0, failOn };
  const tx = (d) => ({
    async strategy(v) {
      return d.strategy[v] ? { specHash: d.strategy[v].specHash } : null;
    },
    async insertStrategy(v, specHash, spec) {
      d.strategy[v] ??= { specHash, spec: clone(spec), createdAt: d.clock ?? Date.now() };
      state.writes++;
    },
    async cursors(v) {
      return Object.fromEntries(Object.entries(d.cursor).filter(([k]) => k.startsWith(`${v}|`)).map(([k, t]) => [k.split("|")[1], t]));
    },
    async openPositions(v) {
      return Object.fromEntries(Object.values(d.trades).filter((t) => t.version === v && t.status === "OPEN").map((t) => [t.symbol, clone(t)]));
    },
    async insertSignal(s) {
      if (state.failOn === "insertSignal") throw new Error("injected failure");
      const k = `${s.version}|${s.symbol}|${s.signalOpen}`;
      if (!d.signals[k]) d.signals[k] = clone(s);
      state.writes++;
    },
    async insertPosition(p) {
      if (d.trades[p.id]) return;
      if (Object.values(d.trades).some((t) => t.version === p.version && t.symbol === p.symbol && t.status === "OPEN")) throw new Error("unique violation: shadow_trades_one_open");
      if (Object.values(d.trades).some((t) => t.version === p.version && t.symbol === p.symbol && t.signalOpen === p.signalOpen)) return;
      d.trades[p.id] = { ...clone(p), status: "OPEN" };
      state.writes++;
    },
    async closeTrade(t) {
      const cur = d.trades[t.id];
      if (cur && cur.status === "OPEN") d.trades[t.id] = { ...cur, ...clone(t), status: "CLOSED" };
      state.writes++;
    },
    async setCursor(v, s, t) {
      const k = `${v}|${s}`;
      d.cursor[k] = Math.max(d.cursor[k] ?? -Infinity, t);
      state.writes++;
    },
    async insertFunding(s, events) {
      for (const f of events) d.funding[`${s}|${f.t}`] ??= clone(f);
    },
    async insertRun(r) {
      d.runs.push(clone(r));
    },
  });
  return {
    state,
    get db() {
      return db;
    },
    setClock(t) {
      db.clock = t;
    },
    async transaction(fn) {
      if (state.locked) return { locked: false };
      state.locked = true;
      const work = clone(db);
      try {
        const value = await fn(tx(work));
        db = work; // COMMIT
        return { locked: true, value };
      } finally {
        state.locked = false; // ROLLBACK = the working copy is dropped
      }
    },
    async insertRun(r) {
      db.runs.push(clone(r));
    },
    async lastRunAt(v) {
      const r = db.runs.filter((x) => x.version === v && x.status !== "LOCKED").at(-1);
      return r ? r.startedAt : null;
    },
    async read(v) {
      const trades = Object.values(db.trades).filter((t) => t.version === v).sort((a, b) => a.entryTime - b.entryTime);
      const counts = {};
      for (const s of Object.values(db.signals)) if (s.version === v) counts[s.outcome] = (counts[s.outcome] ?? 0) + 1;
      return {
        strategy: db.strategy[v] ? { version: v, specHash: db.strategy[v].specHash, createdAt: db.strategy[v].createdAt } : null,
        trades: clone(trades),
        signalCounts: counts,
        signals: Object.values(db.signals).filter((s) => s.version === v).sort((a, b) => b.signalOpen - a.signalOpen).slice(0, 100),
        runs: clone(db.runs.slice(-30).reverse()),
        cursors: await tx(db).cursors(v),
      };
    },
  };
}

// Fake public-data client over fixture data; `clock.now` decides which candles exist and which one is forming.
export function fixtureMarket(data, clock, { failSymbols = new Set() } = {}) {
  const bySym = Object.fromEntries(data.map((d) => [d.symbol, d]));
  const upto = (s) => {
    const d = bySym[s];
    const formingOpen = Math.floor(clock.now / H) * H;
    const last = Math.min(d.candles.length - 1, Math.floor((formingOpen - d.candles[0].openTime) / H));
    return { d, last };
  };
  const calls = [];
  const check = (s) => {
    if (failSymbols.has(s)) throw new Error(`${s} HTTP 503`);
  };
  return {
    calls,
    async klines(s, limit) {
      calls.push(["klines", s, limit]);
      check(s);
      const { d, last } = upto(s);
      return d.candles.slice(Math.max(0, last - limit + 1), last + 1).map((c) => ({ ...c }));
    },
    async klinesFrom(s, startTime, limit) {
      calls.push(["klinesFrom", s, startTime, limit]);
      check(s);
      const { d, last } = upto(s);
      const i = Math.max(0, Math.ceil((startTime - d.candles[0].openTime) / H));
      return d.candles.slice(i, Math.min(last + 1, i + limit)).map((c) => ({ ...c }));
    },
    async markKlines(s, limit) {
      calls.push(["markKlines", s, limit]);
      check(s);
      const { d, last } = upto(s);
      return d.marks.slice(Math.max(0, last - limit + 1), last + 1).map((m) => ({ ...m, closeTime: m.openTime + H - 1 }));
    },
    async markKlinesFrom(s, startTime, limit) {
      calls.push(["markKlinesFrom", s, startTime, limit]);
      check(s);
      const { d, last } = upto(s);
      const i = Math.max(0, Math.ceil((startTime - d.candles[0].openTime) / H));
      return d.marks.slice(i, Math.min(last + 1, i + limit)).map((m) => ({ ...m, closeTime: m.openTime + H - 1 }));
    },
    async funding(s, startTime) {
      calls.push(["funding", s, startTime]);
      check(s);
      return bySym[s].funding.filter((f) => f.t >= startTime && f.t <= clock.now).slice(0, 1000);
    },
    source: () => "fixture",
  };
}

// The fixture cut at `end` (candles that have closed by then), for a backtest over exactly the same data.
export function cutData(data, end) {
  return data.map((d) => {
    const n = d.candles.filter((c) => c.closeTime < end).length;
    return { ...d, candles: d.candles.slice(0, n), marks: d.marks.slice(0, n), funding: d.funding.filter((f) => f.t <= end) };
  });
}

// Only the candles from `t` on (keep ≥ 1,100 candles before the first judged signal for the 999-candle window).
export function sliceFrom(data, t) {
  return data.map((d) => {
    const i = Math.max(0, Math.floor((t - d.candles[0].openTime) / H));
    return { ...d, candles: d.candles.slice(i), marks: d.marks.slice(i), funding: d.funding.filter((f) => f.t >= t) };
  });
}
