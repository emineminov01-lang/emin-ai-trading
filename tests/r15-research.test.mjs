// Research / shadow filters (public/js/risk-filters.js) and the R15 15m-A historical harness (research/r15).
// No network: synthetic data only. Checks market sessions with US daylight saving, the cost split, COST_OK, the Gemini
// verdict, PF / drawdown, the absence of look-ahead in the research signals, the research cost settlement and that the
// live engine, collector and Telegram code do not use any of it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { costR, newFuturesRecord, trackFutures } from "../public/js/futures.js";
import { costBreakdown, costCheck, extendedStats, marketSession, panelPerformance, sessionCheck, visionVerdict, trendFlag, maxDrawdownR } from "../public/js/risk-filters.js";
import { assertAllowed } from "../research/r15/data.mjs";
import { renderPerf } from "../public/js/perf-panel.js";
import { decideAt, lastClosedBefore } from "../research/r15/signals.mjs";
import { open15, settle, step15 } from "../research/r15/simulate.mjs";
import { SPEC, SPEC_HASH } from "../research/r15/spec.mjs";

const U = (s) => Date.parse(s);

test("session: US equities follow New York time across the daylight-saving switch (8 Mar 2026)", () => {
  // Friday 6 Mar 2026, EST (UTC−5): regular session 14:30–21:00 UTC
  assert.equal(marketSession("SPY", U("2026-03-06T14:29:00Z")).state, "EXTENDED");
  assert.equal(marketSession("SPY", U("2026-03-06T14:30:00Z")).state, "OPEN");
  assert.equal(marketSession("SPY", U("2026-03-06T20:00:00Z")).state, "OPEN");
  // Monday 9 Mar 2026, EDT (UTC−4): regular session 13:30–20:00 UTC
  assert.equal(marketSession("QQQ", U("2026-03-09T13:29:00Z")).state, "EXTENDED");
  assert.equal(marketSession("QQQ", U("2026-03-09T13:30:00Z")).state, "OPEN");
  assert.equal(marketSession("QQQ", U("2026-03-09T20:00:00Z")).state, "EXTENDED");
  assert.equal(marketSession("QQQ", U("2026-03-10T02:00:00Z")).state, "CLOSED");
});

test("session: weekend, holiday and early close of US equities", () => {
  assert.equal(marketSession("SPY", U("2026-12-12T19:15:00Z")).state, "CLOSED"); // Saturday
  assert.equal(marketSession("SPY", U("2026-12-13T15:00:00Z")).state, "CLOSED"); // Sunday
  assert.equal(marketSession("SPY", U("2026-11-26T15:00:00Z")).state, "CLOSED"); // Thanksgiving
  assert.equal(marketSession("SPY", U("2026-11-27T17:59:00Z")).state, "OPEN"); // early close day, 12:59 EST
  assert.equal(marketSession("SPY", U("2026-11-27T18:30:00Z")).state, "EXTENDED"); // after the 13:00 EST close
  assert.equal(marketSession("SPY", U("2026-07-03T15:00:00Z")).state, "CLOSED"); // Independence Day observed
});

test("session: metals Globex hours, daily break and summer time", () => {
  assert.equal(marketSession("XAU", U("2026-12-12T19:15:00Z")).state, "CLOSED"); // Saturday
  assert.equal(marketSession("XAU", U("2026-12-13T22:00:00Z")).state, "CLOSED"); // Sunday 17:00 EST
  assert.equal(marketSession("XAU", U("2026-12-13T23:00:00Z")).state, "OPEN"); // Sunday 18:00 EST
  assert.equal(marketSession("XAG", U("2026-12-14T22:30:00Z")).state, "CLOSED"); // daily break 17:30 EST
  assert.equal(marketSession("XAG", U("2026-12-14T23:00:00Z")).state, "OPEN");
  assert.equal(marketSession("XAU", U("2026-12-18T22:00:00Z")).state, "CLOSED"); // Friday 17:00 EST
  assert.equal(marketSession("XAU", U("2026-07-12T22:00:00Z")).state, "OPEN"); // Sunday 18:00 EDT (summer)
  assert.equal(marketSession("XAU", U("2026-12-25T15:00:00Z")).state, "CLOSED"); // Christmas
  for (const s of ["BTC", "ETH", "XRP", "SOL"]) assert.equal(marketSession(s, U("2026-12-12T19:15:00Z")).state, "OPEN");
});

