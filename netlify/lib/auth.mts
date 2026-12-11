// Dashboard access control (Netlify Identity).
//
// The production site is public so Telegram can reach the webhook. Everything else that belongs to
// the dashboard (its API endpoints) requires a signed-in Identity user who is allowed to use the panel:
//   • the user has the "admin" role (app_metadata.roles — set only in the Netlify UI, never by the user), or
//   • the user's email is listed in PANEL_ALLOWED_EMAILS (comma separated), if that variable is set.
// Public signup on its own never grants access.
import { getUser, refreshSession } from "@netlify/identity";
import { globalRateLimit } from "./store.mts";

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

// ---------------------------------------------------------------------------
// Rate limit and duplicate-request guard
//   GET:  sliding window in the memory of each function instance (no storage cost). Several instances each count
//         separately, so the effective limit can be higher under load — acceptable for cheap read-only requests.
//   POST: additionally a GLOBAL per-user window in Blobs (all instances together), because POSTs start expensive
//         work (AI calls, Telegram sends, plan changes).
// ---------------------------------------------------------------------------

export const RATE_LIMIT = { perMinute: 120, postPerMinute: 20 };
const hits = new Map<string, number[]>();
const inflight = new Set<string>();

// Sliding one-minute window. Returns the seconds to wait, or 0 when the request may go through.
export function rateLimited(key: string, limit: number, now = Date.now()) {
  const list = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
  if (list.length >= limit) {
    hits.set(key, list);
    return Math.max(1, Math.ceil((60_000 - (now - list[0])) / 1000));
  }
  list.push(now);
  hits.set(key, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > 60_000) hits.delete(k);
  return 0;
}

export function resetRateLimits() {
  hits.clear();
  inflight.clear();
}

const tooMany = (wait: number) => Response.json({ error: `Çok fazla istek. ${wait} sn sonra tekrar deneyin.`, retryAfter: wait }, { status: 429, headers: { ...NO_STORE, "Retry-After": String(wait) } });

// Runs a handler with the rate limit and, for POST, refuses the same request while it is still running.
export async function guarded(userId: string, req: Request, run: () => Promise<Response>) {
  const path = new URL(req.url).pathname;
  const post = req.method !== "GET" && req.method !== "HEAD";
  const wait = rateLimited(`${userId}:${post ? "post" : "get"}`, post ? RATE_LIMIT.postPerMinute : RATE_LIMIT.perMinute);
  if (wait) return tooMany(wait);
  if (!post) return run();
  const globalWait = await globalRateLimit(`post-${userId}`, RATE_LIMIT.postPerMinute, 60_000).catch(() => 0);
  if (globalWait) return tooMany(globalWait);
  const key = `${userId}:${path}`;
  if (inflight.has(key)) return Response.json({ error: "Aynı istek zaten işleniyor (yinelenen istek engellendi)." }, { status: 409, headers: NO_STORE });
  inflight.add(key);
  try {
    return await run();
  } finally {
    inflight.delete(key);
  }
}

// Wraps a dashboard endpoint: 401 when not signed in, 403 when signed in without panel access.
// Responses are marked private so the CDN never serves them to anyone else.
export function panelOnly(handler: (req: Request, context?: any) => Promise<Response> | Response) {
  return async (req: Request, context?: any) => {
    const user = await currentUser();
    if (!user) return authError(401);
    if (!isPanelAllowed(user)) return authError(403);
    const res = await guarded(user.id, req, async () => handler(req, context));
    const out = new Response(res.body, res);
    out.headers.delete("Netlify-CDN-Cache-Control");
    out.headers.set("Cache-Control", "private, no-store");
    return out;
  };
}
