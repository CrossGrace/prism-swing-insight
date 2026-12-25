// Read the same local reference store as DB1. No collector, network or writes.
import {readIndexCloses} from '../../tools/swing_index_cache.mjs';
import {DatabaseSync} from 'node:sqlite';
import {readFile,lstat} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {canonicalJson,sha256} from '../../tools/point_b_record_store.mjs';
import {seriesOptions} from '../../dashboard/swing/gui/mi-options.mjs';

const ids=Object.keys(seriesOptions).filter(k=>k.startsWith('FRED.'));
const day=s=>typeof s==='string' && /^\d{4}-\d\d-\d\d$/.test(s) && new Date(s).toJSON()?.startsWith(s);
const kst=t=>new Date(Date.parse(t)+32400000).toISOString().slice(0,10);

export async function db1Indicators(root,blocks,asOf) {
  const base=join(root,'local-feed'), folder=join(base,'reference'), file=join(folder,'mi.sqlite3');
  if(!(await lstat(base)).isDirectory() || !(await lstat(folder)).isDirectory() || !(await lstat(file)).isFile())
    throw Error('invalid reference');
  const db=new DatabaseSync(file,{readOnly:true});
  const series=Object.fromEntries(ids.map(k=>[k,new Map()]));
  const jobs=[];
  const cutoff=new Date(asOf).toISOString().replace('Z','000+00:00');
  function add(row,received,origin,report) {
    const entity='FRED.'+row.id, date=row.observationDate;
    if(!Object.hasOwn(series,entity) || !day(date) || date>kst(asOf) || !Number.isFinite(row.value) ||
       !['current','stale'].includes(row.status) || !['observed','late','reconstructed'].includes(origin) ||
       !Number.isFinite(Date.parse(received)) || Date.parse(received)>Date.parse(asOf)) return;
    const previous=series[entity].get(date);
    if(previous && Date.parse(previous.received)>=Date.parse(received)) return;
    series[entity].set(date,{date,received,origin,report,value:row.value,status:row.status});
  }
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    if(db.prepare('SELECT lane FROM config').get()?.lane!=='archive') throw Error('invalid lane');
    const rows=db.prepare(`SELECT day,origin,inserted,payload FROM series
      WHERE entity=? AND slot='1d' AND source='DAILY' AND quality IN ('complete','partial')
      AND captured<=available AND available<=? AND inserted<=? AND length(payload)<16384
      ORDER BY day DESC,available DESC,inserted DESC LIMIT 512`);
    for(const entity of ids) for(const r of rows.all(entity,cutoff,cutoff)) {
      const data=JSON.parse(r.payload);
      if(entity==='FRED.'+data.id && data.observationDate===r.day) add(data,r.inserted,r.origin,null);
    }
    const lookup=db.prepare(`SELECT vintage,captured FROM summary WHERE entity='GLOBAL' AND day=?
      AND source='WSL' AND slot='daily' AND quality IN ('complete','partial') AND origin=?
      AND inserted=? AND available=? AND captured<=available AND available<=? AND inserted<=?`);
    for(const b of blocks ?? []) {
      if(b.scope!=='GLOBAL' || !day(b.market_date)) continue;
      const match=lookup.get(b.market_date,b.origin,b.inserted_at,b.available_at,cutoff,cutoff);
      if(match) jobs.push({b,match});
    }
  } finally { db.close(); }
  // Match the saved job to the published summary revision, including its capture timestamp.
  for(const {b,match} of jobs) {
    try {
      const dir=join(base,'jobs'), path=join(dir,b.market_date+'-macro.json');
      if(!(await lstat(dir)).isDirectory()) continue;
      const stat=await lstat(path);
      if(!stat.isFile() || stat.size>1048576) continue;
      const raw=await readFile(path),job=JSON.parse(raw);
      if(job.report_date!==b.market_date || job.synthetic || Date.parse(job.captured_at)!==Date.parse(match.captured) ||
         (sha256(raw)!==match.vintage && sha256(canonicalJson(job))!==match.vintage) ||
         !Array.isArray(job.indicators) || job.indicators.length>ids.length) continue;
      for(const row of job.indicators) if(row.observationDate<b.market_date)
        add(row,b.inserted_at,b.origin,b.market_date);
    } catch { /* A missing or corrupt job has no authority to replace prior observations. */ }
  }
  return Object.fromEntries(ids.map(id=>[id,[...series[id].values()].sort((a,b)=>b.date.localeCompare(a.date)).slice(0,120)]));
}

const closes=new Set(['FRED.NASDAQCOM','FRED.SP500','FRED.VIXCLS']);
const ny=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',
  day:'2-digit',hour:'2-digit',hourCycle:'h23'});
// The latest weekday whose close can exist. A row dated later than this is not believed.
function priorClose(time) {
  const parts=Object.fromEntries(ny.formatToParts(new Date(time)).map(p=>[p.type,p.value]));
  const date=new Date(Date.UTC(+parts.year,+parts.month-1,+parts.day-(+parts.hour<16?1:0)));
  while([0,6].includes(date.getUTCDay()))date.setUTCDate(date.getUTCDate()-1);
  return date.toISOString().slice(0,10);
}
// Full-day closures of the New York exchange. Past the end of this list the screen only goes back to
// waiting for a close that never comes; no order reads it.
const usHolidays=new Set(['2026-12-25','2027-01-01','2027-01-18','2027-02-15','2027-03-26','2027-05-31',
  '2027-06-18','2027-07-05','2027-09-06','2027-11-25','2027-12-24']);
