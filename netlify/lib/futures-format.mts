// Telegram messages for Binance Futures signals (HTML parse mode, every dynamic value escaped).
import { FUTURES_SYMBOLS, STATUS_LABEL, VALIDITY_LABEL, fmtFut, fmtRR, openR } from "../../public/js/futures.js";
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
  sumPct: number;
  tp1: number;
  tp2: number;
  tp3: number;
  sl: number;
};

export function statsLine(st: FuturesStats | null | undefined) {
  if (!st || !st.closed) return `Kapanan sinyal yok${st?.open ? ` · ${st.open} açık` : ""}`;
  return `${st.closed} kapanan · ✅ ${st.wins} kazanç · ❌ ${st.losses} kayıp · başarı ${pct(st.winRate, 0)} · toplam ${rFmt(st.sumR)} (fiyat %${st.sumPct.toFixed(2)})${st.open ? ` · ${st.open} açık` : ""}`;
}

// New signal: every mandatory field (coin+direction, entry, TP1–3, SL, R/R, reason, time + validity).
export function futuresSignalMessage(rec: any, stats?: FuturesStats | null) {
  const s = rec.symbol;
  const lines = [
    `${DIR_ICON[rec.dir] ?? "⚪"} <b>VADELİ SİNYAL — ${esc(s)}/USDT · ${esc(rec.dir)}</b>`,
    `⏱ Zaman dilimi: <b>${TF_LABEL[rec.tf] ?? esc(rec.tf)}</b> · Binance USDⓈ-M Futures (perpetual)`,
    ``,
    `📍 Giriş: <b>${fmtFut(s, rec.entry)}</b>`,
    `🎯 TP1: <b>${fmtFut(s, rec.tp1)}</b>  (R/K ${fmtRR(rec.rr[0])})`,
    `🎯 TP2: <b>${fmtFut(s, rec.tp2)}</b>  (R/K ${fmtRR(rec.rr[1])})`,
    `🎯 TP3: <b>${fmtFut(s, rec.tp3)}</b>  (R/K ${fmtRR(rec.rr[2])})`,
    `🛑 Stop Loss: <b>${fmtFut(s, rec.sl)}</b>  (risk ${fmtFut(s, rec.risk)} · %${rec.riskPct.toFixed(2)})`,
    `⚖️ Risk/Kazanç: TP1 ${fmtRR(rec.rr[0])} · TP2 ${fmtRR(rec.rr[1])} · TP3 ${fmtRR(rec.rr[2])}`,
    ``,
    `📋 <b>Sinyal nedeni</b>`,
    ...(rec.reasons ?? []).map((r: string) => `• ${esc(r)}`),
    ``,
    `🕒 Sinyal zamanı: <b>${dateTR(rec.time)}</b> (TSİ) · mum kapanışı ${dateTR(rec.candleCloseTime + 1)}`,
    `⏳ Geçerlilik: <b>${VALIDITY_LABEL[rec.tf as keyof typeof VALIDITY_LABEL] ?? "—"}</b> (${dateTR(rec.validUntil)} TSİ'ye kadar)`,
    `<i>Takip: TP1, TP2 ve TP3'te pozisyonun 1/3'ü; TP1 sonrası stop girişe çekilir. Süre dolarsa piyasa fiyatından kapanmış sayılır.</i>`,
  ];
  if (stats) lines.push(``, `📈 ${TF_LABEL[rec.tf] ?? rec.tf} performans: ${statsLine(stats)}`);
  lines.push(``, DISCLAIMER);
  return lines.join("\n");
}

const EVENT_TEXT: Record<string, (rec: any) => string> = {
  TP1: (r) => `🎯 <b>TP1'e ulaştı</b> (${fmtFut(r.symbol, r.tp1)}) · pozisyonun 1/3'ü kârda kapandı, stop girişe (${fmtFut(r.symbol, r.entry)}) çekildi`,
  TP2: (r) => `🎯 <b>TP2'ye ulaştı</b> (${fmtFut(r.symbol, r.tp2)}) · pozisyonun 2/3'ü kârda kapandı`,
  TP3: (r) => `🏁 <b>TP3'e ulaştı</b> (${fmtFut(r.symbol, r.tp3)}) · sinyal tamamlandı`,
  SL: (r) => `🛑 <b>Stop Loss oldu</b> (${fmtFut(r.symbol, r.sl)})`,
  BE_TP1: (r) => `↩️ <b>Fiyat girişe döndü</b> (${fmtFut(r.symbol, r.entry)}) · TP1 sonrası kalan pozisyon başa baş kapandı`,
  BE_TP2: (r) => `↩️ <b>Fiyat girişe döndü</b> (${fmtFut(r.symbol, r.entry)}) · TP2 sonrası kalan pozisyon başa baş kapandı`,
  EXPIRED: (r) => `⏳ <b>Geçerlilik süresi doldu</b> · ${fmtFut(r.symbol, r.exit)} fiyatından kapanmış sayıldı`,
  REVERSED: (r) => `🔄 <b>Ters sinyal geldi</b> · ${fmtFut(r.symbol, r.exit)} fiyatından kapanmış sayıldı`,
};

