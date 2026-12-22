// AI SİNYAL MERKEZİ and the futures signal history: display only.
// Every value comes from the server's futures signal engine (GET /api/futures). This is the same engine whose
// new signals are sent to Telegram. Nothing is recalculated in the browser. No order is placed, and nothing is
// written anywhere.
import { FUTURES_COSTS, FUTURES_SYMBOLS, STATUS_LABEL, VALIDITY_LABEL, costR, fmtFut, fmtRR, netR, realRiskReward } from "./futures.js";
import { marketTitle } from "./markets.js";
import { fmtDateTime } from "./time.js";

const LEVEL_KEYS = ["entry", "sl", "tp1", "tp2", "tp3"];
const hasLevels = (x) => !!x && LEVEL_KEYS.every((k) => Number.isFinite(x[k]));
const defaultEsc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// Amsterdam time (CET / CEST), like the rest of the panel.
const defaultDate = (t) => fmtDateTime(t);
const rText = (r) => (Number.isFinite(r) ? (r > 0 ? "+" : "") + r.toFixed(2) + "R" : "—");
const rClass = (r) => (r > 0 ? "green" : r < 0 ? "red" : "");

// Net R/R per target after fees and slippage, falling back to the stored gross R/R.
export function rrValues(x) {
  const real = realRiskReward(x);
  if (real) return { kind: "net", values: real.net };
  if (Array.isArray(x?.rr) && x.rr.some(Number.isFinite)) return { kind: "brüt", values: x.rr };
  return null;
}

// "Maliyet riski yüksek": display only. Shown when the round-trip costs (fees + slippage) of a signal are at
// least half of its initial risk, i.e. costs ≥ 0.5R. Uses the same cost model as the net R/R; it never changes
// a signal, its levels, the strategy or Telegram.
export const COST_WARNING_R = 0.5;
export function costWarning(x) {
  const c = costR(x);
  const rr = realRiskReward(x);
  if (!Number.isFinite(c) || !rr || c < COST_WARNING_R) return null;
  return { costR: rr.costR, tp1Net: rr.net[0], stopNetR: rr.stopNetR, costPct: rr.costPct, riskPct: rr.riskPct };
}
export function costWarningHtml(x) {
  const w = costWarning(x);
  if (!w) return "";
  return `<div class="note warn cost-warn"><b>Maliyet riski yüksek</b> · maliyet ${w.costR.toFixed(2)}R · TP1 net ${fmtRR(w.tp1Net)} · stop net ${rText(w.stopNetR)} <small>(komisyon + kayma %${w.costPct.toFixed(2)}, risk %${w.riskPct.toFixed(2)}; yalnızca bilgi, sinyal değiştirilmedi)</small></div>`;
}

// The engine evaluates each newly closed candle (collector every 5 minutes). An evaluation whose candle closed more
// than one timeframe + this grace ago is out of date: it is never shown as a current LONG / SHORT.
export const STALE_GRACE_MS = 15 * 60_000;
const TIMEFRAMES = { "15m": 15 * 60_000, "1h": 60 * 60_000 }; // candle length (same as engine.js)
export function isStale(candleCloseTime, tf, now) {
  if (!Number.isFinite(now) || !Number.isFinite(candleCloseTime) || !TIMEFRAMES[tf]) return false;
  return now - candleCloseTime > TIMEFRAMES[tf] + STALE_GRACE_MS;
}

