// Revalue the private paper book from its immutable morning seed and ordered edits.
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {pointBPolicy,researchReplay} from './point_b_agentic.mjs';
import {plan} from './pointb_session.mjs';
import {revision} from './pointb_compare.mjs';

const p=pointBPolicy();
const check=x=>{if (!x) throw Error('INVALID_PAPER_BOOK');};

export function book({original, edits, bars, opening}) {
  const {date,answer,ids,seed,priorClose}=original;
  check(original.mode==='PAPER_ONLY' && original.decisionEligible===false && priorClose>0);
  check(seed.cash>=0 && seed.shares>=0 && !!seed.shares===!!seed.position);
  const initial=plan(answer,ids);
  const changes=[];
  let previous=opening-1, level=null, targetFactors=answer.targetFactors;
  for (const edit of edits) {
    check(Number.isInteger(edit.minute) && edit.minute>=opening && edit.minute>=previous && edit.ceiling>0);
    const r=edit.level===null ? {minute:edit.minute,status:'WAIT'} : revision(edit.level,edit.minute,edit.ceiling);
    check(r.status!=='ALLOW' || (answer.risk!=='HIGH' && answer.action!=='AVOID'));
    targetFactors=edit.targetFactors;
    const {targets}=plan({...answer,targetFactors},ids);
    changes.push({...r,targets,replace:edit.level!==null && level!==edit.level});
    previous=edit.minute;
    level=edit.level??level;
  }
  const d={date,priorCompleteClose:priorClose,bars,sessionStartMinute:opening};
  const run=researchReplay([d],new Map([[date,initial]]),false,{seed,changes:new Map([[date,changes]])});
  const {cash,shares,position,book:{pending,targets,exited}}=run.account;
  const buys=[];
  let balance=cash;
  for (const {stage,limit,weight} of pending) {
    const unit=limit*(1+(p.fee+p.slip)/10000);
    const qty=Math.floor(Math.min(balance,(position?.budget??Math.min(seed.cash,POINT_A.initialCapital))*weight/100)/unit);
    if (!qty) break;
    balance-=unit*qty;
    buys.push({stage,limit,qty});
  }
  const basis=position?.avg??buys[0]?.limit;
  const sells=basis?targets.slice(position?.sold??0).map(t=>Math.ceil(basis*(1+t/100)/500)*500):[];
  check(sells.every((v,i)=>!i || sells[i-1]<v));
  return {buys,sells,shares,cash,average:position?.avg??null,stage:position?.stage??0,
    sold:position?.sold??0,exited,level,targetFactors,action:answer.action,risk:answer.risk,
    fills:run.events.map(({minute,side,price,qty})=>({minute,side,price,qty}))};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(book(JSON.parse(readFileSync(0,'utf8')))));
