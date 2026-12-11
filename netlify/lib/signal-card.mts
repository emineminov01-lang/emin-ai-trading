// Telegram signal card (HTML parse mode, every dynamic value escaped). Mobile-first: short lines, one value per line.
//
// Telegram receives ONLY new signals. When the signal later reaches TP1 / TP2 / TP3, hits its stop, expires or
// is reversed, the SAME message is edited (editMessageText) — no extra message is sent. Technical reports,
// system status, whale alerts and summaries are never pushed; the detail stays on the web panel.
import { STATUS_LABEL, VALIDITY_LABEL, fmtFut, netR, realRiskReward } from "../../public/js/futures.js";
import { marketTitle } from "../../public/js/markets.js";
import { esc } from "./telegram-format.mts";

export const ENGINE_LINE = "EMIN AI · Disiplin Motoru (v3)";
const DIR = { LONG: "🟢 <b>LONG</b>", SHORT: "🔴 <b>SHORT</b>" } as Record<string, string>;

const pad2 = (n: number) => String(n).padStart(2, "0");
function trParts(t: number) {
  const d = new Date(t + 3 * 3600_000); // Türkiye saati (UTC+3, yaz saati yok)
  return { dd: pad2(d.getUTCDate()), mm: pad2(d.getUTCMonth() + 1), hh: pad2(d.getUTCHours()), mi: pad2(d.getUTCMinutes()) };
}

// Short, human signal ID: market + timeframe + candle close (TSİ), e.g. BTC15-1112-1845.
export function shortSignalId(rec: any) {
  const p = trParts(rec.candleCloseTime ? rec.candleCloseTime + 1 : rec.time);
  return `${rec.symbol}${rec.tf === "1h" ? "1S" : "15"}-${p.dd}${p.mm}-${p.hh}${p.mi}`;
}

const px = (rec: any, v: number) => `${fmtFut(rec.symbol, v)}$`;
// Real R/R from the rounded prices of this signal, net of fees and slippage (not a fixed 1:1 · 1:2 · 1:3).
function rrLines(rec: any) {
  const rr = realRiskReward(rec);
  if (!rr) return ["Risk/Reward: —"];
  const lines = [`Risk/Reward (net): ${rr.net.map((x: number) => `1:${x.toFixed(2)}`).join(" · ")}`, `<i>Maliyet dahil (komisyon + kayma %${rr.costPct.toFixed(2)})</i>`];
  const opp = rec.quality?.nearestOpposite;
  if (opp && Number.isFinite(opp.rr) && opp.rr < 3) {
    const lvl = rec.dir === "LONG" ? "direnç" : "destek";
    lines.push(`⚠️ Güçlü ${lvl} ${opp.rr.toFixed(2)}R'de (${opp.rr < 2 ? "TP2–TP3" : "TP3"} ötesinde)`);
  }
  return lines;
}
const rFmt = (r: number | null | undefined) => (r === null || r === undefined || !Number.isFinite(r) ? "—" : `${r > 0 ? "+" : ""}${r.toFixed(2)}R`);

export function warnLabels(rec: any) {
  const out: string[] = [];
  // Names the timeframe the signal is against (15m signal → 1h trend, 1h signal → 4h trend).
  const htf = rec.quality?.higherTf ?? (rec.tf === "15m" ? "1h" : rec.tf === "1h" ? "4h" : null);
  if (rec.againstTrend) out.push(htf ? `TRENDE TERS (${htf})` : "TRENDE TERS");
  if (rec.weak) out.push("ZAYIF");
  return out;
}

function confidenceLines(rec: any) {
  const q = rec.quality;
  if (!q || !Number.isFinite(q.score)) return [`Güven seviyesi: —`];
  const lines = [`Güven seviyesi: <b>${q.score}/100</b> · ${esc(q.gradeLabel ?? "")}`];
  const c = rec.confidence;
  const net = Number.isFinite(c?.avgNetR) ? ` · ort. net ${rFmt(c.avgNetR)}` : "";
  if (c?.reliable && Number.isFinite(c.winRate)) lines.push(`<i>Bu seviyede: %${Math.round(c.winRate * 100)} başarı${net} (${c.n} kapanan)</i>`);
  else lines.push(`<i>Gerçek sonuç verisi henüz az (${c?.n ?? 0} kapanan${net})</i>`);
  // Negative real results are never hidden.
  if (Number.isFinite(c?.avgNetR) && c.avgNetR < 0 && (c.n ?? 0) > 0) lines.push(`⚠️ <i>Bu seviyedeki sinyaller şu ana kadar net zararda</i>`);
  const v = verificationLine(rec);
  if (v) lines.push(v);
  return lines;
}

