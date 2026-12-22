// Indicator blocks of the futures signal cards (display only).
//
// A card shows two groups that belong to different candles, each with its own candle close time:
//   SİNYAL ANI  the values stored with the signal when it was created (never replaced by newer values)
//   GÜNCEL      the engine's latest closed candle, from the same server response
// Every value was computed by the server's futures engine. Nothing is calculated, fetched or stored here.
import { fmtFut } from "./futures.js";
import { isStale, macdView, macdNum } from "./signal-center.js";
import { fmtDateTime } from "./time.js";

const tone = (up) => (up ? "green" : "red");
const row = (label, value, cls = "") => `<tr><td>${label}</td><td class="num ${cls}">${value}</td></tr>`;

// RSI, EMA 50/200 and MACD line / signal / histogram of one candle as table rows. `a`: stored analysis.
export function indicatorRows(symbol, a, extra = {}) {
  if (!a) return "";
  const m = macdView(a.macd);
  const ema = Number.isFinite(a.e50) && Number.isFinite(a.e200) ? tone(a.e50 > a.e200) : "";
  const close = extra.close ?? a.close;
  const atr = extra.atr ?? a.atr;
  return [
    Number.isFinite(close) ? row("Mum kapanış fiyatı", fmtFut(symbol, close)) : "",
    row("RSI 14", Number.isFinite(a.rsi) ? a.rsi.toFixed(1) : "—"),
    row("EMA 50", fmtFut(symbol, a.e50), ema),
    row("EMA 200", fmtFut(symbol, a.e200), ema),
    row("MACD çizgisi", m ? macdNum(m.line) : "—", m ? tone(m.up) : ""),
    row("MACD sinyal çizgisi", m ? macdNum(m.signal) : "—"),
    row("MACD histogram", m ? macdNum(m.hist, true) : "—", m ? tone(m.up) : ""),
    Number.isFinite(atr) ? row("ATR 14", fmtFut(symbol, atr)) : "",
  ].join("");
}

const block = (kind, title, when, note, rows) =>
  `<div class="ind" data-ind="${kind}"><div class="note"><b>${title}</b> <span class="tag neutral">FUTURES</span> · mum kapanışı <b>${when}</b>${note}</div>${rows ? `<table class="compact">${rows}</table>` : ""}</div>`;

// The values the signal was created with. They stay as stored for the whole life of the signal.
export function signalMomentHtml(symbol, rec, date = fmtDateTime) {
  if (!rec) return "";
  const when = Number.isFinite(rec.candleCloseTime) ? date(rec.candleCloseTime + 1) : "kayıtta yok";
  if (!rec.analysis) return block("signal", "SİNYAL ANI", when, " · bu kayıtta gösterge değerleri saklanmamış", "");
  return block("signal", "SİNYAL ANI", when, " · sabit değerler", indicatorRows(symbol, rec.analysis, { atr: rec.atr }));
}

// The engine's latest closed candle of the same market and timeframe.
export function currentIndicatorsHtml(symbol, tf, latest, rec = null, { date = fmtDateTime, now = Date.now() } = {}) {
  const a = latest?.analysis;
  if (!a) return rec ? block("current", "GÜNCEL", "—", " · son mumun değerleri alınamadı", "") : "";
  const same = !!rec && Number.isFinite(rec.candleCloseTime) && rec.candleCloseTime === a.candleCloseTime;
  const note = (same ? " · sinyal mumundan sonra kapanan mum yok" : "") + (isStale(a.candleCloseTime, tf, now) ? ' · <span class="warn">güncel değil</span>' : "");
  const when = Number.isFinite(a.candleCloseTime) ? date(a.candleCloseTime + 1) : "—";
  return block("current", "GÜNCEL · SON KAPANAN MUM", when, note, indicatorRows(symbol, a));
}

// Both blocks of one card. `rec`: the open (or new) signal, null for a BEKLE card.
export function cardIndicators(symbol, tf, latest, rec, opts = {}) {
  const date = opts.date ?? fmtDateTime;
  return {
    signal: signalMomentHtml(symbol, rec, date),
    current: currentIndicatorsHtml(symbol, tf, latest, rec, { ...opts, date }),
    reasonsTitle: rec ? `<div class="note"><b>Sinyal gerekçesi</b> (sinyal anındaki değerler${Number.isFinite(rec.candleCloseTime) ? `, mum kapanışı ${date(rec.candleCloseTime + 1)}` : ""})</div>` : "",
  };
}
