// Chart AI, server side: mathematical chart analysis, Vision AI comparison, live forward tracking of
// LONG/SHORT/BEKLE decisions and the learning/backtest report. Public Binance spot market data only.
// Analysis and simulation only — no order is ever sent, no leverage, no exchange key is used.
//
// Blobs (store "emin-ai-trading"; existing keys are never touched):
//   chart-ai/signals              tracked chart-AI decisions + latest analysis per coin/timeframe
//   chart-ai/archive/YYYY-MM      older closed chart-AI decisions (moved, never deleted)
//   chart-ai/vision/SYM-TF        latest Vision AI result per coin/timeframe (legacy key; older deployments still
//                                 write here, so it is only a fallback for display, never trusted as current)
//   chart-ai/vision-v2/SYM-TF     latest Vision AI result per coin/timeframe written by this version (schema 2,
//                                 bound to coin, timeframe and candle open/close time)
//   chart-ai/vision-count/DAY     Vision AI calls that day (daily cap)
//   chart-ai/vision-history/SYM-TF/YYYY-MM   every Vision AI result (append-only history, never deleted)
//   chart-ai/learning/latest      latest learning / walk-forward report
//   chart-ai/learning/history/YYYY-MM   one compact snapshot per learning run (drift over time)
//   chart-ai/dataset/SYM-TF       training dataset table of the latest learning run
import { SYMBOLS, TIMEFRAMES, evaluateRecord, performanceStats } from "../../public/js/engine.js";
import { analyzeAt, buildContext, summarizeChart, validateCandles } from "../../public/js/chart-patterns.js";
import { compareEngines, htfSeries, learnCombo, maxDrawdown, recordDecision } from "../../public/js/chart-learning.js";
import { AGREEMENT_TR, BINDING_TR, VISION_SCHEMA, bindVision, candleTimes, compareAnalyses, signalGate } from "../../public/js/chart-vision.js";
import { decisionChecklist, disagreementReport, mtfReport, visionDataCheck, volumeReport } from "../../public/js/chart-reliability.js";
import { classifyFormations, formationScore, verifyVisionPatterns } from "../../public/js/chart-consensus.js";
import { klinesHistory, klinesWithSource } from "./binance.mts";
import { renderChartPng } from "./chart-image.mts";
import { VISION_DAILY_LIMIT, VISION_MODEL, redact, runVision } from "./chart-vision.mts";
import { archiveOverflow, dayKey, readJSON, withLedger, writeJSON } from "./store.mts";

export const DOC_KEY = "chart-ai/signals";
export const LEARN_KEY = "chart-ai/learning/latest";
export const MAX_CHART_RECORDS = 1000;
export const LEARN_CANDLES: Record<string, number> = { "15m": 3000, "1h": 3000 };
export const LEARN_EVERY_MS = 55 * 60_000;
export const LEARN_COOLDOWN_MS = 10 * 60_000;
export const AUTO_VISION_PER_RUN = 2;

export type ChartDoc = {
  records: any[];
  ledger: any[];
  latest: Record<string, any>;
  lastCandle: Record<string, number>;
  lastRun: number | null;
  trackingSince: number | null;
  errors: string[];
};

export const emptyChartDoc = (): ChartDoc => ({ records: [], ledger: [], latest: {}, lastCandle: {}, lastRun: null, trackingSince: null, errors: [] });

export async function readChartDoc(strong = false): Promise<ChartDoc> {
  return { ...emptyChartDoc(), ...(await readJSON<ChartDoc>(DOC_KEY, emptyChartDoc(), strong)) };
}

export const comboKey = (s: string, tf: string) => `${s}-${tf}`;
export const isCombo = (s: unknown, tf: unknown) => typeof s === "string" && typeof tf === "string" && SYMBOLS.includes(s) && tf in TIMEFRAMES;

// Open time of the most recent candle that has fully closed at `now` (Binance candles are UTC-aligned).
export const expectedLastOpen = (tf: string, now = Date.now()) => {
  const ms = (TIMEFRAMES as any)[tf];
  return Math.floor(now / ms) * ms - ms;
};

// Where the analysed candles came from and how fresh they are; shown next to every AI result.
export function dataInfo(tf: string, candles: any[], src: { host?: string; fetchedAt?: number }, issues: any[], now = Date.now()) {
  const ms = (TIMEFRAMES as any)[tf];
  const last = candles[candles.length - 1];
  const expected = expectedLastOpen(tf, now);
  return {
    market: "Binance spot",
    source: src.host ?? null,
    interval: tf,
    fetchedAt: src.fetchedAt ?? now,
    candles: candles.length,
    firstOpenTime: candles[0]?.openTime ?? null,
    lastOpenTime: last?.openTime ?? null,
    lastCloseTime: last?.closeTime ?? null,
    expectedLastOpenTime: expected,
    // 0 = the newest closed candle is the one expected at `now`; >0 = the data is that many candles behind.
    lagCandles: last ? Math.max(0, Math.round((expected - last.openTime) / ms)) : null,
    // The still-forming candle is always dropped; only candles with closeTime < now are analysed.
    closedOnly: !!last && last.closeTime < now,
    formingDropped: issues.filter((i: any) => i.code === "FORMING").length,
  };
}

// Latest closed spot candles of one coin/timeframe, validated (forming candle dropped).
export async function chartCandles(symbol: string, tf: string, now = Date.now()) {
  const src = await klinesWithSource(symbol, tf);
  const v = validateCandles(src.candles, (TIMEFRAMES as any)[tf], now);
  if (!v.ok) throw new Error(`Mum verisi geçersiz: ${v.issues.slice(0, 3).map((i: any) => i.code).join(", ")}`);
  return { ...v, data: dataInfo(tf, v.candles, src, v.issues, now) };
}

