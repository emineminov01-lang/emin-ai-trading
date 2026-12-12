// KM3 research — BTC 7-day trend from CLOSED daily candles only (no look-ahead).
//
// A UTC day is built from its 24 closed 1h BTC candles. Day d is usable only from the moment its last 1h candle has
// closed, i.e. at (d + 1) · 24 h. A signal decided at the close of 1h candle k (time = openTime_k + 1 h) uses the
// last day that is complete at that time. Example: a 14:00–15:00 signal candle (decided 15:00) uses yesterday; the
// 23:00–24:00 candle closes the day, so a signal on it may use that day.
import { DAY, H, SPEC } from "./spec.mjs";

// Closed UTC days of an hourly series: [{ day, open, high, low, close, closeAt }]. A day is accepted only when it
// has exactly 24 candles that open on 24 different full hours (00:00 … 23:00 UTC, i.e. 24 consecutive hours). A day
// with a missing hour, a repeated hour or a candle that does not open on a full hour is not a daily candle.
export function dailyCandles(candles) {
  const byDay = new Map();
  for (const c of candles) {
    const d = Math.floor(c.openTime / DAY);
    let x = byDay.get(d);
    if (!x) byDay.set(d, (x = { day: d, n: 0, hours: new Set(), bad: false, open: c.open, high: c.high, low: c.low, close: c.close, first: c.openTime, last: c.openTime }));
    x.n++;
    const hour = (c.openTime - d * DAY) / H;
    if (!Number.isInteger(hour) || x.hours.has(hour)) x.bad = true;
    x.hours.add(hour);
    if (c.openTime < x.first) (x.first = c.openTime), (x.open = c.open);
    if (c.openTime >= x.last) (x.last = c.openTime), (x.close = c.close);
    x.high = Math.max(x.high, c.high);
    x.low = Math.min(x.low, c.low);
  }
  return [...byDay.values()]
    .filter((x) => !x.bad && x.n === 24 && x.hours.size === 24)
    .sort((a, b) => a.day - b.day)
    .map((x) => ({ day: x.day, open: x.open, high: x.high, low: x.low, close: x.close, closeAt: (x.day + 1) * DAY }));
}

// Trend known at `decisionTime` (ms). Returns "UP" | "DOWN" | "NEUTRAL" | null (cannot be computed).
export function trendAt(days, decisionTime, variant) {
  if (variant === "NONE") return "ANY";
  // last day with closeAt <= decisionTime (binary search)
  let lo = 0;
  let hi = days.length - 1;
  let j = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (days[m].closeAt <= decisionTime) (j = m), (lo = m + 1);
    else hi = m - 1;
  }
  if (j < 7) return null;
  // the 7 previous days must be consecutive calendar days
  if (days[j].day - days[j - 7].day !== 7) return null;
  const last = days[j].close;
  if (variant === "T1" || variant === "T3") {
    const ref = days[j - 7].close;
    const chg = (last / ref - 1) * 100;
    if (variant === "T3" && Math.abs(chg) < SPEC.trend.variants.T3.neutralPct) return "NEUTRAL";
    return chg > 0 ? "UP" : chg < 0 ? "DOWN" : "NEUTRAL";
  }
  if (variant === "T2") {
    let s = 0;
    for (let i = j - 6; i <= j; i++) s += days[i].close;
    const sma = s / 7;
    return last > sma ? "UP" : last < sma ? "DOWN" : "NEUTRAL";
  }
  throw new Error(`unknown trend variant ${variant}`);
}

// Does a signal direction agree with the trend?
export const trendAllows = (trend, dir) => trend === "ANY" || (trend === "UP" && dir === "LONG") || (trend === "DOWN" && dir === "SHORT");

// Decision time of 1h signal candle k: the moment it closes.
export const decisionTime = (signalOpen) => signalOpen + H;
