// V2-BE1 shadow ledger — admin only (Identity "admin" role, checked on the server): read-only V1 vs V2-BE1 comparison.
//   GET /api/shadow/be1   same V1 positions, V1 exit vs. stop-to-entry-at-+1R exit
// Research only: no order, no Telegram, no live record, no member screen.
import type { Config } from "@netlify/functions";
import { adminOnly, json } from "../shadow/admin.mts";
import { compareBE1 } from "../shadow/be1.mts";

export default adminOnly(async (req: Request) => {
  if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
  try {
    return json(await compareBE1());
  } catch {
    return json({ error: "V2-BE1 raporu şu anda alınamadı." }, 502);
  }
});

export const config: Config = { path: "/api/shadow/be1" };
