-- EMIN AI TRADING — V2-BE1 shadow ledger (research only): one additive table in the existing database.
-- Same entries as Candidate V1 (read from shadow_trades, never written); only the exit differs (stop to entry at +1R).
-- Nothing existing is altered, dropped or deleted.
CREATE TABLE IF NOT EXISTS shadow_be1_trades (
  id              text PRIMARY KEY,
  v1_id           text NOT NULL UNIQUE,
  symbol          text NOT NULL,
  dir             text NOT NULL CHECK (dir IN ('LONG', 'SHORT')),
  signal_open     bigint NOT NULL,
  entry_time      bigint NOT NULL,
  entry           double precision NOT NULL,
  initial_stop    double precision NOT NULL,
  stop            double precision NOT NULL,
  risk            double precision NOT NULL CHECK (risk > 0),
  be_moved_at     bigint,
  last_candle     bigint,
  status          text NOT NULL CHECK (status IN ('OPEN', 'CLOSED')),
  exit_reason     text CHECK (exit_reason IN ('STOP', 'GAP_STOP', 'BE_STOP', 'GAP_BE', 'EXPIRED', 'REVERSED')),
  exit            double precision,
  exit_time       bigint,
  gross_r         double precision,
  fee_r           double precision,
  slippage_r      double precision,
  funding_r       double precision,
  net_r           double precision,
  funding_events  integer,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
