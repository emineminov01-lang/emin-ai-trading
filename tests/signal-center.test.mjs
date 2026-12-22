// AI SİNYAL MERKEZİ and futures signal history (display only).
// The panel must show the server's futures signal engine (the one Telegram uses), all 8 markets, 15m and 1h,
// LONG / SHORT / BEKLE, the levels and R/R, signal and validity times, an improved history and a
// "profitability not proven" notice. The protected parts (Telegram policy, Bitvavo read-only, trading and
// withdrawals off, Candidate V1 and KM3 V3 isolation) must stay as they are.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { FUTURES_SYMBOLS, VALIDITY_MS, realRiskReward, fmtRR } from "../public/js/futures.js";
import { signalCenterRows, signalCenterHtml, historyRows, historyHtml, notProvenHtml, rrValues } from "../public/js/signal-center.js";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const T0 = Date.UTC(2026, 11, 12, 15, 45);
const TFS = ["15m", "1h"];
const MARKETS = ["BTC", "ETH", "XRP", "SOL", "XAU", "XAG", "QQQ", "SPY"];

const sig = (over = {}) => {
  const tf = over.tf ?? "15m";
  return { id: `${over.symbol ?? "BTC"}-${tf}-1`, symbol: "BTC", tf, dir: "LONG", entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2, riskPct: 2, rr: [1, 2, 3], time: T0, validUntil: T0 + VALIDITY_MS[tf], ...over };
};
const wait = (symbol, tf, reasons = ["RSI 72: aşırı alım (≥70)"]) => ({ symbol, tf, checkedAt: T0, state: "BEKLE", reasons, analysis: { close: 100, rsi: 72, atr: 1, candleCloseTime: T0 - 1 } });
const view = (over = {}) => ({ mode: "stored", lastRun: T0, latest: {}, open: [], history: [], report: null, ...over });

test("all 8 markets (4 crypto + 4 TradFi) are listed for both 15m and 1h", () => {
  assert.deepEqual([...FUTURES_SYMBOLS].sort(), [...MARKETS].sort());
  for (const tf of TFS) {
    const rows = signalCenterRows(view(), tf);
    assert.deepEqual(rows.map((r) => r.symbol), FUTURES_SYMBOLS);
    assert.ok(rows.every((r) => r.tf === tf && r.state === "BEKLE" && r.kind === "missing"));
    const html = signalCenterHtml(view(), tf, { now: T0 });
    for (const s of ["BTC", "ETH", "XRP", "SOL", "ALTIN \\(XAU\\)", "GÜMÜŞ \\(XAG\\)", "NASDAQ 100 \\(QQQ\\)", "S&amp;P 500 \\(SPY\\)"]) assert.match(html, new RegExp(s), `${tf}: ${s} missing`);
  }
});

