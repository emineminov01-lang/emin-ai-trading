// Standalone 4h + daily trend study. Local only; no network, DB, Blobs, Telegram or orders.
import { writeFileSync, mkdirSync } from "node:fs";
import { loadAll, loadMinutes } from "./data.mjs";
import { dailyCandles } from "./daily-trend.mjs";
import { fourHourCandles } from "./four-hour-trend.mjs";
import { signalCandidates } from "./signals.mjs";
import { simulate, assertRiskLimits, withNet } from "./simulate.mjs";
import { summarize, inPeriod, compareMonthly, holm } from "./metrics.mjs";
import { SPEC, SPEC_HASH } from "./spec.mjs";

const data=loadAll();
const btcDays=dailyCandles(data.find(d=>d.symbol==="BTC").candles);
const fourHourBySymbol=Object.fromEntries(data.map(d=>[d.symbol,fourHourCandles(d.candles)]));
const minutes=loadMinutes();
const markIdx=Object.fromEntries(data.map(d=>[d.symbol,new Map(d.marks.map((m,i)=>[m.openTime,i]))]));
const missing=new Set();
const ctx={btcDays,minutes,markIdx,fourHourBySymbol,missing};
const variants=[
 {id:"A",system:"A"},
 {id:"D4-T1",system:"D",fourHour:"T1"},
 {id:"D4-T2",system:"D",fourHour:"T2"},
 {id:"D4-T1-D1-T1",system:"D",fourHour:"T1",daily:"T1"},
 {id:"D4-T2-D1-T1",system:"D",fourHour:"T2",daily:"T1"},
];
const signals=Object.fromEntries(data.map(d=>[d.symbol,signalCandidates(d).signals]));
const trades={M1:{},CONS:{}}, metrics={M1:{},CONS:{}};
for(const mode of ["M1","CONS"]){
 for(const v of variants){
  const all=[];
  for(const d of data){
   const r=simulate(d,signals[d.symbol],v,mode,ctx);
   all.push(...r.trades.map(withNet));
   const positions=r.trades.map(t=>({symbol:t.symbol,entryTime:t.entryTime,exitTime:t.exitTime}));
   if(r.openEntryTime!=null) positions.push({symbol:d.symbol,entryTime:r.openEntryTime,exitTime:null});
   assertRiskLimits(positions,v.id);
  }
  trades[mode][v.id]=all;
  if(mode==="M1" && missing.size) {
   const missingList=[...missing].map(key=>{
    const [symbol,hourOpen]=key.split(":");
    return [symbol,Number(hourOpen)];
   });
   mkdirSync(new URL("./results/",import.meta.url),{recursive:true});
   writeFileSync(new URL("./results/missing-minutes.json",import.meta.url),JSON.stringify(missingList,null,2));
   throw new Error("Eksik 1m doğrulama verisi: "+missing.size+" saat. Liste results/missing-minutes.json dosyasına yazıldı; önce eksik 1m mumları tamamla.");
  }
  metrics[mode][v.id]={
   full:summarize(all),train:summarize(inPeriod(all,"train")),test:summarize(inPeriod(all,"test")),
   coins:Object.fromEntries(data.map(d=>[d.symbol,summarize(inPeriod(all.filter(t=>t.symbol===d.symbol),"test"))])),
  };
 }
}
for(const mode of ["M1","CONS"]) {
 for(const v of variants) {
  // A is unchanged control; every candidate uses identical 1h entries and exits.
  if(v.id==="A") continue;
 }
}
const hypotheses=variants.slice(1).map(v=>v.id);
const p= hypotheses.map(id=>compareMonthly(trades.M1[id],trades.M1.A,"test").p);
const adjusted=holm(p);
const stats=Object.fromEntries(hypotheses.map((id,i)=>[id,{
 M1:compareMonthly(trades.M1[id],trades.M1.A,"test"),
 CONS:compareMonthly(trades.CONS[id],trades.CONS.A,"test"),
 holmP:adjusted[i],
}]));
const decisions={};
for(const id of hypotheses){
 decisions[id]={};
 for(const mode of ["M1","CONS"]){
  const x=metrics[mode][id].test, a=metrics[mode].A.test;
  const ci=stats[id][mode];
  const coins=Object.values(metrics[mode][id].coins).filter(s=>s.totalNetR>0).length;
  const trainCoins=data.filter(d=>summarize(inPeriod(trades[mode][id].filter(t=>t.symbol===d.symbol),"train")).totalNetR>0).length;
  decisions[id][mode]={
   min200:x.n>=SPEC.decision.minTrades,
   significant:ci.lo>0&&(mode!=="M1"||stats[id].holmP<0.05),
   positive2x:x.total2x>0,
   drawdownAtMostControl:x.maxDDR<=a.maxDDR,
   atLeast3CoinsPositive:coins>=3 && trainCoins>=3,
   positiveTrain:metrics[mode][id].train.totalNetR>0,
   positiveTest:x.totalNetR>0,
  };
 }
 decisions[id].passed=Object.values(decisions[id]).every(o=>Object.values(o).every(Boolean));
}
const summary={
 generatedAt:new Date().toISOString(),specHash:SPEC_HASH,
 study:"4h trend + closed daily BTC trend; M1 and conservative stop-first",
 data:Object.fromEntries(data.map(d=>[d.symbol,{candles:d.candles.length,from:d.candles[0].openTime,to:d.candles.at(-1).openTime,fundingEvents:d.funding.length}])),
 fourHourBars:Object.fromEntries(Object.entries(fourHourBySymbol).map(([s,b])=>[s,b.length])),
 variants:metrics,statistics:stats,decisions,
 missingMinuteHours:missing.size,
 safety:"local research only; no network, API keys, DB, Blobs, Telegram, live code or orders",
};
mkdirSync(new URL("./results-4h/",import.meta.url),{recursive:true});
writeFileSync(new URL("./results-4h/summary.json",import.meta.url),JSON.stringify(summary,null,2));
const rows=[];
for(const v of variants){
 const a=metrics.M1[v.id].test;
 rows.push("| "+v.id+" | "+a.n+" | "+(a.totalNetR>=0?"+":"")+a.totalNetR.toFixed(2)+"R | "+a.profitFactor.toFixed(2)+" | "+a.maxDDR.toFixed(2)+"R | "+a.total2x.toFixed(2)+"R |");
}
const md=[
 "# 4h + günlük BTC trend araştırması",
 "",
 "Üretildi: "+summary.generatedAt,
 "",
 "Bu rapor otomatik üretilir. Araştırma sonucu canlı strateji onayı değildir.",
 "",
 "## Bağımsız test — M1",
 "",
 "| Varyant | İşlem | Net R | PF | Maks. düşüş | 2x maliyet net R |",
 "|---|---:|---:|---:|---:|---:|",
 ...rows,
 "",
 "## Karar",
 "",
 ...hypotheses.map(id=>"- "+id+": "+(decisions[id].passed?"tüm koşullar geçti":"kanıtlanamadı; karar kapısının en az bir koşulu başarısız")),
 "",
 "## Güvenlik",
 "",
 summary.safety,
].join("\n");
writeFileSync(new URL("./results-4h/REPORT.md",import.meta.url),md);
console.log("4h study complete:",summary.generatedAt);
