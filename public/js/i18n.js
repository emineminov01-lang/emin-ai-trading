// EMIN AI TRADING — language infrastructure (Türkçe, English, Nederlands).
// Turkish is the default and the language of Telegram. Elements with data-i18n="key" get their text from here;
// missing keys keep their Turkish text, so a partial translation never breaks the page.
export const LANGS = { tr: "Türkçe", en: "English", nl: "Nederlands" };
export const DEFAULT_LANG = "tr";

export const DICT = {
  tr: {},
  en: {
    "sec.market": "LIVE CRYPTO MARKET",
    "sec.coverage": "MARKET COVERAGE AND DATA SOURCES",
    "sec.signalCenter": "AI SIGNAL CENTER",
    "sec.futures": "FUTURES SIGNALS — BINANCE FUTURES",
    "sec.chartAi": "AI CHART ANALYSIS",
    "sec.whales": "WHALE TRACKING — LIVE LARGE TRADES",
    "sec.pressure": "WHALE PRESSURE — 15 MINUTES / 1 HOUR",
    "sec.whaleData": "WHALE DATA INTEGRITY AND BACKUP",
    "sec.commentary": "AI MARKET COMMENTARY",
    "sec.performance": "SPOT SIGNAL PERFORMANCE — SEPARATE LOG",
    "sec.telegram": "TELEGRAM NOTIFICATIONS",
    "sec.bitvavo": "BITVAVO ACCOUNT CONNECTION",
    "sec.system": "SYSTEM HEALTH, DATA DELAYS AND ERROR LOG",
    "sec.membership": "MEMBERSHIP AND ADMIN PANEL",
    "sec.risk": "TRADING RISK MANAGEMENT",
    "sec.indicators": "ANALYSIS INDICATORS",
    "badge.analysisOnly": "ANALYSIS ONLY — NO ORDERS ARE SENT",
    "auth.login": "Sign in",
    "auth.signup": "Create account",
    "auth.email": "Email",
    "auth.password": "Password",
    "auth.forgot": "Forgot password",
    "auth.logout": "Sign out",
    "acc.title": "My account",
    "acc.plan": "Plan",
    "acc.features": "Included features",
    "acc.aiUsage": "AI usage today",
    "acc.payments": "Payments are in preparation. Nothing is charged.",
    "plan.FREE": "FREE",
    "plan.PRO": "PRO",
    "plan.PREMIUM": "PREMIUM",
  },
  nl: {
    "sec.market": "LIVE CRYPTOMARKT",
    "sec.coverage": "MARKTDEKKING EN DATABRONNEN",
    "sec.signalCenter": "AI SIGNAALCENTRUM",
    "sec.futures": "FUTURES-SIGNALEN — BINANCE FUTURES",
    "sec.chartAi": "AI-GRAFIEKANALYSE",
    "sec.whales": "WALVISSEN — LIVE GROTE TRANSACTIES",
    "sec.pressure": "WALVISDRUK — 15 MINUTEN / 1 UUR",
    "sec.whaleData": "WALVISDATA: INTEGRITEIT EN BACK-UP",
    "sec.commentary": "AI MARKTCOMMENTAAR",
    "sec.performance": "SPOT-SIGNAALPRESTATIES — APART LOGBOEK",
    "sec.telegram": "TELEGRAM-MELDINGEN",
    "sec.bitvavo": "BITVAVO-ACCOUNTKOPPELING",
    "sec.system": "SYSTEEMSTATUS, DATAVERTRAGING EN FOUTENLOG",
    "sec.membership": "LIDMAATSCHAP EN BEHEERPANEEL",
    "sec.risk": "RISICOBEHEER",
    "sec.indicators": "ANALYSE-INDICATOREN",
    "badge.analysisOnly": "ALLEEN ANALYSE — ER WORDEN GEEN ORDERS VERSTUURD",
    "auth.login": "Inloggen",
    "auth.signup": "Account aanmaken",
    "auth.email": "E-mail",
    "auth.password": "Wachtwoord",
    "auth.forgot": "Wachtwoord vergeten",
    "auth.logout": "Uitloggen",
    "acc.title": "Mijn account",
    "acc.plan": "Pakket",
    "acc.features": "Inbegrepen functies",
    "acc.aiUsage": "AI-gebruik vandaag",
    "acc.payments": "Betalingen worden voorbereid. Er wordt niets in rekening gebracht.",
    "plan.FREE": "GRATIS",
    "plan.PRO": "PRO",
    "plan.PREMIUM": "PREMIUM",
  },
};

export function currentLang() {
  try {
    const v = localStorage.getItem("emin.lang");
    return v && v in LANGS ? v : DEFAULT_LANG;
  } catch {
    return DEFAULT_LANG;
  }
}

export function t(key, fallback = key, lang = currentLang()) {
  return DICT[lang]?.[key] ?? fallback;
}

export function applyI18n(root = document, lang = currentLang()) {
  document.documentElement.lang = lang;
  for (const el of root.querySelectorAll("[data-i18n]")) {
    if (!el.dataset.i18nTr) el.dataset.i18nTr = el.textContent;
    el.textContent = lang === "tr" ? el.dataset.i18nTr : DICT[lang]?.[el.dataset.i18n] ?? el.dataset.i18nTr;
  }
}

export function setLang(lang) {
  if (!(lang in LANGS)) return;
  try {
    localStorage.setItem("emin.lang", lang);
  } catch {
    // private mode (Safari): the choice lasts for this page only
  }
  applyI18n(document, lang);
}

// A small <select> placed in the header.
export function installLanguagePicker() {
  const header = document.querySelector("header");
  if (!header || document.getElementById("langSel")) return;
  const sel = document.createElement("select");
  sel.id = "langSel";
  sel.className = "lang";
  sel.setAttribute("aria-label", "Dil / Language / Taal");
  sel.innerHTML = Object.entries(LANGS).map(([k, v]) => `<option value="${k}">${v}</option>`).join("");
  sel.value = currentLang();
  sel.addEventListener("change", () => setLang(sel.value));
  header.appendChild(sel);
  applyI18n();
}
