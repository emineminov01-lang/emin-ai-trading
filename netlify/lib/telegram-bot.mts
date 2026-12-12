// EMIN AI TRADING Telegram bot: commands, subscriptions and push notifications.
// Analysis and notifications only — nothing here can place, modify or cancel an order.
//
// Blobs (store "emin-ai-trading"):
//   telegram/chats/<chatId>   one subscriber's notification settings
//   telegram/state            last notified signal per coin/timeframe + webhook registration
//   telegram/bot              cached getMe check (token validity), no secret stored
//   telegram/panel-send       time of the last dashboard "send to Telegram" (cooldown)
//
// TELEGRAM_CHAT_ID is the owner chat: it receives notifications without having to /start.
import {
  SYMBOLS,
  TIMEFRAMES,
  analyzeCandles,
  closedOnly,
  whalePressure,
  whaleKey,
  whaleSignal,
} from "../../public/js/engine.js";
import { klines } from "./binance.mts";
import { balanceMessage, publicBitvavoStatus } from "./bitvavo-service.mts";
import { FUTURES_STALE_MS, systemStatusMessage } from "./status-format.mts";
import { createFuturesApi, futuresPrice, liveFuturesView, readFuturesDoc, statsBundle, type FuturesEvent } from "./futures.mts";
import { futuresCoinMessage, futuresOverviewMessages, futuresPerformanceMessage } from "./futures-format.mts";
import { signalCard } from "./signal-card.mts";
import { FUTURES_SYMBOLS, isCompleteSignal } from "../../public/js/futures.js";
import {
  WHALE_ALERT_MAX_AGE_MS,
  applyCooldown,
  buildWhaleEvents,
  pruneCooldowns,
  referencePrices,
  screenWhales,
  whaleCooldownMs,
  whaleEventMessage,
  type CooldownMap,
} from "./whale-alerts.mts";
import { emptySignals, emptyState, readJSON, recentWhales, store, updateJSON, withLock, writeJSON, type CollectorState, type SignalsDoc, type Whale } from "./store.mts";
import { TelegramError, botToken, createTelegram, isGoneError, ownerChatId, sendMessage, webhookSecret, type TelegramClient } from "./telegram.mts";
import {
  BOT_COMMANDS,
  BOT_USERNAME,
  DISCLAIMER,
  HELP,
  TF_LABEL,
  WHALE_ALERTS_OFF_TEXT,
  WHALE_TELEGRAM_ALERTS_ENABLED,
  defaultSubscriber,
  esc,
  parseCommand,
  parseTf,
  parseUsd,
  pressureLine,
  settingsText,
  signalChangeMessage,
  signalsOverview,
  whaleSummaryMessage,
  whaleThreshold,
  type CoinPressure,
  type SignalChange,
  type Subscriber,
} from "./telegram-format.mts";

export const MAX_SUBSCRIBERS = 500;

// What the scheduled run may push to Telegram. Code constants on purpose (no env variable or command changes them).
export const PUSH_POLICY = Object.freeze({ newSignals: true, editUpdates: true, summaries: false, spotChanges: false, whales: false, systemStatus: false });
// Telegram message ids of announced signals, so their updates edit the same message.
const MESSAGES_KEY = "telegram/messages";
// chats: chatId → Telegram message id of the delivered card; failed: chats that will not get it (with the reason).
type MessageDoc = Record<string, { at: number; closedAt?: number; chats: Record<string, number>; failed?: Record<string, { reason: string; at: number }>; dropped?: string[] }>;
type PendingNew = { rec: any; firstAt: number; attempts: number; lastTryAt: number | null; lastError: string | null };
type PendingEdit = { rec: any; attempts: number; since: number; updatedAt: number };
const WEBHOOK_RECHECK_MS = 6 * 3600_000;
const CHAT_PREFIX = "telegram/chats/";
const BOT_CHECK_TTL_MS = 10 * 60 * 1000;
export const PANEL_SEND_COOLDOWN_MS = 2 * 60 * 1000;

// A new futures signal is only announced while it is fresh: if the notification is delayed past
// this (for example the collector or Telegram failed), it is not sent late with an outdated entry.
export const MAX_NEW_SIGNAL_AGE_MS = 10 * 60_000;
const MAX_SENT_KEYS = 1000;
// Close catch-up: a stop / target / expiry whose close event was lost (for example the Telegram step of
// that run failed after the futures record was already saved as closed) is caught up by a later run,
// as an edit of the card already delivered. Only closes this recent are caught up; older ones are left alone.
export const CLOSE_CATCHUP_MS = 6 * 3600_000;

type TelegramState = {
  lastDir: Record<string, string>;
  lastCandle: Record<string, number>;
  webhook: { url: string; tag: string; at: number } | null;
  lastNotifyAt: number | null;
  lastSummaryCandle: number | null;
  // "<signal id>:<event>" of every futures notification already handled (delivered, or dropped as stale/incomplete).
  sentFutures: string[];
  // New signal cards waiting for a confirmed delivery, and card edits waiting for a retry.
  pendingNew: Record<string, PendingNew>;
  pendingEdits: Record<string, PendingEdit>;
  // Whale anti-spam: every whale order already processed (never announced twice) and, per
  // "<chatId>:<coin>", when that coin was last announced to that chat (cooldown, default 60 min).
  sentWhales: string[];
  whaleCooldown: CooldownMap;
};

const emptyTgState = (): TelegramState => ({
  lastDir: {},
  lastCandle: {},
  webhook: null,
  lastNotifyAt: null,
  lastSummaryCandle: null,
  sentFutures: [],
  pendingNew: {},
  pendingEdits: {},
  sentWhales: [],
  whaleCooldown: {},
});
const MAX_SENT_WHALES = 3000;

export async function readTgState() {
  return { ...emptyTgState(), ...(await readJSON<TelegramState>("telegram/state", emptyTgState(), true)) };
}

// ---------------------------------------------------------------------------
// Subscribers
// ---------------------------------------------------------------------------

export async function getSubscriber(chatId: number) {
  const sub = await readJSON<Subscriber | null>(CHAT_PREFIX + chatId, null, true);
  if (sub) return sub;
  // The owner chat is subscribed by default until it changes its settings.
  return chatId === ownerChatId() ? defaultSubscriber(chatId, "owner", 0) : null;
}

export async function saveSubscriber(sub: Subscriber) {
  await writeJSON(CHAT_PREFIX + sub.chatId, sub);
}

export async function removeSubscriber(chatId: number) {
  await store().delete(CHAT_PREFIX + chatId);
}

