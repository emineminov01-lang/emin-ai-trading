// AI SİNYAL MERKEZİ and the futures signal history: display only.
// Every value comes from the server's futures signal engine (GET /api/futures). This is the same engine whose
// new signals are sent to Telegram. Nothing is recalculated in the browser. No order is placed, and nothing is
// written anywhere.
import { FUTURES_SYMBOLS, STATUS_LABEL, VALIDITY_LABEL, costR, fmtFut, fmtRR, realRiskReward } from "./futures.js";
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

// One row per market for the chosen timeframe. Order of precedence: an active (open) signal, then the
// latest evaluation of the engine. Anything missing or incomplete is shown as BEKLE, never as a trade.
export function signalCenterRows(view, tf, symbols = FUTURES_SYMBOLS) {
  const open = Array.isArray(view?.open) ? view.open : [];
  const latestAll = view?.latest ?? {};
  return symbols.map((symbol) => {
    const base = { symbol, tf, title: marketTitle(symbol) };
    const rec = open.find((r) => r.symbol === symbol && r.tf === tf && (r.dir === "LONG" || r.dir === "SHORT"));
    if (rec && hasLevels(rec)) {
      return { ...base, state: rec.dir, kind: "open", active: true, levels: rec, stop: Number.isFinite(rec.stop) ? rec.stop : rec.sl, hits: rec.hits ?? [false, false, false], time: rec.time, validUntil: rec.validUntil, reasons: [] };
    }
    const latest = latestAll[`${symbol}-${tf}`];
    const checkedAt = latest?.checkedAt ?? null;
    if (!latest) return { ...base, state: "BEKLE", kind: "missing", active: false, levels: null, checkedAt, reasons: ["Henüz analiz edilmedi"] };
    if (latest.state === "VERI_YOK") return { ...base, state: "BEKLE", kind: "nodata", active: false, levels: null, checkedAt, reasons: latest.reasons?.length ? latest.reasons : ["Veri eksik veya eski"] };
    if (latest.state === "SIGNAL" && latest.signal && (latest.signal.dir === "LONG" || latest.signal.dir === "SHORT")) {
      const s = latest.signal;
      if (!hasLevels(s)) return { ...base, state: "BEKLE", kind: "nodata", active: false, levels: null, checkedAt, reasons: ["Sinyal seviyeleri eksik; sinyal gösterilmez"] };
      return { ...base, state: s.dir, kind: "signal", active: false, levels: s, stop: s.sl, hits: [false, false, false], time: s.time, validUntil: s.validUntil, checkedAt, reasons: [] };
    }
    return { ...base, state: "BEKLE", kind: "wait", active: false, levels: null, checkedAt, candleCloseTime: latest.analysis?.candleCloseTime ?? null, reasons: latest.reasons ?? [] };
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

// The AI SİNYAL MERKEZİ table: all markets for one timeframe.
export function signalCenterHtml(view, tf, opts = {}) {
  const esc = opts.esc ?? defaultEsc;
  const date = opts.dateTR ?? defaultDate;
  const now = opts.now ?? Date.now();
  if (!view) return `<div class="note warn">Vadeli sinyal servisine ulaşılamadı. Sinyal gösterilmiyor.</div>`;
  const rows = signalCenterRows(view, tf, opts.symbols);
  const count = (s) => rows.filter((r) => r.state === s).length;
  const src = view.mode === "stored" ? `son sunucu taraması ${date(view.lastRun)}` : "canlı hesaplandı (sunucu taraması henüz kaydetmedi)";
  const body = rows
    .map((r) => {
      const x = r.levels;
      const when = x
        ? `${date(r.time)}<br><small>${esc(VALIDITY_LABEL[tf] ?? "")} · ${date(r.validUntil)}'e kadar${Number.isFinite(r.validUntil) && now > r.validUntil ? ' · <span class="warn">süre doldu, takip güncelleniyor</span>' : ""}</small>`
        : "—";
      const note = x
        ? (r.active ? "Aktif sinyal (takipte)" : "Yeni sinyal") + costWarningHtml(x)
        : `${esc(r.reasons[0] ?? "Koşullar sağlanmadı")}${r.reasons.length > 1 ? ` <small>(+${r.reasons.length - 1} neden)</small>` : ""}${r.checkedAt ? `<br><small>son kontrol ${date(r.checkedAt)}</small>` : ""}`;
      const stopLabel = x && r.stop !== x.sl ? `${fmtFut(r.symbol, r.stop)} <small>(ilk ${fmtFut(r.symbol, x.sl)})</small>` : x ? fmtFut(r.symbol, x.sl) : "—";
      return `<tr>
<td>${esc(r.title)}</td>
<td>${stateTag(r)}</td>
<td class="num">${x ? fmtFut(r.symbol, x.entry) : "—"}</td>
<td class="num red">${stopLabel}</td>
<td class="num">${x ? `${fmtFut(r.symbol, x.tp1)}${tick(r.hits, 0)} / ${fmtFut(r.symbol, x.tp2)}${tick(r.hits, 1)} / ${fmtFut(r.symbol, x.tp3)}${tick(r.hits, 2)}` : "—"}</td>
<td class="num">${x ? rrCell(x) : "—"}</td>
<td>${when}</td>
<td>${note}</td>
</tr>`;
    })
    .join("");
  return `${notProvenHtml(view.report)}
<div class="note">Kaynak: sunucudaki vadeli sinyal motoru (Telegram'a giden sinyallerle aynı) · ${esc(src)} · ${tf === "15m" ? "15 dakika" : "1 saat"} · <span class="green">LONG ${count("LONG")}</span> · <span class="red">SHORT ${count("SHORT")}</span> · BEKLE ${count("BEKLE")}</div>
<div class="scroll"><table class="compact">
<thead><tr><th>Piyasa</th><th>Durum</th><th class="num">Giriş</th><th class="num">Stop Loss</th><th class="num">TP1 / TP2 / TP3</th><th class="num">R/R net (TP1 / TP2 / TP3)</th><th>Sinyal zamanı · geçerlilik (Amsterdam)</th><th>Not</th></tr></thead>
<tbody>${body}</tbody>
</table></div>`;
}

// History: closed (and expired) signals of the futures engine, newest first, optionally filtered.
export function historyRows(history, filter = {}) {
  const list = Array.isArray(history) ? history : [];
  return list.filter((r) => (!filter.symbol || r.symbol === filter.symbol) && (!filter.tf || r.tf === filter.tf));
}

export function historyHtml(history, filter = {}, opts = {}) {
  const esc = opts.esc ?? defaultEsc;
  const date = opts.dateTR ?? defaultDate;
  const rows = historyRows(history, filter);
  if (!rows.length) return `<tr><td colspan="14" class="muted">${Array.isArray(history) && history.length ? "Bu filtreye uyan kapanmış sinyal yok." : "Henüz kapanmış sinyal yok."}</td></tr>`;
  return rows
    .map((x) => {
      const dirCls = x.dir === "LONG" ? "buy" : "sell";
      return `<tr>
<td>${date(x.time)}</td><td>${esc(marketTitle(x.symbol))}</td><td>${esc(x.tf)}</td>
<td><span class="tag ${dirCls}">${esc(x.dir)}</span></td>
<td class="num">${fmtFut(x.symbol, x.entry)}</td><td class="num">${fmtFut(x.symbol, x.sl)}</td>
<td class="num">${fmtFut(x.symbol, x.tp1)}${tick(x.hits, 0)} / ${fmtFut(x.symbol, x.tp2)}${tick(x.hits, 1)} / ${fmtFut(x.symbol, x.tp3)}${tick(x.hits, 2)}</td>
<td class="num">${rrCell(x)}</td>
<td>${Number.isFinite(x.validUntil) ? date(x.validUntil) : "—"}</td>
<td>${Number.isFinite(x.closedAt) ? date(x.closedAt) : "—"}</td>
<td class="num">${fmtFut(x.symbol, x.exit)}</td>
<td>${esc(STATUS_LABEL[x.status] || x.status)}</td>
<td class="num ${rClass(x.r)}">${rText(x.r)}</td><td class="num ${rClass(x.r)}">${Number.isFinite(x.pnlPct) ? x.pnlPct.toFixed(2) : "—"}</td>
</tr>`;
    })
    .join("");
}
