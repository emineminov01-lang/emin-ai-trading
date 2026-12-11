// Membership on the server: plan of the signed-in user, feature gates, daily AI usage limits, admin plan changes.
// Payments are prepared but OFF: no checkout, no charge, no card data ever reaches this code.
//
// Blobs: usage/YYYY-MM-DD/<userId>  { ai: n }  (daily AI calls of one user)
import { admin } from "@netlify/identity";
import { FEATURES, PLANS, PLAN_ORDER, hasFeature, planFromRoles, requiredPlan, rolesForPlan } from "../../public/js/plans.js";
import { authError, currentUser, guarded, isPanelAllowed, type PanelUser } from "./auth.mts";
import { dayKey, readJSON, updateJSON } from "./store.mts";

export const PAYMENTS_ENABLED = false;
export const PAYMENT_STATUS = {
  enabled: PAYMENTS_ENABLED,
  stage: "HAZIRLIK",
  message: "Ödeme altyapısı hazırlık aşamasında. Şu an hiçbir ücret tahsil edilmez; paketler yönetici tarafından atanır.",
  providerCandidates: ["Mollie (iDEAL, Bancontact, SEPA — Hollanda)", "Stripe (kart, SEPA)"],
  todo: ["Fiyat ve KDV (NL %21) kararı", "Ödeme sağlayıcı hesabı ve API anahtarı (sunucu ortam değişkeni)", "İmzalı webhook ile paket rolünün otomatik atanması", "Kullanım koşulları, gizlilik (GDPR) ve iade metinleri"],
};

const NO_STORE = { "Cache-Control": "private, no-store" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

export function planOf(user: PanelUser | null) {
  if (!user) return null;
  // Panel operators (admin role or PANEL_ALLOWED_EMAILS) have every feature.
  if (isPanelAllowed(user)) return "ADMIN";
  return planFromRoles(user.roles);
}

const usageKey = (userId: string, now: number) => `usage/${dayKey(now)}/${userId}`;

export async function aiUsage(user: PanelUser, now = Date.now()) {
  const plan = planOf(user)!;
  const used = (await readJSON<{ ai: number }>(usageKey(user.id, now), { ai: 0 }, true)).ai ?? 0;
  const limit = PLANS[plan as keyof typeof PLANS].aiDaily;
  return { plan, used, limit, left: Math.max(0, limit - used) };
}

// Reserves one AI call for the user BEFORE the model is called, or refuses it when the plan's daily limit is used
// up. Atomic (CAS): parallel requests of the same user on several instances can never exceed the limit.
export async function consumeAi(user: PanelUser, now = Date.now()) {
  const plan = planOf(user)!;
  const limit = PLANS[plan as keyof typeof PLANS].aiDaily;
  let ok = false;
  const r = await updateJSON<{ ai: number }>(usageKey(user.id, now), { ai: 0 }, (cur) => {
    const used = cur.ai ?? 0;
    ok = used < limit;
    return ok ? { ai: used + 1 } : undefined;
  });
  const used = r.value.ai ?? 0;
  return { ok, plan, used, limit, left: Math.max(0, limit - used) };
}

// Gives a reserved call back (the answer came from the cache, or the model failed).
export async function refundAi(user: PanelUser, now = Date.now()) {
  await updateJSON<{ ai: number }>(usageKey(user.id, now), { ai: 0 }, (cur) => ((cur.ai ?? 0) > 0 ? { ai: cur.ai - 1 } : undefined)).catch(() => {});
}

// 403 { auth: "plan", requiredPlan } when the plan lacks the feature, otherwise null.
export function planDenied(plan: string, feature: keyof typeof FEATURES) {
  if (hasFeature(plan, feature)) return null;
  return json({ error: "Bu özellik paketinize dahil değil.", auth: "plan", feature, plan, requiredPlan: requiredPlan(feature) }, 403);
}

// Any signed-in member (401 without a session). Rate limited; responses are private and never cached by the CDN
// (a member's answer must never be served to someone else, so any Netlify-CDN-Cache-Control is removed).
export function memberOnly(handler: (req: Request, user: PanelUser, plan: string) => Promise<Response> | Response) {
  return async (req: Request) => {
    const user = await currentUser();
    if (!user) return authError(401);
    const plan = planOf(user)!;
    const res = await guarded(user.id, req, async () => handler(req, user, plan));
    const out = new Response(res.body, res);
    out.headers.delete("Netlify-CDN-Cache-Control");
    out.headers.set("Cache-Control", "private, no-store");
    return out;
  };
}

// Feature gate: 401 without a session, 403 { auth: "plan", requiredPlan } when the plan lacks the feature.
export function featureOnly(feature: keyof typeof FEATURES, handler: (req: Request, user: PanelUser, plan: string) => Promise<Response> | Response) {
  return memberOnly(async (req, user, plan) => planDenied(plan, feature) ?? handler(req, user, plan));
}

// What /api/auth/me tells the dashboard: plan, included features and, for the others, the plan that has them.
export function planSummary(user: PanelUser) {
  const plan = planOf(user)!;
  const features = Object.keys(FEATURES).filter((f) => hasFeature(plan, f));
  const locked = Object.fromEntries(Object.keys(FEATURES).filter((f) => !hasFeature(plan, f)).map((f) => [f, requiredPlan(f)]));
  return { plan, features, locked, aiDaily: PLANS[plan as keyof typeof PLANS].aiDaily };
}

export async function accountInfo(user: PanelUser, now = Date.now()) {
  const plan = planOf(user)!;
  return {
    ok: true,
    email: user.email,
    plan,
    panelAccess: isPanelAllowed(user),
    features: Object.keys(FEATURES).map((f) => ({ id: f, label: FEATURES[f as keyof typeof FEATURES], included: hasFeature(plan, f) })),
    usage: await aiUsage(user, now),
    plans: PLAN_ORDER.map((p) => ({ ...PLANS[p as keyof typeof PLANS], current: p === plan })),
    payments: PAYMENT_STATUS,
  };
}

// ---------------------------------------------------------------------------
// Admin: list members and assign plans (Identity admin API, server only)
// ---------------------------------------------------------------------------

type AdminApi = Pick<typeof admin, "listUsers" | "getUser" | "updateUser">;
let adminOverride: AdminApi | null = null;
export function setAdminApi(a: AdminApi | null) {
  adminOverride = a;
}
const adminApi = () => adminOverride ?? admin;

export async function listMembers() {
  const users = await adminApi().listUsers({ perPage: 200 } as any);
  return users.map((u: any) => ({
    id: u.id,
    email: u.email ?? null,
    createdAt: u.createdAt ?? null,
    confirmed: !!(u.confirmedAt ?? u.emailVerified),
    roles: Array.isArray(u.roles) ? u.roles : [],
    plan: planFromRoles(Array.isArray(u.roles) ? u.roles : []),
  }));
}

export async function setMemberPlan(userId: string, plan: string) {
  if (!["FREE", "PRO", "PREMIUM"].includes(plan)) return { ok: false, status: 400, error: "Geçersiz paket." };
  if (!/^[0-9a-f-]{36}$/i.test(userId)) return { ok: false, status: 400, error: "Geçersiz kullanıcı." };
  const u: any = await adminApi().getUser(userId);
  const current = Array.isArray(u?.roles) ? u.roles : [];
  const roles = rolesForPlan(current, plan);
  await adminApi().updateUser(userId, { app_metadata: { ...(u?.appMetadata ?? u?.app_metadata ?? {}), roles } } as any);
  return { ok: true, status: 200, userId, plan, roles };
}
