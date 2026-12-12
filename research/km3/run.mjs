// KM3 research — runs the whole study and writes research/km3/results/ (summary.json, trades-key.json.gz, REPORT.md).
// Local command-line research only:   node research/km3/run.mjs
// When ambiguous hours have no 1m candles yet, the run lists them in results/missing-minutes.json and stops (exit 3);
// fetch them with `node research/km3/fetch-minutes.mjs` and run again.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { loadAll, loadMinutes } from "./data.mjs";
import { dailyCandles } from "./daily-trend.mjs";
import { signalCandidates } from "./signals.mjs";
import { assertRiskLimits, simulate, trackAlone, withNet } from "./simulate.mjs";
import { avgRCI, breakdown, compareMonthly, holm, inPeriod, summarize } from "./metrics.mjs";
import { MAIN_IDS, SPEC, SPEC_HASH, variants } from "./spec.mjs";
import { writeReport } from "./report.mjs";

const OUT = new URL("./results/", import.meta.url);
const CACHE = "/tmp/km3-cache";
const args = new Set(process.argv.slice(2));
const MODES = ["M1", "CONS", "OPT"];
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function codeHash() {
  const h = createHash("sha256");
  for (const f of ["../../public/js/engine.js", "../../public/js/futures.js", "../../public/js/signal-quality.js", "../../public/js/verify.js", "../../public/js/chart-patterns.js", "./signals.mjs"])
    h.update(readFileSync(new URL(f, import.meta.url)));
  return h.digest("hex").slice(0, 16);
}

export function buildSignals(data) {
  const key = `${CACHE}/signals-${codeHash()}-${SPEC.data.sha256.BTC.slice(0, 8)}.json`;
  if (!args.has("--fresh") && existsSync(key)) return JSON.parse(readFileSync(key, "utf8"));
  const out = {};
  for (const d of data) {
    const t = Date.now();
    out[d.symbol] = signalCandidates(d);
    log(`${d.symbol}: ${out[d.symbol].signals.length} nitelikli sinyal (${((Date.now() - t) / 1000).toFixed(1)} sn)`);
  }
  mkdirSync(CACHE, { recursive: true });
  writeFileSync(key, JSON.stringify(out));
  return out;
}