test("session: SESSION_OK needs both the signal candle and the entry inside the session (live audit case)", () => {
  // XAU-15m-1797102000000, opened Saturday 12.12.2026 19:15 UTC (net −4,27R in the 18.12 audit)
  assert.equal(sessionCheck({ symbol: "XAU", time: 1797102016403, candleOpenTime: 1797102000000 - 900_000 }).ok, false);
  // candle 13:15–13:30 UTC (pre-market, EST) and entry 13:30: entry is not yet in the regular session
  assert.equal(sessionCheck({ symbol: "SPY", time: U("2026-12-14T14:30:01Z"), candleOpenTime: U("2026-12-14T14:15:00Z") }).ok, false);
  assert.equal(sessionCheck({ symbol: "SPY", time: U("2026-12-14T14:45:01Z"), candleOpenTime: U("2026-12-14T14:30:00Z") }).ok, true);
  assert.equal(sessionCheck({ symbol: "SPY", time: U("2026-12-14T14:30:01Z"), candleOpenTime: U("2026-12-14T14:15:00Z") }, { allowExtended: true }).ok, true);
});

const rec = (o = {}) => ({ id: "X", symbol: "BTC", tf: "15m", dir: "LONG", entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2, rr: [1, 2, 3], hits: [false, false, false], status: "SL", exit: 98, r: -1, time: U("2026-12-14T15:00:00Z"), closedAt: U("2026-12-14T16:00:00Z"), ...o });

test("costs: the official split equals the live cost figure; the realistic model uses the real exit and the session", () => {
  for (const r of [rec(), rec({ entry: 3735.33, risk: 1.6, symbol: "XAU" }), rec({ entry: 0.7874, risk: 0.0232, symbol: "XRP" })]) {
    const b = costBreakdown(r);
    assert.ok(Math.abs(b.official.feeR + b.official.slipR - costR(r)) < 2e-4);
    assert.ok(Math.abs(b.official.feeR / b.official.slipR - 0.05 / 0.02) < 0.01);
  }
  // stop at 98: realistic notional = 100 + 98
  const b = costBreakdown(rec()).realistic;
  assert.ok(Math.abs(b.feeR - (0.0005 * 198) / 2) < 1e-4 && Math.abs(b.slipR - (0.0002 * 198) / 2) < 1e-4);
  // TradFi on a Saturday: thin book → 0.10 % slippage per side
  const t = costBreakdown(rec({ symbol: "SPY", time: U("2026-12-12T19:15:00Z") })).realistic;
  assert.equal(t.thin, true);
  assert.ok(Math.abs(t.slipR - (0.001 * 198) / 2) < 1e-4);
});

test("COST_OK: cost / R and the net TP1 R/R; the XAU weekend case fails, a normal crypto signal passes", () => {
  const xau = costCheck({ symbol: "XAU", entry: 3735.33, risk: 1.6, tp1: 3736.93, time: 1797102016403 });
  assert.equal(xau.ok, false);
  assert.ok(xau.costR > 5); // 2 × (0.05 + 0.10) % × 3735.33 / 1.6
  const btc = costCheck({ symbol: "BTC", entry: 100, risk: 1.5, tp1: 101.5, time: U("2026-12-14T15:00:00Z") });
  assert.equal(btc.ok, true);
  assert.ok(Math.abs(btc.costR - 0.14 / 1.5) < 1e-4);
  assert.ok(Math.abs(btc.netTp1RR - (1 - btc.costR) / (1 + btc.costR)) < 1e-3);
  assert.ok(Math.abs(btc.netTp1R - (1 - btc.costR)) < 1e-4);
  assert.equal(costCheck({ symbol: "BTC", entry: 100, risk: 0.56, tp1: 100.56, time: U("2026-12-14T15:00:00Z") }, { maxCostR: 0.25 }).ok, true); // 0.25R exactly
  assert.equal(costCheck({ symbol: "BTC", entry: 100, risk: 0.55, tp1: 100.55, time: U("2026-12-14T15:00:00Z") }, { maxCostR: 0.25 }).ok, false);
});

