// Error log and usage metrics (Netlify Blobs). Small, append-only, capped documents.
//   logs/errors/YYYY-MM-DD   [{ at, component, message }]  (max 300 per day, secrets redacted)
//   metrics/YYYY-MM-DD       { [component]: { runs, errors, ms } } — scheduled runs and their duration
import { dayKey, readJSON, writeJSON } from "./store.mts";

const MAX_ERRORS_PER_DAY = 300;

// Removes anything that looks like a token, key or credentialed URL before it is stored or shown.
export function redactText(v: unknown) {
  return String(v ?? "")
    .replace(/bot\d+:[A-Za-z0-9_-]{20,}/g, "bot***")
    .replace(/\b(key|token|secret|signature|apikey|api_key)=([^&\s]+)/gi, "$1=***")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "***")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***")
    .slice(0, 400);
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
