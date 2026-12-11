// Shadow V1 — hourly run: identical to the backtest when every hour runs on time, idempotent, locked, atomic,
// K8 for missed hours, refuses a changed rule set. Uses the frozen fixture through a fake public-data client and an
// in-memory repository with the database semantics; no network, no database, no Blobs, no Telegram.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAll } from "./shadow-fixture.mjs";
import { cutData, fixtureMarket, memoryRepo, sliceFrom } from "./shadow-helpers.mjs";
import { runShadow } from "../netlify/shadow/runner.mts";
import { backtest } from "../netlify/shadow/backtest.mts";
import { SPEC, SPEC_HASH } from "../netlify/shadow/spec.mts";

const H = 3600_000;
const END = Date.UTC(2026, 11, 11, 23);
const START = END - 90 * 24 * H; // 90 days of hourly runs
const recent = () => sliceFrom(loadAll(), START - 1200 * H);
const at = (hour) => hour + 2 * 60_000; // the schedule runs at minute 2

async function hourly(repo, clock, market, from, to, skip = new Set()) {
  const out = [];
  for (let h = from; h <= to; h += H) {
    if (skip.has(h)) continue;
    clock.now = at(h);
    repo.setClock?.(clock.now);
    out.push(await runShadow({ now: clock.now, market, repo, trigger: "test" }));
  }
  return out;
}

const strip = ({ status, ...t }) => t;

test("hourly shadow runs over 90 days produce exactly the backtest trades and signals of the same period", async () => {
  const data = recent();
  const repo = memoryRepo();
  const clock = { now: 0 };
  const market = fixtureMarket(data, clock);
  const runs = await hourly(repo, clock, market, START, END);
  assert.ok(runs.every((r) => r.status === "OK"), JSON.stringify(runs.find((r) => r.status !== "OK")));

  // Backtest on the same data, signals judged from the first candle the shadow saw (its first run's newest candle).
  const bt = backtest(cutData(data, at(END)), { signalsFrom: START - H, collectSignals: true });
  const live = Object.values(repo.db.trades);
  const liveClosed = live.filter((t) => t.status === "CLOSED").map(strip).sort((a, b) => (a.id < b.id ? -1 : 1));
  const btClosed = [...bt.trades].sort((a, b) => (a.id < b.id ? -1 : 1));
  assert.ok(btClosed.length >= 20, `enough trades to compare (${btClosed.length})`);
  assert.equal(liveClosed.length, btClosed.length);
  for (let i = 0; i < btClosed.length; i++) {
    const { fundingEvents: fa, ...a } = liveClosed[i];
    const { fundingEvents: fb, ...b } = btClosed[i];
    assert.deepEqual(a, b, `trade ${b.id}`);
    assert.equal(fa, fb);
  }
  // The last run also enters on the still-forming candle END (the backtest data ends before it): compared apart.
  const liveOpen = live.filter((t) => t.status === "OPEN" && t.entryTime < END).map(strip).sort((a, b) => (a.id < b.id ? -1 : 1));
  assert.deepEqual(liveOpen, [...bt.open].sort((a, b) => (a.id < b.id ? -1 : 1)));
  const sigKey = (s) => `${s.symbol}|${s.signalOpen}|${s.outcome}`;
  const lastSignals = Object.values(repo.db.signals).filter((s) => s.signalOpen === END - H);
  assert.ok(lastSignals.every((s) => s.outcome !== "MISSED"));
  assert.deepEqual(Object.values(repo.db.signals).filter((s) => s.signalOpen < END - H).map(sigKey).sort(), bt.signals.map(sigKey).sort());
  assert.ok(!Object.values(repo.db.signals).some((s) => s.outcome === "MISSED"), "no hour was missed");
  for (const s of SPEC.symbols) assert.equal(repo.db.cursor[`V1|${s}`], END - H);
  assert.equal(repo.db.strategy.V1.specHash, SPEC_HASH);
});

test("the same hour twice writes nothing new (idempotent) and a concurrent run writes nothing (lock)", async () => {
  const data = loadAll();
  const repo = memoryRepo();
  const clock = { now: 0 };
  const market = fixtureMarket(data, clock);
  await hourly(repo, clock, market, END - 200 * H, END);
  const before = JSON.stringify({ ...repo.db, runs: [] });
  const again = await runShadow({ now: at(END), market, repo });
  assert.equal(again.status, "OK");
  assert.ok(Object.values(again.stats.symbols).every((s) => s.candles === 0));
  assert.equal(JSON.stringify({ ...repo.db, runs: [] }), before, "no row added or changed");

  repo.state.locked = true; // another run holds the advisory lock
  const r = await runShadow({ now: at(END) + 60_000, market, repo });
  repo.state.locked = false;
  assert.equal(r.status, "LOCKED");
  assert.equal(JSON.stringify({ ...repo.db, runs: [] }), before);
  assert.equal(repo.db.runs.at(-1).status, "LOCKED");
});