function main() {
  mkdirSync(OUT, { recursive: true });
  const data = loadAll();
  log("veri yüklendi, sha256 doğrulandı");
  const sig = buildSignals(data);
  const btcDays = dailyCandles(data.find((d) => d.symbol === "BTC").candles);
  const minutes = loadMinutes();
  const markIdx = Object.fromEntries(data.map((d) => [d.symbol, new Map(d.marks.map((m, i) => [m.openTime, i]))]));
  const ctx = { btcDays, minutes, missing: new Set(), markIdx };
  const VARS = variants();

  const trades = {};
  const filtered = {};
  for (const mode of MODES) {
    trades[mode] = {};
    filtered[mode] = {};
    for (const v of VARS) {
      const all = [];
      const f = {};
      const positions = [];
      for (const d of data) {
        const r = simulate(d, sig[d.symbol].signals, v, mode, ctx);
        all.push(...r.trades.map(withNet));
        for (const [k, n] of Object.entries(r.filtered)) f[k] = (f[k] ?? 0) + n;
        positions.push(...r.trades.map((t) => ({ symbol: t.symbol, entryTime: t.entryTime, exitTime: t.exitTime })));
        if (r.openEntryTime != null) positions.push({ symbol: d.symbol, entryTime: r.openEntryTime, exitTime: null });
      }
      // %1 per trade, at most 1 position per coin, at most %4 total open risk across the four coins
      assertRiskLimits(positions, `${mode} ${v.id}`);
      trades[mode][v.id] = all;
      filtered[mode][v.id] = f;
    }
    log(`${mode}: ${VARS.length} varyant simüle edildi`);
  }
  if (ctx.missing.size) {
    const list = [...ctx.missing].map((x) => x.split(":")).map(([s, h]) => [s, Number(h)]);
    writeFileSync(new URL("missing-minutes.json", OUT), JSON.stringify(list));
    log(`${list.length} belirsiz saat için 1m mum yok → node research/km3/fetch-minutes.mjs`);
    if (!args.has("--allow-missing")) process.exit(3);
  } else writeFileSync(new URL("missing-minutes.json", OUT), "[]");

  // ---------------------------------------------------------------- selection on the TRAINING period only
  const trainTotal = (id) => summarize(inPeriod(trades.M1[id], "train"));
  const pick = (ids) =>
    ids
      .map((id) => ({ id, s: trainTotal(id) }))
      .filter((x) => x.s.n >= SPEC.decision.minTrades)
      .sort((a, b) => b.s.totalNetR - a.s.totalNetR)[0]?.id ?? null;
  const selected = {
    B: pick(VARS.filter((v) => v.system === "B").map((v) => v.id)),
    C: pick(VARS.filter((v) => v.system === "C" && v.trend !== "NONE").map((v) => v.id)),
  };
  log("eğitimde seçilen:", selected);

  const keyIds = [...new Set(["A", "A0", MAIN_IDS.B, selected.B, "B-T2", "B-T3", MAIN_IDS.C, selected.C, "C-NONE-W25-24h", "C-T1-WOFF-24h"].filter(Boolean))];

  // ---------------------------------------------------------------- metrics
  const metrics = {};
  for (const mode of MODES) {
    metrics[mode] = {};
    for (const v of VARS) {
      const t = trades[mode][v.id];
      const full = keyIds.includes(v.id) && mode === "M1";
      const per = (p) => {
        const x = p === "full" ? t : inPeriod(t, p);
        if (mode !== "M1") return { all: summarize(x), symbol: mode === "CONS" ? breakdown(x).symbol : undefined };
        return full ? breakdown(x) : { all: summarize(x), symbol: breakdown(x).symbol };
      };
      metrics[mode][v.id] = { full: per("full"), train: per("train"), test: per("test"), filtered: filtered[mode][v.id] };
    }
  }

  // ---------------------------------------------------------------- statistics vs A
  const hyp = [...new Set([MAIN_IDS.B, selected.B, MAIN_IDS.C, selected.C].filter(Boolean))];
  const stats = {};
  for (const id of hyp) {
    stats[id] = {};
    for (const mode of ["M1", "CONS"]) {
      stats[id][mode] = {};
      for (const p of ["train", "test"]) {
        const x = inPeriod(trades[mode][id], p);
        stats[id][mode][p] = {
          vsA: compareMonthly(trades[mode][id], trades[mode].A, p),
          vsA2x: compareMonthly(trades[mode][id], trades[mode].A, p, "net2x"),
          avgRCI: avgRCI(x),
          aAvgRCI: avgRCI(inPeriod(trades[mode].A, p)),
        };
      }
    }
  }
  const pTest = hyp.map((id) => stats[id].M1.test.vsA.p);
  const pAdj = holm(pTest);
  hyp.forEach((id, i) => (stats[id].holmP = pAdj[i]));

  // ---------------------------------------------------------------- decision criteria (test period)
  const decision = {};
  for (const id of hyp) {
    const ok = {};
    for (const mode of ["M1", "CONS"]) {
      const x = metrics[mode][id].test;
      const a = metrics[mode].A.test;
      const tr = metrics[mode][id].train.all;
      const coinsPos = Object.values(x.symbol).filter((s) => s.totalNetR > 0).length;
      const cmp = stats[id][mode].test.vsA;
      ok[mode] = {
        trades: x.all.n >= SPEC.decision.minTrades,
        significant: cmp.lo > 0 && (mode !== "M1" || stats[id].holmP < 0.05),
        cost2x: x.all.total2x > 0,
        drawdown: x.all.maxDDR <= a.all.maxDDR,
        consistent: coinsPos >= 3 && x.all.totalNetR > 0 && tr.totalNetR > 0,
      };
    }
    decision[id] = { ...ok, better: Object.values(ok).every((m) => Object.values(m).every(Boolean)) };
  }

  // ---------------------------------------------------------------- live replay of A (data end overlaps the live period)
  const live = JSON.parse(readFileSync(new URL("./data/live-1h-2026-12-12.json", import.meta.url), "utf8")).records;
  const firstLive = Math.min(...live.map((r) => r.candleOpenTime));
  const ours = trades.M1.A0.filter((t) => t.signalOpen >= firstLive);
  const oursOpen = []; // positions still open at the end of the data are not in trades
  const allSig = Object.values(sig).flatMap((s) => s.signals).filter((s) => s.signalOpen >= firstLive && s.signalOpen <= Math.max(...live.map((r) => r.candleOpenTime)));
  const replay = live.map((r) => {
    const s = allSig.find((x) => x.symbol === r.symbol && x.signalOpen === r.candleOpenTime);
    const t = ours.find((x) => x.symbol === r.symbol && x.signalOpen === r.candleOpenTime);
    return {
      id: r.id, symbol: r.symbol, dir: r.dir, liveStatus: r.status, liveR: r.r, liveEntry: r.entry, liveSl: r.sl,
      research: s ? { dir: s.dir, entry: s.entry, sl: s.sl, qualifiedNow: s.qualified, failedNow: s.failed } : null,
      researchTrade: t ? { status: t.status, grossR: Number(t.grossR.toFixed(4)), exit: t.exit } : null,
      alone: s ? trackAlone(data.find((d) => d.symbol === r.symbol), s, "M1", ctx) : null,
    };
  });
  const extra = allSig.filter((s) => !live.some((r) => r.symbol === s.symbol && r.candleOpenTime === s.signalOpen)).map((s) => ({ symbol: s.symbol, dir: s.dir, signalOpen: s.signalOpen }));

  // ---------------------------------------------------------------- signal statistics
  const signalStats = Object.fromEntries(Object.entries(sig).map(([s, v]) => [s, { ...v.stats, qualifiedTrain: v.signals.filter((x) => x.qualified && x.entryTime < SPEC.periods.test.from).length, qualifiedTest: v.signals.filter((x) => x.qualified && x.entryTime >= SPEC.periods.test.from).length, medianRiskPct: median(v.signals.filter((x) => x.qualified).map((x) => x.riskPct)), medianStructPct: median(v.signals.filter((x) => x.qualified).map((x) => x.structPct)), structOver25Pct: v.signals.filter((x) => x.qualified && x.structPct > 2.5).length / Math.max(1, v.signals.filter((x) => x.qualified).length) }]));

  const minuteHours = Object.values(minutes).reduce((n, m) => n + Object.keys(m).length, 0);
  // 1m candles vs the frozen 1h candle of the same hour (same market): count, high / low agreement
  const minuteCheck = { hours: 0, complete: 0, maxHighLowDiffPct: 0, over001pct: 0 };
  for (const d of data) {
    const idx = new Map(d.candles.map((c, i) => [c.openTime, i]));
    for (const [h, rows] of Object.entries(minutes[d.symbol] ?? {})) {
      minuteCheck.hours++;
      if (rows.length === 60) minuteCheck.complete++;
      const c = d.candles[idx.get(Number(h))];
      if (!c || !rows.length) continue;
      const hi = Math.max(...rows.map((r) => r[2]));
      const lo = Math.min(...rows.map((r) => r[3]));
      const diff = Math.max(Math.abs(hi - c.high) / c.high, Math.abs(lo - c.low) / c.low) * 100;
      minuteCheck.maxHighLowDiffPct = Math.max(minuteCheck.maxHighLowDiffPct, diff);
      if (diff > 0.01) minuteCheck.over001pct++;
    }
  }
  const summary = {
    generatedAt: new Date().toISOString(),
    specHash: SPEC_HASH,
    codeHash: codeHash(),
    dataHashes: SPEC.data.sha256,
    data: Object.fromEntries(data.map((d) => [d.symbol, { candles: d.candles.length, from: d.candles[0].openTime, to: d.candles.at(-1).openTime, funding: d.funding.length }])),
    btcDays: btcDays.length,
    minuteHours,
    minuteCheck,
    variantTable: Object.fromEntries(VARS.map((v) => [v.id, Object.fromEntries(["train", "test"].map((p) => { const a = metrics.M1[v.id][p].all; return [p, { n: a.n, winRate: a.winRate, avgNetR: a.avgNetR, pf: a.profitFactor, total: a.totalNetR, total2x: a.total2x, dd: a.maxDDR }]; }))])),
    missingMinutes: ctx.missing.size,
    periods: SPEC.periods,
    mainIds: MAIN_IDS,
    selected,
    keyIds,
    signalStats,
    metrics,
    stats,
    decision,
    replay: { firstLive, records: replay, extraResearchSignals: extra, openAtEnd: oursOpen.length },
  };
  writeFileSync(new URL("summary.json", OUT), JSON.stringify(summary));
  const keyTrades = Object.fromEntries(keyIds.map((id) => [id, trades.M1[id].map((t) => [t.symbol, t.dir, t.signalOpen, t.entryTime, t.exitTime, t.status, r6(t.entry), r6(t.exit), r6(t.grossR), r6(t.costR), r6(t.fundingR), r6(t.netR), t.ambiguousHours, t.resolvedHours])]));
  writeFileSync(new URL("trades-key.json.gz", OUT), gzipSync(JSON.stringify({ columns: ["symbol", "dir", "signalOpen", "entryTime", "exitTime", "status", "entry", "exit", "grossR", "costR", "fundingR", "netR", "ambiguousHours", "resolvedHours"], trades: keyTrades })));
  writeReport(summary, new URL("REPORT.md", OUT));
  log("sonuçlar yazıldı: research/km3/results/");
}

const r6 = (x) => (Number.isFinite(x) ? Number(x.toFixed(6)) : x);
function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

if (import.meta.url === `file://${process.argv[1]}`) main();