// One short line: was the math verified on independent data, did the Vision AI read the same candle.
function verificationLine(rec: any) {
  const checks = rec.quality?.checks;
  if (!Array.isArray(checks)) return null;
  const m = checks.find((c: any) => c.id === "MATH_VERIFIED");
  const v = checks.find((c: any) => c.id === "VISION_SAME_CANDLE");
  const math = m?.status === "PASS" && m.independent ? "bağımsız ✓" : m?.status === "WARN" ? "yalnızca hesap kontrolü" : m?.status === "PASS" ? "✓" : "—";
  const vis = v?.status === "PASS" ? "aynı mum ✓" : v?.status === "WARN" ? "uyuşmazlık ⚠️" : "çalışmadı";
  return `<i>Doğrulama: matematik ${math} · görsel AI ${vis}</i>`;
}

// Current state of a tracked signal (only shown once something happened).
function statusLines(rec: any) {
  const hits = rec.hits ?? [false, false, false];
  if (rec.status === "OPEN") {
    if (hits[1]) return [`📍 <b>TP2 gerçekleşti</b> · stop TP1'e çekildi (${px(rec, rec.tp1)})`];
    if (hits[0]) return [`📍 <b>TP1 gerçekleşti</b> · stop girişe çekildi (${px(rec, rec.entry)})`];
    return [];
  }
  const net = netR(rec);
  const icon = rec.status === "SL" ? "🛑" : rec.r > 0 ? "🏁" : "⏹";
  return [`${icon} <b>Sonuç: ${esc(STATUS_LABEL[rec.status as keyof typeof STATUS_LABEL] ?? rec.status)}</b> · ${rFmt(rec.r)}${net !== null ? ` (net ${rFmt(net)})` : ""}`];
}

function stopLine(rec: any) {
  const stop = Number.isFinite(rec.stop) ? rec.stop : rec.sl;
  if (rec.status === "OPEN" && stop !== rec.sl) return `🛑 Stop: <s>${px(rec, rec.sl)}</s> → <b>${px(rec, stop)}</b>`;
  return `🛑 Stop: <b>${px(rec, rec.sl)}</b>`;
}

// The whole card. The same function renders the first message and every later edit.
export function signalCard(rec: any) {
  const labels = warnLabels(rec);
  const closed = rec.status && rec.status !== "OPEN";
  const head = closed ? "🔔 <b>SİNYAL · KAPANDI</b>" : "🔔 <b>YENİ SİNYAL</b>";
  const hit = (i: number) => (rec.hits?.[i] ? " ✅" : "");
  const p = trParts(rec.time);
  const lines = [
    `${head}${labels.length ? ` ⚠️ <b>${labels.join(" · ")}</b>` : ""}`,
    ``,
    `<b>${esc(marketTitle(rec.symbol))}</b> ${DIR[rec.dir] ?? esc(rec.dir)} · ${esc(rec.tf)}`,
    `${ENGINE_LINE} · <code>${esc(shortSignalId(rec))}</code>`,
    ``,
    `▪ Giriş: <b>${px(rec, rec.entry)}</b>`,
    `🎯 TP1: ${px(rec, rec.tp1)}${hit(0)}`,
    `🎯 TP2: ${px(rec, rec.tp2)}${hit(1)}`,
    `🎯 TP3: ${px(rec, rec.tp3)}${hit(2)}`,
    stopLine(rec),
    ``,
    ...rrLines(rec),
    ...confidenceLines(rec),
  ];
  const st = statusLines(rec);
  if (st.length) lines.push(``, ...st);
  lines.push(``, `🕒 ${p.dd}.${p.mm} ${p.hh}:${p.mi} TSİ · geçerlilik ${esc(VALIDITY_LABEL[rec.tf as keyof typeof VALIDITY_LABEL] ?? "—")}`, `<i>Yalnızca analiz · otomatik işlem yok · yatırım tavsiyesi değildir</i>`);
  return lines.join("\n");
}
