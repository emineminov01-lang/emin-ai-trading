// EMIN AI TRADING — Shadow engine: Netlify Database repository (separate shadow_* tables only).
//
// Every write of a run happens in ONE transaction that first takes a transaction-scoped advisory lock: a second run
// at the same time gets { locked: false } and writes nothing, and a run that fails half-way leaves nothing behind.
// Inserts are idempotent (primary keys / unique keys + ON CONFLICT DO NOTHING), closes only touch OPEN rows and the
// cursor only moves forward, so processing the same hour twice never creates a duplicate. Nothing is ever deleted.
// The connection string comes from the platform (NETLIFY_DB_URL) and is never logged or returned.
import { getDatabase } from "@netlify/database";
import type { Position, SignalRecord, Trade } from "./engine.mts";

export const LOCK_KEY = 7310485513; // pg advisory lock id of the shadow run (any constant, used by nothing else)

export type RunRecord = { version: string; trigger: string; startedAt: number; finishedAt: number; status: "OK" | "PARTIAL" | "LOCKED" | "ERROR"; stats: Record<string, unknown>; error: string | null };

export interface ShadowTx {
  strategy(version: string): Promise<{ specHash: string } | null>;
  insertStrategy(version: string, specHash: string, spec: unknown): Promise<void>;
  cursors(version: string): Promise<Record<string, number>>;
  openPositions(version: string): Promise<Record<string, Position>>;
  insertSignal(s: SignalRecord): Promise<void>;
  insertPosition(p: Position): Promise<void>;
  closeTrade(t: Trade): Promise<void>;
  setCursor(version: string, symbol: string, openTime: number): Promise<void>;
  insertFunding(symbol: string, events: Array<{ t: number; rate: number; mark: number | null }>): Promise<void>;
  insertRun(run: RunRecord): Promise<void>;
}

export interface ShadowRepo {
  transaction<T>(fn: (tx: ShadowTx) => Promise<T>): Promise<{ locked: true; value: T } | { locked: false }>;
  insertRun(run: RunRecord): Promise<void>;
  lastRunAt(version: string): Promise<number | null>;
  read(version: string): Promise<ShadowSnapshot>;
}

export type ShadowSnapshot = {
  strategy: { version: string; specHash: string; createdAt: number } | null;
  trades: Array<Position & Partial<Trade> & { status: "OPEN" | "CLOSED" }>;
  signalCounts: Record<string, number>;
  signals: SignalRecord[];
  runs: RunRecord[];
  cursors: Record<string, number>;
};

// Removes anything that could be a connection string or credential from an error message.
export function redact(msg: unknown) {
  return String((msg as any)?.message ?? msg)
    .replace(/postgres(ql)?:\/\/\S+/gi, "postgres://***")
    .replace(/(password|passwd|pwd|token|secret)\s*[=:]\s*\S+/gi, "$1=***")
    .slice(0, 500);
}

type Q = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function rowToTrade(r: any) {
  return {
    id: r.id,
    version: r.version,
    symbol: r.symbol,
    dir: r.dir,
    signalOpen: Number(r.signal_open),
    entryTime: Number(r.entry_time),
    entry: Number(r.entry),
    stop: Number(r.stop),
    risk: Number(r.risk),
    atr: Number(r.atr),
    capped: !!r.capped,
    status: r.status,
    exitReason: r.exit_reason ?? undefined,
    exit: num(r.exit) ?? undefined,
    exitTime: num(r.exit_time) ?? undefined,
    grossR: num(r.gross_r) ?? undefined,
    costR: num(r.cost_r) ?? undefined,
    fundingR: num(r.funding_r) ?? undefined,
    netR: num(r.net_r) ?? undefined,
    fundingEvents: num(r.funding_events) ?? undefined,
  };
}

function txApi(q: Q): ShadowTx {
  return {
    async strategy(version) {
      const { rows } = await q.query("SELECT spec_hash FROM shadow_strategy WHERE version = $1", [version]);
      return rows[0] ? { specHash: rows[0].spec_hash } : null;
    },
    async insertStrategy(version, specHash, spec) {
      await q.query("INSERT INTO shadow_strategy (version, spec_hash, spec) VALUES ($1, $2, $3::jsonb) ON CONFLICT (version) DO NOTHING", [version, specHash, JSON.stringify(spec)]);
    },
    async cursors(version) {
      const { rows } = await q.query("SELECT symbol, last_candle_open FROM shadow_cursor WHERE version = $1", [version]);
      return Object.fromEntries(rows.map((r) => [r.symbol, Number(r.last_candle_open)]));
    },
    async openPositions(version) {
      const { rows } = await q.query("SELECT * FROM shadow_trades WHERE version = $1 AND status = 'OPEN'", [version]);
      return Object.fromEntries(rows.map((r) => [r.symbol, rowToTrade(r) as Position]));
    },
    async insertSignal(s) {
      await q.query(
        "INSERT INTO shadow_signals (version, symbol, signal_open, dir, outcome, reasons, detail) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb) ON CONFLICT (version, symbol, signal_open) DO NOTHING",
        [s.version, s.symbol, s.signalOpen, s.dir, s.outcome, JSON.stringify(s.reasons), JSON.stringify(s.detail)],
      );
    },
    async insertPosition(p) {
      await q.query(
        "INSERT INTO shadow_trades (id, version, symbol, dir, signal_open, entry_time, entry, stop, risk, atr, capped, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'OPEN') ON CONFLICT DO NOTHING",
        [p.id, p.version, p.symbol, p.dir, p.signalOpen, p.entryTime, p.entry, p.stop, p.risk, p.atr, p.capped],
      );
    },
    async closeTrade(t) {
      await q.query(
        "UPDATE shadow_trades SET status = 'CLOSED', exit_reason = $2, exit = $3, exit_time = $4, gross_r = $5, cost_r = $6, funding_r = $7, net_r = $8, funding_events = $9, closed_at = now() WHERE id = $1 AND status = 'OPEN'",
        [t.id, t.exitReason, t.exit, t.exitTime, t.grossR, t.costR, t.fundingR, t.netR, t.fundingEvents],
      );
    },
    async setCursor(version, symbol, openTime) {
      await q.query(
        "INSERT INTO shadow_cursor (version, symbol, last_candle_open) VALUES ($1, $2, $3) ON CONFLICT (version, symbol) DO UPDATE SET last_candle_open = GREATEST(shadow_cursor.last_candle_open, EXCLUDED.last_candle_open), updated_at = now()",
        [version, symbol, openTime],
      );
    },
    async insertFunding(symbol, events) {
      for (const f of events) {
        await q.query("INSERT INTO shadow_funding (symbol, funding_time, rate, mark) VALUES ($1, $2, $3, $4) ON CONFLICT (symbol, funding_time) DO NOTHING", [symbol, f.t, f.rate, f.mark]);
      }
    },
    async insertRun(run) {
      await insertRunQ(q, run);
    },
  };
}

