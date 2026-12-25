// Read-only view of the filings and quarterly results written by tools/company_filings.py.
import {lstat} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const APP=0x50434f4d;
const reports={'11013':1,'11012':2,'11014':3,'11011':4};
const names={'매출액':'revenue','영업이익':'operating','영업이익(손실)':'operating','당기순이익(손실)':'net'};
const day=v=>typeof v==='string' && /^\d{4}-\d\d-\d\d$/.test(v) && new Date(v).toJSON()?.startsWith(v);
const minus=(a,b)=>Number.isSafeInteger(a) && Number.isSafeInteger(b)?a-b:null;

// The title rules of study N1225-18: company news, the titles that only look like it, and news of a bad nature.
// badOwn counts only for the company itself, not for its subsidiary. Titles are compared without spaces.
const RULES={news:[/영업\(잠정\)실적|^매출액또는손익구조/,
  /영업실적등에대한전망|^장래사업ㆍ경영계획|^수시공시의무관련사항|^기업가치제고계획\(/,
  /^단일판매ㆍ공급계약(체결|해지)|^거래처와의거래중단/,
  /(유상증자|무상증자|유무상증자|감자|전환사채권?발행|교환사채권?발행|신주인수권부사채권?발행|주식분할|주식병합)결정/,
  /자기주식(취득|처분)결정|자기주식취득신탁계약체결결정|^주식소각결정/,
  /^신규시설투자|(타법인주식및출자증권|유형자산|비유동자산|영업|중요한자산)(취득|처분|양수|양도|양수도)결정|회사(합병|분할|분할합병)결정|주식교환ㆍ이전결정|^주권관련사채권의취득결정|^투자판단관련|^자원개발/,
  /소송등의|횡령ㆍ배임|벌금등의부과|회계처리기준위반|재해발생|^생산(중단|재개)|영업정지|파생상품거래손실|^불성실공시법인지정|부도발생|회생절차|관리절차|자본잠식|^해산사유|매매거래정지|관리종목|상장폐지|실질심사/,
  /^풍문또는보도|^조회공시요구\((풍문또는보도|현저한시황변동)\)/,
  /^최대주주변경|최대주주변경을?수반|^기타경영사항/],
  notNews:/배당|기준일|정관변경|상장폐지(결정)?\)$|시황변동\)$|중요공시대상없음|주식의병합|NXT|SPAC|감자주권|무상증자\)$|우선주|명목회사/,
  bad:/소송등의|횡령ㆍ배임|벌금등의부과|회계처리기준위반|재해발생|^생산중단|영업정지|파생상품거래손실|^불성실공시법인지정|부도발생|회생절차|관리절차|자본잠식|관리종목|상장폐지|실질심사|매매거래정지.*(투자자보호|풍문|불성실)|공급계약해지|^거래처와의거래중단/,
  badOwn:/(유상증자|유무상증자|감자|전환사채권?발행|교환사채권?발행|신주인수권부사채권?발행)결정/,
  subsidiary:/\((?:자회사의|종속회사의)\s*주요경영사항\)/g};

// 'news', 'bad' or 'routine'. Corrected filings start with a mark such as [기재정정] and are routine.
export function filingKind(title) {
  const text=title.trim(), name=text.replace(RULES.subsidiary,''), own=name===text, t=name.replace(/\s/g,'');
  if(text.startsWith('[') || RULES.notNews.test(t) || !RULES.news.some(rule=>rule.test(t))) return 'routine';
  return RULES.bad.test(t) || own && RULES.badOwn.test(t)?'bad':'news';
}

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

// The filings dated from the last trading day on, for the decision page. Null when that day or the store is unknown.
export async function recentFilings(watchRoot,ticker,since,now=Date.now()) {
  const all=since?await companyFilings(watchRoot,ticker,now):null;
  return all && {since,checked:all.checked,rows:all.filings.filter(r=>r.date>=since).slice(0,10).map(r=>({...r,kind:filingKind(r.title)}))};
}
