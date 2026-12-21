// Reuse the paper engines. The only dispatch key is the explicit paper policy.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {replayR4,replayS1} from './oci_r4.mjs';
import {plan} from './pointb_session.mjs';
import {changes,methods} from './pointb_compare.mjs';
import {researchReplay} from './point_b_agentic.mjs';
import {R3} from '../server/handlers/oci-board.mjs';

export function calculate(policy,rows,ticker) {
  if (!rows.length || !['r4','s1','r3','base','trial',...methods].includes(policy)) throw Error('INVALID_POLICY');
  const edits=new Map(), plans=new Map();
  if (policy!=='r4' && policy!=='s1') {
    for(const row of rows) {
      if (policy==='trial' || policy==='r3') {
        const opinion=plan(row.answer,row.ids);
        if (policy==='trial') plans.set(row.date,opinion);
        else {
          const allow=row.answer.action!=='AVOID' && row.answer.risk!=='HIGH';
          plans.set(row.date,{status:allow?'ALLOW':'WAIT',entryDip:R3.dip*row.answer.entryFactor,
            spacing:R3.gap,weights:R3.weight,targets:R3.take});
          if (allow) edits.set(row.date,changes(row.signals,R3.hour));
        }
      } else if(methods.includes(policy)) edits.set(row.date,changes(row.signals,policy));
    }
  }
  const run=policy==='s1'?replayS1(ticker,rows,true):policy==='r4'?replayR4(rows,true):researchReplay(rows,plans.size?plans:null,false,
    {changes:edits,execution:'krx-equities-v1',partial:true});
  const last=rows.at(-1), mark=last.bars.at(-1)?.close??last.priorCompleteClose;
  const {cash,shares,position}=run.account;
  if(!Number.isFinite(cash)||cash<0||!Number.isSafeInteger(shares)||shares<0||!(mark>0))
    throw Error('INVALID_ACCOUNT');
  return {cash,shares,mark,equity:cash+shares*mark,net:run.net,average:position?.avg??null,
    fills:run.events,closed:run.completed,...(policy==='s1'?{invalidDates:run.invalidDates}:{})};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const {policy,rows,ticker}=JSON.parse(readFileSync(0,'utf8'));
  console.log(JSON.stringify(calculate(policy,rows,ticker)));
}
