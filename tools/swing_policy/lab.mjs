// Paper books of the policies side by side: stdin to stdout. No file, network, broker, approval or model call.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {POINT_A} from '../../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {ladderFills,roundTrips,tripStats} from '../../dashboard/swing/gui/model.mjs';
import {pointBPolicy} from '../point_b_agentic.mjs';
import {replayR5} from '../r5_paper.mjs';
import {replayHold} from './hold.mjs';

// The result of a book at the end of its last day. `nets` are the daily account returns in percent, `fills` oldest first.
// Shares that are kept for good count in the returns, never as a trade.
export function tally(nets,fills) {
  let peak=100, drawdown=0;
  for(const net of nets) {
    peak=Math.max(peak,100+net);
    drawdown=Math.max(drawdown,100*(1-(100+net)/peak));
  }
  return {days:nets.length,net:nets.at(-1),drawdown,...tripStats(roundTrips(ladderFills(fills)))};
}

function book(rows) {
  if(!rows.length) return [];
  const {fee,tax,slip}=pointBPolicy(), left=1-(fee+tax+slip)/10000;
  const run=(rows[0].hold?replayHold:replayR5)(rows), fills=[], nets=[], days=[];
  let cash=POINT_A.initialCapital, shares=0, kept=0, stopped=false;
  for(const [i,{date,bars}] of rows.entries()) {
    const today=run.events.filter(e=>e.date===date).map(({minute,side,price,qty,cash:after,reason})=>{
      const cost=side==='buy'?cash-after-price*qty:price*qty-(after-cash);
      cash=after;
      shares+=side==='buy'?qty:-qty;
      if(reason==='KEEP') kept+=qty;
      stopped||=reason==='TOTAL_LOSS';
      return {minute,side,price,qty,cost,...(reason?{reason}:{})};
    });
    const mark=bars.at(-1).close;
    fills.push(...today);
    nets.push(100*((cash+shares*mark*left)/POINT_A.initialCapital-1));
    days.push({date,fills:today,cash,shares,mark,total:{...tally(nets,fills),open:shares>kept,stopped},...(run.unkept===date?{unkept:true}:{}),...(run.days?{state:run.days[i]}:{})});
  }
  if(cash!==run.account.cash || shares!==run.account.shares || Math.abs(nets.at(-1)-run.net)>1e-9) throw Error('INVALID_BOOK');
  return days;
}

function main() {
  const {rows,books}=JSON.parse(readFileSync(0,'utf8'));
  const tape=rows.map(row=>({...row,bars:row.bars.map(([minute,open,high,low,close,volume])=>({minute,open,high,low,close,volume}))}));
  const days=plans=>tape.map((row,i)=>{
    const {allow,plan}=plans[i];
    return plan?.buys?{...row,hold:plan}:plan?{...row,allow,r5:plan}:{...row,missingDecision:true};
  });
  // The days after the registration start with an empty account, so no trade of the look back reaches them.
  console.log(JSON.stringify(Object.fromEntries(Object.entries(books).map(([id,{plans,forward}])=>{
    const all=days(plans);
    return [id,[...book(all.slice(0,forward)),...book(all.slice(forward))]];
  }))));
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) main();
