// Independent OCI paper policy. No broker or external calls.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {plan} from './pointb_session.mjs';
import {researchReplay,researchLimit,R4_SIZING} from './point_b_agentic.mjs';
import {changes} from './pointb_compare.mjs';

const check=ok=>{if (!ok) throw Error('INVALID_OCI_R4');};

export const R4=Object.freeze({
  plan:{dip:10,gap:.75,weight:[10,10,10,20,20,30,0],take:[7,9,11],hour:'pattern'},
  id:384872, firstDay:'2026-12-21',
  terms:'첫 하락률 10% × 장전 배수 · 기본 간격 0.75% · 매수 비중 10·10·10·20·20·30% · 익절 7·9·11% · 장중 유사 패턴 반영',
});

export function replayR4(rows,partial=false) {
  const plans=new Map(), edits=new Map();
  for (const [i,row] of rows.entries()) {
    check((!i || row.date>rows[i-1].date) && Number.isFinite(row.priorCompleteClose) && row.priorCompleteClose>0);
    plan(row.answer,row.ids);
    const allow=row.answer.action!=='AVOID' && row.answer.risk!=='HIGH';
    plans.set(row.date,{status:allow?'ALLOW':'WAIT',entryDip:R4.plan.dip*row.answer.entryFactor,
      spacing:R4.plan.gap,weights:R4.plan.weight,targets:R4.plan.take});
    let last=0;
    for (const s of row.signals) {
      check(Number.isInteger(s.at) && s.at>last && s.at%60===0);
      last=s.at;
      if (s.status==='MISSING') continue;
      check(s.status==='OK' && s.close>0 && row.bars.find(b=>b.minute===s.at-1)?.close===s.close &&
        [3,5,7].includes(s.methods.pattern[0]));
    }
    if (allow) edits.set(row.date,changes(row.signals,'pattern'));
  }
  return researchReplay(rows,plans,false,{sizing:R4_SIZING,changes:edits,execution:'krx-equities-v1',partial});
}

// The current book starts from its own cash, never from the historical winner.
export function forward(rows) {
  check(rows.length);
  const missing=rows[0].missingBeforeStart??[];
  check(Array.isArray(missing));
  const dates=[...missing,rows[0].date];
  check(dates[0]===R4.firstDay && dates.every((d,i)=>typeof d==='string' &&
    /^\d{4}-\d\d-\d\d$/.test(d) && new Date(d).toJSON()?.startsWith(d) && (!i || d>dates[i-1])));
  check(rows.slice(1).every(r=>!Object.hasOwn(r,'missingBeforeStart')));
  const run=replayR4(rows,true);
  const missingHours=rows.reduce((n,row)=>n+row.signals.filter(s=>s.status==="MISSING").length,0);
  const {cash,shares,position,book:{pending,targets}}=run.account;
  const last=rows.at(-1);
  const mark=last.bars.at(-1)?.close??last.priorCompleteClose;
  const buys=pending.map(({stage,limit,qty,equity,activeMinute})=>({stage,limit,qty,equity,activeMinute}));
  const basis=position?.avg??buys[0]?.limit;
  const sells=basis?targets.slice(position?.sold??0).map(t=>researchLimit(basis*(1+t/100),true)):[];
  check(cash>=0 && shares>=0 && buys.every(b=>Number.isSafeInteger(b.qty) && b.qty>0));
  return {id:R4.id,missingHours,cash,shares,mark,equity:cash+shares*mark,buys,sells,
    fills:run.events.filter(e=>e.date===last.date)};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(forward(JSON.parse(readFileSync(0,'utf8')))));
