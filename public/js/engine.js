// EMIN AI TRADING — shared analysis engine.
// Runs unchanged in the browser (dashboard) and on the server (Netlify Functions),
// so live signals, stored history and performance tracking all use the same math.
// Analysis only: nothing in this project ever places an order.

export const SYMBOLS = ["BTC", "ETH", "XRP", "SOL"];

// Whale threshold per coin, in USD notional of a single taker order.
export const WHALE_THRESHOLDS = { BTC: 500000, ETH: 250000, XRP: 100000, SOL: 100000 };

export const TIMEFRAMES = { "15m": 15 * 60 * 1000, "1h": 60 * 60 * 1000 };

// Candles kept for analysis. 1000 closed candles give EMA 200 more than enough warm-up.
export const KLINE_LIMIT = 1000;
export const MIN_CANDLES = 260;

// Signal tracking: a signal that has not resolved after this many candles is closed as EXPIRED.
export const EXPIRY_CANDLES = { "15m": 96, "1h": 72 };

// ---------------------------------------------------------------------------
// Candles
// ---------------------------------------------------------------------------

export function parseKlines(raw) {
  return raw.map((k) => ({
    openTime: Number(k[0]),
    open: Number(k[1]),
    high: Number(k[2]),
    low: Number(k[3]),
    close: Number(k[4]),
    volume: Number(k[5]),
    closeTime: Number(k[6]),
    quoteVolume: Number(k[7]),
    trades: Number(k[8]),
    takerBuyBase: Number(k[9]),
    takerBuyQuote: Number(k[10]),
  }));
}

// Binance always returns the still-forming candle last. Signals must only use finished candles.
export function closedOnly(candles, now = Date.now()) {
  return candles.filter((c) => c.closeTime < now);
}

// ---------------------------------------------------------------------------
// Indicators (standard definitions, matching TradingView / Binance charts)
// ---------------------------------------------------------------------------

// EMA seeded with the SMA of the first `period` values. Entries before that are null.
export function emaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let prev = sum / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function ema(values, period) {
  const s = emaSeries(values, period);
  return s[s.length - 1];
}

// Wilder's RSI: SMA of the first `period` gains/losses, then Wilder smoothing.
export function rsiWilder(values, period = 14) {
  if (values.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (period - 1) + (d > 0 ? d : 0)) / period;
    loss = (loss * (period - 1) + (d < 0 ? -d : 0)) / period;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

export function macd(values, fast = 12, slow = 26, signalPeriod = 9) {
  const f = emaSeries(values, fast);
  const s = emaSeries(values, slow);
  const line = [];
  for (let i = 0; i < values.length; i++) if (f[i] !== null && s[i] !== null) line.push(f[i] - s[i]);
  const sig = emaSeries(line, signalPeriod);
  const l = line[line.length - 1];
  const g = sig[sig.length - 1];
  return { line: l, signal: g, hist: l - g };
}

// Wilder's Average True Range.
export function atrWilder(candles, period = 14) {
  if (candles.length <= period) return null;
  const tr = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const pc = candles[i - 1].close;
    tr.push(Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc)));
  }
  let atr = 0;
  for (let i = 0; i < period; i++) atr += tr[i];
  atr /= period;
  for (let i = period; i < tr.length; i++) atr = (atr * (period - 1) + tr[i]) / period;
  return atr;
}

// ---------------------------------------------------------------------------
// Technical signal (closed candles only)
// ---------------------------------------------------------------------------

// Stop loss: beyond the 15-candle swing with a 0.5 ATR buffer, kept between 1 and 3 ATR from entry.
export const STOP = { swingLookback: 15, bufferAtr: 0.5, minAtr: 1, maxAtr: 3 };

export function tradeLevels(direction, entry, atr, swingLow, swingHigh) {
  if (direction !== "LONG" && direction !== "SHORT") return null;
  const raw = direction === "LONG" ? entry - (swingLow - STOP.bufferAtr * atr) : swingHigh + STOP.bufferAtr * atr - entry;
  const risk = Math.min(Math.max(raw, STOP.minAtr * atr), STOP.maxAtr * atr);
  const s = direction === "LONG" ? 1 : -1;
  return { sl: entry - s * risk, tp1: entry + s * risk, tp2: entry + s * 2 * risk, tp3: entry + s * 3 * risk, risk };
}

