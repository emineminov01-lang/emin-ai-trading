// KM3 research — writes results/REPORT.md (Turkish) from summary.json. Pure formatting, no new calculation of results.
import { writeFileSync } from "node:fs";
import { SPEC } from "./spec.mjs";

const n0 = (x) => (x == null || !Number.isFinite(x) ? "—" : Math.round(x).toLocaleString("tr-TR"));
const f = (x, d = 2) => (x == null ? "—" : x === Infinity ? "∞" : Number(x).toFixed(d).replace(".", ","));
const pct = (x, d = 1) => (x == null ? "—" : `%${(x * 100).toFixed(d).replace(".", ",")}`);
const sgn = (x, d = 2) => (x == null ? "—" : `${x > 0 ? "+" : ""}${f(x, d)}`);
const flag = (s) => (s.flag ? ` ⚠️ ${s.flag}` : "");
const date = (t) => new Date(t).toISOString().slice(0, 10);

const NAMES = {
  A: "A — mevcut EMIN AI 1h",
  A0: "A0 — kontrol listesi öncesi motor (tanı)",
  "B-T1": "B — BTC 7g trend (T1)",
  "B-T2": "B — BTC trend T2 (SMA7)",
  "B-T3": "B — BTC trend T3 (%1 nötr)",
};
const name = (id) => NAMES[id] ?? `C — ${id.slice(2)}`;

function row(id, s) {
  return `| ${name(id)} | ${n0(s.n)}${flag(s)} | ${pct(s.winRate)} | ${sgn(s.avgGrossR, 3)} | ${sgn(s.avgNetR, 3)} | ${f(s.profitFactor)} | ${sgn(s.totalNetR, 1)} | ${f(s.maxDDR, 1)} | ${sgn(s.totalNoFunding, 1)} | ${sgn(s.total2x, 1)} |`;
}
const HEAD = "| Sistem | İşlem | Kazanma | Ort. brüt R | Ort. net R | PF | Toplam net R | Maks. düşüş (R) | Fonlamasız net R | 2× maliyet net R |\n|---|---|---|---|---|---|---|---|---|---|";

