// Shadow V1 — golden backtest on frozen Binance USDⓈ-M history (2021-01-01 → 2026-12-11 23:00 UTC).
// Proves, trade ID by trade ID, that the shadow engine reproduces the research result (1,652 trades, +0.089R;
// from 2022-12-15: 1,113 trades, +0.138R) and that an independent reference implementation agrees exactly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadAll, rawHash, SYMBOLS } from "./shadow-fixture.mjs";
import { referenceSymbol } from "./shadow-reference.mjs";
import { backtest, backtestSymbol } from "../netlify/shadow/backtest.mts";
import { REFERENCE, SPEC_HASH } from "../netlify/shadow/spec.mts";
import { summarize } from "../netlify/shadow/report.mts";

const golden = JSON.parse(readFileSync(new URL("./fixtures/shadow-v1/golden-trades.json", import.meta.url), "utf8"));
const FROM = Date.parse("2022-12-15T00:00:00Z");
let engine = null;
const run = () => (engine ??= backtest(loadAll()).trades);

test("frozen data is unchanged (sha256 per symbol) and complete", () => {
  for (const s of SYMBOLS) assert.equal(rawHash(s), golden.dataHashes[s], `${s} fixture changed`);
  for (const d of loadAll()) {
    assert.equal(d.candles.length, 52103);
    assert.equal(d.candles[0].openTime, Date.parse(REFERENCE.dataFrom));
    assert.equal(d.candles.at(-1).closeTime + 1, Date.parse(REFERENCE.dataTo));
    for (let i = 1; i < d.candles.length; i++) assert.equal(d.candles[i].openTime - d.candles[i - 1].openTime, 3600_000);
  }
  assert.equal(golden.specHash, SPEC_HASH, "golden list was made with another rule set");
});

test("engine reproduces the golden trade list exactly: every ID, exit reason and net R", () => {
  const trades = run();
  assert.equal(trades.length, 1652);
  const rows = trades.map((t) => [t.id, t.exitReason, t.netR]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  assert.equal(rows.length, golden.rows.length);
  for (let i = 0; i < rows.length; i++) {
    assert.equal(rows[i][0], golden.rows[i][0], `trade ${i} id`);
    assert.equal(rows[i][1], golden.rows[i][1], `${rows[i][0]} exit reason`);
    assert.ok(Math.abs(rows[i][2] - golden.rows[i][2]) < 1e-8, `${rows[i][0]} net R ${rows[i][2]} vs ${golden.rows[i][2]}`);
  }
  assert.equal(new Set(rows.map((r) => r[0])).size, 1652, "no duplicate trade IDs");
});

test("headline results: 1,652 trades / +0.089R and from 2022-12-15: 1,113 trades / +0.138R", () => {
  const trades = run();
  const all = summarize(trades);
  assert.equal(all.closed, REFERENCE.full.trades);
  assert.equal(Number(all.avgNetR.toFixed(3)), REFERENCE.full.avgNetR);
  assert.ok(Math.abs(all.sumNetR - golden.sumNetR) < 1e-3);
  const sub = summarize(trades.filter((t) => t.entryTime >= FROM));
  assert.equal(sub.closed, REFERENCE.from20221215.trades);
  assert.equal(Number(sub.avgNetR.toFixed(3)), REFERENCE.from20221215.avgNetR);
  assert.equal(golden.from20221215.trades, 1113);
});

test("independent reference implementation of the research run agrees trade by trade", () => {
  const ref = loadAll().flatMap(referenceSymbol);
  const eng = new Map(run().map((t) => [t.id, t]));
  assert.equal(ref.length, eng.size);
  for (const r of ref) {
    const e = eng.get(r.id);
    assert.ok(e, `${r.id} missing in engine`);
    assert.equal(e.exitReason, r.why, r.id);
    assert.equal(e.entryTime, r.entryTime, r.id);
    assert.ok(Math.abs(e.netR - r.net) < 1e-9, `${r.id}: ${e.netR} vs ${r.net}`);
  }
});

test("deterministic: a second run on the same frozen data gives identical trades", () => {
  const d = loadAll()[0];
  const a = backtestSymbol(d).trades;
  const b = run().filter((t) => t.symbol === d.symbol);
  assert.deepEqual(a, b);
});
