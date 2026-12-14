// Dashboard times in Amsterdam time (CET / CEST) and the display-only "Maliyet riski yüksek" warning.
// Times: every panel time is Europe/Amsterdam with the right CET / CEST label (also across the daylight-saving
// changes), whatever the device's time zone; stored timestamps stay UTC; Telegram keeps Turkish time (TSİ).
// Cost warning: shown when the round-trip costs are at least 0.5R, with cost in R, net TP1 and net stop, in the
// AI Signal Center and the futures cards; signals, strategy and Telegram messages are unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { PANEL_TZ, amsParts, fmtDateTime, fmtFull, fmtTime, zoneAbbr, zoneLabel } from "../public/js/time.js";
import { FUTURES_SYMBOLS, VALIDITY_LABEL, VALIDITY_MS, fmtFut, newFuturesRecord, openR } from "../public/js/futures.js";
import { marketTitle } from "../public/js/markets.js";
import { COST_WARNING_R, costWarning, costWarningHtml, historyHtml, signalCenterHtml, signalCenterRows } from "../public/js/signal-center.js";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const U = (iso) => Date.parse(iso);

// ---------------------------------------------------------------------------
// Amsterdam time
// ---------------------------------------------------------------------------

test("winter (CET, UTC+1) and summer (CEST, UTC+2)", () => {
  assert.equal(PANEL_TZ, "Europe/Amsterdam");
  assert.equal(fmtDateTime(U("2026-12-12T16:30:00Z")), "12.12 17:30 CET");
  assert.equal(fmtDateTime(U("2026-07-01T12:00:00Z")), "01.07 14:00 CEST");
  assert.equal(fmtDateTime(U("2026-12-12T16:30:45Z"), { seconds: true }), "12.12 17:30:45 CET");
  assert.equal(fmtTime(U("2026-01-15T07:05:00Z")), "08:05 CET");
  assert.equal(fmtTime(U("2026-08-15T07:05:09Z"), { seconds: true }), "09:05:09 CEST");
  assert.equal(fmtFull(U("2026-12-31T23:30:00Z")), "2027-01-01 00:30 CET", "date rolls over in Amsterdam");
  assert.equal(zoneLabel(U("2026-12-12T12:00:00Z")), "Amsterdam saati (CET, UTC+1)");
  assert.equal(zoneLabel(U("2026-06-12T12:00:00Z")), "Amsterdam saati (CEST, UTC+2)");
  assert.equal(amsParts(U("2026-12-12T12:00:00Z")).offsetMin, 60);
  assert.equal(amsParts(U("2026-06-12T12:00:00Z")).offsetMin, 120);
});

test("daylight-saving changes: 29 Mar 2026 (02:00 CET → 03:00 CEST) and 25 Oct 2026 (03:00 CEST → 02:00 CET)", () => {
  // Spring forward at 01:00 UTC.
  assert.equal(fmtDateTime(U("2026-03-29T00:59:59Z"), { seconds: true }), "29.03 01:59:59 CET");
  assert.equal(fmtDateTime(U("2026-03-29T01:00:00Z"), { seconds: true }), "29.03 03:00:00 CEST");
  assert.equal(zoneAbbr(U("2026-03-29T00:59:59.999Z")), "CET");
  assert.equal(zoneAbbr(U("2026-03-29T01:00:00Z")), "CEST");
  // Fall back at 01:00 UTC: the hour 02:00–03:00 happens twice, told apart by the label.
  assert.equal(fmtDateTime(U("2026-10-25T00:30:00Z")), "25.10 02:30 CEST");
  assert.equal(fmtDateTime(U("2026-10-25T01:30:00Z")), "25.10 02:30 CET");
  assert.equal(zoneAbbr(U("2026-10-25T00:59:59.999Z")), "CEST");
  assert.equal(zoneAbbr(U("2026-10-25T01:00:00Z")), "CET");
  // 15m candles across the spring change: consecutive UTC closes, one Amsterdam hour skipped.
  const closes = [0, 1, 2, 3, 4, 5].map((i) => U("2026-03-29T00:30:00Z") + i * 15 * 60_000);
  assert.deepEqual(closes.map((t) => fmtTime(t)), ["01:30 CET", "01:45 CET", "03:00 CEST", "03:15 CEST", "03:30 CEST", "03:45 CEST"]);
  // Next years too (last Sunday of March / October).
  assert.equal(zoneAbbr(U("2027-03-28T00:59:00Z")), "CET");
  assert.equal(zoneAbbr(U("2027-03-28T01:00:00Z")), "CEST");
  assert.equal(zoneAbbr(U("2027-10-31T00:59:00Z")), "CEST");
  assert.equal(zoneAbbr(U("2027-10-31T01:00:00Z")), "CET");
});