test("Gemini verdict and trend flag are read from the stored checklist without changing the record", () => {
  const q = (status, detail, visionState = "MATCH") => ({ quality: { visionState, checks: [{ id: "VISION_SAME_CANDLE", status, detail }, { id: "MTF_ALIGNED", status: status === "PASS" ? "PASS" : "WARN" }] } });
  assert.equal(visionVerdict(q("PASS", "Görsel AI aynı mumu okudu ve aynı yönde")), "AYNI_YON");
  assert.equal(visionVerdict(q("WARN", "UYUŞMAZLIK: görsel AI aynı mumda BEKLE görüyor")), "BEKLE");
  assert.equal(visionVerdict(q("WARN", "UYUŞMAZLIK: görsel AI aynı mumda SHORT görüyor")), "TERS_YON");
  assert.equal(visionVerdict(q("NA", "Görsel AI bu mum için çalıştırılmadı", "NONE")), "CALISMADI");
  assert.equal(visionVerdict(q("WARN", "ESKİ VERİ: görsel AI önceki bir mumu okumuş", "STALE")), "KULLANILMADI");
  assert.equal(visionVerdict({}), "KAYIT_YOK");
  assert.equal(trendFlag(q("PASS", "")), "UYUMLU");
  assert.equal(trendFlag(q("WARN", "")), "TERS");
  assert.equal(trendFlag({}), "BILINMIYOR");
  assert.equal(trendFlag({ qualityScore: 80, againstTrend: false }), "YAKLASIK_UYUMLU");
  assert.equal(trendFlag({ qualityScore: 80, againstTrend: true }), "YAKLASIK_TERS");
  const r = q("PASS", "x");
  const before = JSON.stringify(r);
  visionVerdict(r);
  assert.equal(JSON.stringify(r), before);
});

test("panel filters: missing trend is UNKNOWN, explicit trend failures fail, archived aligned trend is approximate UNKNOWN", () => {
  const base = rec({ tf: "15m" });
  const pass = { ...base, id: "pass", quality: { checks: [{ id: "MTF_ALIGNED", status: "PASS" }] } };
  const fail = { ...base, id: "fail", quality: { checks: [{ id: "MTF_ALIGNED", status: "WARN" }] } };
  const unknown = { ...base, id: "unknown", quality: { checks: [] } };
  const archived = { ...base, id: "archived", qualityScore: 80, againstTrend: false };
  const p = panelPerformance([pass, fail, unknown, archived]);
  assert.equal(p.filters.TREND_15M.pass.closed, 1);
  assert.equal(p.filters.TREND_15M.fail.closed, 1);
  assert.equal(p.filters.TREND_15M.unknown.closed, 2);
  assert.equal(p.filters.TREND_15M.approx, 1);
  assert.equal(p.filters.ALL.pass.closed, 1);
  assert.equal(p.filters.ALL.fail.closed, 1);
  assert.equal(p.filters.ALL.unknown.closed, 2);
  assert.equal(trendFlag(archived), "YAKLASIK_UYUMLU");
});

