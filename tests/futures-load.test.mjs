// Loading GET /api/futures: error classification, stale view retention, timer uniqueness and source labels.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fetchFuturesView, futuresErrorText, futuresStatusText, keepsFuturesView } from "../public/js/futures-load.js";
import { signalCenterHtml } from "../public/js/signal-center.js";
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const T0 = Date.UTC(2026, 11, 12, 15, 45);
const VIEW = { mode: "stored", lastRun: T0, latest: {}, open: [], history: [], report: null, stats: { overall: { total: 0 } } };
const reply = (status, body, type = "application/json", headers = {}) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type, ...headers } });
const throws = (name) => async () => { const e = new Error(name); e.name = name; throw e; };
const LOGIN_REDIRECT = "<!DOCTYPE html><html><head><title>Login Redirect</title></head><body></body></html>";

test("futures endpoint response is never cached by a shared CDN", () => {
 const endpoint = src("netlify/functions/futures.mts");
 assert.match(endpoint, /"Netlify-CDN-Cache-Control":\s*"private, no-store"/);
 assert.match(endpoint, /"Cache-Control":\s*"private, no-store"/);
 assert.doesNotMatch(endpoint, /"Netlify-CDN-Cache-Control":\s*"public/);
});

test("futures load: 401, 403, 429, 5xx, network, timeout and bad JSON are told apart", async () => {
 const cases = [[throws("TypeError"),"network"],[throws("TimeoutError"),"timeout"],[reply(401,LOGIN_REDIRECT,"text/html"),"preview_session"],[reply(401,{error:"Giriş gerekli.",auth:"login"}),"login"],[reply(403,{error:"plan",auth:"plan"}),"plan"],[reply(403,{error:"yasak",auth:"forbidden"}),"forbidden"],[reply(429,{retryAfter:12}),"rate_limited"],[reply(502,{error:"server"}),"server"],[reply(404,"nf","text/plain"),"http"],[reply(200,"{bad","application/json"),"json"],[reply(200,{latest:{}}),"json"]];
 for (const [f,kind] of cases) assert.equal((await fetchFuturesView(f)).kind,kind);
 assert.equal((await fetchFuturesView(reply(200,VIEW))).ok,true);
});
test("futures load: distinct messages and stale-view policy", () => {
 const kinds=["network","timeout","preview_session","login","plan","forbidden","rate_limited","server","http","json","render"];
 assert.equal(new Set(kinds.map(kind=>futuresErrorText({kind}))).size,kinds.length);
 for (const kind of ["network","timeout","preview_session","rate_limited","server","http","json","render"]) assert.equal(keepsFuturesView(kind),true);
 for (const kind of ["login","plan","forbidden"]) assert.equal(keepsFuturesView(kind),false);
 assert.match(futuresStatusText({kind:"server",status:502},T0),/güncel olmayabilir/);
});
test("dashboard: exactly one futures timer and separate source labels", () => {
 const html=src("public/index.html");
 assert.equal(html.match(/setInterval\(loadFutures/g)?.length,1);
 for (const k of ["futures","chart-ai","spot"]) assert.match(html,new RegExp(`data-source="${k}"`));
});
test("signal center: stale view remains visible with warning; error is escaped without a view", () => {
 const html=signalCenterHtml(VIEW,"15m",{stale:{message:"HTTP 502 — güncel olmayabilir"}});
 assert.match(html,/stale-view/); assert.match(html,/<table/);
 assert.match(signalCenterHtml(null,"15m",{message:"<b>hata</b>"}),/&lt;b&gt;hata&lt;\/b&gt;/);
});
