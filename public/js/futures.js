// EMIN AI TRADING — Binance USDⓈ-M Futures signal engine (LONG / SHORT / BEKLE).
// Shared by the server (scheduled collector, API, Telegram) and the tests.
// Analysis and notifications only: nothing here places, modifies or cancels an order.
//
// Signal rules (closed candles only, same indicators as the spot engine):
//   LONG : EMA 50 > EMA 200, MACD 12/26/9 line > signal, 50 < RSI 14 < 70, volume ≥ 20-candle average
//   SHORT: EMA 50 < EMA 200, MACD line < signal, 30 < RSI 14 < 50, volume ≥ 20-candle average
// A signal fires only on the candle where the conditions first appear (the previous closed candle
// did not have the same direction), so a lasting trend produces one signal, not one per candle.
//
// Levels (from the real futures last price at signal time, rounded to the contract tick size):
//   risk = distance to the 15-candle swing low/high plus 0.5 ATR, kept between 1 and 3 ATR
//   LONG : SL = entry − risk (rounded down), TPk = entry + k·risk (rounded down), k = 1, 2, 3
//   SHORT: SL = entry + risk (rounded up),   TPk = entry − k·risk (rounded up)
//   Risk/reward of each target = |TPk − entry| / |entry − SL|, computed from the rounded prices.
//
// Tracking (1-minute futures candles after the entry minute):
//   1/3 of the position is closed at TP1, 1/3 at TP2, the rest at TP3. After TP1 the stop moves to
//   entry (breakeven); after TP2 it moves to TP1 (profit protection). A candle that touches the stop
//   is processed before targets (conservative).
//   Not resolved within the validity window → closed at the market price ("SÜRE DOLDU").
//   An opposite signal closes it at the new signal's entry ("TERS SİNYAL").
import { MIN_CANDLES, STOP, TIMEFRAMES, analyzeCandles } from "./engine.js";
import { SIGNAL_MARKETS } from "./markets.js";

// Crypto (BTC, ETH, XRP, SOL) plus the Binance TradFi perpetuals: gold, silver, Nasdaq 100 (QQQ), S&P 500 (SPY).
export const FUTURES_SYMBOLS = SIGNAL_MARKETS;
export const CRYPTO_FUTURES = ["BTC", "ETH", "XRP", "SOL"];

// PRICE_FILTER tickSize of the USDⓈ-M perpetual contracts (Binance /fapi/v1/exchangeInfo, checked 2026-12-11).
export const FUTURES_TICK = { BTC: "0.10", ETH: "0.01", XRP: "0.0001", SOL: "0.01", XAU: "0.01", XAG: "0.01", QQQ: "0.01", SPY: "0.01" };

// How long a signal is tracked before it is closed at market.
export const VALIDITY_MS = { "15m": 4 * 3600_000, "1h": 24 * 3600_000 };
export const VALIDITY_LABEL = { "15m": "4 saat", "1h": "24 saat" };

// Data quality guards: no signal is produced when any of these fail.
export const MAX_SIGNAL_DELAY_MS = { "15m": 10 * 60_000, "1h": 20 * 60_000 }; // candle close → signal
export const MAX_PRICE_AGE_MS = 60_000; // futures last price must be this fresh
export const MAX_ENTRY_DRIFT_ATR = 0.5; // price may not have moved further than this from the candle close

export const TARGET_SHARES = [1 / 3, 1 / 3, 1 / 3];

export const STATUS_LABEL = {
  OPEN: "AÇIK",
  SL: "STOP",
  BE_TP1: "TP1 + GİRİŞTE KAPANDI",
  BE_TP2: "TP2 + GİRİŞTE KAPANDI", // records closed before the TP2 profit-protection stop existed
  PS_TP2: "TP2 + KÂR KORUMA STOPU",
  TP3: "TP3 TAMAMLANDI",
  EXPIRED: "SÜRE DOLDU",
  REVERSED: "TERS SİNYAL",
};

// ---------------------------------------------------------------------------
// Prices and ticks
// ---------------------------------------------------------------------------

const tickDecimals = (tick) => (String(tick).split(".")[1] ?? "").length;

export function roundToTick(price, tick, mode = "nearest") {
  const t = Number(tick);
  const n = price / t;
  const v = mode === "down" ? Math.floor(n + 1e-9) : mode === "up" ? Math.ceil(n - 1e-9) : Math.round(n);
  return Number((v * t).toFixed(tickDecimals(tick)));
}

