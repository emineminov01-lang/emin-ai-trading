// GET  /api/commentary — latest cached Turkish AI market commentary.
// POST /api/commentary — generate commentary for the current 15-minute window (cached; daily cap).
// The prompt is built only from server-side market data, never from visitor input. Analysis only.
// Members with the "aiCommentary" feature (PRO, PREMIUM) and panel operators; a generation counts against the
// member's daily AI limit and the site-wide daily cap (both atomic), and only one generation runs at a time.
import { consumeAi, featureOnly, refundAi } from "../lib/membership.mts";
import type { Config } from "@netlify/functions";
import { GoogleGenAI } from "@google/genai";
import {
  SYMBOLS,
  TIMEFRAMES,
  WHALE_THRESHOLDS,
  analyzeCandles,
  closedOnly,
  fmtPrice,
  fmtUsd,
  whalePressure,
  whaleSignal,
} from "../../public/js/engine.js";
import { klines, tickers24h } from "../lib/binance.mts";
import { dayKey, emptyState, readJSON, recentWhales, updateJSON, withLock, writeJSON, type CollectorState } from "../lib/store.mts";

// Cheapest capable model on AI Gateway ($0.25 / 1M input, $1.50 / 1M output tokens).
const MODEL = "gemini-3.1-flash-lite";
const DAILY_LIMIT = 20;
const WINDOW_MS = 15 * 60 * 1000;

const SYSTEM = `Sen EMIN AI TRADING panelinin kripto piyasa analistisin. Yalnızca Türkçe yaz.
Kurallar:
- Sadece sana verilen verileri kullan; fiyat, haber veya olay uydurma.
- Bu bir analiz aracıdır: alım/satım emri verme, "al" / "sat" talimatı ya da yatırım tavsiyesi verme. Kaldıraç önerme.
- Teknik sinyalleri (EMA 50/200, MACD, Wilder RSI 14, ATR) ve balina akışını (büyük alım/satım emirleri, 15 dk ve 1 saat baskı) birlikte yorumla; çelişkileri açıkça belirt.
- Balina verisinin kapsamı sınırlıysa bunu söyle.
Biçim (düz metin, en fazla ~220 kelime):
GENEL GÖRÜNÜM: 1-2 cümle
BTC: 1-2 cümle
ETH: 1-2 cümle
XRP: 1-2 cümle
SOL: 1-2 cümle
BALİNA AKTİVİTESİ: 1-2 cümle
RİSKLER: 1-2 cümle
Son satır: "Bu yorum yatırım tavsiyesi değildir."`;

type Commentary = { text: string; createdAt: number; windowStart: number; model: string };

const fmtR = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : x.toFixed(d));

async function buildContext(now: number) {
  const [tickers, whales, state] = await Promise.all([
    tickers24h(SYMBOLS),
    recentWhales(1),
    readJSON<CollectorState>("state", emptyState()),
  ]);
  const analyses: Record<string, any> = {};
  await Promise.all(
    SYMBOLS.flatMap((s) =>
      Object.keys(TIMEFRAMES).map(async (tf) => {
        try {
          analyses[`${s}-${tf}`] = analyzeCandles(closedOnly(await klines(s, tf), now));
        } catch {
          analyses[`${s}-${tf}`] = null;
        }
      }),
    ),
  );
  const coverageMin = state.coverageFrom ? Math.round((now - state.coverageFrom) / 60000) : 0;
  const lines: string[] = [`Zaman (UTC): ${new Date(now).toISOString()}`];
  lines.push(
    `Balina eşikleri: ${SYMBOLS.map((s) => `${s} ≥ ${fmtUsd(WHALE_THRESHOLDS[s as keyof typeof WHALE_THRESHOLDS])}`).join(", ")}. ` +
      (coverageMin > 0 ? `Balina kaydı ${coverageMin} dakikadır tutuluyor.` : "Sunucu balina kaydı henüz yok; balina verisi eksik."),
  );
  for (const s of SYMBOLS) {
    const t = tickers.find((x) => x.symbol === `${s}USDT`);
    lines.push(`\n${s}/USDT fiyat ${t ? fmtPrice(Number(t.lastPrice)) : "—"}, 24s değişim ${t ? Number(t.priceChangePercent).toFixed(2) : "—"}%`);
    for (const [tf, ms] of Object.entries(TIMEFRAMES)) {
      const a = analyses[`${s}-${tf}`];
      const p = whalePressure(whales, s, ms, now);
      const ws = whaleSignal(p, a);
      if (!a) {
        lines.push(`  ${tf}: veri alınamadı`);
        continue;
      }
      lines.push(
        `  ${tf} (son kapanan mum): teknik sinyal ${a.direction}; EMA50 ${fmtPrice(a.e50)} / EMA200 ${fmtPrice(a.e200)}; ` +
          `RSI ${fmtR(a.rsi, 1)}; MACD ${a.macd.line > a.macd.signal ? "sinyal üstünde" : "sinyal altında"}; ATR ${fmtPrice(a.atr)}; ` +
          `hacim ${a.volOK ? "ortalama üstü" : "ortalama altı"}; piyasa alıcı oranı %${(a.takerBuyRatio * 100).toFixed(1)}; ` +
          `balina ${tf}: ${p.buyCount} alım ${fmtUsd(p.buyUsd)}, ${p.sellCount} satış ${fmtUsd(p.sellUsd)}, net ${fmtUsd(p.netUsd)}; ` +
          `balina sinyali ${ws.label} (skor ${ws.score.toFixed(2)})`,
      );
    }
  }
  return lines.join("\n");
}

