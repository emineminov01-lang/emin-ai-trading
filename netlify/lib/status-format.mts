// /durum — system status message (pure formatting, no I/O). Turkish, Telegram HTML parse mode.
import { FUTURES_SYMBOLS, fmtFut } from "../../public/js/futures.js";
import { BOT_USERNAME, DISCLAIMER, TF_LABEL, WHALE_TELEGRAM_ALERTS_ENABLED, dateTR, esc, settingsText, type Subscriber } from "./telegram-format.mts";
import { statsLine, type FuturesStats } from "./futures-format.mts";

const SEP = "━━━━━━━━━━━━━━━";
export const FUTURES_STALE_MS = 12 * 60_000; // scan runs every 5 minutes
export const WHALE_STALE_MS = 12 * 60_000;

export type StatusInput = {
  now: number;
  sub: Subscriber | null;
  bot: { ok: boolean; username: string | null; error: string | null };
  webhook: { url?: string; pending_update_count?: number; last_error_date?: number; last_error_message?: string } | null;
  expectedWebhookUrl: string | null;
  lastNotifyAt: number | null;
  futures: {
    lastRun: number | null;
    source: { name: string | null; ok: boolean; error: string | null } | null;
    live: boolean; // latest was read live because the scheduled scan is stale
    latest: Record<string, any>;
    open: any[];
    statsByTf: Record<string, FuturesStats | null>;
    prices: Record<string, { price: number } | null>;
  };
  whales: {
    lastRun: number | null;
    coverageFrom: number | null;
    lastHour: { count: number; buys: number; sells: number; buyUsd: number; sellUsd: number } | null;
    lastGapAt: number | null;
  };
  bitvavo: {
    keyConfigured: boolean;
    secretConfigured: boolean;
    tradingEnabled: boolean;
    withdrawalsEnabled: boolean;
    check: { ok: boolean; checkedAt: number; latencyMs: number | null; error: string | null } | null;
  } | null;
};

export const ago = (t: number | null | undefined, now: number) => {
  if (!t) return "henüz yok";
  const m = Math.max(0, Math.round((now - t) / 60000));
  if (m < 1) return "az önce";
  if (m < 60) return `${m} dk önce`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} saat ${m % 60} dk önce`;
  return `${Math.floor(h / 24)} gün önce`;
};

const span = (from: number | null, now: number) => {
  if (!from) return "—";
  const m = Math.max(0, Math.round((now - from) / 60000));
  if (m < 60) return `${m} dk`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} saat` : `${Math.floor(h / 24)} gün ${h % 24} saat`;
};

const usd = (v: number) => (v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(0)}K` : `$${v.toFixed(0)}`);

// One coin/timeframe in a single short label: active signal, new signal, BEKLE or missing data.
export function tfState(symbol: string, tf: string, latest: Record<string, any>, open: any[]) {
  const rec = open.find((r) => r.symbol === symbol && r.tf === tf);
  if (rec) return `${rec.dir === "LONG" ? "🟢" : "🔴"} ${esc(rec.dir)} (aktif)`;
  const l = latest[`${symbol}-${tf}`];
  if (!l) return "⚪ analiz yok";
  if (l.state === "SIGNAL" && l.signal) return `${l.signal.dir === "LONG" ? "🟢" : "🔴"} ${esc(l.signal.dir)} (yeni)`;
  if (l.state === "VERI_YOK") return "⚠️ BEKLE (veri eksik)";
  return "⚪ BEKLE";
}

function botSection(i: StatusInput) {
  const out = [`🤖 <b>Bot bağlantısı</b>`];
  if (i.bot.ok) {
    const name = i.bot.username ?? BOT_USERNAME;
    out.push(`Telegram: ✅ bağlı (@${esc(name)})`);
  } else {
    out.push(`Telegram: ❌ ${esc(i.bot.error ?? "bağlantı kurulamadı")}`);
  }
  const w = i.webhook;
  if (!w) out.push(`Webhook: ⚠️ durum okunamadı`);
  else if (!w.url) out.push(`Webhook: ❌ kayıtlı değil (yayındaki zamanlanmış görev 5 dk içinde kaydeder)`);
  else {
    const match = !i.expectedWebhookUrl || w.url === i.expectedWebhookUrl;
    const pending = w.pending_update_count ?? 0;
    const recentError = w.last_error_date && i.now - w.last_error_date * 1000 < 30 * 60_000;
    let line = `Webhook: ${match ? "✅ aktif" : "⚠️ farklı adrese kayıtlı"} · bekleyen komut ${pending}`;
    if (recentError) line += `\n⚠️ Son webhook hatası (${ago(w.last_error_date! * 1000, i.now)}): ${esc(w.last_error_message ?? "bilinmiyor")}`;
    out.push(line);
  }
  out.push(`Son otomatik bildirim: ${ago(i.lastNotifyAt, i.now)}`);
  return out;
}

function futuresSection(i: StatusInput) {
  const f = i.futures;
  const stale = !f.lastRun || i.now - f.lastRun > FUTURES_STALE_MS;
  const out = [`📡 <b>Binance Futures taraması</b>`];
  out.push(
    f.lastRun
      ? `Son tarama: ${dateTR(f.lastRun)} (TSİ) · ${ago(f.lastRun, i.now)} ${stale ? "⚠️ gecikmeli" : "✅"}`
      : `Son tarama: henüz yok ⚠️`,
  );
  if (f.source?.name) out.push(`Kaynak: ${esc(f.source.name)} · ${f.source.ok ? "✅ sorunsuz" : `⚠️ ${esc((f.source.error ?? "kısmi hata").slice(0, 160))}`}`);
  out.push(`Tarama sıklığı: 5 dakika · kapanmış 15 dk ve 1 saat mumları`);
  if (f.live) out.push(`<i>Zamanlanmış tarama güncel değil; durumlar şu an Binance Futures'tan canlı okundu.</i>`);
  return out;
}

