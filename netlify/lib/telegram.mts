// Minimal Telegram Bot API client, server side only.
// The bot token is read from the TELEGRAM_BOT_TOKEN environment variable and never
// logged, returned to a visitor or sent anywhere except api.telegram.org over HTTPS.
import { createHmac, timingSafeEqual } from "node:crypto";

const API_BASE = "https://api.telegram.org";

export function botToken(): string | null {
  const g = globalThis as any;
  const v = (g.Netlify?.env?.get?.("TELEGRAM_BOT_TOKEN") ?? process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  return v || null;
}

// Webhook secret derived from the token, so no second secret has to be configured.
// Telegram echoes it in the X-Telegram-Bot-Api-Secret-Token header of every update.
export function webhookSecret(token: string): string {
  return createHmac("sha256", token).update("emin-ai-trading/telegram-webhook").digest("hex").slice(0, 48);
}

export function verifyWebhookSecret(token: string, header: string | null): boolean {
  if (!header) return false;
  const a = Buffer.from(webhookSecret(token));
  const b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}

// The chat that always receives notifications (TELEGRAM_CHAT_ID): numeric user, group or channel id.
export function ownerChatId(): number | null {
  const g = globalThis as any;
  const v = String(g.Netlify?.env?.get?.("TELEGRAM_CHAT_ID") ?? process.env.TELEGRAM_CHAT_ID ?? "").trim();
  return /^-?\d+$/.test(v) ? Number(v) : null;
}

export class TelegramError extends Error {
  method: string;
  status: number;
  description: string;
  retryAfter?: number;
  constructor(method: string, status: number, description: string, retryAfter?: number) {
    super(`Telegram ${method} failed (${status}): ${description}`);
    this.method = method;
    this.status = status;
    this.description = description;
    this.retryAfter = retryAfter;
  }
}

export type TelegramClient = <T = any>(method: string, body?: Record<string, unknown>) => Promise<T>;

export function createTelegram(token: string, fetchImpl: typeof fetch = fetch): TelegramClient {
  return async function call<T = any>(method: string, body: Record<string, unknown> = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(`${API_BASE}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e: any) {
      // Never let a network error message carry the request URL (which contains the token).
      throw new TelegramError(method, 0, e?.name === "TimeoutError" ? "timeout" : "network error");
    }
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) {
      throw new TelegramError(method, res.status, String(json.description ?? "unknown error"), json.parameters?.retry_after);
    }
    return json.result as T;
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Telegram accepts at most 4096 characters per message. Long texts are split on line boundaries
// (every line of our messages closes its own HTML tags, so each part stays valid HTML).
export const MAX_MESSAGE_CHARS = 3900;
export function splitMessage(text: string, max = MAX_MESSAGE_CHARS): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let cur = "";
  for (const line of text.split("\n")) {
    const l = line.length > max ? line.slice(0, max) : line;
    if (cur && cur.length + 1 + l.length > max) {
      parts.push(cur);
      cur = l;
    } else cur = cur ? `${cur}\n${l}` : l;
  }
  if (cur) parts.push(cur);
  return parts;
}

// sendMessage with one retry when Telegram asks to slow down (HTTP 429). Over-long texts are sent in parts.
export async function sendMessage(tg: TelegramClient, chatId: number | string, text: string, extra: Record<string, unknown> = {}) {
  const parts = splitMessage(text);
  let last: any;
  for (const part of parts) last = await sendOne(tg, chatId, part, extra);
  return last;
}

async function sendOne(tg: TelegramClient, chatId: number | string, text: string, extra: Record<string, unknown>) {
  const body = { chat_id: chatId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...extra };
  try {
    return await tg("sendMessage", body);
  } catch (e) {
    if (e instanceof TelegramError && e.status === 429 && e.retryAfter && e.retryAfter <= 5) {
      await sleep(e.retryAfter * 1000);
      return tg("sendMessage", body);
    }
    throw e;
  }
}

// The chat blocked the bot, left the group or no longer exists: stop sending to it.
export function isGoneError(e: unknown): boolean {
  if (!(e instanceof TelegramError)) return false;
  if (e.status === 403) return true;
  return e.status === 400 && /chat not found|user is deactivated|group chat was (upgraded|deleted)/i.test(e.description);
}