export async function listSubscribers(): Promise<Subscriber[]> {
  const { blobs } = await store().list({ prefix: CHAT_PREFIX });
  const subs = await Promise.all(blobs.map((b) => store().get(b.key, { type: "json" }) as Promise<Subscriber | null>));
  const list = subs.filter((s): s is Subscriber => !!s && typeof s.chatId === "number");
  const owner = ownerChatId();
  if (owner !== null && !list.some((s) => s.chatId === owner)) list.push(defaultSubscriber(owner, "owner", 0));
  return list;
}

// Who may use the bot: the owner chat (TELEGRAM_CHAT_ID) and the chats listed in
// TELEGRAM_ALLOWED_CHAT_IDS="123,-100456". Everyone else is refused — commands and notifications.
function allowedChats(): Set<string> {
  const g = globalThis as any;
  const raw = String(g.Netlify?.env?.get?.("TELEGRAM_ALLOWED_CHAT_IDS") ?? process.env.TELEGRAM_ALLOWED_CHAT_IDS ?? "").trim();
  return new Set(raw.split(/[\s,;]+/).filter((x) => /^-?\d+$/.test(x)));
}

export function isAuthorizedChat(chatId: number) {
  const owner = ownerChatId();
  return (owner !== null && chatId === owner) || allowedChats().has(String(chatId));
}

// Commands older than this are ignored (for example updates Telegram queued while the webhook was unreachable),
// so a backlog is never answered with outdated data.
export const MAX_UPDATE_AGE_MS = 10 * 60_000;

// ---------------------------------------------------------------------------
// Market data for on-demand commands
// ---------------------------------------------------------------------------

async function liveAnalyses(tfs: string[], symbols = SYMBOLS, now = Date.now()) {
  const out: Record<string, any> = {};
  await Promise.all(
    symbols.flatMap((s) =>
      tfs.map(async (tf) => {
        try {
          out[`${s}-${tf}`] = analyzeCandles(closedOnly(await klines(s, tf), now));
        } catch (e: any) {
          console.error(`telegram analysis ${s}-${tf} failed:`, e?.message ?? e);
          out[`${s}-${tf}`] = null;
        }
      }),
    ),
  );
  return out;
}

function pressureMap(whales: Whale[], analyses: Record<string, any>, now: number, symbols = SYMBOLS): CoinPressure {
  const map: CoinPressure = {};
  for (const s of symbols) {
    map[s] = {};
    for (const [tf, ms] of Object.entries(TIMEFRAMES)) {
      const p = whalePressure(whales, s, ms, now);
      map[s][tf] = { p, ws: whaleSignal(p, analyses[`${s}-${tf}`] ?? null) };
    }
  }
  return map;
}

async function signalsCommand(tfs: string[], now = Date.now()) {
  const [analyses, whales] = await Promise.all([liveAnalyses(tfs, SYMBOLS, now), recentWhales(1, now).catch(() => [])]);
  const pm = pressureMap(whales, analyses, now);
  return signalsOverview(
    tfs.map((tf) => ({
      tf,
      rows: SYMBOLS.map((s) => {
        const a = analyses[`${s}-${tf}`];
        return { symbol: s, a, ws: a ? pm[s][tf].ws : null };
      }),
    })),
    now,
  );
}

// One coin, both timeframes: Binance Futures signal (or BEKLE with its reason) plus whale pressure.
async function coinCommand(symbol: string, now = Date.now()) {
  const [doc, whales, signals] = await Promise.all([
    readFuturesDoc(),
    recentWhales(1, now).catch(() => []),
    readJSON<SignalsDoc>("signals", emptySignals()).catch(() => emptySignals()),
  ]);
  let latest = doc.latest;
  let price: { price: number; time: number } | null = null;
  const api = createFuturesApi();
  if (doc.lastRun && now - doc.lastRun < 12 * 60_000) {
    price = await futuresPrice(api, symbol).catch(() => null);
  } else {
    const live = await liveFuturesView(now, api, [symbol]);
    latest = live.latest;
    price = live.prices[symbol] ?? null;
  }
  const analyses: Record<string, any> = {};
  for (const tf of Object.keys(TIMEFRAMES)) analyses[`${symbol}-${tf}`] = signals.latest?.[`${symbol}-${tf}`] ?? null;
  const pm = pressureMap(whales, analyses, now, [symbol]);
  const extra: Record<string, string[]> = {};
  for (const tf of Object.keys(TIMEFRAMES)) extra[tf] = [pressureLine(pm[symbol][tf].p, pm[symbol][tf].ws, tf)];
  return futuresCoinMessage(symbol, latest, doc.records, price, extra, now);
}

async function whaleCommand(now = Date.now()) {
  const tfs = Object.keys(TIMEFRAMES);
  const [whales, state, signals] = await Promise.all([
    recentWhales(1, now),
    readJSON<CollectorState>("state", emptyState()),
    readJSON<SignalsDoc>("signals", emptySignals()),
  ]);
  // Whale signal uses the latest stored closed-candle analysis (no extra Binance calls).
  const analyses: Record<string, any> = {};
  for (const s of SYMBOLS) for (const tf of tfs) analyses[`${s}-${tf}`] = signals.latest?.[`${s}-${tf}`] ?? null;
  const coverageMin = state.coverageFrom ? Math.round((now - state.coverageFrom) / 60000) : 0;
  return whaleSummaryMessage(whales, pressureMap(whales, analyses, now), coverageMin, now);
}

// Futures overview: stored state from the collector, or a live read-only evaluation when it is stale.
// Returns one message per timeframe — 15 dk and 1 saat are never mixed in the same message.
async function futuresCommand(now = Date.now(), title = "VADELİ SİNYALLER", tfs: string[] = Object.keys(TIMEFRAMES)) {
  const doc = await readFuturesDoc();
  if (doc.lastRun && now - doc.lastRun < 12 * 60_000) {
    const api = createFuturesApi();
    const prices: Record<string, any> = {};
    await Promise.all(FUTURES_SYMBOLS.map(async (s) => (prices[s] = await futuresPrice(api, s).catch(() => null))));
    return futuresOverviewMessages(doc.latest, doc.records, prices, now, title, tfs).map((m) => m.text);
  }
  const live = await liveFuturesView(now);
  return futuresOverviewMessages(live.latest, doc.records, live.prices, now, `${title} (CANLI)`, tfs).map((m) => m.text);
}

const tfsFromArg = (arg: string | undefined) => {
  const tf = parseTf(arg);
  return tf === "15m" || tf === "1h" ? [tf] : Object.keys(TIMEFRAMES);
};

