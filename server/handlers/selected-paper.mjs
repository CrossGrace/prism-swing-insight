// No live-control state, broker client or model dispatch is reachable from this route.
import {execFile} from 'node:child_process';
import {lstat,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';

const tickers=['010060','005850','005930'];
const policies=['r4','r3','base','trial','drop','pattern','rebound','flow'];
const valid = ok=>{if(!ok)throw Error('INVALID_PAPER_RECORD');};
const date = value=>typeof value==='string' && /^\d{4}-\d\d-\d\d$/.test(value) && new Date(value).toJSON()?.slice(0,10)===value;
const stamp = value=>typeof value==='string' && /^\d{4}-\d\d-\d\dT/.test(value) && Date.parse(value)<=Date.now();
const number = n=>Number.isFinite(n) && n>=0;
async function record(path,ticker,policy){
  const stat=await lstat(path);
  valid(stat.isFile() && stat.size<=8000000);
  const x=JSON.parse(await readFile(path,'utf8'));
  valid(x.ticker===ticker && x.mode==='PAPER_ONLY' && x.decisionEligible===false && stamp(x.updated)
    && policies.includes(x.policy) && (!policy || x.policy===policy) && Number.isSafeInteger(x.revision) && x.revision>0);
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
    const items=await Promise.all(policies.map(id=>result(dir,ticker,id)));
    return {policy,revision,items};
  }catch{return null;}
}
export async function changePaper(root,python,body){
  const {ticker,policy,action,revision}=body;
  valid(['select','update'].includes(action) && tickers.includes(ticker) && policies.includes(policy)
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
