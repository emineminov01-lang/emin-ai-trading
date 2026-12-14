// Shadow V1 — isolation from the live system. If any of these fail, the shadow engine must not be deployed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAll } from "./shadow-fixture.mjs";
import { memoryRepo, sliceFrom } from "./shadow-helpers.mjs";
import { ALLOWED_PATHS, HOSTS, assertAllowed, createMarketData } from "../netlify/shadow/market-data.mts";
import { runShadow } from "../netlify/shadow/runner.mts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const SHADOW_FILES = [
  ...readdirSync(join(ROOT, "netlify/shadow")).filter((f) => f.endsWith(".mts")).map((f) => `netlify/shadow/${f}`),
  "netlify/functions/shadow-run.mts",
  "netlify/functions/shadow-report.mts",
];
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const importsOf = (src) => [...src.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/g), ...src.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);

// Every module reachable from the shadow code, with the external packages it uses.
function graph() {
  const seen = new Set();
  const external = new Map();
  const stack = [...SHADOW_FILES];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    for (const spec of importsOf(read(f))) {
      if (spec.startsWith(".")) stack.push(relative(ROOT, resolve(ROOT, dirname(f), spec)));
      else external.set(spec, [...(external.get(spec) ?? []), f]);
    }
  }
  return { files: [...seen].sort(), external };
}

test("import graph: shadow code reaches only its own modules and pure shared helpers — no live engine, Telegram, Bitvavo, Blobs writer or AI", () => {
  const { files, external } = graph();
  const allowedInternal = (f) => f.startsWith("netlify/shadow/") || f === "netlify/functions/shadow-run.mts" || f === "netlify/functions/shadow-report.mts" || ["public/js/engine.js", "public/js/chart-patterns.js", "public/js/verify.js", "public/js/futures.js", "public/js/markets.js"].includes(f);
  const bad = files.filter((f) => !allowedInternal(f));
  assert.deepEqual(bad, [], `shadow code reaches: ${bad.join(", ")}`);
  assert.ok(!files.some((f) => f.startsWith("netlify/lib/")), "no live server module");
  const allowedExternal = { "@netlify/database": null, "@netlify/identity": null, "@netlify/functions": null, "node:crypto": null, "@netlify/blobs": ["netlify/shadow/baseline.mts"] };
  for (const [pkg, users] of external) {
    assert.ok(pkg in allowedExternal, `package not allowed in shadow code: ${pkg} (${users.join(", ")})`);
    if (allowedExternal[pkg]) assert.deepEqual([...new Set(users)], allowedExternal[pkg], `${pkg} used outside the read-only baseline`);
  }
});

test("shadow source: no credentials, no exchange keys, no signatures, no order / leverage / withdrawal paths, no Telegram or Bitvavo endpoints", () => {
  const forbidden = [
    /process\.env/,
    /Netlify\.env/,
    /\b(TELEGRAM|BITVAVO|BINANCE|GEMINI|PANEL)_[A-Z_]+/,
    /X-MBX-APIKEY/i,
    /createHmac/,
    /signature/i,
    /\/(fapi|dapi|api|sapi)\/v\d\/(order|batchOrders|leverage|marginType|positionSide|listenKey|account|balance)/i,
    /\/sapi\//,
    /withdraw/i,
    /api\.telegram\.org/,
    /bitvavo\.com/,
    /sendMessage|editMessage/,
    /TRADING_ENABLED|WITHDRAWALS_ENABLED|WHALE_TELEGRAM_ALERTS_ENABLED/,
  ];
  for (const f of [...SHADOW_FILES, "public/shadow.html"]) {
    const src = stripComments(read(f));
    for (const re of forbidden) assert.ok(!re.test(src), `${f} matches ${re}`);
  }
});