// /durum: bot connection, Binance Futures scan, coin states, 15m/1h signals, whale tracking, Bitvavo.
// Every part is read independently; a failing part is shown as "okunamadı" instead of breaking the reply.
export async function statusText(sub: Subscriber | null, tg: TelegramClient, now = Date.now()) {
  const safe = <T,>(p: Promise<T>, fallback: T) => p.catch((e) => (console.error("status part failed:", e?.message ?? e), fallback));
  const [state, tgState, doc, bot, webhook, whales, bitvavo] = await Promise.all([
    safe(readJSON<CollectorState>("state", emptyState()), emptyState()),
    safe(readTgState(), emptyTgState()),
    safe(readFuturesDoc(), null as any),
    safe(checkBot(now, tg), { ok: false, username: null, error: "Telegram'a ulaşılamadı", at: now }),
    safe(tg<any>("getWebhookInfo"), null),
    safe(recentWhales(1, now), null as Whale[] | null),
    safe(publicBitvavoStatus(now), null as any),
  ]);
  const fdoc = doc ?? { latest: {}, records: [], ledger: [], lastRun: null, source: null };
  let latest = fdoc.latest ?? {};
  let source = fdoc.source ?? null;
  let prices: Record<string, { price: number } | null> = {};
  const live = !fdoc.lastRun || now - fdoc.lastRun > FUTURES_STALE_MS;
  if (live) {
    const v = await safe(liveFuturesView(now), null as any);
    if (v) {
      latest = v.latest;
      prices = v.prices;
      if (!source?.name) source = v.source;
    }
  } else {
    const api = createFuturesApi();
    await Promise.all(FUTURES_SYMBOLS.map(async (s) => (prices[s] = await futuresPrice(api, s).catch(() => null))));
  }
  const records: any[] = fdoc.records ?? [];
  const stats = statsBundle(records, fdoc.ledger ?? []) as any;
  const lastHour = whales
    ? {
        count: whales.length,
        buys: whales.filter((w) => w.side === "BUY").length,
        sells: whales.filter((w) => w.side === "SELL").length,
        buyUsd: whales.filter((w) => w.side === "BUY").reduce((a, w) => a + w.usd, 0),
        sellUsd: whales.filter((w) => w.side === "SELL").reduce((a, w) => a + w.usd, 0),
      }
    : null;
  const base = siteUrl();
  return systemStatusMessage({
    now,
    sub,
    bot,
    webhook,
    expectedWebhookUrl: base ? `${base}/api/telegram/webhook` : null,
    lastNotifyAt: tgState.lastNotifyAt,
    futures: {
      lastRun: fdoc.lastRun,
      source,
      live: live && Object.keys(latest).length > 0,
      latest,
      open: records.filter((r) => r.status === "OPEN"),
      statsByTf: stats.byTf,
      prices,
    },
    whales: {
      lastRun: state.lastRun,
      coverageFrom: state.coverageFrom,
      lastHour,
      lastGapAt: state.gaps?.length ? Math.max(...state.gaps.map((g) => g.at)) : null,
    },
    bitvavo: bitvavo
      ? {
          keyConfigured: !!bitvavo.keyConfigured,
          secretConfigured: !!bitvavo.secretConfigured,
          tradingEnabled: !!bitvavo.tradingEnabled,
          withdrawalsEnabled: !!bitvavo.withdrawalsEnabled,
          check: bitvavo.check ?? null,
        }
      : null,
  });
}

// ---------------------------------------------------------------------------
// Incoming updates (webhook)
// ---------------------------------------------------------------------------

