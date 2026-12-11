// Dashboard session endpoints (Netlify Identity; the session lives in the nf_jwt / nf_refresh cookies).
//   GET  /api/auth/me      current user and whether it may use the panel (admin role / PANEL_ALLOWED_EMAILS)
//   POST /api/auth/logout  clears the session cookies (CSRF-checked: same origin only)
//
// Sign-in, invite acceptance, password reset and email confirmation are sent by the browser straight to
// /.netlify/identity (public/js/auth.js). The production site is behind Netlify site protection: the visitor's
// browser has passed it, but a request from this function to the site's own Identity URL has not and gets 401.
// That is why the former server-side /api/auth/login, /recover-request, /recover, /invite and /confirm never
// reached Identity and no reset email was sent. Panel access is still decided here, on the server.
import type { Config } from "@netlify/functions";
import { logout, verifyRequestOrigin } from "@netlify/identity";
import { currentUser, isPanelAllowed } from "../lib/auth.mts";
import { planSummary } from "../lib/membership.mts";

const NO_STORE = { "Cache-Control": "private, no-store" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

export default async (req: Request) => {
  const action = new URL(req.url).pathname.split("/").pop();

  if (action === "me") {
    if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
    const u = await currentUser();
    if (!u) return json({ ok: false, error: "Giriş gerekli." }, 401);
    // Plan and features decide which dashboard sections the member sees; the server checks them again on every call.
    return json({ ok: true, email: u.email, panelAccess: isPanelAllowed(u), ...planSummary(u) });
  }

  if (action === "logout") {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    try {
      verifyRequestOrigin(req);
    } catch {
      return json({ ok: false, error: "Geçersiz istek kaynağı." }, 403);
    }
    await logout().catch(() => {});
    return json({ ok: true });
  }

  return json({ error: "Not found" }, 404);
};

export const config: Config = {
  path: ["/api/auth/me", "/api/auth/logout"],
};
