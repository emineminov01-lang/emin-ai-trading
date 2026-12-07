// Bitvavo account connection test and balance summary. READ ONLY — no trading, no withdrawals.
//
// Blobs (store "emin-ai-trading"):
//   bitvavo/check   result of the last balance-read test (no amounts, no credentials)
//
// Balance amounts are private: the public dashboard only gets the test result (ok / error, number of
// assets). Amounts are shown only in the owner Telegram chat (TELEGRAM_CHAT_ID) via /bakiye.
import {
  BitvavoError,
  READ_ONLY_ENDPOINTS,
  TRADING_ENABLED,
  WITHDRAWALS_ENABLED,
  bitvavoCredentials,
  createBitvavo,
  credentialsConfigured,
  eurPrices,
  readBalance,
  type BitvavoClient,
} from "./bitvavo.mts";
import { readJSON, writeJSON } from "./store.mts";

const CHECK_KEY = "bitvavo/check";
export const STATUS_MAX_AGE_MS = 5 * 60 * 1000; // dashboard status re-tests at most every 5 minutes
export const TEST_COOLDOWN_MS = 20 * 1000; // manual "test" button

export type BitvavoCheck = {
  ok: boolean;
  checkedAt: number;
  latencyMs: number | null;
  httpStatus: number | null;
  errorCode: number | null;
  error: string | null;
  assetCount: number | null;
  nonZeroCount: number | null;
};

function clientOrNull(override?: BitvavoClient) {
  if (override) return override;
  const creds = bitvavoCredentials();
  return creds ? createBitvavo(creds) : null;
}

// Signed GET /v2/balance. Stores only whether it worked and how many assets came back.
export async function runBalanceTest(now = Date.now(), override?: BitvavoClient): Promise<BitvavoCheck> {
  const client = clientOrNull(override);
  let res: BitvavoCheck;
  if (!client) {
    const c = credentialsConfigured();
    const missing = [!c.key && "BITVAVO_API_KEY", !c.secret && "BITVAVO_API_SECRET"].filter(Boolean).join(" ve ");
    res = { ok: false, checkedAt: now, latencyMs: null, httpStatus: null, errorCode: null, error: `${missing} tanımlı değil.`, assetCount: null, nonZeroCount: null };
  } else {
    const started = Date.now();
    try {
      const rows = await readBalance(client);
      res = {
        ok: true,
        checkedAt: now,
        latencyMs: Date.now() - started,
        httpStatus: 200,
        errorCode: null,
        error: null,
        assetCount: rows.length,
        nonZeroCount: rows.filter((r) => r.available + r.inOrder > 0).length,
      };
    } catch (e: any) {
      const be = e instanceof BitvavoError ? e : null;
      if (!be) console.error("bitvavo balance test failed:", e?.message ?? e);
      res = {
        ok: false,
        checkedAt: now,
        latencyMs: Date.now() - started,
        httpStatus: be?.status ?? null,
        errorCode: be?.code ?? null,
        error: be?.messageTR ?? "Bakiye okunamadı.",
        assetCount: null,
        nonZeroCount: null,
      };
    }
  }
  await writeJSON(CHECK_KEY, res).catch(() => {});
  return res;
}

export async function lastCheck() {
  return readJSON<BitvavoCheck | null>(CHECK_KEY, null, true);
}

export async function publicBitvavoStatus(now = Date.now(), override?: BitvavoClient) {
  let check = await lastCheck();
  if (!check || now - check.checkedAt >= STATUS_MAX_AGE_MS) check = await runBalanceTest(now, override);
  return statusBody(check);
}

// Manual test from the dashboard, with a short global cooldown to respect Bitvavo's rate limit.
export async function manualBalanceTest(now = Date.now(), override?: BitvavoClient) {
  const prev = await lastCheck();
  if (prev && now - prev.checkedAt < TEST_COOLDOWN_MS) return { ...statusBody(prev), cached: true };
  return { ...statusBody(await runBalanceTest(now, override)), cached: false };
}

function statusBody(check: BitvavoCheck) {
  const c = credentialsConfigured();
  return {
    exchange: "Bitvavo",
    keyConfigured: c.key,
    secretConfigured: c.secret,
    mode: "read-only",
    tradingEnabled: TRADING_ENABLED,
    withdrawalsEnabled: WITHDRAWALS_ENABLED,
    allowedEndpoints: [...READ_ONLY_ENDPOINTS].map((p) => `GET /v2${p}`),
    check,
  };
}

// ---------------------------------------------------------------------------
// Owner-only Telegram balance message (/bakiye)
// ---------------------------------------------------------------------------

const esc = (s: unknown) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
const amt = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: v >= 1000 ? 2 : v >= 1 ? 4 : 8 });
const eur = (v: number) => "€" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export async function balanceMessage(now = Date.now(), override?: BitvavoClient, fetchImpl: typeof fetch = fetch) {
  const client = clientOrNull(override);
  const footer = "<i>Bitvavo bağlantısı yalnızca okuma modunda — alım-satım ve para çekme KAPALI.</i>";
  if (!client) {
    await runBalanceTest(now, override);
    return `⚠️ <b>Bitvavo</b>: BITVAVO_API_KEY / BITVAVO_API_SECRET tanımlı değil.\n\n${footer}`;
  }
  let rows;
  try {
    rows = await readBalance(client);
  } catch (e: any) {
    await runBalanceTest(now, override);
    const msg = e instanceof BitvavoError ? e.messageTR : "Bakiye okunamadı.";
    return `⚠️ <b>Bitvavo bakiyesi okunamadı</b>\n${esc(msg)}\n\n${footer}`;
  }
  await writeJSON(CHECK_KEY, {
    ok: true,
    checkedAt: now,
    latencyMs: null,
    httpStatus: 200,
    errorCode: null,
    error: null,
    assetCount: rows.length,
    nonZeroCount: rows.filter((r) => r.available + r.inOrder > 0).length,
  } satisfies BitvavoCheck).catch(() => {});

  const prices = await eurPrices(fetchImpl).catch(() => null);
  const held = rows
    .filter((r) => r.available + r.inOrder > 0)
    .map((r) => {
      const total = r.available + r.inOrder;
      const px = prices?.[r.symbol];
      return { ...r, total, eurValue: px ? total * px : null };
    })
    .sort((a, b) => (b.eurValue ?? -1) - (a.eurValue ?? -1));

  const time = new Date(now).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const out = [`💼 <b>BITVAVO BAKİYESİ</b>`, `<i>${time} (TSİ)</i>`, ""];
  if (!held.length) out.push("Hesapta bakiye bulunmuyor.");
  for (const r of held.slice(0, 30)) {
    let line = `<b>${esc(r.symbol)}</b>: ${amt(r.total)}`;
    if (r.inOrder > 0) line += ` (kullanılabilir ${amt(r.available)} · emirde ${amt(r.inOrder)})`;
    if (r.eurValue !== null) line += ` ≈ ${eur(r.eurValue)}`;
    out.push(line);
  }
  if (held.length > 30) out.push(`<i>+${held.length - 30} varlık daha</i>`);
  const totalEur = held.reduce((s, r) => s + (r.eurValue ?? 0), 0);
  if (prices && held.length) {
    out.push("", `Tahmini toplam: <b>${eur(totalEur)}</b>`);
    if (held.some((r) => r.eurValue === null)) out.push("<i>EUR fiyatı bulunamayan varlıklar toplama dahil değil.</i>");
  } else if (!prices) out.push("", "<i>EUR fiyatları alınamadı; toplam değer hesaplanmadı.</i>");
  out.push("", footer);
  return out.join("\n");
}