export async function handleUpdate(update: any, tg: TelegramClient, now = Date.now()) {
  const msg = update?.message ?? update?.channel_post;
  if (!msg?.chat || typeof msg.chat.id !== "number") return;
  const chatId: number = msg.chat.id;
  const chatType: string = msg.chat.type ?? "private";
  const text: string | undefined = msg.text;
  const parsed = parseCommand(text);
  const reply = (t: string) => sendMessage(tg, chatId, t);
  const replyAll = async (texts: string[]) => {
    for (const t of texts) await reply(t);
  };

  // Queued old updates are dropped silently.
  if (typeof msg.date === "number" && now - msg.date * 1000 > MAX_UPDATE_AGE_MS) return { ignored: "old" };

  // Unauthorized chats never reach a command. Only a private chat gets a short refusal; groups get nothing.
  if (!isAuthorizedChat(chatId)) {
    if (chatType === "private" && parsed) await reply("🔒 Bu bot özel kullanım içindir.");
    return { ignored: "unauthorized" };
  }

  if (!parsed) {
    // In groups the bot only reacts to commands; in private chats it points to the help.
    if (chatType === "private" && text) await reply("Komutları görmek için /yardim yaz.");
    return;
  }

  const { cmd, args } = parsed;
  const sub = await getSubscriber(chatId);
  const needSub = async (fn: (s: Subscriber) => Promise<string> | string) => {
    if (!sub) return reply("Önce /start ile bildirimlere abone ol.");
    return reply(await fn(sub));
  };

  switch (cmd) {
    case "start": {
      if (!sub) {
        const count = (await store().list({ prefix: CHAT_PREFIX })).blobs.length;
        if (count >= MAX_SUBSCRIBERS) return reply("Abone sınırına ulaşıldı. Komutlarla analizleri yine görebilirsin: /sinyal");
        await saveSubscriber(defaultSubscriber(chatId, chatType, now));
      } else if (!sub.signals && sub.summary === false) {
        await saveSubscriber({ ...sub, signals: true, whales: WHALE_TELEGRAM_ALERTS_ENABLED, summary: true });
      }
      return reply(
        `✅ <b>Bildirimlere abone oldun.</b>\nYalnızca yeni LONG / SHORT sinyallerini (15 dk ve 1 saat; giriş, TP1–TP3, stop, R/R, güven seviyesi) buraya göndereceğim. Hedef ve stop sonuçları aynı mesajda güncellenir.${WHALE_TELEGRAM_ALERTS_ENABLED ? "" : `\n${WHALE_ALERTS_OFF_TEXT}`}\n\n${HELP}`,
      );
    }
    case "stop":
      // The owner chat would be re-added by default, so its alerts are switched off instead.
      if (chatId === ownerChatId()) await saveSubscriber({ ...(sub ?? defaultSubscriber(chatId, chatType, now)), signals: false, whales: false, summary: false });
      else if (sub) await removeSubscriber(chatId);
      return reply("🔕 Aboneliğin sonlandırıldı. Tekrar başlatmak için /start yaz.");
    case "yardim":
    case "help":
    case "komutlar":
      return reply(HELP);
    // Signal commands show the Binance Futures signals, one message per timeframe.
    case "sinyal":
    case "sinyaller":
    case "vadeli":
    case "futures":
      await tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
      return replyAll(await futuresCommand(now, "VADELİ SİNYALLER", tfsFromArg(args[0])));
    case "sinyal15":
    case "vadeli15":
      return replyAll(await futuresCommand(now, "VADELİ SİNYALLER", ["15m"]));
    case "sinyal1h":
    case "sinyal1s":
    case "vadeli1h":
      return replyAll(await futuresCommand(now, "VADELİ SİNYALLER", ["1h"]));
    // The former spot overview (indicators on spot candles), kept as a separate command.
    case "spot": {
      await tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
      return reply(await signalsCommand(tfsFromArg(args[0]), now));
    }
    case "btc":
    case "eth":
    case "xrp":
    case "sol":
      await tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
      return reply(await coinCommand(cmd.toUpperCase(), now));
    case "balina":
    case "whale":
      return reply(await whaleCommand(now));
    case "zaman": {
      const tf = parseTf(args[0]);
      if (!tf) return reply("Kullanım: /zaman 15m · /zaman 1h · /zaman hepsi");
      return needSub(async (s) => {
        s.tfs = tf === "all" ? ["15m", "1h"] : [tf];
        await saveSubscriber(s);
        return `✅ Sinyal bildirimleri: <b>${tf === "all" ? "15 dk + 1 saat" : TF_LABEL[tf]}</b>`;
      });
    }
    case "sinyal_ac":
    case "sinyal_kapat":
      return needSub(async (s) => {
        s.signals = cmd === "sinyal_ac";
        await saveSubscriber(s);
        return `✅ Vadeli sinyal ve hedef/stop bildirimleri <b>${s.signals ? "AÇIK" : "KAPALI"}</b>`;
      });
    case "balina_ac":
    case "balina_kapat":
      return needSub(async (s) => {
        s.whales = WHALE_TELEGRAM_ALERTS_ENABLED && cmd === "balina_ac";
        await saveSubscriber(s);
        if (!WHALE_TELEGRAM_ALERTS_ENABLED) return `🔕 Balina bildirimleri <b>KAPALI</b>.\n${WHALE_ALERTS_OFF_TEXT}`;
        return `✅ Balina bildirimleri <b>${s.whales ? "AÇIK" : "KAPALI"}</b>`;
      });
    case "ozet_ac":
    case "ozet_kapat":
      return needSub(async (s) => {
        s.summary = cmd === "ozet_ac";
        await saveSubscriber(s);
        return `ℹ️ Saatlik özetler artık Telegram'a gönderilmiyor; yalnızca yeni sinyaller gelir. Özet ve ayrıntılar web panelinde. İstediğin an /sinyal yazabilirsin.`;
      });
    case "esik": {
      // The personal whale minimum only filters whale notifications, which are off on Telegram.
      if (!WHALE_TELEGRAM_ALERTS_ENABLED) return reply(`🔕 Balina bildirimleri <b>KAPALI</b>; balina alt sınırı kullanılmıyor.\n${WHALE_ALERTS_OFF_TEXT}`);
      const a = (args[0] ?? "").toLowerCase();
      if (["varsayilan", "varsayılan", "sifirla", "sıfırla", "reset", "0"].includes(a)) {
        return needSub(async (s) => {
          s.minWhaleUsd = null;
          await saveSubscriber(s);
          return `✅ Balina eşikleri varsayılana döndü.\n\n${settingsText(s, whaleCooldownMs() / 60_000)}`;
        });
      }
      const usd = parseUsd(args[0]);
      if (!usd) return reply("Kullanım: /esik 1m (1 milyon $) · /esik 750k · /esik varsayilan\nCoin eşiklerinin altına inilemez.");
      return needSub(async (s) => {
        s.minWhaleUsd = Math.min(usd, 1e9);
        await saveSubscriber(s);
        return `✅ Kişisel balina alt sınırı ayarlandı.\n\n${settingsText(s, whaleCooldownMs() / 60_000)}`;
      });
    }
    case "performans": {
      const doc = await readFuturesDoc();
      return reply(futuresPerformanceMessage(statsBundle(doc.records, doc.ledger) as any, doc.records, doc.trackingSince));
    }
    case "bakiye":
    case "bitvavo":
      // Account balances are private: only the owner chat (TELEGRAM_CHAT_ID) may see them. Read only.
      if (chatId !== ownerChatId()) return reply("🔒 Bu komut yalnızca bot sahibinin sohbetinde kullanılabilir.");
      await tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
      return reply(await balanceMessage(now));
    case "durum":
    case "ayarlar":
    case "status":
      await tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
      return reply(await statusText(sub, tg, now));
    default:
      if (chatType === "private") return reply(`Bilinmeyen komut: /${esc(cmd)}\nKomut listesi için /yardim yaz.`);
  }
}

// ---------------------------------------------------------------------------
// Push notifications (called by the scheduled collector every 5 minutes)
// ---------------------------------------------------------------------------

export type FuturesOutput = {
  events: FuturesEvent[];
  records: any[];
  ledger?: any[];
  latest: Record<string, any>;
  prices: Record<string, { price: number; time: number } | null>;
};

export type CollectorOutput = {
  newWhales: Whale[];
  updated: string[];
  latest: Record<string, any>;
  allWhales1h?: Whale[];
  // Binance Futures signals. When present, they are the signal notifications: the older spot
  // LONG/SHORT/BEKLE change alerts are no longer pushed (spot /sinyal commands still work), and the
  // hourly summary shows the futures overview.
  futures?: FuturesOutput;
};

// Decides which signal changes to announce and remembers the last direction per coin/timeframe.
// The first observation of a key only sets the baseline, so a fresh deploy doesn't flood chats.
export function detectSignalChanges(state: TelegramState, updated: string[], latest: Record<string, any>) {
  const changes: Array<{ key: string; symbol: string; tf: string; a: any; prevDir: string }> = [];
  for (const key of updated) {
    const a = latest[key];
    if (!a?.direction) continue;
    if ((state.lastCandle[key] ?? 0) >= a.candleOpenTime) continue;
    const prev = state.lastDir[key];
    const [symbol, tf] = key.split("-");
    if (prev !== undefined && prev !== a.direction) changes.push({ key, symbol, tf, a, prevDir: prev });
    state.lastDir[key] = a.direction;
    state.lastCandle[key] = a.candleOpenTime;
  }
  return changes;
}

