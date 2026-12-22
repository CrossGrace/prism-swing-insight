// Match swing_index_cache.py. Only closed sessions received by the requested cutoff are visible.
import {lstat, readFile} from 'node:fs/promises';
import {isAbsolute, join} from 'node:path';

const seriesKeys = ['SP500','NASDAQCOM','VIXCLS'];
const ny = new Intl.DateTimeFormat('en-CA', {timeZone:'America/New_York', hourCycle:'h23',
  year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
const shape = (obj,keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).length===keys.length && keys.every(k=>Object.hasOwn(obj,k));
const stamp = v => typeof v==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(v)
  && new Date(v).toJSON()===v.slice(0,-1)+'.000Z';
function valid(row,id,checkedAt) {
  if(!shape(row,['date','value','source','received']) || !stamp(row.received) || row.received>checkedAt ||
     !Number.isFinite(row.value) || row.value<=0 ||
     !(row.source==='KIS'||row.source==='FRED'||(id==='VIXCLS'&&row.source==='CBOE')))return false;
  const day = new Date(row.date);
  if(typeof row.date!=='string'||day.toJSON()!==row.date+'T00:00:00.000Z'||[0,6].includes(day.getUTCDay()))return false;
  const t = Object.fromEntries(ny.formatToParts(new Date(row.received)).map(p=>[p.type,p.value]));
  return t.year+'-'+t.month+'-'+t.day+'T'+t.hour+':'+t.minute>=row.date+'T16:15';
}

export async function readIndexCloses(displayRoot,asOf) {
  try {
    if(!isAbsolute(displayRoot)||!(await lstat(displayRoot)).isDirectory()||
       typeof asOf!=='string'||!/(?:Z|[+-]\d\d:\d\d)$/.test(asOf)||!Number.isFinite(Date.parse(asOf)))return null;
    const file=join(displayRoot,'index-closes.json'), st=await lstat(file);
    if(!st.isFile()||st.size>262144)return null;
    const data=JSON.parse(await readFile(file,'utf8'));
    if(!shape(data,['version','checkedAt','series'])||data.version!==1||!stamp(data.checkedAt)||
       Date.parse(data.checkedAt)>Date.parse(asOf)||!shape(data.series,seriesKeys))return null;
    for(const [id,entry] of Object.entries(data.series)) {
      if(!shape(entry,['rows','error'])||![null,'unavailable'].includes(entry.error))return null;
      const rows=entry.rows;
      if(!Array.isArray(rows)||rows.length>120||(!rows.length&&!entry.error)||
         !rows.every((row,i)=>valid(row,id,data.checkedAt)&&(!i||row.date<rows[i-1].date)))return null;
    }
    return data;
  } catch { return null; }
}