export function writeReport(S, file) {
  const M = S.metrics.M1;
  const ids = S.keyIds;
  const L = [];
  L.push(`# KM3 V3 tarihsel araştırma — sonuçlar`);
  L.push("");
  L.push(`Üretildi: ${S.generatedAt} · kural özeti \`${S.specHash.slice(0, 12)}\` · kod özeti \`${S.codeHash}\``);
  L.push("");
  L.push(`Veri: Binance USDⓈ-M, ${date(S.data.BTC.from)} → ${date(S.data.BTC.to)} 23:00 UTC, coin başına ${n0(S.data.BTC.candles)} kapanmış 1h mum (sha256 doğrulandı), ${n0(S.btcDays)} kapanmış BTC günü. Belirsiz ${n0(S.minuteHours)} saat Binance 1m mumlarıyla çözüldü (eksik: ${S.missingMinutes}; 1m yüksek/düşük ile 1h mum farkı en fazla %${f(S.minuteCheck.maxHighLowDiffPct, 4)}).`);
  L.push("");
  L.push(`Eğitim: ${date(SPEC.periods.train.from)} → ${date(SPEC.periods.train.to - 1)} · Bağımsız test: ${date(SPEC.periods.test.from)} → ${date(S.data.BTC.to)} (giriş zamanına göre). Maliyet: taraf başına %0,05 komisyon + %0,02 kayma; fonlama gerçek oranlarla dahil. Belirsiz saatler için ana mod M1 (1m mumlar).`);
  L.push("");
  for (const p of ["full", "train", "test"]) {
    L.push(`## ${p === "full" ? "Tam dönem" : p === "train" ? "Eğitim dönemi" : "Bağımsız test dönemi"}`);
    L.push("");
    L.push(HEAD);
    for (const id of ids) L.push(row(id, M[id][p].all));
    L.push("");
  }
  L.push("## Coin bazında (bağımsız test / eğitim)");
  L.push("");
  L.push("| Sistem | Dönem | BTC | ETH | XRP | SOL |\n|---|---|---|---|---|---|");
  for (const id of ids)
    for (const p of ["train", "test"]) {
      const c = (s) => {
        const x = M[id][p].symbol[s];
        return x ? `${x.n} işlem · ${pct(x.winRate, 0)} · ${sgn(x.avgNetR, 3)} R · ${sgn(x.totalNetR, 1)} R${x.n < SPEC.decision.minTrades ? " ⚠️" : ""}` : "—";
      };
      L.push(`| ${name(id)} | ${p === "train" ? "eğitim" : "test"} | ${c("BTC")} | ${c("ETH")} | ${c("XRP")} | ${c("SOL")} |`);
    }
  L.push("");
  L.push("⚠️ = 200 işlemin altında (yetersiz örneklem). Hücre biçimi: işlem · kazanma oranı · ortalama net R · toplam net R.");
  L.push("");
  L.push("## Yıllara göre toplam net R (tam dönem)");
  L.push("");
  const years = Object.keys(M.A.full.year);
  L.push(`| Sistem | ${years.join(" | ")} |\n|---|${years.map(() => "---").join("|")}|`);
  for (const id of ids) L.push(`| ${name(id)} | ${years.map((y) => (M[id].full.year?.[y] ? `${sgn(M[id].full.year[y].totalNetR, 1)} (${M[id].full.year[y].n})` : "—")).join(" | ")} |`);
  L.push("");
  L.push("## LONG / SHORT (bağımsız test)");
  L.push("");
  L.push("| Sistem | LONG | SHORT |\n|---|---|---|");
  for (const id of ids) {
    const d = M[id].test.dir;
    const c = (k) => (d?.[k] ? `${d[k].n} · ${pct(d[k].winRate, 0)} · ${sgn(d[k].totalNetR, 1)} R` : "—");
    L.push(`| ${name(id)} | ${c("LONG")} | ${c("SHORT")} |`);
  }
  L.push("");
  L.push("## Aynı mumda hedef ve stop belirsizliği (bağımsız test, toplam net R)");
  L.push("");
  L.push("| Sistem | M1 (1m mumlar) | CONS (önce stop) | OPT (önce hedef, üst sınır) | Belirsiz saati olan işlem |\n|---|---|---|---|---|");
  for (const id of ids) {
    const a = (m) => S.metrics[m][id].test.all;
    L.push(`| ${name(id)} | ${sgn(a("M1").totalNetR, 1)} | ${sgn(a("CONS").totalNetR, 1)} | ${sgn(a("OPT").totalNetR, 1)} | ${a("M1").ambiguousTrades} / ${a("M1").n} |`);
  }
  L.push("");
  L.push("## İstatistiksel karşılaştırma (A'ya göre, aylık getiri farkı, %1 risk)");
  L.push("");
  L.push("| Varyant | Dönem | Mod | Ortalama aylık fark | %95 GA | p | Holm p (test, M1) |\n|---|---|---|---|---|---|---|");
  for (const [id, st] of Object.entries(S.stats))
    for (const mode of ["M1", "CONS"])
      for (const p of ["train", "test"]) {
        const v = st[mode][p].vsA;
        L.push(`| ${name(id)} | ${p === "train" ? "eğitim" : "test"} | ${mode} | ${sgn(v.mean, 2)} puan | ${sgn(v.lo, 2)} … ${sgn(v.hi, 2)} | ${f(v.p, 3)} | ${p === "test" && mode === "M1" ? f(st.holmP, 3) : ""} |`);
      }
  L.push("");
  L.push("## İşlem başına ortalama net R, %95 güven aralığı (aylık küme bootstrap, M1)");
  L.push("");
  L.push("| Sistem | Eğitim | Bağımsız test |\n|---|---|---|");
  const anyId = Object.keys(S.stats)[0];
  const ci = (x) => `${sgn(x.lo, 3)} … ${sgn(x.hi, 3)}`;
  L.push(`| ${name("A")} | ${ci(S.stats[anyId].M1.train.aAvgRCI)} | ${ci(S.stats[anyId].M1.test.aAvgRCI)} |`);
  for (const [id, st] of Object.entries(S.stats)) L.push(`| ${name(id)} | ${ci(st.M1.train.avgRCI)} | ${ci(st.M1.test.avgRCI)} |`);
  L.push("");
  L.push("## Filtrelerin elediği sinyaller (tam dönem, M1)");
  L.push("");
  L.push("| Sistem | Trende ters | Trend nötr | Trend hesaplanamadı | Geniş stop | Geniş ATR | Aynı yönde açık pozisyon |\n|---|---|---|---|---|---|---|");
  for (const id of ids) {
    const x = S.metrics.M1[id].filtered ?? {};
    L.push(`| ${name(id)} | ${x.TREND_AGAINST ?? 0} | ${x.TREND_NEUTRAL ?? 0} | ${x.TREND_NA ?? 0} | ${x.WIDE_STOP ?? 0} | ${x.WIDE_ATR ?? 0} | ${x.SAME_DIR ?? 0} |`);
  }
  L.push("");
  L.push("## Karar ölçütleri (bağımsız test)");
  L.push("");
  L.push("| Varyant | Mod | ≥200 işlem | Anlamlı fark | 2× maliyette kâr | Düşüş ≤ A | 3+ coin ve iki dönem pozitif | Sonuç |\n|---|---|---|---|---|---|---|---|");
  const ok = (b) => (b ? "✅" : "❌");
  for (const [id, d] of Object.entries(S.decision))
    for (const mode of ["M1", "CONS"]) {
      const x = d[mode];
      L.push(`| ${name(id)} | ${mode} | ${ok(x.trades)} | ${ok(x.significant)} | ${ok(x.cost2x)} | ${ok(x.drawdown)} | ${ok(x.consistent)} | ${mode === "M1" ? (d.better ? "**DAHA İYİ**" : "**kanıtlanamadı**") : ""} |`);
    }
  L.push("");
  L.push("## Tüm varyantlar (M1, eğitim → test)");
  L.push("");
  L.push("| Varyant | Eğitim işlem | Eğitim net R | Eğitim PF | Test işlem | Test net R | Test PF | Test 2× maliyet |\n|---|---|---|---|---|---|---|---|");
  const all = Object.entries(S.variantTable).sort((a, b) => b[1].train.total - a[1].train.total);
  for (const [id, v] of all) L.push(`| ${id}${id === S.selected.B || id === S.selected.C ? " ⭐" : ""} | ${v.train.n} | ${sgn(v.train.total, 1)} | ${f(v.train.pf)} | ${v.test.n} | ${sgn(v.test.total, 1)} | ${f(v.test.pf)} | ${sgn(v.test.total2x, 1)} |`);
  L.push("");
  L.push("⭐ = eğitimde seçilen (≥200 eğitim işlemi ve en yüksek eğitim net R). Sıralama eğitim sonucuna göredir.");
  L.push("");
  L.push("## Canlı kayıtlarla karşılaştırma (A0, tek tek oynatma)");
  L.push("");
  L.push("| Kayıt | Canlı giriş / stop | Araştırma giriş / stop | Canlı sonuç | Araştırma sonucu | Bugünkü kontrol listesi |\n|---|---|---|---|---|---|");
  for (const r of S.replay.records)
    L.push(`| ${r.id} | ${r.liveEntry} / ${r.liveSl} | ${r.research?.entry ?? "—"} / ${r.research?.sl ?? "—"} | ${r.liveStatus} ${sgn(r.liveR, 2)} R | ${r.alone ? `${r.alone.status} ${sgn(r.alone.r, 2)} R` : "veri sonunda açık"} | ${r.research?.qualifiedNow ? "geçer" : `elenir (${(r.research?.failedNow ?? []).join(", ")})`} |`);
  L.push("");
  writeFileSync(file, L.join("\n"));
}
