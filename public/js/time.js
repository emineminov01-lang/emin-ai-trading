// Dashboard time display: every time on the panel is shown in Amsterdam time (Europe/Amsterdam),
// labelled CET (winter, UTC+1) or CEST (summer, UTC+2). The label is worked out per timestamp, so times
// on both sides of a daylight-saving change are labelled correctly.
// Display only: stored timestamps stay UTC (epoch milliseconds); nothing here converts or writes data.
// Telegram keeps its own Turkish time (TSİ) formatting on the server; this module is not used there.

export const PANEL_TZ = "Europe/Amsterdam";

const FMT = new Intl.DateTimeFormat("en-GB", {
  timeZone: PANEL_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

// Wall-clock parts of `t` in Amsterdam, plus the UTC offset in minutes at that moment.
export function amsParts(t) {
  if (t === null || t === undefined || t === "") return null;
  const ms = Number(t);
  if (!Number.isFinite(ms)) return null;
  const p = Object.fromEntries(FMT.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const n = (k) => Number(p[k]);
  const whole = Math.floor(ms / 1000) * 1000;
  const offsetMin = Math.round((Date.UTC(n("year"), n("month") - 1, n("day"), n("hour") % 24, n("minute"), n("second")) - whole) / 60000);
  return { year: p.year, month: p.month, day: p.day, hour: String(n("hour") % 24).padStart(2, "0"), minute: p.minute, second: p.second, offsetMin };
}

// "CET" or "CEST" for the moment `t` (Amsterdam has no other offsets).
export function zoneAbbr(t) {
  const p = amsParts(t);
  return p && p.offsetMin === 120 ? "CEST" : "CET";
}

const offsetText = (min) => `UTC${min >= 0 ? "+" : "-"}${Math.floor(Math.abs(min) / 60)}${Math.abs(min) % 60 ? ":" + String(Math.abs(min) % 60).padStart(2, "0") : ""}`;

// Zone label for notes and headers, e.g. "Amsterdam saati (CET, UTC+1)".
export function zoneLabel(t = Date.now()) {
  const p = amsParts(t);
  if (!p) return "Amsterdam saati";
  return `Amsterdam saati (${p.offsetMin === 120 ? "CEST" : "CET"}, ${offsetText(p.offsetMin)})`;
}

// "12.12 17:30 CET"
export function fmtDateTime(t, { seconds = false } = {}) {
  const p = amsParts(t);
  if (!p) return "—";
  return `${p.day}.${p.month} ${p.hour}:${p.minute}${seconds ? ":" + p.second : ""} ${p.offsetMin === 120 ? "CEST" : "CET"}`;
}

// "17:30 CET"
export function fmtTime(t, { seconds = false } = {}) {
  const p = amsParts(t);
  if (!p) return "—";
  return `${p.hour}:${p.minute}${seconds ? ":" + p.second : ""} ${p.offsetMin === 120 ? "CEST" : "CET"}`;
}

// "2026-12-12 17:30 CET" (with the year, for candle close diagnostics)
export function fmtFull(t) {
  const p = amsParts(t);
  if (!p) return "—";
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.offsetMin === 120 ? "CEST" : "CET"}`;
}
