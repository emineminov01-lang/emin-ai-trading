// POST /api/telegram/webhook — Telegram updates (commands). Verified with the secret token header.
// GET  /api/telegram/status  — public bot status for the dashboard (no secrets, no chat ids).
// POST /api/telegram/send    — dashboard button: send current BTC/ETH/XRP/SOL signals to TELEGRAM_CHAT_ID
//                              (server-built message, global 2-minute cooldown).
// Analysis and notifications only: no order is ever placed.
import type { Config } from "@netlify/functions";
import { botToken, createTelegram, verifyWebhookSecret } from "../lib/telegram.mts";
import { handleUpdate, publicStatus, sendPanelSignals } from "../lib/telegram-bot.mts";

export default async (req: Request) => {
  const { pathname } = new URL(req.url);

  if (pathname.endsWith("/status")) {
    if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
    return Response.json(await publicStatus(), {
      headers: { "Netlify-CDN-Cache-Control": "public, max-age=60, stale-while-revalidate=60", "Cache-Control": "no-cache" },
    });
  }

  if (pathname.endsWith("/send")) {
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    // Only the dashboard on this site may trigger a send.
    const origin = req.headers.get("origin");
    if (origin && origin !== new URL(req.url).origin) return new Response("Forbidden", { status: 403 });
    try {
      const { status, ...body } = await sendPanelSignals();
      return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
    } catch (e: any) {
      console.error("panel send failed:", e?.message ?? e);
      return Response.json({ ok: false, error: "Sinyaller hazırlanamadı." }, { status: 502 });
    }
  }

  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const token = botToken();
  if (!token) return new Response("Bot not configured", { status: 503 });
  if (!verifyWebhookSecret(token, req.headers.get("x-telegram-bot-api-secret-token"))) {
    return new Response("Forbidden", { status: 403 });
  }

  let update: unknown;
  try {
    update = await req.json();
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  try {
    await handleUpdate(update, createTelegram(token));
  } catch (e: any) {
    // Answer 200 anyway so Telegram doesn't retry the same update in a loop.
    console.error("telegram update failed:", e?.message ?? e);
  }
  return new Response("ok");
};

export const config: Config = { path: ["/api/telegram/webhook", "/api/telegram/status", "/api/telegram/send"] };
