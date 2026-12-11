// Vision AI chart reading through Netlify AI Gateway (Gemini). Server side only: the gateway key is
// injected by Netlify at runtime and never reaches the browser. No new paid service or subscription:
// the project already uses AI Gateway (AI PİYASA YORUMU). Usage is capped per day.
// When the model or gateway is unavailable this returns { ok: false } and the math analysis carries on.
import { GoogleGenAI, Type } from "@google/genai";
import { VISION_PATTERNS, parseVisionResponse } from "../../public/js/chart-vision.js";
import type { ChartMeta } from "./chart-image.mts";
import { dayKey, updateJSON } from "./store.mts";

// Multimodal (image input) Gemini model on AI Gateway.
export const VISION_MODEL = "gemini-3.5-flash";
export const VISION_DAILY_LIMIT = 40;
const TIMEOUT_MS = 25_000;

// Removes secret values (AI Gateway / provider keys) and key-like query parameters from a message before it
// is logged or returned. The values are read at runtime only; nothing secret is written in the code.
const SECRET_VARS = ["NETLIFY_AI_GATEWAY_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
export function redact(message: unknown): string {
  let out = String(message ?? "");
  const g = globalThis as any;
  for (const name of SECRET_VARS) {
    const v = String(g.Netlify?.env?.get?.(name) ?? process.env[name] ?? "");
    if (v.length >= 8) out = out.split(v).join("[gizli]");
  }
  return out.replace(/([?&](?:key|api_key|apikey|token)=)[^&\s"']+/gi, "$1[gizli]").replace(/(Bearer\s+)[A-Za-z0-9._\-]+/g, "$1[gizli]");
}

type Generate = (req: { model: string; contents: any; config: any }) => Promise<{ text?: string }>;
let override: Generate | null = null;
// Tests only: replaces the Gemini call.
export function setVisionGenerator(fn: Generate | null) {
  override = fn;
}

function generator(): Generate {
  if (override) return override;
  const ai = new GoogleGenAI({});
  return (req) => ai.models.generateContent(req) as any;
}

const SCHEMA = {
  type: Type.OBJECT,
  properties: {
    trend: { type: Type.STRING, enum: ["UP", "DOWN", "SIDEWAYS"] },
    patterns: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, enum: VISION_PATTERNS },
          direction: { type: Type.STRING, enum: ["bullish", "bearish", "neutral"] },
          confirmed: { type: Type.BOOLEAN },
        },
        required: ["name", "direction", "confirmed"],
      },
    },
    support: { type: Type.ARRAY, items: { type: Type.NUMBER } },
    resistance: { type: Type.ARRAY, items: { type: Type.NUMBER } },
    long_zone: { type: Type.OBJECT, nullable: true, properties: { from: { type: Type.NUMBER }, to: { type: Type.NUMBER } } },
    short_zone: { type: Type.OBJECT, nullable: true, properties: { from: { type: Type.NUMBER }, to: { type: Type.NUMBER } } },
    bias: { type: Type.STRING, enum: ["LONG", "SHORT", "BEKLE"] },
    confidence: { type: Type.NUMBER },
    summary: { type: Type.STRING },
    // Data check (PR #15): read from the image, compared with Binance on the server.
    last_close: { type: Type.NUMBER },
    last_candle: { type: Type.STRING, enum: ["green", "red", "doji"] },
    volume: { type: Type.STRING, enum: ["HIGH", "NORMAL", "LOW"] },
  },
  required: ["trend", "patterns", "support", "resistance", "bias", "confidence", "summary", "last_close", "last_candle", "volume"],
};

