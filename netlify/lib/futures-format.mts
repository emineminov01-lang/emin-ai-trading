// Telegram messages for Binance Futures signals (HTML parse mode, every dynamic value escaped).
import { EXIT_LABEL, FUTURES_SYMBOLS, STATUS_LABEL, VALIDITY_LABEL, fmtFut, fmtRR, indicatorNotes, netStats, openR, realRiskReward, stopKind } from "../../public/js/futures.js";
import { withLedger } from "./store.mts";
import { DISCLAIMER, TF_LABEL, dateTR, esc } from "./telegram-format.mts";

const DIR_ICON: Record<string, string> = { LONG: "🟢", SHORT: "🔴" };
const pct = (v: number | null | undefined, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : `%${(v * 100).toFixed(d)}`);
const rFmt = (r: number | null | undefined) => (r === null || r === undefined || !Number.isFinite(r) ? "—" : `${r > 0 ? "+" : ""}${r.toFixed(2)}R`);

export type FuturesStats = {
  closed: number;
  open: number;
  wins: number;
  losses: number;
  winRate: number | null;
  sumR: number;
  avgR: number | null;
  openTp1?: number;
  sumPct: number;
  tp1: number;
  tp2: number;
  tp3: number;
  sl: number;
  exits?: Record<string, number>;
  exitSum?: number;
  otherExit?: number;
};

