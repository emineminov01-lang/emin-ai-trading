// Health log redaction tests: secrets must never reach the stored error log, normal error messages
// must stay readable, and the health module must not gain any new storage access or deletion.
// Every secret below is fake and is assembled at runtime from pieces, so this file never contains a
// string shaped like a real credential. Blobs runs on a local in-memory test server only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobsServer } from "@netlify/blobs/server";

let server, dir, health, store, bitvavo;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "blobs-health-redaction-"));
  server = new BlobsServer({ directory: dir, token: "local", port: 0 });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(
    JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: "test-site-health-redaction", token: "local" }),
  ).toString("base64");
  health = await import("../netlify/lib/health.mts");
  store = await import("../netlify/lib/store.mts");
  bitvavo = await import("../netlify/lib/bitvavo.mts");
});

after(async () => {
  await server?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// Deterministic pseudo-random characters, so fake values are varied but stable between runs.
function fake(n, seed, alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789") {
  let x = seed >>> 0 || 1;
  let out = "";
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out += alphabet[(x >>> 8) % alphabet.length];
  }
  return out;
}
const b64url = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const join2 = (...p) => p.join("");

const TG_TOKEN = join2("7", "123456789".slice(0, 9), ":", "AA", fake(33, 1));
const GOOGLE_KEY = join2("AI", "za", "Sy", fake(33, 2));
const GOOGLE_KEY2 = join2("AI", "za", "Sy", fake(33, 3));
const JWT = [b64url({ alg: "HS256", typ: "JWT" }), b64url({ sub: "sahte-kullanici", role: "admin", n: fake(12, 4) }), fake(43, 5)].join(".");
const BEARER = fake(40, 6);
const BASIC = Buffer.from(`sahteuser:${fake(16, 7)}`).toString("base64");
const PG_USER = "pg" + fake(8, 8);
const PG_PASS = fake(20, 9);
const PG_PASS_SPECIAL = fake(10, 10) + "/#!" + fake(6, 11);
const MONGO_USER = "mo" + fake(8, 12);
const MONGO_PASS = fake(20, 13);
const PEM_BODY = [fake(64, 14), fake(64, 15), fake(40, 16)];
const PEM = join2("-----BEGIN ", "RSA PRIVATE KEY-----\n", PEM_BODY.join("\n"), "\n-----END ", "RSA PRIVATE KEY-----");
const PEM_ESCAPED_BODY = fake(60, 17);
const JSON_PASSWORD = fake(18, 18);
const JSON_SECRET = fake(24, 19);
const JSON_APIKEY = fake(32, 20);
const JSON_TOKEN = fake(36, 21);
const ESCAPED_PASSWORD = fake(18, 22);
const URL_TOKEN = fake(28, 23);
const URL_SIGNATURE = fake(64, 24, "0123456789abcdef");
const ENV_KEY = fake(30, 25);
const TEXT_SECRET = fake(26, 26);
const URL_USER = "u" + fake(7, 27);
const URL_PASS = fake(16, 28);
const GH_TOKEN = join2("gh", "p_", fake(36, 29));
const STRIPE_KEY = join2("sk", "_", "li", "ve_", fake(24, 30));
const OAUTH_TOKEN = join2("ya", "29.", fake(40, 31));
const AWS_KEY = join2("AK", "IA", fake(16, 32, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"));
const DSN_PASS = fake(18, 33);
const LONG_JWT = [b64url({ alg: "RS256", kid: fake(8, 34) }), b64url({ sub: fake(20, 35) }), fake(86, 36)].join(".");

// [description, message, secret values that must disappear, readable context that must remain]
const CASES = [
  ["telegram bot token in API URL", `fetch https://api.telegram.org/bot${TG_TOKEN}/sendMessage failed: 502`, [TG_TOKEN.split(":")[1]], ["sendMessage failed: 502"]],
  ["bare telegram bot token", `TELEGRAM token reddedildi: ${TG_TOKEN}`, [TG_TOKEN.split(":")[1]], ["reddedildi"]],
  ["google API key in query string", `GET https://generativelanguage.googleapis.com/v1beta/models?key=${GOOGLE_KEY} -> 403`, [GOOGLE_KEY], ["-> 403"]],
  ["bare google API key", `Gemini istemcisi başlatılamadı (${GOOGLE_KEY2})`, [GOOGLE_KEY2], ["Gemini istemcisi"]],
  ["bare JWT", `identity: invalid session ${JWT} rejected`, [JWT, JWT.split(".")[1], JWT.split(".")[2]], ["rejected"]],
  ["bearer token", `request headers: Bearer ${BEARER}; status 401`, [BEARER], ["status 401"]],
  ["authorization basic header", `Authorization: Basic ${BASIC} -> 403`, [BASIC], ["-> 403"]],
  ["postgres URL credentials", `connect failed postgres://${PG_USER}:${PG_PASS}@db.example.internal:5432/app ECONNREFUSED`, [PG_USER, PG_PASS], ["db.example.internal:5432/app", "ECONNREFUSED"]],
  ["postgresql URL with special characters in password", `NETLIFY_DATABASE_URL=postgresql://${PG_USER}:${PG_PASS_SPECIAL}@ep-fake.example.net/neondb?sslmode=require`, [PG_USER, PG_PASS_SPECIAL, PG_PASS_SPECIAL.slice(0, 10)], ["ep-fake.example.net"]],
  ["mongodb+srv URL credentials", `MongoServerError: auth failed mongodb+srv://${MONGO_USER}:${MONGO_PASS}@cluster0.example.mongodb.net/db`, [MONGO_USER, MONGO_PASS], ["cluster0.example.mongodb.net", "MongoServerError"]],
  ["PEM private key", `key load error:\n${PEM}\nend`, PEM_BODY, ["key load error"]],
  ["JSON-escaped private key", JSON.stringify({ private_key: join2("-----BEGIN ", "PRIVATE KEY-----\n", PEM_ESCAPED_BODY, "\n-----END ", "PRIVATE KEY-----\n") }), [PEM_ESCAPED_BODY], ["private_key"]],
  ["JSON password field", `body=${JSON.stringify({ email: "a@example.com", password: JSON_PASSWORD })}`, [JSON_PASSWORD], ['"password":"***"', "a@example.com"]],
  ["JSON secret field", `config ${JSON.stringify({ name: "binance", secret: JSON_SECRET }, null, 1)}`, [JSON_SECRET], ['"name": "binance"']],
  ["JSON apiKey field", `payload ${JSON.stringify({ apiKey: JSON_APIKEY, coin: "BTC" })}`, [JSON_APIKEY], ['"coin":"BTC"']],
  ["JSON token field", `response ${JSON.stringify({ ok: false, token: JSON_TOKEN })}`, [JSON_TOKEN], ['"ok":false']],
  ["escaped JSON password inside a string", `upstream said: ${JSON.stringify(JSON.stringify({ password: ESCAPED_PASSWORD }))}`, [ESCAPED_PASSWORD], ["upstream said"]],
  ["token and signature in URL", `GET https://api.example.com/v2/balance?token=${URL_TOKEN}&timestamp=1765000000&signature=${URL_SIGNATURE} 401`, [URL_TOKEN, URL_SIGNATURE], ["timestamp=1765000000", "401"]],
  ["secret in environment assignment", `env check: GEMINI_API_KEY=${ENV_KEY} invalid`, [ENV_KEY], ["invalid"]],
  ["secret in plain text", `oauth failed, client_secret: ${TEXT_SECRET} expired`, [TEXT_SECRET], ["oauth failed", "expired"]],
  ["credentials in an https URL", `fetch https://${URL_USER}:${URL_PASS}@proxy.example.com/feed failed`, [URL_USER, URL_PASS], ["proxy.example.com/feed failed"]],
  ["github token", `git push rejected for ${GH_TOKEN}`, [GH_TOKEN], ["git push rejected"]],
  ["stripe-style secret key", `payments disabled; found ${STRIPE_KEY} in env`, [STRIPE_KEY], ["payments disabled"]],
  ["google OAuth access token", `drive upload 401 ${OAUTH_TOKEN}`, [OAUTH_TOKEN], ["drive upload 401"]],
  ["AWS access key id", `s3 error for ${AWS_KEY}`, [AWS_KEY], ["s3 error"]],
  ["postgres keyword DSN", `pg: host=db.internal port=5432 user=${PG_USER} password=${DSN_PASS} sslmode=require`, [PG_USER, DSN_PASS], ["host=db.internal", "sslmode=require"]],
];

// No 10-character slice of a secret may survive, so partly-masked values are caught too.
function assertGone(out, secret, label) {
  assert.ok(!out.includes(secret), `${label}: full secret leaked`);
  if (secret.length >= 10) {
    for (let i = 0; i + 10 <= secret.length; i++) {
      const piece = secret.slice(i, i + 10);
      assert.ok(!out.includes(piece), `${label}: fragment "${piece}" leaked`);
    }
  }
}

test("at least 17 distinct fake secret samples are covered", () => {
  const secrets = new Set(CASES.flatMap((c) => c[2]));
  assert.ok(CASES.length >= 17, `only ${CASES.length} cases`);
  assert.ok(secrets.size >= 17, `only ${secrets.size} distinct secrets`);
});

for (const [label, message, secrets, keep] of CASES) {
  test(`redactText masks: ${label}`, () => {
    for (const s of secrets) assert.ok(message.includes(s), `${label}: fixture does not contain its secret`);
    const out = health.redactText(message);
    for (const s of secrets) assertGone(out, s, label);
    for (const k of keep) assert.ok(out.includes(k), `${label}: readable context "${k}" lost -> ${out}`);
    assert.ok(out.length <= 400);
    // Masking is stable: running it again changes nothing.
    assert.equal(health.redactText(out), out);
  });
}

test("redactText masks secrets in Error objects and non-string values", () => {
  const out = health.redactText(new Error(`login failed password=${JSON_PASSWORD}`));
  assertGone(out, JSON_PASSWORD, "Error object");
  assert.match(out, /^Error: login failed password=\*\*\*$/);
  assert.equal(health.redactText(null), "");
  assert.equal(health.redactText(undefined), "");
  assert.equal(health.redactText(451), "451");
});

test("masking runs before the 400-character cut: secrets straddling the boundary do not leak", () => {
  for (const pad of [360, 380, 395, 399]) {
    const msg = "x".repeat(pad) + " " + LONG_JWT + " tail";
    const out = health.redactText(msg);
    assert.equal(out.length <= 400, true);
    assertGone(out, LONG_JWT.split(".")[0].slice(3), `JWT at ${pad}`);
    assert.ok(!/eyJ/.test(out), `JWT prefix leaked at pad ${pad}`);

    const pg = "y".repeat(pad) + ` postgres://${PG_USER}:${PG_PASS}@h/db`;
    const out2 = health.redactText(pg);
    assert.ok(!out2.includes(PG_USER.slice(0, 4)), `postgres user prefix leaked at pad ${pad}`);
    assert.ok(!out2.includes(PG_PASS.slice(0, 4)), `postgres password prefix leaked at pad ${pad}`);

    const tg = "z".repeat(pad) + ` https://api.telegram.org/bot${TG_TOKEN}/getMe`;
    const out3 = health.redactText(tg);
    assert.ok(!out3.includes(TG_TOKEN.split(":")[1].slice(0, 4)), `telegram token prefix leaked at pad ${pad}`);
  }
  // A secret located far beyond 400 characters is masked too, even though it would be cut anyway,
  // and very long input does not let a half-cut secret appear.
  const huge = "a ".repeat(15_000) + `password=${JSON_PASSWORD} ` + "b".repeat(30_000) + ` ${GOOGLE_KEY}`;
  const outHuge = health.redactText(huge);
  assert.equal(outHuge.length, 400);
  assertGone(outHuge, GOOGLE_KEY, "huge");
});

test("redactText stays fast on adversarial input (no catastrophic backtracking)", () => {
  const inputs = [
    "a".repeat(200_000),
    "password".repeat(25_000),
    'password:"'.repeat(20_000),
    "postgres://" + "a".repeat(100_000),
    "eyJ" + "A".repeat(100_000) + ".",
    "-----BEGIN PRIVATE KEY-----" + "Q".repeat(100_000),
    "k".repeat(50_000) + "=" + "v".repeat(50_000),
  ];
  for (const s of inputs) {
    const t0 = performance.now();
    const out = health.redactText(s);
    const ms = performance.now() - t0;
    assert.ok(out.length <= 400);
    assert.ok(ms < 1000, `took ${Math.round(ms)}ms`);
  }
});

test("normal error messages stay readable and unchanged", () => {
  const normal = [
    "futures: HTTP 451",
    "fetch failed: ECONNRESET (fapi.binance.com)",
    "TypeError: Cannot read properties of undefined (reading 'close')",
    "Gemini 429: kota aşıldı, 60 sn sonra tekrar denenecek",
    "GET https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1h&limit=500 -> 502",
    "BTCUSDT 1h: mum verisi eksik (son mum 2026-12-18T10:00:00Z)",
    "blob read failed for key: signals/archive/2026-12",
    "postgres://db.example.com:5432/app bağlantı zaman aşımı",
    "Telegram sendMessage 400: Bad Request: chat not found",
    "Error: timeout after 10000ms",
    "chart-ai: ETHUSDT 4h görüntü üretilemedi (boyut 1200x800)",
    "whale-data: 3 kaynak yanıt vermedi, önbellek kullanıldı",
    "SyntaxError: Unexpected token < in JSON at position 0",
    "Bitvavo /markets 503 Service Unavailable",
  ];
  for (const m of normal) assert.equal(health.redactText(m), m);
  const long = "Ayrıntılı hata: " + "veri kaynağı yanıt vermedi; ".repeat(30);
  assert.equal(health.redactText(long), long.slice(0, 400));
});

test("logErrors stores only masked messages and touches no other record", async () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  const yesterday = now - 86_400_000;
  const day = store.dayKey(now);
  // Unrelated existing records that must survive unchanged (nothing is deleted or rewritten).
  const keep = {
    signals: { records: [{ id: "s1" }], latest: {}, updatedAt: 1 },
    [`logs/errors/${store.dayKey(yesterday)}`]: [{ at: yesterday, component: "collect", message: "eski hata" }],
    [`metrics/${day}`]: { collect: { runs: 1, errors: 0, ms: 10 } },
  };
  for (const [k, v] of Object.entries(keep)) await store.writeJSON(k, v);
  const before = (await store.store(true).list()).blobs.map((b) => b.key).sort();

  const stored = await health.logErrors("collect", [...CASES.map((c) => c[1]), null, ""], now);
  assert.equal(stored, CASES.length);

  const doc = await store.readJSON(`logs/errors/${day}`, [], true);
  assert.equal(doc.length, CASES.length);
  const all = JSON.stringify(doc);
  for (const [label, , secrets] of CASES) for (const s of secrets) assertGone(all, s, `stored ${label}`);
  for (const e of doc) {
    assert.equal(e.component, "collect");
    assert.equal(e.at, now);
    assert.ok(e.message.length <= 400);
  }
  assert.ok(doc.some((e) => e.message.includes("ECONNREFUSED")));

  const after = (await store.store(true).list()).blobs.map((b) => b.key).sort();
  assert.deepEqual(after, [...new Set([...before, `logs/errors/${day}`])].sort());
  for (const [k, v] of Object.entries(keep)) assert.deepEqual(await store.readJSON(k, null, true), v, `${k} changed`);

  // recentErrors only reads; the log is the same afterwards.
  const recent = await health.recentErrors(now, 2);
  for (const [label, , secrets] of CASES) for (const s of secrets) assertGone(JSON.stringify(recent), s, `recent ${label}`);
  assert.deepEqual(await store.readJSON(`logs/errors/${day}`, [], true), doc);
});

test("health module adds no new storage access and no deletion", () => {
  const src = readFileSync(new URL("../netlify/lib/health.mts", import.meta.url), "utf8");
  const imports = src.split("\n").filter((l) => /^\s*import\b/.test(l));
  assert.deepEqual(imports, ['import { dayKey, readJSON, writeJSON } from "./store.mts";']);
  assert.doesNotMatch(src, /\.delete\s*\(|deleteJSON|\.list\s*\(|getStore\s*\(|@netlify\/blobs|@netlify\/database|\bfetch\s*\(|archiveOverflow|updateJSON/);
  assert.doesNotMatch(src, /process\.env/);
  // Storage keys written by this module are only the existing log and metrics documents.
  const writes = [...src.matchAll(/writeJSON\(([^,]+),/g)].map((m) => m[1].trim());
  assert.deepEqual(writes, ["key", "key"]);
  assert.match(src, /const key = `logs\/errors\/\$\{dayKey\(now\)\}`/);
  assert.match(src, /const key = `metrics\/\$\{dayKey\(now\)\}`/);
  // redactText is a pure, synchronous string function.
  const r = health.redactText("x");
  assert.equal(typeof r, "string");
});

test("safety switches stay off", () => {
  assert.equal(bitvavo.TRADING_ENABLED, false);
  assert.equal(bitvavo.WITHDRAWALS_ENABLED, false);
  assert.notEqual(String(process.env.BACKUP_ENABLED ?? "").toLowerCase(), "true");
  const src = readFileSync(new URL("../netlify/lib/health.mts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /BACKUP_ENABLED|TRADING_ENABLED|WITHDRAWALS_ENABLED/);
});