// --- Delivery of new signal cards -------------------------------------------------------------
// A NEW signal is marked as sent only after Telegram accepted it. Until then it waits in
// state.pendingNew and is tried again on the next runs while it is still fresh (MAX_NEW_SIGNAL_AGE_MS)
// and still OPEN. Every delivered card's message id is stored per chat in telegram/messages, so a retry
// never sends a second card to a chat that already has one. Deliveries run under a Blobs lock, so the
// scheduled run and the panel button cannot send the same card at the same time.
export const MAX_NEW_ATTEMPTS = 4;
export const MAX_EDIT_ATTEMPTS = 6;
const MAX_EDIT_AGE_MS = 86_400_000;
const NOTIFY_LOCK_MS = 60_000;

// How a failed Telegram call is handled:
//   gone      chat blocked the bot / no longer exists → subscriber removed, never retried
//   retry     429, 5xx or no connection (Telegram did not receive it) → tried again later
//   uncertain timeout: Telegram may have delivered it → NOT sent again (prevents a duplicate card)
//   permanent any other 4xx (e.g. invalid message) → not retried
export function deliveryFailure(e: unknown): "gone" | "retry" | "uncertain" | "permanent" {
  if (isGoneError(e)) return "gone";
  if (e instanceof TelegramError) {
    if (e.status === 0) return e.description === "timeout" ? "uncertain" : "retry";
    if (e.status === 429 || e.status >= 500) return "retry";
    return "permanent";
  }
  return "retry";
}

const DELIVERY_REASON_TR: Record<string, string> = {
  gone: "sohbet botu engelledi / kapandı",
  uncertain: "zaman aşımı — iletilmiş olabilir, mükerrer olmaması için tekrar gönderilmedi",
  permanent: "Telegram mesajı reddetti",
  limit: "deneme limiti doldu",
};

type Ctx = {
  state: TelegramState;
  msgDoc: MessageDoc;
  touched: Set<string>;
  removedIds: Set<string>;
  tg: TelegramClient;
  now: number;
  counts: { sent: number; failed: number; removed: number; edited: number; editFailed: number; retried: number; uncertain: number };
  dropped: string[];
};

async function saveMessages(ctx: Ctx) {
  if (!ctx.touched.size && !ctx.removedIds.size) return;
  await updateJSON<MessageDoc>(MESSAGES_KEY, {}, (cur) => {
    for (const id of ctx.removedIds) delete cur[id];
    for (const id of ctx.touched) {
      const mine = ctx.msgDoc[id];
      if (!mine) {
        delete cur[id];
        continue;
      }
      const theirs = cur[id];
      cur[id] = theirs
        ? { at: Math.min(theirs.at, mine.at), closedAt: mine.closedAt ?? theirs.closedAt, chats: { ...theirs.chats, ...mine.chats }, failed: { ...(theirs.failed ?? {}), ...(mine.failed ?? {}) } }
        : mine;
      for (const chat of Object.keys(cur[id].chats)) if (!(chat in mine.chats) && mine.dropped?.includes(chat)) delete cur[id].chats[chat];
      delete (cur[id] as any).dropped;
    }
    return cur;
  });
}

async function deliverPending(ctx: Ctx, subs: Subscriber[], latestById: Map<string, any>) {
  const { state, msgDoc, tg, now, counts } = ctx;
  const sentSet = new Set(state.sentFutures ?? []);
  for (const [id, p] of Object.entries(state.pendingNew)) {
    // Queued in an earlier run: the stored record has its current state (it may have closed meanwhile).
    const rec = p.firstAt === now ? p.rec : latestById.get(id) ?? p.rec;
    const why = rec.status !== "OPEN" ? "kapandı" : now - rec.time > MAX_NEW_SIGNAL_AGE_MS ? "eski" : !isCompleteSignal(rec) ? "eksik" : null;
    if (why) {
      ctx.dropped.push(`${id}:NEW:${why}`);
      delete state.pendingNew[id];
      sentSet.add(`${id}:NEW`);
      continue;
    }
    p.attempts++;
    p.lastTryAt = now;
    const m = (msgDoc[id] = msgDoc[id] ?? { at: now, chats: {}, failed: {} });
    m.failed = m.failed ?? {};
    let waiting = 0;
    for (const sub of subs) {
      if (!sub.signals || !sub.tfs.includes(rec.tf)) continue;
      const chat = String(sub.chatId);
      if (m.chats[chat] || m.failed[chat]) continue; // already has this card (or failed for good): never twice
      try {
        const res = await sendMessage(tg, sub.chatId, signalCard(rec));
        counts.sent++;
        m.chats[chat] = Number(res?.message_id) || 0;
        ctx.touched.add(id);
        await saveMessages(ctx).catch((e) => console.error("telegram/messages save failed:", e?.message ?? e));
      } catch (e: any) {
        const kind = deliveryFailure(e);
        counts.failed++;
        console.error(`telegram send failed (${kind}): ${e?.message ?? e}`);
        p.lastError = kind;
        if (kind === "retry") {
          waiting++;
          continue;
        }
        if (kind === "uncertain") counts.uncertain++;
        if (kind === "gone") {
          await removeSubscriber(sub.chatId).catch(() => {});
          counts.removed++;
        }
        m.failed[chat] = { reason: DELIVERY_REASON_TR[kind], at: now };
        ctx.touched.add(id);
      }
    }
    if (!waiting || p.attempts >= MAX_NEW_ATTEMPTS) {
      if (waiting) {
        for (const sub of subs) {
          const chat = String(sub.chatId);
          if (sub.signals && sub.tfs.includes(rec.tf) && !m.chats[chat] && !m.failed[chat]) m.failed[chat] = { reason: DELIVERY_REASON_TR.limit, at: now };
        }
        ctx.touched.add(id);
      }
      delete state.pendingNew[id];
      sentSet.add(`${id}:NEW`);
    } else counts.retried++;
  }
  state.sentFutures = [...sentSet].slice(-MAX_SENT_KEYS);
}

