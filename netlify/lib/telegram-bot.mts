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
import { futuresCoinMessage, futuresEventMessage, futuresOverviewMessages, futuresPerformanceMessage, futuresSignalMessage } from "./futures-format.mts";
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
import { emptySignals, emptyState, readJSON, recentWhales, store, writeJSON, type CollectorState, type SignalsDoc, type Whale } from "./store.mts";
import { botToken, createTelegram, isGoneError, ownerChatId, sendMessage, webhookSecret, type TelegramClient } from "./telegram.mts";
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
const WEBHOOK_RECHECK_MS = 6 * 3600_000;
const CHAT_PREFIX = "telegram/chats/";
const BOT_CHECK_TTL_MS = 10 * 60 * 1000;
export const PANEL_SEND_COOLDOWN_MS = 2 * 60 * 1000;

// A new futures signal is only announced while it is fresh: if the notification is delayed past
// this (for example the collector or Telegram failed), it is not sent late with an outdated entry.
export const MAX_NEW_SIGNAL_AGE_MS = 10 * 60_000;
const MAX_SENT_KEYS = 1000;

type TelegramState = {
  lastDir: Record<string, string>;
  lastCandle: Record<string, number>;
  webhook: { url: string; tag: string; at: number } | null;
  lastNotifyAt: number | null;
  lastSummaryCandle: number | null;
  // "<signal id>:<event>" of every futures notification already sent, so nothing goes out twice.
  sentFutures: string[];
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
        `✅ <b>Bildirimlere abone oldun.</b>\nBinance Futures LONG / SHORT sinyallerini (15 dk ve 1 saat; giriş, TP1–TP3, stop, R/K) ve hedef/stop sonuçlarını buraya göndereceğim.${WHALE_TELEGRAM_ALERTS_ENABLED ? "" : `\n${WHALE_ALERTS_OFF_TEXT}`}\n\n${HELP}`,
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
        return `✅ Saatlik sinyal özeti <b>${s.summary ? "AÇIK" : "KAPALI"}</b>`;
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

async function forEachLimited<T>(items: T[], limit: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    }),
  );
}