// One row per market for the chosen timeframe. Order of precedence: an active (open) signal, then the
// latest evaluation of the engine. Anything missing, incomplete, closed, expired or out of date is shown as
// BEKLE, never as a trade. `now` (optional) enables the time checks (expiry, out-of-date data).
// Every row also carries the engine's indicators of the latest closed candle (EMA 50/200, RSI, MACD, volume)
// and when that evaluation was made. Display only: nothing is recalculated.
export function signalCenterRows(view, tf, symbols = FUTURES_SYMBOLS, now = null) {
  const open = Array.isArray(view?.open) ? view.open : [];
  const history = Array.isArray(view?.history) ? view.history : [];
  const latestAll = view?.latest ?? {};
  const timed = Number.isFinite(now);
  return symbols.map((symbol) => {
    const latest = latestAll[`${symbol}-${tf}`];
    const checkedAt = latest?.checkedAt ?? null;
    const indicators = latest?.analysis ?? latest?.signal?.analysis ?? null;
    const candleCloseTime = latest?.analysis?.candleCloseTime ?? latest?.signal?.candleCloseTime ?? null;
    const stale = timed && isStale(candleCloseTime ?? checkedAt, tf, now);
    const base = { symbol, tf, title: marketTitle(symbol), checkedAt, candleCloseTime, indicators, stale };
    const wait = (kind, reasons, extra = {}) => ({ ...base, state: "BEKLE", kind, active: false, levels: null, reasons, ...extra });
    const rec = open.find((r) => r.symbol === symbol && r.tf === tf && (r.dir === "LONG" || r.dir === "SHORT"));
    if (rec && hasLevels(rec)) {
      const row = { ...base, state: rec.dir, kind: "open", active: true, levels: rec, stop: Number.isFinite(rec.stop) ? rec.stop : rec.sl, hits: rec.hits ?? [false, false, false], time: rec.time, validUntil: rec.validUntil, reasons: [] };
      // Past its validity: the collector closes it at market on its next run. Not a current signal any more.
      if (timed && Number.isFinite(rec.validUntil) && now > rec.validUntil) {
        return { ...row, state: "BEKLE", kind: "expired", active: false, expiredDir: rec.dir, reasons: [`Son ${rec.dir} sinyalinin süresi doldu; güncel sinyal yok`] };
      }
      return row;
    }
    if (!latest) return wait("missing", ["Henüz analiz edilmedi"]);
    if (latest.state === "VERI_YOK") return wait("nodata", latest.reasons?.length ? latest.reasons : ["Veri eksik veya eski"]);
    if (latest.state === "SIGNAL" && latest.signal && (latest.signal.dir === "LONG" || latest.signal.dir === "SHORT")) {
      const s = latest.signal;
      if (!hasLevels(s)) return wait("nodata", ["Sinyal seviyeleri eksik; sinyal gösterilmez"]);
      const closed = history.find((h) => h.id === s.id);
      if (closed) return wait("closed", [`Son ${s.dir} sinyali kapandı (${STATUS_LABEL[closed.status] ?? closed.status}); güncel sinyal yok`]);
      if (timed && Number.isFinite(s.validUntil) && now > s.validUntil) return wait("expired", [`Son ${s.dir} sinyalinin süresi doldu; güncel sinyal yok`]);
      if (stale) return wait("stale", ["Sinyal verisi güncel değil; eski sinyal gösterilmez"]);
      return { ...base, state: s.dir, kind: "signal", active: false, levels: s, stop: s.sl, hits: [false, false, false], time: s.time, validUntil: s.validUntil, reasons: [] };
    }
    return wait("wait", latest.reasons ?? []);
  });
}

// "Profitability not proven" notice. Always shown, whatever the results so far.
export function notProvenHtml(report) {
  const o = report?.overall;
  const head = "<b>Kârlılık kanıtlanmadı.</b> Bu sinyaller yalnızca analiz amaçlıdır; yatırım tavsiyesi değildir. Otomatik işlem ve para çekme kapalıdır, emir gönderilmez.";
  if (!o || !o.netClosed) return `<div class="note warn">${head} Henüz kapanmış sinyal yok.</div>`;
  return `<div class="note warn">${head} Şu ana kadar ${o.netClosed} kapanan sinyal · ortalama net <span class="${rClass(o.avgNetR)}">${rText(o.avgNetR)}</span> · toplam net <span class="${rClass(o.sumNetR)}">${rText(o.sumNetR)}</span> (komisyon + kayma sonrası). Geçmiş sonuç gelecekteki sonucu garanti etmez.</div>`;
}

const stateTag = (row) => {
  const cls = row.state === "LONG" ? "buy" : row.state === "SHORT" ? "sell" : "neutral";
  return `<span class="tag ${cls}">${row.state}</span>${row.active ? " <small>AKTİF</small>" : ""}`;
};

function rrCell(x) {
  const rr = rrValues(x);
  if (!rr) return "—";
  return `${rr.values.map(fmtRR).join(" / ")}${rr.kind === "net" ? "" : " <small>(brüt)</small>"}`;
}

const tick = (hits, i) => (hits?.[i] ? ' <span class="hit">✓</span>' : "");

// Signal center R/R: net values plus gross and the fee + slippage cost behind them (never hidden).
function rrCostCell(x) {
  const real = realRiskReward(x);
  if (!real) return rrCell(x);
  return `${real.net.map(fmtRR).join(" / ")}<br><small>brüt ${real.gross.map(fmtRR).join(" / ")} · komisyon + kayma %${real.costPct.toFixed(2)} = ${real.costR.toFixed(2)}R</small>`;
}

