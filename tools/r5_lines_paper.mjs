// R5-LINES, paper only: one to five buys at the prices of the evening answer and one price that sells everything.
// The fills are those of replayR5 in r5_paper.mjs. No broker, model or approval is reachable from here.
import {pointBPolicy,researchLimit} from './point_b_agentic.mjs';

const p=pointBPolicy(), fee=p.fee/10000, slip=p.slip/10000;

function terms(plan) {
  const {action,close,prices,weights,sell,hold,targets,sixthIsStop}=plan??{};
  const price=x=>Number.isInteger(x) && x>0 && researchLimit(x)===x;
  const ok=['KEEP','NO_ENTRY'].includes(action) || action==='BUY' && close>0 && prices.length>0 && prices.length<6 &&
    prices.every((x,i)=>price(x) && x<=close && x>=close*.7 && (!i || x<prices[i-1])) && price(sell) && sell<prices.at(-1) && sell>=close*.7 &&
    weights.length===prices.length && weights.every(w=>Number.isInteger(w) && w>0) && weights.reduce((a,b)=>a+b)<=100 &&
    Number.isInteger(hold) && hold>=2 && hold<=10 && targets.length===0 && sixthIsStop===true;
  if(!ok) throw Error('INVALID_R5_LINES_PAPER');
  return plan;
}

// A position keeps the plan of its entry day. A later evening only decides whether the remaining buys stay.
function restingBuys({cash,shares,position},{priorCompleteClose:prior,allow,plan}) {
  const {action,close,prices,weights}=terms(position?.plan??plan), orders=[];
  if(!allow || action!=='BUY') return orders;
  const equity=cash+shares*prior;
  let left=cash;
  for(let i=position?.stage??0;i<prices.length;i++) {
    // The answer was given against the close of the closing auction, the later days against the last continuous minute.
    if(prices[i]>(position?prior:close) || prices[i]<prior*.7) break;
    const unit=prices[i]*(1+fee+slip), qty=Math.floor(Math.min(left,equity*weights[i]/100)/unit);
    if(!qty) break;
    orders.push({stage:i+1,limit:prices[i],qty});
    left-=unit*qty;
  }
  return orders;
}

const exitTerms=({plan},_,age)=>({stop:plan.sell,lastDay:age+1>=plan.hold,atOpen:age+1>plan.hold,target:null});

export const LINES={terms,restingBuys,exitTerms};