// Candles up to and including the candle opened at `end` (so an image matches the analysis it belongs to).
export function candlesUntil(candles: any[], end: number | null) {
  if (!Number.isFinite(end)) return candles;
  const out = candles.filter((c) => c.openTime <= (end as number));
  return out.length ? out : candles;
}

// Math summary stored / served per coin and timeframe, with the data it is based on.
// `candle` (OHLCV of the analysed candle) and `volumeCheck` (real volume vs the 20 candles before it) feed the
// reliability report.
export const mathEntry = (symbol: string, tf: string, v: any, a: any, now: number) => ({
  ...summarizeChart(a),
  symbol,
  tf,
  checkedAt: now,
  dataIssues: v.issues.filter((i: any) => i.code !== "FORMING").length,
  data: v.data ?? null,
  candle: a.candle ?? null,
  volumeCheck: Array.isArray(v.candles) ? volumeReport(v.candles, a.index, a) : null,
});

export function analyzeCandleSet(candles: any[]) {
  const ctx = buildContext(candles);
  return analyzeAt(ctx, candles.length - 1);
}

// ---------------------------------------------------------------------------
// Vision AI with cache and daily cap
// ---------------------------------------------------------------------------

// Latest Vision AI result of this version, and the legacy key that older deployments (deploy previews,
// permalinks of earlier deploys) still write to. Both point at the same shared Blobs store.
export const visionKey = (symbol: string, tf: string) => `chart-ai/vision-v2/${comboKey(symbol, tf)}`;
export const legacyVisionKey = (symbol: string, tf: string) => `chart-ai/vision/${comboKey(symbol, tf)}`;

// Latest Vision AI result for display: this version's key first; the legacy key only when nothing newer exists
// (it is then shown as history, because bindVision never matches a result without the current schema).
export async function readLatestVision(symbol: string, tf: string, strong = false) {
  const [cur, legacy] = await Promise.all([readJSON<any>(visionKey(symbol, tf), null, strong), readJSON<any>(legacyVisionKey(symbol, tf), null, strong)]);
  return cur ?? legacy ?? null;
}

// The cached result may only be reused for exactly the same coin, timeframe and candle (open and close time).
const sameVisionCandle = (r: any, symbol: string, tf: string, analysis: any) =>
  !!r?.ok && r.schema >= VISION_SCHEMA && r.symbol === symbol && r.tf === tf && r.candleOpenTime === analysis.openTime && r.candleCloseTime === analysis.closeTime;

// A comparison whose Vision AI data check failed (VERİ UYUŞMAZLIĞI) is never labelled UYUMLU / KISMEN UYUMLU /
// UYUMSUZ and carries no score: the computed values are only kept apart under `unverified`. Used when a result is
// made (so the stored result and its history never say UYUMLU) and again when the panel view is built.
export function markDataMismatch(comparison: any) {
  if (!comparison || !["MATCH", "PARTIAL", "MISMATCH"].includes(comparison.status)) return comparison;
  const { status, label, score, matches } = comparison;
  return Object.assign(comparison, { status: "DATA_MISMATCH", label: AGREEMENT_TR.DATA_MISMATCH, score: null, matches: [], patternScore: null, patternStatus: "NOT_CALCULATED", patternZero: false, patternNote: "HESAPLANMADI – görsel AI verisi doğrulanamadı", unverified: { status, label, score, matches } });
}

export async function visionUsedToday(now = Date.now()) {
  return readJSON<number>(`chart-ai/vision-count/${dayKey(now)}`, 0, true);
}

// Vision AI history: every successful result is appended to a monthly list per coin/timeframe
// (chart-ai/vision-history/SYM-TF/YYYY-MM). Entries are only ever added, never removed or rewritten.
export const visionHistoryKey = (symbol: string, tf: string, t: number) => `chart-ai/vision-history/${comboKey(symbol, tf)}/${new Date(t).toISOString().slice(0, 7)}`;
const visionEntryId = (r: any) => `${r.candleOpenTime}-${r.at}`;

export async function appendVisionHistory(symbol: string, tf: string, res: any) {
  if (!res?.ok || !Number.isFinite(res.at)) return false;
  const hKey = visionHistoryKey(symbol, tf, res.at);
  const list = await readJSON<any[]>(hKey, [], true);
  const id = visionEntryId(res);
  if (list.some((x) => visionEntryId(x) === id)) return false; // already kept
  const { cached, disagreement, dataCheck, ...entry } = res;
  // History keeps a compact form of the PR #15 reports (the latest result keeps them in full).
  if (disagreement) (entry as any).disagreement = { differs: disagreement.differs, finalDecision: disagreement.finalDecision, summary: disagreement.summary };
  if (dataCheck) (entry as any).dataCheck = { status: dataCheck.status, label: dataCheck.label };
  list.push(entry);
  await writeJSON(hKey, list);
  return true;
}

export async function readVisionHistory(symbol: string, tf: string, now = Date.now(), months = 2) {
  const keys = new Set<string>();
  for (let m = 0; m < months; m++) keys.add(visionHistoryKey(symbol, tf, now - m * 31 * 86_400_000));
  const lists = await Promise.all([...keys].map((k) => readJSON<any[]>(k, [])));
  return lists.flat().sort((a, b) => a.at - b.at);
}

// How many candles the analysed candle is behind the newest closed candle at `now` (0 = current).
export const candleLag = (tf: string, openTime: number, now = Date.now()) => Math.max(0, Math.round((expectedLastOpen(tf, now) - openTime) / (TIMEFRAMES as any)[tf]));