test("archived approximate trend: aligned is UNKNOWN (never PASS), counter-trend is FAIL, open signals are in no group", () => {
  const OPEN = { status: "OPEN", r: null, exit: null };
  const arch = (o) => rec({ qualityScore: 70, ...o }); // ledger row: qualityScore + againstTrend, no checklist
  const aligned = arch({ id: "a", againstTrend: false });
  const against = arch({ id: "b", againstTrend: true });
  const unknown = rec({ id: "c" }); // no checklist and no againstTrend → UNKNOWN, never approximate
  const naChecklist = rec({ id: "d", qualityScore: 70, againstTrend: false, quality: { checks: [{ id: "MTF_ALIGNED", status: "NA" }] } });
  const opens = [arch({ ...OPEN, againstTrend: false }), arch({ ...OPEN, againstTrend: true }), rec({ ...OPEN }), rec({ ...OPEN, tf: "1h" })];
  assert.equal(trendFlag(against), "YAKLASIK_TERS");
  assert.equal(trendFlag(unknown), "BILINMIYOR");
  assert.equal(trendFlag(naChecklist), "BILINMIYOR"); // a stored NA check wins over the archived flag
  assert.equal(trendFlag(aligned), "YAKLASIK_UYUMLU");
  const known = rec({ id: "e", quality: { checks: [{ id: "MTF_ALIGNED", status: "PASS" }] } });
  const h1 = rec({ id: "f", tf: "1h", qualityScore: 70, againstTrend: true }); // 1h: trend is not part of ALL
  const closed = [aligned, against, unknown, naChecklist, known, h1];
  const p = panelPerformance([...closed, ...opens]);
  const f = p.filters;
  const groups = (g) => [g.pass.closed, g.fail.closed, g.unknown.closed];
  assert.deepEqual([...groups(f.TREND_15M), f.TREND_15M.approx], [1, 1, 3, 2]);
  assert.deepEqual(groups(f.ALL), [2, 1, 3]);
  // the archived aligned row never reaches PASS, alone or mixed
  const fa = panelPerformance([aligned]).filters;
  assert.deepEqual(groups(fa.TREND_15M), [0, 0, 1]);
  assert.deepEqual(groups(fa.ALL), [0, 0, 1]);
  const fb = panelPerformance([against]).filters;
  assert.deepEqual(groups(fb.TREND_15M), [0, 1, 0]);
  assert.deepEqual(groups(fb.ALL), [0, 1, 0]);
  // PASS + FAIL + UNKNOWN = closed records in scope (count and net R)
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  assert.equal(sum(groups(f.TREND_15M)), p.byTf["15m"].closed);
  assert.equal(p.byTf["15m"].closed, closed.filter((r) => r.tf === "15m").length);
  assert.equal(sum(groups(f.ALL)), p.overall.closed);
  assert.equal(p.overall.closed, closed.length);
  assert.ok(Math.abs(f.TREND_15M.pass.netR + f.TREND_15M.fail.netR + f.TREND_15M.unknown.netR - p.byTf["15m"].netR) < 1e-3);
  assert.ok(Math.abs(f.ALL.pass.netR + f.ALL.fail.netR + f.ALL.unknown.netR - p.overall.netR) < 1e-3);
  const fo = panelPerformance(opens).filters;
  assert.deepEqual([fo.TREND_15M.pass.closed, fo.TREND_15M.fail.closed, fo.TREND_15M.unknown.closed, fo.TREND_15M.approx], [0, 0, 0, 0]);
  assert.deepEqual([fo.ALL.pass.closed, fo.ALL.fail.closed, fo.ALL.unknown.closed], [0, 0, 0]);
  for (const k of Object.keys(fo)) for (const g of ["pass", "fail", "unknown"]) if (fo[k][g]) assert.equal(fo[k][g].closed, 0, `${k}.${g}`);
  assert.deepEqual(panelPerformance(closed).filters, f);
});

test("extended stats: gross − commission − slippage = net, profit factor, drawdown, open signals left out", () => {
  const recs = [rec({ r: 2, status: "PS_TP2", exit: 102, hits: [true, true, false], closedAt: 1 }), rec({ r: -1, closedAt: 2 }), rec({ r: -1, closedAt: 3 }), rec({ r: 1, status: "EXPIRED", exit: 102, closedAt: 4 }), rec({ status: "OPEN", r: null, exit: null })];
  const s = extendedStats(recs);
  assert.equal(s.closed, 4);
  assert.ok(Math.abs(s.grossR - s.feeR - s.slipR - s.netR) < 1e-3);
  assert.equal(s.maxDDGrossR, 2);
  assert.ok(Math.abs(s.profitFactorGross - 1.5) < 1e-9);
  assert.equal(maxDrawdownR([1, -2, 3, -1, -1]), 2);
  const p = panelPerformance(recs);
  for (const f of ["SESSION_OK", "COST_OK"]) assert.equal(p.filters[f].pass.closed + p.filters[f].fail.closed, 4);
  assert.equal(p.filters.ALL.pass.closed + p.filters.ALL.fail.closed + p.filters.ALL.unknown.closed, 4);
  assert.equal(p.filters.TREND_15M.pass.closed + p.filters.TREND_15M.fail.closed + p.filters.TREND_15M.unknown.closed, 4);
  assert.equal(p.filters.TREND_15M.unknown.closed, 4);
  assert.equal(p.filters.TREND_15M.pass.closed, 0);
  assert.equal(Object.values(p.vision).reduce((a, x) => a + x.closed, 0), 4);
});

