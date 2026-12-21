// EMIN AI TRADING — research / shadow filters and extended performance figures (pure, shared by the research
// harness, the /api/futures panel data and the tests).
//
// NOTHING HERE CHANGES THE LIVE STRATEGY. The live engine (futures.js, signal-quality.js, the collector and Telegram)
// does not import this module. The filters below are evaluated (a) in the research harness research/r15 and (b) on the
// panel as "what if" information over the already stored records. A filter only becomes a live rule after it has
// passed the shadow test plan and the user has approved it.
//
//   marketSession(symbol, t)   underlying market session at time t (US daylight saving via the America/New_York zone)
//   costModel(rec, session)    fee and slippage per side, in % of price, for one signal
//   costBreakdown(rec, …)      commission R and slippage R of one CLOSED record (entry + real exit notional)
//   costCheck(rec, …)          COST_OK: round-trip cost / R and the net TP1 R/R at signal time
//   visionVerdict(rec)         Gemini Vision result of one record: AYNI_YON, BEKLE, TERS_YON, CALISMADI, KULLANILMADI
//   extendedStats(records)     gross/net R, commission/slippage R, win rate, profit factor, max drawdown (R)
import { FUTURES_COSTS, TARGET_SHARES, costR, netR } from "./futures.js";

export const RESEARCH_VERSION = 1;

// ---------------------------------------------------------------------------
// Market sessions of the TradFi underlyings (Binance perpetuals trade 24/7, the underlying market does not)
// ---------------------------------------------------------------------------

export const CRYPTO = ["BTC", "ETH", "XRP", "SOL"];
export const US_EQUITY = ["QQQ", "SPY"];
export const METALS = ["XAU", "XAG"];
export const TRADFI = [...METALS, ...US_EQUITY];

// NYSE / Nasdaq full-day closures and 13:00 ET early closes (dates in New York). Valid 2025–2027; outside these years
// no holiday is assumed and the result carries `holidayTable: false`.
export const US_HOLIDAYS = new Set([
  "2025-01-01", "2025-01-09", "2025-01-20", "2025-02-17", "2025-04-18", "2025-05-26", "2025-06-19", "2025-07-04", "2025-09-01", "2025-11-27", "2025-12-25",
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
]);
export const US_EARLY_CLOSE = new Set(["2025-07-03", "2025-11-28", "2025-12-24", "2026-11-27", "2026-12-24", "2027-11-26"]);
// CME Globex metals: closed all day on these dates (Good Friday, Christmas, New Year). Other US holidays trade with an
// early halt; they are treated as open (ASSUMPTION, documented in the research spec).
export const METALS_CLOSED = new Set(["2025-01-01", "2025-04-18", "2025-12-25", "2026-01-01", "2026-04-03", "2026-12-25", "2027-01-01", "2027-03-26", "2027-12-25"]);
const TABLE_YEARS = new Set([2025, 2026, 2027]);

