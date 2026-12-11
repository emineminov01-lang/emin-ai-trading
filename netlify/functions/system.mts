// GET /api/system — system health, data sources and delays, error log, usage and safety switches (panel only).
// GET /api/system/whale-backup            — list of whale backup days in the separate backup store (panel only)
// GET /api/system/whale-backup?day=DATE   — download one day's backup as JSON, to keep an off-site copy (panel only)
// Read only: nothing here writes, restores or deletes data.
import type { Config } from "@netlify/functions";
import { panelOnly } from "../lib/auth.mts";
import { systemView } from "../lib/system.mts";
import { BACKUP_STORE, backupStore, readBackup, whaleChecksum } from "../lib/whale-data.mts";

async function whaleBackup(url: URL) {
  const day = url.searchParams.get("day");
  if (day !== null) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return Response.json({ error: "Geçersiz gün." }, { status: 400 });
    const b = await readBackup(day);
    if (!b) return Response.json({ error: "Bu gün için yedek yok." }, { status: 404 });
    return new Response(JSON.stringify(b), {
      headers: { "content-type": "application/json", "content-disposition": `attachment; filename="whales-${day}.json"` },
    });
  }
  const { blobs } = await backupStore().list({ prefix: "whales/" });
  const days = await Promise.all(
    blobs.map(async (x) => {
      const b = await readBackup(x.key.slice("whales/".length));
      return b ? { day: b.day, count: b.count, complete: b.complete, backedUpAt: b.backedUpAt, checksumOk: whaleChecksum(b.items) === b.checksum } : null;
    }),
  );
  return Response.json({ store: BACKUP_STORE, days: days.filter(Boolean).sort((a: any, b: any) => (a.day < b.day ? 1 : -1)) });
}

export default panelOnly(async (req: Request) => {
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const url = new URL(req.url);
  try {
    if (url.pathname.endsWith("/whale-backup")) return await whaleBackup(url);
    return Response.json(await systemView());
  } catch (e: any) {
    console.error("system endpoint failed:", e?.message ?? e);
    return Response.json({ error: "Sistem durumu alınamadı." }, { status: 502 });
  }
});

export const config: Config = { path: ["/api/system", "/api/system/whale-backup"] };
