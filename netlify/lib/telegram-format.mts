// Telegram message formatting and command parsing (pure functions, no I/O).
// Messages use Telegram HTML parse mode, so every dynamic value is escaped.
import { SYMBOLS, WHALE_THRESHOLDS, fmtPrice, fmtUsd } from "../../public/js/engine.js";

export const BOT_USERNAME = "EminAITrading2026Bot";
export const TF_LABEL: Record<string, string> = { "15m": "15 dk", "1h": "1 saat" };
export const DISCLAIMER = "<i>Yalnızca analiz ve bildirim — otomatik işlem açılmaz. Yatırım tavsiyesi değildir.</i>";

// Whale Telegram notifications are switched off for every chat (PR #23). Whale tracking keeps
// running — collection, history, 15m/1h pressure analysis and the dashboard — but no whale alert
// is pushed to Telegram. A code constant on purpose: no environment variable, chat setting or bot
// command (/start, /balina_ac) can switch whale notifications back on.
export const WHALE_TELEGRAM_ALERTS_ENABLED = false;
export const WHALE_ALERTS_OFF_TEXT =
  "<i>Balina bildirimleri Telegram'da kapalıdır. Balina takibi ve analizleri panelde görünmeye devam eder.</i>";

export type Subscriber = {
  chatId: number;
  chatType: string;
  tfs: string[]; // timeframes whose signal changes are pushed
  signals: boolean; // LONG / SHORT / BEKLE change alerts
  whales: boolean; // whale BUY / SELL alerts (ignored while WHALE_TELEGRAM_ALERTS_ENABLED is false)
  minWhaleUsd: number | null; // personal minimum on top of the per-coin thresholds
  summary?: boolean; // hourly 15m + 1h signal summary (on every closed 1h candle)
  subscribedAt: number;
};

export function defaultSubscriber(chatId: number, chatType: string, now = Date.now()): Subscriber {
  return { chatId, chatType, tfs: ["15m", "1h"], signals: true, whales: WHALE_TELEGRAM_ALERTS_ENABLED, minWhaleUsd: null, summary: true, subscribedAt: now };
}

export const esc = (s: unknown) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);

