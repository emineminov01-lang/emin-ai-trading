// Dashboard access control (Netlify Identity).
//
// The production site is public so Telegram can reach the webhook. Everything else that belongs to
// the dashboard (its API endpoints) requires a signed-in Identity user who is allowed to use the panel:
//   • the user has the "admin" role (app_metadata.roles — set only in the Netlify UI, never by the user), or
//   • the user's email is listed in PANEL_ALLOWED_EMAILS (comma separated), if that variable is set.
// Public signup on its own never grants access.
import { getUser, refreshSession } from "@netlify/identity";

export const PANEL_ROLE = "admin";

export type PanelUser = { id: string; email: string | null; roles: string[] };
type Resolver = () => Promise<PanelUser | null>;

let resolverOverride: Resolver | null = null;
// Tests only: replaces the Identity lookup.
export function setPanelUserResolver(fn: Resolver | null) {
  resolverOverride = fn;
}

function allowedEmails(): Set<string> {
  const g = globalThis as any;
  const raw = String(g.Netlify?.env?.get?.("PANEL_ALLOWED_EMAILS") ?? process.env.PANEL_ALLOWED_EMAILS ?? "");
  return new Set(raw.split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean));
}

export function isPanelAllowed(u: PanelUser | null): boolean {
  if (!u) return false;
  if (u.roles.includes(PANEL_ROLE)) return true;
  return !!u.email && allowedEmails().has(u.email.toLowerCase());
}

// The signed-in Identity user of this request (cookie nf_jwt), refreshing an expiring session first.
export async function currentUser(): Promise<PanelUser | null> {
  if (resolverOverride) return resolverOverride();
  try {
    await refreshSession();
  } catch (e: any) {
    console.error("identity refresh failed:", e?.message ?? e);
  }
  const u = await getUser();
  if (!u) return null;
  return { id: u.id, email: u.email ?? null, roles: Array.isArray(u.roles) ? u.roles : [] };
}

const NO_STORE = { "Cache-Control": "private, no-store" };

export function authError(status: 401 | 403) {
  return Response.json(
    status === 401
      ? { error: "Giriş gerekli.", auth: "login" }
      : { error: "Bu hesabın yönetim paneline erişim yetkisi yok.", auth: "forbidden" },
    { status, headers: NO_STORE },
  );
}

// Wraps a dashboard endpoint: 401 when not signed in, 403 when signed in without panel access.
// Responses are marked private so the CDN never serves them to anyone else.
export function panelOnly(handler: (req: Request, context?: any) => Promise<Response> | Response) {
  return async (req: Request, context?: any) => {
    const user = await currentUser();
    if (!user) return authError(401);
    if (!isPanelAllowed(user)) return authError(403);
    const res = await handler(req, context);
    const out = new Response(res.body, res);
    out.headers.delete("Netlify-CDN-Cache-Control");
    out.headers.set("Cache-Control", "private, no-store");
    return out;
  };
}
