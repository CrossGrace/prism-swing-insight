// R5 paper book: the ladder and exits of tools/swing_live_r5.py, filled by the minute rules of the other paper books.
// No broker, model or approval is reachable from here. tests/test_selected_paper.py compares both ladders and exits.
import {holdExitWindow,pointBPolicy,researchLimit} from './point_b_agentic.mjs';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';

const check=ok=>{if(!ok) throw Error('INVALID_R5_PAPER');};
const p=pointBPolicy(), fee=p.fee/10000, tax=p.tax/10000, slip=p.slip/10000;
const PENETRATION=.999;             // a resting buy needs a trade below its price, as in the R4 book
const DAY_LOSS=.05, TOTAL_LOSS=.1;  // the live limits

function terms(plan) {
  const up=(list,low,high)=>list.every((x,i)=>Number.isFinite(x) && x>=low && x<=high && (!i || x>list[i-1]));
  check(plan?.levels?.length===6 && up(plan.levels,1,90));
  check(plan.weights?.length===6 && plan.weights.every(w=>Number.isInteger(w) && w>0) && plan.weights.reduce((a,b)=>a+b)<=100);
  check([0,3].includes(plan.targets?.length) && up(plan.targets,.5,29));
  check(plan.stop>=2 && plan.stop<=15 && [1,6].includes(plan.stopFrom));
  check(Number.isInteger(plan.hold) && plan.hold>=2 && plan.hold<=10 && ['open','close'].includes(plan.exitAt));
  // Research option, never set by a saved morning plan: five buys, and the sixth price sells everything.
  check([undefined,true].includes(plan.sixthIsStop));
  // Research option as well: from day `hold` on a trade that is ahead may stay, at the longest until this later day.
  const until=plan.holdWinnersUntil;
  check(until===undefined || Number.isInteger(until) && until>=11 && until<=60 && !plan.targets.length && plan.exitAt==='close');
  return plan;
}

// Would selling everything now leave more than the shares cost, with every cost of this book on both sides? Equal is not more.
// Whole won times 10,000, so the border is exact. Only for a position without partial sales.
export const ahead=(shares,avg,price)=>
  Math.round(shares*price*(10000-p.fee-p.tax-p.slip))>Math.round(shares*avg*(10000+p.fee+p.slip));

// Stages that are not filled yet, sized from marked equity at the open. A later plan can only stop further buys.
export function restingBuys({cash,shares,position},{priorCompleteClose:prior,allow,plan}) {
  if(!allow || position?.sold) return [];
  const {levels,weights,sixthIsStop}=terms(position?.plan??plan), anchor=position?.anchor??prior;
  const equity=cash+shares*prior, orders=[];
  let left=cash;
  check(Number.isFinite(equity) && equity>=0);
  for(let i=position?.stage??0;i<(sixthIsStop?5:6);i++) {
    const limit=researchLimit(anchor*(1-levels[i]/100));
    if(limit>prior || limit<prior*.7) break;      // the exchange refuses a price below the daily limit
    const unit=limit*(1+fee+slip), qty=Math.floor(Math.min(left,equity*weights[i]/100)/unit);
    if(!qty) break;
    orders.push({stage:i+1,limit,qty});
    left-=unit*qty;
  }
  return orders;
}

export function exitTerms({plan,avg,stage,sold,anchor},shares,age) {
  terms(plan);
  const n=plan.targets.length, i=Math.min(sold,n-1), end=plan.holdWinnersUntil??plan.hold;
  return {stop:plan.sixthIsStop?researchLimit(anchor*(1-plan.levels[5]/100)):
    stage>=plan.stopFrom?Math.round(avg*(1-plan.stop/100)*1e6)/1e6:null,
    lastDay:age+1>=end, atOpen:plan.exitAt==='open' || age+1>end,
    target:n?{stage:i+1,price:researchLimit(avg*(1+plan.targets[i]/100),true),qty:Math.ceil(shares/(n-i))}:null};
}

