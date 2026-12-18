// Shadow V1 — the admin page (public/shadow.html) uses the dashboard's Netlify Identity session: the same nf_jwt /
// nf_refresh cookies, renewed in the browser before each API call exactly like the dashboard (public/js/auth.js).
// The page's own script runs here against the real /api/shadow/report handler; the server-side check stays the
// "admin" role only. Identity is mocked; no shadow run is started (POST /api/shadow/run is never called).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setShadowUserResolver, resetShadowRateLimit } from "../netlify/shadow/admin.mts";
import { setShadowRepo } from "../netlify/shadow/repo.mts";
import { setShadowMarket } from "../netlify/shadow/market-data.mts";
import { setBaselineReader } from "../netlify/shadow/baseline.mts";
import { memoryRepo } from "./shadow-helpers.mjs";
import handler from "../netlify/functions/shadow-report.mts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = readFileSync(join(ROOT, "public/shadow.html"), "utf8");
const SCRIPT = PAGE.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
const ORIGIN = "https://example.netlify.app";
const dir = mkdtempSync(join(tmpdir(), "shadow-session-"));
const realFetch = globalThis.fetch;

setShadowRepo(memoryRepo());
setShadowMarket({ klines: async () => [], klinesFrom: async () => [], markKlines: async () => [], markKlinesFrom: async () => [], funding: async () => [], source: () => "stub" });
setBaselineReader(async () => ({ trackingSince: 1, records: [], ledger: [] }));

after(() => {
  globalThis.fetch = realFetch;
  delete globalThis.document;
  setShadowUserResolver(null);
  setShadowRepo(null);
  setShadowMarket(null);
  setBaselineReader(null);
  rmSync(dir, { recursive: true, force: true });
});

const jwt = (name, expInS) => `h.${btoa(JSON.stringify({ sub: name, exp: Math.floor(Date.now() / 1000) + expInS }))}.s`;
const ADMIN = { id: "u-admin", email: "admin@example.com", roles: ["admin"] };
const MEMBER = { id: "u-member", email: "member@example.com", roles: ["pro"] };

// Runs the page script once with a cookie jar and a mocked Identity. The server resolves the user from the nf_jwt
// cookie the browser sends with the request — an expired access token reads as signed out, as on Netlify.
let run = 0;
async function openPage({ cookies, identity, users }) {
  const jar = new Map(Object.entries(cookies));
  const calls = [];
  const els = new Map();
  globalThis.document = {
    get cookie() {
      return [...jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
    },
    set cookie(str) {
      const [pair, ...attrs] = str.split(";").map((s) => s.trim());
      const i = pair.indexOf("=");
      const k = pair.slice(0, i);
      assert.ok(attrs.includes("path=/") && attrs.includes("secure") && attrs.includes("samesite=lax"), `cookie attributes: ${str}`);
      if (attrs.some((x) => /^expires=Thu, 01 Jan 1970/i.test(x))) jar.delete(k);
      else jar.set(k, decodeURIComponent(pair.slice(i + 1)));
    },
    getElementById(id) {
      if (!els.has(id)) els.set(id, { id, innerHTML: "", textContent: "", disabled: false, onclick: null });
      return els.get(id);
    },
  };
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    const method = init.method ?? "GET";
    calls.push({ path, method, jwt: jar.get("nf_jwt") ?? null, body: init.body ? String(init.body) : null });
    if (path === "/.netlify/identity/token") return identity(new URLSearchParams(String(init.body)));
    // read-only V1 / V2-BE1 comparison loaded after the report (no database in this test)
    if (path === "/api/shadow/be1" && method === "GET") return Response.json({ note: "", v1: { trades: 0, winRate: null, avgNetR: null, totalNetR: 0, profitFactor: null, maxDrawdownR: 0 }, be1: { trades: 0, winRate: null, avgNetR: null, totalNetR: 0, profitFactor: null, maxDrawdownR: 0 } });
    assert.ok(path.startsWith("/api/shadow/report") && method === "GET", `unexpected request ${method} ${path}`);
    const token = jar.get("nf_jwt");
    const user = token && users[token] && JSON.parse(atob(token.split(".")[1])).exp > Date.now() / 1000 ? users[token] : null;
    setShadowUserResolver(async () => user);
    resetShadowRateLimit();
    return handler(new Request(ORIGIN + path, { method, headers: { accept: "application/json" } }));
  };
  const file = join(dir, `page-${++run}.mjs`);
  writeFileSync(file, SCRIPT);
  await import(pathToFileURL(file).href);
  const app = els.get("app");
  for (let i = 0; i < 400 && !app.innerHTML; i++) await new Promise((r) => setTimeout(r, 5));
  return { html: app.innerHTML, calls, jar };
}

