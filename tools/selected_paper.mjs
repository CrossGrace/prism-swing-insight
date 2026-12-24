// Reuse the paper engines. The only dispatch key is the explicit paper policy.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {replayR4,replayS1,replayLinked} from './oci_r4.mjs';
import {plan} from './pointb_session.mjs';
import {changes,methods} from './pointb_compare.mjs';
import {pointBPolicy,researchReplay} from './point_b_agentic.mjs';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {R3} from '../server/handlers/oci-board.mjs';
import {replayR5} from './r5_paper.mjs';

// The tape ends at the last continuous minute. No auction bar is substituted.
export function sessionPrice({date,bars,continuousLast,priorCompleteClose,missingDecision}) {
  const lastMinute=bars.at(-1)?.minute??null;
  const status=lastMinute===null?'PREOPEN':lastMinute===continuousLast?'MARKED':'INTRADAY';
  return {date,status,continuousLast,lastMinute,priorCompleteClose,
    ...(missingDecision===true?{decisionStatus:'MISSING'}:{}),
    open:bars[0]?.open??null,close:bars.at(-1)?.close??null,
    high:bars.length?Math.max(...bars.map(b=>b.high)):null,
    low:bars.length?Math.min(...bars.map(b=>b.low)):null};
}

// Use the engine's actual post-fill cash. Liquidation costs apply to net only.
export function dailyMarks(prices,fills) {
  const {fee,tax,slip}=pointBPolicy();
  const proceeds=1-fee/10000-tax/10000-slip/10000;
  let cash=POINT_A.initialCapital,shares=0,cursor=0;
  const days=prices.map(day=>{
    while (cursor<fills.length && fills[cursor].date===day.date) {
      const fill=fills[cursor++];
      if (!Number.isSafeInteger(fill.qty) || fill.qty<=0 || !['buy','sell'].includes(fill.side) ||
          !Number.isFinite(fill.cash) || fill.cash<0 || !Number.isInteger(fill.minute) ||
          (day.decisionStatus==='MISSING' && fill.side==='buy') ||
          fill.minute<540 || fill.minute>day.lastMinute) throw Error('INVALID_DAILY_FILL');
      cash=fill.cash;
      shares+=fill.side==='buy'?fill.qty:-fill.qty;
      if(shares<0) throw Error('INVALID_DAILY_POSITION');
    }
    const mark=day.close??day.priorCompleteClose;
    const value=shares*mark;
    return {...day,cash,shares,mark,count:cursor,equity:cash+value,net:100*((cash+value*proceeds)/POINT_A.initialCapital-1)};
  });
  if(cursor!==fills.length) throw Error('UNMATCHED_DAILY_FILL');
  return days;
}

export function calculate(policy,rows,ticker) {
  if (!rows.length || !['r5','r4','s1','r3','base','trial',...methods].includes(policy) ||
    policy==='r5' && ticker!=='010060') throw Error('INVALID_POLICY');
  const missingDecisions=rows.filter(row=>row.missingDecision===true).map(row=>row.date);
  const edits=new Map(), plans=new Map();
  if (!['r5','r4','s1'].includes(policy)) {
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
  const run=policy==='r5'?replayR5(rows):missingDecisions.length?replayLinked(ticker,policy,rows):
    policy==='s1'?replayS1(ticker,rows,true):policy==='r4'?replayR4(rows,true):researchReplay(rows,plans.size?plans:null,false,
    {changes:edits,execution:'krx-equities-v1',partial:true});
  const last=rows.at(-1), mark=last.bars.at(-1)?.close??last.priorCompleteClose;
  const {cash,shares,position}=run.account;
  if(!Number.isFinite(cash)||cash<0||!Number.isSafeInteger(shares)||shares<0||!(mark>0))
    throw Error('INVALID_ACCOUNT');
  const days=dailyMarks(rows.map(sessionPrice),run.events);
  const final=days.at(-1);
  if(final.cash!==cash || final.shares!==shares || final.mark!==mark || final.equity!==cash+shares*mark || final.net!==run.net)
    throw Error('INVALID_DAILY_BOOK');
  return {days,missingDecisions,cash,shares,mark,equity:cash+shares*mark,net:run.net,average:position?.avg??null,
    fills:run.events,closed:run.completed,...(policy==='s1'?{invalidDates:run.invalidDates}:{})};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const {policy,rows,ticker}=JSON.parse(readFileSync(0,'utf8'));
  console.log(JSON.stringify(calculate(policy,rows,ticker)));
}