const NY = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit" });
const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// New York wall-clock time of a UTC timestamp (daylight saving handled by the time-zone database).
export function nyTime(t) {
  const p = Object.fromEntries(NY.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const hour = Number(p.hour) % 24;
  return { date: `${p.year}-${p.month}-${p.day}`, year: Number(p.year), weekday: WD[p.weekday], minutes: hour * 60 + Number(p.minute) };
}

// Session of the underlying market at time t:
//   state "OPEN"     regular session (US equities 09:30–16:00 ET, 13:00 on early-close days; metals Globex
//                    Sun 18:00 → Fri 17:00 ET without the daily 17:00–18:00 ET break); crypto is always OPEN
//         "EXTENDED" US equities pre/after market 04:00–09:30 and 16:00–20:00 ET on trading days
//         "CLOSED"   everything else (weekend, holiday, daily break, night)
export function marketSession(symbol, t) {
  if (!TRADFI.includes(symbol)) return { state: "OPEN", reason: "kripto 7/24", holidayTable: true };
  const ny = nyTime(t);
  const holidayTable = TABLE_YEARS.has(ny.year);
  const m = ny.minutes;
  if (US_EQUITY.includes(symbol)) {
    if (ny.weekday === 0 || ny.weekday === 6) return { state: "CLOSED", reason: "hafta sonu (ABD borsası kapalı)", holidayTable };
    if (US_HOLIDAYS.has(ny.date)) return { state: "CLOSED", reason: "ABD borsa tatili", holidayTable };
    const close = US_EARLY_CLOSE.has(ny.date) ? 13 * 60 : 16 * 60;
    if (m >= 9 * 60 + 30 && m < close) return { state: "OPEN", reason: "ABD normal seans", holidayTable };
    if ((m >= 4 * 60 && m < 9 * 60 + 30) || (m >= close && m < 20 * 60)) return { state: "EXTENDED", reason: "ABD seans öncesi / sonrası", holidayTable };
    return { state: "CLOSED", reason: "ABD borsası kapalı (gece)", holidayTable };
  }
  // metals (CME Globex, New York time)
  if (METALS_CLOSED.has(ny.date)) return { state: "CLOSED", reason: "metal piyasası tatili", holidayTable };
  const wd = ny.weekday;
  if (wd === 6) return { state: "CLOSED", reason: "hafta sonu (metal piyasası kapalı)", holidayTable };
  if (wd === 0) return m >= 18 * 60 ? { state: "OPEN", reason: "Globex açık", holidayTable } : { state: "CLOSED", reason: "hafta sonu (metal piyasası kapalı)", holidayTable };
  if (wd === 5 && m >= 17 * 60) return { state: "CLOSED", reason: "hafta sonu (metal piyasası kapalı)", holidayTable };
  if (m >= 17 * 60 && m < 18 * 60) return { state: "CLOSED", reason: "günlük bakım arası (17:00–18:00 ET)", holidayTable };
  return { state: "OPEN", reason: "Globex açık", holidayTable };
}

// SESSION_OK: the signal candle opened AND the entry happens while the underlying is in its regular session.
// `allowExtended` (US equities only) also accepts pre/after market.
export function sessionCheck(rec, { allowExtended = false, tfMs = null } = {}) {
  const ok = (s) => s.state === "OPEN" || (allowExtended && s.state === "EXTENDED");
  const entry = marketSession(rec.symbol, rec.time ?? rec.entryTime);
  const candleOpen = rec.candleOpenTime ?? (tfMs && rec.time ? rec.time - tfMs : null);
  const candle = Number.isFinite(candleOpen) ? marketSession(rec.symbol, candleOpen) : entry;
  return { ok: ok(entry) && ok(candle), entry, candle };
}

// ---------------------------------------------------------------------------
// Costs
// ---------------------------------------------------------------------------

// Realistic cost model, per side, in % of price (research spec R15, see research/r15/spec.mjs for the evidence):
//   fee      0.05 % Binance USDⓈ-M taker (VIP 0, no BNB discount) — entries, stops, expiry and reversal are market
//            orders; targets are also charged as taker (conservative)
//   slippage 0.02 % in the regular session (≥ 2× the measured half spread of all 8 contracts on 2026-12-18),
//            0.10 % for a TradFi contract while its underlying market is closed or in extended hours (ASSUMPTION:
//            thin book, not measurable from history)
export const REALISTIC_COSTS = { feePct: 0.05, slippagePct: 0.02, slippageClosedPct: 0.1 };

export function costModel(rec, { costs = REALISTIC_COSTS, session = null } = {}) {
  const s = session ?? marketSession(rec.symbol, rec.time ?? rec.entryTime);
  const thin = TRADFI.includes(rec.symbol) && s.state !== "OPEN";
  return { feePct: costs.feePct, slippagePct: thin ? costs.slippageClosedPct : costs.slippagePct, thin, session: s.state };
}

// Notional of the exits of a closed record, per unit: each reached target closes a third at that target, the rest at
// `exit`. Returns null for an open record.
export function exitNotional(rec) {
  if (!rec || rec.status === "OPEN" || !Number.isFinite(rec.exit) || !Array.isArray(rec.hits)) return null;
  const tps = [rec.tp1, rec.tp2, rec.tp3];
  let n = 0;
  let open = 1;
  rec.hits.forEach((h, i) => {
    if (h) {
      n += TARGET_SHARES[i] * tps[i];
      open -= TARGET_SHARES[i];
    }
  });
  return n + open * rec.exit;
}

// Commission and slippage of one closed record, in R.
//   official: the live engine's figure (futures.js costR: entry price twice, fixed 0.05 % + 0.02 %), split into fee
//             and slippage — feeR + slipR === costR(rec) of the live engine
//   realistic: REALISTIC_COSTS on the entry and the real exit notional, session-dependent slippage
export function costBreakdown(rec, { costs = REALISTIC_COSTS } = {}) {
  if (!(rec?.risk > 0) || !(rec?.entry > 0)) return null;
  const off = FUTURES_COSTS;
  const r4 = (x) => Number(x.toFixed(4));
  const official = { feeR: r4((2 * off.feePct * rec.entry) / 100 / rec.risk), slipR: r4((2 * off.slippagePct * rec.entry) / 100 / rec.risk) };
  official.costR = costR(rec);
  const m = costModel(rec, { costs });
  const ex = exitNotional(rec);
  const notional = rec.entry + (ex ?? rec.entry);
  const realistic = { feeR: r4((m.feePct * notional) / 100 / rec.risk), slipR: r4((m.slippagePct * notional) / 100 / rec.risk), thin: m.thin };
  realistic.costR = r4(realistic.feeR + realistic.slipR);
  return { official, realistic };
}

// COST_OK at signal time (no exit known yet: the round trip is estimated at the entry price twice).
//   costR       round-trip fee + slippage in R
//   netTp1RR    (TP1 reward − cost) / (risk + cost), the net R/R the signal card shows
//   netTp1R     TP1 result in R after the round-trip cost (rr[0] − costR)
// ok = costR ≤ maxCostR. For TP1 at 1R the net TP1 R/R is a monotonic function of costR
// ((1 − c) / (1 + c)), so one threshold decides; both numbers are reported.
export const COST_LIMIT = { maxCostR: 0.25 };

export function costCheck(rec, { maxCostR = COST_LIMIT.maxCostR, costs = REALISTIC_COSTS, session = null } = {}) {
  if (!(rec?.risk > 0) || !(rec?.entry > 0) || !Number.isFinite(rec?.tp1)) return { ok: false, costR: null, netTp1RR: null, netTp1R: null, reason: "seviye eksik" };
  const m = costModel(rec, { costs, session });
  const cost = (2 * (m.feePct + m.slippagePct) * rec.entry) / 100;
  const c = cost / rec.risk;
  const reward = Math.abs(rec.tp1 - rec.entry);
  const r4 = (x) => Number(x.toFixed(4));
  const out = { costR: r4(c), netTp1RR: r4((reward - cost) / (rec.risk + cost)), netTp1R: r4(reward / rec.risk - c), riskPct: r4((rec.risk / rec.entry) * 100), thin: m.thin };
  return { ...out, ok: c <= maxCostR, reason: c <= maxCostR ? null : `maliyet ${out.costR.toFixed(2)}R > ${maxCostR}R (risk %${out.riskPct.toFixed(3)})` };
}

// ---------------------------------------------------------------------------
// Gemini Vision verdict and trend flag of one stored record (read only)
// ---------------------------------------------------------------------------

export const VISION_VERDICTS = ["AYNI_YON", "BEKLE", "TERS_YON", "CALISMADI", "KULLANILMADI", "KAYIT_YOK"];
export const VISION_LABEL = {
  AYNI_YON: "MATCH: aynı mum, aynı yön",
  BEKLE: "UYUŞMAZLIK: aynı mumda BEKLE",
  TERS_YON: "UYUŞMAZLIK: aynı mumda ters yön",
  CALISMADI: "Görsel AI çalışmadı",
  KULLANILMADI: "Başka / eski mum (kullanılmadı)",
  KAYIT_YOK: "Kontrol listesi öncesi (kayıt yok)",
};

// From the VISION_SAME_CANDLE check stored with every signal since the checklist went live (2026-12-11).
export function visionVerdict(rec) {
  const q = rec?.quality;
  if (!q?.checks) return "KAYIT_YOK";
  const c = q.checks.find((x) => x.id === "VISION_SAME_CANDLE");
  if (!c) return "KAYIT_YOK";
  if (c.status === "PASS") return "AYNI_YON";
  if (c.status === "NA") return "CALISMADI";
  if (q.visionState && q.visionState !== "MATCH") return "KULLANILMADI";
  const d = String(c.detail ?? "");
  if (/aynı mumda (LONG|SHORT)/.test(d)) return "TERS_YON";
  if (d.includes("BEKLE")) return "BEKLE";
  return "KULLANILMADI";
}

// Higher-timeframe alignment stored with the record: "UYUMLU", "TERS" or "BILINMIYOR";
// archived ledger rows without a checklist: "YAKLASIK_UYUMLU" / "YAKLASIK_TERS" from the stored againstTrend flag.
export function trendFlag(rec) {
  const c = rec?.quality?.checks?.find((x) => x.id === "MTF_ALIGNED");
  if (c && c.status !== "NA") return c.status === "PASS" ? "UYUMLU" : "TERS";
  // Older archived ledger rows may retain only qualityScore + againstTrend, not the checklist.
  if (!c && Number.isFinite(rec?.qualityScore) && typeof rec?.againstTrend === "boolean") {
    return rec.againstTrend ? "YAKLASIK_TERS" : "YAKLASIK_UYUMLU";
  }
  return "BILINMIYOR";
}

// ---------------------------------------------------------------------------
// Extended statistics over closed records
// ---------------------------------------------------------------------------

export function maxDrawdownR(points) {
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const x of points) {
    eq += x;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return dd;
}

const pf = (list) => {
  const pos = list.reduce((a, x) => a + (x > 0 ? x : 0), 0);
  const neg = -list.reduce((a, x) => a + (x < 0 ? x : 0), 0);
  return neg > 0 ? pos / neg : pos > 0 ? null : null;
};

// Closed records only (open signals are never a result). Ordered by close time for the drawdown.
export function extendedStats(records) {
  const closed = records.filter((r) => r.status !== "OPEN" && Number.isFinite(r.r) && r.risk > 0 && r.entry > 0).sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0));
  const n = closed.length;
  const r4 = (x) => Number(x.toFixed(4));
  const gross = closed.map((r) => r.r);
  const net = closed.map((r) => netR(r));
  const br = closed.map((r) => costBreakdown(r));
  const realNet = closed.map((r, i) => r.r - br[i].realistic.costR);
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  return {
    closed: n,
    grossR: r4(sum(gross)),
    feeR: r4(sum(br.map((b) => b.official.feeR))),
    slipR: r4(sum(br.map((b) => b.official.slipR))),
    costR: r4(sum(br.map((b) => b.official.costR))),
    netR: r4(sum(net)),
    avgGrossR: n ? r4(sum(gross) / n) : null,
    avgNetR: n ? r4(sum(net) / n) : null,
    winRateGross: n ? gross.filter((x) => x > 0).length / n : null,
    winRateNet: n ? net.filter((x) => x > 0).length / n : null,
    profitFactorGross: n ? pf(gross) : null,
    profitFactorNet: n ? pf(net) : null,
    maxDDGrossR: r4(maxDrawdownR(gross)),
    maxDDNetR: r4(maxDrawdownR(net)),
    // realistic cost model (entry + real exit notional, session-dependent slippage); funding is not in the live records
    realistic: { feeR: r4(sum(br.map((b) => b.realistic.feeR))), slipR: r4(sum(br.map((b) => b.realistic.slipR))), netR: r4(sum(realNet)), profitFactorNet: n ? pf(realNet) : null, maxDDNetR: r4(maxDrawdownR(realNet)) },
    sample: n < 30 ? "YORUMLANMAZ" : n < 300 ? "YETERSİZ ÖRNEKLEM" : null,
  };
}

