// Older daily bars of the minute archive, only to warm up the chart's moving averages. Read only.
import {lstat} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {locate} from '../../tools/db1_locate.mjs';

// [[high, low, close], ...] newest first, for sessions before `before` that were known at `asOf`.
// null when the archive has no such history. The chart then starts its averages later.
export async function olderBars(watchRoot,ticker,before,asOf,limit=300) {
  if(!watchRoot || !before || !Number.isFinite(Date.parse(asOf))) return null;
  let db;
  try {
    const file=join(locate(join(dirname(watchRoot),'prism-minute-archive','market')),'mi.sqlite3');
    if(!(await lstat(file)).isFile()) return null;
    db=new DatabaseSync(file,{readOnly:true});
    // Same revision rule as the visible bars: the last receipt known at asOf counts.
    const rows=db.prepare(`WITH versions AS (
      SELECT b.start,b.ohlcv,b.confirmed,
        row_number() OVER(PARTITION BY b.end ORDER BY b.available DESC,r.seen DESC,b.rowid DESC) AS n
      FROM db1_bars b JOIN db1_raw r USING(id) WHERE b.symbol=? AND b.interval='1d' AND b.origin='receipt' AND b.basis='unadjusted'
      AND b.start<? AND b.written<=? AND b.available<=?)
      SELECT ohlcv FROM versions WHERE n=1 AND confirmed=1 ORDER BY start DESC LIMIT ?`)
      .all(ticker,before+'T00:00:00.000000+00:00',asOf,asOf,limit);
    const bars=[];
    for(const row of rows) {
      const {high,low,close}=JSON.parse(row.ohlcv), bar=[high,low,close].map(Number);
      // A move beyond the daily limit means a split or a rights issue: older prices are on another scale.
      const ratio=bars.length?bars.at(-1)[2]/bar[2]:1;
      if(!bar.every(n=>Number.isFinite(n)&&n>0) || ratio<0.68 || ratio>1.32) break;
      bars.push(bar);
    }
    return bars.length?bars:null;
  } catch { return null; }
  finally { db?.close(); }
}