// How every closed signal ended (adds up to the closed count) and, apart, which targets were reached.
export function exitLine(st: FuturesStats | null | undefined) {
  if (!st || !st.closed) return null;
  const parts = Object.entries(st.exits ?? {})
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${esc(EXIT_LABEL[k as keyof typeof EXIT_LABEL] ?? k)}`);
  if (st.otherExit) parts.push(`${st.otherExit} diğer`);
  return `   Kapanış nedeni: ${parts.join(" · ")} (toplam ${st.exitSum ?? st.closed}) · hedefe ulaşan: TP1 ${st.tp1} / TP2 ${st.tp2} / TP3 ${st.tp3}`;
}

// Win rate and average R are from closed signals only; open signals are listed apart.
export function statsLine(st: FuturesStats | null | undefined) {
  if (!st || !st.closed) return `Kapanan sinyal yok${st?.open ? ` · ${st.open} açık (sonuca dahil değil)` : ""}`;
  return `${st.closed} kapanan · ✅ ${st.wins} kazanç · ❌ ${st.losses} kayıp · başarı ${pct(st.winRate, 0)} · ort. ${rFmt(st.avgR)} · toplam ${rFmt(st.sumR)} (fiyat %${st.sumPct.toFixed(2)})${st.open ? ` · ${st.open} açık (sonuca dahil değil)` : ""}`;
}

const SEP = "━━━━━━━━━━━━━━━";
const TF_LONG: Record<string, string> = { "15m": "15 dakika", "1h": "1 saat" };
const tfLong = (tf: string) => TF_LONG[tf] ?? esc(tf);
const validity = (tf: string) => VALIDITY_LABEL[tf as keyof typeof VALIDITY_LABEL] ?? "—";
// Distance of a level from the entry as a share of the entry price (unleveraged).
const distPct = (entry: number, level: number) => (entry > 0 && Number.isFinite(level) ? `%${((Math.abs(level - entry) / entry) * 100).toFixed(2)}` : "—");

// RSI / EMA / MACD / volume in four short lines. Older records without an indicator snapshot fall
// back to their stored reason texts.
function analysisBlock(rec: any, indent = "") {
  const n = indicatorNotes(rec.analysis);
  if (!n) return (rec.reasons ?? []).slice(0, 4).map((r: string) => `${indent}• ${esc(r)}`);
  return [
    `${indent}• <b>RSI 14:</b> ${esc(n.rsi)}`,
    `${indent}• <b>EMA 50/200:</b> ${esc(n.ema)}`,
    `${indent}• <b>MACD:</b> ${esc(n.macd)}`,
    `${indent}• <b>Hacim:</b> ${esc(n.volume)}`,
  ];
}

// Current stop with its reason: initial stop, moved to entry after TP1, or profit protection after TP2.
function stopLine(rec: any, stop = rec.sl) {
  const s = rec.symbol;
  const kind = stopKind(rec, stop);
  if (kind === "initial") return `🛑 <b>STOP LOSS:</b> <code>${fmtFut(s, rec.sl)}</code>  (zarar ${distPct(rec.entry, rec.sl)})`;
  if (kind === "breakeven") return `🛑 <b>STOP LOSS:</b> <code>${fmtFut(s, stop)}</code>  (TP1 sonrası girişe çekildi · ilk stop ${fmtFut(s, rec.sl)})`;
  return `🛡 <b>KÂR KORUMA STOPU:</b> <code>${fmtFut(s, stop)}</code>  (TP2 sonrası TP1 seviyesine çekildi · ilk stop ${fmtFut(s, rec.sl)})`;
}

// The mandatory level lines of a signal, shared by the new-signal message and the overviews.
function levelLines(rec: any, stop = rec.sl) {
  const s = rec.symbol;
  const hit = (i: number) => (rec.hits?.[i] ? " ✅" : "");
  return [
    `💰 <b>NET GİRİŞ FİYATI:</b> <code>${fmtFut(s, rec.entry)}</code>`,
    `🎯 <b>TAKE PROFIT 1:</b> <code>${fmtFut(s, rec.tp1)}</code>  (kâr ${distPct(rec.entry, rec.tp1)})${hit(0)}`,
    `🎯 <b>TAKE PROFIT 2:</b> <code>${fmtFut(s, rec.tp2)}</code>  (kâr ${distPct(rec.entry, rec.tp2)})${hit(1)}`,
    `🎯 <b>TAKE PROFIT 3:</b> <code>${fmtFut(s, rec.tp3)}</code>  (kâr ${distPct(rec.entry, rec.tp3)})${hit(2)}`,
    stopLine(rec, stop),
    ((rr) => (rr ? `⚖️ <b>Risk/Kazanç (net, maliyet dahil):</b> TP1 ${fmtRR(rr.net[0])} · TP2 ${fmtRR(rr.net[1])} · TP3 ${fmtRR(rr.net[2])}` : `⚖️ <b>Risk/Kazanç:</b> —`))(realRiskReward(rec)),
  ];
}

// New signal: coin + direction, timeframe, net entry, TP1–TP3, stop loss, risk/reward, a short
// RSI/EMA/MACD/volume explanation, signal time and validity — always all of them.
export function futuresSignalMessage(rec: any, stats?: FuturesStats | null) {
  const lines = [
    `${DIR_ICON[rec.dir] ?? "⚪"} <b>${esc(rec.dir)} — ${esc(rec.symbol)}/USDT</b>`,
    `⏱ <b>Zaman dilimi: ${tfLong(rec.tf)}</b> · Binance Vadeli (USDⓈ-M)`,
    SEP,
    ...levelLines(rec),
    SEP,
    `📊 <b>Analiz</b>`,
    ...analysisBlock(rec),
    SEP,
    `🕒 <b>Sinyal zamanı:</b> ${dateTR(rec.time)} (TSİ)`,
    `⏳ <b>Geçerlilik süresi:</b> ${validity(rec.tf)} · ${dateTR(rec.validUntil)} (TSİ) saatine kadar`,
    ``,
    `<i>Takip: her hedefte pozisyonun 1/3'ü kapanmış sayılır. TP1'den sonra stop girişe, TP2'den sonra kâr koruma için TP1 seviyesine çekilir. Süre dolarsa o anki fiyattan kapanmış sayılır. Yüzdeler kaldıraçsızdır. Emir gönderilmez.</i>`,
  ];
  if (stats) lines.push(``, `📈 ${tfLong(rec.tf)} performansı: ${statsLine(stats)}`);
  lines.push(``, DISCLAIMER);
  return lines.join("\n");
}