test("Blobs: the shadow engine only READS the live futures document; it never writes, deletes or lists", () => {
  // No other shadow file can even reach Blobs (no import, no getStore)…
  for (const f of SHADOW_FILES) {
    const src = stripComments(read(f));
    if (f !== "netlify/shadow/baseline.mts") assert.ok(!/getStore|@netlify\/blobs|setJSON/.test(src), `${f} touches Blobs`);
  }
  // …and the one that can only calls get() on the store, once.
  const b = stripComments(read("netlify/shadow/baseline.mts"));
  assert.ok(!/\.(set|setJSON|delete|list|getWithMetadata|getMetadata)\s*\(/.test(b), "baseline may write Blobs");
  assert.equal((b.match(/getStore\(/g) ?? []).length, 1);
  assert.match(b, /getStore\(\{ name: LIVE_STORE, consistency: "eventual" \}\)\.get\(LIVE_KEY, \{ type: "json" \}\)/);
});

test("the live system does not know the shadow engine: no live module, endpoint or member screen refers to it", () => {
  const live = [
    ...readdirSync(join(ROOT, "netlify/lib")).map((f) => `netlify/lib/${f}`),
    ...readdirSync(join(ROOT, "netlify/functions")).filter((f) => !f.startsWith("shadow-")).map((f) => `netlify/functions/${f}`),
    ...readdirSync(join(ROOT, "public/js")).map((f) => `public/js/${f}`),
    "public/index.html",
  ];
  for (const f of live) assert.ok(!/netlify\/shadow|\.\.\/shadow\/|\/api\/shadow|shadow\.html|shadow_|gölge motor/i.test(read(f)), `${f} refers to the shadow engine`);
});

test("migration: one additive file that only creates shadow_* tables and indexes", () => {
  const dir = "netlify/database/migrations";
  const files = readdirSync(join(ROOT, dir)).sort();
  // Besides the V1 file, only the separate additive V2-BE1 table may exist (checked in shadow-be1.test.mjs).
  assert.deepEqual(files, ["20261211233000_create-shadow-v1-tables.sql", "20261214090000_create-shadow-be1-table.sql"]);
  const sql = read(`${dir}/20261211233000_create-shadow-v1-tables.sql`).replace(/--.*$/gm, "");
  assert.ok(!/\b(DROP|ALTER|DELETE|UPDATE|TRUNCATE|INSERT|GRANT|REVOKE|RENAME|COPY|DO\s|CREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|TRIGGER|EXTENSION|ROLE|SCHEMA|VIEW))\b/i.test(sql), "only CREATE TABLE / CREATE INDEX");
  const statements = sql.split(";").map((s) => s.trim()).filter(Boolean);
  assert.ok(statements.length >= 6);
  for (const s of statements) {
    const m = s.match(/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(\w+)/i) ?? s.match(/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+\w+\s+ON\s+(\w+)/i);
    assert.ok(m, `unexpected statement: ${s.slice(0, 60)}`);
    assert.match(m[1], /^shadow_/, `table outside the shadow namespace: ${m[1]}`);
  }
});

test("repository SQL touches only shadow_* tables", () => {
  const src = stripComments(read("netlify/shadow/repo.mts"));
  // every SQL text sent by the repository (string literals that start with a SQL verb)
  const sql = [...src.matchAll(/"((?:SELECT|INSERT|UPDATE|BEGIN|COMMIT|ROLLBACK)[^"]*)"/g)].map((m) => m[1]);
  assert.ok(sql.length >= 15, `found ${sql.length} SQL statements`);
  const tables = sql.flatMap((q) => [...q.matchAll(/(?<!EPOCH )\b(?:FROM|INTO|UPDATE|JOIN)\s+([a-z_][a-z0-9_]*)/g)].map((m) => m[1]));
  assert.ok(tables.length >= 8);
  for (const t of tables) assert.match(t, /^shadow_/, `query on ${t}`);
  assert.ok(!/\b(DROP|ALTER|TRUNCATE|DELETE)\b/i.test(src.replace(/\/\/.*$/gm, "")), "the repository never deletes");
});

test("safety switches unchanged: trading and withdrawals disabled, whale Telegram alerts off, payments off", async () => {
  const bitvavo = await import("../netlify/lib/bitvavo.mts");
  const fmt = await import("../netlify/lib/telegram-format.mts");
  const mem = await import("../netlify/lib/membership.mts");
  assert.equal(bitvavo.TRADING_ENABLED, false);
  assert.equal(bitvavo.WITHDRAWALS_ENABLED, false);
  assert.equal(fmt.WHALE_TELEGRAM_ALERTS_ENABLED, false);
  assert.equal(mem.PAYMENTS_ENABLED, false);
  assert.match(read("netlify/lib/bitvavo.mts"), /export const TRADING_ENABLED = false;/);
  assert.match(read("netlify/lib/bitvavo.mts"), /export const WITHDRAWALS_ENABLED = false;/);
  assert.match(read("netlify/lib/telegram-format.mts"), /export const WHALE_TELEGRAM_ALERTS_ENABLED = false;/);
});

test("market data client: only GET to the allowlisted Binance USDⓈ-M public paths, symbols and 1h interval", () => {
  const ok = "https://www.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1h&limit=1500";
  assert.doesNotThrow(() => assertAllowed(ok));
  assert.doesNotThrow(() => assertAllowed("https://fapi.binance.com/fapi/v1/fundingRate?symbol=SOLUSDT&startTime=1&limit=1000"));
  const refused = [
    [ok, "POST"],
    [ok, "DELETE"],
    ["https://fapi.binance.com/fapi/v1/order?symbol=BTCUSDT&interval=1h", "GET"],
    ["https://fapi.binance.com/fapi/v1/leverage?symbol=BTCUSDT&interval=1h", "GET"],
    ["https://fapi.binance.com/fapi/v2/account?symbol=BTCUSDT&interval=1h", "GET"],
    ["https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1h", "GET"],
    ["https://api.telegram.org/bot1/sendMessage?symbol=BTCUSDT&interval=1h", "GET"],
    ["https://api.bitvavo.com/v2/balance", "GET"],
    ["https://www.binance.com/fapi/v1/klines?symbol=DOGEUSDT&interval=1h", "GET"],
    ["https://www.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=15m", "GET"],
    ["https://www.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1h&signature=abc", "GET"],
    ["https://www.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1h&timestamp=1", "GET"],
  ];
  for (const [url, method] of refused) assert.throws(() => assertAllowed(url, method), undefined, `${method} ${url}`);
  assert.deepEqual(HOSTS, ["https://fapi.binance.com", "https://www.binance.com"]);
  assert.deepEqual([...ALLOWED_PATHS].sort(), ["/fapi/v1/fundingRate", "/fapi/v1/klines", "/fapi/v1/markPriceKlines"]);
});

// Binance-format responses from the fixture, for a run through the REAL client with a stubbed fetch.
function binanceStub(data, now, calls) {
  const H = 3600_000;
  const by = Object.fromEntries(data.map((d) => [d.symbol, d]));
  return async (url, init = {}) => {
    calls.push({ url, method: init.method, headers: init.headers ?? null, body: init.body ?? null });
    const u = new URL(url);
    if (u.origin === "https://fapi.binance.com") return new Response('{"code":0,"msg":"restricted"}', { status: 451 });
    const d = by[u.searchParams.get("symbol").replace("USDT", "")];
    const formingOpen = Math.floor(now / H) * H;
    const last = Math.floor((formingOpen - d.candles[0].openTime) / H);
    const limit = Number(u.searchParams.get("limit"));
    if (u.pathname === "/fapi/v1/fundingRate") {
      const st = Number(u.searchParams.get("startTime"));
      return Response.json(d.funding.filter((f) => f.t >= st && f.t <= now).slice(0, limit).map((f) => ({ symbol: `${d.symbol}USDT`, fundingTime: f.t, fundingRate: String(f.rate), markPrice: f.mark === null ? "" : String(f.mark) })));
    }
    const src = u.pathname === "/fapi/v1/markPriceKlines" ? d.marks.map((m) => ({ ...m, high: m.close, low: m.close, volume: 0 })) : d.candles;
    const rows = src.slice(Math.max(0, last - limit + 1), last + 1).map((c) => [c.openTime, String(c.open), String(c.high), String(c.low), String(c.close), String(c.volume), c.openTime + H - 1, "0", 0, "0", "0", "0"]);
    return Response.json(rows);
  };
}

test("a full shadow run through the real client only sends allowlisted GETs (no headers, no body) and no other request", async () => {
  const data = sliceFrom(loadAll(), Date.UTC(2026, 9, 1));
  const now = Date.UTC(2026, 11, 11, 22, 2);
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    throw new Error(`unexpected network request: ${u}`);
  };
  try {
    const repo = memoryRepo();
    const r = await runShadow({ now, repo, market: createMarketData(binanceStub(data, now, calls)) });
    assert.equal(r.status, "OK", r.error ?? "");
    assert.ok(calls.length >= 12);
    for (const c of calls) {
      assert.equal(c.method, "GET");
      assert.equal(c.headers, null);
      assert.equal(c.body, null);
      assert.doesNotThrow(() => assertAllowed(c.url, c.method));
    }
    assert.equal(r.stats.source, "www.binance.com", "falls back from the 451 host");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("admin page is not linked from the member dashboard and holds no data itself", () => {
  assert.ok(existsSync(join(ROOT, "public/shadow.html")));
  const page = read("public/shadow.html");
  assert.match(page, /noindex/);
  assert.ok(!/auth\.js|plans\.js|futures\.js/.test(page), "page uses no member dashboard module");
  assert.ok(!/shadow/i.test(read("public/index.html").replace(/box-shadow|text-shadow/g, "")));
});