export async function notifySubscribers(out: CollectorOutput, now = Date.now(), tgOverride?: TelegramClient) {
  const token = botToken();
  if (!token && !tgOverride) return { skipped: "no token" };
  const tg = tgOverride ?? createTelegram(token!);
  if (!tgOverride && !(await checkBot(now, tg)).ok) return { skipped: "invalid token" };
  const state = await readTgState();

  const spotChanges = detectSignalChanges(state, out.updated, out.latest);
  const changes = out.futures ? [] : spotChanges;
  // Futures notifications: each signal event at most once, new signals only while fresh and complete.
  const sentSet = new Set(state.sentFutures ?? []);
  const futEvents: FuturesEvent[] = [];
  const futSkipped: string[] = [];
  for (const ev of out.futures?.events ?? []) {
    const key = `${ev.rec?.id}:${ev.type}`;
    if (sentSet.has(key)) {
      futSkipped.push(`${key}:tekrar`);
      continue;
    }
    if (ev.type === "NEW" && (!isCompleteSignal(ev.rec) || now - ev.rec.time > MAX_NEW_SIGNAL_AGE_MS || ev.rec.time - now > 60_000)) {
      futSkipped.push(`${key}:${isCompleteSignal(ev.rec) ? "eski" : "eksik"}`);
      sentSet.add(key); // never sent later either
      continue;
    }
    sentSet.add(key);
    futEvents.push(ev);
  }
  state.sentFutures = [...sentSet].slice(-MAX_SENT_KEYS);
  const futStats = out.futures ? statsBundle(out.futures.records, out.futures.ledger ?? []) : null;
  // Whales: Telegram whale notifications are disabled (WHALE_TELEGRAM_ALERTS_ENABLED = false).
  // Whale orders are still collected and stored by the collector; here they are only marked as
  // processed, so nothing old is ever announced if the push is switched back on in code later.
  const sentWhales = new Set(state.sentWhales ?? []);
  const screened: ReturnType<typeof screenWhales> = WHALE_TELEGRAM_ALERTS_ENABLED
    ? screenWhales(out.newWhales, referencePrices(out.latest, out.futures?.prices ?? {}), sentWhales, now)
    : { verified: [], rejected: [] };
  const freshWhales = screened.verified;
  for (const w of out.newWhales) sentWhales.add(whaleKey(w));
  state.sentWhales = [...sentWhales].slice(-MAX_SENT_WHALES);
  const cooldownMs = whaleCooldownMs();
  const cooldowns: CooldownMap = (state.whaleCooldown = state.whaleCooldown ?? {});
  let whaleSuppressed = 0;
  let whaleMessages = 0;
  // Hourly summary: once per newly closed 1h candle.
  const hourCandle = Math.max(0, ...out.updated.filter((k) => k.endsWith("-1h")).map((k) => out.latest[k]?.candleOpenTime ?? 0));
  const summaryDue = hourCandle > 0 && hourCandle > (state.lastSummaryCandle ?? 0);
  if (summaryDue) state.lastSummaryCandle = hourCandle;

  let sent = 0;
  let removed = 0;
  let failed = 0;
  if (changes.length || freshWhales.length || summaryDue || futEvents.length) {
    // Only authorized chats (owner + TELEGRAM_ALLOWED_CHAT_IDS) receive notifications.
    const subs = (await listSubscribers()).filter((sub) => isAuthorizedChat(sub.chatId));
    const whales1h = out.allWhales1h ?? (await recentWhales(1, now).catch(() => freshWhales));
    const pm = pressureMap(whales1h, out.latest, now);
    // Pushed messages carry no whale lines while whale Telegram notifications are disabled.
    const fullChanges: SignalChange[] = changes.map((c) =>
      WHALE_TELEGRAM_ALERTS_ENABLED ? { ...c, p: pm[c.symbol]?.[c.tf]?.p, ws: pm[c.symbol]?.[c.tf]?.ws } : { ...c },
    );

    // Futures summary: one message per timeframe, each subscriber gets only their timeframes.
    const futSummary = summaryDue && out.futures
      ? futuresOverviewMessages(out.futures.latest, out.futures.records, out.futures.prices, now, "SAATLİK VADELİ SİNYAL ÖZETİ")
      : [];
    const summaryMsg = !summaryDue || out.futures
      ? null
      : signalsOverview(
          Object.keys(TIMEFRAMES).map((tf) => ({
            tf,
            rows: SYMBOLS.map((s) => ({ symbol: s, a: out.latest[`${s}-${tf}`] ?? null, ws: WHALE_TELEGRAM_ALERTS_ENABLED ? (pm[s]?.[tf]?.ws ?? null) : null })),
          })),
          now,
          "SAATLİK SİNYAL ÖZETİ",
        );

    await forEachLimited(subs, 8, async (sub) => {
      const messages: string[] = [];
      if (summaryMsg && sub.summary !== false) messages.push(summaryMsg);
      if (sub.summary !== false) for (const m of futSummary) if (sub.tfs.includes(m.tf)) messages.push(m.text);
      if (sub.signals) {
        const mine = fullChanges.filter((c) => sub.tfs.includes(c.tf));
        if (mine.length) messages.push(signalChangeMessage(mine));
        for (const ev of futEvents) {
          if (!sub.tfs.includes(ev.rec.tf)) continue;
          const st = (futStats?.byTf[ev.rec.tf] as any) ?? null;
          messages.push(ev.type === "NEW" ? futuresSignalMessage(ev.rec, st) : futuresEventMessage(ev, st));
        }
      }
      // Never pushed while WHALE_TELEGRAM_ALERTS_ENABLED is false, whatever the chat's own setting says.
      if (WHALE_TELEGRAM_ALERTS_ENABLED && sub.whales) {
        const mine = freshWhales.filter((w) => w.usd >= whaleThreshold(w.s, sub.minWhaleUsd));
        // Same coin at most once per cooldown window for this chat; big buys and sells shown apart.
        const cd = applyCooldown(mine, sub.chatId, cooldowns, now, cooldownMs);
        whaleSuppressed += cd.suppressed;
        if (cd.send.length) {
          messages.push(whaleEventMessage(buildWhaleEvents(cd.send), pm, cooldownMs, cd.carried, sub.minWhaleUsd));
          whaleMessages++;
        }
      }
      for (const m of messages) {
        try {
          await sendMessage(tg, sub.chatId, m);
          sent++;
        } catch (e: any) {
          if (isGoneError(e)) {
            await removeSubscriber(sub.chatId).catch(() => {});
            removed++;
            return;
          }
          failed++;
          console.error(`telegram send to chat failed: ${e?.message ?? e}`);
        }
      }
    });
    if (sent) state.lastNotifyAt = now;
  }
  pruneCooldowns(cooldowns, now, cooldownMs);
  await writeJSON("telegram/state", state);
  return {
    signalChanges: changes.map((c) => `${c.key}:${c.prevDir}>${c.a.direction}`),
    futuresEvents: futEvents.map((e) => `${e.rec.symbol}-${e.rec.tf}:${e.type}`),
    futuresSkipped: futSkipped,
    whaleTelegram: WHALE_TELEGRAM_ALERTS_ENABLED ? "enabled" : "disabled",
    whaleAlerts: freshWhales.length,
    whaleMessages,
    whaleSuppressed,
    whaleRejected: screened.rejected.map((r) => `${r.key}:${r.reason}`).slice(0, 20),
    summary: summaryDue,
    sent,
    removed,
    failed,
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
    description: "EMIN AI TRADING: BTC, ETH, XRP ve SOL için LONG/SHORT/BEKLE sinyalleri (15 dk / 1 saat), hedef ve stop sonuçları. Yalnızca analiz — otomatik işlem açılmaz.",
  }).catch(() => {});
  state.webhook = { url, tag, at: now };
  await writeJSON("telegram/state", state);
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