const EVENT_TEXT: Record<string, (rec: any) => string> = {
  TP1: (r) =>
    `🎯 <b>TAKE PROFIT 1 GERÇEKLEŞTİ</b> (${fmtFut(r.symbol, r.tp1)})\n` +
    `• Pozisyonun 1/3'ü kârda kapanmış sayıldı\n` +
    `• 🔒 <b>Stop giriş fiyatına taşındı:</b> <code>${fmtFut(r.symbol, r.entry)}</code> (ilk stop ${fmtFut(r.symbol, r.sl)}) · kalan pozisyon artık zararsız`,
  TP2: (r) =>
    `🎯 <b>TAKE PROFIT 2 GERÇEKLEŞTİ</b> (${fmtFut(r.symbol, r.tp2)})\n` +
    `• Pozisyonun 2/3'ü kârda kapanmış sayıldı\n` +
    `• 🛡 <b>Kâr koruma stopu güncellendi:</b> <code>${fmtFut(r.symbol, r.tp1)}</code> (TP1 seviyesi; önceki stop giriş ${fmtFut(r.symbol, r.entry)}) · kalan 1/3 için kâr kilitlendi`,
  TP3: (r) =>
    `🏁 <b>TAKE PROFIT 3 GERÇEKLEŞTİ — HEDEF TAMAMLANDI</b> (${fmtFut(r.symbol, r.tp3)})\n` +
    `• TP1, TP2 ve TP3 hedeflerinin tamamı gerçekleşti, sinyal kapandı`,
  SL: (r) => `🛑 <b>STOP LOSS oldu</b> (${fmtFut(r.symbol, r.sl)})`,
  PS_TP2: (r) => `🛡 <b>Kâr koruma stopu çalıştı</b> (${fmtFut(r.symbol, r.exit)}) · TP1 ve TP2 kârı alındı, kalan pozisyon TP1 seviyesinden kârla kapandı`,
  BE_TP1: (r) => `↩️ <b>Fiyat girişe döndü</b> (${fmtFut(r.symbol, r.entry)}) · TP1 sonrası kalan pozisyon başa baş kapandı`,
  BE_TP2: (r) => `↩️ <b>Fiyat girişe döndü</b> (${fmtFut(r.symbol, r.entry)}) · TP2 sonrası kalan pozisyon başa baş kapandı`,
  EXPIRED: (r) => `⏳ <b>Geçerlilik süresi doldu</b> · ${fmtFut(r.symbol, r.exit)} fiyatından kapanmış sayıldı`,
  REVERSED: (r) => `🔄 <b>Ters yönde sinyal geldi</b> · ${fmtFut(r.symbol, r.exit)} fiyatından kapanmış sayıldı`,
};

export function futuresEventMessage(ev: { type: string; rec: any; stop?: number }, stats?: FuturesStats | null) {
  const r = ev.rec;
  const s = r.symbol;
  const closed = r.status !== "OPEN";
  const lines = [
    `${DIR_ICON[r.dir] ?? "⚪"} <b>SİNYAL TAKİBİ — ${esc(s)}/USDT · ${esc(r.dir)}</b>`,
    `⏱ Zaman dilimi: <b>${tfLong(r.tf)}</b>`,
    ``,
    (EVENT_TEXT[ev.type] ?? (() => esc(ev.type)))(r),
    ``,
    `Net giriş ${fmtFut(s, r.entry)} · İlk stop loss ${fmtFut(s, r.sl)}`,
    ...(closed ? [] : [`Güncel stop: <b>${fmtFut(s, ev.stop ?? r.stop ?? r.sl)}</b>`]),
    `TP1 ${fmtFut(s, r.tp1)} · TP2 ${fmtFut(s, r.tp2)} · TP3 ${fmtFut(s, r.tp3)}`,
    `Sinyal zamanı: ${dateTR(r.time)} (TSİ) · geçerlilik ${dateTR(r.validUntil)} (TSİ) saatine kadar`,
  ];
  if (closed) {
    lines.push(`Sonuç: <b>${esc(STATUS_LABEL[r.status as keyof typeof STATUS_LABEL] ?? r.status)}</b> · ${rFmt(r.r)} · fiyat %${(r.pnlPct ?? 0).toFixed(2)} (kaldıraçsız)`);
    if (stats) lines.push(`📈 ${tfLong(r.tf)} performansı: ${statsLine(stats)}`);
  }
  lines.push(``, DISCLAIMER);
  return lines.join("\n");
}

