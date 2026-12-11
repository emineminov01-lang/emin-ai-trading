// Shadow (gölge) engine Candidate V1 — admin only (Netlify Identity "admin" role, checked on the server).
//   GET  /api/shadow/report   shadow results, signals, runs and the live 1h engine as a read-only comparison
//   POST /api/shadow/run      run the shadow step now (same-origin, at most once per 10 minutes) — used on Deploy
//                             Previews, where scheduled functions do not run
// Simulation only: no order, no Telegram, no live records, no member screens.
import type { Config } from "@netlify/functions";
import { verifyRequestOrigin } from "@netlify/identity";
import { adminOnly, json } from "../shadow/admin.mts";
import { redact, shadowRepo } from "../shadow/repo.mts";
import { buildReport } from "../shadow/report.mts";
import { runShadow } from "../shadow/runner.mts";
import { SPEC } from "../shadow/spec.mts";

const MANUAL_RUN_COOLDOWN_MS = 10 * 60_000;

export default adminOnly(async (req: Request) => {
  const action = new URL(req.url).pathname.replace(/\/+$/, "").split("/").pop();
  try {
    if (action === "report") {
      if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
      return json(await buildReport(shadowRepo()));
    }
    if (action === "run") {
      if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
      try {
        verifyRequestOrigin(req);
      } catch {
        return json({ error: "Geçersiz istek kaynağı." }, 403);
      }
      const repo = shadowRepo();
      const last = await repo.lastRunAt(SPEC.version);
      if (last && Date.now() - last < MANUAL_RUN_COOLDOWN_MS) return json({ error: `Gölge çalışması yakın zamanda yapıldı; ${Math.ceil((MANUAL_RUN_COOLDOWN_MS - (Date.now() - last)) / 60_000)} dk sonra tekrar deneyin.` }, 429);
      const r = await runShadow({ repo, trigger: "manual" });
      return json({ ok: r.status === "OK" || r.status === "PARTIAL", run: r }, r.status === "ERROR" ? 502 : 200);
    }
    return json({ error: "Not found" }, 404);
  } catch (e) {
    console.error("shadow endpoint failed:", redact(e));
    return json({ error: "Gölge raporu şu anda alınamadı." }, 502);
  }
});

export const config: Config = { path: ["/api/shadow/report", "/api/shadow/run"] };