export function analyzeCandles(closed) {
  if (!Array.isArray(closed) || closed.length < MIN_CANDLES) throw new Error("Veri eksik");
  const closes = closed.map((c) => c.close);
  const volumes = closed.map((c) => c.volume);
  const last = closed[closed.length - 1];
  const e50 = ema(closes, 50);
  const e200 = ema(closes, 200);
  const rsi = rsiWilder(closes, 14);
  const m = macd(closes);
  const atr = atrWilder(closed, 14);
  const avgVol = volumes.slice(-21, -1).reduce((a, b) => a + b, 0) / 20;
  const volOK = last.volume >= avgVol;

  let direction = "BEKLE";
  if (e50 > e200 && m.line > m.signal && rsi > 50 && rsi < 70 && volOK) direction = "LONG";
  if (e50 < e200 && m.line < m.signal && rsi < 50 && rsi > 30 && volOK) direction = "SHORT";

  const swing = closed.slice(-STOP.swingLookback);
  const swingLow = Math.min(...swing.map((c) => c.low));
  const swingHigh = Math.max(...swing.map((c) => c.high));
  const levels = tradeLevels(direction, last.close, atr, swingLow, swingHigh);

  return {
    direction,
    entry: last.close,
    candleOpenTime: last.openTime,
    candleCloseTime: last.closeTime,
    e50,
    e200,
    rsi,
    macd: m,
    atr,
    volOK,
    volume: last.volume,
    avgVol,
    takerBuyRatio: last.volume > 0 ? last.takerBuyBase / last.volume : 0.5,
    buyQuote: last.takerBuyQuote,
    sellQuote: last.quoteVolume - last.takerBuyQuote,
    levels,
    candles: closed.length,
  };
}

// ---------------------------------------------------------------------------
// Whale detection
// ---------------------------------------------------------------------------

// Binance splits one taker order into several aggregated trades when it sweeps price levels.
// All parts share the same timestamp and side, so they are merged back into a single order here.
// Input: raw aggTrade objects { a, p, q, T, m }. m === true means the buyer was the maker → taker SELL.
export function groupTakerOrders(trades) {
  const orders = [];
  let cur = null;
  for (const t of trades) {
    const side = t.m ? "SELL" : "BUY";
    const T = Number(t.T);
    const p = Number(t.p);
    const q = Number(t.q);
    if (cur && cur.T === T && cur.side === side) {
      cur.qty += q;
      cur.usd += p * q;
      cur.lastId = Number(t.a);
      cur.parts += 1;
    } else {
      if (cur) orders.push(cur);
      cur = { T, side, qty: q, usd: p * q, firstId: Number(t.a), lastId: Number(t.a), parts: 1 };
    }
  }
  if (cur) orders.push(cur);
  return orders;
}

export function toWhale(symbol, order) {
  return {
    s: symbol,
    t: order.T,
    side: order.side,
    qty: order.qty,
    usd: order.usd,
    px: order.qty > 0 ? order.usd / order.qty : 0,
    id: order.firstId,
  };
}

export function isWhale(symbol, usd) {
  return usd >= (WHALE_THRESHOLDS[symbol] ?? Infinity);
}

export function whaleKey(w) {
  return `${w.s}-${w.t}-${w.side}`;
}

// ---------------------------------------------------------------------------
// Whale pressure and combined whale signal
// ---------------------------------------------------------------------------

export function whalePressure(whales, symbol, windowMs, now = Date.now()) {
  const from = now - windowMs;
  let buyUsd = 0;
  let sellUsd = 0;
  let buyCount = 0;
  let sellCount = 0;
  for (const w of whales) {
    if (w.s !== symbol || w.t < from || w.t > now) continue;
    if (w.side === "BUY") {
      buyUsd += w.usd;
      buyCount++;
    } else {
      sellUsd += w.usd;
      sellCount++;
    }
  }
  const total = buyUsd + sellUsd;
  return {
    buyUsd,
    sellUsd,
    netUsd: buyUsd - sellUsd,
    count: buyCount + sellCount,
    buyCount,
    sellCount,
    buyRatio: total > 0 ? buyUsd / total : null,
  };
}

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

// Combines whale flow (50%), market taker buy ratio of the last closed candle (30%) and trend (20%).
export function whaleSignal(pressure, analysis) {
  const total = pressure.buyUsd + pressure.sellUsd;
  const whaleImb = total > 0 ? (pressure.buyUsd - pressure.sellUsd) / total : 0;
  const confidence = Math.min(1, pressure.count / 3);
  const taker = analysis ? clamp((analysis.takerBuyRatio - 0.5) * 4, -1, 1) : 0;
  const trend = analysis ? (analysis.e50 > analysis.e200 ? 0.5 : -0.5) + (analysis.macd.line > analysis.macd.signal ? 0.5 : -0.5) : 0;
  const score = 0.5 * whaleImb * confidence + 0.3 * taker + 0.2 * trend;
  let label = "NÖTR";
  let tone = "neutral";
  if (score >= 0.5) [label, tone] = ["GÜÇLÜ ALIM", "buy"];
  else if (score >= 0.2) [label, tone] = ["ALIM", "buy"];
  else if (score <= -0.5) [label, tone] = ["GÜÇLÜ SATIŞ", "sell"];
  else if (score <= -0.2) [label, tone] = ["SATIŞ", "sell"];
  return { score, label, tone, whaleImb, confidence, taker, trend };
}

