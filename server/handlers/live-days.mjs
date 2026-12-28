// The close reports of the last trading days: what the program did by itself, and how the real day differs from the
// paper book. tools/swing_daily.py writes them. Only the fields below leave the server, and a bad one is unknown.
import {lstat,readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';

const DAYS=30;
const count=v=>Number.isSafeInteger(v) && v>=0?v:null;
const number=v=>Number.isFinite(v)?v:null;
const minute=v=>Number.isInteger(v) && v>=0 && v<1440?v:null;
const text=v=>typeof v==='string' && v.length<=160 && !/https?:|\d{8,}/.test(v)?v:null;
const rows=(v,max)=>Array.isArray(v) && v.length<=max?v:[];
const side=v=>({planned:number(v?.planned),ordered:minute(v?.ordered),price:number(v?.price),minute:minute(v?.minute),
  share:number(v?.share),partial:v?.partial===true,note:text(v?.note)});

async function load(file,day) {
  const stat=await lstat(file);
  if(!stat.isFile() || stat.size>1_000_000 || stat.mode&0o077 || stat.uid!==process.getuid()) throw Error('INVALID_DAILY');
  const v=JSON.parse(await readFile(file,'utf8'));
  if(v?.date!==day) throw Error('INVALID_DAILY');
  return v;
}

function project(day,v) {
  const s=v.share, d=v.paperDiff;
  return {date:day,...(v.late===true?{late:true}:{}),
    share:s && {orders:count(s.orders),cancels:count(s.cancels),otherOrders:count(s.otherOrders),percent:count(s.percent),
      hand:rows(s.hand,50).map(h=>({time:text(h?.time),step:text(h?.step)})),restarts:count(s.restarts),lateStarts:count(s.lateStarts),
      summary:text(s.summary),unseen:rows(s.unseen,10).map(text)},
    diff:d && {state:text(d.state),attention:d.attention===true,summary:text(d.summary),opening:text(d.opening),
      steps:rows(d.steps,20).map(r=>({step:text(r?.step),weight:number(r?.weight),gapPct:number(r?.gapPct),
        gapMinutes:number(r?.gapMinutes),live:side(r?.live),paper:side(r?.paper)}))}};
}

// Newest first. A day without a report yet is left out, and a report that cannot be read says so.
export async function liveDays(root,today) {
  const names=(await readdir(root)).filter(d=>/^\d{4}-\d\d-\d\d$/.test(d) && d<=today).sort().reverse().slice(0,DAYS);
  const days=await Promise.all(names.map(async day=>{
    try {
      const daily=await load(join(root,day,'daily.json'),day);
      // The comparison with paper comes after the report and is kept next to the dated folders.
      const later=await load(join(root,'compare',day+'.json'),day).catch(error=>error.code==='ENOENT'?{}:{paperDiff:null});
      return project(day,{...daily,...later});
    } catch(error) { return error.code==='ENOENT'?null:{date:day,share:null,diff:null}; }
  }));
  return days.filter(Boolean);
}
