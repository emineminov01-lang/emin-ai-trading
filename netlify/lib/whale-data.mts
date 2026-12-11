// Whale data integrity: daily backups, outage tracking, source reliability and gap reports.
// Whale tracking itself (Binance spot taker orders ≥ coin threshold) runs in collector.mts; Telegram whale
// notifications stay OFF. Nothing here sends a message, places an order or calls a paid API.
//
// Blobs:
//   store "emin-ai-trading"         whales/YYYY-MM-DD  live day files (pruned after WHALE_RETENTION_DAYS, only once a verified backup exists)
//                                   backup/whales/...  OLD backup copies from the first version (same store; read only now, kept)
//   store "emin-ai-trading-backup"  whales/YYYY-MM-DD  backup of EVERY stored day (also the 4–30 day old ones and today's
//                                   running copy): { day, count, checksum, backedUpAt, complete, items }
// The backup store is a separate Blobs store: deleting, overwriting or clearing the live store or a live key does not
// touch it. It is still Netlify Blobs of the same site (same account and region), so it is NOT an off-site backup;
// an off-site copy can be downloaded from /api/system/whale-backup (panel only).
//
// Restore: a backup is NEVER written back automatically. restorePlan() only reports what could be restored.
// Restoring needs a separate, explicit approval: WHALE_RESTORE_ENABLED is a code constant (false) and the
// approval flag must be passed as well.
import { getStore } from "@netlify/blobs";
import { SYMBOLS, whaleKey } from "../../public/js/engine.js";
import { STORE_NAME, dayKey, readJSON, store, updateJSON, type CollectorState, type Whale } from "./store.mts";

export const WHALE_RESTORE_ENABLED = false;
export const BACKUP_STORE = "emin-ai-trading-backup";
// Legacy backup copies inside the live store (first version). Still read, no longer written.
export const BACKUP_PREFIX = "backup/whales/";
const LIVE_PREFIX = "whales/";
export const backupStore = () => getStore({ name: BACKUP_STORE, consistency: "strong" });

export type WhaleBackup = { day: string; count: number; checksum: string; backedUpAt: number; complete: boolean; items: Whale[] };

export async function readBackup(day: string): Promise<WhaleBackup | null> {
  return ((await backupStore().get(LIVE_PREFIX + day, { type: "json" })) as WhaleBackup | null) ?? null;
}

// Restores are possible only when the code switch is on. Tests can switch a test mode on (never in production:
// the node test runner sets NODE_TEST_CONTEXT, Netlify Functions never do).
let restoreTestMode = false;
export function setRestoreTestMode(on: boolean) {
  if (on && !process.env.NODE_TEST_CONTEXT) throw new Error("restore test mode is only available under the test runner");
  restoreTestMode = on;
}

// Exchange inflow / outflow needs on-chain transfer data with labelled exchange wallets. No such source is
// connected, so nothing is shown as if it were measured.
export const EXCHANGE_FLOW = {
  available: false,
  status: "VERİ KAYNAĞI YOK",
  reason:
    "Borsalara giriş / çıkış (on-chain transfer) verisi için etiketli cüzdan verisi sunan bir sağlayıcı (ör. Whale Alert, Arkham, CryptoQuant) ve API anahtarı gerekir. Bağlı değil; sahte veri üretilmez. Şu an ölçülen: Binance spot büyük alıcı / satıcı emirleri (alım ve satış baskısı).",
};

export type SourceHealth = { ok: boolean; lastOk: number | null; lastError: string | null; failures: number; outageSince: number | null };
export type Outage = { s: string; from: number; to: number | null; kind: "API" | "LAG"; minutes: number | null };
export type WhaleIntegrityState = {
  sources?: Record<string, SourceHealth>;
  outages?: Outage[];
  runStats?: Record<string, Record<string, { ok: number; fail: number }>>; // day → coin → runs
  lastBackup?: string | null;
  lastBackupAt?: number | null;
  backupEtags?: Record<string, string>; // day → ETag of the live file at its last backup
  duplicatesSkipped?: number;
};