// ---------------------------------------------------------------------------
// Signal performance tracking
// ---------------------------------------------------------------------------
// Scoring (R = initial risk, entry → stop), same plan as the futures signals:
//   1/3 of the position closes at TP1, 1/3 at TP2 and the rest at TP3 (+2R in total).
//   After TP1 the stop moves to entry, after TP2 to TP1 (profit protection).
//   Stop before TP1 → STOP, −1R. A candle that touches the stop and a target counts the stop first.
//   Opposite signal → REVERSED, not resolved after EXPIRY_CANDLES → EXPIRED: the open part closes
//   at that price; R is what the plan really made, never rounded up.
//
// Records stored before this plan (scoring 1) closed the whole position at TP2 and scored a return to
// entry after TP1 as +1R. Their stored fields are kept as they are; `realR` gives their real result
// (TP1 then entry = 0R, TP2 = +2R, expiry/opposite = R at the exit price) for the statistics.

export const SCORING_VERSION = 2;
export const SPOT_SHARES = [1 / 3, 1 / 3, 1 / 3];

export const SPOT_STATUS_LABEL = {
  OPEN: "AÇIK",
  SL: "STOP",
  BE_TP1: "TP1 + GİRİŞTE KAPANDI",
  PS_TP2: "TP2 + KÂR KORUMA STOPU",
  TP3: "TP3 TAMAMLANDI",
  EXPIRED: "SÜRE DOLDU",
  REVERSED: "TERS SİNYAL",
  TP1: "TP1 → GİRİŞ (eski kural)",
  TP2: "TP2 (eski kural)",
};

const round4 = (x) => Number(x.toFixed(4));
const dirSign = (rec) => (rec.dir === "LONG" ? 1 : -1);
const recRisk = (rec) => (rec.risk > 0 ? rec.risk : Math.abs(rec.entry - rec.sl));

export function newSignalRecord(symbol, tf, a) {
  return {
    id: `${symbol}-${tf}-${a.candleOpenTime}`,
    symbol,
    tf,
    dir: a.direction,
    entry: a.entry,
    sl: a.levels.sl,
    tp1: a.levels.tp1,
    tp2: a.levels.tp2,
    tp3: a.levels.tp3,
    risk: a.levels.risk,
    rr: [1, 2, 3],
    atr: a.atr,
    rsi: a.rsi,
    candleOpenTime: a.candleOpenTime,
    time: a.candleCloseTime,
    status: "OPEN",
    scoring: SCORING_VERSION,
    hits: [false, false, false],
    stop: a.levels.sl,
    tp1Hit: false,
    r: null,
    closedAt: null,
    exit: null,
    bars: 0,
  };
}

// An OPEN record saved by the older tracker (no TP3, no partial exits) continues on the current
// plan. Nothing it already recorded is lost: a TP1 it reached stays reached.
export function upgradeOpenRecord(rec) {
  if (rec.status !== "OPEN" || rec.scoring === SCORING_VERSION) return rec;
  const s = dirSign(rec);
  const risk = recRisk(rec);
  rec.risk = risk;
  if (!Number.isFinite(rec.tp3)) rec.tp3 = rec.entry + s * 3 * risk;
  rec.rr = [rec.tp1, rec.tp2, rec.tp3].map((tp) => round4(Math.abs(tp - rec.entry) / risk));
  rec.hits = [!!rec.tp1Hit, false, false];
  rec.stop = rec.tp1Hit ? rec.entry : rec.sl;
  rec.scoring = SCORING_VERSION;
  return rec;
}

const spotRealized = (rec) => rec.hits.reduce((sum, h, i) => sum + (h ? SPOT_SHARES[i] * rec.rr[i] : 0), 0);
const spotRemaining = (rec) => rec.hits.reduce((sum, h, i) => sum - (h ? SPOT_SHARES[i] : 0), 1);

function closeRecord(rec, status, exit, time) {
  rec.status = status;
  rec.exit = exit;
  rec.closedAt = time;
  rec.r = round4(spotRealized(rec) + spotRemaining(rec) * ((dirSign(rec) * (exit - rec.entry)) / rec.risk));
}

