// Shadow V1 — admin report access: only the Identity "admin" role, checked on the server (K9). Plan roles and
// PANEL_ALLOWED_EMAILS are refused; responses are private and never cached; the run endpoint is same-origin POST.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { setShadowUserResolver, resetShadowRateLimit } from "../netlify/shadow/admin.mts";
import { setShadowRepo } from "../netlify/shadow/repo.mts";
import { setShadowMarket } from "../netlify/shadow/market-data.mts";
import { setBaselineReader } from "../netlify/shadow/baseline.mts";
import { memoryRepo } from "./shadow-helpers.mjs";
import handler from "../netlify/functions/shadow-report.mts";

const ORIGIN = "https://example.netlify.app";
const repo = memoryRepo();
setShadowRepo(repo);
setShadowMarket({
  klines: async () => [],
  klinesFrom: async () => [],
  markKlines: async () => [],
  markKlinesFrom: async () => [],
  funding: async () => [],
  source: () => "stub",
});
setBaselineReader(async () => ({
  trackingSince: 1,
  records: [
    { id: "BTC-1h-1", symbol: "BTC", tf: "1h", dir: "LONG", status: "SL", r: -1, entry: 100, risk: 1, time: Date.now(), hits: [false, false, false] },
    { id: "BTC-15m-1", symbol: "BTC", tf: "15m", dir: "LONG", status: "TP3", r: 2, entry: 100, risk: 1, time: Date.now(), hits: [true, true, true] },
    { id: "XAU-1h-1", symbol: "XAU", tf: "1h", dir: "LONG", status: "TP3", r: 2, entry: 100, risk: 1, time: Date.now(), hits: [true, true, true] },
  ],
  ledger: [],
}));
after(() => {
  setShadowUserResolver(null);
  setShadowRepo(null);
  setShadowMarket(null);
  setBaselineReader(null);
  delete process.env.PANEL_ALLOWED_EMAILS;
});

const as = (user) => setShadowUserResolver(async () => user);
const get = (path = "/api/shadow/report") => handler(new Request(`${ORIGIN}${path}`));
const post = (origin = ORIGIN) => handler(new Request(`${ORIGIN}/api/shadow/run`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" }));

test("no session → 401; members, PRO / PREMIUM and allow-listed emails without the admin role → 403", async () => {
  resetShadowRateLimit();
  as(null);
  let res = await get();
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  for (const roles of [[], ["pro"], ["premium"], ["editor"], ["Admin "]]) {
    as({ id: `u-${roles.join("")}`, email: "member@example.com", roles });
    res = await get();
    assert.equal(res.status, 403, `roles ${JSON.stringify(roles)}`);
    assert.equal((await res.json()).auth, "forbidden");
  }
  process.env.PANEL_ALLOWED_EMAILS = "operator@example.com";
  as({ id: "op", email: "operator@example.com", roles: [] });
  assert.equal((await get()).status, 403, "PANEL_ALLOWED_EMAILS does not give access to the shadow report");
  assert.equal((await post()).status, 403);
  delete process.env.PANEL_ALLOWED_EMAILS;
});

test("admin role → report with frozen spec hash and a read-only live 1h baseline (4 crypto, 1h only); private, uncached", async () => {
  resetShadowRateLimit();
  as({ id: "admin1", email: "owner@example.com", roles: ["admin"] });
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal(res.headers.get("netlify-cdn-cache-control"), null);
  const r = await res.json();
  assert.equal(r.strategy.version, "V1");
  assert.match(r.strategy.specHash, /^[0-9a-f]{64}$/);
  assert.equal(r.reference.full.trades, 1652);
  assert.equal(r.baseline.all.closed, 1, "only BTC 1h counts; 15m and XAU are excluded");
  assert.equal(r.shadow.summary.closed, 0);
  assert.equal(r.shadow.summary.reliable, false);
  assert.ok(!JSON.stringify(r).match(/postgres(ql)?:\/\//i), "no connection string in the report");
});

test("methods and routes: GET only on report, POST only on run; cross-origin run refused; cooldown", async () => {
  resetShadowRateLimit();
  as({ id: "admin2", email: "owner@example.com", roles: ["admin"] });
  assert.equal((await handler(new Request(`${ORIGIN}/api/shadow/report`, { method: "POST", headers: { origin: ORIGIN } }))).status, 405);
  assert.equal((await get("/api/shadow/run")).status, 405);
  assert.equal((await post("https://evil.example")).status, 403);
  const first = await post();
  assert.equal(first.status, 200);
  assert.equal((await first.json()).run.trigger, "manual");
  assert.equal((await post()).status, 429, "at most one manual run per 10 minutes");
});

test("rate limit per admin user", async () => {
  resetShadowRateLimit();
  as({ id: "admin3", email: "owner@example.com", roles: ["admin"] });
  let last;
  for (let i = 0; i < 61; i++) last = await get();
  assert.equal(last.status, 429);
});