export function visionPrompt(symbol: string, tf: string, meta: ChartMeta, market = "Binance spot") {
  return `Bu görüntü ${symbol}/USDT ${tf === "15m" ? "15 dakikalık" : "1 saatlik"} ${market} mum grafiğidir (yalnızca kapanmış ${meta.candles} mum, en sağdaki en son kapanan mum).
Görüntüdeki öğeler: yeşil mum = yükselen, kırmızı mum = düşen; sarı çizgi EMA 20, mavi çizgi EMA 50, mor çizgi EMA 200; alttaki çubuklar hacim; sağ eksende fiyat etiketleri.
EN SON KAPANAN MUM İŞARETLİDİR: koyu mavi dikey bir sütunla vurgulanmıştır ve beyaz bir üçgen onu gösterir (genellikle üstünde). Sağında fiyat eksenine kadar boşluk bırakılmıştır; bu boşlukta mum yoktur. Vurgulu sütunun solundaki mum bir önceki mumdur ve son mum değildir. Son mumun gövdesi çok küçük olabilir; rengine dikkatle bak.
YAKIN GÖRÜNÜM: fiyat ekseninin sağındaki beyaz çerçeveli kutu, son ${meta.zoom?.candles ?? 6} kapanmış mumu kendi fiyat ölçeğinde büyütülmüş olarak gösterir (EMA çizgisi yok). Kutudaki en sağdaki, koyu mavi sütunlu ve beyaz üçgenle işaretli mum, ana grafikteki işaretli son mumun AYNISIDIR. Son mumun rengini bu kutudan oku. Bu kutu ayrı bir grafik değildir; trend, formasyon ve seviyeleri ana grafikten oku.
Görünen fiyat aralığı: alt ${meta.min.toPrecision(6)} — üst ${meta.max.toPrecision(6)}.
Görevin: grafiği GÖRSEL olarak oku ve şunları belirle (yalnızca en sağdaki, en son kapanmış muma kadar olan veriyi kullan):
- trend: UP / DOWN / SIDEWAYS
- patterns: gördüğün mum ve grafik formasyonları (yalnızca izin verilen adlar). Kapanmış mumlarla tamamlanmamışsa confirmed=false.
- support / resistance: en önemli en fazla 3 destek ve 3 direnç fiyatı (görünen aralık içinde)
- long_zone / short_zone: LONG veya SHORT için mantıklı fiyat bölgesi (yoksa null)
- bias: LONG / SHORT / BEKLE (net değilse BEKLE)
- confidence: 0–100 kendi tahmini güvenin
- summary: en fazla 3 cümle Türkçe gerekçe
- last_close: işaretli son mumun kapanış fiyatı (sağ eksendeki renkli son fiyat etiketinden oku)
- last_candle: YALNIZCA vurgulu sütundaki işaretli son mumun gövde rengi (yakın görünüm kutusunda en sağdaki mum): green / red / doji (bir önceki mumun rengi değil)
- volume: işaretli son mumun hacim çubuğu (aynı vurgulu sütunda), önceki ~20 mumun hacmine göre: HIGH / NORMAL / LOW
Kurallar: yalnızca görüntüdeki bilgiyi kullan, fiyat uydurma, yatırım tavsiyesi verme, kaldıraç önerme. Yanıt yalnızca JSON.`;
}

export type VisionResult = ReturnType<typeof parseVisionResponse> & { model: string; at: number; ms?: number; error?: string };

export async function runVision(png: Buffer, symbol: string, tf: string, meta: ChartMeta, now = Date.now(), opts: { timeoutMs?: number; market?: string } = {}): Promise<VisionResult> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const gen = generator();
    const res = await Promise.race([
      gen({
        model: VISION_MODEL,
        contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: png.toString("base64") } }, { text: visionPrompt(symbol, tf, meta, opts.market) }] }],
        config: { temperature: 0.2, maxOutputTokens: 4096, responseMimeType: "application/json", responseSchema: SCHEMA },
      }),
      new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error("Görsel AI zaman aşımı")), opts.timeoutMs ?? TIMEOUT_MS))),
    ]);
    const parsed = parseVisionResponse(res?.text ?? "", { min: meta.min, max: meta.max });
    return { ...parsed, model: VISION_MODEL, at: now, ms: Date.now() - started } as VisionResult;
  } catch (e: any) {
    console.error("vision failed:", redact(e?.message ?? e));
    return { ok: false, error: "Görsel AI şu anda kullanılamıyor; matematiksel analiz geçerli.", model: VISION_MODEL, at: now, ms: Date.now() - started } as VisionResult;
  } finally {
    clearTimeout(timer);
  }
}

// Takes one credit of the shared daily Vision AI cap (chart AI + futures signals), atomically (CAS), so two
// instances can never both use the last credit. Returns false when the cap is reached.
export async function takeVisionCredit(now = Date.now()) {
  let ok = false;
  await updateJSON<number>(`chart-ai/vision-count/${dayKey(now)}`, 0, (used) => {
    ok = (Number(used) || 0) < VISION_DAILY_LIMIT;
    return ok ? (Number(used) || 0) + 1 : undefined;
  });
  return ok;
}
