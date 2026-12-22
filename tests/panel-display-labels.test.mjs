// Panel display, stage 1: signal-moment vs. current indicators, SPOT / FUTURES labels, one MACD notation, and gross /
// commission / slippage / net R. Display only: every figure comes from the stored record or an existing function.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { macd } from "../public/js/engine.js";
import * as futures from "../public/js/futures.js";
import { FUTURES_COSTS, VALIDITY_MS, costR, netR } from "../public/js/futures.js";
import { marketTitle } from "../public/js/markets.js";
import { costBreakdown, panelPerformance } from "../public/js/risk-filters.js";
import * as quality from "../public/js/signal-quality.js";
import { cardIndicators } from "../public/js/indicator-view.js";
import { costWarningHtml, historyHtml, indicatorCell, macdHtml, macdNum, macdView, resultParts } from "../public/js/signal-center.js";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const html = src("public/index.html");
const iso = (t) => new Date(t).toISOString();
const SIG_CLOSE = Date.UTC(2026, 11, 21, 4, 15);
const NOW_CLOSE = Date.UTC(2026, 11, 21, 7, 30);
const rec = (o = {}) => ({
  id: "BTC-15m-1", symbol: "BTC", tf: "15m", dir: "SHORT", entry: 45000, sl: 45300, tp1: 44700, tp2: 44400, tp3: 44100, risk: 300, riskPct: 0.67, rr: [1, 2, 3], atr: 150,
  candleCloseTime: SIG_CLOSE - 1, time: SIG_CLOSE + 16_000, validUntil: SIG_CLOSE + 16_000 + VALIDITY_MS["15m"],
  analysis: { e50: 45100.1, e200: 45900.2, rsi: 30.04, macd: { line: -222.28, signal: -187.65 }, volume: 10, avgVol: 5 }, reasons: ["RSI 14: 30.0"], hits: [false, false, false], stop: 45300, status: "OPEN", r: null, ...o,
});
const latest = (o = {}) => ({ state: "BEKLE", analysis: { close: 45200, e50: 45050.5, e200: 45800.6, rsi: 55.83, macd: { line: -48.86, signal: -110.05, hist: 61.19 }, atr: 160, candleCloseTime: NOW_CLOSE - 1, ...o } });

test("open BTC / ETH cards keep the signal-moment values and show the current ones apart, each with its candle close time", () => {
  for (const [symbol, tf] of [["BTC", "15m"], ["BTC", "1h"], ["ETH", "15m"], ["ETH", "1h"]]) {
    const r = rec({ symbol, tf });
    const l = latest();
    const before = JSON.stringify([r, l]);
    const c = cardIndicators(symbol, tf, l, r, { date: iso, now: NOW_CLOSE + 60_000 });
    assert.ok(c.signal.includes("SİNYAL ANI") && c.signal.includes(iso(SIG_CLOSE)) && !c.signal.includes(iso(NOW_CLOSE)));
    for (const v of ["30.0", "45,100.1", "45,900.2", "-222.3", "-187.7", "-34.63"]) assert.ok(c.signal.includes(v), `signal ${v}`);
    assert.ok(c.current.includes("GÜNCEL") && c.current.includes(iso(NOW_CLOSE)) && !c.current.includes(iso(SIG_CLOSE)));
    for (const v of ["55.8", "45,050.5", "45,800.6", "-48.86", "-110.0", "+61.19"]) assert.ok(c.current.includes(v), `current ${v}`);
    for (const b of [c.signal, c.current]) assert.match(b, /<span class="tag neutral">FUTURES<\/span>/);
    assert.ok(c.reasonsTitle.includes(iso(SIG_CLOSE)));
    assert.ok(!/NaN|undefined/.test(c.signal + c.current));
    assert.equal(JSON.stringify([r, l]), before, "display never changes the data");
  }
});

