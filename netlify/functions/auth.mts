// Dashboard sign-in with Netlify Identity (server side; the session lives in the nf_jwt / nf_refresh cookies).
//   GET  /api/auth/me              current user and whether it may use the panel
//   POST /api/auth/login           { email, password }
//   POST /api/auth/logout
//   POST /api/auth/invite          { token, password }  accept an Identity invite and sign in
//   POST /api/auth/recover-request { email }            send a password reset email
//   POST /api/auth/recover         { token, password }  set a new password from the reset email and sign in
//   POST /api/auth/confirm         { token }            confirm an email address
// Every POST is CSRF-checked (same origin only).
import type { Config } from "@netlify/functions";
import {
  AuthError,
  acceptInvite,
  confirmEmail,
  login,
  logout,
  recoverPassword,
  requestPasswordRecovery,
  verifyRequestOrigin,
} from "@netlify/identity";
import { currentUser, isPanelAllowed } from "../lib/auth.mts";

const NO_STORE = { "Cache-Control": "private, no-store" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

const MSG: Record<number, string> = {
  400: "Bilgiler geçersiz veya bağlantının süresi dolmuş.",
  401: "E-posta veya şifre hatalı.",
  403: "Bu işlem için izin yok.",
  422: "Bilgiler geçersiz. Şifre en az 8 karakter olmalı.",
  429: "Çok fazla deneme yapıldı. Biraz sonra tekrar deneyin.",
};

function authFailure(e: unknown) {
  const status = e instanceof AuthError && e.status ? e.status : 0;
  if (!status || status >= 500) console.error("identity request failed:", (e as any)?.message ?? e);
  const msg = /not confirmed/i.test(String((e as any)?.message ?? "")) ? "E-posta adresi henüz onaylanmadı." : MSG[status];
  return json({ ok: false, error: msg ?? "Kimlik doğrulama şu anda yapılamıyor. Tekrar deneyin." }, msg ? status || 400 : 502);
}

const str = (v: unknown, max = 500) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);

const bodyFor = (u: { id: string; email?: string | null; roles?: string[] } | null) =>
  u ? { ok: true, email: u.email ?? null, panelAccess: isPanelAllowed({ id: u.id, email: u.email ?? null, roles: Array.isArray(u.roles) ? u.roles : [] }) } : null;

export default async (req: Request) => {
  const action = new URL(req.url).pathname.split("/").pop();

  if (action === "me") {
    if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
    const body = bodyFor(await currentUser());
    return body ? json(body) : json({ ok: false, error: "Giriş gerekli." }, 401);
  }

  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    verifyRequestOrigin(req);
  } catch {
    return json({ ok: false, error: "Geçersiz istek kaynağı." }, 403);
  }
  const input: any = await req.json().catch(() => ({}));

  try {
    switch (action) {
      case "login": {
        const email = str(input.email, 254);
        const password = str(input.password, 200);
        if (!email || !password) return json({ ok: false, error: "E-posta ve şifre gerekli." }, 400);
        return json(bodyFor(await login(email, password)));
      }
      case "logout":
        await logout().catch(() => {});
        return json({ ok: true });
      case "invite":
      case "recover": {
        const token = str(input.token);
        const password = str(input.password, 200);
        if (!token || !password) return json({ ok: false, error: "Bağlantı ve yeni şifre gerekli." }, 400);
        if (password.length < 8) return json({ ok: false, error: "Şifre en az 8 karakter olmalı." }, 422);
        const user = action === "invite" ? await acceptInvite(token, password) : await recoverPassword(token, password);
        // The Identity client does not set cookies on the server, so sign in once to create the session.
        if (!user.email) return json({ ok: true, panelAccess: false });
        return json(bodyFor(await login(user.email, password)));
      }
      case "recover-request": {
        const email = str(input.email, 254);
        if (!email) return json({ ok: false, error: "E-posta gerekli." }, 400);
        // Same answer whether or not the address exists.
        await requestPasswordRecovery(email).catch((e) => console.error("recovery request failed:", e?.status ?? e?.message));
        return json({ ok: true });
      }
      case "confirm": {
        const token = str(input.token);
        if (!token) return json({ ok: false, error: "Onay bağlantısı geçersiz." }, 400);
        await confirmEmail(token);
        return json({ ok: true });
      }
      default:
        return json({ error: "Not found" }, 404);
    }
  } catch (e) {
    return authFailure(e);
  }
};

export const config: Config = {
  path: ["/api/auth/me", "/api/auth/login", "/api/auth/logout", "/api/auth/invite", "/api/auth/recover-request", "/api/auth/recover", "/api/auth/confirm"],
};
