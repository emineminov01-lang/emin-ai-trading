// Whale alert screening for Telegram: only new, important and verified whale orders are pushed,
// each coin at most once per cooldown window (default 60 minutes) per chat, and an order is never
// announced twice. Pure functions, no I/O — the caller keeps the state in telegram/state.
// Analysis and notifications only: nothing here can place, modify or cancel an order.
//
// Whale Telegram notifications are switched off for every chat (PR #23). Whale tracking itself —
// collection, history, pressure analysis and the dashboard — keeps running; only the Telegram push
// is disabled. This is a code constant on purpose: no environment variable, chat setting or bot
// command (/start, /balina_ac) can turn whale notifications back on.
import { SYMBOLS, WHALE_THRESHOLDS, fmtPrice, fmtUsd, whaleKey } from "../../public/js/engine.js";
import { DISCLAIMER, TF_LABEL, dateTR, esc, timeTR, whaleThreshold, type CoinPressure, type WhaleRow } from "./telegram-format.mts";

// The switch itself lives in telegram-format.mts (subscriber defaults and help texts need it too).
export { WHALE_TELEGRAM_ALERTS_ENABLED } from "./telegram-format.mts";

export const DEFAULT_WHALE_COOLDOWN_MIN = 60;
export const WHALE_ALERT_MAX_AGE_MS = 20 * 60_000; // "new": never push whale orders older than this
const MAX_FUTURE_SKEW_MS = 60_000;
// "verified": the order's average price must be within this distance of an independent market price.
export const MAX_PRICE_DEVIATION = 0.03;

// Cooldown per coin in minutes, from WHALE_COOLDOWN_MIN (5–1440). Default 60.
export function whaleCooldownMs(): number {
  const g = globalThis as any;
  const raw = String(g.Netlify?.env?.get?.("WHALE_COOLDOWN_MIN") ?? process.env.WHALE_COOLDOWN_MIN ?? "").trim();
  const n = Number(raw);
  const min = raw && Number.isFinite(n) ? Math.min(1440, Math.max(5, Math.round(n))) : DEFAULT_WHALE_COOLDOWN_MIN;
  return min * 60_000;
}

// ---------------------------------------------------------------------------
// Importance
// ---------------------------------------------------------------------------

export type Severity = { level: 1 | 2 | 3; label: "ORTA" | "YÜKSEK" | "KRİTİK"; icon: string; ratio: number };