export function futuresEventMessage(ev: { type: string; rec: any }, stats?: FuturesStats | null) {
  const r = ev.rec;
  const closed = r.status !== "OPEN";
  const lines = [
    `${DIR_ICON[r.dir] ?? "⚪"} <b>VADELİ TAKİP — ${esc(r.symbol)}/USDT · ${TF_LABEL[r.tf] ?? esc(r.tf)} · ${esc(r.dir)}</b>`,
    (EVENT_TEXT[ev.type] ?? (() => esc(ev.type)))(r),
    `Giriş ${fmtFut(r.symbol, r.entry)} · SL ${fmtFut(r.symbol, r.sl)} · TP1 ${fmtFut(r.symbol, r.tp1)} · TP2 ${fmtFut(r.symbol, r.tp2)} · TP3 ${fmtFut(r.symbol, r.tp3)}`,
    `Sinyal zamanı: ${dateTR(r.time)} (TSİ)`,
  ];
  if (closed) {
    lines.push(`Sonuç: <b>${esc(STATUS_LABEL[r.status as keyof typeof STATUS_LABEL] ?? r.status)}</b> · ${rFmt(r.r)} · fiyat %${(r.pnlPct ?? 0).toFixed(2)} (kaldıraçsız)`);
    if (stats) lines.push(`📈 ${TF_LABEL[r.tf] ?? r.tf} performans: ${statsLine(stats)}`);
  }
  lines.push(``, DISCLAIMER);
  return lines.join("\n");
}

// Overview: active signal or BEKLE (with reason) for every coin and timeframe.
export function futuresOverviewMessage(
  latest: Record<string, any>,
  records: any[],
  prices: Record<string, { price: number } | null>,
  now = Date.now(),
  title = "VADELİ SİNYALLER",
) {
  const out = [`📊 <b>EMIN AI TRADING — ${esc(title)}</b>`, `<i>Binance USDⓈ-M Futures · ${dateTR(now)} (TSİ) · kapanmış mumlar</i>`];
  for (const tf of ["15m", "1h"]) {
    out.push("", `<b>⏱ ${TF_LABEL[tf]}</b>`);
    for (const s of FUTURES_SYMBOLS) {
      const open = records.find((r) => r.symbol === s && r.tf === tf && r.status === "OPEN");
      if (open) {
        const live = openR(open, prices[s]?.price ?? NaN);
        const hits = open.hits.map((h: boolean, i: number) => (h ? `TP${i + 1}✓` : "")).filter(Boolean).join(" ");
        out.push(
          `${DIR_ICON[open.dir]} <b>${s} ${open.dir}</b> (aktif) · giriş ${fmtFut(s, open.entry)} · SL ${fmtFut(s, open.stop)}${hits ? ` · ${hits}` : ""}${live !== null && Number.isFinite(live) ? ` · anlık ${rFmt(live)}` : ""}`,
          `     TP1 ${fmtFut(s, open.tp1)} · TP2 ${fmtFut(s, open.tp2)} · TP3 ${fmtFut(s, open.tp3)}`,
          `     R/K ${fmtRR(open.rr[0])} · ${fmtRR(open.rr[1])} · ${fmtRR(open.rr[2])} · sinyal ${dateTR(open.time)} · ${dateTR(open.validUntil)}'e kadar geçerli`,
        );
        continue;
      }
      const l = latest[`${s}-${tf}`];
      if (!l) out.push(`⚠️ <b>${s}</b> henüz analiz edilmedi`);
      else if (l.state === "SIGNAL" && l.signal) {
        const x = l.signal;
        out.push(
          `${DIR_ICON[x.dir]} <b>${s} ${x.dir}</b> · giriş ${fmtFut(s, x.entry)} · SL ${fmtFut(s, x.sl)}`,
          `     TP1 ${fmtFut(s, x.tp1)} · TP2 ${fmtFut(s, x.tp2)} · TP3 ${fmtFut(s, x.tp3)}`,
          `     R/K ${fmtRR(x.rr[0])} · ${fmtRR(x.rr[1])} · ${fmtRR(x.rr[2])} · sinyal ${dateTR(x.time)} · ${dateTR(x.validUntil)}'e kadar geçerli`,
        );
      } else if (l.state === "VERI_YOK") out.push(`⚠️ <b>${s}</b> VERİ YOK — ${esc(l.reasons?.[0] ?? "")}`);
      else out.push(`⚪ <b>${s} BEKLE</b> — ${esc((l.reasons ?? []).slice(-1)[0] ?? "koşullar oluşmadı")}`);
    }
  }
  out.push("", "Performans için: /performans", DISCLAIMER);
  return out.join("\n");
}

export function futuresPerformanceMessage(bundle: { overall: FuturesStats; byTf: Record<string, FuturesStats>; bySymbol: Record<string, FuturesStats> }, records: any[], trackingSince: number | null) {
  const out = [`📈 <b>VADELİ SİNYAL PERFORMANSI</b>`, `<i>${trackingSince ? `${dateTR(trackingSince)} (TSİ) tarihinden beri` : "Takip henüz başlamadı"}</i>`, ""];
  out.push(`<b>Genel</b>: ${statsLine(bundle.overall)}`);
  for (const tf of ["15m", "1h"]) out.push(`<b>${TF_LABEL[tf]}</b>: ${statsLine(bundle.byTf[tf])}`);
  out.push("");
  for (const s of FUTURES_SYMBOLS) out.push(`<b>${s}</b>: ${statsLine(bundle.bySymbol[s])}`);
  const recent = records.filter((r) => r.status !== "OPEN").slice(-5).reverse();
  if (recent.length) {
    out.push("", "<b>Son kapanan sinyaller</b>");
    for (const r of recent) {
      out.push(`${DIR_ICON[r.dir]} ${r.symbol} ${TF_LABEL[r.tf]} ${r.dir} · ${esc(STATUS_LABEL[r.status as keyof typeof STATUS_LABEL] ?? r.status)} · ${rFmt(r.r)} · ${dateTR(r.time)}`);
    }
  }
  out.push("", `<i>Puanlama: TP1/TP2/TP3'te 1/3 kapanış, TP1 sonrası stop girişe; kazanç = R > 0, kayıp = R < 0.</i>`, DISCLAIMER);
  return out.join("\n");
}
