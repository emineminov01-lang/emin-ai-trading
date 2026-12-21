// R15 research — full run: signals of the live 15m engine, every variant in M1 and CONS, metrics, report.
// Usage: node research/r15/run.mjs   (data: node research/r15/run.mjs --fetch fetches missing markets first)
// Writes research/r15/results/summary.json and research/r15/results/REPORT.md. No database, Blobs or Telegram access.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { CRYPTO, TRADFI, marketSession } from "../../public/js/risk-filters.js";
import { DATA_DIR, fetchMinutes, fetchSymbol, loadMinutes, loadSymbol, saveMinutes } from "./data.mjs";
import { signalCandidates } from "./signals.mjs";
import { simulate } from "./simulate.mjs";
import { PERIOD_OF, SPEC, SPEC_HASH, variants } from "./spec.mjs";

const RESULTS = new URL("./results/", import.meta.url);
const CODE_HASH = createHash("sha256")
  .update(["signals.mjs", "simulate.mjs", "spec.mjs"].map((f) => readFileSync(new URL(f, import.meta.url))).join("\n"))
  .update(readFileSync(new URL("../../public/js/risk-filters.js", import.meta.url)))
  .digest("hex")
  .slice(0, 16);

// ------------------------------------------------------------------ metrics
const monthKey = (t) => new Date(t).toISOString().slice(0, 7);
function maxDD(list, key) {
  let eq = 0, peak = 0, dd = 0;
  for (const t of [...list].sort((a, b) => a.exitTime - b.exitTime)) {
    eq += t[key];
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return dd;
}
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
// 95 % interval of the mean net R per trade, resampling whole months (keeps autocorrelation inside a month).
function monthCI(list, key = "netR") {
  const by = new Map();
  for (const t of list) {
    const m = monthKey(t.entryTime);
    if (!by.has(m)) by.set(m, []);
    by.get(m).push(t[key]);
  }
  const months = [...by.values()];
  if (months.length < 3) return null;
  const r = rng(SPEC.decision.bootstrap.seed);
  const means = [];
  for (let i = 0; i < SPEC.decision.bootstrap.resamples; i++) {
    let s = 0, n = 0;
    for (let j = 0; j < months.length; j++) {
      const m = months[Math.floor(r() * months.length)];
      for (const x of m) s += x;
      n += m.length;
    }
    means.push(s / n);
  }
  means.sort((a, b) => a - b);
  return [means[Math.floor(0.025 * means.length)], means[Math.floor(0.975 * means.length)]];
}
export function summarize(list) {
  const n = list.length;
  const sum = (f) => list.reduce((a, t) => a + f(t), 0);
  const pos = sum((t) => Math.max(0, t.netR));
  const neg = -sum((t) => Math.min(0, t.netR));
  const exits = {};
  for (const t of list) exits[t.status] = (exits[t.status] ?? 0) + 1;
  return {
    n,
    winRate: n ? list.filter((t) => t.netR > 0).length / n : null,
    avgGrossR: n ? sum((t) => t.grossR) / n : null,
    avgNetR: n ? sum((t) => t.netR) / n : null,
    grossR: sum((t) => t.grossR),
    feeR: sum((t) => t.feeR),
    slipR: sum((t) => t.slipR),
    fundingR: sum((t) => t.fundingR),
    netR: sum((t) => t.netR),
    net2x: sum((t) => t.net2x),
    liveModelNetR: sum((t) => t.grossR - t.liveCostR),
    profitFactor: neg > 0 ? pos / neg : null,
    maxDDR: maxDD(list, "netR"),
    tp1: list.filter((t) => t.hits[0]).length,
    tp2: list.filter((t) => t.hits[1]).length,
    tp3: list.filter((t) => t.hits[2]).length,
    exits,
    ci: n >= 30 ? monthCI(list) : null,
    flag: n < SPEC.decision.noInterpretBelow ? "YORUMLANMAZ" : n < SPEC.decision.minTrades ? "YETERSİZ ÖRNEKLEM" : null,
  };
}
const inPeriod = (list, p) => list.filter((t) => PERIOD_OF(t.entryTime) === p);

// ------------------------------------------------------------------ run
async function main() {
  const fetchMissing = process.argv.includes("--fetch");
  mkdirSync(RESULTS, { recursive: true });
  const datas = [];
  for (const s of SPEC.data.symbols) {
    let d = loadSymbol(s);
    if (!d && fetchMissing) {
      await fetchSymbol(s);
      d = loadSymbol(s);
    }
    if (d) datas.push(d);
    else console.log(`${s}: veri yok (node research/r15/run.mjs --fetch)`);
  }
  // signals, cached by data + spec + code hash
  const sigs = {};
  const sigStats = {};
  for (const d of datas) {
    const f = new URL(`signals-${d.symbol}.json.gz`, DATA_DIR);
    const key = `${d.hash}:${SPEC_HASH}:${CODE_HASH}`;
    let cached = existsSync(f) ? JSON.parse(gunzipSync(readFileSync(f)).toString("utf8")) : null;
    if (cached?.key !== key) {
      const t0 = Date.now();
      const r = signalCandidates(d, { from: SPEC.data.from, to: SPEC.data.to });
      cached = { key, ...r };
      writeFileSync(f, gzipSync(JSON.stringify(cached)));
      console.log(`${d.symbol}: ${r.signals.length} aday, ${r.stats.qualified} kontrol listesinden geçti (${((Date.now() - t0) / 1000).toFixed(0)} sn)`);
    }
    sigs[d.symbol] = cached.signals;
    sigStats[d.symbol] = cached.stats;
  }
  // simulations; M1 asks for the 1m candles of ambiguous 15m candles, fetched once and cached
  const minutes = loadMinutes();
  const runAll = (mode) => {
    const missing = new Set();
    const out = {};
    for (const v of variants()) {
      out[v.id] = { trades: [], filtered: {}, open: 0 };
      for (const d of datas) {
        const r = simulate(d, sigs[d.symbol], v, mode, { minutes, missing });
        out[v.id].trades.push(...r.trades);
        out[v.id].open += r.open;
        for (const [k, n] of Object.entries(r.filtered)) out[v.id].filtered[k] = (out[v.id].filtered[k] ?? 0) + n;
      }
    }
    return { out, missing };
  };
  let m1 = runAll("M1");
  if (m1.missing.size) {
    const r = await fetchMinutes([...m1.missing], minutes);
    saveMinutes(minutes);
    console.log(`1m: ${r.fetched} mum alındı, ${r.failed} başarısız`);
    m1 = runAll("M1");
  }
  const cons = runAll("CONS").out;
  const res = m1.out;

  // ------------------------------------------------------------------ tables
  const V = variants();
  const S = {};
  for (const v of V) {
    S[v.id] = { label: v.label, filtered: res[v.id].filtered, open: res[v.id].open };
    for (const p of ["train", "test", "live"]) S[v.id][p] = summarize(inPeriod(res[v.id].trades, p));
    S[v.id].all = summarize(res[v.id].trades);
    S[v.id].consTest = summarize(inPeriod(cons[v.id].trades, "test"));
    S[v.id].bySymbolTest = Object.fromEntries(datas.map((d) => [d.symbol, summarize(inPeriod(res[v.id].trades, "test").filter((t) => t.symbol === d.symbol))]));
    S[v.id].bySymbolTrain = Object.fromEntries(datas.map((d) => [d.symbol, summarize(inPeriod(res[v.id].trades, "train").filter((t) => t.symbol === d.symbol))]));
    S[v.id].byDirTest = { LONG: summarize(inPeriod(res[v.id].trades, "test").filter((t) => t.dir === "LONG")), SHORT: summarize(inPeriod(res[v.id].trades, "test").filter((t) => t.dir === "SHORT")) };
    S[v.id].missing1m = m1.missing.size;
  }
  // COST threshold chosen on the training period only (crypto, where the filter has a training history)
  const costChoice = ["A+COST15", "A+COST", "A+COST35"].map((id) => ({ id, n: S[id].train.n, netR: S[id].train.netR })).sort((a, b) => b.netR - a.netR);
  // decision criteria on the independent test period
  const baseDD = S.A.test.maxDDR;
  const decision = {};
  for (const v of V.filter((x) => x.id !== "A" && x.id !== "ONLY_AGAINST")) {
    const t = S[v.id].test;
    const cryptoPos = CRYPTO.filter((s) => (S[v.id].bySymbolTest[s]?.netR ?? -1) > 0).length;
    const c = [t.n >= SPEC.decision.minTrades, !!t.ci && t.ci[0] > 0, t.net2x > 0, t.maxDDR <= baseDD, cryptoPos >= 3, t.netR > 0 && S[v.id].consTest.netR > 0];
    decision[v.id] = { criteria: c, cryptoPos, proven: c.every(Boolean) };
  }
  // diagnostics on base A (test + train): trend alignment per crypto, TradFi session at entry, cost / R buckets, risk
  const A = res.A.trades;
  const diag = { trend: {}, session: {}, costBuckets: {}, riskAtr: {}, riskPct: {} };
  for (const s of [...CRYPTO, ...TRADFI]) {
    const l = A.filter((t) => t.symbol === s && PERIOD_OF(t.entryTime) !== "live");
    if (!l.length) continue;
    diag.trend[s] = { with: summarize(l.filter((t) => t.mtf === "PASS")), against: summarize(l.filter((t) => t.mtf === "WARN")), unknown: summarize(l.filter((t) => t.mtf === "NA")) };
  }
  for (const s of TRADFI) {
    const l = A.filter((t) => t.symbol === s);
    if (!l.length) continue;
    const st = (t) => marketSession(s, t.entryTime).state;
    diag.session[s] = { OPEN: summarize(l.filter((t) => st(t) === "OPEN")), EXTENDED: summarize(l.filter((t) => st(t) === "EXTENDED")), CLOSED: summarize(l.filter((t) => st(t) === "CLOSED")) };
  }
  const bucket = (c) => (c < 0.1 ? "<0,10" : c < 0.15 ? "0,10–0,15" : c < 0.25 ? "0,15–0,25" : c < 0.35 ? "0,25–0,35" : "≥0,35");
  for (const b of ["<0,10", "0,10–0,15", "0,15–0,25", "0,25–0,35", "≥0,35"]) diag.costBuckets[b] = summarize(A.filter((t) => PERIOD_OF(t.entryTime) !== "live" && bucket(t.costR) === b));
  const q = (arr, p) => (arr.length ? arr.sort((a, b) => a - b)[Math.floor(p * (arr.length - 1))] : null);
  for (const grp of ["crypto", "tradfi"]) {
    const l = A.filter((t) => (grp === "crypto" ? CRYPTO : TRADFI).includes(t.symbol));
    diag.riskAtr[grp] = [0.1, 0.5, 0.9].map((p) => q(l.map((t) => t.riskAtr), p));
    diag.riskPct[grp] = [0.1, 0.5, 0.9].map((p) => q(l.map((t) => t.riskPct), p));
    diag.riskAtr[`${grp}AtCap`] = l.length ? l.filter((t) => t.riskAtr >= 2.999).length / l.length : null;
    diag.riskAtr[`${grp}AtFloor`] = l.length ? l.filter((t) => t.riskAtr <= 1.001).length / l.length : null;
  }
  // live overlap: research signals vs the live 15m records (read-only copy, if present)
  let liveCmp = null;
  const liveFile = new URL("live-15m.json", DATA_DIR);
  if (existsSync(liveFile)) {
    const live = JSON.parse(readFileSync(liveFile, "utf8")).filter((r) => r.tf === "15m" && r.time >= Date.UTC(2026, 11, 11, 21) && r.status !== "OPEN");
    const bySig = new Map(Object.values(sigs).flat().filter((s) => s.qualified).map((s) => [`${s.symbol}:${s.signalOpen}`, s]));
    const trades = new Map(res.A.trades.map((t) => [`${t.symbol}:${t.signalOpen}`, t]));
    const found = live.filter((r) => bySig.has(`${r.symbol}:${r.candleOpenTime}`));
    const sameDir = found.filter((r) => bySig.get(`${r.symbol}:${r.candleOpenTime}`).dir === r.dir);
    const both = live.filter((r) => trades.has(`${r.symbol}:${r.candleOpenTime}`));
    const sameExit = both.filter((r) => trades.get(`${r.symbol}:${r.candleOpenTime}`).status === r.status);
    const gap = both.map((r) => Math.abs(trades.get(`${r.symbol}:${r.candleOpenTime}`).grossR - r.r));
    liveCmp = { live: live.length, foundSignal: found.length, sameDir: sameDir.length, tracked: both.length, sameExit: sameExit.length, medianAbsRDiff: q(gap, 0.5), researchOnly: res.A.trades.filter((t) => t.signalOpen >= Date.UTC(2026, 11, 11, 21) && t.exitTime < Date.UTC(2026, 11, 18, 12) && !live.some((r) => r.symbol === t.symbol && r.candleOpenTime === t.signalOpen)).length };
  }
  const summary = {
    generatedAt: new Date().toISOString(),
    specHash: SPEC_HASH,
    codeHash: CODE_HASH,
    data: Object.fromEntries(datas.map((d) => [d.symbol, { hash: d.hash, candles: d.candles.length, first: new Date(d.candles[0].openTime).toISOString(), last: new Date(d.candles.at(-1).openTime).toISOString(), funding: d.funding.length }])),
    signalStats: sigStats,
    minutes: { needed: m1.missing.size },
    variants: S,
    costChoice,
    decision,
    diag,
    liveCmp,
  };
  writeFileSync(new URL("summary.json", RESULTS), JSON.stringify(summary, null, 1));
  writeFileSync(new URL("REPORT.md", RESULTS), report(summary));
  console.log("yazıldı: research/r15/results/summary.json, REPORT.md");
}

// ------------------------------------------------------------------ report
const f2 = (x, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : (x >= 0 ? "+" : "") + x.toFixed(d).replace(".", ","));
const pct = (x) => (x === null || x === undefined ? "—" : `%${(x * 100).toFixed(1).replace(".", ",")}`);
const pf = (x) => (x === null || x === undefined ? "—" : x.toFixed(2).replace(".", ","));
const ci = (c) => (c ? `${f2(c[0], 3)} … ${f2(c[1], 3)}` : "—");
const cell = (s) => (s.n ? `${s.n} · ${pct(s.winRate)} · ${f2(s.avgNetR, 3)} · ${f2(s.netR, 1)}${s.n < 200 ? " ⚠️" : ""}` : "—");

export function report(S) {
  const V = Object.entries(S.variants);
  const row = (id, v, p) => {
    const s = v[p];
    return `| ${v.label} | ${s.n}${s.flag ? ` ⚠️ ${s.flag}` : ""} | ${pct(s.winRate)} | ${f2(s.avgGrossR, 3)} | ${f2(s.avgNetR, 3)} | ${f2(s.grossR, 1)} | −${s.feeR.toFixed(1).replace(".", ",")} | −${s.slipR.toFixed(1).replace(".", ",")} | ${f2(s.fundingR, 1)} | **${f2(s.netR, 1)}** | ${pf(s.profitFactor)} | ${s.maxDDR.toFixed(1).replace(".", ",")} | ${f2(s.net2x, 1)} | ${ci(s.ci)} | ${f2(s.liveModelNetR, 1)} |`;
  };
  const head = "| Sistem | İşlem | Net kazanma | Ort. brüt R | Ort. net R | Brüt R | Komisyon R | Kayma R | Fonlama R | Net R | PF (net) | Maks. düşüş R | 2× maliyet net R | Ort. net R %95 GA | Canlı maliyet modeliyle net R |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|";
  const L = [];
  L.push(`# R15 — 15m-A tarihsel araştırma sonuçları\n`);
  L.push(`Üretildi: ${S.generatedAt} · kural özeti \`${S.specHash.slice(0, 12)}\` · kod özeti \`${S.codeHash}\`\n`);
  L.push(`Veri (Binance USDⓈ-M, herkese açık):`);
  for (const [s, d] of Object.entries(S.data)) L.push(`- ${s}: ${d.candles} kapanmış 15m mum, ${d.first.slice(0, 10)} → ${d.last.slice(0, 16)} UTC, ${d.funding} fonlama olayı, sha256 \`${d.hash.slice(0, 12)}\``);
  L.push(`\nDönemler (giriş zamanına göre): eğitim 2023-01-01 → 2025-06-30 · bağımsız test 2025-07-01 → 2026-12-06 · canlı dönem 2026-12-07 → 2026-12-18 (filtreler bu dönemin denetiminden türetildiği için ayrı raporlanır). Maliyet: taraf başına %0,05 komisyon + %0,02 kayma (TradFi dayanak piyasa kapalıyken %0,10), giriş ve her payın gerçek çıkış fiyatı üzerinden; gerçek fonlama dahil. Belirsiz 15m mumları 1m mumlarla çözüldü (M1).\n`);
  L.push(`⚠️ = 200 işlemin altı. Hiçbir satır kanıtlanmış bir strateji değildir; karar ölçütleri en altta.\n`);
  for (const [p, t] of [["test", "Bağımsız test dönemi"], ["train", "Eğitim dönemi"], ["live", "Canlı dönem (07.12–18.12.2026, yalnızca karşılaştırma)"]]) {
    L.push(`## ${t}\n\n${head}`);
    for (const [id, v] of V) L.push(row(id, v, p));
    L.push("");
  }
  L.push(`## Coin bazında (bağımsız test)\n\nHücre: işlem · net kazanma · ort. net R · toplam net R\n`);
  const syms = Object.keys(S.data);
  L.push(`| Sistem | ${syms.join(" | ")} |\n|---|${syms.map(() => "---").join("|")}|`);
  for (const [, v] of V) L.push(`| ${v.label} | ${syms.map((s) => cell(v.bySymbolTest[s])).join(" | ")} |`);
  L.push(`\n## Coin bazında (eğitim)\n\n| Sistem | ${syms.join(" | ")} |\n|---|${syms.map(() => "---").join("|")}|`);
  for (const [, v] of V) L.push(`| ${v.label} | ${syms.map((s) => cell(v.bySymbolTrain[s])).join(" | ")} |`);
  L.push(`\n## LONG / SHORT (bağımsız test)\n\n| Sistem | LONG | SHORT |\n|---|---|---|`);
  for (const [, v] of V) L.push(`| ${v.label} | ${cell(v.byDirTest.LONG)} | ${cell(v.byDirTest.SHORT)} |`);
  L.push(`\n## 15m sinyali ve 1h trendi (15m-A, eğitim + test)\n\n| Piyasa | 1h trendiyle aynı | 1h trendine ters | 1h trendi yok |\n|---|---|---|---|`);
  for (const [s, d] of Object.entries(S.diag.trend)) L.push(`| ${s} | ${cell(d.with)} | ${cell(d.against)} | ${cell(d.unknown)} |`);
  L.push(`\n## TradFi: girişte dayanak piyasa seansı (15m-A, tüm dönem)\n\n| Piyasa | Normal seans | Seans öncesi/sonrası | Kapalı (hafta sonu, gece, tatil) |\n|---|---|---|---|`);
  for (const [s, d] of Object.entries(S.diag.session)) L.push(`| ${s} | ${cell(d.OPEN)} | ${cell(d.EXTENDED)} | ${cell(d.CLOSED)} |`);
  L.push(`\n## Maliyet / R dilimleri (15m-A, eğitim + test)\n\n| Maliyet / R | İşlem | Ort. brüt R | Ort. net R | Toplam net R |\n|---|---|---|---|---|`);
  for (const [b, s] of Object.entries(S.diag.costBuckets)) L.push(`| ${b} | ${s.n} | ${f2(s.avgGrossR, 3)} | ${f2(s.avgNetR, 3)} | ${f2(s.netR, 1)} |`);
  const ra = S.diag.riskAtr, rp = S.diag.riskPct;
  L.push(`\n## Stop mesafesi (15m-A, tüm dönem)\n\n| Grup | Risk / ATR (%10 · medyan · %90) | 3 ATR tavanında | 1 ATR tabanında | Risk % fiyat (%10 · medyan · %90) |\n|---|---|---|---|---|`);
  for (const g of ["crypto", "tradfi"]) if (ra[g]?.[0] != null) L.push(`| ${g === "crypto" ? "Kripto" : "TradFi"} | ${ra[g].map((x) => x.toFixed(2)).join(" · ")} | ${pct(ra[`${g}AtCap`])} | ${pct(ra[`${g}AtFloor`])} | ${rp[g].map((x) => x.toFixed(3)).join(" · ")} |`);
  L.push(`\n## COST_OK eşiği (yalnızca eğitim döneminde seçilir)\n\n| Varyant | Eğitim işlem | Eğitim net R |\n|---|---|---|`);
  for (const c of S.costChoice) L.push(`| ${S.variants[c.id].label} | ${c.n} | ${f2(c.netR, 1)} |`);
  L.push(`\nEğitimde en iyi: **${S.variants[S.costChoice[0].id].label}**.\n`);
  L.push(`## Karar ölçütleri (bağımsız test)\n\n| Varyant | ≥300 işlem | GA alt sınırı > 0 | 2× maliyette > 0 | Düşüş ≤ A | 3+ kriptoda > 0 | M1 ve CONS > 0 | Sonuç |\n|---|---|---|---|---|---|---|---|`);
  for (const [id, d] of Object.entries(S.decision)) L.push(`| ${S.variants[id].label} | ${d.criteria.map((x) => (x ? "✅" : "❌")).join(" | ")} | **${d.proven ? "ölçütler sağlandı (gölge test gerekli)" : "kanıtlanamadı"}** |`);
  if (S.liveCmp) {
    const c = S.liveCmp;
    L.push(`\n## Canlı kayıtlarla karşılaştırma (11.12.2026 21:00 sonrası kapanan 15m kayıtları)\n\nCanlı ${c.live} kayıt · araştırma aynı mumda sinyal buldu: ${c.foundSignal} (aynı yön: ${c.sameDir}) · araştırmada işlem olarak takip edilen: ${c.tracked}, aynı kapanış nedeni: ${c.sameExit}, brüt R farkının medyanı ${c.medianAbsRDiff?.toFixed(3) ?? "—"} · araştırmada işlem olup canlıda kaydı olmayan: ${c.researchOnly} (canlıda açık pozisyon / veri durumu farkı).\n`);
  }
  L.push(`\nSinyal istatistikleri: ${Object.entries(S.signalStats).map(([s, x]) => `${s} ${x.qualified}/${x.firstAppearance} (kontrol listesinden geçen / ilk görünme)`).join(" · ")}. Mark-price serisi bulunmayan mum: ${Object.values(S.signalStats).reduce((a, x) => a + x.noMark, 0)}. Çözülemeyen belirsiz 15m mumu: ${S.minutes.needed}.\n`);
  return L.join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