export function fmtFut(symbol, p) {
  if (p === null || p === undefined || !Number.isFinite(p)) return "—";
  const d = tickDecimals(FUTURES_TICK[symbol] ?? "0.0001");
  return p.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}

export const fmtRR = (rr) => (Number.isFinite(rr) ? `1:${rr.toFixed(2)}` : "—");

// ---------------------------------------------------------------------------
// Levels
// ---------------------------------------------------------------------------

export function futuresLevels(symbol, direction, entryRaw, atr, swingLow, swingHigh) {
  if (direction !== "LONG" && direction !== "SHORT") return null;
  if (!(entryRaw > 0) || !(atr > 0)) return null;
  const tick = FUTURES_TICK[symbol];
  if (!tick) return null;
  const s = direction === "LONG" ? 1 : -1;
  const entry = roundToTick(entryRaw, tick);
  const raw = s === 1 ? entry - (swingLow - STOP.bufferAtr * atr) : swingHigh + STOP.bufferAtr * atr - entry;
  const risk0 = Math.min(Math.max(raw, STOP.minAtr * atr), STOP.maxAtr * atr);
  const sl = roundToTick(entry - s * risk0, tick, s === 1 ? "down" : "up");
  const risk = Number(Math.abs(entry - sl).toFixed(tickDecimals(tick)));
  if (!(risk > 0)) return null;
  const tps = [1, 2, 3].map((k) => roundToTick(entry + s * k * risk, tick, s === 1 ? "down" : "up"));
  const rr = tps.map((tp) => Number((Math.abs(tp - entry) / risk).toFixed(4)));
  const ordered = s === 1 ? sl < entry && entry < tps[0] && tps[0] < tps[1] && tps[1] < tps[2] : sl > entry && entry > tps[0] && tps[0] > tps[1] && tps[1] > tps[2];
  if (!ordered) return null;
  return { entry, sl, tp1: tps[0], tp2: tps[1], tp3: tps[2], risk, riskPct: Number(((risk / entry) * 100).toFixed(4)), rr };
}

// ---------------------------------------------------------------------------
// Reasons (Turkish)
// ---------------------------------------------------------------------------

const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : "—");

export function signalReasons(symbol, a, dir) {
  const up = dir === "LONG";
  const volX = a.avgVol > 0 ? a.volume / a.avgVol : null;
  return [
    `EMA 50 (${fmtFut(symbol, a.e50)}) ${up ? ">" : "<"} EMA 200 (${fmtFut(symbol, a.e200)}): ${up ? "yükseliş" : "düşüş"} trendi`,
    `MACD (${a.macd.line.toPrecision(4)}) sinyal çizgisinin (${a.macd.signal.toPrecision(4)}) ${up ? "üzerinde" : "altında"}: momentum ${up ? "yukarı" : "aşağı"}`,
    `RSI 14: ${f1(a.rsi)} (${up ? "50–70" : "30–50"} aralığında, ${up ? "aşırı alım yok" : "aşırı satım yok"})`,
    `Hacim: son mum 20 mum ortalamasının ${volX ? volX.toFixed(2) : "—"} katı (onaylı)`,
    `ATR 14: ${fmtFut(symbol, a.atr)} · Stop: 15 mum ${up ? "dibinin" : "tepesinin"} 0,5 ATR ${up ? "altı" : "üstü"} (1–3 ATR arası)`,
  ];
}

// Short, plain-Turkish explanation of RSI, EMA, MACD and volume for one analysis (signal or BEKLE).
// `a` needs e50, e200, rsi, macd { line, signal }, volume, avgVol. Returns { ema, rsi, macd, volume }.
export function indicatorNotes(a) {
  if (!a) return null;
  const up = a.e50 > a.e200;
  const macdUp = a.macd && a.macd.line > a.macd.signal;
  const rsi = a.rsi;
  const rsiNote = !Number.isFinite(rsi)
    ? "hesaplanamadı"
    : rsi >= 70
      ? "aşırı alım bölgesi (≥70), geri çekilme riski"
      : rsi <= 30
        ? "aşırı satım bölgesi (≤30), tepki yükselişi riski"
        : rsi > 50
          ? "50'nin üzerinde, alıcılar güçlü"
          : rsi < 50
            ? "50'nin altında, satıcılar güçlü"
            : "nötr (50)";
  const volX = a.avgVol > 0 && Number.isFinite(a.volume) ? a.volume / a.avgVol : null;
  return {
    ema: `EMA 50 ${up ? "EMA 200'ün üzerinde → yükseliş trendi" : "EMA 200'ün altında → düşüş trendi"}`,
    rsi: `${f1(rsi)} → ${rsiNote}`,
    macd: `MACD çizgisi sinyal çizgisinin ${macdUp ? "üzerinde → momentum yukarı" : "altında → momentum aşağı"}`,
    volume: volX === null ? "hesaplanamadı" : `son mum 20 mum ortalamasının ${volX.toFixed(2)} katı → ${volX >= 1 ? "hareket hacimle destekleniyor" : "hacim zayıf, onay yok"}`,
  };
}