// Only the newest closed candle is sent to the Vision AI. When Binance data is behind, the model is not
// called, no daily-cap credit is used and nothing is stored: { ok:false, stale:true }.
// Same closed candle → cached result. Daily cap → { ok:false, limited:true }. Never throws.
export async function visionFor(symbol: string, tf: string, candles: any[], analysis: any, now = Date.now(), force = false, data: any = null) {
  const key = visionKey(symbol, tf);
  const lag = candleLag(tf, analysis.openTime, now);
  // Every answer names the coin, timeframe and candle it belongs to, so the panel can reject a late answer.
  const id = { symbol, tf, candleOpenTime: analysis.openTime, candleCloseTime: analysis.closeTime, candle: candleTimes(analysis.openTime, analysis.closeTime, tf) };
  if (lag > 0) {
    return {
      ...id,
      ok: false,
      stale: true,
      lagCandles: lag,
      error: `Binance verisi ${lag} mum geride (son mum ${new Date(analysis.closeTime + 1).toISOString().slice(11, 16)} UTC kapanışlı); görsel AI çalıştırılmadı, kredi harcanmadı. Matematiksel analiz geçerli.`,
      model: VISION_MODEL,
      at: now,
      expectedLastOpenTime: expectedLastOpen(tf, now),
    };
  }
  const [cached, legacy] = await Promise.all([readJSON<any>(key, null, true), readJSON<any>(legacyVisionKey(symbol, tf), null, true)]);
  if (!force && sameVisionCandle(cached, symbol, tf, analysis)) return { ...cached, cached: true };
  const countKey = `chart-ai/vision-count/${dayKey(now)}`;
  const used = await readJSON<number>(countKey, 0, true);
  if (used >= VISION_DAILY_LIMIT) {
    return { ...id, ok: false, limited: true, error: `Günlük görsel AI limiti (${VISION_DAILY_LIMIT}) doldu; matematiksel analiz geçerli.`, model: VISION_MODEL, at: now, previous: cached ?? null };
  }
  await writeJSON(countKey, used + 1);
  let res: any;
  try {
    const { png, meta } = renderChartPng(candles);
    const prev = candles[candles.length - 2];
    const prevDir = prev ? Math.sign(prev.close - prev.open) : null;
    res = {
      ...(await runVision(png, symbol, tf, meta, now)),
      ...id,
      schema: VISION_SCHEMA,
      // Exactly what the model saw: the same closed candles as the math analysis of this candle.
      // prevCandleDir: colour of the candle before the analysed one, so a misread of the previous candle is named.
      // imageLast: OHLCV of the newest candle exactly as drawn, compared field by field with the Binance candle.
      data: { market: "Binance spot", source: data?.source ?? null, interval: tf, fetchedAt: data?.fetchedAt ?? null, imageCandles: meta.candles, imageFrom: meta.from, imageTo: meta.to, imageVersion: meta.version, imageLast: meta.last, zoomCandles: meta.zoom?.candles ?? null, lastClose: meta.lastClose, mathClose: analysis.close, lastCandleDir: Math.sign(analysis.candle.close - analysis.candle.open), prevCandleDir: prevDir, lagCandles: lag, expectedLastOpenTime: expectedLastOpen(tf, now) },
    };
  } catch (e: any) {
    res = { ...id, ok: false, error: "Grafik görüntüsü oluşturulamadı; matematiksel analiz geçerli.", model: VISION_MODEL, at: now };
    console.error("chart render failed:", redact(e?.message ?? e));
  }
  if (res.ok) {
    // Compared with the math analysis of the very same candle.
    res.comparison = { ...compareAnalyses(summarizeChart(analysis), res, { now }), candleOpenTime: analysis.openTime, candleCloseTime: analysis.closeTime };
    // Data check and detailed disagreement report at run time (kept with the result and in its history).
    const m = { ...summarizeChart(analysis), candle: analysis.candle };
    res.dataCheck = visionDataCheck(m, res, tf, now);
    // Failed data check (e.g. the model read the colour of the previous candle): kept as VERİ UYUŞMAZLIĞI.
    if (res.dataCheck.status !== "CURRENT") markDataMismatch(res.comparison);
    res.disagreement = disagreementReport(m, res, { volume: volumeReport(candles, candles.length - 1, analysis) });
    // History first: the previous latest results (this version's and the legacy key, which older deployments
    // write without keeping history) and the new one are kept before either latest key is overwritten.
    if (legacy?.ok) await appendVisionHistory(symbol, tf, legacy);
    if (cached?.ok) await appendVisionHistory(symbol, tf, cached);
    await appendVisionHistory(symbol, tf, res);
    await writeJSON(key, res);
    // The legacy key keeps receiving the newest result (existing behaviour); the panel reads it only as a fallback.
    await writeJSON(legacyVisionKey(symbol, tf), res);
  }
  return res;
}

// ---------------------------------------------------------------------------
// Scheduled step: analyse new closed candles, track decisions
// ---------------------------------------------------------------------------