test("filter groups regression: mixed records — TREND_15M and ALL are disjoint, UNKNOWN never counts as PASS", () => {
  // Stored checklist with only the higher-timeframe trend check: PASS → UYUMLU, WARN → TERS, NA → BILINMIYOR.
  const mtf = (status) => ({ quality: { checks: [{ id: "MTF_ALIGNED", status }] } });
  const SUNDAY = U("2026-12-13T15:00:00Z"); // US equities closed → SESSION_OK fails for SPY
  const CHEAP = { risk: 0.2, sl: 99.8, tp1: 100.2 }; // round trip ≈ 0.7R > 0.25R → COST_OK fails
  const OPEN = { status: "OPEN", r: null, exit: null };
  // expected group per record: [TREND_15M, ALL]; null = not in that scope
  const cases = [
    ["15m-aligned", rec({ ...mtf("PASS"), r: 2, status: "PS_TP2", exit: 102, hits: [true, true, false] }), "pass", "pass"],
    ["15m-against", rec({ ...mtf("WARN") }), "fail", "fail"],
    ["15m-unknown-na-winner", rec({ ...mtf("NA"), r: 3, status: "PS_TP3", exit: 106, hits: [true, true, true] }), "unknown", "unknown"],
    ["15m-unknown-no-checklist", rec(), "unknown", "unknown"],
    ["15m-aligned-cost-fail", rec({ ...mtf("PASS"), ...CHEAP }), "pass", "fail"],
    ["15m-unknown-cost-fail", rec({ ...CHEAP, r: 1, status: "PS_TP1", exit: 100.2 }), "unknown", "fail"],
    ["15m-aligned-session-fail", rec({ ...mtf("PASS"), symbol: "SPY", time: SUNDAY }), "pass", "fail"],
    ["15m-unknown-session-fail", rec({ symbol: "SPY", time: SUNDAY, r: 1, status: "PS_TP1", exit: 102 }), "unknown", "fail"],
    ["1h-no-trend", rec({ tf: "1h" }), null, "pass"],
    ["1h-against", rec({ tf: "1h", ...mtf("WARN"), r: 1, status: "PS_TP1", exit: 102 }), null, "pass"],
    ["1h-session-fail", rec({ tf: "1h", symbol: "SPY", time: SUNDAY }), null, "fail"],
    ["1h-cost-fail", rec({ tf: "1h", ...CHEAP }), null, "fail"],
  ];
  const open = [rec({ ...OPEN, ...mtf("PASS") }), rec({ ...OPEN, ...mtf("WARN") }), rec({ ...OPEN }), rec({ ...OPEN, tf: "1h" }), rec({ ...OPEN, ...CHEAP }), rec({ ...OPEN, symbol: "SPY", time: SUNDAY })];

  // preconditions: each fixture really fails / passes the check it is meant to
  const byId = Object.fromEntries(cases.map(([id, r]) => [id, r]));
  assert.equal(trendFlag(byId["15m-aligned"]), "UYUMLU");
  assert.equal(trendFlag(byId["15m-against"]), "TERS");
  assert.equal(trendFlag(byId["15m-unknown-na-winner"]), "BILINMIYOR");
  assert.equal(trendFlag(byId["15m-unknown-no-checklist"]), "BILINMIYOR");
  for (const id of ["15m-aligned-cost-fail", "15m-unknown-cost-fail", "1h-cost-fail"]) {
    assert.equal(costCheck(byId[id]).ok, false, id);
    assert.equal(sessionCheck(byId[id]).ok, true, id);
  }
  for (const id of ["15m-aligned-session-fail", "15m-unknown-session-fail", "1h-session-fail"]) {
    assert.equal(sessionCheck(byId[id]).ok, false, id);
    assert.equal(costCheck(byId[id]).ok, true, id);
  }

  const G = ["pass", "fail", "unknown"];
  const counts = (g) => G.map((k) => g[k].closed);
  const sum = (a) => a.reduce((s, x) => s + x, 0);

  // every closed record lands in exactly the expected group (checked one record at a time)
  for (const [id, r, trend, all] of cases) {
    const f = panelPerformance([r]).filters;
    assert.deepEqual(counts(f.TREND_15M), G.map((k) => (k === trend ? 1 : 0)), `TREND_15M ${id}`);
    assert.deepEqual(counts(f.ALL), G.map((k) => (k === all ? 1 : 0)), `ALL ${id}`);
  }

  // mixed set
  const recs = [...cases.map(([, r]) => r), ...open];
  const p = panelPerformance(recs);
  const f = p.filters;
  const closed15 = cases.filter(([, r]) => r.tf === "15m").length;
  const closedAll = cases.length;
  assert.equal(p.byTf["15m"].closed, closed15);
  assert.equal(p.overall.closed, closedAll);
  // 1. TREND_15M: PASS + FAIL + UNKNOWN = closed 15m records
  assert.equal(sum(counts(f.TREND_15M)), closed15);
  assert.deepEqual(counts(f.TREND_15M), G.map((k) => cases.filter((c) => c[2] === k).length));
  // 2. ALL: PASS + FAIL + UNKNOWN = closed records in scope (15m and 1h)
  assert.equal(sum(counts(f.ALL)), closedAll);
  assert.deepEqual(counts(f.ALL), G.map((k) => cases.filter((c) => c[3] === k).length));
  // the groups partition the results too: net R of the three groups adds up to the net R of the scope
  assert.ok(Math.abs(sum(G.map((k) => f.TREND_15M[k].netR)) - p.byTf["15m"].netR) < 1e-3);
  assert.ok(Math.abs(sum(G.map((k) => f.ALL[k].netR)) - p.overall.netR) < 1e-3);
  // 3. unknown trend is never PASS: removing every unknown-trend record leaves both PASS groups unchanged
  const known = recs.filter((r) => !(r.tf === "15m" && trendFlag(r) === "BILINMIYOR"));
  const pk = panelPerformance(known).filters;
  assert.deepEqual(pk.TREND_15M.pass, f.TREND_15M.pass);
  assert.deepEqual(pk.ALL.pass, f.ALL.pass);
  assert.equal(pk.TREND_15M.unknown.closed, 0);
  assert.equal(pk.ALL.unknown.closed, 0);
  // 4. a record that fails SESSION_OK or COST_OK is FAIL in ALL, whatever its trend
  const sessOrCostFail = cases.filter(([, r]) => !sessionCheck(r).ok || !costCheck(r).ok);
  assert.equal(sessOrCostFail.length, 6);
  for (const [id, , , all] of sessOrCostFail) assert.equal(all, "fail", id);
  assert.equal(panelPerformance(sessOrCostFail.map(([, r]) => r)).filters.ALL.fail.closed, 6);
  // 5. open records are in no group: alone they count nowhere, and adding them changes nothing
  const po = panelPerformance(open).filters;
  for (const k of Object.keys(po)) for (const g of G) if (po[k][g]) assert.equal(po[k][g].closed, 0, `${k}.${g}`);
  assert.deepEqual(panelPerformance(cases.map(([, r]) => r)).filters, f);
});