// BEKLE text for one coin/timeframe. Missing or stale data is shown as BEKLE with its reason.
export function waitText(l: any) {
  if (!l) return "henüz analiz edilmedi";
  if (l.state === "VERI_YOK") return `veri eksik veya eski (${esc(l.reasons?.[0] ?? "Binance Futures verisi alınamadı")}); sinyal gönderilmedi`;
  return esc((l.reasons ?? []).slice(-1)[0] ?? "koşullar oluşmadı");
}

// One coin inside an overview: the active signal with every mandatory field, or BEKLE + reason.
function overviewEntry(s: string, tf: string, latest: Record<string, any>, records: any[], prices: Record<string, { price: number } | null>) {
  const open = records.find((r) => r.symbol === s && r.tf === tf && r.status === "OPEN");
  const l = latest[`${s}-${tf}`];
  const rec = open ?? (l?.state === "SIGNAL" ? l.signal : null);
  if (!rec) return [`⚪ <b>${s} BEKLE</b> — ${waitText(l)}`];
  const live = open ? openR(open, prices[s]?.price ?? NaN) : null;
  const tag = open ? `aktif, daha önce gönderildi${live !== null && Number.isFinite(live) ? ` · anlık ${rFmt(live)}` : ""}` : "yeni";
  return [
    `${DIR_ICON[rec.dir] ?? "⚪"} <b>${esc(rec.dir)} — ${s}/USDT</b> (${tag})`,
    ...levelLines(rec, rec.stop ?? rec.sl),
    `📊 <b>Analiz</b>`,
    ...analysisBlock(rec),
    `🕒 Sinyal zamanı: ${dateTR(rec.time)} (TSİ)`,
    `⏳ Geçerlilik: ${validity(tf)} · ${dateTR(rec.validUntil)} (TSİ) saatine kadar`,
  ];
}

// Overview of ONE timeframe (15 dk and 1 saat are always sent as separate messages).
export function futuresOverviewMessage(
  latest: Record<string, any>,
  records: any[],
  prices: Record<string, { price: number } | null>,
  now = Date.now(),
  title = "VADELİ SİNYALLER",
  tf = "15m",
) {
  const out = [
    `📊 <b>EMIN AI TRADING — ${esc(title)}</b>`,
    `⏱ <b>Zaman dilimi: ${tfLong(tf)}</b>`,
    `<i>Binance Vadeli (USDⓈ-M) · ${dateTR(now)} (TSİ) · kapanmış mumlar</i>`,
  ];
  for (const s of FUTURES_SYMBOLS) out.push(SEP, ...overviewEntry(s, tf, latest, records, prices));
  out.push(SEP, "Performans için: /performans", DISCLAIMER);
  return out.join("\n");
}

export function futuresOverviewMessages(
  latest: Record<string, any>,
  records: any[],
  prices: Record<string, { price: number } | null>,
  now = Date.now(),
  title = "VADELİ SİNYALLER",
  tfs: string[] = ["15m", "1h"],
) {
  return tfs.map((tf) => ({ tf, text: futuresOverviewMessage(latest, records, prices, now, title, tf) }));
}

