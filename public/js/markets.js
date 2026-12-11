// EMIN AI TRADING — market coverage (shared by the server, the dashboard and the tests).
// Every market names its real data source. A market without a real source is shown as DESTEKLENMİYOR:
// no price, candle or signal is ever made up for it.
//
// Verified against Binance on 2026-12-11 (www.binance.com/fapi/v1/exchangeInfo):
//   XAUUSDT, XAGUSDT, QQQUSDT, SPYUSDT are USDⓈ-M "TRADIFI_PERPETUAL" contracts trading 24/7 with
//   continuous 15m / 1h candles. SPXUSDT is a meme coin (not the S&P 500) and is never used.
//   There is no EUR/USD futures contract; Binance spot EURUSDT (euro vs. USDT) is the closest real pair.
// Analysis only: no order is ever sent.

export const MARKETS = [
  { id: "BTC", name: "Bitcoin", label: "BTC/USDT", kind: "crypto", source: "binance-futures", pair: "BTCUSDT", signals: true, whales: true },
  { id: "ETH", name: "Ethereum", label: "ETH/USDT", kind: "crypto", source: "binance-futures", pair: "ETHUSDT", signals: true, whales: true },
  { id: "XRP", name: "XRP", label: "XRP/USDT", kind: "crypto", source: "binance-futures", pair: "XRPUSDT", signals: true, whales: true },
  { id: "SOL", name: "Solana", label: "SOL/USDT", kind: "crypto", source: "binance-futures", pair: "SOLUSDT", signals: true, whales: true },
  {
    id: "XAU",
    name: "Altın",
    label: "XAU/USD (Altın)",
    kind: "commodity",
    source: "binance-futures",
    pair: "XAUUSDT",
    signals: true,
    whales: false,
    note: "Binance TradFi vadeli kontratı XAUUSDT (USDT fiyatlı, ons altın). Spot altından küçük farklar olabilir.",
  },
  {
    id: "XAG",
    name: "Gümüş",
    label: "XAG/USD (Gümüş)",
    kind: "commodity",
    source: "binance-futures",
    pair: "XAGUSDT",
    signals: true,
    whales: false,
    note: "Binance TradFi vadeli kontratı XAGUSDT (USDT fiyatlı, ons gümüş).",
  },
  {
    id: "QQQ",
    name: "Nasdaq 100",
    label: "Nasdaq 100 / QQQ",
    kind: "index",
    source: "binance-futures",
    pair: "QQQUSDT",
    signals: true,
    whales: false,
    note: "Nasdaq 100 endeksini izleyen QQQ ETF'inin Binance TradFi vadeli kontratı (QQQUSDT). Endeks puanı değil, ETF fiyatıdır.",
  },
  {
    id: "SPY",
    name: "S&P 500",
    label: "S&P 500 / SPY",
    kind: "index",
    source: "binance-futures",
    pair: "SPYUSDT",
    signals: true,
    whales: false,
    note: "S&P 500 endeksini izleyen SPY ETF'inin Binance TradFi vadeli kontratı (SPYUSDT). SPXUSDT bir meme coin'dir, kullanılmaz.",
  },
  {
    id: "EUR",
    name: "EUR/USD",
    label: "EUR/USD (≈ EUR/USDT)",
    kind: "forex",
    source: "binance-spot",
    pair: "EURUSDT",
    signals: false,
    whales: false,
    note: "Binance'te EUR/USD vadeli kontratı yok. EUR/USDT spot paritesi yaklaşık değer olarak gösterilir; bu piyasada sinyal üretilmez.",
  },
];

export const MARKET_BY_ID = Object.fromEntries(MARKETS.map((m) => [m.id, m]));

// Markets whose LONG / SHORT signals come from the Binance Futures engine.
export const SIGNAL_MARKETS = MARKETS.filter((m) => m.signals && m.source === "binance-futures").map((m) => m.id);

// Short Telegram / panel name: "BTC", "ALTIN (XAU)", "NASDAQ 100 (QQQ)", ...
export function marketTitle(id) {
  const m = MARKET_BY_ID[id];
  if (!m || m.kind === "crypto") return String(id);
  return `${m.name.toLocaleUpperCase("tr-TR")} (${id})`;
}

// Data-source health labels shown on the dashboard.
export const SOURCE_STATE_TR = {
  CURRENT: "GÜNCEL",
  DELAYED: "GECİKMELİ",
  STALE: "ESKİ VERİ",
  DOWN: "ULAŞILAMIYOR",
  UNSUPPORTED: "DESTEKLENMİYOR",
};

// Delay of the newest closed candle vs. the candle that should be the newest by the clock.
//   delayMs = now − (close time of the newest closed candle we got)
//   CURRENT when the expected candle is there; DELAYED when one candle behind; STALE beyond that.
export function candleDelay(tfMs, lastOpenTime, now = Date.now()) {
  if (!Number.isFinite(lastOpenTime)) return { state: "DOWN", delayMs: null, behind: null };
  const expectedOpen = Math.floor(now / tfMs) * tfMs - tfMs;
  const behind = Math.max(0, Math.round((expectedOpen - lastOpenTime) / tfMs));
  const delayMs = Math.max(0, now - (lastOpenTime + tfMs));
  return { state: behind === 0 ? "CURRENT" : behind === 1 ? "DELAYED" : "STALE", delayMs, behind };
}
