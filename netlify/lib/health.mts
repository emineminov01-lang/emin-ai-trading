// Error log and usage metrics (Netlify Blobs). Small, append-only, capped documents.
//   logs/errors/YYYY-MM-DD   [{ at, component, message }]  (max 300 per day, secrets redacted)
//   metrics/YYYY-MM-DD       { [component]: { runs, errors, ms } } — scheduled runs and their duration
import { dayKey, readJSON, writeJSON } from "./store.mts";

const MAX_ERRORS_PER_DAY = 300;

const MAX_MESSAGE_CHARS = 400;
// Longer input is cut before masking so the regexes stay fast; the token at the cut is dropped,
// because a secret split in half might no longer match any pattern.
const MAX_SCAN_CHARS = 20_000;

// Field names whose value is always hidden, in JSON ("password": "…"), key=value and "key: value" form.
const SECRET_FIELD =
  /(?<![\w.-])(\\?["'])?([\w.-]{0,40}?(?:passw(?:or)?d|pwd|passphrase|secret|api[_-]?key|access[_-]?key|private[_-]?key|token|signature|credential|authorization|cookie|session[_-]?id)[\w.-]{0,40})\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\\"[\s\S]*?\\"|(?:(?:bearer|basic|token|bot|digest)\s+)?[^\s,;&}\])"'<>]+)/gi;
// Short names that are only hidden in key=value form (query strings, DSNs), so text such as
// "key: signals/archive" stays readable.
const SECRET_PARAM = /(?<![\w.-])(key|sig|pass|auth|user|username)=([^\s&#"'<>]+)/gi;

function maskValue(value: string) {
  if (value.startsWith('\\"')) return '\\"***\\"';
  if (value.startsWith('"')) return '"***"';
  if (value.startsWith("'")) return "'***'";
  return "***";
}

// Removes anything that looks like a token, key, password or credentialed URL before it is stored
// or shown. Masking runs on the full text first; only the masked text is shortened to 400 characters.
export function redactText(v: unknown) {
  let s = String(v ?? "");
  if (s.length > MAX_SCAN_CHARS) {
    let i = MAX_SCAN_CHARS;
    while (i > 0 && !/\s/.test(s[i - 1])) i--;
    s = s.slice(0, i) + "…";
  }
  return s
    // Private keys (PEM blocks, also JSON-escaped); an unterminated block is hidden to the end.
    .replace(/-----BEGIN[A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END[A-Z0-9 ]*PRIVATE KEY-----|$)/g, "***private-key***")
    // Database connection URLs: user name and password.
    .replace(/(?<![A-Za-z0-9+.-])((?:postgres(?:ql)?|mongodb(?:\+srv)?|mysql|mariadb|rediss?|amqps?):\/\/)[^\s@\/]*(?::[^\s@]*)?@/gi, "$1***@")
    // Any other URL with credentials in it.
    .replace(/(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{0,30}:\/\/)[^\s\/?#@]+@/g, "$1***@")
    // JWTs.
    .replace(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "***jwt***")
    // Telegram bot tokens, in API URLs and bare.
    .replace(/bot\d{5,12}:[A-Za-z0-9_-]{20,}/g, "bot***")
    .replace(/(?<![\w])\d{6,12}:[A-Za-z0-9_-]{30,}/g, "***")
    // Google API keys, OAuth access tokens and client secrets.
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "***")
    .replace(/(?<![A-Za-z0-9])ya29\.[0-9A-Za-z_-]{20,}/g, "***")
    .replace(/(?<![A-Za-z0-9])GOCSPX-[0-9A-Za-z_-]{10,}/g, "***")
    // Common vendor tokens (GitHub, Slack, Stripe, OpenAI-style, AWS, Netlify).
    .replace(/(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|nfp_[A-Za-z0-9]{20,})/g, "***")
    // Bearer tokens anywhere in the text.
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, "Bearer ***")
    // Secret fields in JSON, query strings, environment assignments and plain text.
    .replace(SECRET_FIELD, (_m, q = "", name, sep, value) => `${q}${name}${q}${sep}${maskValue(value)}`)
    .replace(SECRET_PARAM, "$1=***")
    .slice(0, MAX_MESSAGE_CHARS);
}

export async function logErrors(component: string, messages: unknown[], now = Date.now()) {
  const list = messages.filter(Boolean).map((m) => ({ at: now, component, message: redactText(m) }));
  if (!list.length) return 0;
  const key = `logs/errors/${dayKey(now)}`;
  const prev = await readJSON<any[]>(key, [], true);
  if (prev.length >= MAX_ERRORS_PER_DAY) return 0;
  await writeJSON(key, prev.concat(list).slice(0, MAX_ERRORS_PER_DAY));
  return list.length;
}

export async function recordRun(component: string, ms: number, errors = 0, now = Date.now()) {
  const key = `metrics/${dayKey(now)}`;
  const doc = await readJSON<Record<string, { runs: number; errors: number; ms: number }>>(key, {}, true);
  const m = (doc[component] = doc[component] ?? { runs: 0, errors: 0, ms: 0 });
  m.runs++;
  m.errors += errors;
  m.ms += Math.max(0, Math.round(ms));
  await writeJSON(key, doc);
  return m;
}

export async function recentErrors(now = Date.now(), days = 2) {
  const lists = await Promise.all(Array.from({ length: days }, (_, i) => readJSON<any[]>(`logs/errors/${dayKey(now - i * 86_400_000)}`, [])));
  return lists.flat().sort((a, b) => b.at - a.at).slice(0, 100);
}

// Expected scheduled invocations per day: collect every 5 min (288), chart-ai-collect every 15 min (96).
export const SCHEDULES = { collect: 288, "chart-ai-collect": 96 };

export async function usageReport(now = Date.now(), days = 7) {
  const out: any[] = [];
  for (let i = 0; i < days; i++) {
    const d = dayKey(now - i * 86_400_000);
    const [metrics, vision, commentary] = await Promise.all([
      readJSON<Record<string, any>>(`metrics/${d}`, {}),
      readJSON<number>(`chart-ai/vision-count/${d}`, 0),
      readJSON<number>(`commentary-count/${d}`, 0),
    ]);
    const runs = Object.values(metrics).reduce((a: number, m: any) => a + (m.runs ?? 0), 0);
    const ms = Object.values(metrics).reduce((a: number, m: any) => a + (m.ms ?? 0), 0);
    out.push({ day: d, metrics, scheduledRuns: runs, computeSeconds: Math.round(ms / 1000), geminiVision: vision, geminiCommentary: commentary });
  }
  return {
    days: out,
    expectedScheduledPerDay: SCHEDULES,
    note: "Netlify kredi tüketimi bu panelden okunamaz; burada fonksiyon çalışma sayısı, süresi ve Gemini çağrıları gösterilir. Kesin kredi tutarı için Netlify faturalama ekranına bakın.",
  };
}
