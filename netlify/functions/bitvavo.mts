// GET  /api/bitvavo/status — Bitvavo read-only connection status for the dashboard (no amounts, no secrets).
// POST /api/bitvavo/test   — dashboard button: run a fresh balance-read test (20 s global cooldown).
// Read only: trading and withdrawals are disabled; no order or withdrawal endpoint exists in this code.
import { panelOnly } from "../lib/auth.mts";
import type { Config } from "@netlify/functions";
import { manualBalanceTest, publicBitvavoStatus } from "../lib/bitvavo-service.mts";

export default panelOnly(async (req: Request) => {
  const { pathname, origin } = new URL(req.url);
  try {
    if (pathname.endsWith("/status")) {
      if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
      return Response.json(await publicBitvavoStatus(), {
        headers: { "Netlify-CDN-Cache-Control": "public, max-age=30, stale-while-revalidate=30", "Cache-Control": "no-cache" },
      });
    }
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const reqOrigin = req.headers.get("origin");
    if (reqOrigin && reqOrigin !== origin) return new Response("Forbidden", { status: 403 });
    return Response.json(await manualBalanceTest(), { headers: { "Cache-Control": "no-store" } });
  } catch (e: any) {
    console.error("bitvavo endpoint failed:", e?.message ?? e);
    return Response.json({ error: "Bitvavo durumu alınamadı." }, { status: 502 });
  }
});

export const config: Config = { path: ["/api/bitvavo/status", "/api/bitvavo/test"] };
