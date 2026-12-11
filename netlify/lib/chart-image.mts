// Candlestick chart → PNG, server side, no dependencies (node:zlib only).
// Draws the last N closed candles, EMA 20/50/200 and volume, with price labels on the right axis, and a close-up
// panel of the newest closed candles to the right of the axis.
// Support/resistance and patterns found by the math engine are deliberately NOT drawn, so the Vision
// model reads the raw chart and the two analyses stay independent.
import { deflateSync } from "node:zlib";
import { emaSeries, priceDecimals } from "../../public/js/engine.js";

// Main chart (candles, EMA, volume, price axis) is MAIN_W wide; the close-up panel of the newest candles is
// drawn to its right (ZOOM_W), so the main chart layout is unchanged.
export const MAIN_W = 1000;
export const ZOOM_W = 200;
export const CHART_W = MAIN_W + ZOOM_W;
export const CHART_H = 600;
export const CHART_CANDLES = 120;
// Version of the drawn image (stored with every Vision AI result).
//   2 = the newest closed candle is marked (highlighted column, white triangle, empty space up to the price axis),
//       so the model reads that candle and not the one before it.
//   3 = (PR #21) candles are drawn over the EMA lines, so a line never covers a small body; a close-up panel on the
//       right shows the last ZOOM_CANDLES candles on their own price scale, so the colour of a very small body
//       (e.g. BTC 15m 2026-12-11 07:00 UTC: −0.037 %, 3 px in the main chart) is clearly visible.
export const CHART_VERSION = 3;
// Candles in the close-up panel (the newest closed candle is the rightmost one) and their minimum body height.
export const ZOOM_CANDLES = 6;
export const ZOOM_MIN_BODY_PX = 4;
// Empty candle slots kept between the newest closed candle and the price axis.
export const RIGHT_GAP_SLOTS = 3;

type RGB = [number, number, number];
const BG: RGB = [11, 18, 16];
const GRID: RGB = [30, 44, 36];
const UP: RGB = [57, 232, 121];
const DOWN: RGB = [255, 98, 98];
const TEXT: RGB = [200, 216, 206];
// Column behind the newest closed candle and the triangle that points at it.
export const LAST_BAND: RGB = [30, 38, 64];
export const LAST_MARK: RGB = [255, 255, 255];
const LAST_DASH: RGB = [150, 160, 170];
export const LINE_COLORS = { ema20: [245, 197, 66] as RGB, ema50: [74, 163, 255] as RGB, ema200: [199, 125, 255] as RGB };

// ---------------------------------------------------------------------------
// PNG encoding
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

export function encodePng(w: number, h: number, rgb: Uint8Array) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0; // filter: none
    Buffer.from(rgb.buffer, rgb.byteOffset + y * w * 3, w * 3).copy(raw, y * (w * 3 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------
// Raster canvas
// ---------------------------------------------------------------------------

// 3×5 digits for the price axis.
const FONT: Record<string, string[]> = {
  "0": ["111", "101", "101", "101", "111"],
  "1": ["010", "110", "010", "010", "111"],
  "2": ["111", "001", "111", "100", "111"],
  "3": ["111", "001", "111", "001", "111"],
  "4": ["101", "101", "111", "001", "001"],
  "5": ["111", "100", "111", "001", "111"],
  "6": ["111", "100", "111", "101", "111"],
  "7": ["111", "001", "010", "010", "010"],
  "8": ["111", "101", "111", "101", "111"],
  "9": ["111", "101", "111", "001", "111"],
  ".": ["000", "000", "000", "000", "010"],
  "-": ["000", "000", "111", "000", "000"],
};

function canvas(w: number, h: number, bg: RGB) {
  const px = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) px.set(bg, i * 3);
  const set = (x: number, y: number, c: RGB) => {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    px.set(c, (y * w + x) * 3);
  };
  const rect = (x0: number, y0: number, x1: number, y1: number, c: RGB) => {
    const [ax, bx] = [Math.round(Math.min(x0, x1)), Math.round(Math.max(x0, x1))];
    const [ay, by] = [Math.round(Math.min(y0, y1)), Math.round(Math.max(y0, y1))];
    for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) set(x, y, c);
  };
  const line = (x0: number, y0: number, x1: number, y1: number, c: RGB, thick = 1) => {
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))));
    const r = Math.floor(thick / 2);
    for (let s = 0; s <= steps; s++) {
      const x = x0 + ((x1 - x0) * s) / steps;
      const y = y0 + ((y1 - y0) * s) / steps;
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) set(x + dx, y + dy, c);
    }
  };
  const text = (x: number, y: number, str: string, c: RGB, scale = 2) => {
    let cx = x;
    for (const ch of str) {
      const g = FONT[ch];
      if (g) for (let gy = 0; gy < 5; gy++) for (let gx = 0; gx < 3; gx++) if (g[gy][gx] === "1") rect(cx + gx * scale, y + gy * scale, cx + gx * scale + scale - 1, y + gy * scale + scale - 1, c);
      cx += 4 * scale;
    }
  };
  return { px, set, rect, line, text };
}

