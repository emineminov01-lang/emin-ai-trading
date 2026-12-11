// Admin panel API (admin role / PANEL_ALLOWED_EMAILS only).
//   GET  /api/admin/members       members with their plan (Identity admin API, server side)
//   POST /api/admin/members/plan  { userId, plan: FREE | PRO | PREMIUM } → sets the plan role (other roles kept)
import type { Config } from "@netlify/functions";
import { verifyRequestOrigin } from "@netlify/identity";
import { panelOnly } from "../lib/auth.mts";
import { listMembers, setMemberPlan } from "../lib/membership.mts";

export default panelOnly(async (req: Request) => {
  const path = new URL(req.url).pathname.replace(/\/+$/, "");
  try {
    if (path.endsWith("/members")) {
      if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
      return Response.json({ ok: true, members: await listMembers() });
    }
    if (path.endsWith("/members/plan")) {
      if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
      try {
        verifyRequestOrigin(req);
      } catch {
        return Response.json({ ok: false, error: "Geçersiz istek kaynağı." }, { status: 403 });
      }
      const body = await req.json().catch(() => ({}));
      const { status, ...out } = await setMemberPlan(String(body?.userId ?? ""), String(body?.plan ?? ""));
      return Response.json(out, { status });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  } catch (e: any) {
    console.error("admin endpoint failed:", e?.message ?? e);
    return Response.json({ ok: false, error: "Üye bilgisi şu anda alınamadı." }, { status: 502 });
  }
});

export const config: Config = { path: ["/api/admin/members", "/api/admin/members/plan"] };
