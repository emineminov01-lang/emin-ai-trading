// V2-BE1 research ledger: pure exit logic by hand, isolation from V1 data and from orders / Telegram.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { followBE1, trackBE1 } from "../netlify/shadow/be1.mts";

const H = 3600_000;
const T0 = Date.UTC(2026, 11, 12, 19);
const c = (k, o, h, l, cl) => ({ openTime: T0 + k * H, open: o, high: h, low: l, close: cl, closeTime: T0 + (k + 1) * H - 1 });
const v1 = (over = {}) => ({ id: "V1-SOL-1h-1", symbol: "SOL", dir: "SHORT", signalOpen: T0 - H, entryTime: T0, entry: 100, stop: 102, risk: 2, status: "OPEN", exitReason: null, exit: null, exitTime: null, ...over });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);

test("stop moves to entry only after a CLOSED candle reached +1R, then exits at entry (BE_STOP); costs by hand", () => {
  const cs = [c(0, 100, 101, 98.5, 99), c(1, 99, 99.5, 97.9, 98.2), c(2, 98.2, 100.1, 98, 99.8)];
  const b = followBE1(v1(), cs, [{ t: T0 + 90 * 60_000, rate: 0.0001, mark: 99 }], T0 + 10 * H);
  assert.equal(b.status, "CLOSED");
  assert.equal(b.exitReason, "BE_STOP");
  assert.equal(b.exit, 100);
  assert.equal(b.beMovedAt, T0 + 2 * H - 1);
  close(b.grossR, 0);
  close(b.feeR, (0.0005 * 200) / 2);
  close(b.slippageR, (0.0002 * 200) / 2);
  close(b.fundingR, (0.0001 * 99) / 2); // SHORT receives positive funding
  close(b.netR, -0.05 - 0.02 + 0.00495);
});

test("same-candle +1R and stop: original stop counts (conservative); stays OPEN with no exit; expiry after 48 candles", () => {
  const b = followBE1(v1(), [c(0, 100, 102.5, 97.5, 99)], [], T0 + 5 * H);
  assert.equal(b.exitReason, "STOP");
  close(b.grossR, -1);
  const open = followBE1(v1(), [c(0, 100, 101, 99, 99.5)], [], T0 + 5 * H);
  assert.equal(open.status, "OPEN");
  assert.equal(open.lastCandle, T0);
  const flat = Array.from({ length: 50 }, (_, k) => c(k, 100, 100.5, 99.5, 100));
  const e = followBE1(v1(), flat, [], T0 + 60 * H);
  assert.equal(e.exitReason, "EXPIRED");
  assert.equal(e.exitTime, T0 + 48 * H - 1);
});

test("a missing hour writes nothing; candles that have not closed are ignored; V1 reversal is followed", () => {
  assert.equal(followBE1(v1(), [c(0, 100, 101, 99, 100), c(2, 100, 101, 99, 100)], [], T0 + 5 * H), null);
  const b = followBE1(v1(), [c(0, 100, 101, 99, 100), c(1, 100, 104, 96, 100)], [], T0 + H + 5);
  assert.equal(b.status, "OPEN", "the forming candle is not used");
  const r = followBE1(v1({ status: "CLOSED", exitReason: "REVERSED", exit: 99, exitTime: T0 + 2 * H }), [c(0, 100, 101, 99, 100), c(1, 100, 100.5, 99, 99.2), c(2, 99, 110, 90, 99)], [], T0 + 10 * H);
  assert.equal(r.exitReason, "REVERSED");
  assert.equal(r.exit, 99);
});

test("trackBE1: reads V1 rows (SELECT only), writes only shadow_be1_trades, idempotent, never throws", async () => {
  const sql = [];
  const db = { async query(t) { sql.push(t); if (t.startsWith("SELECT t.*")) return { rows: [{ id: "V1-SOL-1h-1", symbol: "SOL", dir: "SHORT", signal_open: T0 - H, entry_time: T0, entry: 100, stop: 102, risk: 2, status: "OPEN" }] }; return { rows: [] }; } };
  const market = { klinesFrom: async () => [c(0, 100, 101, 99, 100)] };
  const r = await trackBE1({ db, market, now: T0 + 3 * H });
  assert.equal(r.status, "OK");
  assert.equal(r.open, 1);
  for (const t of sql.filter((x) => !x.startsWith("SELECT"))) assert.match(t, /^INSERT INTO shadow_be1_trades .* WHERE shadow_be1_trades\.status = 'OPEN'$/s);
  const bad = await trackBE1({ db: { query: async () => { throw new Error("db down"); } }, market, now: T0 });
  assert.equal(bad.status, "ERROR");
});

test("isolation: BE1 never writes V1 tables, sends no order / Telegram, and the migration is additive", () => {
  const src = readFileSync(new URL("../netlify/shadow/be1.mts", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
  assert.ok(!/(INSERT INTO|UPDATE|DELETE FROM)\s+shadow_(trades|signals|cursor|funding|runs|strategy)\b/i.test(src));
  assert.ok(!/api\.telegram|telegram\.mts|telegram-bot|sendMessage|bitvavo|\/order|newOrder|withdraw|getStore|process\.env|apiKey|signature/i.test(src));
  const m = readFileSync(new URL("../netlify/database/migrations/20261214090000_create-shadow-be1-table.sql", import.meta.url), "utf8").replace(/--.*$/gm, "");
  assert.ok(!/\b(DROP|ALTER|DELETE|UPDATE|TRUNCATE|INSERT)\b/i.test(m));
  assert.deepEqual([...m.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((x) => x[1]), ["shadow_be1_trades"]);
  const run = readFileSync(new URL("../netlify/functions/shadow-run.mts", import.meta.url), "utf8");
  assert.match(run, /schedule: "2 \* \* \* \*"/, "no new schedule; V1's hourly run is reused");
  assert.ok(run.indexOf("runShadow(") < run.indexOf("trackBE1("), "BE1 runs only after V1 finished");
});
