// POST /api/telegram/webhook — Telegram updates (commands). Public, but the secret token header is mandatory.
// GET  /api/telegram/status  — bot status for the dashboard (signed-in panel users only; no secrets, no chat ids).
// POST /api/telegram/send    — dashboard button (signed-in panel users only): delivers only confirmed new signal cards still waiting for delivery
//                              (server-built message, global 2-minute cooldown).
// Analysis and notifications only: no order is ever placed.
import type { Config } from "@netlify/functions";
import { botToken, createTelegram, verifyWebhookSecret } from "../lib/telegram.mts";
import { handleUpdate, publicStatus, sendPanelSignals } from "../lib/telegram-bot.mts";
import { panelOnly } from "../lib/auth.mts";

// Dashboard-only endpoints (Netlify Identity sign-in with panel access).
const panelStatus = panelOnly(async () => Response.json(await publicStatus()));
const panelSend = panelOnly(async (req: Request) => {
  // Only the dashboard on this site may trigger a send.
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(req.url).origin) return new Response("Forbidden", { status: 403 });
  try {
    const { status, ...body } = await sendPanelSignals();
    return Response.json(body, { status });
  } catch (e: any) {
    console.error("panel send failed:", e?.message ?? e);
    return Response.json({ ok: false, error: "Sinyaller hazırlanamadı." }, { status: 502 });
  }
});

// Telegram rejects bodies over ~1 MB anyway; real updates are a few KB.
const MAX_UPDATE_BYTES = 256 * 1024;

export default async (req: Request) => {
  const { pathname } = new URL(req.url);

  if (pathname.endsWith("/status")) {
    if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
    return panelStatus(req);
  }

  if (pathname.endsWith("/send")) {
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    return panelSend(req);
  }

  // Webhook: public URL (Telegram must reach it), but every update must carry the secret token
  // that was registered with setWebhook. Anything else is rejected before the body is read.
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const token = botToken();
  if (!token) return new Response("Bot not configured", { status: 503 });
  if (!verifyWebhookSecret(token, req.headers.get("x-telegram-bot-api-secret-token"))) {
    return new Response("Forbidden", { status: 403 });
  }

  if (Number(req.headers.get("content-length") ?? 0) > MAX_UPDATE_BYTES) return new Response("Payload too large", { status: 413 });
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