export function replayR5(rows) {
  const events=[];
  let cash=POINT_A.initialCapital, shares=0, position=null, completed=0, ended=false;
  const value=price=>cash+shares*price*(1-fee-tax-slip);
  for(const [i,row] of rows.entries()) {
    const {date,priorCompleteClose:prior,bars,continuousLast,sessionStartMinute:start,missingDecision}=row;
    check((!i || date>rows[i-1].date) && Number.isFinite(prior) && prior>0 && [919,979].includes(continuousLast));
    check(bars.at(-1)?.minute===continuousLast || i===rows.length-1 && (!bars.length || bars.at(-1).minute<continuousLast));
    check(missingDecision===true?!row.r5:typeof row.allow==='boolean' && terms(row.r5));
    const [expiry,last]=holdExitWindow(row,'comparison'), dayBase=value(prior);
    const age=position?i-position.day:0;
    // A last day that was missed is sold at the first chance of the next one, before any further buy.
    const atOpen=position && (({lastDay,atOpen})=>lastDay && atOpen)(exitTerms(position,shares,age));
    // A winner that is kept after day `hold` is looked at once a day, at the last trade of the closing minutes.
    // A day without a trade there, or a day that is not over yet, decides nothing.
    const kept=position?.plan.holdWinnersUntil && age>=position.plan.hold;
    const look=bars.at(-1)?.minute===last?bars.findLast(bar=>bar.volume>0 && bar.minute>=expiry)?.minute:undefined;
    // Without a plan of its own the day never buys. Exits follow the plan of the entry day.
    let orders=ended || atOpen || kept || missingDecision?[]:restingBuys({cash,shares,position},{priorCompleteClose:prior,allow:row.allow,plan:row.r5});
    // With the sixth price as the stop, a day that opens at or below it buys nothing: no order may be sold at once.
    const active=position??{plan:row.r5,anchor:prior,avg:0,stage:0,sold:0};
    if(orders.length && active.plan.sixthIsStop &&
      bars.find(bar=>bar.minute>=start && bar.volume>0)?.open<=exitTerms(active,shares,age).stop) orders=[];
    let blocked=ended, pending=null;
    for(const bar of bars) {
      if(bar.minute<start) continue;
      const {minute,open,high,low,close}=bar, liquid=bar.volume>0;
      let bought=null;
      const order=orders[0];
      if(order && liquid && low<=order.limit*PENETRATION) {
        const price=Math.min(order.limit,open);
        position??={plan:row.r5,anchor:prior,day:i,avg:0,stage:0,sold:0};
        position.avg=(position.avg*shares+price*order.qty)/(shares+order.qty);
        position.stage=order.stage;
        shares+=order.qty;
        cash-=order.qty*price*(1+fee+slip);
        orders.shift();
        events.push({date,minute,side:'buy',price,qty:order.qty,cash});
        bought=price;
      }
      const sell=(qty,price,reason)=>{
        orders=[];
        // Without a trade in this minute the sale waits for the next one.
        if(!liquid) { pending={price,reason}; return; }
        pending=null;
        cash+=qty*price*(1-fee-tax-slip);
        shares-=qty;
        events.push({date,minute,side:'sell',price,qty,cash,reason});
        if(!shares) { position=null; completed++; blocked=true; }
      };
      if(position) {
        const {stop,lastDay}=exitTerms(position,shares,i-position.day);
        if(position.exit || pending) {
          const {price=Infinity,reason}=pending??{reason:position.exit};
          sell(shares,Math.min(open,price),reason);
        } else if(atOpen) sell(shares,open,'TIME');
        // After a buy in this minute the price is already at or below the buy price, so the stop cannot sell higher.
        else if(stop!==null && low<=stop) { position.exit='STOP'; sell(shares,Math.min(stop,bought??open),'STOP'); }
        // The look comes after every trade of its minute, so it also counts shares bought in that minute.
        else if(position.plan.holdWinnersUntil) {
          if(minute===look && i-position.day+1>=position.plan.hold && (lastDay || !ahead(shares,position.avg,close))) sell(shares,close,'TIME');
        } else if(!bought && liquid) {
          while(position && position.sold<position.plan.targets.length) {
            const {target}=exitTerms(position,shares,i-position.day);
            if(high*(1-slip)<target.price) break;
            position.sold++;
            sell(target.qty,target.price,'TARGET');
          }
          if(position && lastDay && minute>=expiry && minute<=last) sell(shares,close,'TIME');
        }
      }
      const now=value(close);
      if(now-dayBase<=-DAY_LOSS*dayBase) blocked=true;
      if(now<=(1-TOTAL_LOSS)*POINT_A.initialCapital && !ended) {
        ended=blocked=true;
        if(position) position.exit='TOTAL_LOSS';
      }
      if(blocked) orders=[];
    }
  }
  const last=rows.at(-1), mark=last.bars.at(-1)?.close??last.priorCompleteClose;
  return {events,completed,ended,account:{cash,shares,position},
    net:100*((cash+shares*mark*(1-fee-tax-slip))/POINT_A.initialCapital-1)};
}
