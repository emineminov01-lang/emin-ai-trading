// Vision AI for a futures signal: the model reads an image drawn from EXACTLY the closed Binance FUTURES candles
// the signal engine used (same market, timeframe and closed candle), not the spot chart of the chart-AI module.
// The model's reading is independent of the math engine (a separate model looking at the picture); the data
// check then proves it read the right candle (coin, timeframe, close, OHLCV, colour). The Vision AI never decides
// LONG / SHORT on its own: it only passes or warns the soft checklist row and moves the score.
//
// Cost: at most SIGNAL_VISION_PER_RUN call per collector run, only for new signals that already passed every hard
// check, inside the shared daily cap (VISION_DAILY_LIMIT). Time: a strict timeout so the scheduled run stays
// within its limit. When it does not run, the row says why ("çalıştırılmadı: …"); nothing is presented as verified.
//
// Blobs: futures/vision/SYM-TF  latest futures-signal Vision AI result (with its data check)
import { summarizeChart } from "../../public/js/chart-patterns.js";
import { VISION_SCHEMA, candleTimes } from "../../public/js/chart-vision.js";
import { visionDataCheck } from "../../public/js/chart-reliability.js";
import { VISION_SOURCE_FUTURES } from "../../public/js/signal-quality.js";
import { analyzeCandleSet } from "./chart-ai.mts";
import { renderChartPng } from "./chart-image.mts";
import { VISION_DAILY_LIMIT, VISION_MODEL, redact, runVision, takeVisionCredit } from "./chart-vision.mts";
import { writeJSON } from "./store.mts";

export const SIGNAL_VISION_PER_RUN = 1;
export const SIGNAL_VISION_TIMEOUT_MS = 12_000;
// The run must have at least this much time left when the Vision AI starts (scheduled functions: ~30 s).
export const SIGNAL_VISION_START_BEFORE_MS = 12_000;

export const futuresVisionKey = (symbol: string, tf: string) => `futures/vision/${symbol}-${tf}`;

// closed: the closed futures candles of the signal (oldest first, last = signal candle).
export async function futuresSignalVision(sig: any, closed: any[], now = Date.now(), timeoutMs = SIGNAL_VISION_TIMEOUT_MS) {
  const last = closed[closed.length - 1];
  const id = { symbol: sig.symbol, tf: sig.tf, candleOpenTime: last?.openTime, candleCloseTime: last?.closeTime, candle: last ? candleTimes(last.openTime, last.closeTime, sig.tf) : null, source: VISION_SOURCE_FUTURES };
  if (!last || last.openTime !== sig.candleOpenTime) return { ...id, ok: false, error: "sinyal mumu grafikte yok", model: VISION_MODEL, at: now };
  if (!(await takeVisionCredit(now))) return { ...id, ok: false, limited: true, error: `günlük görsel AI limiti (${VISION_DAILY_LIMIT}) doldu`, model: VISION_MODEL, at: now };
  let res: any;
  try {
    const analysis = analyzeCandleSet(closed);
    const { png, meta } = renderChartPng(closed);
    const prev = closed[closed.length - 2];
    const v = await runVision(png, sig.symbol, sig.tf, meta, now, { timeoutMs, market: "Binance vadeli (USDⓈ-M perpetual)" });
    res = {
      ...v,
      ...id,
      schema: VISION_SCHEMA,
      data: {
        market: "Binance vadeli",
        interval: sig.tf,
        imageCandles: meta.candles,
        imageFrom: meta.from,
        imageTo: meta.to,
        imageVersion: meta.version,
        imageLast: meta.last,
        lastClose: meta.lastClose,
        mathClose: analysis.close,
        lastCandleDir: Math.sign(analysis.candle.close - analysis.candle.open),
        prevCandleDir: prev ? Math.sign(prev.close - prev.open) : null,
      },
    };
    if (res.ok) res.dataCheck = visionDataCheck({ ...summarizeChart(analysis), symbol: sig.symbol, candle: analysis.candle }, res, sig.tf, now);
  } catch (e: any) {
    console.error("futures signal vision failed:", redact(e?.message ?? e));
    res = { ...id, ok: false, error: "grafik görüntüsü oluşturulamadı", model: VISION_MODEL, at: now };
  }
  await writeJSON(futuresVisionKey(sig.symbol, sig.tf), { ...res, signalId: sig.id }).catch(() => {});
  return res;
}