const num = (v) => Number.isFinite(v);
// One MACD notation for the whole panel: line, signal line and histogram (line − signal, as in engine.js). A signal
// record stores only line and signal; its histogram is their difference.
export function macdView(m) {
  if (!m || !num(m.line) || !num(m.signal)) return null;
  return { line: m.line, signal: m.signal, hist: num(m.hist) ? m.hist : m.line - m.signal, up: m.line > m.signal };
}
// MACD values as plain numbers, never in scientific notation: 4 significant digits (0.0000004000), one decimal from
// 1,000 up (12,345.6). Below 1e-12 is floating-point noise and shown as 0.000. index.html caiMacd uses the same rules.
export function macdNum(x, sign = false) {
  if (!num(x)) return "—";
  const a = Math.abs(x);
  if (a < 1e-12) return "0.000";
  const p = x.toPrecision(4);
  const text = a >= 1000 ? x.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : p.includes("e") ? x.toFixed(3 - Number(p.split("e")[1])) : p;
  return (sign && x > 0 ? "+" : "") + text;
}
export function macdHtml(m) {
  const v = macdView(m);
  if (!v) return "—";
  const cls = v.up ? "green" : "red";
  return `çizgi <span class="${cls}">${macdNum(v.line)}</span> · sinyal ${macdNum(v.signal)} · histogram <span class="${cls}">${macdNum(v.hist, true)}</span>`;
}
// RSI, EMA 50/200, MACD and volume of the engine's latest closed candle, as computed on the server.
export function indicatorCell(symbol, a) {
  if (!a || ![a.e50, a.e200, a.rsi].every(num)) return '<span class="muted">—</span>';
  const up = a.e50 > a.e200;
  const volX = num(a.volume) && a.avgVol > 0 ? a.volume / a.avgVol : null;
  return [
    `RSI ${a.rsi.toFixed(1)}`,
    `EMA 50/200 <span class="${up ? "green" : "red"}">${fmtFut(symbol, a.e50)} ${up ? "&gt;" : "&lt;"} ${fmtFut(symbol, a.e200)}</span>`,
    `MACD ${macdHtml(a.macd)}`,
    `Hacim ${volX === null ? "—" : `<span class="${volX >= 1 ? "green" : "muted"}">${volX.toFixed(2)}× ort.</span>`}`,
  ].join("<br>");
}

// The AI SİNYAL MERKEZİ table: all markets for one timeframe.
export function signalCenterHtml(view, tf, opts = {}) {
  const esc = opts.esc ?? defaultEsc;
  const date = opts.dateTR ?? defaultDate;
  const now = opts.now ?? Date.now();
  // opts.message: why the futures view could not be loaded (see futures-load.js); opts.stale: the shown view is the
  // last successful one and may be outdated.
  if (!view) return `<div class="note warn">${opts.message ? esc(opts.message) : "Vadeli sinyal servisine ulaşılamadı. Sinyal gösterilmiyor."}</div>`;
  const rows = signalCenterRows(view, tf, opts.symbols, now);
  const tfLabel = tf === "15m" ? "15 dk" : tf === "1h" ? "1 saat" : tf;
  const count = (s) => rows.filter((r) => r.state === s).length;
  const src = view.mode === "stored" ? `son sunucu taraması ${date(view.lastRun)}` : "canlı hesaplandı (sunucu taraması henüz kaydetmedi)";
  const body = rows
    .map((r) => {
      const x = r.levels;
      const when = x
        ? `${date(r.time)}<br><small>${esc(VALIDITY_LABEL[tf] ?? "")} · ${date(r.validUntil)}'e kadar${Number.isFinite(r.validUntil) && now > r.validUntil ? ' · <span class="warn">süre doldu, takip güncelleniyor</span>' : ""}</small>`
        : "—";
      const note = r.kind === "expired"
        ? `${esc(r.reasons[0])}<br><small class="muted">son seviyeler yalnızca bilgi içindir; takip kapanışı güncelliyor</small>`
        : x
        ? (r.active ? "Aktif sinyal (takipte)" : "Yeni sinyal") + costWarningHtml(x)
        : `${esc(r.reasons[0] ?? "Koşullar sağlanmadı")}${r.reasons.length > 1 ? ` <small>(+${r.reasons.length - 1} neden)</small>` : ""}`;
      const updated = `${r.checkedAt ? date(r.checkedAt) : "—"}${Number.isFinite(r.candleCloseTime) ? `<br><small>mum kapanışı ${date(r.candleCloseTime + 1)}</small>` : ""}${r.stale ? '<br><small class="warn">güncel değil</small>' : ""}`;
      const stopLabel = x && r.stop !== x.sl ? `${fmtFut(r.symbol, r.stop)} <small>(ilk ${fmtFut(r.symbol, x.sl)})</small>` : x ? fmtFut(r.symbol, x.sl) : "—";
      return `<tr>
<td>${esc(r.title)}</td>
<td>${esc(tfLabel)}</td>
<td>${stateTag(r)}</td>
<td class="num">${x ? fmtFut(r.symbol, x.entry) : "—"}</td>
<td class="num red">${stopLabel}</td>
<td class="num">${x ? `${fmtFut(r.symbol, x.tp1)}${tick(r.hits, 0)} / ${fmtFut(r.symbol, x.tp2)}${tick(r.hits, 1)} / ${fmtFut(r.symbol, x.tp3)}${tick(r.hits, 2)}` : "—"}</td>
<td class="num">${x ? rrCostCell(x) : "—"}</td>
<td><small>${r.indicators && Number.isFinite(r.candleCloseTime) ? `mum kapanışı <b>${date(r.candleCloseTime + 1)}</b><br>` : ""}${indicatorCell(r.symbol, r.indicators)}</small></td>
<td>${when}</td>
<td>${updated}</td>
<td>${note}</td>
</tr>`;
    })
    .join("");
  const staleNote = opts.stale?.message ? `<div class="note warn stale-view">${esc(opts.stale.message)}</div>` : "";
  return `${staleNote}${notProvenHtml(view.report)}
<div class="note">Kaynak: sunucudaki vadeli sinyal motoru (Telegram'a giden sinyallerle aynı) · ${esc(src)} · ${tf === "15m" ? "15 dakika" : "1 saat"} · <span class="green">LONG ${count("LONG")}</span> · <span class="red">SHORT ${count("SHORT")}</span> · BEKLE ${count("BEKLE")}</div>
<div class="scroll"><table class="compact">
<thead><tr><th>Piyasa</th><th>Zaman dilimi</th><th>Durum</th><th class="num">Giriş</th><th class="num">Stop Loss</th><th class="num">TP1 / TP2 / TP3</th><th class="num">R/R net (TP1 / TP2 / TP3)</th><th>FUTURES göstergeleri · güncel (son kapanan mum)</th><th>Sinyal zamanı · geçerlilik (Amsterdam)</th><th>Son güncelleme</th><th>Not</th></tr></thead>
<tbody>${body}</tbody>
</table></div>`;
}

