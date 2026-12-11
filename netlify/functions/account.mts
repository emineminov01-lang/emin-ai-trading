// Member account (any signed-in Identity user — FREE, PRO, PREMIUM or admin).
//   GET  /api/account           plan, included features, daily AI usage, plan list, payment status
//   POST /api/account/checkout  payment preparation only: always 503, nothing is charged
// Analysis platform only: no order, no withdrawal, no payment.
import type { Config } from "@netlify/functions";
import { verifyRequestOrigin } from "@netlify/identity";
import { authError, currentUser, guarded } from "../lib/auth.mts";
import { PAYMENTS_ENABLED, PAYMENT_STATUS, accountInfo } from "../lib/membership.mts";

const NO_STORE = { "Cache-Control": "private, no-store" };

export default async (req: Request) => {
  const user = await currentUser();
  if (!user) return authError(401);
  const action = new URL(req.url).pathname.split("/").pop();
  return guarded(user.id, req, async () => {
    if (action === "account") {
      if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
      return Response.json(await accountInfo(user), { headers: NO_STORE });
    }
    if (action === "checkout") {
      if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
      try {
        verifyRequestOrigin(req);
      } catch {
        return Response.json({ ok: false, error: "Geçersiz istek kaynağı." }, { status: 403, headers: NO_STORE });
      }
      if (!PAYMENTS_ENABLED) return Response.json({ ok: false, preparing: true, ...PAYMENT_STATUS }, { status: 503, headers: NO_STORE });
      return Response.json({ ok: false, error: "Ödeme sağlayıcı bağlı değil." }, { status: 503, headers: NO_STORE });
    }
    return Response.json({ error: "Not found" }, { status: 404, headers: NO_STORE });
  });
};

export const config: Config = { path: ["/api/account", "/api/account/checkout"] };