// FNV-1a over the sorted whale keys and amounts: detects a changed or truncated day file.
export function whaleChecksum(list: Whale[]) {
  let h = 0x811c9dc5;
  const s = list.map((w) => `${whaleKey(w)}:${Math.round(w.usd)}`).sort().join("|");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// Records one collector run per coin: success/failure counts, outages (start and end) and lag gaps.
export function trackSources(state: CollectorState & WhaleIntegrityState, results: Array<{ symbol: string; gap?: boolean; error?: string } | null>, now: number) {
  const sources = (state.sources = state.sources ?? {});
  const outages = (state.outages = state.outages ?? []);
  const day = dayKey(now);
  const stats = (state.runStats = state.runStats ?? {});
  stats[day] = stats[day] ?? {};
  SYMBOLS.forEach((s, i) => {
    const r = results[i];
    const h = (sources[s] = sources[s] ?? { ok: false, lastOk: null, lastError: null, failures: 0, outageSince: null });
    const st = (stats[day][s] = stats[day][s] ?? { ok: 0, fail: 0 });
    if (r && !r.error) {
      st.ok++;
      if (h.outageSince !== null) {
        const open = [...outages].reverse().find((o) => o.s === s && o.to === null);
        if (open) {
          open.to = now;
          open.minutes = Math.round((now - open.from) / 60_000);
        }
      }
      Object.assign(h, { ok: true, lastOk: now, failures: 0, outageSince: null, lastError: null });
      if (r.gap) outages.push({ s, from: now - 3600_000, to: now, kind: "LAG", minutes: null });
    } else {
      st.fail++;
      h.failures++;
      h.ok = false;
      h.lastError = String(r?.error ?? "Binance verisi alınamadı").slice(0, 160);
      if (h.outageSince === null) {
        h.outageSince = now;
        outages.push({ s, from: now, to: null, kind: "API", minutes: null });
      }
    }
  });
  state.outages = outages.slice(-200);
  for (const d of Object.keys(stats).sort().slice(0, -14)) delete stats[d];
  return state;
}

// Reliability of the whale source per coin over the stored days: successful runs / all runs.
export function sourceReliability(state: WhaleIntegrityState) {
  const out: Record<string, { ok: number; fail: number; rate: number | null }> = {};
  for (const s of SYMBOLS) {
    let ok = 0;
    let fail = 0;
    for (const d of Object.values(state.runStats ?? {})) {
      ok += d[s]?.ok ?? 0;
      fail += d[s]?.fail ?? 0;
    }
    out[s] = { ok, fail, rate: ok + fail ? ok / (ok + fail) : null };
  }
  return out;
}

// Backs up EVERY day that has a live file — today's running copy included, and all older days (also the
// 4–30 day old ones that existed before the backup was added). A backup never shrinks: live file, the old
// in-store backup and the existing backup are merged (de-duplicated by order key). Days whose live file did
// not change since the last backup are skipped (ETag manifest in the collector state), and the run stops
// after `budgetMs` and continues on the next run, so the scheduled function stays within its time limit.
export async function backupWhaleDays(now = Date.now(), opts: { state?: WhaleIntegrityState; budgetMs?: number } = {}) {
  const started = Date.now();
  const budgetMs = opts.budgetMs ?? 8000;
  const manifest = opts.state ? (opts.state.backupEtags = opts.state.backupEtags ?? {}) : {};
  const { blobs } = await store(true).list({ prefix: LIVE_PREFIX });
  const today = dayKey(now);
  const days = blobs
    .map((b) => ({ day: b.key.slice(LIVE_PREFIX.length), etag: b.etag }))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.day) && d.day <= today)
    .sort((a, b) => (a.day < b.day ? 1 : -1)); // newest first
  const done: string[] = [];
  const unchanged: string[] = [];
  const remaining: string[] = [];
  for (const { day, etag } of days) {
    if (etag && manifest[day] === etag) {
      unchanged.push(day);
      continue;
    }
    if (Date.now() - started > budgetMs) {
      remaining.push(day);
      continue;
    }
    const [live, legacy] = await Promise.all([readJSON<Whale[] | null>(LIVE_PREFIX + day, null, true), readJSON<any>(BACKUP_PREFIX + day, null, true)]);
    if (!live) continue;
    const dayEnd = Date.parse(`${day}T00:00:00Z`) + 86_400_000;
    const res = await updateJSON<WhaleBackup | null>(
      LIVE_PREFIX + day,
      null,
      (prev) => {
        const seen = new Map<string, Whale>();
        for (const w of [...(prev?.items ?? []), ...(legacy?.items ?? []), ...live]) if (!seen.has(whaleKey(w))) seen.set(whaleKey(w), w);
        const items = [...seen.values()].sort((a, b) => a.t - b.t);
        const checksum = whaleChecksum(items);
        const complete = now >= dayEnd;
        if (prev && prev.checksum === checksum && prev.complete === complete) return undefined;
        return { day, count: items.length, checksum, backedUpAt: now, complete, items };
      },
      { name: BACKUP_STORE },
    );
    if (res.written) done.push(day);
    else unchanged.push(day);
    if (etag) manifest[day] = etag;
  }
  for (const d of Object.keys(manifest)) if (!days.some((x) => x.day === d)) delete manifest[d];
  return { done, unchanged, remaining, days: days.length };
}

// A live day file may be pruned only when the SEPARATE backup store holds every order of it with a valid checksum.
export async function safeToPrune(day: string) {
  const [live, backup] = await Promise.all([readJSON<Whale[]>(LIVE_PREFIX + day, [], true), readBackup(day)]);
  if (!backup?.items || whaleChecksum(backup.items) !== backup.checksum) return false;
  const keys = new Set(backup.items.map(whaleKey));
  return live.every((w) => keys.has(whaleKey(w)));
}

