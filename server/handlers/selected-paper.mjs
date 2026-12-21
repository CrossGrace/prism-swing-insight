import {modelLabel} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
// No live-control state, broker client or model dispatch is reachable from this route.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {lstat,readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {micros} from '../../tools/point_b_cutoff.mjs';
import {promisify} from 'node:util';

const tickers=['010060','005850','005930'];
const common=['r4','r3','base','trial','drop','pattern','rebound','flow'];
const policies=ticker=>ticker==='005930'?[...common,'s1']:common;
const valid = ok=>{if(!ok)throw Error('INVALID_PAPER_RECORD');};
const date = value=>typeof value==='string' && /^\d{4}-\d\d-\d\d$/.test(value) && new Date(value).toJSON()?.slice(0,10)===value;
const stamp = value=>typeof value==='string' && /^\d{4}-\d\d-\d\dT/.test(value) && Date.parse(value)<=Date.now();
const number = n=>Number.isFinite(n) && n>=0;
async function record(path,ticker,policy){
  const stat=await lstat(path);
  valid(stat.isFile() && stat.size<=8000000);
  const x=JSON.parse(await readFile(path,'utf8'));
  valid(x.ticker===ticker && x.mode==='PAPER_ONLY' && x.decisionEligible===false && stamp(x.updated)
    && policies(ticker).includes(x.policy) && (!policy || x.policy===policy) && Number.isSafeInteger(x.revision) && x.revision>0);
  return x;
}
async function result(dir,ticker,policy){
  const row={policy};
  try {
    const x=await record(join(dir,policy+'-status.json'),ticker,policy);
    valid(['PREOPEN','INTRADAY','MARKED','MISSING'].includes(x.status) && typeof x.automatic==='boolean');
    Object.assign(row,{status:x.status,at:x.updated,revision:x.revision,automatic:x.automatic,
      noPlan:x.reason==='NO_PLAN'});
  }catch{row.status='UNKNOWN';}
  try {
    const x=await record(join(dir,policy+'.json'),ticker,policy);
    valid(date(x.date) && date(x.startedOn) && x.startedOn<=x.date && stamp(x.asOf) &&
      [x.shares,x.cash,x.mark,x.equity,x.gaps,x.missingHours].every(number) &&
      Number.isSafeInteger(x.shares) && x.equity===x.cash+x.shares*x.mark && x.mark>0 &&
      Number.isFinite(x.net) && Array.isArray(x.fills));
    const fills=x.fills.slice(-40).reverse().map(({date:d,minute,side,price,qty})=>{
      valid(date(d) && d>=x.startedOn && d<=x.date && Number.isInteger(minute) && minute>=540 && minute<980
        && ['buy','sell'].includes(side) && number(price) && price>0 && Number.isSafeInteger(qty) && qty>0);
      return {date:d,minute,side,price,qty};
    });
    row.book={date:x.date,start:x.startedOn,asOf:x.asOf,cash:x.cash,shares:x.shares,equity:x.equity,mark:x.mark,
      net:x.net,gaps:x.gaps,missingHours:x.missingHours,fills,count:x.fills.length};
    if(policy==='s1' && Array.isArray(x.invalidDates) && x.invalidDates.every(date))
      row.book.invalidDates=x.invalidDates.slice(-7);
    if(row.status!=='MISSING' && (row.at!==x.updated || x.status!==row.status))row.status='UNKNOWN';
  }catch{if(row.status!=='MISSING')row.status='UNKNOWN';}
  return row;
}
export async function paperState(root,ticker){
  if(!root || !tickers.includes(ticker))return null;
  const dir=join(root,ticker,'forward');
  try {
    valid((await lstat(join(root,ticker))).isDirectory() && (await lstat(dir)).isDirectory());
    const {policy,revision}=await record(join(dir,'selection.json'),ticker);
    const items=await Promise.all(policies(ticker).map(id=>result(dir,ticker,id)));
    return {policy,revision,items};
  }catch{return null;}
}
export async function changePaper(root,python,body){
  const {ticker,policy,action,revision}=body;
  valid(['select','update'].includes(action) && tickers.includes(ticker) && policies(ticker).includes(policy)
    && Number.isSafeInteger(revision) && revision>0 && Object.keys(body).length===4);
  const state=await paperState(root,ticker);
  valid(state && revision===state.revision);
  const args=['-B','-m','tools.selected_paper',action,ticker,policy];
  if(action==='select')args.push(String(revision));
  // Bind the worker to the server's watchlist and deny non-production roots unless explicitly configured.
  const {stdout}=await promisify(execFile)(python,args,{timeout:120000,maxBuffer:4096,
    env:{PATH:'/usr/bin:/bin',PRISM_DISABLE_SIGNAL_PUBLISH:'1',PRISM_PAPER_EXPECT_ROOT:root}});
  const out=JSON.parse(stdout);
  valid(out.policy===policy && out.ticker===ticker && out.mode==='PAPER_ONLY');
}

