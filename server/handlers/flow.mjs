// Read-only view of the investor flow store written by tools/swing_feed_flow.py.
// Estimates and published figures stay in separate lists and are never added together.
import {lstat} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {locate} from '../../tools/db1_locate.mjs';

const APP=0x50464c57;
const rounds={1:'09:30',2:'10:00',3:'11:20',4:'13:20',5:'14:30'};
const day=v=>typeof v==='string' && /^\d{4}-\d\d-\d\d$/.test(v) && new Date(v).toJSON()?.startsWith(v);
const qty=v=>Number.isSafeInteger(v)?v:null;

function load(file,ticker) {
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    if(db.prepare('PRAGMA application_id').get().application_id!==APP) throw Error('INVALID_FLOW_STORE');
    const read=(series,days)=>db.prepare(`SELECT series,business_date AS date,slot,observed_at AS seen,figures FROM latest
      WHERE symbol=? AND series=? AND business_date IN (SELECT DISTINCT business_date FROM observations
      WHERE symbol=? AND series=? ORDER BY business_date DESC LIMIT ?) ORDER BY business_date DESC,slot`)
      .all(ticker,series,ticker,series,days);
    return Object.fromEntries([['investor_estimate',1],['program_intraday',1],['program_live',1],
      ['investor_daily',20],['program_daily',20]].map(([series,days])=>[series,read(series,days)]));
  } finally { db.close(); }
}

// `rows` maps each series to its newest observations: {date, slot, seen, figures (JSON text)}.
export function projectFlow(rows,now=Date.now()) {
  const today=new Date(now+32400000).toISOString().slice(0,10);
  const parse=series=>(rows[series]??[]).flatMap(r=>{
    const at=Date.parse(r.seen);
    if(!day(r.date) || r.date>today || !(at<=now+5000) || typeof r.slot!=='string' ||
        !/(?:Z|[+-]\d\d:\d\d)$/.test(r.seen)) return [];
    if(series==='program_live' && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(r.slot)) return [];
    if(series==='program_intraday' && !/^(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(r.slot)) return [];
    let figures;
    try { figures=JSON.parse(r.figures); } catch { return []; }
    return figures && typeof figures==='object'?[{date:r.date,slot:r.slot,seen:new Date(at).toISOString(),figures}]:[];
  });
  const estimates=parse('investor_estimate').filter(r=>Object.hasOwn(rounds,r.slot))
    .map(r=>({date:r.date,time:rounds[r.slot],seen:r.seen,foreign:qty(r.figures.foreignQty),institution:r.slot==='1'?null:qty(r.figures.institutionQty)}));
  const live=[...parse('program_intraday'),...parse('program_live')].map(r=>({date:r.date,
    time:r.slot.replace(/^(\d\d):?(\d\d).*/,'$1:$2'),seen:r.seen,net:qty(r.figures.netQty)}))
    .sort((a,b)=>(b.date+b.time).localeCompare(a.date+a.time) || b.seen.localeCompare(a.seen))[0]??null;
  const daily=new Map();
  const put=(r,values)=>{
    const row=daily.get(r.date)??{date:r.date,foreign:null,institution:null,program:null,seen:r.seen};
    daily.set(r.date,Object.assign(row,values,{seen:r.seen>row.seen?r.seen:row.seen}));
  };
  for(const r of parse('investor_daily')) put(r,{foreign:qty(r.figures.foreignQty),institution:qty(r.figures.institutionQty)});
  for(const r of parse('program_daily')) put(r,{program:qty(r.figures.netQty)});
  return {today,estimates,program:live,daily:[...daily.values()].sort((a,b)=>b.date.localeCompare(a.date)).slice(0,20)};
}

export async function flowSnapshot(file,ticker,now=Date.now()) {
  if(!file) return {state:'unconfigured'};
  try {
    file=locate(file);
    if(!(await lstat(file)).isFile()) return {state:'invalid'};
    return {state:'ok',...projectFlow(load(file,ticker),now)};
  } catch(err) { return {state:err.code==='ENOENT'?'missing':'invalid'}; }
}