// History: closed (and expired) signals of the futures engine, newest first, optionally filtered.
export function historyRows(history, filter = {}) {
  const list = Array.isArray(history) ? history : [];
  return list.filter((r) => (!filter.symbol || r.symbol === filter.symbol) && (!filter.tf || r.tf === filter.tf));
}

// Gross R, commission, slippage and net R of one closed signal. Existing figures only: the stored gross R, and the
// engine's costR / netR (futures.js); commission and slippage are costR with the other cost set to zero.
export function resultParts(x) {
  return {
    gross: num(x?.r) ? x.r : null,
    fee: costR(x, { ...FUTURES_COSTS, slippagePct: 0 }),
    slip: costR(x, { ...FUTURES_COSTS, feePct: 0 }),
    net: netR(x),
  };
}
const costText = (c) => (num(c) ? `−${c.toFixed(2)}R` : "—");

export function historyHtml(history, filter = {}, opts = {}) {
  const esc = opts.esc ?? defaultEsc;
  const date = opts.dateTR ?? defaultDate;
  const rows = historyRows(history, filter);
  if (!rows.length) return `<tr><td colspan="17" class="muted">${Array.isArray(history) && history.length ? "Bu filtreye uyan kapanmış sinyal yok." : "Henüz kapanmış sinyal yok."}</td></tr>`;
  return rows
    .map((x) => {
      const dirCls = x.dir === "LONG" ? "buy" : "sell";
      const p = resultParts(x);
      return `<tr>
<td>${date(x.time)}</td><td>${esc(marketTitle(x.symbol))}</td><td>${esc(x.tf)}</td>
<td><span class="tag ${dirCls}">${esc(x.dir)}</span></td>
<td class="num col-gross ${rClass(p.gross)}">${rText(p.gross)}</td><td class="num red">${costText(p.fee)}</td><td class="num red">${costText(p.slip)}</td><td class="num col-net ${rClass(p.net)}"><b>${rText(p.net)}</b></td>
<td>${esc(STATUS_LABEL[x.status] || x.status)}</td>
<td class="num">${fmtFut(x.symbol, x.entry)}</td><td class="num">${fmtFut(x.symbol, x.sl)}</td>
<td class="num">${fmtFut(x.symbol, x.tp1)}${tick(x.hits, 0)} / ${fmtFut(x.symbol, x.tp2)}${tick(x.hits, 1)} / ${fmtFut(x.symbol, x.tp3)}${tick(x.hits, 2)}</td>
<td class="num">${rrCell(x)}</td>
<td>${Number.isFinite(x.validUntil) ? date(x.validUntil) : "—"}</td>
<td>${Number.isFinite(x.closedAt) ? date(x.closedAt) : "—"}</td>
<td class="num">${fmtFut(x.symbol, x.exit)}</td>
<td class="num ${rClass(x.r)}">${Number.isFinite(x.pnlPct) ? x.pnlPct.toFixed(2) : "—"}</td>
</tr>`;
    })
    .join("");
}