const spotStopStatus = (rec) => (!rec.hits[0] ? "SL" : !rec.hits[1] ? "BE_TP1" : "PS_TP2");

// Advances an OPEN record through closed candles that came after its signal candle.
export function evaluateRecord(rec, closed) {
  if (rec.status !== "OPEN") return rec;
  upgradeOpenRecord(rec);
  const s = dirSign(rec);
  const tps = [rec.tp1, rec.tp2, rec.tp3];
  for (const c of closed) {
    if (c.openTime <= rec.candleOpenTime) continue;
    if (c.openTime <= (rec.lastEval ?? 0)) continue;
    rec.lastEval = c.openTime;
    rec.bars += 1;
    const favorable = s === 1 ? c.high : c.low;
    const adverse = s === 1 ? c.low : c.high;
    // Stop first (conservative when one candle touches both the stop and a target).
    if (s === 1 ? adverse <= rec.stop : adverse >= rec.stop) {
      closeRecord(rec, spotStopStatus(rec), rec.stop, c.closeTime);
      return rec;
    }
    for (let i = 0; i < 3; i++) {
      if (!rec.hits[i] && (s === 1 ? favorable >= tps[i] : favorable <= tps[i])) {
        rec.hits[i] = true;
        if (i === 0) {
          rec.tp1Hit = true;
          rec.stop = rec.entry;
        }
        if (i === 1) rec.stop = rec.tp1;
      }
    }
    if (rec.hits[2]) {
      closeRecord(rec, "TP3", rec.tp3, c.closeTime);
      return rec;
    }
    if (rec.bars >= (EXPIRY_CANDLES[rec.tf] ?? 96)) {
      closeRecord(rec, "EXPIRED", c.close, c.closeTime);
      return rec;
    }
  }
  return rec;
}

export function reverseRecord(rec, price, time) {
  if (rec.status !== "OPEN") return rec;
  upgradeOpenRecord(rec);
  closeRecord(rec, "REVERSED", price, time);
  return rec;
}

// Real result in R of a closed record (null while open or when it cannot be determined).
export function realR(rec) {
  if (!rec || rec.status === "OPEN") return null;
  if (rec.scoring === SCORING_VERSION) return Number.isFinite(rec.r) ? rec.r : null;
  const risk = recRisk(rec);
  switch (rec.status) {
    case "SL":
      return -1;
    case "TP1": // TP1 reached, then the stop at entry closed the whole position
      return 0;
    case "TP2": // whole position closed at TP2
      return 2;
    case "EXPIRED":
    case "REVERSED":
      return Number.isFinite(rec.exit) && risk > 0 ? round4((dirSign(rec) * (rec.exit - rec.entry)) / risk) : null;
    default:
      return Number.isFinite(rec.r) ? rec.r : null;
  }
}

// Which targets a record reached (current and older records).
export function targetHits(rec) {
  if (Array.isArray(rec.hits)) return rec.hits;
  return [!!rec.tp1Hit || rec.status === "TP2", rec.status === "TP2", false];
}

// How a closed spot signal ended (each closed signal exactly once, so these add up to `closed`).
// TP1 / TP2 are older records closed by the earlier rule (TP1 then entry, whole position at TP2).
export const SPOT_EXIT_KINDS = ["SL", "BE_TP1", "PS_TP2", "TP3", "EXPIRED", "REVERSED", "TP1", "TP2"];

// Performance from CLOSED records only: win rate = wins / closed, average R = sum of real R / closed.
// Open records are counted as open and nothing else; a closed record without a real R is `invalid`.
// `exits` = how each closed signal ended (sums to `closed`); tp1–tp3 = targets REACHED (overlapping).
export function performanceStats(records) {
  const st = { total: records.length, open: 0, closed: 0, invalid: 0, wins: 0, losses: 0, flat: 0, tp1: 0, tp2: 0, tp3: 0, sl: 0, stops: 0, expired: 0, reversed: 0, sumR: 0, exits: Object.fromEntries(SPOT_EXIT_KINDS.map((k) => [k, 0])), otherExit: 0 };
  for (const r of records) {
    if (r.status === "OPEN") {
      st.open++;
      continue;
    }
    const R = realR(r);
    if (R === null) {
      st.invalid++;
      continue;
    }
    st.closed++;
    st.sumR += R;
    const h = targetHits(r);
    if (h[0]) st.tp1++;
    if (h[1]) st.tp2++;
    if (h[2]) st.tp3++;
    if (r.status in st.exits) st.exits[r.status]++;
    else st.otherExit++;
    if (r.status === "SL") st.sl++;
    if (r.status === "SL" || r.status === "BE_TP1" || r.status === "PS_TP2" || r.status === "TP1") st.stops++;
    if (r.status === "EXPIRED") st.expired++;
    if (r.status === "REVERSED") st.reversed++;
    if (R > 0) st.wins++;
    else if (R < 0) st.losses++;
    else st.flat++;
  }
  st.exitSum = Object.values(st.exits).reduce((a, b) => a + b, 0) + st.otherExit;
  st.winRate = st.closed ? st.wins / st.closed : null;
  st.avgR = st.closed ? st.sumR / st.closed : null;
  return st;
}