// Read-only report: per day live / backup counts, checksum state, outages, and days with no data at all.
export async function whaleIntegrityReport(state: CollectorState & WhaleIntegrityState, now = Date.now(), days = 30) {
  const [{ blobs: live }, { blobs: backups }, { blobs: legacy }] = await Promise.all([
    store().list({ prefix: LIVE_PREFIX }),
    backupStore().list({ prefix: LIVE_PREFIX }),
    store().list({ prefix: BACKUP_PREFIX }),
  ]);
  const liveDays = new Set(live.map((b) => b.key.slice(LIVE_PREFIX.length)));
  const backupDays = new Set(backups.map((b) => b.key.slice(LIVE_PREFIX.length)));
  const legacyDays = new Set(legacy.map((b) => b.key.slice(BACKUP_PREFIX.length)));
  // Live days older than the report window are counted too (the backup covers all of them).
  const notBackedUp = [...liveDays].filter((d) => !backupDays.has(d)).sort();
  const rows: any[] = [];
  const missing: string[] = [];
  const start = state.coverageFrom ?? now;
  for (let i = 0; i < days; i++) {
    const d = dayKey(now - i * 86_400_000);
    if (d < dayKey(start)) break;
    const hasLive = liveDays.has(d);
    const hasBackup = backupDays.has(d);
    const outages = (state.outages ?? []).filter((o) => dayKey(o.from) === d);
    if (!hasLive && !hasBackup && d !== dayKey(now)) missing.push(d);
    rows.push({ day: d, live: hasLive, backup: hasBackup, legacyBackup: legacyDays.has(d), outages: outages.length, outageMinutes: outages.reduce((a, o) => a + (o.minutes ?? 0), 0) });
  }
  return {
    coverageFrom: state.coverageFrom,
    days: rows,
    missingDays: missing,
    openOutages: (state.outages ?? []).filter((o) => o.to === null),
    recentOutages: (state.outages ?? []).slice(-20).reverse(),
    sources: state.sources ?? {},
    reliability: sourceReliability(state),
    backups: backupDays.size,
    liveDays: liveDays.size,
    notBackedUp,
    lastBackup: state.lastBackup ?? null,
    lastBackupAt: state.lastBackupAt ?? null,
    storage: {
      live: STORE_NAME,
      backup: BACKUP_STORE,
      separateStore: true,
      offSite: false,
      note: "Yedekler ayrı bir Netlify Blobs deposunda (emin-ai-trading-backup). Canlı depo veya bir gün dosyası silinse / bozulsa yedek etkilenmez. Ancak aynı site, hesap ve bölgededir: site silinirse veya Netlify Blobs genel bir sorun yaşarsa ikisi birlikte etkilenebilir. Site dışı kopya için panelden yedek indirilebilir.",
    },
    exchangeFlow: EXCHANGE_FLOW,
    restore: { enabled: WHALE_RESTORE_ENABLED, note: "Geçmiş balina verisi geri yükleme kapalı; ayrı onay gerekir." },
  };
}

// What a restore WOULD do (nothing is written): backup days whose live file is missing or has fewer orders.
export async function restorePlan(now = Date.now(), days = 30) {
  const plan: Array<{ day: string; backupCount: number; liveCount: number }> = [];
  for (let i = 0; i < days; i++) {
    const d = dayKey(now - i * 86_400_000);
    const backup = (await readBackup(d)) ?? (await readJSON<any>(BACKUP_PREFIX + d, null));
    if (!backup?.items) continue;
    const live = await readJSON<Whale[]>(`whales/${d}`, []);
    if (live.length < backup.items.length) plan.push({ day: d, backupCount: backup.items.length, liveCount: live.length });
  }
  return { enabled: WHALE_RESTORE_ENABLED, plan };
}

// Writes one backup day back into the live file (union, never removes an order). Refused unless restores are
// enabled in code (WHALE_RESTORE_ENABLED, false) AND the caller passes an explicit approval.
export async function restoreWhaleDay(day: string, opts: { approved?: boolean } = {}) {
  if (!((WHALE_RESTORE_ENABLED || restoreTestMode) && opts.approved === true)) return { ok: false, refused: true, reason: "Geri yükleme kapalı: ayrı onay gerekir." };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { ok: false, reason: "Geçersiz gün." };
  const backup = (await readBackup(day)) ?? (await readJSON<any>(BACKUP_PREFIX + day, null, true));
  if (!backup?.items) return { ok: false, reason: "Bu gün için yedek yok." };
  if (whaleChecksum(backup.items) !== backup.checksum) return { ok: false, reason: "Yedek sağlama toplamı tutmuyor; geri yükleme yapılmadı." };
  let restored = 0;
  const res = await updateJSON<Whale[]>(LIVE_PREFIX + day, [], (live) => {
    const seen = new Set(live.map(whaleKey));
    const add = backup.items.filter((w: Whale) => !seen.has(whaleKey(w)));
    restored = add.length;
    if (!add.length) return undefined;
    return live.concat(add).sort((a, b) => a.t - b.t);
  });
  return { ok: true, restored, total: res.value.length };
}