test("cards: BEKLE shows only current values; missing, same-candle and out-of-date data are said plainly", () => {
  const o = { date: iso, now: NOW_CLOSE + 60_000 };
  const w = cardIndicators("BTC", "15m", latest(), null, o);
  assert.equal(w.signal + w.reasonsTitle, "");
  assert.match(w.current, /RSI 14/);
  assert.match(cardIndicators("BTC", "15m", latest(), rec({ candleCloseTime: NOW_CLOSE - 1 }), o).current, /sinyal mumundan sonra kapanan mum yok/);
  assert.match(cardIndicators("BTC", "15m", latest(), rec(), { ...o, now: NOW_CLOSE + 3600_000 }).current, /güncel değil/);
  assert.match(cardIndicators("BTC", "15m", null, rec(), o).current, /alınamadı/);
  assert.match(cardIndicators("BTC", "15m", latest(), rec({ analysis: undefined }), o).signal, /saklanmamış/);
  assert.equal(cardIndicators("BTC", "15m", { state: "VERI_YOK" }, null, o).current, "");
});

test("MACD: line, signal line and histogram in one notation; the histogram is the engine's", () => {
  const values = Array.from({ length: 300 }, (_, i) => 100 + Math.sin(i / 9) * 5 + i * 0.02);
  const m = macd(values);
  assert.equal(macdView({ line: m.line, signal: m.signal }).hist, m.hist, "record without a stored histogram");
  assert.equal(macdView(m).hist, m.hist);
  assert.equal(macdHtml({ line: -52.216, signal: -34.964, hist: -17.252 }), 'çizgi <span class="red">-52.22</span> · sinyal -34.96 · histogram <span class="red">-17.25</span>');
  assert.equal(macdHtml(null), "—");
  assert.equal(macdHtml({ line: NaN, signal: 1 }), "—");
  assert.match(indicatorCell("BTC", latest().analysis), /MACD çizgi .*sinyal .*histogram/);
  // The spot table uses the shared formatter; the chart section has its own copy with the same output.
  assert.match(html, /row\("MACD 12\/26\/9",x=>macdHtml\(x\.macd\)/);
  const fn = html.slice(html.indexOf("function caiMacd("), html.indexOf("function caiStatsLine("));
  const caiMacd = new Function(`${fn}\nreturn caiMacd;`)();
  for (const x of [m, { line: -1.2928, signal: -1.2644, hist: -0.02839 }, { line: 2, signal: 1 }, null]) assert.equal(caiMacd(x), macdHtml(x).split(" · ").join("<br>"));
});

test("history: gross, commission, slippage and net R come from the existing cost functions", () => {
  const closed = [
    rec({ status: "SL", r: -1, exit: 45300, pnlPct: -0.67, closedAt: NOW_CLOSE }),
    rec({ id: "b", symbol: "XRP", entry: 0.7874, sl: 0.7642, tp1: 0.8106, tp2: 0.8338, tp3: 0.857, risk: 0.0232, dir: "LONG", status: "EXPIRED", r: 0.03, exit: 0.7881, pnlPct: 0.09, closedAt: NOW_CLOSE }),
  ];
  for (const x of closed) {
    const p = resultParts(x);
    const off = costBreakdown(x).official;
    assert.deepEqual([p.gross, p.fee, p.slip, p.net], [x.r, off.feeR, off.slipR, netR(x)]);
    assert.ok(Math.abs(p.gross - p.fee - p.slip - p.net) < 2e-4);
    assert.ok(Math.abs(p.fee + p.slip - costR(x)) < 2e-4);
  }
  assert.equal(resultParts(rec()).net, null, "an open signal has no result");
  const out = historyHtml(closed, {}, { dateTR: iso });
  assert.match(out, /-1\.00R<\/td><td class="num red">−0\.15R<\/td><td class="num red">−0\.06R<\/td><td class="num col-net red"><b>-1\.21R<\/b>/);
  // gross win that is a net loss
  assert.match(out, /green">\+0\.03R<\/td>.*<td class="num col-net red"><b>-0\.02R<\/b>/);
  const head = html.slice(html.lastIndexOf("<thead>", html.indexOf('<tbody id="futRows">')), html.indexOf('<tbody id="futRows">'));
  const heads = [...head.matchAll(/<th(?:\s[^>]*)?>(.*?)<\/th>/g)].map((x) => x[1]);
  assert.deepEqual(heads.slice(0, 9), ["Sinyal zamanı", "Piyasa", "TF", "Yön", "BRÜT R", "Komisyon", "Kayma", "NET R", "Sonuç"], "results come before the price columns");
  // Every cell stands under its own header.
  const cells = [...out.split("</tr>")[0].matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((x) => x[1].replace(/<[^>]+>/g, "").trim());
  const byHead = Object.fromEntries(heads.map((h, i) => [h, cells[i]]));
  assert.deepEqual([byHead["BRÜT R"], byHead.Komisyon, byHead.Kayma, byHead["NET R"], byHead["Sonuç"], byHead["Giriş"], byHead.Stop, byHead["Çıkış"], byHead["Fiyat % (brüt)"]], ["-1.00R", "−0.15R", "−0.06R", "-1.21R", "STOP", "45,000.00", "45,300.00", "45,300.00", "-0.67"]);
  for (const r of out.split("</tr>").slice(0, -1)) assert.equal((r.match(/<td/g) || []).length, heads.length);
  assert.match(historyHtml([], {}), new RegExp(`colspan="${heads.length}"`));
  assert.ok(html.includes(`komisyon (%${String(FUTURES_COSTS.feePct).replace(".", ",")} × 2) − kayma (%${String(FUTURES_COSTS.slippagePct).replace(".", ",")} × 2)`), "note states the engine's cost rates");
});

test("labels: SPOT and FUTURES sections, gross and net results; the data sources are unchanged", () => {
  assert.match(html, /<span class="tag neutral">FUTURES · USDⓈ-M PERPETUAL<\/span>/);
  assert.match(html, /<th><span class="tag neutral">SPOT<\/span> Gösterge<\/th>/);
  assert.match(html, /<span class="tag neutral">SPOT<\/span> Mum kapanışı/);
  assert.match(html, /row\("Mum kapanışı",x=>dateTR\(x\.candleCloseTime\+1\)\)/);
  for (const t of ["Başarı oranı (brüt)", "Toplam R (brüt)", "Ortalama NET R", "NET başarı oranı", "ORTALAMA BRÜT R", "Ort. BRÜT R", "Ort. net R"]) assert.ok(html.includes(t), t);
  assert.ok(html.includes("/api/v3/klines?symbol=${symbol}USDT&interval=${tf}&limit=${KLINE_LIMIT}"), "spot table still reads spot candles");
  assert.ok(html.includes("fetchFuturesView(fetch)"));
});

test("display only: the new module has no network, storage, trading or messaging code, and the server never imports it", () => {
  const m = src("public/js/indicator-view.js");
  assert.deepEqual([...m.matchAll(/from "([^"]+)"/g)].map((x) => x[1]).sort(), ["./futures.js", "./signal-center.js", "./time.js"]);
  assert.ok(!/fetch\(|XMLHttpRequest|WebSocket|localStorage|getStore|getDatabase|\/order|withdraw|sendMessage/i.test(m));
  for (const f of ["netlify/lib/futures.mts", "netlify/lib/telegram-bot.mts", "netlify/lib/signal-card.mts", "netlify/functions/futures.mts", "public/js/engine.js", "public/js/futures.js"]) assert.ok(!/indicator-view/.test(src(f)), f);
});

// ---------------------------------------------------------------------------
// The panel's own renderFutures, run on a stand-in page with the real modules: what each card and each box shows
// ---------------------------------------------------------------------------
function renderPanel(view) {
  const cut = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a)));
  const code = cut("const STAT_TITLE=", "\nasync function ") + "\n" + cut("const rTxt=", "// Each failure kind gets its own message");
  const page = {};
  const $ = (id) => (page[id] ??= { innerHTML: "", textContent: "", className: "", value: "" });
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const names = { ...futures, ...quality, $, esc, marketTitle, costWarningHtml, cardIndicators, dateTR: iso, renderPerf: () => "", renderFutHistory: () => {}, macdHtml, historyHtml };
  new Function(...Object.keys(names), `${code}\nreturn renderFutures;`)(...Object.values(names))(view);
  return page;
}
// Gross and net differ in every figure, and each period and market has its own values.
const results = [["BTC", "15m", 0.05], ["BTC", "15m", 0.1], ["ETH", "15m", 1], ["BTC", "1h", -1], ["ETH", "1h", 0.08], ["ETH", "1h", 2]].map(([symbol, tf, r], i) => rec({ id: `c${i}`, symbol, tf, r, status: r === -1 ? "SL" : "EXPIRED", exit: 45000, pnlPct: 0.1, closedAt: NOW_CLOSE + i }));
function panelView(o = {}) {
  const st = futures.futuresStats;
  const pick = (f) => st(results.filter(f));
  const keys = futures.FUTURES_SYMBOLS.flatMap((s) => ["15m", "1h"].map((tf) => [s, tf]));
  // Every market and timeframe has its own RSI, now and at the signal, so a value on the wrong card shows.
  const now = Object.fromEntries(keys.map(([s, tf], i) => [`${s}-${tf}`, latest({ rsi: 60.1 + i })]));
  const open = keys.map(([symbol, tf], i) => rec({ id: `o${i}`, symbol, tf, analysis: { ...rec().analysis, rsi: 20.2 + i } }));
  return {
    mode: "stored", lastRun: NOW_CLOSE, source: { name: "Binance Futures", ok: true }, latest: now, open, prices: {}, history: [],
    stats: { overall: st(results), byTf: { "15m": pick((r) => r.tf === "15m"), "1h": pick((r) => r.tf === "1h") }, bySymbolTf: Object.fromEntries(keys.map(([s, tf]) => [`${s}-${tf}`, pick((r) => r.symbol === s && r.tf === tf)])) },
    report: futures.performanceReport(results), calibration: quality.calibrationTable(results), perf: panelPerformance(results), audit: futures.auditFutures([]), ...o,
  };
}
const cardsOf = (h) => h.split('<div class="card">').slice(1);
const block = (card, kind) => card.split(`data-ind="${kind}"`)[1]?.split("</table>")[0] ?? "";

test("panel cards: each open signal shows its own signal-moment block and its own current block, in that order", () => {
  const view = panelView();
  const page = renderPanel(view);
  for (const tf of ["15m", "1h"]) {
    const cards = cardsOf(page[`fut-${tf}`].innerHTML);
    assert.equal(cards.length, futures.FUTURES_SYMBOLS.length);
    futures.FUTURES_SYMBOLS.forEach((s, i) => {
      const c = cards[i];
      const o = view.open.find((x) => x.symbol === s && x.tf === tf);
      assert.ok(c.includes(marketTitle(s).replace("&", "&amp;")) && c.includes("AKTİF"), `${s} ${tf}`);
      assert.equal((c.match(/data-ind="signal"/g) ?? []).length, 1, `${s} ${tf}: signal block`);
      assert.equal((c.match(/data-ind="current"/g) ?? []).length, 1, `${s} ${tf}: current block`);
      assert.ok(c.indexOf('data-ind="signal"') < c.indexOf('data-ind="current"'));
      assert.ok(block(c, "signal").includes(`>${o.analysis.rsi.toFixed(1)}<`) && block(c, "signal").includes(iso(SIG_CLOSE)), `${s} ${tf}: stored RSI and candle`);
      assert.ok(block(c, "current").includes(`>${view.latest[`${s}-${tf}`].analysis.rsi.toFixed(1)}<`) && block(c, "current").includes(iso(NOW_CLOSE)), `${s} ${tf}: current RSI and candle`);
      assert.ok(c.includes("Sinyal gerekçesi"));
    });
  }
});

test("panel cards: a new, not yet stored signal has both blocks; a BEKLE card only the current one", () => {
  const view = panelView({ open: [] });
  view.latest["BTC-15m"] = { ...view.latest["BTC-15m"], state: "SIGNAL", signal: rec({ analysis: { ...rec().analysis, rsi: 33.3 } }) };
  const cards = cardsOf(renderPanel(view)["fut-15m"].innerHTML);
  const btc = cards[futures.FUTURES_SYMBOLS.indexOf("BTC")];
  const eth = cards[futures.FUTURES_SYMBOLS.indexOf("ETH")];
  assert.ok(block(btc, "signal").includes(">33.3<") && block(btc, "current").includes(iso(NOW_CLOSE)));
  assert.ok(eth.includes("BEKLE") && !eth.includes('data-ind="signal"') && block(eth, "current").includes("RSI 14"));
});

test("statistics boxes: gross and net values stand in the box with their own title, per period", () => {
  const view = panelView();
  const boxes = renderPanel(view).futStats.innerHTML.split('<div class="stats">').slice(1).map((p) => Object.fromEntries([...p.matchAll(/<div class="stat"><small>(.*?)<\/small><b class="(.*?)">(.*?)<\/b><\/div>/gs)].map((m) => [m[1], [m[3].replace(/ ?<small>.*/s, ""), m[2]]])));
  assert.equal(boxes.length, 3);
  const R = (v) => `${v > 0 ? "+" : ""}${v.toFixed(2)}R`;
  const cls = (v) => (v > 0 ? "green" : v < 0 ? "red" : "");
  [results, results.filter((r) => r.tf === "15m"), results.filter((r) => r.tf === "1h")].forEach((list, i) => {
    const mean = (f) => list.reduce((a, r) => a + f(r), 0) / list.length;
    const rate = (f) => `%${(mean((r) => (f(r) > 0 ? 1 : 0)) * 100).toFixed(0)}`;
    const gross = (r) => r.r;
    const b = boxes[i];
    assert.deepEqual(b["ORTALAMA BRÜT R"], [R(mean(gross)), cls(mean(gross))]);
    assert.deepEqual(b["Ortalama NET R"], [R(mean(netR)), cls(mean(netR))]);
    assert.equal(b["Toplam net R"][0], R(mean(netR) * list.length));
    assert.equal(b["Toplam R (brüt)"][0], R(mean(gross) * list.length));
    assert.equal(b["Başarı oranı (brüt)"][0], rate(gross));
    assert.equal(b["NET başarı oranı"][0], rate(netR));
    assert.notEqual(b["ORTALAMA BRÜT R"][0], b["Ortalama NET R"][0]);
    assert.notEqual(b["Başarı oranı (brüt)"][0], b["NET başarı oranı"][0]);
    assert.ok(!("Ortalama R" in b), "no R average without BRÜT or NET in its title");
  });
  assert.ok(!("Ortalama NET R" in Object.fromEntries([...renderPanel(panelView({ perf: undefined })).futStats.innerHTML.matchAll(/<small>(.*?)<\/small>/g)].map((m) => [m[1], 1]))), "no net data, no net box");
});

test("history on phones: BRÜT R and NET R are pinned at the right edge", () => {
  const css = html.slice(html.indexOf("@media(max-width:700px){\nmain{"), html.indexOf("/* Sign-in gate"));
  assert.match(css, /\.col-gross,\.col-net\{position:sticky;[^}]*background:#111c16;[^}]*width:58px;min-width:58px\}/);
  assert.match(css, /\.col-net\{right:0\}/);
  assert.match(css, /\.col-gross\{right:58px;/);
  assert.match(html, /<th class="num col-gross">BRÜT R<\/th>/);
  assert.match(html, /<th class="num col-net">NET R<\/th>/);
  const row = historyHtml([results[0]]);
  assert.match(row, /<td class="num col-gross green">\+0\.05R<\/td>/);
  assert.match(row, /<td class="num col-net red"><b>-0\.16R<\/b><\/td>/);
});

test("MACD numbers: never scientific notation, small values keep 4 significant digits, large ones their decimals", () => {
  for (const [x, text] of [[4e-7, "0.0000004000"], [-1.2341e-9, "-0.000000001234"], [0.0000012, "0.000001200"], [-0.02839, "-0.02839"], [61.19, "61.19"], [-222.28, "-222.3"], [999.94, "999.9"], [1234.56, "1,234.6"], [12345.6, "12,345.6"], [-1234567.89, "-1,234,567.9"], [0, "0.000"], [3e-17, "0.000"], [NaN, "—"]]) assert.equal(macdNum(x), text);
  assert.equal(macdNum(8e-7, true), "+0.0000008000");
  assert.equal(macdNum(3e-17, true), "0.000");
  const fn = html.slice(html.indexOf("function caiMacd("), html.indexOf("function caiStatsLine("));
  const caiMacd = new Function(`${fn}\nreturn caiMacd;`)();
  for (let e = -16; e <= 8; e++) for (const k of [1, -1, 9.99996, -4.4445]) {
    const m = { line: k * 10 ** e, signal: 0.3 * 10 ** e };
    const t = macdHtml(m);
    assert.ok(!/\de[-+]?\d|NaN|undefined/.test(t), t);
    assert.equal(caiMacd(m), t.split(" · ").join("<br>"), `chart section shows the same text for 1e${e}`);
    if (Math.abs(m.line) >= 1e-12) assert.ok(Math.abs(Number(macdNum(m.line).replaceAll(",", "")) / m.line - 1) <= 5.1e-4, `precision kept for ${m.line}`);
  }
});
