// Read the same local reference store as DB1. No collector, network or writes.
import {DatabaseSync} from 'node:sqlite';
import {readFile,lstat} from 'node:fs/promises';
import {join} from 'node:path';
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