// A signal may only be announced when every mandatory field is present and the levels are in the
// right order for its direction (LONG: SL < giriş < TP1 < TP2 < TP3, SHORT: tersi).
export function isCompleteSignal(rec) {
  if (!rec || (rec.dir !== "LONG" && rec.dir !== "SHORT") || !FUTURES_SYMBOLS.includes(rec.symbol) || !VALIDITY_MS[rec.tf]) return false;
  const nums = [rec.entry, rec.sl, rec.tp1, rec.tp2, rec.tp3, rec.risk, rec.time, rec.validUntil];
  if (!nums.every(Number.isFinite) || !(rec.entry > 0) || !(rec.risk > 0)) return false;
  if (!Array.isArray(rec.rr) || rec.rr.length !== 3 || !rec.rr.every(Number.isFinite)) return false;
  return rec.dir === "LONG"
    ? rec.sl < rec.entry && rec.entry < rec.tp1 && rec.tp1 < rec.tp2 && rec.tp2 < rec.tp3
    : rec.sl > rec.entry && rec.entry > rec.tp1 && rec.tp1 > rec.tp2 && rec.tp2 > rec.tp3;
}

// Why there is no signal: which conditions are missing.
export function waitReasons(symbol, a) {
  const up = a.e50 > a.e200;
  const out = [`Trend: EMA 50 ${up ? ">" : "<"} EMA 200 (${up ? "yükseliş" : "düşüş"}) → yalnızca ${up ? "LONG" : "SHORT"} aranır`];
  const macdOK = up ? a.macd.line > a.macd.signal : a.macd.line < a.macd.signal;
  const rsiOK = up ? a.rsi > 50 && a.rsi < 70 : a.rsi < 50 && a.rsi > 30;
  if (!macdOK) out.push(`MACD sinyal çizgisinin ${up ? "altında" : "üzerinde"} (onay yok)`);
  if (!rsiOK) {
    const why = up ? (a.rsi >= 70 ? "aşırı alım (≥70)" : "50'nin altında") : a.rsi <= 30 ? "aşırı satım (≤30)" : "50'nin üzerinde";
    out.push(`RSI ${f1(a.rsi)}: ${why}`);
  }
  if (!a.volOK) out.push(`Hacim 20 mum ortalamasının altında (${a.avgVol > 0 ? (a.volume / a.avgVol).toFixed(2) : "—"}×)`);
  return out;
}

// ---------------------------------------------------------------------------
// Data checks and signal construction
// ---------------------------------------------------------------------------

// Closed candles must be complete, continuous and include the most recently closed candle.
export function checkCandles(closed, tf, now = Date.now()) {
  const ms = TIMEFRAMES[tf];
  if (!Array.isArray(closed) || closed.length < MIN_CANDLES + 1) return { ok: false, reason: "Mum verisi eksik" };
  const expectedOpen = Math.floor(now / ms) * ms - ms;
  const last = closed[closed.length - 1];
  if (last.openTime < expectedOpen) return { ok: false, reason: "Mum verisi eski (son kapanan mum yok)" };
  const recent = closed.slice(-(MIN_CANDLES + 1));
  for (let i = 1; i < recent.length; i++) {
    if (recent[i].openTime - recent[i - 1].openTime !== ms) return { ok: false, reason: "Mum verisinde boşluk var" };
  }
  for (const c of recent) {
    if (![c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) || c.close <= 0) return { ok: false, reason: "Geçersiz mum verisi" };
  }
  return { ok: true, reason: null };
}

export function summarizeAnalysis(a) {
  return {
    direction: a.direction,
    close: a.entry,
    candleOpenTime: a.candleOpenTime,
    candleCloseTime: a.candleCloseTime,
    e50: a.e50,
    e200: a.e200,
    rsi: a.rsi,
    macd: a.macd,
    atr: a.atr,
    volume: a.volume,
    avgVol: a.avgVol,
    volOK: a.volOK,
  };
}

