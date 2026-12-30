import {plan} from '../../tools/pointb_session.mjs';
import {modelLabel} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
// No live-control state, broker client or model dispatch is reachable from this route.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {lstat,readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {dailyMarks,sessionPrice} from '../../tools/selected_paper.mjs';
import {POINT_A} from '../../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {paperLine} from '../../dashboard/swing/gui/model.mjs';
import {micros} from '../../tools/point_b_cutoff.mjs';
import {promisify} from 'node:util';

const tickers=['010060','005850','005930'];
export const hasPaper=ticker=>tickers.includes(ticker);
const common=['r4','r3','base','trial','drop','pattern','rebound','flow'];
const policies=ticker=>ticker==='005930'?[...common,'s1']:ticker==='010060'?[...common,'r5']:common;
// R5 averages three morning answers of tools/swing_live_r5.py. A day without a plan never buys.
const R5_FIRST='2026-12-24', R5_LABEL='아침 AI 3개 의견 평균';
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
const sha=raw=>createHash('sha256').update(raw).digest('hex');
async function artifact(dir,name,limit=65536) {
  const path=join(dir,name+'.json'),stat=await lstat(path);
  valid(stat.isFile() && stat.size<=limit);
  return readFile(path,'utf8');
}

// The initial three books were written before daily marks were persisted.
// Read only their frozen session, never today's preference or a later price.
async function legacyModel(dir,x,prior) {
  if(!['r4','r3','trial','s1'].includes(x.policy))return null;
  const oci=x.ticker==='010060', day=x.date;
  const parent=oci?join(process.env.PRISM_OCI_BOARD_ROOT,'paper','sessions'):join(dir,'morning');
  const base=join(parent,day);
  valid((await lstat(parent)).isDirectory() && (await lstat(base)).isDirectory());
  const raw=await artifact(base,'answer'),reply=JSON.parse(raw);
  const plan=JSON.parse(await artifact(base,'plan')),req=JSON.parse(await artifact(base,'request',524288));
  valid(plan.mode==='PAPER_ONLY' && plan.decisionEligible===false && plan.date===day &&
    plan.priorClose===prior && isDeepStrictEqual(plan.answer,reply.answer) &&
    (oci ? reply.paper_morning===true : plan.ticker===x.ticker && plan.source===sha(raw)) &&
    ['model','effort'].every(k=>plan.decisionModel[k]===reply[k] && reply[k]===req[k]) &&
    sha(req.prompt)===req.input_sha256 && req.input_sha256===reply.input_sha256 &&
    micros(day+'T07:30:00+09:00')<=micros(reply.start) && micros(reply.start)<=micros(reply.end) &&
    micros(reply.end)<=micros(plan.completed) && micros(plan.completed)<micros(day+'T08:50:00+09:00') &&
    micros(plan.completed)<=micros(x.updated));
  return plan.decisionModel;
}

async function legacyDay(dir,x) {
  valid(x.date===x.startedOn && x.status==='MARKED' && x.sources.length===1);
  const inputs=join(dir,'inputs');
  valid((await lstat(inputs)).isDirectory());
  const raw=await artifact(inputs,x.date,1048576),saved=JSON.parse(raw),{row}=saved;
  // Keep the serialized Python floats intact when verifying the row digest.
  const start=raw.indexOf(',"row":'),end=raw.lastIndexOf(',"ticker":');
  const original=raw.slice(start+7,end);
  valid(start>=0 && end>start && isDeepStrictEqual(JSON.parse(original),row) && sha(original)===saved.digest &&
    saved.ticker===x.ticker && saved.closed===true && row.date===x.date &&
    micros(saved.asOf)<=micros(x.asOf) && row.gaps===x.gaps && row.bars.length<=440 &&
    row.bars.every((b,i)=>Number.isInteger(b.minute) && b.minute>=540 && b.minute<=row.continuousLast &&
      (!i || b.minute>row.bars[i-1].minute) && [b.open,b.high,b.low,b.close].every(n=>number(n) && n>0) &&
      b.low<=Math.min(b.open,b.close) && b.high>=Math.max(b.open,b.close)));
  const decisionModel=await legacyModel(dir,x,row.priorCompleteClose).catch(()=>null);
  return {...sessionPrice(row),decisionModel,equity:x.equity,net:x.net};
}