// Importance of a USD volume relative to the coin's whale threshold:
//   ORTA 1–2× · YÜKSEK 2–5× · KRİTİK ≥ 5×. Below the threshold it is not important (null).
export function whaleSeverity(symbol: string, usd: number): Severity | null {
  const thr = WHALE_THRESHOLDS[symbol as keyof typeof WHALE_THRESHOLDS];
  if (!thr || !(usd >= thr)) return null;
  const ratio = usd / thr;
  if (ratio >= 5) return { level: 3, label: "KRİTİK", icon: "🔴", ratio };
  if (ratio >= 2) return { level: 2, label: "YÜKSEK", icon: "🟠", ratio };
  return { level: 1, label: "ORTA", icon: "🟡", ratio };
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

export type ScreenResult = { verified: WhaleRow[]; rejected: Array<{ key: string; reason: string }> };

// refPrices: independent market prices per coin (last closed spot candle, futures last price).
// A whale is kept only when it is new (not sent before, not older than 20 minutes, not in the future),
// important (≥ the coin's threshold), internally consistent and priced like the market.
export function screenWhales(
  whales: WhaleRow[],
  refPrices: Record<string, number[]>,
  sent: Set<string>,
  now = Date.now(),
): ScreenResult {
  const verified: WhaleRow[] = [];
  const rejected: Array<{ key: string; reason: string }> = [];
  const seen = new Set<string>();
  for (const w of whales) {
    const key = whaleKey(w);
    const reject = (reason: string) => rejected.push({ key, reason });
    if (sent.has(key) || seen.has(key)) {
      reject("tekrar");
      continue;
    }
    seen.add(key);
    if (!SYMBOLS.includes(w.s) || (w.side !== "BUY" && w.side !== "SELL")) {
      reject("geçersiz");
      continue;
    }
    if (![w.t, w.qty, w.usd, w.px].every(Number.isFinite) || !(w.qty > 0) || !(w.usd > 0) || !(w.px > 0)) {
      reject("eksik veri");
      continue;
    }
    if (w.t < now - WHALE_ALERT_MAX_AGE_MS) {
      reject("eski");
      continue;
    }
    if (w.t > now + MAX_FUTURE_SKEW_MS) {
      reject("zaman hatalı");
      continue;
    }
    if (!whaleSeverity(w.s, w.usd)) {
      reject("eşik altı");
      continue;
    }
    if (Math.abs(w.qty * w.px - w.usd) > w.usd * 0.005) {
      reject("hacim tutarsız");
      continue;
    }
    const refs = (refPrices[w.s] ?? []).filter((p) => Number.isFinite(p) && p > 0);
    if (refs.length && !refs.some((p) => Math.abs(w.px - p) / p <= MAX_PRICE_DEVIATION)) {
      reject("fiyat piyasayla uyuşmuyor");
      continue;
    }
    verified.push(w);
  }
  return { verified, rejected };
}

// ---------------------------------------------------------------------------
// Cooldown (per chat and coin)
// ---------------------------------------------------------------------------

export type CooldownEntry = { at: number; suppressed: number; suppressedUsd: number };
export type CooldownMap = Record<string, CooldownEntry>;

const cdKey = (chatId: number, symbol: string) => `${chatId}:${symbol}`;

// Splits one chat's whales into coins that may be announced now and coins still in their cooldown.
// Announced coins start a new cooldown; whales of a coin in cooldown are counted, never sent later.
export function applyCooldown(whales: WhaleRow[], chatId: number, map: CooldownMap, now: number, cooldownMs: number) {
  const send: WhaleRow[] = [];
  const carried: Record<string, { count: number; usd: number }> = {};
  let suppressed = 0;
  for (const s of SYMBOLS) {
    const mine = whales.filter((w) => w.s === s);
    if (!mine.length) continue;
    const k = cdKey(chatId, s);
    const prev = map[k];
    if (prev && now - prev.at < cooldownMs) {
      prev.suppressed += mine.length;
      prev.suppressedUsd += mine.reduce((a, w) => a + w.usd, 0);
      suppressed += mine.length;
      continue;
    }
    if (prev?.suppressed) carried[s] = { count: prev.suppressed, usd: prev.suppressedUsd };
    map[k] = { at: now, suppressed: 0, suppressedUsd: 0 };
    send.push(...mine);
  }
  return { send, suppressed, carried };
}

export function pruneCooldowns(map: CooldownMap, now: number, cooldownMs: number) {
  for (const [k, v] of Object.entries(map)) {
    // Keep entries with suppressed counts a little longer so the next alert can mention them.
    if (now - v.at >= cooldownMs * (v.suppressed ? 24 : 1)) delete map[k];
  }
  return map;
}

// ---------------------------------------------------------------------------
// Message
// ---------------------------------------------------------------------------

const SEP = "━━━━━━━━━━━━━━━";
const qtyFmt = (q: number) => q.toLocaleString("en-US", { maximumFractionDigits: q >= 100 ? 0 : q >= 1 ? 2 : 4 });
const signed = (v: number) => (v > 0 ? "+" : "") + fmtUsd(v);
const ratioTxt = (r: number) => r.toLocaleString("tr-TR", { maximumFractionDigits: 1 });

export type SideEvent = { side: "BUY" | "SELL"; count: number; usd: number; qty: number; top: WhaleRow; first: number; last: number; severity: Severity };
export type CoinEvent = { symbol: string; buy: SideEvent | null; sell: SideEvent | null; severity: Severity };

function sideEvent(symbol: string, side: "BUY" | "SELL", list: WhaleRow[]): SideEvent | null {
  const l = list.filter((w) => w.s === symbol && w.side === side);
  if (!l.length) return null;
  const usd = l.reduce((a, w) => a + w.usd, 0);
  const top = l.reduce((a, w) => (w.usd > a.usd ? w : a));
  return {
    side,
    count: l.length,
    usd,
    qty: l.reduce((a, w) => a + w.qty, 0),
    top,
    first: Math.min(...l.map((w) => w.t)),
    last: Math.max(...l.map((w) => w.t)),
    severity: whaleSeverity(symbol, usd)!,
  };
}

// One event per coin, with big buys and big sells kept apart. Most important coin first.
export function buildWhaleEvents(whales: WhaleRow[]): CoinEvent[] {
  const out: CoinEvent[] = [];
  for (const s of SYMBOLS) {
    const buy = sideEvent(s, "BUY", whales);
    const sell = sideEvent(s, "SELL", whales);
    if (!buy && !sell) continue;
    const severity = [buy?.severity, sell?.severity].filter(Boolean).reduce((a, b) => (b!.ratio > a!.ratio ? b : a))!;
    out.push({ symbol: s, buy, sell, severity });
  }
  return out.sort((a, b) => b.severity.ratio - a.severity.ratio);
}

function sideBlock(symbol: string, e: SideEvent) {
  const buy = e.side === "BUY";
  const time = e.first === e.last ? `${dateTR(e.last)} · ${timeTR(e.last)}` : `${dateTR(e.first)} · ${timeTR(e.first)} – ${timeTR(e.last)}`;
  return [
    `${buy ? "🟢 <b>BÜYÜK ALIM</b>" : "🔴 <b>BÜYÜK SATIŞ</b>"} · ${e.count} işlem`,
    `   • Yön: <b>${buy ? "ALIM (piyasa alıcısı)" : "SATIŞ (piyasa satıcısı)"}</b>`,
    `   • Hacim: <b>${fmtUsd(e.usd)}</b> (${qtyFmt(e.qty)} ${symbol})`,
    `   • En büyük emir: ${fmtUsd(e.top.usd)} @ ${fmtPrice(e.top.px)}`,
    `   • Zaman: ${time} (TSİ)`,
    `   • Önem derecesi: ${e.severity.icon} <b>${e.severity.label}</b> (eşiğin ${ratioTxt(e.severity.ratio)} katı)`,
  ];
}

export function whaleEventMessage(
  events: CoinEvent[],
  pressure: CoinPressure,
  cooldownMs: number,
  carried: Record<string, { count: number; usd: number }> = {},
  minUsd: number | null = null,
) {
  const out = [`🐋 <b>BALİNA BİLDİRİMİ</b>`];
  for (const ev of events) {
    out.push(SEP, `<b>${esc(ev.symbol)}/USDT</b> · Önem derecesi: ${ev.severity.icon} <b>${ev.severity.label}</b>`);
    if (ev.buy) out.push(...sideBlock(ev.symbol, ev.buy));
    if (ev.sell) out.push(...sideBlock(ev.symbol, ev.sell));
    const parts = ["15m", "1h"].map((tf) => {
      const x = pressure[ev.symbol]?.[tf];
      return x ? `${TF_LABEL[tf]} net ${signed(x.p.netUsd)}${x.ws ? ` (${esc(x.ws.label)})` : ""}` : `${TF_LABEL[tf]} —`;
    });
    out.push(`📊 Balina baskısı: ${parts.join(" · ")}`);
    const c = carried[ev.symbol];
    if (c?.count) out.push(`<i>Önceki bekleme süresinde ${c.count} işlem daha görüldü (${fmtUsd(c.usd)}); ayrıca bildirilmedi.</i>`);
  }
  const min = Math.round(cooldownMs / 60_000);
  const thr = SYMBOLS.filter((s) => events.some((e) => e.symbol === s)).map((s) => `${s} ≥ ${fmtUsd(whaleThreshold(s, minUsd))}`);
  out.push(
    SEP,
    `<i>Doğrulandı: Binance spot işlem verisi, yeni ve eşik üstü (${thr.join(", ")}), fiyat piyasa fiyatıyla uyumlu. Aynı coin için sonraki balina bildirimi en erken ${min} dakika sonra. Özet için /balina</i>`,
    DISCLAIMER,
  );
  return out.join("\n");
}

// Reference prices for verification: last closed spot candle (15m and 1h) and the futures last price.
export function referencePrices(latest: Record<string, any>, futuresPrices: Record<string, { price: number } | null> = {}) {
  const refs: Record<string, number[]> = {};
  for (const s of SYMBOLS) {
    refs[s] = [latest[`${s}-15m`]?.entry, latest[`${s}-1h`]?.entry, futuresPrices[s]?.price].filter(
      (p): p is number => typeof p === "number" && Number.isFinite(p) && p > 0,
    );
  }
  return refs;
}