function coinsSection(i: StatusInput) {
  const f = i.futures;
  const out = [`💹 <b>Coin durumları</b> (15 dk · 1 saat)`];
  for (const s of FUTURES_SYMBOLS) {
    const p = f.prices[s];
    out.push(`<b>${s}</b> ${p ? `<code>${fmtFut(s, p.price)}</code>` : "fiyat alınamadı"}`);
    out.push(`   15 dk: ${tfState(s, "15m", f.latest, f.open)} · 1 saat: ${tfState(s, "1h", f.latest, f.open)}`);
  }
  return out;
}

function tfSection(i: StatusInput) {
  const f = i.futures;
  const out = [`⏱ <b>15 dk ve 1 saat sinyal durumu</b>`];
  for (const tf of ["15m", "1h"]) {
    const open = f.open.filter((r) => r.tf === tf);
    const active = open.length ? open.map((r) => `${r.symbol} ${esc(r.dir)}`).join(", ") : "aktif sinyal yok";
    const checked = Math.max(0, ...FUTURES_SYMBOLS.map((s) => f.latest[`${s}-${tf}`]?.checkedAt ?? 0));
    const missing = FUTURES_SYMBOLS.filter((s) => f.latest[`${s}-${tf}`]?.state === "VERI_YOK");
    out.push(`<b>${TF_LABEL[tf]}</b>: ${active}${checked ? ` · son analiz ${ago(checked, i.now)}` : ""}`);
    if (missing.length) out.push(`   ⚠️ Veri eksik: ${missing.join(", ")} (sinyal gönderilmez)`);
    out.push(`   📈 ${statsLine(f.statsByTf[tf])}`);
  }
  return out;
}

function whaleSection(i: StatusInput) {
  const w = i.whales;
  const stale = !w.lastRun || i.now - w.lastRun > WHALE_STALE_MS;
  const out = [`🐋 <b>Balina takibi</b>`];
  out.push(w.lastRun ? `Son tarama: ${ago(w.lastRun, i.now)} ${stale ? "⚠️ gecikmeli" : "✅ aktif"}` : `Son tarama: henüz yok ⚠️`);
  if (w.coverageFrom) out.push(`Kesintisiz kayıt: ${span(w.coverageFrom, i.now)}`);
  if (w.lastHour) {
    const h = w.lastHour;
    out.push(h.count ? `Son 1 saat: ${h.count} büyük işlem · 🟢 ${h.buys} alım ${usd(h.buyUsd)} / 🔴 ${h.sells} satış ${usd(h.sellUsd)}` : `Son 1 saat: eşik üstü işlem yok`);
  } else out.push(`Son 1 saat: veri okunamadı`);
  if (w.lastGapAt && i.now - w.lastGapAt < 24 * 3600_000) out.push(`⚠️ Son 24 saatte veri boşluğu: ${ago(w.lastGapAt, i.now)}`);
  // Whale tracking runs; only the Telegram push is off (WHALE_TELEGRAM_ALERTS_ENABLED = false).
  if (!WHALE_TELEGRAM_ALERTS_ENABLED) out.push(`Telegram balina bildirimleri: <b>KAPALI</b> (takip ve analiz çalışıyor)`);
  else if (i.sub) out.push(`Balina bildirimlerin: <b>${i.sub.whales ? "AÇIK" : "KAPALI"}</b>`);
  return out;
}

function bitvavoSection(i: StatusInput) {
  const b = i.bitvavo;
  const out = [`🏦 <b>Bitvavo bağlantısı</b>`];
  if (!b) {
    out.push(`Durum okunamadı ⚠️`);
  } else if (!b.keyConfigured || !b.secretConfigured) {
    out.push(`❌ API anahtarı tanımlı değil`);
  } else if (!b.check) {
    out.push(`⚠️ Henüz test edilmedi`);
  } else if (b.check.ok) {
    out.push(`✅ Bağlı (salt okuma) · son kontrol ${ago(b.check.checkedAt, i.now)}${b.check.latencyMs ? ` · ${b.check.latencyMs} ms` : ""}`);
  } else {
    out.push(`❌ ${esc(b.check.error ?? "Bağlantı başarısız")} · son kontrol ${ago(b.check.checkedAt, i.now)}`);
  }
  if (b) out.push(`İşlem: <b>${b.tradingEnabled ? "AÇIK" : "KAPALI"}</b> · Para çekme: <b>${b.withdrawalsEnabled ? "AÇIK" : "KAPALI"}</b>`);
  return out;
}

export function systemStatusMessage(i: StatusInput) {
  return [
    `🖥 <b>EMIN AI TRADING — SİSTEM DURUMU</b>`,
    `<i>${dateTR(i.now)} (TSİ)</i>`,
    SEP,
    ...botSection(i),
    SEP,
    ...futuresSection(i),
    SEP,
    ...coinsSection(i),
    SEP,
    ...tfSection(i),
    SEP,
    ...whaleSection(i),
    SEP,
    ...bitvavoSection(i),
    SEP,
    settingsText(i.sub),
    SEP,
    `🔒 Otomatik işlem: <b>KAPALI</b> · gerçek emir gönderilmez (yalnızca analiz ve bildirim)`,
    DISCLAIMER,
  ].join("\n");
}