async function applyEdits(ctx: Ctx, latestById: Map<string, any>) {
  const { state, msgDoc, tg, now, counts } = ctx;
  for (const [id, p] of Object.entries(state.pendingEdits)) {
    const rec = p.updatedAt === now ? p.rec : latestById.get(id) ?? p.rec;
    const m = msgDoc[id];
    if (!m || !Object.keys(m.chats).length) {
      delete state.pendingEdits[id]; // never announced (or no chat left): nothing new is sent
      continue;
    }
    p.attempts++;
    let again = false;
    for (const [chat, messageId] of Object.entries(m.chats)) {
      if (!isAuthorizedChat(Number(chat)) || !messageId) continue;
      try {
        await tg("editMessageText", { chat_id: Number(chat), message_id: messageId, text: signalCard(rec), parse_mode: "HTML", link_preview_options: { is_disabled: true } });
        counts.edited++;
      } catch (e: any) {
        if (/not modified/i.test(e?.description ?? "")) continue;
        counts.editFailed++;
        console.error(`telegram edit failed: ${e?.message ?? e}`);
        if (/message to edit not found|message can't be edited/i.test(e?.description ?? "") || isGoneError(e)) {
          delete m.chats[chat];
          (m.dropped = m.dropped ?? []).push(chat);
          ctx.touched.add(id);
          continue;
        }
        // An edit is idempotent, so a timeout is safe to repeat.
        const kind = deliveryFailure(e);
        if (kind === "retry" || kind === "uncertain") again = true;
      }
    }
    if (rec.status !== "OPEN" && !m.closedAt) {
      m.closedAt = now;
      ctx.touched.add(id);
    }
    if (!again || p.attempts >= MAX_EDIT_ATTEMPTS || now - p.since > MAX_EDIT_AGE_MS) delete state.pendingEdits[id];
  }
}

// Queues the edit of a delivered card whose close event never reached Telegram. Never sends a new message:
// it only adds to pendingEdits, which edits the stored message ids (applyEdits). Exactly once: the same
// "<id>:<status>" key as the normal close event is marked handled here, so neither path queues it again.
// If the run fails before the state is saved, the next run queues it again; repeating an edit with the
// same text is a no-op on Telegram ("message is not modified"), so the card changes once.
export function catchUpCloseEdits(state: TelegramState, msgDoc: MessageDoc, records: any[] | null, now: number) {
  const caught: string[] = [];
  if (!PUSH_POLICY.editUpdates || !Array.isArray(records)) return caught;
  const sentSet = new Set(state.sentFutures ?? []);
  for (const rec of records) {
    if (!rec?.id || !rec.status || rec.status === "OPEN") continue;
    if (!Number.isFinite(rec.closedAt) || now - rec.closedAt > CLOSE_CATCHUP_MS || rec.closedAt - now > 60_000) continue;
    const key = `${rec.id}:${rec.status}`;
    if (sentSet.has(key) || state.pendingEdits[rec.id] || state.pendingNew[rec.id]) continue;
    const m = msgDoc[rec.id];
    // Only cards Telegram confirmed (a real message id), and only while no close edit has been applied yet.
    if (!m || m.closedAt || !Object.values(m.chats ?? {}).some((id) => Number(id) > 0)) continue;
    sentSet.add(key);
    state.pendingEdits[rec.id] = { rec, attempts: 0, since: now, updatedAt: now };
    caught.push(key);
  }
  if (caught.length) state.sentFutures = [...sentSet].slice(-MAX_SENT_KEYS);
  return caught;
}

// Merges this run's state into the stored one (CAS), so a concurrent writer (webhook registration,
// a deferred enqueue) is never overwritten.
async function saveTgState(state: TelegramState, resolvedNew: Set<string>, resolvedEdits: Set<string>) {
  await updateJSON<TelegramState>("telegram/state", emptyTgState(), (cur) => {
    const sent = [...new Set([...(cur.sentFutures ?? []), ...state.sentFutures])].slice(-MAX_SENT_KEYS);
    const done = new Set(sent);
    const pendingNew = { ...(cur.pendingNew ?? {}), ...state.pendingNew };
    for (const id of Object.keys(pendingNew)) if (resolvedNew.has(id) || done.has(`${id}:NEW`)) delete pendingNew[id];
    const pendingEdits = { ...(cur.pendingEdits ?? {}), ...state.pendingEdits };
    for (const id of Object.keys(pendingEdits)) if (resolvedEdits.has(id) && !state.pendingEdits[id]) delete pendingEdits[id];
    return {
      ...cur,
      ...state,
      webhook: cur.webhook ?? state.webhook,
      sentFutures: sent,
      sentWhales: [...new Set([...(cur.sentWhales ?? []), ...state.sentWhales])].slice(-MAX_SENT_WHALES),
      pendingNew,
      pendingEdits,
    };
  });
}

async function lockWithWait<T>(fn: () => Promise<T>, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const r = await withLock("telegram-notify", NOTIFY_LOCK_MS, fn);
    if (r.locked) return r;
    if (i < tries - 1) await new Promise((res) => setTimeout(res, 1500));
  }
  return { locked: false as const };
}

// Runs the whole delivery (queued new cards, then queued edits) for one run.
async function runDelivery(tg: TelegramClient, now: number, prepare: (state: TelegramState) => void, records: any[] | null, catchUp = false) {
  return lockWithWait(async () => {
    const state = await readTgState();
    const before = { news: new Set(Object.keys(state.pendingNew)), edits: new Set(Object.keys(state.pendingEdits)) };
    prepare(state);
    const ctx: Ctx = {
      state,
      msgDoc: await readJSON<MessageDoc>(MESSAGES_KEY, {}, true),
      touched: new Set(),
      removedIds: new Set(),
      tg,
      now,
      counts: { sent: 0, failed: 0, removed: 0, edited: 0, editFailed: 0, retried: 0, uncertain: 0 },
      dropped: [],
    };
    const latestById = new Map<string, any>((records ?? []).map((r) => [r.id, r]));
    // After this run's own events are queued (prepare), so a close seen in this run is never queued twice.
    // Scheduled runs only: the dashboard button keeps delivering only waiting new cards.
    const caughtUp = catchUp ? catchUpCloseEdits(state, ctx.msgDoc, records, now) : [];
    if (Object.keys(state.pendingNew).length || Object.keys(state.pendingEdits).length) {
      // Only authorized chats (owner + TELEGRAM_ALLOWED_CHAT_IDS) receive notifications.
      const subs = (await listSubscribers()).filter((sub) => isAuthorizedChat(sub.chatId));
      await deliverPending(ctx, subs, latestById);
      await applyEdits(ctx, latestById);
      if (ctx.counts.sent || ctx.counts.edited) state.lastNotifyAt = now;
    }
    // Message ids are kept 7 days after a signal closed (10 days at most).
    for (const [id, m] of Object.entries(ctx.msgDoc)) {
      if ((m.closedAt && now - m.closedAt > 7 * 86_400_000) || now - m.at > 10 * 86_400_000) ctx.removedIds.add(id);
    }
    await saveMessages(ctx);
    const resolvedNew = new Set([...before.news].filter((id) => !state.pendingNew[id]));
    const resolvedEdits = new Set([...before.edits, ...Object.keys(state.pendingEdits)].filter((id) => !state.pendingEdits[id]));
    return { ctx, resolvedNew, resolvedEdits, caughtUp };
  });
}

