// Build only complete UTC-aligned 4h candles from four consecutive closed 1h candles.
// A 4h candle is usable only after its fourth hourly candle has closed.
import { H } from "./spec.mjs";

const FOUR_H = 4 * H;
export function fourHourCandles(hourly) {
  const groups = new Map();
  for (const c of hourly) {
    const bucket = Math.floor(c.openTime / FOUR_H);
    let g = groups.get(bucket);
    if (!g) groups.set(bucket, g = { bucket, rows: [] });
    g.rows.push(c);
  }
  return [...groups.values()]
    .filter(g => {
      if (g.rows.length !== 4) return false;
      const rows = [...g.rows].sort((a,b) => a.openTime-b.openTime);
      const start = g.bucket * FOUR_H;
      return rows.every((c,i) => c.openTime === start + i*H);
    })
    .sort((a,b) => a.bucket-b.bucket)
    .map(g => {
      const rows=[...g.rows].sort((a,b)=>a.openTime-b.openTime);
      return {
        bucket:g.bucket, openTime:rows[0].openTime, closeTime:rows[3].closeTime,
        open:rows[0].open, high:Math.max(...rows.map(x=>x.high)),
        low:Math.min(...rows.map(x=>x.low)), close:rows[3].close,
      };
    });
}

// Last fully closed 4h candle at decisionTime; compare with seven 4h bars ago,
// or compare the last close with the SMA of the last six completed 4h closes.
export function trend4hAt(bars, decisionTime, variant) {
  let lo=0, hi=bars.length-1, j=-1;
  while(lo<=hi) {
    const m=(lo+hi)>>1;
    if(bars[m].closeTime < decisionTime) { j=m; lo=m+1; }
    else hi=m-1;
  }
  if(j<7) return null;
  if(bars[j].bucket-bars[j-7].bucket!==7) return null;
  const last=bars[j].close;
  if(variant==="T1") {
    const ref=bars[j-7].close;
    return last>ref?"UP":last<ref?"DOWN":"NEUTRAL";
  }
  if(variant==="T2") {
    let sum=0;
    for(let i=j-5;i<=j;i++) sum+=bars[i].close;
    const avg=sum/6;
    return last>avg?"UP":last<avg?"DOWN":"NEUTRAL";
  }
  throw new Error(`unknown 4h trend variant ${variant}`);
}
