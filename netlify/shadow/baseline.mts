// EMIN AI TRADING — Shadow engine: comparison baseline = the LIVE 1h futures engine, READ ONLY.
// Reads the live futures document once per report (Blobs `get` only) and computes its statistics with the live
// engine's own pure statistics (public/js/futures.js). Nothing is written, nothing in the live engine is changed.
// The live engine's rules stay exactly as they are (0.5 ATR buffer, 1–3 ATR stop, TP1–TP3 with thirds, breakeven
// after TP1, stop at TP1 after TP2, 24 h validity, fee + slippage on the entry price twice, no funding).
import { getStore } from "@netlify/blobs";
import { VALIDITY_MS, netStats } from "../../public/js/futures.js";
import { SPEC } from "./spec.mts";

export const LIVE_STORE = "emin-ai-trading";
export const LIVE_KEY = "futures/signals";

type Reader = () => Promise<any>;
let readerOverride: Reader | null = null;
// Tests only: replaces the read-only Blobs lookup.
export function setBaselineReader(fn: Reader | null) {
  readerOverride = fn;
}

// The only Blobs access of the shadow engine: a single read.
const readLive: Reader = async () => getStore({ name: LIVE_STORE, consistency: "eventual" }).get(LIVE_KEY, { type: "json" });

export const LIVE_RULES = {
  engine: "Mevcut canlı 1h motoru (değiştirilmedi, yalnızca okunur)",
  stop: "15 mum salınımı ± 0,5 ATR, 1–3 ATR",
  targets: "TP1 = 1R, TP2 = 2R, TP3 = 3R; her birinde 1/3",
  stopMoves: "TP1 sonrası girişe, TP2 sonrası TP1'e",
  validity: `${VALIDITY_MS["1h"] / 3600_000} saat`,
  entry: "sinyal anındaki vadeli son fiyat",
  costs: "taraf başına %0,05 komisyon + %0,02 kayma, giriş fiyatı üzerinden",
  funding: "dahil değil",
};

const pick = (st: any) =>
  st && {
    closed: st.closed,
    open: st.open,
    wins: st.wins,
    losses: st.losses,
    winRate: st.winRate,
    avgR: st.avgR,
    avgNetR: st.avgNetR,
    sumNetR: st.sumNetR,
    exits: st.exits,
  };

export async function liveBaseline(since: number | null) {
  const doc = (await (readerOverride ?? readLive)()) ?? {};
  const records = Array.isArray(doc.records) ? doc.records : [];
  const ledger = Array.isArray(doc.ledger) ? doc.ledger : [];
  const ids = new Set(records.map((r: any) => r.id));
  const all = [...ledger.filter((r: any) => !ids.has(r.id)), ...records].filter((r: any) => r.tf === "1h" && SPEC.symbols.includes(r.symbol));
  const window = since === null ? [] : all.filter((r: any) => Number(r.time) >= since);
  const dir = (list: any[], d: string) => pick(netStats(list.filter((r) => r.dir === d)));
  return {
    rules: LIVE_RULES,
    trackingSince: doc.trackingSince ?? null,
    all: { ...pick(netStats(all)), LONG: dir(all, "LONG"), SHORT: dir(all, "SHORT") },
    sinceShadow: since === null ? null : { since, ...pick(netStats(window)), LONG: dir(window, "LONG"), SHORT: dir(window, "SHORT") },
  };
}
