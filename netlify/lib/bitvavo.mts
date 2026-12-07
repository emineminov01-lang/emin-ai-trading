// Bitvavo REST client — READ ONLY, server side only.
//
// Credentials come from the BITVAVO_API_KEY and BITVAVO_API_SECRET environment variables. They are
// never logged, returned to a visitor or sent anywhere except api.bitvavo.com over HTTPS (the secret
// itself is never sent: it only signs requests with HMAC-SHA256).
//
// Trading and withdrawals are disabled by design: this module can only send signed GET requests to
// the endpoints in READ_ONLY_ENDPOINTS. There is no code for orders, cancellations, deposits or
// withdrawals, and any other path or HTTP method is rejected before a request is built.
import { createHmac } from "node:crypto";

const API_BASE = "https://api.bitvavo.com";
const API_VERSION = "/v2";
const ACCESS_WINDOW_MS = 10_000;

export const READ_ONLY_ENDPOINTS = new Set(["/balance", "/account"]);
export const TRADING_ENABLED = false;
export const WITHDRAWALS_ENABLED = false;

const env = (name: string) => {
  const g = globalThis as any;
  return String(g.Netlify?.env?.get?.(name) ?? process.env[name] ?? "").trim();
};

export function bitvavoCredentials(): { key: string; secret: string } | null {
  const key = env("BITVAVO_API_KEY");
  const secret = env("BITVAVO_API_SECRET");
  return key && secret ? { key, secret } : null;
}

export function credentialsConfigured() {
  return { key: !!env("BITVAVO_API_KEY"), secret: !!env("BITVAVO_API_SECRET") };
}

// Bitvavo signature: hex(HMAC-SHA256(secret, timestamp + method + "/v2" + path + body)).
export function signRequest(secret: string, timestamp: string, method: string, path: string, body = "") {
  return createHmac("sha256", secret).update(timestamp + method + API_VERSION + path + body).digest("hex");
}

// Turkish explanations for Bitvavo authentication / permission error codes.
const ERROR_TR: Record<number, string> = {
  300: "Kimlik doğrulama gerekli.",
  301: "API anahtarı 64 karakter olmalı. BITVAVO_API_KEY değerini kontrol edin.",
  302: "Zaman damgası geçersiz.",
  303: "İstek zaman penceresi geçersiz.",
  304: "İstek zaman penceresi içinde ulaşmadı (sunucu saati farkı).",
  305: "Aktif API anahtarı bulunamadı. Anahtar silinmiş veya hatalı olabilir.",
  306: "API anahtarı henüz onaylanmamış. Bitvavo'nun gönderdiği onay e-postasındaki bağlantıya tıklayın.",
  307: "Bu API anahtarı bu IP adresinden erişime izin vermiyor. Anahtardaki IP kısıtlamasını kaldırın (Netlify sunucularının sabit IP'si yoktur).",
  308: "İmza biçimi geçersiz. BITVAVO_API_SECRET değerini kontrol edin.",
  309: "İmza geçersiz. BITVAVO_API_SECRET değeri anahtarla eşleşmiyor.",
  311: "Bu API anahtarının hesap bilgilerini görüntüleme ('Görüntüle') izni yok.",
};

export class BitvavoError extends Error {
  status: number;
  code: number | null;
  messageTR: string;
  constructor(status: number, code: number | null, messageTR: string) {
    super(`Bitvavo request failed (${status}${code !== null ? `/${code}` : ""})`);
    this.status = status;
    this.code = code;
    this.messageTR = messageTR;
  }
}

export type BitvavoClient = <T = unknown>(path: string) => Promise<T>;

export function createBitvavo(creds: { key: string; secret: string }, fetchImpl: typeof fetch = fetch): BitvavoClient {
  return async function readOnlyGet<T>(path: string): Promise<T> {
    // Hard guard: only whitelisted read endpoints, only GET, no query or body.
    if (!READ_ONLY_ENDPOINTS.has(path)) throw new Error(`Bitvavo endpoint not allowed (read-only client): ${path}`);
    const method = "GET";
    const timestamp = Date.now().toString();
    let res: Response;
    try {
      res = await fetchImpl(API_BASE + API_VERSION + path, {
        method,
        headers: {
          "Bitvavo-Access-Key": creds.key,
          "Bitvavo-Access-Signature": signRequest(creds.secret, timestamp, method, path),
          "Bitvavo-Access-Timestamp": timestamp,
          "Bitvavo-Access-Window": String(ACCESS_WINDOW_MS),
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e: any) {
      throw new BitvavoError(0, null, e?.name === "TimeoutError" ? "Bitvavo zaman aşımına uğradı." : "Bitvavo API'sine ulaşılamadı.");
    }
    const json: any = await res.json().catch(() => null);
    if (!res.ok || (json && typeof json === "object" && !Array.isArray(json) && "errorCode" in json)) {
      const code = typeof json?.errorCode === "number" ? json.errorCode : null;
      const msg =
        (code !== null && ERROR_TR[code]) ||
        (res.status === 429 ? "Bitvavo istek sınırı aşıldı; biraz sonra tekrar deneyin." : `Bitvavo hatası (HTTP ${res.status}${code !== null ? `, kod ${code}` : ""}).`);
      throw new BitvavoError(res.status, code, msg);
    }
    return json as T;
  };
}

export type BalanceRow = { symbol: string; available: string; inOrder: string };

export async function readBalance(client: BitvavoClient) {
  const rows = await client<BalanceRow[]>("/balance");
  if (!Array.isArray(rows)) throw new BitvavoError(200, null, "Bitvavo beklenmeyen bir bakiye yanıtı döndürdü.");
  return rows.map((r) => ({
    symbol: String(r.symbol),
    available: Number(r.available) || 0,
    inOrder: Number(r.inOrder) || 0,
  }));
}

// Public (unauthenticated) EUR prices, used only to estimate balance value in EUR.
export async function eurPrices(fetchImpl: typeof fetch = fetch): Promise<Record<string, number>> {
  const res = await fetchImpl(`${API_BASE}${API_VERSION}/ticker/price`, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`ticker HTTP ${res.status}`);
  const list = (await res.json()) as Array<{ market: string; price: string }>;
  const out: Record<string, number> = { EUR: 1 };
  for (const t of list) {
    if (t.market?.endsWith("-EUR") && Number(t.price) > 0) out[t.market.slice(0, -4)] = Number(t.price);
  }
  return out;
}