const niceStep = (range: number, target = 8) => {
  const raw = range / target;
  const p = 10 ** Math.floor(Math.log10(raw));
  const m = raw / p;
  return (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p;
};
const stepDecimals = (step: number) => Math.max(0, Math.min(8, Math.ceil(-Math.log10(step) - 1e-9)));

// `last` = OHLCV of the newest closed candle exactly as drawn (compared with Binance by the data check);
// `zoom` = where the close-up panel is and where its newest candle is drawn.
export type ChartLast = { openTime: number; closeTime: number; open: number; high: number; low: number; close: number; volume: number; dir: number };
export type ChartZoom = { x0: number; x1: number; top: number; bottom: number; candles: number; lastX: number; bodyTop: number; bodyBottom: number; min: number; max: number };
export type ChartMeta = { candles: number; from: number; to: number; min: number; max: number; gridPrices: number[]; lastClose: number; width: number; height: number; version: number; lastX: number; markAbove: boolean; plotR: number; last: ChartLast; zoom: ChartZoom };

// `candles`: closed candles, oldest first (at least 200 recommended so EMA 200 is drawn).
export function renderChartPng(all: any[], n = CHART_CANDLES, w = CHART_W, h = CHART_H): { png: Buffer; meta: ChartMeta } {
  const mainW = w - ZOOM_W;
  if (!Array.isArray(all) || all.length < 2) throw new Error("Grafik için mum yok");
  const closes = all.map((c) => c.close);
  const lines = { ema20: emaSeries(closes, 20), ema50: emaSeries(closes, 50), ema200: emaSeries(closes, 200) };
  const start = Math.max(0, all.length - n);
  const cs = all.slice(start);
  const cv = canvas(w, h, BG);
  const axisW = 92;
  const plotL = 8;
  const plotR = mainW - axisW;
  const priceT = 12;
  const priceB = Math.round(h * 0.76);
  const volT = priceB + 14;
  const volB = h - 10;
  let min = Math.min(...cs.map((c) => c.low));
  let max = Math.max(...cs.map((c) => c.high));
  for (const k of Object.keys(lines) as Array<keyof typeof lines>) {
    for (let i = start; i < all.length; i++) {
      const v = lines[k][i];
      if (v !== null && v > 0) {
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
    }
  }
  const pad = (max - min) * 0.04 || max * 0.01;
  min -= pad;
  max += pad;
  const y = (p: number) => priceB - ((p - min) / (max - min)) * (priceB - priceT);
  // RIGHT_GAP_SLOTS empty slots after the newest closed candle: it never touches the axis line or the label.
  const slot = (plotR - plotL) / (cs.length + RIGHT_GAP_SLOTS);
  const xc = (i: number) => plotL + slot * (i + 0.5);

  // Grid + price labels.
  const step = niceStep(max - min);
  const dec = stepDecimals(step);
  const gridPrices: number[] = [];
  for (let p = Math.ceil(min / step) * step; p <= max; p += step) {
    const gy = y(p);
    cv.line(plotL, gy, plotR, gy, GRID);
    cv.text(plotR + 8, gy - 5, p.toFixed(dec), TEXT, 2);
    gridPrices.push(Number(p.toFixed(dec)));
  }
  for (let i = 0; i < cs.length; i += 10) cv.line(xc(i), priceT, xc(i), volB, GRID);
  cv.line(plotR, priceT, plotR, volB, GRID);
  cv.line(plotL, priceB + 6, plotR, priceB + 6, GRID);

  // Newest closed candle: highlighted column over the price and volume area (drawn under the candles).
  const last = cs[cs.length - 1];
  const lastX = xc(cs.length - 1);
  cv.rect(lastX - slot / 2, priceT, lastX + slot / 2, volB, LAST_BAND);

  // Volume.
  const maxVol = Math.max(...cs.map((c) => c.volume)) || 1;
  const bodyW = Math.max(1, Math.floor(slot * 0.7));
  cs.forEach((c, i) => {
    const col = c.close >= c.open ? UP : DOWN;
    const vh = (c.volume / maxVol) * (volB - volT);
    cv.rect(xc(i) - bodyW / 2, volB - vh, xc(i) + bodyW / 2 - 1, volB, col.map((v) => Math.round(v * 0.55)) as RGB);
  });

  // EMA lines, drawn before (under) the candles: a line never covers a candle body.
  for (const k of Object.keys(lines) as Array<keyof typeof lines>) {
    let prev: [number, number] | null = null;
    for (let i = 0; i < cs.length; i++) {
      const v = lines[k][start + i];
      if (v === null) {
        prev = null;
        continue;
      }
      const pt: [number, number] = [xc(i), y(v)];
      if (prev) cv.line(prev[0], prev[1], pt[0], pt[1], LINE_COLORS[k], 2);
      prev = pt;
    }
  }

  // Candles.
  cs.forEach((c, i) => {
    const col = c.close >= c.open ? UP : DOWN;
    cv.line(xc(i), y(c.high), xc(i), y(c.low), col);
    const top = y(Math.max(c.open, c.close));
    const bot = y(Math.min(c.open, c.close));
    cv.rect(xc(i) - bodyW / 2, top, xc(i) + bodyW / 2 - 1, Math.max(bot, top + 1), col);
  });

  // White triangle pointing at the newest closed candle: above its high, or below its low when there is no room.
  const markAbove = y(last.high) - 14 >= priceT;
  for (let r = 0; r < 6; r++) {
    const yy = markAbove ? y(last.high) - 4 - r : y(last.low) + 4 + r;
    cv.rect(lastX - r, yy, lastX + r, yy, LAST_MARK);
  }

  // Last close marker on the axis, joined to the newest closed candle by a dashed line.
  const ly = y(last.close);
  for (let x = lastX + bodyW / 2 + 2; x < plotR; x += 6) cv.rect(x, ly, Math.min(x + 2, plotR - 1), ly, LAST_DASH);
  cv.rect(plotR + 2, ly - 8, mainW - 2, ly + 8, last.close >= last.open ? UP : DOWN);
  cv.text(plotR + 6, ly - 5, last.close.toFixed(Math.max(dec, priceDecimals(last.close))), BG, 2);

  const zoom = drawZoom(cv, cs.slice(-ZOOM_CANDLES), mainW + 8, w - 8, priceT, priceB);

  return {
    png: encodePng(w, h, cv.px),
    meta: {
      candles: cs.length,
      from: cs[0].openTime,
      to: last.closeTime,
      min,
      max,
      gridPrices,
      lastClose: last.close,
      width: w,
      height: h,
      version: CHART_VERSION,
      lastX: Math.round(lastX),
      markAbove,
      plotR,
      last: { openTime: last.openTime, closeTime: last.closeTime, open: last.open, high: last.high, low: last.low, close: last.close, volume: last.volume, dir: Math.sign(last.close - last.open) },
      zoom,
    },
  };
}

// Close-up panel: the last candles (newest closed candle rightmost, highlighted and marked like in the main chart)
// on their own price scale, framed and separate from the main chart. No EMA lines, no labels: only the candles, so
// the colour of a small body cannot be hidden or confused. A body that is not exactly flat is at least
// ZOOM_MIN_BODY_PX high; a doji (open = close) stays a thin line.
function drawZoom(cv: ReturnType<typeof canvas>, zs: any[], x0: number, x1: number, top: number, bottom: number): ChartZoom {
  cv.line(x0, top, x1, top, TEXT);
  cv.line(x0, bottom, x1, bottom, TEXT);
  cv.line(x0, top, x0, bottom, TEXT);
  cv.line(x1, top, x1, bottom, TEXT);
  let lo = Math.min(...zs.map((c) => c.low));
  let hi = Math.max(...zs.map((c) => c.high));
  const pad = (hi - lo) * 0.12 || hi * 0.001 || 1;
  lo -= pad;
  hi += pad;
  const iT = top + 26;
  const iB = bottom - 8;
  const zy = (p: number) => iB - ((p - lo) / (hi - lo)) * (iB - iT);
  const slot = (x1 - x0 - 8) / zs.length;
  const zx = (k: number) => x0 + 4 + slot * (k + 0.5);
  const bw = Math.max(3, Math.floor(slot * 0.6));
  const lastX = zx(zs.length - 1);
  cv.rect(lastX - slot / 2 + 1, top + 1, lastX + slot / 2 - 1, bottom - 1, LAST_BAND);
  let bodyTop = 0;
  let bodyBottom = 0;
  zs.forEach((c, k) => {
    const col = c.close >= c.open ? UP : DOWN;
    const x = zx(k);
    cv.line(x, zy(c.high), x, zy(c.low), col, 2);
    let t = zy(Math.max(c.open, c.close));
    let b = zy(Math.min(c.open, c.close));
    if (c.close !== c.open && b - t < ZOOM_MIN_BODY_PX) {
      const mid = (t + b) / 2;
      t = mid - ZOOM_MIN_BODY_PX / 2;
      b = mid + ZOOM_MIN_BODY_PX / 2;
    }
    cv.rect(x - bw / 2, t, x + bw / 2 - 1, Math.max(b, t + 1), col);
    if (k === zs.length - 1) {
      bodyTop = Math.round(t);
      bodyBottom = Math.round(Math.max(b, t + 1));
    }
  });
  // White triangle above the newest candle (room is kept at the top of the panel).
  const last = zs[zs.length - 1];
  for (let r = 0; r < 7; r++) {
    const yy = zy(last.high) - 5 - r;
    cv.rect(lastX - r, yy, lastX + r, yy, LAST_MARK);
  }
  return { x0, x1, top, bottom, candles: zs.length, lastX: Math.round(lastX), bodyTop, bodyBottom, min: lo, max: hi };
}