export async function notifySubscribers(out: CollectorOutput, now = Date.now(), tgOverride?: TelegramClient) {
  const token = botToken();
  if (!token && !tgOverride) return { skipped: "no token" };
  const tg = tgOverride ?? createTelegram(token!);
  if (!tgOverride && !(await checkBot(now, tg)).ok) return { skipped: "invalid token" };

  let changes: ReturnType<typeof detectSignalChanges> = [];
  const futEvents: FuturesEvent[] = [];
  const futSkipped: string[] = [];
  let screened: ReturnType<typeof screenWhales> = { verified: [], rejected: [] };
  let summaryDue = false;
  let hourCandle = 0;
  // Everything the run decides about its events, applied to the state it reads (again on a CAS retry).
  const prepare = (state: TelegramState) => {
    futEvents.length = 0;
    futSkipped.length = 0;
    const spotChanges = detectSignalChanges(state, out.updated, out.latest);
    changes = out.futures ? [] : spotChanges;
    const sentSet = new Set(state.sentFutures ?? []);
    for (const ev of out.futures?.events ?? []) {
      const id = ev.rec?.id;
      const key = `${id}:${ev.type}`;
      if (ev.type === "NEW") {
        if (sentSet.has(key) || state.pendingNew[id]) {
          futSkipped.push(`${key}:tekrar`);
          continue;
        }
        if (!isCompleteSignal(ev.rec) || now - ev.rec.time > MAX_NEW_SIGNAL_AGE_MS || ev.rec.time - now > 60_000) {
          futSkipped.push(`${key}:${isCompleteSignal(ev.rec) ? "eski" : "eksik"}`);
          sentSet.add(key); // never sent later either
          continue;
        }
        // Not marked as sent yet: queued until Telegram confirms delivery.
        state.pendingNew[id] = { rec: ev.rec, firstAt: now, attempts: 0, lastTryAt: null, lastError: null };
        futEvents.push(ev);
        continue;
      }
      if (sentSet.has(key)) {
        futSkipped.push(`${key}:tekrar`);
        continue;
      }
      sentSet.add(key);
      futEvents.push(ev);
      // The record holds its final state; one edit per signal and chat.
      const prev = state.pendingEdits[id];
      state.pendingEdits[id] = { rec: ev.rec, attempts: 0, since: prev?.since ?? now, updatedAt: now };
    }
    state.sentFutures = [...sentSet].slice(-MAX_SENT_KEYS);
    // Whales: Telegram whale notifications are disabled (WHALE_TELEGRAM_ALERTS_ENABLED = false).
    // Whale orders are still collected and stored by the collector; here they are only marked as
    // processed, so nothing old is ever announced if the push is switched back on in code later.
    const sentWhales = new Set(state.sentWhales ?? []);
    screened = WHALE_TELEGRAM_ALERTS_ENABLED
      ? screenWhales(out.newWhales, referencePrices(out.latest, out.futures?.prices ?? {}), sentWhales, now)
      : { verified: [], rejected: [] };
    for (const w of out.newWhales) sentWhales.add(whaleKey(w));
    state.sentWhales = [...sentWhales].slice(-MAX_SENT_WHALES);
    state.whaleCooldown = state.whaleCooldown ?? {};
    pruneCooldowns(state.whaleCooldown, now, whaleCooldownMs());
    // Hourly summary candle is only remembered: summaries are never pushed (PUSH_POLICY.summaries = false).
    hourCandle = Math.max(0, ...out.updated.filter((k) => k.endsWith("-1h")).map((k) => out.latest[k]?.candleOpenTime ?? 0));
    summaryDue = hourCandle > 0 && hourCandle > (state.lastSummaryCandle ?? 0);
    if (summaryDue) state.lastSummaryCandle = hourCandle;
  };

  const run = await runDelivery(tg, now, prepare, out.futures?.records ?? null, true);
  let counts: Ctx["counts"] = { sent: 0, failed: 0, removed: 0, edited: 0, editFailed: 0, retried: 0, uncertain: 0 };
  let dropped: string[] = [];
  let pending = 0;
  let deferred = false;
  let caughtUp: string[] = [];
  if (run.locked) {
    const { ctx, resolvedNew, resolvedEdits } = run.value;
    caughtUp = run.value.caughtUp;
    await saveTgState(ctx.state, resolvedNew, resolvedEdits);
    counts = ctx.counts;
    dropped = ctx.dropped;
    pending = Object.keys(ctx.state.pendingNew).length;
  } else {
    // Another delivery is running (panel button): only queue this run's events, the next run sends them.
    deferred = true;
    await updateJSON<TelegramState>("telegram/state", emptyTgState(), (cur) => {
      const state = { ...emptyTgState(), ...cur, pendingNew: { ...(cur.pendingNew ?? {}) }, pendingEdits: { ...(cur.pendingEdits ?? {}) } };
      prepare(state);
      return state;
    });
  }
  return {
    signalChanges: changes.map((c) => `${c.key}:${c.prevDir}>${c.a.direction}`),
    futuresEvents: futEvents.map((e) => `${e.rec.symbol}-${e.rec.tf}:${e.type}`),
    futuresSkipped: [...futSkipped, ...dropped],
    futuresCaughtUp: caughtUp,
    whaleTelegram: WHALE_TELEGRAM_ALERTS_ENABLED ? "enabled" : "disabled",
    whaleAlerts: screened.verified.length,
    whaleMessages: 0,
    whaleSuppressed: 0,
    whaleRejected: screened.rejected.map((r) => `${r.key}:${r.reason}`).slice(0, 20),
    summary: false,
    summaryCandle: summaryDue ? hourCandle : null,
    pushPolicy: PUSH_POLICY,
    deferred,
    pendingNew: pending,
    ...counts,
  };
}

// ---------------------------------------------------------------------------
// Webhook registration (runs from the scheduled function on the published site)
// ---------------------------------------------------------------------------

export function siteUrl(): string | null {
  const g = globalThis as any;
  const url = String(g.Netlify?.env?.get?.("URL") ?? process.env.URL ?? "").replace(/\/$/, "");
  return /^https:\/\//.test(url) ? url : null;
}

