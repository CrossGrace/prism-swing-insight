import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {prepared, stats} from './pointb_session.mjs';
import {researchReplay} from './point_b_agentic.mjs';

export const methods = ['drop','pattern','rebound','flow'];

export function revision(level, minute, ceiling) {
  if (!Number.isInteger(level) || level<1 || level>7) throw Error('INVALID_LEVEL');
  const factor = [null,null,null,null,1.25,1,.875,.75][level];
  return {minute, ceiling, status:factor?'ALLOW':'WAIT', entryDip:factor*8, spacing:factor*.5};
}

export function changes(rows, method) {
  const out=[];
  let previous=5;
  for (const x of rows) {
    if (x.status==='MISSING') continue;
    const [level] = x.methods[method];
    if (level!==previous) out.push(revision(level,x.at+1,x.close));
    previous=level;
  }
  return out;
}

export function comparison(dataset, signals) {
  const days=prepared(dataset);
  const split=days.findIndex(d=>d.date===dataset.validationStart);
  if (split<2 || Object.keys(signals).join()!==days.slice(1).map(d=>d.date).join()) throw Error('DATES');
  const scenarios={};
  for (const [key, slice] of Object.entries({normal:days,stress:days,early:days.slice(0,split),late:days.slice(split)})) {
    const stress=key==='stress';
    const results={base:stats(slice,researchReplay(slice,null,stress),stress)};
    for (const method of methods) {
      const revisions = new Map(Object.entries(signals).map(([day,x])=>[day,changes(x,method)]));
      const run=researchReplay(slice,null,stress,{changes:revisions});
      results[method]=stats(slice,run,stress);
      if (key==='normal') {
        results[method].adjustedFills=run.orders.filter(o=>o.activeMinute>600 && o.status==='FILLED').length;
        results[method].activeDays=new Set(Object.entries(signals)
          .filter(([,rows])=>rows.some(x=>x.methods[method][0]===7)).map(([day])=>day)).size;
      }
    }
    scenarios[key]=results;
  }
  const {normal,early}=scenarios;
  const selected=methods.filter(k=>normal[k].net>normal.base.net && normal[k].drawdown<=normal.base.drawdown)
    .sort((a,b)=>early[b].net-early[a].net)[0]??null;
  return {from:days[0].date,to:days.at(-1).date,split:dataset.validationStart,mode:'PATTERN_REPLAY',
    decisionEligible:false,selected,scenarios,signals};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(comparison(...process.argv.slice(2).map(f=>JSON.parse(readFileSync(f))))));
}