test("the device time zone does not matter", () => {
  const code = `import("${new URL("../public/js/time.js", import.meta.url).href}").then(T=>console.log([T.fmtDateTime(${U("2026-12-12T16:30:00Z")}),T.fmtDateTime(${U("2026-07-01T12:00:00Z")}),T.fmtFull(${U("2026-10-25T01:30:00Z")})].join("|")))`;
  for (const tz of ["UTC", "America/New_York", "Asia/Tokyo", "Europe/Istanbul", "Australia/Sydney"]) {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, TZ: tz }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "12.12 17:30 CET|01.07 14:00 CEST|2026-10-25 02:30 CET", tz);
  }
});

test("missing or invalid timestamps show '—', never 'Invalid Date' or NaN", () => {
  for (const v of [undefined, null, NaN, "x", Infinity]) {
    for (const f of [fmtDateTime, fmtTime, fmtFull]) assert.equal(f(v), "—");
  }
  assert.equal(zoneLabel(NaN), "Amsterdam saati");
});

// The chart AI section of the panel keeps its own small copy (the tests evaluate that section on its own);
// it must give exactly the same output as js/time.js.
test("panel: chart AI time helpers (incl. the two diagnostic rows) equal js/time.js for every hour of 2026–2027", () => {
  const html = src("public/index.html");
  const from = html.indexOf("const caiAmsFmt=");
  const helpers = [
    html.slice(from, html.indexOf("\n", html.indexOf("const hmTR=", from))),
    html.slice(html.indexOf("const hmsTR="), html.indexOf("\n", html.indexOf("const hmsTR="))),
    html.slice(html.indexOf("const amsFullTR="), html.indexOf("\n", html.indexOf("const amsFullTR="))),
  ].join("\n");
  assert.ok(from > 0 && /timeZone:"Europe\/Amsterdam"/.test(helpers));
  const f = new Function(`${helpers}\nreturn { TZ_LABEL, dateSecTR, hmTR, hmsTR, amsFullTR };`)();
  for (let t = U("2026-01-01T00:00:00Z"); t < U("2028-01-01T00:00:00Z"); t += 3600_000 + 17_000) {
    assert.equal(f.dateSecTR(t), fmtDateTime(t, { seconds: true }));
    assert.equal(f.hmTR(t), fmtTime(t));
    assert.equal(f.hmsTR(t), fmtTime(t, { seconds: true }));
    assert.equal(f.amsFullTR(t), fmtFull(t));
  }
  assert.equal(f.TZ_LABEL, zoneLabel(Date.now()));
  for (const v of [NaN, null, undefined]) assert.equal(f.amsFullTR(v), "—");
});