function expectedClose(time) {
  let day=priorClose(time);
  while(usHolidays.has(day))day=priorClose(day+'T12:00:00Z');
  return day;
}

const stamp=s=>typeof s==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(s)
  && new Date(s).toJSON()===s.slice(0,-1)+'.000Z';
async function history(root) {
  try {
    const file=join(root,'history.json');
    if(!isAbsolute(root)||!(await lstat(root)).isDirectory()) throw Error();
    const stat=await lstat(file);
    if(!stat.isFile()||stat.size>524288) throw Error();
    const data=JSON.parse(await readFile(file,'utf8'));
    if(data.version!==1||!stamp(data.checkedAt)||!data.series||typeof data.series!=='object'||
      Array.isArray(data.series)||data.synthetic) throw Error();
    return {checkedAt:data.checkedAt,series:data.series};
  } catch(error) { return {error:error.code==='ENOENT'?'missing':'invalid'}; }
}

function validEntry(item,checkedAt,close) {
  if(!item||item.synthetic||!Array.isArray(item.rows)||item.rows.length>401||
    ![null,'http','network','partial','invalid'].includes(item.error))return false;
  if(!item.rows.length)return item.received===null && item.error!==null;
  if(!stamp(item.received)||item.received>checkedAt)return false;
  const max=close?priorClose(item.received):kst(item.received);
  return item.rows.every((r,i)=>day(r?.date)&&!r.synthetic&&r.date<=max&&(!i||r.date<item.rows[i-1].date)&&
    Number.isFinite(r.value)&&(!close||r.value>0));
}

// The FRED.* keys identify the chart, not the provider of each observation.
function mergeCloses(id,byDate,entry,checkedAt,asOf,expected,fred) {
  const primary=id==='FRED.VIXCLS'?'CBOE':'KIS';
  const rank={CBOE:3,KIS:2,FRED:1};
  for(const [date,row] of byDate)byDate.set(date,{...row,source:'FRED',fallback:true});
  for(const {date,value,source,received} of entry.rows) {
    const old=byDate.get(date);
    if(old&&(rank[old.source]>rank[source]||
        old.source===source&&Date.parse(old.received)>=Date.parse(received)))continue;
    byDate.set(date,{date,value,received,source,fallback:source!==primary,
      origin:'display',report:null,status:'current'});
  }
  const rows=[...byDate.values()].sort((a,b)=>b.date.localeCompare(a.date)).slice(0,120);
  const first=rows[0],latest=first?.date??null,received=first?.received??null;
  const source=first?.source??null,fallback=first?.fallback??false;
  if(source==='FRED'&&fred?.received===received&&fred.checkedAt>checkedAt)checkedAt=fred.checkedAt;
  const delayed=Date.parse(asOf)-Date.parse(checkedAt)>10*3600000;
  const error=entry.error?'partial':null;
  const known=latest&&!error&&!delayed&&expectedClose(checkedAt)===expected;
  const awaiting=known?latest<expected:null;
  if(awaiting)first.status='stale';
  return {rows,status:{source,fallback,latest,received,checkedAt,error,delayed,expectedDate:expected,awaiting}};
}

// Only the watch chart consumes this projection. Neither DB1 nor its published summaries are changed.
export async function displayIndicators(root,blocks,asOf,displayRoot) {
  const indicators=await db1Indicators(root,blocks,asOf).catch(()=>null);
  return {indicators,...await displayHistory(displayRoot,asOf,indicators)};
}

// The health panel reads the same receipt and publication status without opening DB1.
export async function displayHistory(displayRoot,asOf=new Date().toISOString(),indicators) {
  if(!displayRoot||!Number.isFinite(Date.parse(asOf)))return {};
  const [cache,indices]=await Promise.all([history(displayRoot),readIndexCloses(displayRoot,asOf)]);
  const checkedAt=cache.checkedAt??null;
  const visible=!checkedAt||Date.parse(checkedAt)<=Date.parse(asOf);
  if(!visible&&!indices)return {};
  const delayed=checkedAt?Date.parse(asOf)-Date.parse(checkedAt)>10*3600000:null;
  const expected=expectedClose(asOf), indicatorStatus={}, merged={};
  for(const id of ids) {
    const close=closes.has(id), item=visible?cache.series?.[id]:null;
    const byDate=new Map((indicators?.[id]??[]).map(row=>[row.date,row]));
    const valid=validEntry(item,checkedAt,close);
    const latest=valid?item.rows[0]?.date??null:null;
    const received=valid?item.received:null;
    const error=valid?item.error:cache.error??(item?'invalid':'missing');
    // A failed/stale attempt is not evidence that the publisher is late.
    const known=close&&latest&&!error&&!delayed&&expectedClose(received)===expected;
    const awaiting=known?latest<expected:null;
    if(visible)indicatorStatus[id]={latest,received,checkedAt,error,delayed,expectedDate:close?expected:null,awaiting};
    if(valid)for(const {date,value} of item.rows) {
      const old=byDate.get(date);
      if(old&&Date.parse(old.received)>=Date.parse(received))continue;
      byDate.set(date,{date,value,received,report:null,origin:'display',status:awaiting&&date===latest?'stale':'current'});
    }
    if(close&&indices){
      const mergedClose=mergeCloses(id,byDate,indices.series[id.slice(5)],indices.checkedAt,asOf,expected,indicatorStatus[id]);
      indicatorStatus[id]=mergedClose.status;
      merged[id]=mergedClose.rows;
      continue;
    }
    merged[id]=[...byDate.values()].sort((a,b)=>b.date.localeCompare(a.date)).slice(0,120);
  }
  return {indicators:merged,indicatorStatus};
}
