// Dashboard sign-in and password reset. The browser flows (public/js/auth.js) must call Netlify Identity
// same-origin at /.netlify/identity — a server function cannot reach it behind site protection — and must
// never reveal whether an address has an account. Identity is mocked; no real email is sent.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";

let a, authLib, authFn, calls, replies, jar;
const realFetch = globalThis.fetch;

// Minimal cookie jar standing in for document.cookie.
function installDocument() {
  jar = new Map();
  globalThis.document = {
    get cookie() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(str) {
      const [pair, ...attrs] = str.split(";").map((s) => s.trim());
      const [k, v] = pair.split("=");
      if (attrs.some((x) => /^expires=Thu, 01 Jan 1970/i.test(x))) jar.delete(k);
      else jar.set(k, v);
      assert.ok(attrs.includes("secure") && attrs.includes("path=/") && attrs.includes("samesite=lax"), `cookie attributes: ${str}`);
    },
  };
}

const reply = (status, body, type = "application/json") =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type } });
const GATE = () => reply(401, "<!DOCTYPE html><title>Login Redirect</title>", "text/html"); // Netlify site protection
const tokens = (n = 1) => ({ access_token: `h.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }))}.s${n}`, refresh_token: `r${n}`, token_type: "bearer", expires_in: 3600 });

before(async () => {
  a = await import("../public/js/auth.js");
  authLib = await import("../netlify/lib/auth.mts");
  authFn = (await import("../netlify/functions/auth.mts")).default;
});

beforeEach(() => {
  installDocument();
  calls = [];
  replies = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body, credentials: init.credentials });
    const next = replies.shift();
    assert.ok(next, `unexpected request ${url}`);
    return next();
  };
});

after(() => {
  globalThis.fetch = realFetch;
  delete globalThis.document;
  authLib.setPanelUserResolver(null);
});

test("reset request goes from the browser to Identity /recover (same origin), not through a server function", async () => {
  replies.push(() => reply(200, {}));
  const r = await a.requestRecovery("  emin.eminov03@hotmail.com ");
  assert.equal(r.ok, true);
  assert.equal(r.message, a.RECOVERY_SENT);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/.netlify/identity/recover");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].credentials, "same-origin");
  assert.deepEqual(JSON.parse(calls[0].body), { email: "emin.eminov03@hotmail.com" });
});

test("unknown address gets the same answer as a real one (no account enumeration)", async () => {
  replies.push(() => reply(404, { code: 404, msg: "User not found" }));
  const r = await a.requestRecovery("nobody@example.com");
  assert.equal(r.ok, true);
  assert.equal(r.message, a.RECOVERY_SENT);
});

test("rate limit and site-protection failures are reported instead of a false 'sent'", async () => {
  replies.push(() => reply(429, { code: 429, msg: "Rate limit exceeded" }));
  let r = await a.requestRecovery("emin.eminov03@hotmail.com");
  assert.equal(r.ok, false);
  assert.match(r.error, /15 dakika/);

  replies.push(GATE);
  r = await a.requestRecovery("emin.eminov03@hotmail.com");
  assert.equal(r.ok, false);
  assert.match(r.error, /Netlify girişini/);
});

test("recovery link: token is verified once, new password saved, session cookies set", async () => {
  const t = tokens(1);
  replies.push(() => reply(200, t), () => reply(200, { id: "u1", email: "emin.eminov03@hotmail.com" }));
  const r = await a.resetPassword("RECOVERY_TOKEN_X", "yeni-Guclu-sifre-42", {});
  assert.equal(r.ok, true);
  assert.equal(calls[0].url, "/.netlify/identity/verify");
  assert.deepEqual(JSON.parse(calls[0].body), { token: "RECOVERY_TOKEN_X", type: "recovery" });
  assert.equal(calls[1].url, "/.netlify/identity/user");
  assert.equal(calls[1].method, "PUT");
  assert.equal(calls[1].headers.authorization, `Bearer ${t.access_token}`);
  assert.deepEqual(JSON.parse(calls[1].body), { password: "yeni-Guclu-sifre-42" });
  assert.equal(decodeURIComponent(jar.get("nf_jwt")), t.access_token);
  assert.equal(jar.get("nf_refresh"), "r1");
});

