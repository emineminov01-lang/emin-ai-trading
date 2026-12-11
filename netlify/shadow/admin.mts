// EMIN AI TRADING — Shadow engine: server-side access control. ONLY the Netlify Identity "admin" role (K9).
// Plan roles (pro / premium) and PANEL_ALLOWED_EMAILS do not give access. Responses are private and never cached by
// the CDN. GET requests are rate limited in memory; nothing is written to Blobs.
import { getUser, refreshSession } from "@netlify/identity";

export const SHADOW_ROLE = "admin";
export type ShadowUser = { id: string; email: string | null; roles: string[] };

type Resolver = () => Promise<ShadowUser | null>;
let resolverOverride: Resolver | null = null;
// Tests only: replaces the Identity lookup.
export function setShadowUserResolver(fn: Resolver | null) {
  resolverOverride = fn;
}

export async function shadowUser(): Promise<ShadowUser | null> {
  if (resolverOverride) return resolverOverride();
  try {
    await refreshSession();
  } catch {
    // an expired session simply reads as signed out below
  }
  const u = await getUser();
  if (!u) return null;
  return { id: u.id, email: u.email ?? null, roles: Array.isArray(u.roles) ? u.roles : [] };
}

export const isShadowAdmin = (u: ShadowUser | null) => !!u && u.roles.includes(SHADOW_ROLE);

const HEADERS = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" };
export const json = (body: unknown, status = 200) => Response.json(body, { status, headers: HEADERS });

const hits = new Map<string, number[]>();
export const RATE = { perMinute: 60 };
export function resetShadowRateLimit() {
  hits.clear();
}
function limited(key: string, now = Date.now()) {
  const list = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
  if (list.length >= RATE.perMinute) return true;
  list.push(now);
  hits.set(key, list);
  return false;
}

export function adminOnly(handler: (req: Request, user: ShadowUser) => Promise<Response> | Response) {
  return async (req: Request) => {
    const user = await shadowUser();
    if (!user) return json({ error: "Giriş gerekli.", auth: "login" }, 401);
    if (!isShadowAdmin(user)) return json({ error: "Gölge raporu yalnızca admin rolüne açıktır.", auth: "forbidden" }, 403);
    if (limited(user.id)) return json({ error: "Çok fazla istek." }, 429);
    const res = await handler(req, user);
    const out = new Response(res.body, res);
    out.headers.delete("Netlify-CDN-Cache-Control");
    out.headers.set("Cache-Control", "private, no-store");
    out.headers.set("X-Robots-Tag", "noindex");
    return out;
  };
}