test("LONG, SHORT, BEKLE, VERI_YOK and an active (open) signal are shown correctly per market and timeframe", () => {
  for (const tf of TFS) {
    const latest = {
      [`BTC-${tf}`]: { symbol: "BTC", tf, checkedAt: T0, state: "SIGNAL", signal: sig({ tf }) },
      [`ETH-${tf}`]: { symbol: "ETH", tf, checkedAt: T0, state: "SIGNAL", signal: sig({ symbol: "ETH", tf, dir: "SHORT", entry: 100, sl: 102, tp1: 98, tp2: 96, tp3: 94 }) },
      [`XRP-${tf}`]: wait("XRP", tf),
      [`SOL-${tf}`]: { symbol: "SOL", tf, checkedAt: T0, state: "VERI_YOK", reasons: ["Mum verisi eski"] },
      [`XAU-${tf}`]: wait("XAU", tf),
    };
    const open = [{ ...sig({ symbol: "QQQ", tf, dir: "SHORT", entry: 500, sl: 505, tp1: 495, tp2: 490, tp3: 485 }), status: "OPEN", stop: 500, hits: [true, false, false] }];
    const rows = Object.fromEntries(signalCenterRows(view({ latest, open }), tf).map((r) => [r.symbol, r]));
    assert.equal(rows.BTC.state, "LONG");
    assert.equal(rows.ETH.state, "SHORT");
    assert.equal(rows.XRP.state, "BEKLE");
    assert.deepEqual([rows.SOL.state, rows.SOL.kind], ["BEKLE", "nodata"]);
    assert.deepEqual([rows.QQQ.state, rows.QQQ.active, rows.QQQ.stop], ["SHORT", true, 500]);
    assert.deepEqual([rows.XAG.state, rows.XAG.kind], ["BEKLE", "missing"]);
    // The other timeframe is never mixed in.
    const other = tf === "15m" ? "1h" : "15m";
    assert.ok(signalCenterRows(view({ latest, open }), other).every((r) => r.state === "BEKLE"));
    const html = signalCenterHtml(view({ latest, open }), tf, { now: T0 });
    assert.match(html, /tag buy">LONG/);
    assert.match(html, /tag sell">SHORT<\/span> <small>AKTİF/);
    assert.match(html, /Mum verisi eski/);
    assert.match(html, /LONG 1<\/span> · <span class="red">SHORT 2<\/span> · BEKLE 5/);
  }
});

test("a SIGNAL without complete levels is never shown as a trade", () => {
  const latest = { "BTC-15m": { state: "SIGNAL", checkedAt: T0, signal: sig({ tp3: undefined }) }, "ETH-15m": { state: "SIGNAL", checkedAt: T0, signal: sig({ symbol: "ETH", entry: NaN }) } };
  const rows = signalCenterRows(view({ latest }), "15m");
  assert.deepEqual([rows[0].state, rows[1].state], ["BEKLE", "BEKLE"]);
  assert.ok(!/NaN|undefined/.test(signalCenterHtml(view({ latest }), "15m", { now: T0 })));
});

test("entry, Stop Loss, TP1 / TP2 / TP3, net R/R, signal time and validity are shown", () => {
  const s = sig({ tf: "1h" });
  const html = signalCenterHtml(view({ latest: { "BTC-1h": { state: "SIGNAL", checkedAt: T0, signal: s } } }), "1h", { now: T0, dateTR: (t) => new Date(t).toISOString() });
  for (const v of ["100.00", "98.00", "102.00", "104.00", "106.00"]) assert.match(html, new RegExp(v.replace(".", "\\.")));
  const net = realRiskReward(s).net;
  assert.ok(net.every(Number.isFinite));
  assert.match(html, new RegExp(net.map(fmtRR).join(" / ").replace(/\./g, "\\.")));
  assert.match(html, new RegExp(new Date(s.time).toISOString()));
  assert.match(html, new RegExp(`24 saat · ${new Date(s.validUntil).toISOString()}'e kadar`));
  assert.match(html, /R\/R net \(TP1 \/ TP2 \/ TP3\)/);
  assert.equal(rrValues({}), null);
  assert.deepEqual(rrValues({ rr: [1, 2, 3] }), { kind: "brüt", values: [1, 2, 3] });
});

test("an open signal past its validity is marked as such; the moved stop is shown with the initial stop", () => {
  const open = [{ ...sig(), status: "OPEN", stop: 100, hits: [true, false, false] }];
  const html = signalCenterHtml(view({ open }), "15m", { now: T0 + VALIDITY_MS["15m"] + 60_000 });
  assert.match(html, /süre doldu, takip güncelleniyor/);
  assert.match(html, /100\.00 <small>\(ilk 98\.00\)<\/small>/);
  assert.match(html, /102\.00 <span class="hit">✓<\/span>/);
});

test("'Kârlılık kanıtlanmadı' is always shown, also when results so far are positive", () => {
  for (const report of [null, { overall: { netClosed: 0 } }, { overall: { netClosed: 60, avgNetR: -0.21, sumNetR: -12.6 } }, { overall: { netClosed: 120, avgNetR: 0.4, sumNetR: 48 } }]) {
    const n = notProvenHtml(report);
    assert.match(n, /Kârlılık kanıtlanmadı/);
    assert.match(n, /Otomatik işlem ve para çekme kapalıdır/);
    assert.ok(!/kanıtlandı|garanti ediyor|kârlı bir sistem/i.test(n.replace("kanıtlanmadı", "")));
    assert.match(signalCenterHtml(view({ report }), "15m", { now: T0 }), /Kârlılık kanıtlanmadı/);
  }
  assert.match(notProvenHtml({ overall: { netClosed: 60, avgNetR: -0.21, sumNetR: -12.6 } }), /60 kapanan sinyal · ortalama net <span class="red">-0\.21R/);
});

test("no service, no data: clear message instead of signals; reasons are escaped", () => {
  assert.match(signalCenterHtml(null, "15m"), /ulaşılamadı\. Sinyal gösterilmiyor/);
  const html = signalCenterHtml(view({ latest: { "BTC-15m": wait("BTC", "15m", ["<img src=x onerror=alert(1)>"]) } }), "15m", { now: T0 });
  assert.ok(!html.includes("<img src=x"));
  assert.match(html, /&lt;img src=x/);
});

test("history: filter by market and timeframe; R/R, validity end, close time, exit, TP hits and result are shown", () => {
  const h = [
    { ...sig(), status: "TP3", hits: [true, true, true], exit: 106, closedAt: T0 + 3600_000, r: 2, pnlPct: 4 },
    { ...sig({ symbol: "XAU", tf: "1h", dir: "SHORT", entry: 2000, sl: 2010, tp1: 1990, tp2: 1980, tp3: 1970 }), status: "SL", hits: [false, false, false], exit: 2010, closedAt: T0 + 7200_000, r: -1, pnlPct: -0.5 },
    { ...sig({ symbol: "BTC", tf: "1h" }), status: "EXPIRED", hits: [false, false, false], exit: 100.5, closedAt: T0 + VALIDITY_MS["1h"], r: 0.25, pnlPct: 0.5 },
  ];
  assert.equal(historyRows(h).length, 3);
  assert.equal(historyRows(h, { symbol: "BTC" }).length, 2);
  assert.equal(historyRows(h, { tf: "1h" }).length, 2);
  assert.deepEqual(historyRows(h, { symbol: "XAU", tf: "1h" }).map((r) => r.status), ["SL"]);
  assert.equal(historyRows(h, { symbol: "XAU", tf: "15m" }).length, 0);
  const d = (t) => new Date(t).toISOString();
  const html = historyHtml(h, {}, { dateTR: d });
  assert.equal((html.match(/<tr>/g) || []).length, 3);
  for (const x of ["TP3 TAMAMLANDI", "STOP", "SÜRE DOLDU", "ALTIN (XAU)", d(T0 + 3600_000), d(h[0].validUntil), "106.00", "2,010.00", "+2.00R", "-1.00R"]) assert.ok(html.includes(x), `missing ${x}`);
  assert.match(html, /106\.00 <span class="hit">✓<\/span>/);
  assert.ok(html.includes(realRiskReward(h[0]).net.map(fmtRR).join(" / ")));
  assert.ok(!/NaN|undefined/.test(html));
  assert.match(historyHtml([], {}), /Henüz kapanmış sinyal yok/);
  assert.match(historyHtml(h, { symbol: "SPY" }), /Bu filtreye uyan kapanmış sinyal yok/);
});

// ---------------------------------------------------------------------------
// Panel wiring (index.html)
// ---------------------------------------------------------------------------

test("panel: AI SİNYAL MERKEZİ reads the futures engine, never a browser-side spot calculation", () => {
  const html = src("public/index.html");
  const fn = html.slice(html.indexOf("function renderSignals(){"), html.indexOf("function renderFutHistory(){"));
  assert.ok(fn.length > 0);
  assert.match(fn, /signalCenterHtml\(futView/);
  assert.ok(!/analysis\[/.test(fn), "signal center must not use the browser spot analysis");
  assert.ok(!html.includes("function signalCard("), "old browser-side signal cards are removed");
  assert.match(html, /import \{ signalCenterHtml, historyHtml, historyRows, costWarningHtml \} from "\.\/js\/signal-center\.js";/);
  // Successful load stores and renders the server view; futures-load.test.mjs covers error paths.
  assert.match(html, /try\{futView=res\.data;renderFutures\(res\.data\);futOkAt=Date\.now\(\);futError=null\}/);
  assert.match(html, /futLoaded=true;[\s\S]*?renderSignals\(\);/);
  assert.match(html, /Sinyaller tarayıcıda hesaplanmaz/);
  // The timeframe selector still offers 15m and 1h.
  const sel = html.slice(html.indexOf('<select id="timeframe">'), html.indexOf("</select>", html.indexOf('<select id="timeframe">')));
  assert.match(sel, /value="15m"/);
  assert.match(sel, /value="1h"/);
});

test("panel: futures history has filters and the new columns; all records from the server are used", () => {
  const html = src("public/index.html");
  assert.match(html, /<select id="futHistSymbol">/);
  assert.match(html, /<select id="futHistTf">/);
  for (const th of ["R/R net", "Geçerlilik bitişi", "Kapanış", "Çıkış", "Sonuç"]) assert.ok(html.includes(`>${th}</th>`), th);
  assert.ok(!html.includes("(j.history||[]).slice(0,50)"), "history is no longer cut to 50 rows");
});

test("panel: spot performance is labelled as a separate log that is not sent to Telegram", () => {
  const html = src("public/index.html");
  assert.match(html, /SPOT SİNYAL PERFORMANSI — AYRI KAYIT/);
  assert.match(html, /Bu sinyaller Telegram'a gönderilmez/);
  assert.match(html, /Bu sonuçlar kârlılık kanıtı değildir/);
  assert.match(html, /Spot teknik yön <small>\(sinyal değildir; Telegram'a gitmez\)<\/small>/);
});

test("signal-center module is display only: no network, no storage, no trading code", () => {
  const m = src("public/js/signal-center.js");
  const imports = [...m.matchAll(/from "([^"]+)"/g)].map((x) => x[1]).sort();
  assert.deepEqual(imports, ["./futures.js", "./markets.js", "./time.js"]);
  assert.ok(!/fetch\(|XMLHttpRequest|WebSocket|localStorage|getStore|getDatabase|\/order|withdraw|sendMessage/i.test(m));
});

// ---------------------------------------------------------------------------
// Protected parts stay as they are
// ---------------------------------------------------------------------------

test("protected: Telegram push policy, Bitvavo read-only, trading and withdrawals off", async () => {
  const tg = src("netlify/lib/telegram-bot.mts");
  assert.match(tg, /export const PUSH_POLICY = Object\.freeze\(\{ newSignals: true, editUpdates: true, summaries: false, spotChanges: false, whales: false, systemStatus: false \}\);/);
  const bv = await import("../netlify/lib/bitvavo.mts");
  assert.equal(bv.TRADING_ENABLED, false);
  assert.equal(bv.WITHDRAWALS_ENABLED, false);
  assert.deepEqual([...bv.READ_ONLY_ENDPOINTS].sort(), ["/account", "/balance"]);
});

test("protected: Candidate V1 and KM3 V3 are not connected to the signal center", () => {
  const shadow = readdirSync(new URL("../netlify/shadow/", import.meta.url)).map((f) => src(`netlify/shadow/${f}`)).join("\n");
  const km3 = readdirSync(new URL("../research/km3/", import.meta.url)).filter((f) => f.endsWith(".mjs")).map((f) => src(`research/km3/${f}`)).join("\n");
  for (const code of [shadow, km3]) assert.ok(!code.includes("signal-center"));
  const m = src("public/js/signal-center.js") + src("public/index.html");
  assert.ok(!/research\/km3|netlify\/shadow|shadow\/report|\/api\/shadow/.test(src("public/js/signal-center.js")));
  assert.ok(!/research\/km3/.test(m));
});

// ---------------------------------------------------------------------------
// Panel binding: BTC / ETH / XRP / SOL, indicators, timeframe, last update, no stale signals
// ---------------------------------------------------------------------------

const CRYPTO = ["BTC", "ETH", "XRP", "SOL"];
const ana = (over = {}) => ({ close: 100, e50: 101, e200: 99, rsi: 58.4, macd: { line: 0.5, signal: 0.2 }, atr: 1, volume: 150, avgVol: 100, candleCloseTime: T0 - 1, ...over });

test("signal center: only BTC, ETH, XRP and SOL when asked; timeframe, indicators, costs and last update are shown", () => {
  for (const tf of TFS) {
    const latest = {
      [`BTC-${tf}`]: { symbol: "BTC", tf, checkedAt: T0, state: "SIGNAL", analysis: ana(), signal: sig({ tf, candleCloseTime: T0 - 1 }) },
      [`ETH-${tf}`]: { ...wait("ETH", tf), analysis: ana({ e50: 99, e200: 101, rsi: 41.2, macd: { line: -0.4, signal: -0.1 }, volume: 60 }) },
    };
    const html = signalCenterHtml(view({ latest }), tf, { now: T0, symbols: CRYPTO, dateTR: (t) => new Date(t).toISOString() });
    assert.deepEqual(signalCenterRows(view({ latest }), tf, CRYPTO, T0).map((r) => r.symbol), CRYPTO);
    for (const s of ["ALTIN", "GÜMÜŞ", "NASDAQ", "S&amp;P"]) assert.ok(!html.includes(s), `${s} must not be listed`);
    assert.match(html, /<th>Zaman dilimi<\/th>/);
    assert.match(html, /<th>Son güncelleme<\/th>/);
    assert.equal((html.match(new RegExp(`<td>${tf === "15m" ? "15 dk" : "1 saat"}</td>`, "g")) || []).length, 4);
    assert.match(html, /RSI 58\.4<br>EMA 50\/200 <span class="green">101\.00 &gt; 99\.00<\/span><br>MACD çizgi <span class="green">0\.5000<\/span> · sinyal 0\.2000 · histogram <span class="green">\+0\.3000<\/span><br>Hacim <span class="green">1\.50× ort\./);
    assert.match(html, /RSI 41\.2<br>EMA 50\/200 <span class="red">99\.00 &lt; 101\.00<\/span>.*Hacim <span class="muted">0\.60× ort\./s);
    const rr = realRiskReward(sig());
    assert.ok(html.includes(`brüt ${rr.gross.map(fmtRR).join(" / ")} · komisyon + kayma %${rr.costPct.toFixed(2)} = ${rr.costR.toFixed(2)}R`));
    assert.ok(html.includes(new Date(T0).toISOString()), "last update time");
    assert.ok(html.includes(`mum kapanışı ${new Date(T0).toISOString()}`));
    assert.ok(!/NaN|undefined/.test(html));
  }
});

test("signal center: closed, expired or out-of-date signals are shown as BEKLE, never as current LONG / SHORT", () => {
  const tf = "15m";
  const s = sig({ tf, candleCloseTime: T0 - 1 });
  const latest = { [`BTC-${tf}`]: { symbol: "BTC", tf, checkedAt: T0, state: "SIGNAL", analysis: ana(), signal: s } };
  // Already closed by the tracker (e.g. stop hit) → BEKLE with the reason.
  const closed = signalCenterRows(view({ latest, history: [{ ...s, status: "SL" }] }), tf, CRYPTO, T0)[0];
  assert.deepEqual([closed.state, closed.kind, closed.levels], ["BEKLE", "closed", null]);
  assert.match(closed.reasons[0], /kapandı \(STOP\)/);
  // Validity over → BEKLE.
  const exp = signalCenterRows(view({ latest }), tf, CRYPTO, s.validUntil + 1)[0];
  assert.deepEqual([exp.state, exp.kind], ["BEKLE", "expired"]);
  // Evaluation older than one timeframe + grace → BEKLE, marked as not current.
  const late = T0 + 15 * 60_000 + 15 * 60_000 + 1000;
  const old = signalCenterRows(view({ latest }), tf, CRYPTO, late)[0];
  assert.deepEqual([old.state, old.kind, old.stale], ["BEKLE", "stale", true]);
  const html = signalCenterHtml(view({ latest }), tf, { now: late, symbols: CRYPTO });
  assert.ok(!/tag buy">LONG/.test(html));
  assert.match(html, /güncel değil/);
  // Still current → LONG.
  assert.equal(signalCenterRows(view({ latest }), tf, CRYPTO, T0 + 60_000)[0].state, "LONG");
  // An open signal past its validity is no longer counted as active.
  const open = [{ ...s, status: "OPEN", stop: 98, hits: [false, false, false] }];
  const o = signalCenterRows(view({ open }), tf, CRYPTO, s.validUntil + 1)[0];
  assert.deepEqual([o.state, o.active, o.kind], ["BEKLE", false, "expired"]);
  assert.equal(signalCenterRows(view({ open }), tf, CRYPTO, T0)[0].state, "LONG");
  // No evaluation at all → BEKLE.
  assert.ok(signalCenterRows(view(), tf, CRYPTO, T0).every((r) => r.state === "BEKLE"));
});

test("panel: signal center shows BTC/ETH/XRP/SOL and refreshes from the server engine every minute", () => {
  const html = src("public/index.html");
  assert.match(html, /signalCenterHtml\(futView,\$\("timeframe"\)\.value,\{esc,dateTR,symbols:CRYPTO_FUTURES,stale:why\?\{message:why\}:null\}\)/);
  assert.match(html, /if\(can\("signals"\)\)setInterval\(loadFutures,60000\);/);
});