// One coin, both timeframes (for /btc /eth /xrp /sol).
export function futuresCoinMessage(
  symbol: string,
  latest: Record<string, any>,
  records: any[],
  price: { price: number } | null,
  extra: Record<string, string[]> = {},
  now = Date.now(),
) {
  const out = [`🔎 <b>${esc(symbol)}/USDT ANALİZ — Binance Vadeli</b>`, `<i>${dateTR(now)} (TSİ)</i>`];
  out.push(`Anlık vadeli fiyat: <b>${price ? fmtFut(symbol, price.price) : "alınamadı"}</b>`);
  for (const tf of ["15m", "1h"]) {
    out.push(SEP, `⏱ <b>${tfLong(tf)}</b>`, ...overviewEntry(symbol, tf, latest, records, { [symbol]: price }));
    const l = latest[`${symbol}-${tf}`];
    const hasSignal = records.some((r) => r.symbol === symbol && r.tf === tf && r.status === "OPEN") || l?.state === "SIGNAL";
    if (!hasSignal && l?.analysis) out.push(`📊 <b>Analiz</b>`, ...analysisBlock(l));
    out.push(...(extra[tf] ?? []));
  }
  out.push("", DISCLAIMER);
  return out.join("\n");
}

export function futuresPerformanceMessage(bundle: { overall: FuturesStats; byTf: Record<string, FuturesStats>; bySymbol: Record<string, FuturesStats> }, records: any[], trackingSince: number | null) {
  const out = [`📈 <b>VADELİ SİNYAL PERFORMANSI</b>`, `<i>${trackingSince ? `${dateTR(trackingSince)} (TSİ) tarihinden beri` : "Takip henüz başlamadı"}</i>`, ""];
  out.push(`<b>Genel</b>: ${statsLine(bundle.overall)}`);
  // Net of fees and slippage, and a loss is said plainly (the strategy is never presented as profitable).
  const net = netStats(withLedger(records, []));
  if (net.netClosed) {
    out.push(`<b>Maliyet sonrası</b>: ortalama net ${rFmt(net.avgNetR)} · toplam net ${rFmt(net.sumNetR)} (${net.netClosed} kapanan)`);
    if (net.avgNetR !== null && net.avgNetR < 0) out.push(`⚠️ <b>Strateji şu ana kadar maliyet sonrası zararda.</b> Kârlı bir sistem olarak sunulmaz.`);
  }
  const ex = exitLine(bundle.overall);
  if (ex) out.push(ex);
  for (const tf of ["15m", "1h"]) {
    out.push(`<b>${TF_LABEL[tf]}</b>: ${statsLine(bundle.byTf[tf])}`);
    const e = exitLine(bundle.byTf[tf]);
    if (e) out.push(e);
  }
  out.push("");
  for (const s of FUTURES_SYMBOLS) out.push(`<b>${s}</b>: ${statsLine(bundle.bySymbol[s])}`);
  const recent = records.filter((r) => r.status !== "OPEN").slice(-5).reverse();
  if (recent.length) {
    out.push("", "<b>Son kapanan sinyaller</b>");
    for (const r of recent) {
      out.push(`${DIR_ICON[r.dir]} ${r.symbol} ${TF_LABEL[r.tf]} ${r.dir} · ${esc(STATUS_LABEL[r.status as keyof typeof STATUS_LABEL] ?? r.status)} · ${rFmt(r.r)} · ${dateTR(r.time)}`);
    }
  }
  out.push("", `<i>Puanlama: TP1/TP2/TP3'te 1/3 kapanış, TP1 sonrası stop girişe, TP2 sonrası TP1'e (kâr koruma); kazanç = R > 0, kayıp = R < 0. Başarı oranı ve ortalama R yalnızca kapanan sinyallerden hesaplanır; 15 dk ve 1 saat ayrı ayrı.</i>`, DISCLAIMER);
  return out.join("\n");
}
