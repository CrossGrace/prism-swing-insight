// Read-only view of the filings and quarterly results written by tools/company_filings.py.
import {lstat} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const APP=0x50434f4d;
const reports={'11013':1,'11012':2,'11014':3,'11011':4};
const names={'매출액':'revenue','영업이익':'operating','영업이익(손실)':'operating','당기순이익(손실)':'net'};
const day=v=>typeof v==='string' && /^\d{4}-\d\d-\d\d$/.test(v) && new Date(v).toJSON()?.startsWith(v);
const minus=(a,b)=>Number.isSafeInteger(a) && Number.isSafeInteger(b)?a-b:null;

// One row per quarter, newest first. A yearly report has no fourth quarter of its own:
// it is the year minus the first nine months, and unknown when either side is missing.
export function quarters(rows,limit=8) {
  const periods=new Map();
  for(const r of rows) {
    const quarter=reports[r.report], field=names[r.account];
    if(!quarter || !field || r.statement!=='IS') continue;
    const key=r.year*10+quarter, period=periods.get(key)??{receipt:'',scopes:{}};
    if(r.receipt<period.receipt) continue;            // A corrected report replaces the older one.
    if(r.receipt>period.receipt) Object.assign(period,{receipt:r.receipt,filed:r.filed,scopes:{}});
    ((period.scopes[r.scope]??={})[field]??=r);
    periods.set(key,period);
  }
  const result=[];
  for(const [key,p] of [...periods].sort((a,b)=>b[0]-a[0])) {
    const scope=p.scopes.CFS?'CFS':'OFS', quarter=key%10, row={year:Math.floor(key/10),quarter,scope,filed:p.filed};
    const nine=periods.get(key-1)?.scopes[scope];
    for(const field of ['revenue','operating','net']) {
      const v=p.scopes[scope]?.[field];
      row[field]=v?.currency!=='KRW'?null:quarter<4?v.amount:minus(v.amount,nine?.[field]?.total);
      row[field+'Before']=v?.currency!=='KRW'?null:quarter<4?v.before:minus(v.before,nine?.[field]?.before_total);
    }
    result.push(row);
  }
  return result.slice(0,limit);
}

// null: not collected yet or not readable. The other company material stays visible.
export async function companyFilings(watchRoot,ticker,now=Date.now()) {
  if(!watchRoot) return null;
  let db;
  try {
    const file=join(dirname(watchRoot),'prism-agent-db1/stores/company/company.sqlite3');
    if(!(await lstat(file)).isFile()) return null;
    db=new DatabaseSync(file,{readOnly:true});
    if(db.prepare('PRAGMA application_id').get().application_id!==APP) return null;
    const run=db.prepare("SELECT max(at) AS at FROM runs WHERE symbol=? AND result='OK'").get(ticker);
    if(!(Date.parse(run?.at)<=now)) return null;
    const today=new Date(now+32400000).toISOString().slice(0,10);
    // Ownership reports of managers and large holders would push everything else off the list. They stay stored.
    const filings=db.prepare(`SELECT receipt,title,filer,filed FROM filings WHERE symbol=? AND filed<=?
      AND title NOT LIKE '%소유상황보고서%' AND title NOT LIKE '%대량보유상황보고서%' AND title NOT LIKE '%소유주식변동신고서%'
      ORDER BY filed DESC,receipt DESC LIMIT 20`)
      .all(ticker,today).filter(r=>/^\d{14}$/.test(r.receipt) && day(r.filed))
      .map(r=>({date:r.filed,title:r.title.slice(0,120),filer:r.filer.slice(0,60),
        link:'https://dart.fss.or.kr/dsaf001/main.do?rcpNo='+r.receipt}));
    const rows=db.prepare(`SELECT a.receipt,a.year,a.report,a.scope,a.statement,a.account,a.currency,a.amount,a.total,
      a.before,a.before_total,f.filed FROM accounts a JOIN filings f USING(receipt) WHERE a.symbol=? AND a.statement='IS' ORDER BY a.place`).all(ticker);
    return {checked:run.at,filings,quarters:quarters(rows)};
  } catch { return null; }
  finally { db?.close(); }
}