export async function runChartAi(now = Date.now(), opts: { autoVision?: boolean } = {}) {
  const doc = await readChartDoc(true);
  if (doc.trackingSince === null) doc.trackingSince = now;
  const errors: string[] = [];
  const updated: string[] = [];
  const added: any[] = [];
  const work: Record<string, { candles: any[]; a: any; data: any }> = {};
  await Promise.all(
    Object.entries(TIMEFRAMES).flatMap(([tf, ms]) =>
      SYMBOLS.map(async (symbol) => {
        const key = comboKey(symbol, tf);
        const latestClosedOpen = Math.floor(now / ms) * ms - ms;
        if ((doc.lastCandle[key] ?? 0) >= latestClosedOpen) return;
        try {
          const v = await chartCandles(symbol, tf, now);
          const a = analyzeCandleSet(v.candles);
          // Open decisions advance first, then the new candle's decision (no duplicates).
          for (const rec of doc.records) if (rec.symbol === symbol && rec.tf === tf && rec.status === "OPEN") evaluateRecord(rec, v.candles);
          const r = recordDecision(doc.records, symbol, tf, a);
          if (r.added) added.push(r.added);
          doc.latest[key] = mathEntry(symbol, tf, v, a, now);
          doc.lastCandle[key] = a.openTime;
          work[key] = { candles: v.candles, a, data: v.data };
          updated.push(key);
        } catch (e: any) {
          // Nothing is changed for this coin/timeframe; it is retried on the next run.
          errors.push(`${key}: ${redact(e?.message ?? e)}`);
        }
      }),
    ),
  );
  // 15m / 1h alignment at decision time is kept with each new decision (report only; the decision is unchanged).
  for (const rec of added) {
    try {
      const mtf = mtfReport(rec.tf, doc.latest[comboKey(rec.symbol, "15m")], doc.latest[comboKey(rec.symbol, "1h")], now, rec.symbol);
      rec.mtf = { status: mtf.status, label: mtf.label, t15: mtf.t15, t1h: mtf.t1h, higher: mtf.higher?.status ?? null, adjustedConfidence: Math.round((rec.confidence ?? 0) * (mtf.higher?.factor ?? 1)) };
    } catch {
      // never blocks the decision record
    }
  }
  const kept = await archiveOverflow("chart-ai/archive", doc.records, doc.ledger ?? [], MAX_CHART_RECORDS);
  doc.records = kept.records;
  doc.ledger = kept.ledger;
  doc.lastRun = now;
  doc.errors = errors.slice(0, 10);
  // Vision AI only for new LONG/SHORT decisions (cost-capped); failures never block the math result.
  if (opts.autoVision !== false) {
    for (const rec of added.slice(0, AUTO_VISION_PER_RUN)) {
      const w = work[comboKey(rec.symbol, rec.tf)];
      if (!w) continue;
      const v = await visionFor(rec.symbol, rec.tf, w.candles, w.a, now, false, w.data);
      const bound = v.ok && sameVisionCandle(v, rec.symbol, rec.tf, w.a);
      rec.vision = v.ok
        ? { bias: v.bias, trend: v.trend, agreement: bound ? v.comparison?.status ?? null : "CANDLE_MISMATCH", score: bound ? v.comparison?.score ?? null : null, dataStatus: v.dataCheck?.status ?? null, candleOpenTime: v.candleOpenTime, candleCloseTime: v.candleCloseTime, bound }
        : { error: v.error };
      // Signal gate at decision time (note only): the tracked record itself (direction, levels, outcome) is
      // never changed, so the math engine's performance history stays complete.
      try {
        const math = doc.latest[comboKey(rec.symbol, rec.tf)];
        const binding = bindVision(math, v.ok ? v : null, rec.symbol, rec.tf, now);
        const g = signalGate(math, binding, rec.symbol, rec.tf, { dataStatus: v.ok ? v.dataCheck?.status ?? null : null, now, vision: v.ok ? v : null });
        rec.gate = { action: g.action, status: g.status, label: g.label, held: g.held, visionAction: g.visionAction, engine: g.engine.status };
      } catch {
        // never blocks the decision record
      }
    }
  }
  await writeJSON(DOC_KEY, doc);
  return { doc, updated, added, errors };
}

// ---------------------------------------------------------------------------
// Learning / walk-forward backtest
// ---------------------------------------------------------------------------

const monthKey = (t: number) => new Date(t).toISOString().slice(0, 7);

// Per coin the 1h report runs first: its causal trend series ([closeTime, trend] of each closed 1h candle) is
// given to the 15m report for the 15m / 1h breakdown (report only, no filter, no look-ahead).
export async function runLearning(now = Date.now()) {
  const combos: Record<string, any> = {};
  const errors: string[] = [];
  const tfs = Object.entries(TIMEFRAMES).sort((a, b) => b[1] - a[1]);
  await Promise.all(
    SYMBOLS.map(async (symbol) => {
      let htf: any[] | null = null;
      // Both histories are fetched at the same time; the reports are then computed 1h first.
      const fetched = tfs.map(([tf, ms]) => klinesHistory(symbol, tf, LEARN_CANDLES[tf], ms, now));
      for (const p of fetched) p.catch(() => {}); // a failure is reported below, per timeframe
      for (const [n, [tf, ms]] of tfs.entries()) {
        const key = comboKey(symbol, tf);
        try {
          const raw = await fetched[n];
          const v = validateCandles(raw, ms, now);
          if (!v.ok) throw new Error("geçmiş mum verisi yetersiz");
          const { table, ...report } = learnCombo(v.candles, symbol, tf, now, { htf: tf === "15m" ? htf : null });
          if (tf === "1h") htf = htfSeries(table, ms);
          await writeJSON(`chart-ai/dataset/${key}`, { generatedAt: now, symbol, tf, ...table });
          combos[key] = { ...report, dataIssues: v.issues.length };
        } catch (e: any) {
          errors.push(`${key}: ${redact(e?.message ?? e)}`);
        }
      }
    }),
  );
  const previous = await readJSON<any>(LEARN_KEY, null, true);
  // A combo that failed this time keeps its previous report (marked as such) instead of disappearing.
  for (const [k, r] of Object.entries(previous?.combos ?? {})) if (!combos[k]) combos[k] = { ...(r as any), stale: true };
  const report = { generatedAt: now, combos, errors };
  await writeJSON(LEARN_KEY, report);
  const hKey = `chart-ai/learning/history/${monthKey(now)}`;
  const history = await readJSON<any[]>(hKey, [], true);
  history.push({
    at: now,
    combos: Object.fromEntries(
      Object.entries(combos)
        .filter(([, r]: any) => !r.stale)
        .map(([k, r]: any) => [k, { closed: r.walkForward.test.closed, winRate: r.walkForward.test.winRate, avgR: r.walkForward.test.avgR, baselineAvgR: r.walkForward.baseline.avgR, netAvgR: r.walkForward.testNet?.avgR ?? null, baselineNetAvgR: r.walkForward.baselineNet?.avgR ?? null, comparison: r.walkForward.comparison?.status ?? null, drift: r.drift.status }]),
    ),
  });
  await writeJSON(hKey, history);
  return report;
}