// Evaluates the latest closed candle for one coin/timeframe.
// `closed`: closed futures candles (oldest first). `price`: { price, time } futures last price.
// Returns { state: "SIGNAL" | "BEKLE" | "VERI_YOK", ... }.
export function evaluateFutures(symbol, tf, closed, price, now = Date.now()) {
  const base = { symbol, tf, checkedAt: now };
  const check = checkCandles(closed, tf, now);
  if (!check.ok) return { ...base, state: "VERI_YOK", reasons: [check.reason] };
  const a = analyzeCandles(closed);
  if (![a.e50, a.e200, a.rsi, a.macd?.line, a.macd?.signal, a.atr, a.volume, a.avgVol].every(Number.isFinite) || !(a.atr > 0)) {
    return { ...base, state: "VERI_YOK", reasons: ["Gösterge verisi hesaplanamadı (eksik veri)"] };
  }
  const summary = summarizeAnalysis(a);
  const out = { ...base, analysis: summary, candleOpenTime: a.candleOpenTime };
  if (a.direction === "BEKLE") return { ...out, state: "BEKLE", reasons: waitReasons(symbol, a) };

  const prev = analyzeCandles(closed.slice(0, -1));
  if (prev.direction === a.direction) {
    return { ...out, state: "BEKLE", reasons: [`${a.direction} koşulları önceki mumdan beri sürüyor; yeni giriş sinyali yok`] };
  }
  if (now - a.candleCloseTime > MAX_SIGNAL_DELAY_MS[tf]) {
    return { ...out, state: "BEKLE", reasons: ["Sinyal mumu çok eski; geç giriş önlendi"] };
  }
  if (!price || !(price.price > 0) || !Number.isFinite(price.time) || now - price.time > MAX_PRICE_AGE_MS || price.time - now > MAX_PRICE_AGE_MS) {
    return { ...out, state: "VERI_YOK", reasons: ["Vadeli fiyat verisi eksik veya eski; sinyal gönderilmedi"] };
  }
  if (Math.abs(price.price - a.entry) > MAX_ENTRY_DRIFT_ATR * a.atr) {
    return { ...out, state: "BEKLE", reasons: [`Fiyat sinyal mumunun kapanışından ${MAX_ENTRY_DRIFT_ATR} ATR'den fazla uzaklaştı; geç giriş önlendi`] };
  }
  const swing = closed.slice(-STOP.swingLookback);
  const levels = futuresLevels(
    symbol,
    a.direction,
    price.price,
    a.atr,
    Math.min(...swing.map((c) => c.low)),
    Math.max(...swing.map((c) => c.high)),
  );
  if (!levels) return { ...out, state: "BEKLE", reasons: ["Seviyeler hesaplanamadı"] };
  const time = now;
  return {
    ...out,
    state: "SIGNAL",
    reasons: signalReasons(symbol, a, a.direction),
    signal: {
      id: `${symbol}-${tf}-${a.candleOpenTime}`,
      symbol,
      tf,
      dir: a.direction,
      ...levels,
      atr: a.atr,
      rsi: a.rsi,
      candleOpenTime: a.candleOpenTime,
      candleCloseTime: a.candleCloseTime,
      priceTime: price.time,
      analysis: { e50: a.e50, e200: a.e200, rsi: a.rsi, macd: { line: a.macd.line, signal: a.macd.signal }, volume: a.volume, avgVol: a.avgVol },
      time,
      validUntil: time + VALIDITY_MS[tf],
      reasons: signalReasons(symbol, a, a.direction),
    },
  };
}

// ---------------------------------------------------------------------------
// Tracking
// ---------------------------------------------------------------------------

export function newFuturesRecord(signal) {
  return { ...signal, status: "OPEN", hits: [false, false, false], stop: signal.sl, r: null, pnlPct: null, exit: null, closedAt: null, lastEval: null };
}

const realizedR = (rec) => rec.hits.reduce((sum, h, i) => sum + (h ? TARGET_SHARES[i] * rec.rr[i] : 0), 0);
const remainingShare = (rec) => rec.hits.reduce((sum, h, i) => sum - (h ? TARGET_SHARES[i] : 0), 1);

function close(rec, status, exitPrice, time) {
  const s = rec.dir === "LONG" ? 1 : -1;
  const rest = (s * (exitPrice - rec.entry)) / rec.risk;
  rec.status = status;
  rec.exit = exitPrice;
  rec.closedAt = time;
  rec.r = Number((realizedR(rec) + remainingShare(rec) * rest).toFixed(4));
  rec.pnlPct = Number(((rec.r * rec.risk) / rec.entry * 100).toFixed(4));
}