// Only sanitized price-only results are visible. The request, session and input stay private.
async function supplement(dir,ticker,day) {
  const root=join(dir,'supplements'),base=join(root,day);
  valid(date(day) && (await lstat(root)).isDirectory() && (await lstat(base)).isDirectory());
  const raw=await artifact(base,'plan'),x=JSON.parse(raw);
  const replyRaw=await artifact(base,'answer'),reply=JSON.parse(replyRaw),req=JSON.parse(await artifact(base,'request'));
  const {answer,kind,through,completed}=x;
  valid(x.mode==='PAPER_ONLY' && x.decisionEligible===false && x.ticker===ticker && x.date===day &&
    date(through) && through<day && stamp(completed) && x.priorClose>0 &&
    x.source===sha(replyRaw) && isDeepStrictEqual(answer,reply.answer) && req.web===false &&
    reply.web===false && reply.web_searches===0 && isDeepStrictEqual(x.ids,['PRICE']) &&
    isDeepStrictEqual(answer.evidence_ids,x.ids) && isDeepStrictEqual(answer.links,[]) &&
    sha(req.prompt)===req.input_sha256 && req.input_sha256===reply.input_sha256 && req.start===reply.start &&
    ['model','effort'].every(k=>req[k]===reply[k] && reply[k]===x.decisionModel[k]) &&
    Object.keys(x.packet).length===1 && x.packet.PRICE.length===20 &&
    isDeepStrictEqual(JSON.parse(req.prompt.split('\n').at(-1)),x.packet) &&
    micros(x.asOf)<=micros(reply.start) && micros(reply.start)<=micros(reply.end) &&
    micros(reply.end)<=micros(completed));
  if(kind==='RECONSTRUCTED')valid(day==='2026-12-21' && through==='2026-12-18' &&
    micros(x.asOf)===micros(day+'T08:40:00+09:00') && micros(reply.start)>=micros('2026-12-22T00:00:00+09:00'));
  else valid(kind==='PRICE_ONLY' && micros(x.asOf)>=micros(day+'T07:30:00+09:00') &&
    micros(completed)<micros(day+'T08:50:00+09:00'));
  plan(answer,x.ids);
  return {digest:sha(raw),prior:x.priorClose,profile:x.decisionModel,public:{
    date:day,through,kind,completed,modelLabel:modelLabel(x.decisionModel),action:answer.action,
    risk:answer.risk,rationale:answer.rationale.slice(0,1000),warning:answer.warning.slice(0,1000)}};
}

async function supplements(dir,ticker,book) {
  const root=join(dir,'supplements');
  if(!(await lstat(root)).isDirectory())return [];
  const days=(await readdir(root)).filter(date).sort().reverse().slice(0,7);
  const items=await Promise.all(days.map(async day=>{
    const item=await supplement(dir,ticker,day);
    return {...item.public,applied:book?.days?.some(d=>d.date===day && d.decisionStatus===item.public.kind)??false};
  }).map(p=>p.catch(()=>null)));
  return items.filter(Boolean);
}