export async function ensureWebhook(now = Date.now(), tgOverride?: TelegramClient) {
  const token = botToken();
  const base = siteUrl();
  if ((!token && !tgOverride) || !base) return { skipped: !token ? "no token" : "no https site url" };
  const url = `${base}/api/telegram/webhook`;
  const secret = webhookSecret(token ?? "test");
  const tag = secret.slice(0, 8); // detects a rotated token without storing the secret itself
  const state = await readTgState();
  if (state.webhook && state.webhook.url === url && state.webhook.tag === tag && now - state.webhook.at < WEBHOOK_RECHECK_MS) {
    return { ok: true, cached: true };
  }
  const tg = tgOverride ?? createTelegram(token!);
  const bot = await checkBot(now, tg);
  if (!bot.ok) return { skipped: "invalid token" };
  await tg("setWebhook", { url, secret_token: secret, allowed_updates: ["message"], max_connections: 10 });
  await tg("setMyCommands", { commands: BOT_COMMANDS }).catch((e) => console.error("setMyCommands failed:", e?.message));
  await tg("setMyDescription", {
    description: "EMIN AI TRADING: kripto, altın, gümüş, Nasdaq 100 ve S&P 500 için yeni LONG/SHORT sinyalleri (15 dk / 1 saat). Hedef ve stop sonuçları aynı mesajda güncellenir. Yalnızca analiz — otomatik işlem açılmaz.",
  }).catch(() => {});
  // Only the webhook field is written (CAS), so a delivery state saved meanwhile is never overwritten.
  await updateJSON<TelegramState>("telegram/state", emptyTgState(), (cur) => ({ ...emptyTgState(), ...cur, webhook: { url, tag, at: now } }));
  return { ok: true, registered: url };
}

type BotCheck = { ok: boolean; username: string | null; error: string | null; at: number };

// getMe, cached for 10 minutes. Tells whether TELEGRAM_BOT_TOKEN is valid without exposing it.
export async function checkBot(now = Date.now(), tgOverride?: TelegramClient): Promise<BotCheck> {
  const token = botToken();
  if (!token && !tgOverride) return { ok: false, username: null, error: "TELEGRAM_BOT_TOKEN tanımlı değil", at: now };
  const cached = await readJSON<BotCheck | null>("telegram/bot", null, true);
  if (cached && now - cached.at < BOT_CHECK_TTL_MS) return cached;
  const tg = tgOverride ?? createTelegram(token!);
  let res: BotCheck;
  try {
    const me = await tg<{ username?: string }>("getMe");
    res = { ok: true, username: me.username ?? null, error: null, at: now };
  } catch (e: any) {
    const status = e?.status ?? 0;
    // 401/404 = Telegram does not recognise the token. Network problems are not cached for long.
    res = { ok: false, username: null, error: status === 401 || status === 404 ? "Token geçersiz" : "Telegram'a ulaşılamadı", at: status ? now : now - BOT_CHECK_TTL_MS + 60_000 };
  }
  await writeJSON("telegram/bot", res);
  return res;
}

// Dashboard button: delivers ONLY confirmed new signal cards that are still waiting for delivery (a failed
// or postponed send), to the chats that do not have them yet. No overview, report, summary or status
// message is sent; when nothing is waiting, nothing is sent. Same queue, lock and duplicate check as the
// scheduled run, so a card is never sent twice.
export async function sendPanelSignals(now = Date.now(), tgOverride?: TelegramClient) {
  const token = botToken();
  const chatId = ownerChatId();
  if (!token && !tgOverride) return { ok: false, status: 503, error: "TELEGRAM_BOT_TOKEN tanımlı değil." };
  if (chatId === null) return { ok: false, status: 503, error: "TELEGRAM_CHAT_ID tanımlı değil." };
  const last = await readJSON<number>("telegram/panel-send", 0, true);
  if (now - last < PANEL_SEND_COOLDOWN_MS) {
    const wait = Math.ceil((PANEL_SEND_COOLDOWN_MS - (now - last)) / 1000);
    return { ok: false, status: 429, error: `Az önce denendi. ${wait} sn sonra tekrar deneyin.`, retryAfter: wait };
  }
  const tg = tgOverride ?? createTelegram(token!);
  const bot = await checkBot(now, tg);
  if (!bot.ok) return { ok: false, status: 502, error: `Telegram bot bağlantısı başarısız: ${bot.error}.` };
  await writeJSON("telegram/panel-send", now);
  const doc = await readFuturesDoc();
  const run = await runDelivery(tg, now, () => {}, doc.records ?? []);
  if (!run.locked) return { ok: false, status: 409, error: "Bildirim gönderimi şu an çalışıyor; birkaç saniye sonra tekrar deneyin." };
  const { ctx, resolvedNew, resolvedEdits } = run.value;
  await saveTgState(ctx.state, resolvedNew, resolvedEdits);
  const pending = Object.keys(ctx.state.pendingNew).length;
  const c = ctx.counts;
  if (c.failed && !c.sent) return { ok: false, status: 502, error: "Bekleyen sinyal kartı Telegram'a iletilemedi; bir sonraki çalışmada yeniden denenecek.", pending };
  return {
    ok: true,
    status: 200,
    sentAt: now,
    sent: c.sent,
    edited: c.edited,
    pending,
    dropped: ctx.dropped,
    message: c.sent
      ? `${c.sent} onaylı yeni sinyal kartı gönderildi.`
      : "Gönderilmeyi bekleyen onaylı yeni sinyal yok — hiçbir mesaj gönderilmedi. (Özet, rapor ve durum mesajları Telegram'a gönderilmez.)",
  };
}

export async function publicStatus(now = Date.now()) {
  const [state, subs, bot, lastPanel] = await Promise.all([
    readTgState(),
    store().list({ prefix: CHAT_PREFIX }),
    checkBot(now),
    readJSON<number>("telegram/panel-send", 0),
  ]);
  return {
    bot: BOT_USERNAME,
    link: `https://t.me/${BOT_USERNAME}`,
    tokenConfigured: !!botToken(),
    tokenValid: bot.ok,
    tokenError: bot.error,
    usernameMatches: bot.ok ? (bot.username ?? "").toLowerCase() === BOT_USERNAME.toLowerCase() : null,
    chatConfigured: ownerChatId() !== null,
    webhookActive: !!state.webhook,
    subscribers: subs.blobs.length,
    lastNotifyAt: state.lastNotifyAt,
    lastPanelSendAt: lastPanel || null,
    // Confirmed new signal cards still waiting for delivery (retried automatically while fresh).
    pendingNew: Object.keys(state.pendingNew ?? {}).length,
    pendingEdits: Object.keys(state.pendingEdits ?? {}).length,
  };
}