export async function readLearningHistory(now = Date.now(), months = 2) {
  const keys = new Set<string>();
  for (let m = 0; m < months; m++) keys.add(monthKey(now - m * 31 * 86_400_000));
  const lists = await Promise.all([...keys].map((k) => readJSON<any[]>(`chart-ai/learning/history/${k}`, [])));
  return lists.flat().sort((a, b) => a.at - b.at);
}

// Drift across learning runs: latest run's walk-forward avg R vs the average of earlier runs.
// Runs since PR #15 carry net results (learning on net R); those are only compared with each other. Older runs
// (gross, kept unchanged in the history) are compared with each other only while no net run exists.
export function runDrift(history: any[], key: string) {
  const all = history.map((h) => h.combos?.[key]).filter((x) => x && x.closed >= 5);
  const net = all.filter((x) => Number.isFinite(x.netAvgR)).map((x) => ({ ...x, avgR: x.netAvgR }));
  const pts = net.length ? net : all.filter((x) => Number.isFinite(x.avgR));
  if (pts.length < 3) return { status: "INSUFFICIENT", label: "YETERSİZ VERİ", runs: pts.length, basis: net.length ? "net" : "brüt" };
  const last = pts[pts.length - 1];
  const prev = pts.slice(0, -1);
  const avg = prev.reduce((s, p) => s + p.avgR, 0) / prev.length;
  const degraded = last.avgR - avg <= -0.5;
  return { status: degraded ? "DEGRADED" : "STABLE", label: degraded ? "BOZULMA VAR" : "STABİL", runs: pts.length, lastAvgR: last.avgR, prevAvgR: Number(avg.toFixed(3)), basis: net.length ? "net" : "brüt" };
}

// ---------------------------------------------------------------------------
// Dashboard view
// ---------------------------------------------------------------------------

const STALE_MS = 20 * 60_000;

function learningSummary(r: any) {
  if (!r) return null;
  const top = (r.patternStats ?? []).filter((p: any) => p.train.n >= 3).slice(0, 8);
  return {
    generatedAt: r.generatedAt,
    stale: !!r.stale,
    candles: r.candles,
    from: r.from,
    to: r.to,
    dataset: r.dataset,
    test: r.walkForward?.test,
    baseline: r.walkForward?.baseline,
    folds: (r.walkForward?.folds ?? []).map((f: any) => ({ fold: f.fold, testFrom: f.testFrom, testTo: f.testTo, threshold: f.learned.threshold, blocked: f.learned.blocked, trainUntil: f.trainUntil, test: { closed: f.test.closed, winRate: f.test.winRate, avgR: f.test.avgR } })),
    calibration: r.calibration,
    drift: r.drift,
    patterns: top,
    successful: (r.signals?.successful ?? []).length,
    failed: (r.signals?.failed ?? []).length,
    flat: (r.signals?.flat ?? []).length,
    lastSuccessful: (r.signals?.successful ?? []).slice(-5).reverse(),
    lastFailed: (r.signals?.failed ?? []).slice(-5).reverse(),
    // PR #15 (absent in reports made before it): net of costs, both engines, leakage check, 15m / 1h breakdown.
    testNet: r.walkForward?.testNet ?? null,
    baselineNet: r.walkForward?.baselineNet ?? null,
    comparison: r.walkForward?.comparison ?? null,
    integrity: r.walkForward?.integrity ? { ok: r.walkForward.integrity.ok, folds: r.walkForward.integrity.folds?.length ?? 0, trainInTest: (r.walkForward.integrity.folds ?? []).reduce((s: number, f: any) => s + f.trainInTest, 0) } : null,
    costs: r.walkForward?.costs ?? null,
    mtf: r.walkForward?.mtf ?? null,
    testSeries: r.walkForward?.testSeries ?? null,
    baselineSeries: r.walkForward?.baselineSeries ?? null,
    foldsNet: (r.walkForward?.folds ?? []).map((f: any) => ({ fold: f.fold, test: f.testNet ? { closed: f.testNet.closed, avgR: f.testNet.avgR, sumR: f.testNet.sumR } : null, baseline: f.baselineNet ? { closed: f.baselineNet.closed, avgR: f.baselineNet.avgR, sumR: f.baselineNet.sumR } : null })),
  };
}

// All coins/timeframes pooled (net, closed trades): more trades than any single chart. The maximum drawdown is
// computed on one equity curve of every chart's closed trades in close-time order (1R risk per trade). When a
// chart's report has no trade series (made before PR #15) the drawdown is not computed and this is said plainly.
export function pooledNet(list: any[], series: any[] = []) {
  const ok = list.filter(Boolean);
  if (!ok.length) return null;
  const n = ok.reduce((s, x) => s + x.closed, 0);
  const sum = ok.reduce((s, x) => s + (x.sumR ?? 0), 0);
  const sumSq = ok.reduce((s, x) => s + (x.sumSq ?? 0), 0);
  const wins = ok.reduce((s, x) => s + x.wins, 0);
  const mean = n ? sum / n : null;
  const sd = n > 1 && mean !== null ? Math.sqrt(Math.max(0, (sumSq - n * mean * mean) / (n - 1))) : null;
  const r3 = (x: number | null) => (x === null || !Number.isFinite(x) ? null : Number(x.toFixed(3)));
  const charts = list.map((x, k) => (x ? series[k] : null)).filter((_, k) => !!list[k]);
  const complete = charts.length === ok.length && charts.every((sr: any, k: number) => Array.isArray(sr) && sr.length === ok[k].closed);
  const merged = complete ? charts.flat().sort((a: any, b: any) => a[0] - b[0]) : null;
  return {
    closed: n,
    wins,
    losses: ok.reduce((s, x) => s + x.losses, 0),
    winRate: n ? r3(wins / n) : null,
    avgR: r3(mean),
    sumR: r3(sum),
    sumSq: r3(sumSq),
    se: sd === null ? null : Number((sd / Math.sqrt(n)).toFixed(4)),
    maxDrawdownR: merged ? maxDrawdown(merged.map((x: any) => x[1])) : null,
    maxDrawdownNote: merged ? "tüm grafiklerin kapanmış işlemleri kapanış zamanı sırasıyla tek bir sermaye eğrisinde (işlem başına 1R risk)" : "hesaplanamadı: bazı grafiklerin öğrenme raporunda işlem dizisi yok (bir sonraki öğrenme çalıştırmasında oluşur)",
    sufficient: n >= 30,
    charts: ok.length,
  };
}