// Which result a stop hit means: before TP1 a loss, after TP1 breakeven, after TP2 the
// profit-protection stop (at TP1). Records whose TP2 came before that rule keep their stop at entry.
function stopStatus(rec) {
  if (!rec.hits[0]) return "SL";
  if (!rec.hits[1]) return "BE_TP1";
  return rec.stop === rec.tp1 ? "PS_TP2" : "BE_TP2";
}

// Which stop is in force and why: "initial", "breakeven" (entry, after TP1) or "profit" (TP1, after TP2).
export function stopKind(rec, stop = rec.stop ?? rec.sl) {
  if (stop === rec.sl || !rec.hits?.[0]) return "initial";
  if (stop === rec.entry) return "breakeven";
  return "profit";
}

// Advances an OPEN record with closed 1-minute candles. Returns the events that happened.
export function trackFutures(rec, candles1m) {
  const events = [];
  if (rec.status !== "OPEN") return events;
  if (!Array.isArray(rec.hits)) rec.hits = [false, false, false];
  if (!Number.isFinite(rec.stop)) rec.stop = rec.hits[1] ? rec.tp1 : rec.hits[0] ? rec.entry : rec.sl;
  const s = rec.dir === "LONG" ? 1 : -1;
  const firstMinute = Math.ceil(rec.time / 60_000) * 60_000; // first candle fully after the entry
  const tps = [rec.tp1, rec.tp2, rec.tp3];
  for (const c of candles1m) {
    if (c.openTime < firstMinute || c.openTime <= (rec.lastEval ?? -1)) continue;
    rec.lastEval = c.openTime;
    const fav = s === 1 ? c.high : c.low;
    const adv = s === 1 ? c.low : c.high;
    // Stop first (conservative when a candle touches both stop and target).
    if (s === 1 ? adv <= rec.stop : adv >= rec.stop) {
      const stop = rec.stop;
      close(rec, stopStatus(rec), stop, c.closeTime);
      events.push({ type: rec.status, rec, time: c.closeTime, stop });
      return events;
    }
    for (let i = 0; i < 3; i++) {
      if (!rec.hits[i] && (s === 1 ? fav >= tps[i] : fav <= tps[i])) {
        rec.hits[i] = true;
        if (i === 0) rec.stop = rec.entry; // TP1 → stop to entry (breakeven)
        if (i === 1) rec.stop = rec.tp1; // TP2 → profit-protection stop at TP1
        // `stop` is the stop in force right after this event (the record keeps changing later).
        if (i < 2) events.push({ type: `TP${i + 1}`, rec, time: c.closeTime, stop: rec.stop });
      }
    }
    if (rec.hits[2]) {
      close(rec, "TP3", rec.tp3, c.closeTime);
      events.push({ type: "TP3", rec, time: c.closeTime, stop: rec.stop });
      return events;
    }
    if (c.closeTime >= rec.validUntil) {
      close(rec, "EXPIRED", c.close, c.closeTime);
      events.push({ type: "EXPIRED", rec });
      return events;
    }
  }
  return events;
}

export function reverseFutures(rec, price, time) {
  if (rec.status !== "OPEN") return null;
  if (!Array.isArray(rec.hits)) rec.hits = [false, false, false];
  close(rec, "REVERSED", price, time);
  return { type: "REVERSED", rec };
}

// Open profit/loss in R at a given price (for display only).
export function openR(rec, price) {
  if (!(price > 0)) return null;
  const s = rec.dir === "LONG" ? 1 : -1;
  return realizedR(rec) + remainingShare(rec) * ((s * (price - rec.entry)) / rec.risk);
}

// How a closed signal ended. Every closed signal has exactly one exit, so these always add up to
// `closed` (unlike the TP1/TP2/TP3 "reached" counts, which overlap: a signal that reached TP1 and then
// expired counts as TP1 reached AND as SÜRE DOLDU).
export const EXIT_KINDS = ["SL", "BE_TP1", "BE_TP2", "PS_TP2", "TP3", "EXPIRED", "REVERSED"];
export const EXIT_LABEL = {
  SL: "Stop (TP1 öncesi)",
  BE_TP1: "TP1 sonrası stop (giriş)",
  BE_TP2: "TP2 sonrası stop (giriş, eski kural)",
  PS_TP2: "TP2 sonrası stop (TP1)",
  TP3: "TP3",
  EXPIRED: "Süre doldu",
  REVERSED: "Ters sinyal",
};
export const emptyExits = () => Object.fromEntries(EXIT_KINDS.map((k) => [k, 0]));

