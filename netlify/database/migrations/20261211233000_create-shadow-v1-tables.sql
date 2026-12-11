-- EMIN AI TRADING — shadow (gölge) engine Candidate V1: separate tables only.
-- Additive: creates new shadow_* tables and indexes. Nothing existing is altered, dropped or deleted, and no
-- live data lives in this database. Times are Unix milliseconds (bigint), as in the Binance data.

CREATE TABLE IF NOT EXISTS shadow_strategy (
  version     text PRIMARY KEY,
  spec_hash   text NOT NULL,
  spec        jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS shadow_cursor (
  version           text NOT NULL,
  symbol            text NOT NULL,
  last_candle_open  bigint NOT NULL,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (version, symbol)
);

CREATE TABLE IF NOT EXISTS shadow_signals (
  version      text NOT NULL,
  symbol       text NOT NULL,
  signal_open  bigint NOT NULL,
  dir          text NOT NULL CHECK (dir IN ('LONG', 'SHORT')),
  outcome      text NOT NULL CHECK (outcome IN ('TAKEN', 'MISSED', 'IGNORED_SAME_DIR', 'REJECTED')),
  reasons      jsonb NOT NULL DEFAULT '[]'::jsonb,
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,
  recorded_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (version, symbol, signal_open)
);

CREATE TABLE IF NOT EXISTS shadow_trades (
  id              text PRIMARY KEY,
  version         text NOT NULL,
  symbol          text NOT NULL,
  dir             text NOT NULL CHECK (dir IN ('LONG', 'SHORT')),
  signal_open     bigint NOT NULL,
  entry_time      bigint NOT NULL,
  entry           double precision NOT NULL,
  stop            double precision NOT NULL,
  risk            double precision NOT NULL CHECK (risk > 0),
  atr             double precision NOT NULL,
  capped          boolean NOT NULL DEFAULT false,
  status          text NOT NULL CHECK (status IN ('OPEN', 'CLOSED')),
  exit_reason     text CHECK (exit_reason IN ('STOP', 'GAP_STOP', 'EXPIRED', 'REVERSED')),
  exit            double precision,
  exit_time       bigint,
  gross_r         double precision,
  cost_r          double precision,
  funding_r       double precision,
  net_r           double precision,
  funding_events  integer,
  opened_at       timestamptz NOT NULL DEFAULT now(),
  closed_at       timestamptz,
  UNIQUE (version, symbol, signal_open)
);

-- At most one open shadow position per strategy version and symbol.
CREATE UNIQUE INDEX IF NOT EXISTS shadow_trades_one_open ON shadow_trades (version, symbol) WHERE status = 'OPEN';
CREATE INDEX IF NOT EXISTS shadow_trades_version_entry ON shadow_trades (version, entry_time);

CREATE TABLE IF NOT EXISTS shadow_funding (
  symbol        text NOT NULL,
  funding_time  bigint NOT NULL,
  rate          double precision NOT NULL,
  mark          double precision,
  PRIMARY KEY (symbol, funding_time)
);

CREATE TABLE IF NOT EXISTS shadow_runs (
  id           bigserial PRIMARY KEY,
  version      text NOT NULL,
  trigger      text NOT NULL,
  started_at   timestamptz NOT NULL,
  finished_at  timestamptz NOT NULL,
  status       text NOT NULL,
  stats        jsonb NOT NULL DEFAULT '{}'::jsonb,
  error        text
);

CREATE INDEX IF NOT EXISTS shadow_runs_version_started ON shadow_runs (version, started_at);