test("rejected password can be retried without burning the one-time link; bad link is explained", async () => {
  const state = {};
  replies.push(() => reply(200, tokens(2)), () => reply(422, { code: 422, msg: "Password is too weak" }));
  let r = await a.resetPassword("TOK", "12345678", state);
  assert.equal(r.ok, false);
  assert.match(r.error, /Şifre kabul edilmedi/);
  assert.equal(jar.has("nf_jwt"), false, "no session until the password is saved");

  replies.push(() => reply(200, {}));
  r = await a.resetPassword("TOK", "daha-guclu-sifre-99", state);
  assert.equal(r.ok, true);
  assert.equal(calls.filter((c) => c.url.endsWith("/verify")).length, 1, "link verified only once");

  replies.push(() => reply(404, { code: 404, msg: "User not found" }));
  r = await a.resetPassword("USED", "daha-guclu-sifre-99", {});
  assert.equal(r.ok, false);
  assert.match(r.error, /süresi dolmuş/);

  r = await a.resetPassword("TOK", "kisa", {});
  assert.equal(r.ok, false, "short password refused before any request");
  assert.equal(calls.length, 4);
});

test("invite acceptance and sign-in use Identity directly; wrong password gets a neutral message", async () => {
  replies.push(() => reply(200, tokens(3)));
  assert.equal((await a.acceptInvitation("INV", "guclu-sifre-123")).ok, true);
  assert.deepEqual(JSON.parse(calls[0].body), { token: "INV", password: "guclu-sifre-123", type: "signup" });

  replies.push(() => reply(400, { error: "invalid_grant", error_description: "No user found with that email, or password invalid." }));
  let r = await a.signIn("emin.eminov03@hotmail.com", "yanlis");
  assert.equal(r.ok, false);
  assert.equal(r.error, "E-posta veya şifre hatalı.");
  const form = new URLSearchParams(calls[1].body);
  assert.equal(calls[1].url, "/.netlify/identity/token");
  assert.equal(form.get("grant_type"), "password");
  assert.equal(form.get("username"), "emin.eminov03@hotmail.com");

  replies.push(GATE);
  r = await a.signIn("emin.eminov03@hotmail.com", "dogru");
  assert.match(r.error, /Netlify girişini/, "site-protection 401 is not shown as a wrong password");

  replies.push(() => reply(200, tokens(4)));
  r = await a.signIn("emin.eminov03@hotmail.com", "dogru");
  assert.equal(r.ok, true);
  assert.equal(jar.get("nf_refresh"), "r4");
});

test("server: /api/auth/me still requires a session and decides panel access (admin role)", async () => {
  const me = () => authFn(new Request("https://example.netlify.app/api/auth/me"));
  authLib.setPanelUserResolver(async () => null);
  let res = await me();
  assert.equal(res.status, 401);
  assert.match(res.headers.get("cache-control"), /no-store/);

  authLib.setPanelUserResolver(async () => ({ id: "u1", email: "emin.eminov03@hotmail.com", roles: [] }));
  res = await me();
  assert.equal(res.status, 200);
  assert.equal((await res.json()).panelAccess, false, "an account without the admin role does not open the panel");

  authLib.setPanelUserResolver(async () => ({ id: "u1", email: "emin.eminov03@hotmail.com", roles: ["admin"] }));
  res = await me();
  assert.equal((await res.json()).panelAccess, true);
});

test("server: cross-origin logout refused; removed server-side login/reset routes are gone", async () => {
  let res = await authFn(new Request("https://example.netlify.app/api/auth/logout", { method: "POST", headers: { origin: "https://evil.example" } }));
  assert.equal(res.status, 403);
  for (const p of ["login", "recover-request", "recover", "invite", "confirm"]) {
    res = await authFn(new Request(`https://example.netlify.app/api/auth/${p}`, { method: "POST", headers: { origin: "https://example.netlify.app" } }));
    assert.equal(res.status, 404, p);
  }
});