// R of a closed record recomputed from its own fields (targets reached + exit price):
//   each reached target i adds 1/3 · rr[i]; the part still open closes at `exit`.
export function expectedR(rec) {
  if (!rec || rec.status === "OPEN" || !(rec.risk > 0) || !Number.isFinite(rec.exit) || !Array.isArray(rec.hits) || !Array.isArray(rec.rr)) return null;
  const s = rec.dir === "LONG" ? 1 : -1;
  return Number((realizedR(rec) + remainingShare(rec) * ((s * (rec.exit - rec.entry)) / rec.risk)).toFixed(4));
}

// Performance of a set of records. Only CLOSED signals count towards the result:
//   closed   = every finished signal (STOP, TP1/TP2 then stop, TP3, expiry, opposite signal)
//   winRate  = wins / closed (R > 0), avgR = sum of realised R / closed — open signals are never included
//   exits    = how each closed signal ended (sums to `closed`); `stops` = every stop exit
//              (SL + TP1-sonrası + TP2-sonrası), `sl` = only the initial stop before TP1
//   tp1–tp3  = closed signals that REACHED that target (overlapping counts, not exits); open signals that
//              already hit TP1 are only shown separately as `openTp1`, they are not results yet
// A closed record without a valid R (should never happen) is counted as `invalid` and left out.
export function futuresStats(records) {
  const st = { total: records.length, open: 0, openTp1: 0, closed: 0, invalid: 0, wins: 0, losses: 0, flat: 0, tp1: 0, tp2: 0, tp3: 0, sl: 0, stops: 0, expired: 0, reversed: 0, sumR: 0, sumPct: 0, exits: emptyExits(), otherExit: 0 };
  for (const r of records) {
    if (r.status === "OPEN") {
      st.open++;
      if (r.hits?.[0]) st.openTp1++;
      continue;
    }
    if (!Number.isFinite(r.r)) {
      st.invalid++;
      continue;
    }
    st.closed++;
    st.sumR += r.r;
    st.sumPct += Number.isFinite(r.pnlPct) ? r.pnlPct : 0;
    if (r.hits?.[0]) st.tp1++;
    if (r.hits?.[1]) st.tp2++;
    if (r.hits?.[2]) st.tp3++;
    if (r.status in st.exits) st.exits[r.status]++;
    else st.otherExit++;
    if (r.status === "SL") st.sl++;
    if (r.status === "SL" || r.status === "BE_TP1" || r.status === "BE_TP2" || r.status === "PS_TP2") st.stops++;
    if (r.status === "EXPIRED") st.expired++;
    if (r.status === "REVERSED") st.reversed++;
    if (r.r > 0) st.wins++;
    else if (r.r < 0) st.losses++;
    else st.flat++;
  }
  st.exitSum = Object.values(st.exits).reduce((a, b) => a + b, 0) + st.otherExit;
  st.winRate = st.closed ? st.wins / st.closed : null;
  st.avgR = st.closed ? st.sumR / st.closed : null;
  st.avgPct = st.closed ? st.sumPct / st.closed : null;
  return st;
}

// ---------------------------------------------------------------------------
// Data audit (read only: reports problems, never changes a record)
// ---------------------------------------------------------------------------

const EXIT_PRICE = { SL: "sl", BE_TP1: "entry", BE_TP2: "entry", PS_TP2: "tp1", TP3: "tp3" };
const near = (a, b, tol) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;