test("a failure in the middle of a run rolls everything back; a changed rule set is refused", async () => {
  const data = loadAll();
  const clock = { now: at(END - 100 * H) };
  const market = fixtureMarket(data, clock);
  const repo = memoryRepo();
  await hourly(repo, clock, market, END - 100 * H, END - 50 * H);
  const snapshot = JSON.stringify({ ...repo.db, runs: [] });
  repo.state.failOn = "insertSignal";
  const r = await hourly(repo, clock, market, END - 49 * H, END);
  repo.state.failOn = null;
  assert.ok(r.some((x) => x.status === "ERROR"));
  // runs that wrote a signal failed as a whole; nothing of them is kept, and the cursor did not skip their candles
  const failedHours = r.filter((x) => x.status === "ERROR").length;
  assert.ok(failedHours >= 1);
  const resumed = await runShadow({ now: at(END), market, repo });
  assert.equal(resumed.status, "OK");
  assert.ok(Object.values(resumed.stats.symbols).some((s) => s.candles > 1), "the next run catches up the rolled-back candles");
  assert.notEqual(JSON.stringify({ ...repo.db, runs: [] }), snapshot);

  const other = memoryRepo();
  other.db.strategy.V1 = { specHash: "0".repeat(64), spec: {}, createdAt: 0 };
  const m = await runShadow({ now: at(END), market, repo: other });
  assert.equal(m.status, "ERROR");
  assert.match(m.error, /SPEC_HASH_MISMATCH/);
  assert.deepEqual(Object.keys(other.db.trades), []);
  assert.deepEqual(Object.keys(other.db.cursor), []);
});

test("missed hours (K8): their signals are recorded as MISSED, no position is opened retroactively, exits stay exact", async () => {
  const data = recent();
  const repo = memoryRepo();
  const clock = { now: 0 };
  const market = fixtureMarket(data, clock);
  const from = START;
  // a 12-hour outage every 5 days
  const skip = new Set();
  for (let h = from + 30 * H; h <= END; h += 120 * H) for (let k = 0; k < 12; k++) skip.add(h + k * H);
  await hourly(repo, clock, market, from, END, skip);
  const missed = Object.values(repo.db.signals).filter((s) => s.outcome === "MISSED");
  const bt = backtest(cutData(data, at(END)), { signalsFrom: from - H });
  const btById = new Map(bt.trades.concat(bt.open).map((t) => [t.id, t]));
  for (const t of Object.values(repo.db.trades)) {
    // every shadow position was entered at the open of the hour in which the run saw its signal on time
    assert.ok(!skip.has(t.entryTime), `${t.id} entered during an outage`);
    const b = btById.get(t.id);
    if (b && t.status === "CLOSED" && b.exitReason) {
      assert.equal(t.exitReason, b.exitReason, t.id);
      assert.ok(Math.abs(t.netR - b.netR) < 1e-12, t.id);
    }
  }
  // a missed signal's entry candle started in an outage hour (the run that saw it came after the grace)
  for (const s of missed) assert.ok(skip.has(s.signalOpen + H), `${s.symbol} ${s.signalOpen} missed outside an outage`);
  assert.ok(missed.every((s) => !repo.db.trades[`V1-${s.symbol}-1h-${s.signalOpen}`]), "no trade for a missed signal");
  const ids = Object.keys(repo.db.trades);
  assert.equal(new Set(ids).size, ids.length);
  // at most one open position per symbol
  for (const s of SPEC.symbols) assert.ok(Object.values(repo.db.trades).filter((t) => t.symbol === s && t.status === "OPEN").length <= 1);
});

test("a late run (after the 15-minute grace) records the signal as MISSED; a failing symbol does not stop the others", async () => {
  const data = recent();
  const repo = memoryRepo();
  const clock = { now: 0 };
  const bad = fixtureMarket(data, clock, { failSymbols: new Set(["XRP"]) });
  clock.now = at(END - 10 * H);
  const r = await runShadow({ now: clock.now, market: bad, repo });
  assert.equal(r.status, "PARTIAL");
  assert.match(r.stats.symbols.XRP.error, /503/);
  assert.equal(repo.db.cursor["V1|XRP"], undefined, "XRP cursor not moved");
  assert.ok(repo.db.cursor["V1|BTC"]);
  // grace: the same logic with a run at minute 20 marks a fresh signal MISSED
  const late = memoryRepo();
  const lateClock = { now: 0 };
  const m = fixtureMarket(data, lateClock);
  const sig = backtest(cutData(data, at(END)), { signalsFrom: START, collectSignals: true }).signals.find((s) => s.outcome === "TAKEN");
  // run 1 while the signal candle is still forming (starts the cursor), run 2 twenty minutes into the entry candle
  lateClock.now = sig.signalOpen + 2 * 60_000;
  await runShadow({ now: lateClock.now, market: m, repo: late });
  lateClock.now = sig.signalOpen + H + 20 * 60_000;
  await runShadow({ now: lateClock.now, market: m, repo: late });
  const rec = late.db.signals[`V1|${sig.symbol}|${sig.signalOpen}`];
  assert.equal(rec.outcome, "MISSED");
  assert.equal(late.db.trades[`V1-${sig.symbol}-1h-${sig.signalOpen}`], undefined);
});