async function history(dir,x) {
  const saved=x.days===undefined?[await legacyDay(dir,x)]:x.days;
  valid(Array.isArray(saved) && saved.length>0 && saved.length===x.sources.length &&
    saved[0].date===x.startedOn);
  const linked=Object.hasOwn(x,'historyDigest'),samsung=x.ticker==='005930';
  const prefix=samsung?111:66;
  if(linked){
    valid(x.policy===(samsung?'s1':'r4') && /^[a-f0-9]{64}$/.test(x.historyDigest) &&
      stamp(x.linkedAt) && x.historyThrough==='2026-12-18' &&
      x.startedOn===(samsung?'2026-07-09':'2026-09-14') &&
      saved[prefix-1]?.date===x.historyThrough && saved[prefix]?.date==='2026-12-21' &&
      isDeepStrictEqual(x.missingDecisions,saved.filter(d=>d.decisionStatus==='MISSING').map(d=>d.date)));
  } else valid(x.startedOn>=(x.policy==='s1'?'2026-12-22':x.policy==='r5'?R5_FIRST:'2026-12-21'));
  const r5=x.policy==='r5';
  if(r5)valid(isDeepStrictEqual(x.missingDecisions,saved.filter(d=>d.decisionStatus==='MISSING').map(d=>d.date)));
  for(const [i,d] of saved.entries()){
    if(d.decisionStatus===undefined || d.decisionStatus==='MISSING')continue;
    valid(x.policy===(samsung?'s1':'r4') && (!linked || i>=prefix) &&
      (d.decisionStatus==='PRICE_ONLY' || (linked && d.decisionStatus==='RECONSTRUCTED' && i===prefix)));
    const item=await supplement(dir,x.ticker,d.date);
    valid(item.digest===d.supplementDigest && item.public.kind===d.decisionStatus && item.prior===d.priorCompleteClose &&
      isDeepStrictEqual(item.profile,d.decisionModel) && micros(item.public.completed)<=micros(x.updated));
  }
  const checked=dailyMarks(saved,x.fills);
  const days=saved.map((d,i)=>{
    const {date:day,open,high,low,close,lastMinute,status,net,equity,continuousLast,priorCompleteClose}=d;
    valid(date(day) && (!i || saved[i-1].date<day) && [919,979].includes(continuousLast) &&
      number(priorCompleteClose) && priorCompleteClose>0 && (i===saved.length-1 || status==='MARKED') &&
      number(equity) && Number.isFinite(net) && checked[i].net===net && checked[i].equity===equity);
    if(status==='PREOPEN')valid([open,high,low,close,lastMinute].every(v=>v===null));
    else valid(Number.isInteger(lastMinute) && lastMinute>=540 && lastMinute<=continuousLast &&
      status===(lastMinute===continuousLast?'MARKED':'INTRADAY') &&
      [open,high,low,close].every(n=>number(n) && n>0) && low<=Math.min(open,close) && high>=Math.max(open,close));
    const missing=d.decisionStatus==='MISSING';
    const label=r5?missing?null:R5_LABEL:
      d.decisionModel && ['r4','r3','trial','s1'].includes(x.policy)?modelLabel(d.decisionModel):null;
    const {cash,shares,mark,count}=checked[i];
    valid(['cash','shares','mark','count'].every(k=>(!linked && d[k]===undefined)||d[k]===checked[i][k]));
    valid(!missing || (r5 || linked && i>=prefix) && d.decisionModel===null);
    if(linked && i<prefix)valid(d.decisionModel?.model===(samsung?'gpt-6.3-astra':'gpt-6-luna')
      && d.decisionModel.effort===(samsung?'low':'max'));
    return {date:day,open,high,low,close,lastMinute,status,net,equity,modelLabel:label,
      cash,shares,mark,count,change:close===null?null:100*(close/priorCompleteClose-1),...(d.decisionStatus?{decisionStatus:d.decisionStatus}:{})};
  });
  const last=days.at(-1);
  valid(last.date===x.date && last.status===x.status && last.net===x.net && last.equity===x.equity &&
    last.cash===x.cash && last.shares===x.shares && last.lastMinute===x.lastMinute && (last.close??saved.at(-1).priorCompleteClose)===x.mark);
  return days;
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
    let before=POINT_A.initialCapital;
    const fills=x.fills.map(({date:d,minute,side,price,qty,cash,reason})=>{
      valid(date(d) && d>=x.startedOn && d<=x.date && Number.isInteger(minute) && minute>=540 && minute<980
        && ['buy','sell'].includes(side) && number(price) && price>0 && Number.isSafeInteger(qty) && qty>0);
      // Fee and tax of the fill: what the cash moved beyond price times shares.
      const cost=number(cash)?(side==='buy'?before-cash-price*qty:price*qty-(cash-before)):null;
      before=cash;
      return {date:d,minute,side,price,qty,cost,reason:/^[A-Z_]{1,32}$/.test(reason)?reason:null};
    }).reverse();
    row.book={date:x.date,start:x.startedOn,asOf:x.asOf,cash:x.cash,shares:x.shares,equity:x.equity,mark:x.mark,
      net:x.net,gaps:x.gaps,missingHours:x.missingHours,fills,count:x.fills.length};
    if(Array.isArray(x.missingBeforeStart) && x.missingBeforeStart.every((d,i,a)=>
        date(d) && d<x.startedOn && (!i || a[i-1]<d)))row.book.missingBeforeStart=x.missingBeforeStart;
    try {
      row.book.days=await history(dir,x);
      if(x.historyDigest)Object.assign(row.book,{historyThrough:x.historyThrough,
        missingDecisions:x.missingDecisions,linkedAt:x.linkedAt,
        reconstructedDecisions:row.book.days.filter(d=>d.decisionStatus==='RECONSTRUCTED').map(d=>d.date)});
      else if(policy==='r5')row.book.missingDecisions=x.missingDecisions;
    }
    catch { row.book.historyStatus='UNVERIFIED'; }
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

// The selected paper policy and the result of its line, as the symbol page shows it, for the list of symbols.
export async function paperSummary(root,ticker) {
  const paper=await paperState(root,ticker);
  if(!paper)return null;
  const {policy}=paper, {status,noPlan}=paper.items.find(row=>row.policy===policy), line=paperLine(paper);
  return {policy,policies:line?.policies??[policy],status,noPlan:noPlan===true,net:line?.net??null,date:line?.date??null,start:line?.start??null};
}

// Read the original price-only turns, independently of the live selector.
// The source digest covers the exact canonical Python bytes, including number formatting.
async function priceHistory(dir,ticker) {
  const root=join(dir,'morning');
  if(!(await lstat(root)).isDirectory())return [];
  const days=(await readdir(root)).filter(date).sort().reverse().slice(0,30);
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
    // The days before the R5 book keep the result of the policy that was running then.
    const older=policy==='r5'?(await result(dir,ticker,'r4')).book:null;
    const outcome=(id,from)=>(from?.days??[]).slice(-40).map(d=>({date:d.date,policy:id,change:d.change,
      fills:from.fills.filter(f=>f.date===d.date).length}));
    const results=Object.fromEntries([...outcome('r4',older),...outcome(policy,b)].map(r=>[r.date,r]));
    return {policy,scheduled,book,results,supplements:await supplements(dir,ticker,b).catch(()=>[]),
      history:ticker==='010060'?null:await priceHistory(dir,ticker).catch(()=>[])};
  }catch{return null;}
}