export default featureOnly("aiCommentary", async (req: Request, user) => {
  const now = Date.now();
  const latest = await readJSON<Commentary | null>("commentary/latest", null, true);

  if (req.method === "GET") {
    return Response.json({ commentary: latest, model: MODEL, dailyLimit: DAILY_LIMIT });
  }
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const windowStart = Math.floor(now / WINDOW_MS) * WINDOW_MS;
  if (latest && latest.windowStart === windowStart) {
    return Response.json({ commentary: latest, cached: true, model: MODEL });
  }

  const credit = await consumeAi(user, now);
  if (!credit.ok) return Response.json({ commentary: latest, error: "Günlük AI kullanım limitiniz doldu." }, { status: 429 });
  const run = await withLock("commentary", 60_000, () => generate(now, windowStart, latest));
  if (!run.locked) {
    await refundAi(user, now);
    return Response.json({ commentary: latest, error: "AI yorumu şu anda oluşturuluyor; birkaç saniye sonra yenileyin." }, { status: 409 });
  }
  if (run.value.status !== 200 || run.value.cached) await refundAi(user, now);
  const { status, ...body } = run.value;
  return Response.json(body, { status });
});

async function generate(now: number, windowStart: number, latest: Commentary | null): Promise<Record<string, any> & { status: number }> {
  // Another instance may have generated this window while this request waited for the lock.
  const again = await readJSON<Commentary | null>("commentary/latest", null, true);
  if (again && again.windowStart === windowStart) return { status: 200, commentary: again, cached: true, model: MODEL };
  // Site-wide daily cap, counted atomically.
  let allowed = false;
  await updateJSON<number>(`commentary-count/${dayKey(now)}`, 0, (count) => {
    allowed = (Number(count) || 0) < DAILY_LIMIT;
    return allowed ? (Number(count) || 0) + 1 : undefined;
  });
  if (!allowed) return { status: 429, commentary: latest, error: `Günlük AI yorum limiti (${DAILY_LIMIT}) doldu. Yarın tekrar deneyin.` };

  try {
    const context = await buildContext(now);
    const ai = new GoogleGenAI({});
    const res = await ai.models.generateContent({
      model: MODEL,
      contents: `Aşağıdaki güncel piyasa verilerine göre Türkçe piyasa yorumu yaz.\n\n${context}`,
      config: { systemInstruction: SYSTEM, temperature: 0.4, maxOutputTokens: 900 },
    });
    const text = (res.text ?? "").trim();
    if (!text) throw new Error("Boş yanıt");
    const commentary: Commentary = { text, createdAt: now, windowStart, model: MODEL };
    await writeJSON("commentary/latest", commentary);
    return { status: 200, commentary, cached: false, model: MODEL, usage: res.usageMetadata ?? null };
  } catch (e: any) {
    console.error("commentary failed:", e?.message ?? e);
    return { status: 502, commentary: latest, error: "AI yorumu şu anda oluşturulamadı." };
  }
}

export const config: Config = { path: "/api/commentary" };