// Read-only check of stored spot records: duplicates, overlapping signals, wrong closes and results.
// Older (scoring 1) records whose stored R differs from their real R are reported as LEGACY_SCORING:
// their stored value is kept, statistics already use `realR`.
export function auditSpot(records) {
  const issues = [];
  const add = (code, id, detail) => issues.push({ code, id, detail });
  const seen = new Map();
  for (const r of records) seen.set(r.id, (seen.get(r.id) ?? 0) + 1);
  for (const [id, n] of seen) if (n > 1) add("DUPLICATE_ID", id, `${n} kez kayıtlı`);
  const groups = new Map();
  for (const r of records) {
    const k = `${r.symbol}-${r.tf}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  for (const [k, list] of groups) {
    const sorted = [...new Map(list.map((r) => [r.id, r])).values()].sort((a, b) => a.time - b.time);
    const open = sorted.filter((r) => r.status === "OPEN");
    if (open.length > 1) add("MULTIPLE_OPEN", k, `${open.length} açık sinyal`);
    for (let i = 1; i < sorted.length; i++) {
      const a = sorted[i - 1];
      if (a.status === "OPEN" || (Number.isFinite(a.closedAt) && a.closedAt > sorted[i].time)) add("OVERLAP", sorted[i].id, `${a.id} kapanmadan yeni sinyal açıldı`);
    }
  }
  const legacy = [];
  for (const r of records) {
    if (r.status === "OPEN") {
      if ((r.r !== null && r.r !== undefined) || (r.exit !== null && r.exit !== undefined)) add("OPEN_WITH_RESULT", r.id, "açık sinyalde sonuç var");
      continue;
    }
    if (!SPOT_EXIT_KINDS.includes(r.status)) add("UNKNOWN_STATUS", r.id, `bilinmeyen durum ${r.status}`);
    const R = realR(r);
    if (R === null) {
      add("MISSING_R", r.id, "kapanmış sinyalin gerçek R değeri hesaplanamıyor");
      continue;
    }
    if (r.scoring === SCORING_VERSION) {
      const h = targetHits(r);
      const want = { SL: [false, false, false], BE_TP1: [true, false, false], PS_TP2: [true, true, false], TP3: [true, true, true] }[r.status];
      if (want && want.some((x, i) => x !== !!h[i])) add("STATUS_HITS_MISMATCH", r.id, `${r.status} durumu ile hedefler uyuşmuyor`);
      const exp = round4(spotRealized({ ...r, hits: h }) + spotRemaining({ ...r, hits: h }) * ((dirSign(r) * (r.exit - r.entry)) / recRisk(r)));
      if (Math.abs(exp - r.r) > 0.001) add("R_MISMATCH", r.id, `kayıtta ${r.r}R, hesaplanan ${exp}R`);
    } else if (Number.isFinite(r.r) && Math.abs(r.r - R) > 0.001) {
      legacy.push(r.id);
    }
  }
  const st = performanceStats(records);
  if (st.exitSum !== st.closed) add("STATS_EXIT_SUM", null, `kapanış nedenleri toplamı ${st.exitSum}, kapanan ${st.closed}`);
  return { ok: issues.length === 0, checked: records.length, issues, legacyScoring: legacy };
}

// ---------------------------------------------------------------------------
// Formatting helpers (shared by dashboard and AI context)
// ---------------------------------------------------------------------------

export function priceDecimals(p) {
  const a = Math.abs(p);
  if (a >= 1000) return 2;
  if (a >= 10) return 3;
  if (a >= 1) return 4;
  return 5;
}

export function fmtPrice(p) {
  if (p === null || p === undefined || !Number.isFinite(p)) return "—";
  const d = priceDecimals(p);
  return p.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}

export function fmtUsd(v) {
  if (!Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(0)}K`;
  return `${sign}$${a.toFixed(0)}`;
}