// Everything the panel needs to judge how reliable a decision and the Vision AI result are.
// Every chart is checked on its own: the stale / mismatch notes of `tf` only ever come from the analysis of
// `symbol` `tf`. The other timeframe only feeds the (informational) 15m / 1h trend comparison.
function reliabilityFor(tf: string, math: any, m15: any, m1h: any, vision: any, learning: any, now: number, binding: any = null, symbol: string | null = null) {
  if (!math) return null;
  const ms = (TIMEFRAMES as any)[tf];
  const lag = Math.max(0, Math.round((expectedLastOpen(tf, now) - math.openTime) / ms));
  const mtf = mtfReport(tf, m15, m1h, now, symbol ?? math.symbol ?? null);
  const checklist = decisionChecklist(math, { volume: math.volumeCheck ?? null, mtf });
  const vCheck = visionDataCheck(math, vision, tf, now);
  const stale: string[] = [];
  if (lag > 0) stale.push(`matematiksel analiz ${lag} mum geride (ESKİ VERİ)`);
  if (vision?.ok && vCheck.status === "STALE") stale.push(`görsel AI sonucu eski muma ait (${Math.max(0, Math.round((expectedLastOpen(tf, now) - vision.candleOpenTime) / ms))} mum geride)`);
  // The other timeframe's state is not this chart's data problem (15m and 1h are validated separately).
  const fetchedAt = math.data?.fetchedAt;
  if (Number.isFinite(fetchedAt) && now - fetchedAt > ms + 5 * 60_000) stale.push(`Binance verisi ${Math.round((now - fetchedAt) / 60_000)} dk önce alındı`);
  if (learning?.generatedAt && now - learning.generatedAt > 3 * 3_600_000) stale.push(`öğrenme raporu ${Math.round((now - learning.generatedAt) / 3_600_000)} saat önce oluşturuldu`);
  // Same coin, timeframe and candle (open + close time); without a binding only the open time can be compared.
  const sameCandle = binding ? binding.status === "MATCHED" || binding.status === "STALE" : !!vision?.ok && vision.candleOpenTime === math.openTime;
  // STALE (same candle, but a newer one has closed): the report is shown as an old-candle report, never as current.
  const staleBinding = binding?.status === "STALE";
  const disagreement = vision?.ok ? (sameCandle ? { ...disagreementReport(math, vision, { volume: math.volumeCheck ?? null, stale }), ...(staleBinding ? { historical: true } : {}) } : vision.disagreement ? { ...vision.disagreement, historical: true } : null) : null;
  const warnings: { level: string; text: string }[] = [];
  const W = (level: string, text: string) => warnings.push({ level, text });
  if (lag > 0) W("error", `ESKİ VERİ: matematiksel analiz en son kapanan mumun ${lag} mum gerisinde`);
  if (math.data && math.data.closedOnly === false) W("error", "Analizde oluşmakta olan mum var");
  if (math.dataIssues > 0) W("warn", `${math.dataIssues} hatalı / yinelenen / boşluklu mum ayıklandı`);
  if (binding?.status === "CANDLE" || binding?.status === "UNBOUND") W("error", `UYUŞMAZLIK: ${binding.reasons.join("; ")}`);
  if (vCheck.status === "STALE") W("warn", "ESKİ VERİ: görsel AI sonucu en son kapanan muma ait değil; güncel sinyal değildir");
  if (vCheck.status === "MISMATCH") W("error", `VERİ UYUŞMAZLIĞI: ${vCheck.checks.filter((c: any) => c.ok === false).map((c: any) => c.label + " — " + c.detail).join("; ")}`);
  if (mtf.status === "CONFLICT") W("info", `15m / 1h trend farklı: 15m ${mtf.t15}, 1h ${mtf.t1h} — iki ayrı analiz; veri hatası değildir, kararı değiştirmez`);
  const other = tf === "15m" ? "1h" : "15m";
  const oc = mtf.checks?.[other];
  if (oc && oc.status !== "CURRENT") W("info", `${other} analizi ${oc.label}${oc.reason ? ` (${oc.reason})` : ""}; ${tf} analizi bundan etkilenmez, yalnızca 15m / 1h trend karşılaştırması yapılmadı`);
  if (!math.volumeCheck) W("info", "Hacim raporu bir sonraki sunucu taramasında oluşacak");
  else if (math.volumeCheck.state === "WEAK") W("info", "Hacim zayıf: son kapanan mum 20 mum ortalamasının belirgin altında");
  if (learning && learning.calibration && !learning.calibration.calibrated) W("info", "Skor dilimleri KALİBRE EDİLMEDİ: tahmini skor gerçek kazanma olasılığı değildir");
  if (learning?.testNet && !learning.testNet.sufficient) W("info", `Öğrenme sonucu ${learning.testNet.closed} işleme dayanıyor (en az ${learning.testNet.minN} gerekir): güvenilir başarı değildir`);
  if (learning?.integrity && !learning.integrity.ok) W("error", "Walk-forward bütünlük kontrolü başarısız (veri sızıntısı şüphesi)");
  if (learning?.stale) W("warn", "Öğrenme raporu son çalıştırmada güncellenemedi");
  for (const s of stale) if (/öğrenme raporu|Binance verisi/.test(s)) W("warn", s.charAt(0).toUpperCase() + s.slice(1));
  return {
    math: { lagCandles: lag, status: lag > 0 ? "STALE" : "CURRENT", label: lag > 0 ? "ESKİ VERİ" : "GÜNCEL", checklist },
    vision: vCheck,
    candles: {
      expectedOpenTime: expectedLastOpen(tf, now),
      mathOpenTime: math.openTime,
      visionOpenTime: vision?.ok ? vision.candleOpenTime : null,
      imageLastOpenTime: vision?.ok && Number.isFinite(vision.data?.imageTo) ? vision.data.imageTo + 1 - ms : null,
      visionCloseTime: vision?.ok ? vision.candleCloseTime ?? null : null,
      mathCloseTime: math.closeTime ?? null,
      aligned: (binding ? binding.status === "MATCHED" : true) && !!vision?.ok && vision.candleOpenTime === math.openTime && math.openTime === expectedLastOpen(tf, now),
    },
    volume: math.volumeCheck ?? null,
    mtf,
    disagreement,
    stale,
    warnings,
  };
}