test("performance panel: filter headers match their 9 data cells and use consistent rejected wording", () => {
  const r = (o = {}) => rec({ ...o, quality: { checks: [{ id: "MTF_ALIGNED", status: "PASS" }] } });
  const p = panelPerformance([r(), r({ tf: "1h" })]);
  const html = renderPerf(p);
  const start = html.indexOf('<table class="compact"><thead><tr><th>Filtre');
  assert.notEqual(start, -1, "filter table exists");
  const end = html.indexOf("</table>", start);
  const table = html.slice(start, end);
  const thead = table.slice(0, table.indexOf("</thead>"));
  const headers = [...thead.matchAll(/<th(?:\s[^>]*)?>(.*?)<\/th>/g)].map((m) => m[1]);
  assert.equal(headers.length, 9);
  assert.ok(headers.includes("Elenen"));
  assert.ok(headers.includes("Elenen net R"));
  assert.ok(headers.includes("Elenen grubun toplam maliyeti"));
  assert.ok(!headers.includes("Elenecek"));
  const tbody = table.slice(table.indexOf("<tbody>"));
  const rows = [...tbody.matchAll(/<tr>(.*?)<\/tr>/gs)];
  assert.equal(rows.length, 4);
  for (const [, row] of rows) {
    const cells = [...row.matchAll(/<td(?:\s[^>]*)?>/g)];
    assert.equal(cells.length, headers.length, "each filter row has one cell per header");
  }
});

