// Read-only view of the row per symbol and trading day written by tools/symbol_days.py.
// The store has no account, order or live fill, so every reader gets the same answer.
import {readFileSync} from 'node:fs';
import {lstat} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setting} from '../../tools/db1_locate.mjs';
import {registry} from './watch-summary.mjs';

const APP=0x50534459, MOST=250;
const parts=['price','flow','kospi','us','filings','news','plan','paper'];

function project({day,revision,body,sources,as_of}) {
  const row=JSON.parse(body), known=Object.fromEntries(parts.map(part=>[part,row[part]??null]));
  if(known.filings) known.filings.titles=known.filings.titles.map(({receipt,title})=>({title,
    link:/^\d{14}$/.test(receipt)?'https://dart.fss.or.kr/dsaf001/main.do?rcpNo='+receipt:null}));
  return {date:day,...known,missing:row.missing,sources:JSON.parse(sources),revision,asOf:as_of};
}

// {ticker,name,days:[…newest last],missing:[…],sealed:[…],checked}. `missing` at the top names the parts that no
// returned day knows, or 'days' when nothing has been collected yet. Days of a `sealed` period have no row.
export async function symbolDays(watchRoot,query,now=Date.now()) {
  const ticker=query.get('ticker'), limit=query.get('limit')??'60';
  if(!/^\d{6}$/.test(ticker??'') || !/^[1-9]\d{0,2}$/.test(limit) || +limit>MOST ||
      query.size!==(query.has('limit')?2:1)) return {status:400,body:{state:'invalid'}};
  const item=(await registry(watchRoot)).find(entry=>entry.ticker===ticker);
  if(!item) return {status:404,body:{state:'unregistered'}};
  const found=setting(join(watchRoot,'symbols.json'));
  const sealed=found?JSON.parse(readFileSync(join(found.base,'prism-agent-db1/registry.json'),'utf8')).symbols[ticker].sealed:[];
  const result={...item,days:[],missing:['days'],sealed,checked:null};
  const file=join(dirname(watchRoot),'prism-agent-db1/stores/summary/summary.sqlite3');
  try { if(!(await lstat(file)).isFile()) throw Error('INVALID_STORE'); }
  catch(error) { if(error.code==='ENOENT') return {status:200,body:result}; throw error; }
  const db=new DatabaseSync(file,{readOnly:true,timeout:1000});
  try {
    if(db.prepare('PRAGMA application_id').get().application_id!==APP) throw Error('INVALID_STORE');
    const today=new Date(now+32400000).toISOString().slice(0,10);
    result.days=db.prepare(`SELECT day,revision,body,sources,as_of FROM latest WHERE symbol=? AND day<=?
      AND NOT EXISTS (SELECT 1 FROM json_each(?) p WHERE day BETWEEN p.value->>0 AND p.value->>1)
      ORDER BY day DESC LIMIT ?`).all(ticker,today,JSON.stringify(sealed),+limit).reverse().map(project);
    if(result.days.length) result.missing=parts.filter(part=>result.days.every(row=>row[part]===null));
    result.checked=db.prepare('SELECT max(at) AS at FROM runs').get().at;
  } finally { db.close(); }
  return {status:200,body:result};
}