// Checks stored futures records for duplicate signals, wrong closes and wrong results.
// Returns { ok, checked, issues: [{ code, id, detail }] }. `now` is only used to flag open signals
// that are well past their validity (tracking has fallen behind).
export function auditFutures(records, now = Date.now()) {
  const issues = [];
  const add = (code, id, detail) => issues.push({ code, id, detail });
  const seen = new Map();
  for (const r of records) seen.set(r.id, (seen.get(r.id) ?? 0) + 1);
  for (const [id, n] of seen) if (n > 1) add("DUPLICATE_ID", id, `${n} kez kayıtlı`);

  // One signal at a time per coin/timeframe: the next one may start only when the previous has closed.
  const groups = new Map();
  for (const r of records) {
    const k = `${r.symbol}-${r.tf}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  for (const [k, list] of groups) {
    const sorted = [...new Map(list.map((r) => [r.id, r])).values()].sort((a, b) => a.time - b.time);
    const open = sorted.filter((r) => r.status === "OPEN");
    if (open.length > 1) add("MULTIPLE_OPEN", k, `${open.length} açık sinyal: ${open.map((r) => r.id).join(", ")}`);
    for (let i = 1; i < sorted.length; i++) {
      const a = sorted[i - 1];
      const b = sorted[i];
      if (a.status !== "OPEN" && Number.isFinite(a.closedAt) && a.closedAt > b.time) {
        add("OVERLAP", b.id, `${a.id} kapanmadan (${new Date(a.closedAt).toISOString()}) yeni sinyal açıldı`);
      }
      if (a.status === "OPEN") add("OVERLAP", b.id, `${a.id} hâlâ açıkken yeni sinyal açıldı`);
    }
  }

  for (const r of records) {
    const hits = Array.isArray(r.hits) ? r.hits : [false, false, false];
    if (!isCompleteSignal(r)) add("INCOMPLETE_LEVELS", r.id, "giriş / stop / TP seviyeleri eksik veya sırası yanlış");
    if ((hits[1] && !hits[0]) || (hits[2] && !hits[1])) add("HITS_ORDER", r.id, `hedef sırası tutarsız ${JSON.stringify(hits)}`);
    if (r.status === "OPEN") {
      if (r.r !== null && r.r !== undefined) add("OPEN_WITH_RESULT", r.id, "açık sinyalde R değeri var");
      if (r.exit !== null && r.exit !== undefined) add("OPEN_WITH_RESULT", r.id, "açık sinyalde çıkış fiyatı var");
      if (hits[2]) add("OPEN_AFTER_TP3", r.id, "TP3 vurulmuş ama sinyal açık");
      if (Number.isFinite(r.validUntil) && now - r.validUntil > 30 * 60_000) add("OPEN_PAST_VALIDITY", r.id, "geçerlilik süresi 30 dakikadan uzun süredir dolmuş, takip gecikmiş");
      continue;
    }
    if (!(r.status in EXIT_LABEL)) add("UNKNOWN_STATUS", r.id, `bilinmeyen durum ${r.status}`);
    const want = {
      SL: [false, false, false],
      BE_TP1: [true, false, false],
      BE_TP2: [true, true, false],
      PS_TP2: [true, true, false],
      TP3: [true, true, true],
    }[r.status];
    if (want && want.some((h, i) => h !== !!hits[i])) add("STATUS_HITS_MISMATCH", r.id, `${r.status} durumu ile hedefler ${JSON.stringify(hits)} uyuşmuyor`);
    if (r.status === "EXPIRED" && hits[2]) add("STATUS_HITS_MISMATCH", r.id, "TP3 vurulmuş ama SÜRE DOLDU olarak kapanmış");
    const tick = Number(FUTURES_TICK[r.symbol] ?? 0) / 2 || 1e-9;
    const field = EXIT_PRICE[r.status];
    if (field && !near(r.exit, r[field], tick)) add("WRONG_EXIT_PRICE", r.id, `${r.status} çıkışı ${field} (${r[field]}) olmalı, kayıtta ${r.exit}`);
    if (!Number.isFinite(r.closedAt) || r.closedAt < r.time) add("BAD_CLOSE_TIME", r.id, "kapanış zamanı eksik veya girişten önce");
    if (r.status === "EXPIRED" && Number.isFinite(r.validUntil) && r.closedAt < r.validUntil) add("EARLY_EXPIRY", r.id, "geçerlilik dolmadan SÜRE DOLDU yazılmış");
    if (r.status !== "EXPIRED" && r.status !== "REVERSED" && Number.isFinite(r.validUntil) && r.closedAt > r.validUntil + 60_000) {
      add("LATE_CLOSE", r.id, "geçerlilik dolduktan sonra stop/hedef ile kapanmış");
    }
    const exp = expectedR(r);
    if (!Number.isFinite(r.r)) add("MISSING_R", r.id, "kapanmış sinyalde R yok");
    else if (exp !== null && Math.abs(exp - r.r) > 0.001) add("R_MISMATCH", r.id, `kayıtta ${r.r}R, hedefler ve çıkıştan hesaplanan ${exp}R`);
  }
  const st = futuresStats(records);
  if (st.exitSum !== st.closed) add("STATS_EXIT_SUM", null, `kapanış nedenleri toplamı ${st.exitSum}, kapanan ${st.closed}`);
  if (st.wins + st.losses + st.flat !== st.closed) add("STATS_WL_SUM", null, "kazanç + kayıp + başa baş ≠ kapanan");
  return { ok: issues.length === 0, checked: records.length, issues };
}

// ---------------------------------------------------------------------------
// Net results after costs, LONG / SHORT split, full performance report
// ---------------------------------------------------------------------------

// Binance USDⓈ-M taker fee (VIP 0) and an assumed slippage, per side. A round trip pays both twice.
export const FUTURES_COSTS = { feePct: 0.05, slippagePct: 0.02 };

// Cost of one round trip expressed in R (share of the initial risk): (2·fee + 2·slippage)% · entry / risk.
export function costR(rec, costs = FUTURES_COSTS) {
  if (!(rec?.risk > 0) || !(rec?.entry > 0)) return null;
  return Number(((((2 * costs.feePct + 2 * costs.slippagePct) / 100) * rec.entry) / rec.risk).toFixed(4));
}

// Real risk/reward of each target from the ROUNDED prices actually sent (entry, stop, TP1–TP3), gross and net of
// round-trip costs (fee + slippage on entry and exit): net = (reward − cost) / (risk + cost). Also the net R/R of the
// whole plan when all three targets are hit (a third closed at each target) and the net loss at the stop.
export function realRiskReward(rec, costs = FUTURES_COSTS) {
  if (!rec || !(rec.entry > 0) || ![rec.sl, rec.tp1, rec.tp2, rec.tp3].every(Number.isFinite)) return null;
  const risk = Math.abs(rec.entry - rec.sl);
  if (!(risk > 0)) return null;
  const cost = (((2 * costs.feePct + 2 * costs.slippagePct) / 100) * rec.entry);
  const r2 = (x) => Number(x.toFixed(2));
  const rewards = [rec.tp1, rec.tp2, rec.tp3].map((tp) => Math.abs(tp - rec.entry));
  const gross = rewards.map((w) => r2(w / risk));
  const net = rewards.map((w) => r2((w - cost) / (risk + cost)));
  const plan = rewards.reduce((sum, w, i) => sum + TARGET_SHARES[i] * w, 0);
  return {
    gross,
    net,
    planNet: r2((plan - cost) / (risk + cost)),
    stopNetR: r2(-(risk + cost) / risk),
    costR: r2(cost / risk),
    costPct: Number(((cost / rec.entry) * 100).toFixed(3)),
    riskPct: Number(((risk / rec.entry) * 100).toFixed(3)),
  };
}

// Net R of a CLOSED signal after costs (null while open: an open signal is never a result).
export function netR(rec, costs = FUTURES_COSTS) {
  if (!rec || rec.status === "OPEN" || !Number.isFinite(rec.r)) return null;
  const c = costR(rec, costs);
  return c === null ? null : Number((rec.r - c).toFixed(4));
}

// futuresStats plus net-of-cost figures: netWins (net R > 0), netWinRate, sumNetR, avgNetR, sumCostR.
export function netStats(records, costs = FUTURES_COSTS) {
  const st = futuresStats(records);
  let n = 0;
  let wins = 0;
  let sumNet = 0;
  let sumCost = 0;
  for (const r of records) {
    const net = netR(r, costs);
    if (net === null) continue;
    n++;
    sumNet += net;
    sumCost += costR(r, costs);
    if (net > 0) wins++;
  }
  return { ...st, netClosed: n, netWins: wins, netWinRate: n ? wins / n : null, sumNetR: Number(sumNet.toFixed(4)), avgNetR: n ? sumNet / n : null, sumCostR: Number(sumCost.toFixed(4)), costs };
}

// Overall, per timeframe, per market, per direction, per market+timeframe and per direction+timeframe.
export function performanceReport(records, symbols = FUTURES_SYMBOLS, costs = FUTURES_COSTS) {
  const tfs = Object.keys(TIMEFRAMES);
  const pick = (f) => netStats(records.filter(f), costs);
  const byTf = Object.fromEntries(tfs.map((tf) => [tf, pick((r) => r.tf === tf)]));
  const bySymbol = Object.fromEntries(symbols.map((s) => [s, pick((r) => r.symbol === s)]));
  const byDir = { LONG: pick((r) => r.dir === "LONG"), SHORT: pick((r) => r.dir === "SHORT") };
  const byDirTf = {};
  for (const d of ["LONG", "SHORT"]) for (const tf of tfs) byDirTf[`${d}-${tf}`] = pick((r) => r.dir === d && r.tf === tf);
  const bySymbolTf = {};
  for (const s of symbols) for (const tf of tfs) bySymbolTf[`${s}-${tf}`] = pick((r) => r.symbol === s && r.tf === tf);
  return { overall: netStats(records, costs), byTf, bySymbol, byDir, byDirTf, bySymbolTf, costs };
}