const liveStats = (records: any[]) => {
  const st = performanceStats(records);
  return { closed: st.closed, open: st.open, wins: st.wins, losses: st.losses, flat: st.flat, winRate: st.winRate, avgR: st.avgR, exits: st.exits, exitSum: st.exitSum };
};

export async function chartView(now = Date.now()) {
  const [doc, learning, history, used] = await Promise.all([readChartDoc(), readJSON<any>(LEARN_KEY, null), readLearningHistory(now), visionUsedToday(now)]);
  const fresh = !!doc.lastRun && now - doc.lastRun < STALE_MS;
  const latest: Record<string, any> = fresh ? { ...doc.latest } : {};
  const errors: string[] = [];
  // Scheduled run missing (e.g. Deploy Preview): everything is computed live. Otherwise only a coin/timeframe
  // whose stored analysis is older than the newest closed candle (just after a candle close, or a failed
  // scheduled step) is recomputed live, so the panel never presents an older candle as the current one.
  // Live results are served only, never stored.
  const liveKeys: string[] = [];
  for (const tf of Object.keys(TIMEFRAMES))
    for (const s of SYMBOLS) {
      const key = comboKey(s, tf);
      if (!fresh || !latest[key] || latest[key].openTime < expectedLastOpen(tf, now)) liveKeys.push(key);
    }
  const refreshed: string[] = [];
  await Promise.all(
    liveKeys.map(async (key) => {
      const [s, tf] = key.split("-");
      try {
        const v = await chartCandles(s, tf, now);
        latest[key] = { ...mathEntry(s, tf, v, analyzeCandleSet(v.candles), now), live: true };
        refreshed.push(key);
      } catch (e: any) {
        // The stored (older) analysis stays visible and is flagged by its lag below.
        errors.push(`${key}: ${redact(e?.message ?? e)}`);
      }
    }),
  );
  // Strong read: the panel reloads right after POST /api/chart-ai/vision wrote a new result. An eventually
  // consistent read could still return the previous result (e.g. the 1h candle of the hour before) and show it
  // as ESKİ VERİ / UYUŞMAZLIK in place of the analysis that was just made.
  const visions = await Promise.all(Object.keys(TIMEFRAMES).flatMap((tf) => SYMBOLS.map((s) => readLatestVision(s, tf, true))));
  const visionHistories = await Promise.all(Object.keys(TIMEFRAMES).flatMap((tf) => SYMBOLS.map((s) => readVisionHistory(s, tf, now).catch(() => []))));
  const all = withLedger(doc.records, doc.ledger ?? []);
  const combos = [];
  let n = 0;
  for (const tf of Object.keys(TIMEFRAMES)) {
    for (const s of SYMBOLS) {
      const key = comboKey(s, tf);
      const math = latest[key] ?? null;
      const vHist = visionHistories[n];
      const vision = visions[n++];
      // Coin, timeframe and candle (open + close time) of the Vision AI result against the math analysis shown.
      const binding = bindVision(math, vision, s, tf, now);
      // A comparison is only meaningful for the same coin, timeframe and candle. Otherwise the result is
      // UYUŞMAZLIK; the comparison made at that time (against the math of its own candle) is kept as `historical`.
      // Only MATCHED is compared as current. STALE (same candle, but a newer one has closed) is ESKİ VERİ: no
      // agreement label, no score and no verified formation; the comparison stored when it ran is kept as history.
      const sameCandle = binding.status === "MATCHED" || binding.status === "STALE";
      const historicalOf = (v: any) => (v.comparison ? { status: v.comparison.status, label: v.comparison.label, score: v.comparison.score ?? null } : null);
      const comparison = vision?.ok
        ? binding.status === "MATCHED"
          ? { ...compareAnalyses(math, vision, { now, binding }), sameCandle: true, candleOpenTime: math.openTime, candleCloseTime: math.closeTime }
          : binding.status === "STALE"
          ? { ...compareAnalyses(math, vision, { now, binding }), sameCandle: true, candleOpenTime: math.openTime, candleCloseTime: math.closeTime, historical: historicalOf(vision) }
          : {
              status: "CANDLE_MISMATCH",
              label: BINDING_TR.CANDLE,
              score: null,
              matches: [],
              mismatches: binding.reasons,
              sameCandle: false,
              candleOpenTime: vision.candleOpenTime,
              candleCloseTime: vision.candleCloseTime ?? null,
              historical: vision.comparison ? { status: vision.comparison.status, label: vision.comparison.label, score: vision.comparison.score ?? null } : null,
            }
        : null;
      const expected = expectedLastOpen(tf, now);
      const freshness = math ? { expectedLastOpenTime: expected, lagCandles: Math.max(0, Math.round((expected - math.openTime) / (TIMEFRAMES as any)[tf])) } : null;
      // A Vision AI result is "current" only for the newest closed candle, which is also the candle of the
      // math analysis shown. Anything else is historical and must not be presented as a current LONG/SHORT.
      const visionStatus = vision?.ok
        ? {
            current: binding.status === "MATCHED" && !!math && vision.candleOpenTime === math.openTime && vision.candleOpenTime === expected,
            relation: !math ? "unknown" : vision.candleOpenTime === math.openTime ? "same" : vision.candleOpenTime < math.openTime ? "older" : "newer",
            candleOpenTime: vision.candleOpenTime,
            candleCloseTime: vision.candleCloseTime ?? null,
            lagCandles: candleLag(tf, vision.candleOpenTime, now),
            binding: binding.status,
          }
        : null;
      const learnSum = learningSummary(learning?.combos?.[key]);
      const reliability = reliabilityFor(tf, math, latest[comboKey(s, "15m")] ?? null, latest[comboKey(s, "1h")] ?? null, vision, learnSum, now, binding, s);
      // Trade signal of this chart only: LONG / SHORT only when both engines agree on this very closed candle;
      // UYUŞMAZLIK / VERİ UYUŞMAZLIĞI / ESKİ VERİ / EKSİK VERİ / risk-ödül < 1.5 / motorlar uyuşmuyor → BEKLE.
      // The math decision and the tracked records stay unchanged.
      const signal = signalGate(math, binding, s, tf, { dataStatus: reliability?.vision?.status ?? null, now, vision });
      // Formations of this chart in three separate groups (closed candles only) and the Vision AI's formations
      // verified against them (same coin, timeframe and candle only).
      const formations = math ? classifyFormations(math, now) : null;
      if (reliability && signal.held) reliability.warnings.unshift({ level: "error", text: `İŞLEM SİNYALİ BEKLE: matematik ${signal.mathAction}, ancak ${signal.label} — ${signal.reasons.join("; ")}` });
      // A result whose data does not match Binance (VERİ UYUŞMAZLIĞI) is never presented as current either.
      if (visionStatus && reliability) Object.assign(visionStatus, { dataStatus: reliability.vision.status, dataLabel: reliability.vision.label, current: visionStatus.current && reliability.vision.status === "CURRENT" });
      if (comparison && visionStatus) Object.assign(comparison, { relation: visionStatus.relation, current: visionStatus.current });
      // Same candle, but the Vision AI's data check failed (VERİ UYUŞMAZLIĞI): never presented as UYUMLU either. The
      // computed values are kept apart under `unverified`.
      if (comparison && binding.status === "MATCHED" && !visionStatus?.current) markDataMismatch(comparison);
      // Only a current, data-checked result of this very candle can verify a formation (STALE / UNBOUND / CANDLE /
      // VERİ UYUŞMAZLIĞI → every Vision AI formation stays ONAYSIZ).
      const visionFormations = formations && vision?.ok ? verifyVisionPatterns(formations, vision, visionStatus?.current === true) : null;
      combos.push({
        key,
        symbol: s,
        tf,
        math,
        vision,
        comparison,
        visionStatus,
        binding,
        signal,
        formations,
        visionFormations,
        // Math engine's own formation support: HESAPLANMADI without a confirmed formation, never a fake 0 %.
        formationScore: formations ? formationScore(math, formations) : null,
        // Historical Vision AI results (newest first, compact); kept forever in Blobs, shown as history only.
        visionHistory: {
          total: vHist.length,
          recent: vHist
            .slice(-8)
            .reverse()
            .map((h: any) => ({ at: h.at, candleOpenTime: h.candleOpenTime, candleCloseTime: h.candleCloseTime, bias: h.bias, trend: h.trend, confidence: h.confidence ?? null, agreement: h.comparison?.status ?? null, agreementLabel: h.comparison?.label ?? null, score: h.comparison?.score ?? null, dataStatus: h.dataCheck?.label ?? null })),
        },
        freshness,
        open: doc.records.find((r) => r.symbol === s && r.tf === tf && r.status === "OPEN") ?? null,
        live: liveStats(all.filter((r) => r.symbol === s && r.tf === tf)),
        learning: learnSum,
        runDrift: runDrift(history, key),
        reliability,
      });
    }
  }
  const byTf: Record<string, any> = {};
  for (const tf of Object.keys(TIMEFRAMES)) byTf[tf] = liveStats(all.filter((r) => r.tf === tf));
  const learnedAll = pooledNet(combos.map((c: any) => c.learning?.testNet), combos.map((c: any) => c.learning?.testSeries));
  const baseAll = pooledNet(combos.map((c: any) => c.learning?.baselineNet), combos.map((c: any) => c.learning?.baselineSeries));
  return {
    mode: fresh ? "stored" : "live",
    now,
    lastRun: doc.lastRun,
    trackingSince: doc.trackingSince,
    learningAt: learning?.generatedAt ?? null,
    learningErrors: learning?.errors ?? [],
    errors: fresh ? [...(doc.errors ?? []), ...errors] : errors,
    refreshed,
    combos,
    live: { overall: liveStats(all), byTf },
    history: doc.records.filter((r) => r.status !== "OPEN").slice(-30).reverse(),
    vision: { model: VISION_MODEL, dailyLimit: VISION_DAILY_LIMIT, usedToday: used },
    // Learned vs non-learning engine over all charts (net of costs, walk-forward test trades only).
    learningOverall: learnedAll && baseAll ? { learned: learnedAll, baseline: baseAll, comparison: compareEngines(learnedAll, baseAll) } : null,
  };
}