export const timeTR = (t: number) =>
  new Date(t).toLocaleTimeString("tr-TR", { timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit", second: "2-digit" });

export const dateTR = (t: number) =>
  new Date(t).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

const DIR_ICON: Record<string, string> = { LONG: "🟢", SHORT: "🔴", BEKLE: "⚪" };
export const dirIcon = (d: string) => DIR_ICON[d] ?? "⚪";

const signed = (v: number) => (v > 0 ? "+" : "") + fmtUsd(v);
const num = (x: number | null | undefined, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : x.toFixed(d));

export function whaleThreshold(symbol: string, minUsd: number | null = null) {
  const base = WHALE_THRESHOLDS[symbol as keyof typeof WHALE_THRESHOLDS] ?? 0;
  return Math.max(base, minUsd ?? 0);
}

// ---------------------------------------------------------------------------
// Command parsing
// ---------------------------------------------------------------------------

export function parseCommand(text: string | undefined, botUsername = BOT_USERNAME): { cmd: string; args: string[] } | null {
  if (!text) return null;
  const m = text.trim().match(/^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  if (m[2] && m[2].toLowerCase() !== botUsername.toLowerCase()) return null; // addressed to another bot
  const args = (m[3] ?? "").trim().split(/\s+/).filter(Boolean);
  return { cmd: m[1].toLowerCase(), args };
}

export function parseTf(arg: string | undefined): "15m" | "1h" | "all" | null {
  if (!arg) return null;
  const a = arg.toLowerCase().replace(/\s/g, "");
  if (["15m", "15", "15dk", "15dakika"].includes(a)) return "15m";
  if (["1h", "1", "1s", "1saat", "60m", "60"].includes(a)) return "1h";
  if (["hepsi", "tum", "tüm", "tumu", "tümü", "all", "ikisi"].includes(a)) return "all";
  return null;
}

// "1000000", "1m", "1.5M", "750k", "$2m" → USD number. Returns null when unparseable.
export function parseUsd(arg: string | undefined): number | null {
  if (!arg) return null;
  const m = arg.trim().toLowerCase().replace(/[$,_]/g, "").match(/^(\d+(?:\.\d+)?)\s*(k|m|b)?$/);
  if (!m) return null;
  const mult = m[2] === "k" ? 1e3 : m[2] === "m" ? 1e6 : m[2] === "b" ? 1e9 : 1;
  const v = Number(m[1]) * mult;
  return Number.isFinite(v) && v > 0 ? v : null;
}

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

export type Pressure = { buyUsd: number; sellUsd: number; netUsd: number; buyCount: number; sellCount: number; count: number };
export type WhaleSig = { label: string; score: number };

export function pressureLine(p: Pressure | null | undefined, ws: WhaleSig | null | undefined, tf: string) {
  if (!p) return `🐋 Balina ${TF_LABEL[tf] ?? tf}: veri yok`;
  const flow = p.count
    ? `${p.buyCount} alım ${fmtUsd(p.buyUsd)} / ${p.sellCount} satış ${fmtUsd(p.sellUsd)} · net ${signed(p.netUsd)}`
    : "büyük işlem yok";
  return `🐋 Balina ${TF_LABEL[tf] ?? tf}: ${flow}${ws ? ` → <b>${esc(ws.label)}</b>` : ""}`;
}

// Detailed block for one coin and timeframe. `a` is an analyzeCandles() result (or its stored summary).
export function signalBlock(symbol: string, tf: string, a: any, p?: Pressure | null, ws?: WhaleSig | null, prevDir?: string) {
  const lines = [
    `${dirIcon(a.direction)} <b>${symbol}/USDT · ${TF_LABEL[tf] ?? tf} · ${esc(a.direction)}</b>${prevDir ? ` <i>(önceki: ${esc(prevDir)})</i>` : ""}`,
    `Fiyat (mum kapanışı): <b>${fmtPrice(a.entry)}</b>`,
  ];
  if (a.levels && (a.direction === "LONG" || a.direction === "SHORT")) {
    lines.push(`Stop: ${fmtPrice(a.levels.sl)} · Hedef 1: ${fmtPrice(a.levels.tp1)} · Hedef 2: ${fmtPrice(a.levels.tp2)} · Hedef 3: ${fmtPrice(a.levels.tp3)}`);
  } else {
    lines.push("<i>Koşullar oluşmadı — işlem seviyesi yok.</i>");
  }
  const trend = a.e50 > a.e200 ? "yükseliş ↑" : "düşüş ↓";
  const macd = a.macd && a.macd.line > a.macd.signal ? "sinyal üstünde" : "sinyal altında";
  lines.push(`EMA 50/200: ${trend} · MACD: ${macd} · RSI: ${num(a.rsi)} · ATR: ${fmtPrice(a.atr)}`);
  lines.push(`Hacim: ${a.volOK ? "ortalama üstü" : "ortalama altı"} · Piyasa alıcı oranı: %${num((a.takerBuyRatio ?? 0) * 100)}`);
  if (p !== undefined) lines.push(pressureLine(p, ws, tf));
  return lines.join("\n");
}

// One compact line per coin, for overviews.
export function signalLine(symbol: string, a: any | null, ws?: WhaleSig | null) {
  if (!a) return `⚠️ <b>${symbol}</b> veri alınamadı`;
  let s = `${dirIcon(a.direction)} <b>${symbol}</b> ${esc(a.direction)} · ${fmtPrice(a.entry)} · RSI ${num(a.rsi)}`;
  if (a.levels && (a.direction === "LONG" || a.direction === "SHORT")) {
    s += `\n     SL ${fmtPrice(a.levels.sl)} · H1 ${fmtPrice(a.levels.tp1)} · H2 ${fmtPrice(a.levels.tp2)} · H3 ${fmtPrice(a.levels.tp3)}`;
  }
  if (ws) s += `\n     🐋 ${esc(ws.label)}`;
  return s;
}

export type OverviewRow = { symbol: string; a: any | null; ws?: WhaleSig | null };

export function signalsOverview(sections: Array<{ tf: string; rows: OverviewRow[] }>, now = Date.now(), title = "SPOT GÖSTERGE ÖZETİ") {
  const out = [`📊 <b>EMIN AI TRADING — ${esc(title)}</b>`, `<i>${dateTR(now)} (TSİ) · kapanmış mumlar</i>`];
  for (const { tf, rows } of sections) {
    out.push("", `<b>⏱ ${TF_LABEL[tf] ?? tf}</b>`);
    for (const r of rows) out.push(signalLine(r.symbol, r.a, r.ws));
  }
  out.push("", "<i>Spot mumlarla gösterge özeti; işlem sinyali değildir. Vadeli sinyaller için: /sinyal</i>", DISCLAIMER);
  return out.join("\n");
}

export type SignalChange = { symbol: string; tf: string; a: any; prevDir: string; p?: Pressure | null; ws?: WhaleSig | null };

export function signalChangeMessage(changes: SignalChange[]) {
  const out = [`🔔 <b>SİNYAL DEĞİŞİMİ</b>`];
  for (const c of changes) out.push("", signalBlock(c.symbol, c.tf, c.a, c.p, c.ws, c.prevDir));
  out.push("", DISCLAIMER);
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Whales
// ---------------------------------------------------------------------------

export type WhaleRow = { s: string; t: number; side: "BUY" | "SELL"; qty: number; usd: number; px: number };

const qtyFmt = (q: number) => q.toLocaleString("en-US", { maximumFractionDigits: q >= 100 ? 0 : q >= 1 ? 2 : 4 });

export function whaleLine(w: WhaleRow) {
  const side = w.side === "BUY" ? "🟢 ALIM" : "🔴 SATIŞ";
  return `${side} <b>${w.s}</b> ${qtyFmt(w.qty)} ${w.s} · <b>${fmtUsd(w.usd)}</b> @ ${fmtPrice(w.px)} · ${timeTR(w.t)}`;
}

function totalsLine(symbol: string, list: WhaleRow[]) {
  const buys = list.filter((w) => w.side === "BUY");
  const sells = list.filter((w) => w.side === "SELL");
  const sum = (l: WhaleRow[]) => l.reduce((a, w) => a + w.usd, 0);
  return `<b>${symbol}</b>: 🟢 ${buys.length} alım ${fmtUsd(sum(buys))} · 🔴 ${sells.length} satış ${fmtUsd(sum(sells))}`;
}

export type CoinPressure = Record<string, Record<string, { p: Pressure; ws: WhaleSig | null }>>;

export function whaleAlertMessage(whales: WhaleRow[], pressure: CoinPressure, maxRows = 8) {
  const coins = SYMBOLS.filter((s) => whales.some((w) => w.s === s));
  const out = [`🐋 <b>BALİNA HAREKETLERİ</b>`];
  for (const s of coins) out.push(totalsLine(s, whales.filter((w) => w.s === s)));
  out.push("");
  const top = [...whales].sort((a, b) => b.usd - a.usd).slice(0, maxRows);
  for (const w of top) out.push(whaleLine(w));
  if (whales.length > top.length) out.push(`<i>+${whales.length - top.length} işlem daha</i>`);
  out.push("", "<b>Balina baskısı (15 dk / 1 saat)</b>");
  for (const s of coins) {
    const parts = ["15m", "1h"].map((tf) => {
      const x = pressure[s]?.[tf];
      return x ? `${TF_LABEL[tf]} net ${signed(x.p.netUsd)}${x.ws ? ` (${esc(x.ws.label)})` : ""}` : `${TF_LABEL[tf]} —`;
    });
    out.push(`${s}: ${parts.join(" · ")}`);
  }
  out.push("", DISCLAIMER);
  return out.join("\n");
}

export function whaleSummaryMessage(recent: WhaleRow[], pressure: CoinPressure, coverageMin: number, now = Date.now()) {
  const out = [`🐋 <b>BALİNA ÖZETİ</b>`, `<i>${dateTR(now)} (TSİ)</i>`];
  if (coverageMin <= 0) out.push("<i>Sunucu balina kaydı henüz başlamadı; veriler eksik olabilir.</i>");
  else if (coverageMin < 60) out.push(`<i>Balina kaydı ${coverageMin} dakikadır tutuluyor; 1 saatlik veri eksik.</i>`);
  for (const tf of ["15m", "1h"]) {
    out.push("", `<b>⏱ ${TF_LABEL[tf]}</b>`);
    for (const s of SYMBOLS) {
      const x = pressure[s]?.[tf];
      if (!x) {
        out.push(`${s}: veri yok`);
        continue;
      }
      const flow = x.p.count
        ? `🟢 ${x.p.buyCount} · ${fmtUsd(x.p.buyUsd)} / 🔴 ${x.p.sellCount} · ${fmtUsd(x.p.sellUsd)} · net ${signed(x.p.netUsd)}`
        : "büyük işlem yok";
      out.push(`<b>${s}</b>: ${flow}${x.ws ? ` → ${esc(x.ws.label)}` : ""}`);
    }
  }
  out.push("", "<b>Son büyük işlemler</b>");
  if (!recent.length) out.push("<i>Son 1 saatte eşik üstü işlem yok.</i>");
  for (const w of recent.slice(0, 8)) out.push(whaleLine(w));
  out.push(
    "",
    `<i>Eşikler: ${SYMBOLS.map((s) => `${s} ≥ ${fmtUsd(WHALE_THRESHOLDS[s as keyof typeof WHALE_THRESHOLDS])}`).join(", ")}</i>`,
    DISCLAIMER,
  );
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Static texts
// ---------------------------------------------------------------------------

export const HELP = [
  `🤖 <b>EMIN AI TRADING Bot</b>`,
  `BTC, ETH, XRP ve SOL için Binance Vadeli LONG / SHORT / BEKLE sinyalleri, hedef (TP) ve stop (SL) bildirimleri.`,
  ``,
  `<b>Vadeli sinyaller (Binance Futures)</b>`,
  `/sinyal veya /vadeli — 15 dakika ve 1 saat sinyalleri (ayrı mesajlar)`,
  `/sinyal15 — yalnızca 15 dakika`,
  `/sinyal1h — yalnızca 1 saat`,
  `/btc /eth /xrp /sol — coin detayı (giriş, hedefler, stop, göstergeler, balina)`,
  `/performans — kazanç, kayıp ve başarı oranı`,
  ``,
  `<b>Diğer</b>`,
  `/spot — spot piyasa gösterge özeti`,
  `/balina — 15 dk / 1 saat balina baskısı ve son büyük işlemler`,
  `/bakiye — Bitvavo hesap bakiyesi (yalnızca sahip sohbeti, salt okuma)`,
  ``,
  `<b>Bildirimler</b>`,
  `/start — bildirimlere abone ol`,
  `/stop — aboneliği bitir`,
  `/zaman 15m | 1h | hepsi — sinyal bildirimi zaman dilimi`,
  `/sinyal_ac, /sinyal_kapat — vadeli sinyal ve hedef/stop bildirimleri`,
  `/ozet_ac, /ozet_kapat — saatlik vadeli sinyal özeti`,
  `/durum — sistem durumu: bot, Binance Futures taraması, coinler, 15 dk / 1 saat sinyaller, balina takibi, Bitvavo`,
  ``,
  WHALE_ALERTS_OFF_TEXT,
  DISCLAIMER,
].join("\n");

export function settingsText(sub: Subscriber | null, whaleCooldownMin = 60) {
  if (!sub) return "🔕 Bildirim aboneliğin yok. Abone olmak için /start yaz.";
  const tfs = sub.tfs.length === 2 ? "15 dk + 1 saat" : sub.tfs.map((t) => TF_LABEL[t] ?? t).join(", ") || "—";
  const thr = SYMBOLS.map((s) => `${s} ≥ ${fmtUsd(whaleThreshold(s, sub.minWhaleUsd))}`).join(", ");
  return [
    `⚙️ <b>Bildirim ayarların</b>`,
    `Vadeli sinyal ve hedef/stop bildirimleri: <b>${sub.signals ? "AÇIK" : "KAPALI"}</b>`,
    `Zaman dilimi: <b>${tfs}</b>`,
    `Balina bildirimleri: <b>${WHALE_TELEGRAM_ALERTS_ENABLED && sub.whales ? "AÇIK" : "KAPALI"}</b>`,
    `Saatlik sinyal özeti: <b>${sub.summary !== false ? "AÇIK" : "KAPALI"}</b>`,
    ...(WHALE_TELEGRAM_ALERTS_ENABLED
      ? [
          `Balina eşikleri: ${thr}`,
          `Balina spam önleme: aynı coin için en fazla ${whaleCooldownMin} dakikada bir bildirim; aynı işlem tekrar gönderilmez`,
        ]
      : [WHALE_ALERTS_OFF_TEXT]),
  ].join("\n");
}

export const BOT_COMMANDS = [
  { command: "sinyal", description: "Vadeli LONG/SHORT sinyalleri (15 dk ve 1 saat ayrı)" },
  { command: "sinyal15", description: "15 dakika vadeli sinyalleri" },
  { command: "sinyal1h", description: "1 saat vadeli sinyalleri" },
  { command: "vadeli", description: "Vadeli sinyaller (15 dk ve 1 saat ayrı)" },
  { command: "performans", description: "Vadeli sinyal kazanç/kayıp ve başarı oranı" },
  { command: "btc", description: "BTC vadeli analiz" },
  { command: "eth", description: "ETH vadeli analiz" },
  { command: "xrp", description: "XRP vadeli analiz" },
  { command: "sol", description: "SOL vadeli analiz" },
  { command: "spot", description: "Spot piyasa gösterge özeti" },
  { command: "balina", description: "Balina alım/satım özeti" },
  { command: "bakiye", description: "Bitvavo bakiyesi (yalnızca sahip)" },
  { command: "start", description: "Bildirimlere abone ol" },
  { command: "zaman", description: "Bildirim zaman dilimi (15m/1h/hepsi)" },
  { command: "durum", description: "Sistem durumu (bot, tarama, sinyaller, balina, Bitvavo)" },
  { command: "stop", description: "Aboneliği bitir" },
  { command: "yardim", description: "Komut listesi" },
];