// Dashboard button: sends the current 15m + 1h Binance Futures signals (active signal with entry,
// TP1–TP3, stop, R/R and validity, or BEKLE with its reason) to the owner chat (TELEGRAM_CHAT_ID).
// The message is built on the server from Binance data; nothing from the visitor is forwarded.
export async function sendPanelSignals(now = Date.now(), tgOverride?: TelegramClient) {
  const token = botToken();
  const chatId = ownerChatId();
  if (!token && !tgOverride) return { ok: false, status: 503, error: "TELEGRAM_BOT_TOKEN tanımlı değil." };
  if (chatId === null) return { ok: false, status: 503, error: "TELEGRAM_CHAT_ID tanımlı değil." };
  const last = await readJSON<number>("telegram/panel-send", 0, true);
  if (now - last < PANEL_SEND_COOLDOWN_MS) {
    const wait = Math.ceil((PANEL_SEND_COOLDOWN_MS - (now - last)) / 1000);
    return { ok: false, status: 429, error: `Az önce gönderildi. ${wait} sn sonra tekrar deneyin.`, retryAfter: wait };
  }
  const tg = tgOverride ?? createTelegram(token!);
  const bot = await checkBot(now, tg);
  if (!bot.ok) return { ok: false, status: 502, error: `Telegram bot bağlantısı başarısız: ${bot.error}.` };
  await writeJSON("telegram/panel-send", now);
  const texts = await futuresCommand(now, "PANEL — VADELİ SİNYALLER");
  try {
    for (const text of texts) await sendMessage(tg, chatId, text);
  } catch (e: any) {
    console.error("panel send failed:", e?.message ?? e);
    const hint = e?.status === 400 || e?.status === 403 ? " Sohbet bulunamadı veya bot engellenmiş: botla sohbeti /start ile başlatın ve TELEGRAM_CHAT_ID değerini kontrol edin." : "";
    return { ok: false, status: 502, error: `Telegram mesajı gönderilemedi.${hint}` };
  }
  return { ok: true, status: 200, sentAt: now };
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
  };
}