// Read the original price-only turns, independently of the live selector.
// The source digest covers the exact canonical Python bytes, including number formatting.
async function priceHistory(dir,ticker) {
  const root=join(dir,'morning');
  if(!(await lstat(root)).isDirectory())return [];
  const days=(await readdir(root)).filter(date).sort().reverse().slice(0,7);
  return Promise.all(days.map(async day=>{
    const base=join(root,day);
    async function read(name) {
      const path=join(base,name+'.json'),s=await lstat(path);
      valid(s.isFile() && s.size<=65536);
      return readFile(path);
    }
    try {
      valid((await lstat(base)).isDirectory());
      const raw=await read('answer'), reply=JSON.parse(raw), plan=JSON.parse(await read('plan'));
      const {answer,completed}=plan;
      valid(plan.mode==='PAPER_ONLY' && plan.decisionEligible===false && plan.ticker===ticker &&
        plan.date===day && number(plan.priorClose) && plan.priorClose>0 &&
        isDeepStrictEqual(plan.ids,['PRICE']) && isDeepStrictEqual(answer.evidence_ids,['PRICE']) &&
        isDeepStrictEqual(answer.links,[]) && reply.web===false && reply.web_searches===0 &&
        isDeepStrictEqual(reply.answer,answer) && createHash('sha256').update(raw).digest('hex')===plan.source &&
        stamp(completed) && micros(reply.start)>=micros(day+'T07:30:00+09:00') &&
        micros(reply.start)<=micros(reply.end) && micros(reply.end)<=micros(completed) &&
        micros(completed)<micros(day+'T08:50:00+09:00') &&
        ['ALLOW','WAIT','AVOID'].includes(answer.action) && ['LOW','MEDIUM','HIGH'].includes(answer.risk) &&
        (answer.risk!=='HIGH'||answer.action==='AVOID') &&
        ['rationale','warning'].every(k=>typeof answer[k]==='string' && answer[k].trim()));
      return {date:day,status:'PAPER_READY',completed,modelLabel:modelLabel(reply),action:answer.action,risk:answer.risk,
        rationale:answer.rationale.slice(0,1000),warning:answer.warning.slice(0,1000)};
    }catch{return {date:day,status:'UNKNOWN'};}
  }));
}

export async function paperDecision(root,ticker){
  if(!root || !tickers.includes(ticker))return null;
  const dir=join(root,ticker,'forward');
  try {
    valid((await lstat(join(root,ticker))).isDirectory() && (await lstat(dir)).isDirectory());
    const {policy,revision}=await record(join(dir,'selection.json'),ticker);
    const current=await result(dir,ticker,policy);
    let scheduled=null;
    try {
      const x=await record(join(dir,'scheduled.json'),ticker,policy);
      valid(x.automatic===true && x.revision===revision && ['PREOPEN','INTRADAY','MARKED','MISSING'].includes(x.status));
      if(x.status!=='MISSING')valid(current.automatic && current.at===x.updated &&
        current.revision===revision && current.status===x.status && current.book?.date===x.date);
      scheduled={status:x.status,at:x.updated,noPlan:x.reason==='NO_PLAN'};
    }catch{ /* A manual refresh cannot prove a scheduled run. */ }
    const b=current.book;
    const book=b?{date:b.date,start:b.start,asOf:b.asOf,equity:b.equity,shares:b.shares,
      weight:b.equity>0?100*b.mark*b.shares/b.equity:null}:null;
    return {policy,scheduled,book,history:ticker==='010060'?null:await priceHistory(dir,ticker).catch(()=>[])};
  }catch{return null;}
}
