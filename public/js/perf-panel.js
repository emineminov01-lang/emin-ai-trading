// EMIN AI TRADING — performance panel: gross / net R, commission and slippage apart, win rate, profit factor,
// max drawdown, per market / timeframe / direction, research-filter "what if" groups and Gemini verdicts.
// Display only: it reads `perf` from /api/futures. Nothing is filtered, sent or changed. The admin-only test reports
// stay on their own page (they are never referenced from the member dashboard).
import { VISION_LABEL, VISION_VERDICTS } from "./risk-filters.js";

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const r2 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : (x > 0 ? "+" : "") + x.toFixed(2) + "R");
const cls = (x) => (!Number.isFinite(x) ? "" : x > 0 ? "green" : x < 0 ? "red" : "");
const pc = (x) => (x === null || x === undefined ? "—" : "%" + Math.round(x * 100));
const pf = (x) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : x.toFixed(2));
const neg = (x) => (Number.isFinite(x) && x > 0 ? "−" + x.toFixed(2) + "R" : "0,00R");

const HEAD = `<tr><th></th><th class="num">Kapanan</th><th class="num">Brüt R</th><th class="num">Komisyon</th><th class="num">Kayma</th><th class="num">Net R</th><th class="num">Net kazanma</th><th class="num">PF (net)</th><th class="num">Maks. düşüş (net)</th><th class="num">Gerçekçi maliyetle net R</th></tr>`;
const row = (name, x) =>
  !x || !x.closed
    ? ""
    : `<tr><td>${name}${x.sample ? ` <small class="warn">${x.sample === "YORUMLANMAZ" ? "yorumlanmaz" : "örnek az"}</small>` : ""}</td><td class="num">${x.closed}</td><td class="num ${cls(x.grossR)}">${r2(x.grossR)}</td><td class="num red">${neg(x.feeR)}</td><td class="num red">${neg(x.slipR)}</td><td class="num ${cls(x.netR)}"><b>${r2(x.netR)}</b></td><td class="num">${pc(x.winRateNet)}</td><td class="num">${pf(x.profitFactorNet)}</td><td class="num">${x.maxDDNetR ? "−" + x.maxDDNetR.toFixed(2) + "R" : "0R"}</td><td class="num ${cls(x.realistic?.netR)}">${r2(x.realistic?.netR)}</td></tr>`;
const table = (rows) => `<div class="scroll"><table class="compact"><thead>${HEAD}</thead><tbody>${rows.join("")}</tbody></table></div>`;

export function renderPerf(p, title = (s) => s) {
  if (!p?.overall?.closed) return '<span class="muted">Henüz kapanmış sinyal yok.</span>';
  const o = p.overall;
  const main = [row("<b>Genel</b>", o), row("15 dakika", p.byTf["15m"]), row("1 saat", p.byTf["1h"]), row("LONG", p.byDir.LONG), row("SHORT", p.byDir.SHORT)];
  for (const k of ["LONG-15m", "LONG-1h", "SHORT-15m", "SHORT-1h"]) main.push(row(k.replace("-", " · "), p.byDirTf[k]));
  const markets = [];
  for (const s of Object.keys(p.bySymbol)) {
    markets.push(row(`<b>${esc(title(s))}</b>`, p.bySymbol[s]));
    for (const tf of ["15m", "1h"]) markets.push(row(`&nbsp;&nbsp;${esc(s)} · ${tf}`, p.bySymbolTf[`${s}-${tf}`]));
  }
  const f = p.filters;
  const frow = (name, desc, x) => `<tr><td><b>${name}</b><br><small>${desc}</small></td><td class="num">${x.pass.closed}</td><td class="num ${cls(x.pass.netR)}">${r2(x.pass.netR)}</td><td class="num">${pf(x.pass.profitFactorNet)}</td><td class="num">${x.fail.closed}</td><td class="num ${cls(x.fail.netR)}">${r2(x.fail.netR)}</td><td class="num">${r2(x.fail.costR ? -x.fail.costR : 0)}</td><td class="num">${x.unknown?.closed ?? 0}</td><td class="num ${cls(x.unknown?.netR)}">${r2(x.unknown?.netR)}</td></tr>`;
  const filters = `<div class="scroll"><table class="compact"><thead><tr><th>Filtre (yalnızca bilgi)</th><th class="num">Geçen</th><th class="num">Geçenlerin net R</th><th class="num">PF</th><th class="num">Elenen</th><th class="num">Elenen net R</th><th class="num">Elenen grubun toplam maliyeti</th><th class="num">Bilinmeyen</th><th class="num">Bilinmeyen net R</th></tr></thead><tbody>
${frow("SESSION_OK", "TradFi: sinyal mumu ve giriş dayanak piyasanın normal seansında (yaz saati dahil)", f.SESSION_OK)}
${frow("COST_OK", `gidiş-dönüş komisyon + kayma ≤ ${f.COST_OK.maxCostR}R (net TP1 R/R ile aynı eşik)`, f.COST_OK)}
${frow("TREND_15M", `15m sinyali: kapanmış 1h trendiyle uyumlu / ters / bilinmiyor${f.TREND_15M.approx ? ` · YAKLAŞIK: ${f.TREND_15M.approx} arşiv kaydı, eski againstTrend alanından (ters → elenen, ters değil → bilinmeyen)` : ""}`, f.TREND_15M)}
${frow("Üçü birlikte", "SESSION_OK + COST_OK + (15m için) TREND; bilinmeyen trend geçer sayılmaz", f.ALL)}
</tbody></table></div>`;
  const vision = `<div class="scroll"><table class="compact"><thead><tr><th>Gemini Görsel AI (aynı kapanmış mum)</th><th class="num">Kapanan</th><th class="num">Brüt R</th><th class="num">Net R</th><th class="num">Net kazanma</th></tr></thead><tbody>${VISION_VERDICTS.map((v) => {
    const x = p.vision[v];
    return x?.closed ? `<tr><td>${esc(VISION_LABEL[v])}</td><td class="num">${x.closed}</td><td class="num ${cls(x.grossR)}">${r2(x.grossR)}</td><td class="num ${cls(x.netR)}">${r2(x.netR)}</td><td class="num">${pc(x.winRateNet)}</td></tr>` : "";
  }).join("")}</tbody></table></div>`;
  return `<div class="note">Brüt R = hedef ve stoplardan gelen sonuç. Net R = brüt − komisyon (%0,05 × 2) − kayma (%0,02 × 2), canlı motorun resmî maliyeti. "Gerçekçi maliyetle" sütunu girişi ve gerçek çıkış fiyatını kullanır; TradFi'de dayanak piyasa kapalıyken kaymayı %0,10 sayar (varsayım). Fonlama canlı kayıtlarda yok (18.12 denetiminde 133 işlemde +0,11R). PF = net kazançlar / net kayıplar. Düşüş kapanış sırasına göre, R cinsinden.</div>
${table(main)}
<div class="note"><b>Piyasa ve zaman dilimi</b></div>${table(markets)}
<div class="note"><b>Araştırma filtreleri — "uygulansaydı" görünümü.</b> Canlı motor bu filtreleri UYGULAMAZ; sinyaller ve Telegram değişmedi. Eşikler aynı dönemin denetiminden çıktığı için bu tablo kanıt değildir; karar için 15m-A tarihsel testi ve gölge test gerekir.</div>${filters}
<div class="note"><b>Gemini Görsel AI uyumu.</b> Görsel AI yumuşak kontroldür: tek başına sinyal üretmez ve sinyali engellemez. Sonuçlar her sinyalin kontrol listesinde saklanır.</div>${vision}`;
}
