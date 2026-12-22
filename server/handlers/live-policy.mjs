// Operator selections never enter the paper ledger or an order queue.
import {execFile} from 'node:child_process';
import {mkdirSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {promisify,isDeepStrictEqual} from 'node:util';
import {pointBPolicy} from '../../tools/point_b_agentic.mjs';
import {R4} from '../../tools/oci_r4.mjs';
import {R3} from './oci-board.mjs';

const base=pointBPolicy();
const policies={
  base:{id:'base',name:'고정 포인트 B',dip:base.entryDip,gap:base.addStepPct,weight:base.weights,take:base.targets},
  r3:{id:'r3',name:'R3 · 장중 비교',...R3},
  r4:{id:'r4',name:'OCI R4 · 분할 매수',version:R4.id,...R4.plan},
  // The same values as S1 in tools/oci_r4.mjs. A test compares the two.
  s1:{id:'s1',name:'S1 · 삼성전자 반등 확인',dip:7,gap:.75,weight:R4.plan.weight,take:[3,5,7],hour:'rebound'},
};
// Older policies stay valid for existing selections, but the page lists them as past records.
const archived=new Set(['r3','base']);
const universe=[
  ['010060','OCI홀딩스',['r4','r3','base']],
  ['005850','에스엘',['r4','r3','base']],
  ['005930','삼성전자',['s1','r4','base']],
];
const requireState=ok=>{if(!ok) throw Error('conflict');};
const valid=n=>Number.isSafeInteger(n) && n>=0;

async function inquire(ticker) {
  const {stdout}=await promisify(execFile)(process.env.PRISM_EQUITY_PYTHON,
    ['-B','-m','tools.swing_equity',ticker],{timeout:95000,maxBuffer:4096,
      env:{PATH:'/usr/bin:/bin',PRISM_DISABLE_SIGNAL_PUBLISH:'1'}});
  return JSON.parse(stdout);
}

function sizing(value) {
  const {basis,percent,fixed,rounding}=value;
  requireState(Object.keys(value).length===4 && ['floor','ceil'].includes(rounding) && valid(percent) && percent>0 && percent<=100 &&
    (basis==='equity' && fixed===null || basis==='fixed' && valid(fixed) && fixed>0 && fixed<=1e12));
  return {basis,percent,fixed,rounding};
}

// The broker's maximum leveraged amount and substitute collateral are never used.
export function estimate(input,plan,settings) {
  const {equity,cash,stock,price,available,maxQty,noMargin,net,total,loans,unpaid,credit,cmaLoan,nextCash,settlement}=input;
  const values={equity,cash,stock,price,available,maxQty,noMargin,net,total,loans,unpaid,credit,cmaLoan,nextCash,settlement};
  requireState(Object.values(values).every(valid) && equity>0 && price>0);
  const {basis,percent,fixed,rounding}=sizing(settings);
  const capital=Math.floor((basis==='equity'?equity:fixed)*percent/100);
  const budget=Math.floor(capital*plan.weight[0]/100);
  const unit=price*(1+(base.fee+base.slip)/10000);
  // Recheck the private inquiry proof at the spending boundary. Never persist it in the estimate.
  const proof=input.settlementProof;
  const matches=proof?.cash===cash && proof.nextCash===nextCash && proof.settlement===settlement &&
    proof.stock===stock && total===cash+stock && equity===settlement+stock && net===equity;
  const reconciled=matches && total!==equity;
  const blocked=loans || unpaid || credit || cmaLoan ? 'DEBT' : matches ? null : 'BALANCE';
  const limit=Math.min(cash,available,noMargin,nextCash,settlement);
  const requested=Math[rounding](budget/unit);
  const quantity=blocked?null:Math.min(maxQty,requested,Math.floor(Math.min(limit,capital)/unit));
  const amount=quantity===null?null:quantity*price;
  const excess=amount===null?null:Math.max(0,amount-budget);
  return {...values,reconciled,limit,capital,budget,quantity,amount,excess,blocked,at:new Date().toISOString()};
}

export function liveControl(root,query=inquire) {
  const file=join(root,'selection.sqlite');
  function latest(ticker) {
    if(!existsSync(file)) return null;
    const db=new DatabaseSync(file,{readOnly:true});
    try {
      const row=db.prepare('SELECT revision,record FROM selections WHERE ticker=? ORDER BY revision DESC LIMIT 1').get(ticker);
      return row && {...JSON.parse(row.record),revision:row.revision};
    } finally { db.close(); }
  }
  function item([ticker,name,ids]) {
    const saved=latest(ticker);
    const policy=saved?.plan?.id??null;
    const changed=!!saved && (!ids.includes(policy) || !isDeepStrictEqual(saved.plan,policies[policy]));
    return {ticker,name,choices:ids.map(id=>archived.has(id)?{...policies[id],archived:true}:policies[id]),revision:saved?.revision??0,
      policy,changed,sizing:saved?.sizing??null,enabled:saved?.enabled??false,estimate:saved?.estimate??null,
      pinnedAt:saved?.pinnedAt??null};
  }
  const snapshot=()=>({mode:'INQUIRY_ONLY',items:universe.map(item)});
  async function update(input) {
    const {action,ticker,policy,revision}=input;
    const symbol=universe.find(([code])=>ticker===code);
    requireState(symbol && Object.keys(input).length===(action==='pin'?5:4) && symbol[2].includes(policy));
    const prev=item(symbol);
    requireState(prev.revision===revision);
    let record;
    if(action==='pin') {
      requireState(!prev.enabled);
      record={plan:policies[policy],sizing:sizing(input.sizing),pinnedAt:new Date().toISOString(),enabled:false,estimate:null};
    } else {
      requireState(prev.policy===policy);
      if(action==='off') {
        requireState(prev.enabled);
        record={plan:latest(ticker).plan,sizing:prev.sizing,pinnedAt:prev.pinnedAt,enabled:false,estimate:null};
      } else {
        requireState(!prev.changed && action===(prev.enabled?'refresh':'on'));
        const value=estimate(await query(ticker),policies[policy],prev.sizing);
        record={plan:policies[policy],sizing:prev.sizing,pinnedAt:prev.pinnedAt,enabled:true,estimate:value};
      }
    }
    // The unique revision rejects stale requests, including refreshes racing OFF.
    mkdirSync(root,{recursive:true,mode:0o700});
    const db=new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS selections(ticker TEXT,revision INTEGER,record TEXT,PRIMARY KEY(ticker,revision))');
      db.prepare('INSERT INTO selections VALUES(?,?,?)').run(ticker,revision+1,JSON.stringify(record));
    } finally { db.close(); }
    return snapshot();
  }
  return {snapshot,update};
}

export function canChange(req) {
  const h=req.headers;
  return req.method==='POST' && h.origin==='http://'+h.host && h['sec-fetch-site']==='same-origin' &&
    h['x-prism-policy']==='inquiry-only' && h['content-type']==='application/json' &&
    !Object.keys(h).some(k=>/^(forwarded|x-forwarded-|cf-)/.test(k)) &&
    ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
}
