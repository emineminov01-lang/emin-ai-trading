// EMIN AI TRADING — membership plans (shared by the server, the dashboard and the tests).
// Infrastructure only: no payment is collected (PAYMENTS_ENABLED = false on the server). Prices are not set yet.
// A user's plan comes from the Identity role in app_metadata.roles ("premium" / "pro"); only an admin (or a future,
// verified payment webhook) can change it — never the user.

export const PLAN_ORDER = ["FREE", "PRO", "PREMIUM"];

export const FEATURES = {
  markets: { tr: "Canlı piyasa durumu", en: "Live market overview", nl: "Live marktoverzicht" },
  signals: { tr: "LONG / SHORT sinyalleri ve geçmişi", en: "LONG / SHORT signals and history", nl: "LONG / SHORT signalen en historie" },
  telegram: { tr: "Telegram yeni sinyal bildirimi", en: "Telegram new-signal alerts", nl: "Telegram meldingen voor nieuwe signalen" },
  performance: { tr: "Performans istatistikleri", en: "Performance statistics", nl: "Prestatiestatistieken" },
  whales: { tr: "Balina hareketleri", en: "Whale activity", nl: "Walvisactiviteit" },
  chartAi: { tr: "AI grafik ve matematiksel analiz", en: "AI chart and math analysis", nl: "AI-grafiek- en wiskundige analyse" },
  visionAi: { tr: "Görsel AI (Gemini) analizi", en: "Vision AI (Gemini) analysis", nl: "Vision AI (Gemini) analyse" },
  learning: { tr: "Öğrenme ve walk-forward raporları", en: "Learning and walk-forward reports", nl: "Leer- en walk-forward rapporten" },
  aiCommentary: { tr: "AI piyasa yorumu", en: "AI market commentary", nl: "AI-marktcommentaar" },
};

export const PLANS = {
  FREE: { id: "FREE", features: ["markets"], aiDaily: 0, signalDelayMin: null, price: null },
  // "telegram": the plan includes Telegram alerts, but linking a member's own Telegram chat is not built yet —
  // only the owner chat and TELEGRAM_ALLOWED_CHAT_IDS receive cards today.
  PRO: { id: "PRO", features: ["markets", "signals", "telegram", "performance", "whales", "aiCommentary"], aiDaily: 5, price: null },
  PREMIUM: { id: "PREMIUM", features: Object.keys(FEATURES), aiDaily: 30, price: null },
  // Operators: every feature; the AI limit only guards against runaway costs.
  ADMIN: { id: "ADMIN", features: Object.keys(FEATURES), aiDaily: 100, price: null },
};

export const CURRENCY = "EUR";
export const FIRST_MARKET = "NL";
export const VAT_NOTE = { NL: "Hollanda KDV (BTW) %21 — fiyatlar belirlendiğinde KDV dahil gösterilecek" };

export function planFromRoles(roles = []) {
  const r = new Set((roles ?? []).map((x) => String(x).toLowerCase()));
  if (r.has("admin")) return "ADMIN";
  if (r.has("premium")) return "PREMIUM";
  if (r.has("pro")) return "PRO";
  return "FREE";
}

export const hasFeature = (plan, feature) => !!PLANS[plan]?.features.includes(feature);

// Lowest plan that includes a feature (for "upgrade to …" messages).
export const requiredPlan = (feature) => PLAN_ORDER.find((p) => hasFeature(p, feature)) ?? "PREMIUM";

// Roles that set a plan; any other role (admin, editor, …) is kept as it is when a plan changes.
export const PLAN_ROLES = { PRO: "pro", PREMIUM: "premium" };
export function rolesForPlan(roles = [], plan) {
  const keep = (roles ?? []).filter((r) => !Object.values(PLAN_ROLES).includes(String(r).toLowerCase()));
  return PLAN_ROLES[plan] ? [...keep, PLAN_ROLES[plan]] : keep;
}
