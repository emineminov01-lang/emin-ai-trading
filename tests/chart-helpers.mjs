// Shared helpers for the chart AI tests (not a test file itself).

// Candles through price waypoints [[index, price], …]: closes are interpolated linearly, open = previous
// close, wicks of `wick` beyond the body, constant volume (overridable per index).
export function zigzag(points, { start = 0, tf = 900_000, wick = 0.2, volume = 100, vol = {} } = {}) {
  const closes = [];
  for (let k = 0; k < points.length - 1; k++) {
    const [i0, p0] = points[k];
    const [i1, p1] = points[k + 1];
    for (let i = i0; i < i1; i++) closes[i] = p0 + ((p1 - p0) * (i - i0)) / (i1 - i0);
  }
  const [iL, pL] = points[points.length - 1];
  closes[iL] = pL;
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1];
    return candle(start + i * tf, tf, o, Math.max(o, c) + wick, Math.min(o, c) - wick, c, vol[i] ?? volume);
  });
}

export function candle(openTime, tf, open, high, low, close, volume = 100) {
  return { openTime, open, high, low, close, volume, closeTime: openTime + tf - 1, quoteVolume: volume * close, trades: 10, takerBuyBase: volume / 2, takerBuyQuote: (volume * close) / 2 };
}

// Gentle oscillation around `base` so EMA 200 and the other indicators are warmed up.
export function warmup(n = 260, base = 100, amp = 1, period = 20) {
  const pts = [];
  for (let i = 0; i <= n; i += period / 2) pts.push([i, base + ((i / (period / 2)) % 2 === 0 ? -amp : amp)]);
  if (pts[pts.length - 1][0] !== n) pts.push([n, base]);
  return pts;
}

// Deterministic pseudo-random walk (seeded), for leakage and backtest tests.
export function randomCandles(n, { seed = 7, tf = 900_000, start = 1_700_000_000_000 - (1_700_000_000_000 % 900_000), base = 100 } = {}) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const out = [];
  let p = base;
  let drift = 0;
  for (let i = 0; i < n; i++) {
    if (i % 80 === 0) drift = (rnd() - 0.5) * 0.4;
    const o = p;
    p = Math.max(1, p + drift + (rnd() - 0.5) * 1.6);
    const hi = Math.max(o, p) + rnd() * 0.6;
    const lo = Math.min(o, p) - rnd() * 0.6;
    out.push(candle(start + i * tf, tf, o, hi, lo, p, 80 + rnd() * 60 + (rnd() < 0.05 ? 300 : 0)));
  }
  return out;
}

// Fixed, deterministic test clock. The mocked Binance candles (klineRows) are a function of "now", so tests that
// read the real clock got different candles — and a different math decision — depending on the hour they ran.
// 11 Dec 2026 08:20 UTC: 5 min into the 15m candle 08:15–08:30 and 20 min into the 1h candle 08:00–09:00, so no
// candle closes while a test runs. At this time the mocked 1h math engine says LONG (the case that used to fail).
export const FIXED_NOW = Date.UTC(2026, 11, 11, 8, 20, 0);

// Pins Date.now() (server code, mocked Binance, panel code) to `t` for the whole test file; returns the restore
// function. Tests that move the browser clock (Date.now = …) keep working: they restore this pinned clock.
export function pinClock(t = FIXED_NOW) {
  const real = Date.now;
  Date.now = () => t;
  return () => {
    Date.now = real;
  };
}

// Binance /api/v3/klines mock (limit, endTime): prices are a function of the candle index, so pages
// are consistent with each other. The still-forming candle is included last, like Binance.
export function klineRows(interval, limit, endTime, now = Date.now()) {
  const ms = interval === "1h" ? 3_600_000 : 900_000;
  const lastOpen = Math.floor(Math.min(endTime ?? now, now) / ms) * ms;
  const rows = [];
  for (let k = limit - 1; k >= 0; k--) {
    const t = lastOpen - k * ms;
    const idx = t / ms;
    const px = (j) => 100 + 8 * Math.sin(j / 37) + 3 * Math.sin(j / 11) + 1.5 * Math.sin(j * 1.7);
    const o = px(idx - 1);
    const c = px(idx);
    const v = 100 + 60 * Math.abs(Math.sin(idx * 0.77)) + (idx % 29 === 0 ? 400 : 0);
    rows.push([t, o, Math.max(o, c) + 0.3, Math.min(o, c) - 0.3, c, v, t + ms - 1, v * c, 50, v * (c > o ? 0.6 : 0.4), v * c * 0.5]);
  }
  return rows;
}