const identityJson = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("expired dashboard token: the page renews it in the browser first, then the admin gets the report (200)", async () => {
  const stale = jwt("admin-old", -120);
  const fresh = jwt("admin-new", 3600);
  const { html, calls, jar } = await openPage({
    cookies: { nf_jwt: stale, nf_refresh: "r1" },
    identity: (form) => {
      assert.equal(form.get("grant_type"), "refresh_token");
      assert.equal(form.get("refresh_token"), "r1");
      return identityJson(200, { access_token: fresh, refresh_token: "r2", token_type: "bearer", expires_in: 3600 });
    },
    users: { [stale]: ADMIN, [fresh]: ADMIN },
  });
  assert.deepEqual(calls.map((c) => c.path).filter((p) => p !== "/api/shadow/be1"), ["/.netlify/identity/token", "/api/shadow/report"], "Identity renewal before the report call");
  for (const c of calls.filter((x) => x.path === "/api/shadow/be1")) assert.equal(c.jwt, fresh, "the V2-BE1 request carries the renewed token");
  assert.equal(calls[1].jwt, fresh, "the report request carries the renewed token");
  assert.equal(jar.get("nf_jwt"), fresh);
  assert.equal(jar.get("nf_refresh"), "r2");
  assert.match(html, /Strateji ve sürüm/, "report rendered");
  assert.ok(!/Giriş gerekli/.test(html));
  assert.ok(!calls.some((c) => c.path.includes("/api/shadow/run")), "the shadow run is never started");
});

test("valid dashboard token: no renewal, the same session reaches the report directly", async () => {
  const token = jwt("admin", 3000);
  const { html, calls } = await openPage({ cookies: { nf_jwt: token, nf_refresh: "r1" }, identity: () => assert.fail("no renewal needed"), users: { [token]: ADMIN } });
  assert.deepEqual(calls.map((c) => c.path).filter((p) => p !== "/api/shadow/be1"), ["/api/shadow/report"]);
  assert.equal(calls[0].jwt, token);
  assert.match(html, /Strateji ve sürüm/);
});

test("before the fix (no browser renewal) the same expired token reads as signed out → 401", async () => {
  // What the page used to send: the stale cookie, straight to the server.
  const stale = jwt("admin-old", -120);
  setShadowUserResolver(async () => null); // the server cannot accept an expired access token
  resetShadowRateLimit();
  const res = await handler(new Request(`${ORIGIN}/api/shadow/report`, { headers: { cookie: `nf_jwt=${stale}` } }));
  assert.equal(res.status, 401);
  assert.equal((await res.json()).auth, "login");
});

test("no session → 401 'Giriş gerekli' with a link to the dashboard sign-in; no Identity call", async () => {
  const { html, calls } = await openPage({ cookies: {}, identity: () => assert.fail("nothing to renew"), users: {} });
  assert.deepEqual(calls.map((c) => c.path).filter((p) => p !== "/api/shadow/be1"), ["/api/shadow/report"]);
  assert.match(html, /Giriş gerekli/);
  assert.match(html, /href="\/"/);
});

test("signed in without the admin role → 403, even with a renewed token (the check stays on the server)", async () => {
  const stale = jwt("member-old", -60);
  const fresh = jwt("member-new", 3600);
  const { html, calls } = await openPage({
    cookies: { nf_jwt: stale, nf_refresh: "m1" },
    identity: () => identityJson(200, { access_token: fresh, refresh_token: "m2" }),
    users: { [fresh]: MEMBER },
  });
  assert.equal(calls.at(-1).jwt, fresh);
  assert.match(html, /yalnızca admin rolüne açıktır/);
  assert.ok(!/Strateji ve sürüm/.test(html));
});

test("rejected refresh token → session cookies cleared, 401; a gate (non-JSON) answer leaves the session alone", async () => {
  const stale = jwt("admin-old", -60);
  let r = await openPage({ cookies: { nf_jwt: stale, nf_refresh: "used" }, identity: () => identityJson(400, { error: "invalid_grant" }), users: { [stale]: ADMIN } });
  assert.equal(r.jar.has("nf_jwt") || r.jar.has("nf_refresh"), false);
  assert.match(r.html, /Giriş gerekli/);

  r = await openPage({
    cookies: { nf_jwt: stale, nf_refresh: "r1" },
    identity: () => new Response("<!DOCTYPE html><title>Login Redirect</title>", { status: 401, headers: { "content-type": "text/html" } }),
    users: {},
  });
  assert.equal(r.jar.get("nf_refresh"), "r1", "site-protection gate does not end the Identity session");
});

test("page: renews before both API calls, same cookie names and attributes as the dashboard, still no dashboard module", () => {
  const auth = readFileSync(join(ROOT, "public/js/auth.js"), "utf8");
  for (const attr of ["path=/; secure; samesite=lax"]) {
    assert.ok(auth.includes(attr) && SCRIPT.includes(attr), `cookie attributes ${attr}`);
  }
  assert.match(SCRIPT, /await renewSession\(\);\s*const res = await fetch\("\/api\/shadow\/report"/);
  assert.match(SCRIPT, /await renewSession\(\);\s*const res = await fetch\("\/api\/shadow\/run"/);
  assert.match(SCRIPT, /`\$\{IDENTITY\}\/token`/);
  assert.ok(!/auth\.js|plans\.js|futures\.js/.test(PAGE));
  assert.ok(!/localStorage|sessionStorage/.test(SCRIPT), "tokens live only in the Identity cookies");
});