// Panel bundle: overall, timeframe, market, direction, market+timeframe, direction+timeframe, and the "what if"
// groups of the research filters (information only: nothing is filtered in the live engine).
export function panelPerformance(records) {
  const pick = (f) => extendedStats(records.filter(f));
  const tfs = ["15m", "1h"];
  const symbols = [...new Set(records.map((r) => r.symbol))].sort((a, b) => [...CRYPTO, ...TRADFI].indexOf(a) - [...CRYPTO, ...TRADFI].indexOf(b));
  const out = { overall: pick(() => true), byTf: {}, bySymbol: {}, byDir: {}, bySymbolTf: {}, byDirTf: {}, filters: {}, vision: {} };
  for (const tf of tfs) out.byTf[tf] = pick((r) => r.tf === tf);
  for (const s of symbols) out.bySymbol[s] = pick((r) => r.symbol === s);
  for (const d of ["LONG", "SHORT"]) out.byDir[d] = pick((r) => r.dir === d);
  for (const s of symbols) for (const tf of tfs) out.bySymbolTf[`${s}-${tf}`] = pick((r) => r.symbol === s && r.tf === tf);
  for (const d of ["LONG", "SHORT"]) for (const tf of tfs) out.byDirTf[`${d}-${tf}`] = pick((r) => r.dir === d && r.tf === tf);
  const sess = (r) => sessionCheck(r).ok;
  const cost = (r) => costCheck(r).ok;
  const trend = (r) => trendFlag(r);
  // Archived ledger rows have no checklist: their trend is approximated from the stored againstTrend flag
  // ("YAKLASIK_UYUMLU" / "YAKLASIK_TERS") and counted apart as `approx`. againstTrend:false does not prove the
  // 1h trend was aligned (it is also false when the 1h trend was unavailable), so YAKLASIK_UYUMLU is UNKNOWN,
  // never PASS. againstTrend:true is a recorded counter-trend warning, so YAKLASIK_TERS is FAIL.
  const aligned = (r) => trend(r) === "UYUMLU";
  const against = (r) => ["TERS", "YAKLASIK_TERS"].includes(trend(r));
  const unknownTrend = (r) => ["BILINMIYOR", "YAKLASIK_UYUMLU"].includes(trend(r));
  const closed15 = (r) => r.tf === "15m" && r.status !== "OPEN";
  const trendPass = (r) => closed15(r) && aligned(r);
  const trendFail = (r) => closed15(r) && against(r);
  const trendUnknown = (r) => closed15(r) && unknownTrend(r);
  const trendApprox = (r) => closed15(r) && trend(r).startsWith("YAKLASIK_");
  const allPass = (r) => sess(r) && cost(r) && (r.tf !== "15m" || aligned(r));
  const allFail = (r) => !sess(r) || !cost(r) || (r.tf === "15m" && against(r));
  const allUnknown = (r) => r.tf === "15m" && unknownTrend(r) && sess(r) && cost(r);
  out.filters = {
    SESSION_OK: { pass: pick(sess), fail: pick((r) => !sess(r)) },
    COST_OK: { pass: pick(cost), fail: pick((r) => !cost(r)), maxCostR: COST_LIMIT.maxCostR },
    TREND_15M: { pass: pick(trendPass), fail: pick(trendFail), unknown: pick(trendUnknown), approx: records.filter(trendApprox).length },
    ALL: { pass: pick(allPass), fail: pick(allFail), unknown: pick(allUnknown) },
  };
  for (const v of VISION_VERDICTS) out.vision[v] = pick((r) => visionVerdict(r) === v);
  out.note = "Filtre grupları yalnızca bilgi içindir: canlı motor bu filtreleri uygulamaz. Aynı veride seçilmiş eşikler kanıt değildir.";
  return out;
}