test("panel: no time is formatted in the device zone or in UTC; the zone is labelled", () => {
  const html = src("public/index.html");
  const script = html.slice(html.indexOf('<script type="module">'));
  assert.ok(!/toLocaleTimeString|toLocaleDateString/.test(script), "no device-zone time formatting");
  assert.ok(!/toLocaleString\("tr-TR",\{(day|hour)/.test(script), "no device-zone date formatting");
  assert.ok(!/resolvedOptions\(\)\.timeZone|getTimezoneOffset/.test(script), "the device zone is never used");
  assert.ok(!/toISOString\(\)\.slice\(0,16\)\.replace\("T"," "\)\+" UTC"/.test(script), "no UTC display left");
  assert.match(script, /import \{ fmtDateTime, fmtTime \} from "\.\/js\/time\.js";/);
  assert.match(script, /const timeTR=t=>fmtTime\(t,\{seconds:true\}\);/);
  assert.match(script, /const dateTR=t=>fmtDateTime\(t\);/);
  assert.match(script, /"Son güncelleme: "\+timeTR\(Date\.now\(\)\)/);
  assert.match(html, /id="tzNote">Tüm saatler Amsterdam saatiyle gösterilir: kışın CET \(UTC\+1\), yazın CEST \(UTC\+2\)\. Telegram mesajları Türkiye saatini \(TSİ\) kullanır\./);
  assert.match(script, /saatler Amsterdam saatiyle \(CET\/CEST\) gösterilir; kayıtlar UTC olarak saklanır/);
});

test("AI Signal Center and history: Amsterdam times by default; the stored timestamps stay UTC milliseconds", () => {
  const T = U("2026-12-12T13:30:00Z");
  const rec = { ...newFuturesRecord({ id: "BTC-15m-1", symbol: "BTC", tf: "15m", dir: "LONG", entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2, riskPct: 2, rr: [1, 2, 3], time: T, validUntil: T + VALIDITY_MS["15m"] }) };
  const view = { mode: "stored", lastRun: T + 60_000, latest: {}, open: [rec], history: [], report: null };
  const before = JSON.stringify(view);
  const html = signalCenterHtml(view, "15m", { now: T });
  assert.ok(html.includes("12.12 14:30 CET"), "signal time");
  assert.ok(html.includes("12.12 18:30 CET'e kadar"), "validity");
  assert.ok(html.includes("son sunucu taraması 12.12 14:31 CET"));
  assert.match(html, /<th>Sinyal zamanı · geçerlilik \(Amsterdam\)<\/th>/);
  assert.equal(JSON.stringify(view), before, "nothing is converted or written back");
  assert.equal(signalCenterRows(view, "15m")[0].time, T);
  const closed = { ...rec, status: "SL", exit: 98, closedAt: U("2026-07-01T10:00:00Z"), r: -1, pnlPct: -2 };
  const h = historyHtml([closed]);
  assert.ok(h.includes("12.12 14:30 CET") && h.includes("01.07 12:00 CEST"));
  assert.ok(!/UTC|NaN|undefined|Invalid/.test(h));
});

test("Telegram keeps Turkish time (TSİ); its formatter does not use the panel module", async () => {
  const fmt = await import("../netlify/lib/telegram-format.mts");
  const { signalCard } = await import("../netlify/lib/signal-card.mts");
  assert.match(fmt.dateTR(U("2026-12-12T13:30:00Z")), /^12\D12 16:30$/);
  assert.match(fmt.dateTR(U("2026-07-01T13:30:00Z")), /^01\D07 16:30$/, "Türkiye has no summer time");
  const T = U("2026-12-12T13:30:00Z");
  const card = signalCard({ ...newFuturesRecord({ id: "BTC-15m-1797081300000", symbol: "BTC", tf: "15m", dir: "LONG", entry: 100, sl: 98, tp1: 102, tp2: 104, tp3: 106, risk: 2, riskPct: 2, rr: [1, 2, 3], time: T, validUntil: T + VALIDITY_MS["15m"] }) });
  assert.match(card, /🕒 12\.12 16:30 TSİ · geçerlilik 4 saat/);
  assert.ok(!/CET|CEST|Amsterdam/.test(card));
  for (const f of ["netlify/lib/telegram-format.mts", "netlify/lib/signal-card.mts", "netlify/lib/telegram-bot.mts", "netlify/lib/futures-format.mts"]) {
    const s = src(f);
    assert.ok(!/time\.js|Europe\/Amsterdam/.test(s), `${f} must not use the panel time module`);
  }
  assert.match(src("netlify/lib/telegram-format.mts"), /timeZone: "Europe\/Istanbul"/);
});

// ---------------------------------------------------------------------------
// "Maliyet riski yüksek" (display only)
// ---------------------------------------------------------------------------

// The real QQQ 15m LONG of 12 Dec 2026 13:45 UTC (Saturday, US market closed).
const QQQ = () => ({
  ...newFuturesRecord({ id: "QQQ-15m-1797082200000", symbol: "QQQ", tf: "15m", dir: "LONG", entry: 643.94, sl: 642.99, tp1: 644.89, tp2: 645.84, tp3: 646.79, risk: 0.95, riskPct: 0.1475, rr: [1, 2, 3], time: U("2026-12-12T13:45:28Z"), validUntil: U("2026-12-12T17:45:28Z") }),
  hits: [true, false, false],
  stop: 643.94,
});
const BTC = () => newFuturesRecord({ id: "BTC-15m-1797081300000", symbol: "BTC", tf: "15m", dir: "LONG", entry: 47870.9, sl: 47466.4, tp1: 48275.4, tp2: 48679.9, tp3: 49084.4, risk: 404.5, riskPct: 0.845, rr: [1, 2, 3], time: U("2026-12-12T13:30:26Z"), validUntil: U("2026-12-12T17:30:26Z") });

test("QQQ: costs 0.95R → 'Maliyet riski yüksek' with cost in R, net TP1 and net stop", () => {
  assert.equal(COST_WARNING_R, 0.5);
  assert.deepEqual(costWarning(QQQ()), { costR: 0.95, tp1Net: 0.03, stopNetR: -1.95, costPct: 0.14, riskPct: 0.148 });
  const h = costWarningHtml(QQQ());
  assert.match(h, /<b>Maliyet riski yüksek<\/b> · maliyet 0\.95R · TP1 net 1:0\.03 · stop net -1\.95R/);
  assert.match(h, /komisyon \+ kayma %0\.14, risk %0\.15; yalnızca bilgi, sinyal değiştirilmedi/);
  assert.equal(costWarning(BTC()), null, "normal crypto signal (costs ≈ 0.17R): no warning");
  assert.equal(costWarningHtml(BTC()), "");
});

test("threshold: exactly 0.5R warns, just below does not; incomplete levels never warn", () => {
  const lv = (risk) => newFuturesRecord({ id: "SPY-15m-1", symbol: "SPY", tf: "15m", dir: "SHORT", entry: 1000, sl: 1000 + risk, tp1: 1000 - risk, tp2: 1000 - 2 * risk, tp3: 1000 - 3 * risk, risk, rr: [1, 2, 3], time: 0, validUntil: 1 });
  assert.ok(costWarning(lv(2.8)), "1.4 / 2.8 = 0.50R");
  assert.equal(costWarning(lv(2.86)), null, "1.4 / 2.86 = 0.49R");
  assert.ok(costWarning(lv(1)), "1.40R");
  assert.equal(costWarning({ ...lv(1), tp3: undefined }), null);
  assert.equal(costWarning({ entry: 100 }), null);
  assert.equal(costWarning(null), null);
});

test("AI Signal Center: the warning is on the QQQ row only, never on BEKLE rows; values unchanged", () => {
  const q = QQQ();
  const b = BTC();
  const view = { mode: "stored", lastRun: q.time, latest: { "SPY-15m": { symbol: "SPY", tf: "15m", checkedAt: q.time, state: "BEKLE", reasons: ["RSI"] } }, open: [{ ...q, status: "OPEN" }, { ...b, status: "OPEN" }], history: [], report: null };
  const before = JSON.stringify(view);
  const html = signalCenterHtml(view, "15m", { now: q.time });
  const rows = html.split("<tr>").slice(2);
  const row = (name) => rows.find((r) => r.includes(name));
  assert.match(row("NASDAQ 100 (QQQ)"), /Maliyet riski yüksek<\/b> · maliyet 0\.95R · TP1 net 1:0\.03 · stop net -1\.95R/);
  assert.doesNotMatch(row("<td>BTC</td>"), /Maliyet riski/);
  assert.doesNotMatch(row("S&amp;P 500 (SPY)"), /Maliyet riski/);
  assert.equal((html.match(/Maliyet riski yüksek/g) ?? []).length, 1);
  assert.match(row("NASDAQ 100 (QQQ)"), /1:0\.03 \/ 1:0\.54 \/ 1:1\.05/, "R/R column unchanged");
  assert.match(row("NASDAQ 100 (QQQ)"), /tag buy">LONG<\/span> <small>AKTİF/);
  assert.equal(JSON.stringify(view), before);
  assert.ok(!/NaN|undefined/.test(html));
  // Same for a new (not yet tracked) signal.
  const sigView = { ...view, open: [], latest: { "QQQ-15m": { symbol: "QQQ", tf: "15m", checkedAt: q.time, state: "SIGNAL", signal: { ...q } } } };
  assert.match(signalCenterHtml(sigView, "15m", { now: q.time }), /Yeni sinyal<div class="note warn cost-warn"><b>Maliyet riski yüksek/);
});

// futCard from the panel, with its real helpers where they matter.
function futCardFn() {
  const html = src("public/index.html");
  const code = html.slice(html.indexOf("function futCard("), html.indexOf("\nfunction futStatsBlock("));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const rTxt = (r) => (Number.isFinite(r) ? (r > 0 ? "+" : "") + r.toFixed(2) + "R" : "—");
  const rCls = () => "";
  const futLevels = () => "<div>LEVELS</div>";
  const qualityBlock = () => "<div>QUALITY</div>";
  return new Function("esc", "marketTitle", "futLevels", "costWarningHtml", "qualityBlock", "openR", "rTxt", "rCls", "dateTR", "VALIDITY_LABEL", "fmtFut", `${code}\nreturn futCard;`)(
    esc, marketTitle, futLevels, costWarningHtml, qualityBlock, openR, rTxt, rCls, fmtDateTime, VALIDITY_LABEL, fmtFut,
  );
}

test("futures cards: the warning shows on active and new QQQ cards, below the levels; not on BTC or BEKLE cards", () => {
  const futCard = futCardFn();
  const q = QQQ();
  const active = futCard("QQQ", "15m", null, { ...q, status: "OPEN" }, 644.2, "stored");
  assert.match(active, /LEVELS<\/div>\n<div class="note warn cost-warn"><b>Maliyet riski yüksek<\/b> · maliyet 0\.95R · TP1 net 1:0\.03 · stop net -1\.95R/);
  assert.match(active, /Sinyal: 12\.12 14:45 CET/);
  const fresh = futCard("QQQ", "15m", { state: "SIGNAL", signal: q }, null, 644.2, "stored");
  assert.match(fresh, /Maliyet riski yüksek/);
  assert.doesNotMatch(futCard("BTC", "15m", null, { ...BTC(), status: "OPEN" }, 47900, "stored"), /Maliyet riski/);
  assert.doesNotMatch(futCard("SPY", "15m", { state: "BEKLE", reasons: ["RSI"], analysis: { close: 600, rsi: 50, atr: 1, candleCloseTime: q.time } }, null, 600, "stored"), /Maliyet riski/);
  const src2 = src("public/index.html");
  assert.equal((src2.match(/\$\{costWarningHtml\((open|x)\)\}/g) ?? []).length, 2);
});

test("display only: signal generation, strategy, Telegram messages and stored records are unchanged", async () => {
  const q = QQQ();
  const before = JSON.stringify(q);
  costWarningHtml(q);
  assert.equal(JSON.stringify(q), before, "the record is not changed");
  // The engine and Telegram code do not know the warning.
  for (const f of ["public/js/futures.js", "public/js/engine.js", "public/js/signal-quality.js", "netlify/lib/futures.mts", "netlify/lib/signal-card.mts", "netlify/lib/telegram-bot.mts", "netlify/lib/futures-format.mts"]) {
    assert.ok(!/Maliyet riski|costWarning/.test(src(f)), `${f} must not use the display warning`);
  }
  const { signalCard } = await import("../netlify/lib/signal-card.mts");
  const card = signalCard({ ...q, status: "OPEN" });
  assert.ok(!/Maliyet riski/.test(card), "Telegram card is unchanged");
  assert.match(card, /Risk\/Reward \(net\): 1:0\.03 · 1:0\.54 · 1:1\.05/);
  assert.deepEqual([...FUTURES_SYMBOLS].sort(), ["BTC", "ETH", "QQQ", "SOL", "SPY", "XAG", "XAU", "XRP"]);
  // signal-center stays display only.
  const m = src("public/js/signal-center.js");
  assert.ok(!/fetch\(|XMLHttpRequest|WebSocket|localStorage|getStore|getDatabase|\/order|withdraw|sendMessage/i.test(m));
});