async function insertRunQ(q: Q, run: RunRecord) {
  await q.query(
    "INSERT INTO shadow_runs (version, trigger, started_at, finished_at, status, stats, error) VALUES ($1, $2, to_timestamp($3 / 1000.0), to_timestamp($4 / 1000.0), $5, $6::jsonb, $7)",
    [run.version, run.trigger, run.startedAt, run.finishedAt, run.status, JSON.stringify(run.stats), run.error],
  );
}

let repoOverride: ShadowRepo | null = null;
// Tests only: replaces the database repository.
export function setShadowRepo(r: ShadowRepo | null) {
  repoOverride = r;
}
export const shadowRepo = (): ShadowRepo => repoOverride ?? sqlRepo();

export function sqlRepo(db: { pool: any } = getDatabase()): ShadowRepo {
  const pool = db.pool;
  return {
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows } = await client.query("SELECT pg_try_advisory_xact_lock($1::bigint) AS ok", [LOCK_KEY]);
        if (!rows[0]?.ok) {
          await client.query("ROLLBACK");
          return { locked: false };
        }
        const value = await fn(txApi(client));
        await client.query("COMMIT");
        return { locked: true, value };
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    insertRun: (run) => insertRunQ(pool, run),
    async lastRunAt(version) {
      const { rows } = await pool.query("SELECT EXTRACT(EPOCH FROM max(started_at)) * 1000 AS t FROM shadow_runs WHERE version = $1 AND status <> 'LOCKED'", [version]);
      return num(rows[0]?.t);
    },
    async read(version) {
      // Keep cursor and open-position rows on one MVCC snapshot. The shadow runner uses this
      // pair to choose funding history; separate pool queries could straddle a concurrent commit.
      const client = await pool.connect();
      try {
        await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const [strategy, trades, counts, signals, runs, cursors] = await Promise.all([
          client.query("SELECT version, spec_hash, EXTRACT(EPOCH FROM created_at) * 1000 AS created FROM shadow_strategy WHERE version = $1", [version]),
          client.query("SELECT * FROM shadow_trades WHERE version = $1 ORDER BY entry_time", [version]),
          client.query("SELECT outcome, count(*)::int AS n FROM shadow_signals WHERE version = $1 GROUP BY outcome", [version]),
          client.query("SELECT * FROM shadow_signals WHERE version = $1 ORDER BY signal_open DESC LIMIT 100", [version]),
          client.query("SELECT *, EXTRACT(EPOCH FROM started_at) * 1000 AS s, EXTRACT(EPOCH FROM finished_at) * 1000 AS f FROM shadow_runs WHERE version = $1 ORDER BY id DESC LIMIT 30", [version]),
          client.query("SELECT symbol, last_candle_open FROM shadow_cursor WHERE version = $1", [version]),
        ]);
        await client.query("COMMIT");
        const s = strategy.rows[0];
        return {
          strategy: s ? { version: s.version, specHash: s.spec_hash, createdAt: Number(s.created) } : null,
          trades: trades.rows.map(rowToTrade) as any,
          signalCounts: Object.fromEntries(counts.rows.map((r: any) => [r.outcome, Number(r.n)])),
          signals: signals.rows.map((r: any) => ({ version: r.version, symbol: r.symbol, signalOpen: Number(r.signal_open), dir: r.dir, outcome: r.outcome, reasons: r.reasons ?? [], detail: r.detail ?? {} })),
          runs: runs.rows.map((r: any) => ({ version: r.version, trigger: r.trigger, startedAt: Number(r.s), finishedAt: Number(r.f), status: r.status, stats: r.stats ?? {}, error: r.error })),
          cursors: Object.fromEntries(cursors.rows.map((r: any) => [r.symbol, Number(r.last_candle_open)])),
        };
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
  };
}