// ------------------------------------------------------------------ R15 research harness

function synthetic(n = 1500, seed = 7) {
  let s = seed;
  const r = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const M = 900_000;
  const t0 = Date.UTC(2026, 0, 1);
  const candles = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const drift = Math.sin(i / 90) * 0.0015;
    const o = p;
    const c = o * (1 + drift + (r() - 0.5) * 0.006);
    const h = Math.max(o, c) * (1 + r() * 0.002);
    const l = Math.min(o, c) * (1 - r() * 0.002);
    candles.push({ openTime: t0 + i * M, open: o, high: h, low: l, close: c, volume: 1000 + r() * 1500 + (i % 7 === 0 ? 1500 : 0), closeTime: t0 + (i + 1) * M - 1, takerBuyBase: 0, takerBuyQuote: 0, quoteVolume: 0 });
    p = c;
  }
  const marks = candles.map((c) => ({ ...c }));
  const hours = [];
  for (let i = 0; i + 4 <= n; i += 4) {
    const g = candles.slice(i, i + 4);
    hours.push({ openTime: g[0].openTime, open: g[0].open, high: Math.max(...g.map((x) => x.high)), low: Math.min(...g.map((x) => x.low)), close: g[3].close, volume: g.reduce((a, x) => a + x.volume, 0), closeTime: g[0].openTime + 3600_000 - 1 });
  }
  return { symbol: "BTC", candles, marks, hours, funding: [] };
}

test("R15: no look-ahead — changing every candle after the entry never changes a decision", () => {
  const d = synthetic();
  const idx = new Map(d.marks.map((m, i) => [m.openTime, i]));
  let signals = 0;
  for (let k = 1000; k < d.candles.length - 2; k++) {
    const a = decideAt(d, k, idx);
    if (!a || a.rejected !== undefined) continue;
    signals++;
    const now = d.candles[k + 1].openTime + 1000;
    assert.equal(a.entry, Number(a.entry)); // entry = open of k+1 (rounded to the tick)
    assert.ok(Math.abs(a.entry - d.candles[k + 1].open) <= 0.1);
    if (a.higherCandle !== null) assert.ok(a.higherCandle + 3600_000 - 1 < now, "1h candle still open at signal time");
    const f = structuredClone(d);
    for (let j = k + 2; j < f.candles.length; j++) for (const x of ["open", "high", "low", "close"]) f.candles[j][x] *= 1.5;
    f.candles[k + 1].high *= 1.5;
    f.candles[k + 1].low *= 0.5;
    f.candles[k + 1].close *= 1.3;
    for (const h of f.hours) if (h.closeTime >= now) for (const x of ["open", "high", "low", "close"]) h[x] *= 0.5;
    for (let j = k + 1; j < f.marks.length; j++) f.marks[j].close *= 2;
    assert.deepEqual(decideAt(f, k, idx), a);
    if (signals >= 8) break;
  }
  assert.ok(signals > 0, "the synthetic series must produce at least one signal");
  assert.equal(lastClosedBefore(d.hours, d.hours[5].closeTime), 4);
  assert.equal(lastClosedBefore(d.hours, d.hours[5].closeTime + 1), 5);
});

test("R15: unambiguous 15m tracking equals the live trackFutures; settlement books fee, slippage and funding apart", () => {
  const sig = { symbol: "BTC", dir: "LONG", entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2, rr: [1, 2, 3], atr: 1, signalOpen: U("2026-12-14T14:45:00Z"), entryTime: U("2026-12-14T15:00:00Z") };
  const c = (i, o, h, l, cl) => ({ openTime: sig.entryTime + i * 900_000, open: o, high: h, low: l, close: cl, closeTime: sig.entryTime + (i + 1) * 900_000 - 1 });
  const path = [c(0, 100, 101, 99.5, 100.5), c(1, 100.5, 102.5, 100.2, 102), c(2, 102, 103, 100.5, 101), c(3, 101, 101.2, 99.9, 100)];
  const a = open15(sig);
  for (const x of path) step15(a, x, "M1", { minutes: {} });
  const b = newFuturesRecord({ ...sig, id: "B", tf: "15m", time: sig.entryTime, validUntil: sig.entryTime + 4 * 3600_000 });
  trackFutures(b, path);
  assert.equal(a.status, b.status);
  assert.equal(a.r, b.r);
  assert.equal(a.status, "BE_TP1");
  const funding = [{ t: sig.entryTime - 1, rate: 0.01, mark: 100 }, { t: sig.entryTime + 1800_000, rate: 0.0001, mark: 101 }, { t: a.closedAt + 1, rate: 0.01, mark: 100 }];
  const st = settle(a, funding);
  assert.equal(st.fundingEvents, 1); // only entry < t ≤ exit
  // TP1 was hit in candle 1 (closes 1 ms before the funding time): two thirds were still open
  assert.ok(Math.abs(st.fundingR - (-0.0001 * 101 * (2 / 3)) / 2) < 1e-9);
  const notional = 100 + (1 / 3) * 102 + (2 / 3) * 100;
  assert.ok(Math.abs(st.feeR - (0.0005 * notional) / 2) < 1e-9);
  assert.ok(Math.abs(st.slipR - (0.0002 * notional) / 2) < 1e-9);
  assert.ok(Math.abs(st.netR - (st.grossR - st.feeR - st.slipR + st.fundingR)) < 1e-12);
  assert.ok(Math.abs(st.net2x - (st.grossR - 2 * st.costR + st.fundingR)) < 1e-12);
});

test("R15: data access is allowlisted public GET; spec is frozen and hashed", () => {
  assert.ok(assertAllowed("https://www.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=15m&startTime=0&limit=1000"));
  assert.ok(assertAllowed("https://www.binance.com/fapi/v1/fundingRate?symbol=XAUUSDT&startTime=0&limit=1000"));
  assert.throws(() => assertAllowed("https://www.binance.com/fapi/v1/order?symbol=BTCUSDT", "GET"));
  assert.throws(() => assertAllowed("https://www.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=15m", "POST"));
  assert.throws(() => assertAllowed("https://www.binance.com/fapi/v1/klines?symbol=DOGEUSDT&interval=15m"));
  assert.throws(() => assertAllowed("https://www.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=4h"));
  assert.throws(() => assertAllowed("https://www.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=15m&signature=x"));
  assert.throws(() => assertAllowed("https://evil.example/fapi/v1/klines?symbol=BTCUSDT&interval=15m"));
  assert.ok(Object.isFrozen(SPEC) && Object.isFrozen(SPEC.filters.COST_OK));
  assert.match(SPEC_HASH, /^[0-9a-f]{64}$/);
  assert.ok(SPEC.periods.test.to <= SPEC.periods.live.from && SPEC.periods.train.to <= SPEC.periods.test.from);
});

test("isolation: research and filters never reach the database, Blobs, Telegram or orders; the live engine does not use them", () => {
  const dir = new URL("../research/r15/", import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".mjs"))) {
    const src = readFileSync(new URL(f, dir), "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    assert.doesNotMatch(src, /@netlify\/(blobs|database)|getStore|telegram|sendMessage|\/order|apiKey|X-MBX/i, f);
    if (f !== "data.mjs") assert.doesNotMatch(src, /\bfetch\(/, f);
  }
  const filters = readFileSync(new URL("../public/js/risk-filters.js", import.meta.url), "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.doesNotMatch(filters, /fetch\(|getStore|telegram/i);
  for (const live of ["../public/js/futures.js", "../public/js/signal-quality.js", "../public/js/engine.js", "../netlify/lib/futures.mts", "../netlify/lib/telegram-bot.mts", "../netlify/lib/telegram-format.mts", "../netlify/lib/futures-format.mts", "../netlify/lib/collector.mts"]) {
    assert.doesNotMatch(readFileSync(new URL(live, import.meta.url), "utf8"), /risk-filters|research\/r15/, live);
  }
  const bv = readFileSync(new URL("../netlify/lib/bitvavo.mts", import.meta.url), "utf8");
  assert.match(bv, /TRADING_ENABLED = false/);
  assert.match(bv, /WITHDRAWALS_ENABLED = false/);
});
