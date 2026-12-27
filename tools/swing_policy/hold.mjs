// Paper book of swing-policy-v4: fixed buying places, sales only above the average price, no price stop and no last day.
// Fills, price steps, whole shares, costs and the order inside a minute are those of tools/r5_paper.mjs. Pure function.
// The loss limits of the live program are stops, so they do not exist here.
import {POINT_A} from '../../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {pointBPolicy,researchLimit} from '../point_b_agentic.mjs';
import {ahead} from '../r5_paper.mjs';

const check=ok=>{if(!ok) throw Error('INVALID_HOLD_PAPER');};
const p=pointBPolicy(), fee=p.fee/10000, tax=p.tax/10000, slip=p.slip/10000;
const PENETRATION=.999;             // a resting buy needs a trade below its price, as in the R5 book

// rows: {date, priorCompleteClose, sessionStartMinute, continuousLast, bars, hold:{first,buys,ladder,sells,trail,width,rest}}
export function replayHold(rows) {
  const events=[], days=[];
  let cash=POINT_A.initialCapital, shares=0, position=null, completed=0;
  for(const [i,{date,priorCompleteClose:prior,bars,continuousLast,sessionStartMinute:start,hold}] of rows.entries()) {
    check((!i || date>rows[i-1].date) && Number.isFinite(prior) && prior>0 && bars.at(-1)?.minute===continuousLast);
    const {first,buys,ladder,sells,trail,width,rest}=hold;
    check(buys?.length>1 && (width===null || width>=0) && typeof rest==='boolean');
    // The average price holds the cost of buying. A sale lowers the shares and leaves the average alone.
    const cost=()=>position.avg*(1+fee+slip);
    const offer=({gain,part})=>({gain,part,price:researchLimit(cost()*(1+gain/100),true)});
    const state=()=>position && {exit:position.exit,sell:position.exit || !sells.length?null:offer(sells[position.sold]),
      steps:buys.map(({at,weight},n)=>({at,weight,price:position.places[n],done:n<position.stage}))};
    const plan=state();
    // The sales of a day are fixed in the morning, so shares bought today are never sold today.
    let left=shares, blocked=false, added=false;
    const offers=!position || position.exit?[]:sells.slice(position.sold).map(step=>{
      const qty=Math.ceil(left/step.part);
      left-=qty;
      return {...offer(step),qty};
    });
    // One buy a minute, in the order of the places. A place stays open until it is bought, also when the price is already below it.
    const order=open=>{
      const n=position?.stage??0;
      if(rest || blocked || position?.exit || n===buys.length) return null;
      const byDay=n>0 && ladder==='days';
      if(byDay?i-position.day<buys[n].at:!n && width===null) return null;
      const limit=byDay?open:n?position.places[n]:researchLimit(prior*(1-first*width/100));
      if(!byDay && limit<prior*.7) return null;     // the exchange refuses a price below the daily limit
      const qty=Math.floor(Math.min(cash,(position?.money??cash)*buys[n].weight/100)/(limit*(1+fee+slip)));
      return qty>0?{limit,qty,byDay}:null;
    };
    const sell=(minute,qty,price,reason)=>{
      cash+=qty*price*(1-fee-tax-slip);
      shares-=qty;
      events.push({date,minute,side:'sell',price,qty,cash,reason});
      if(!shares) { position=null; completed++; blocked=true; }
    };
    for(const {minute,open,high,low,volume} of bars) {
      if(minute<start || !(volume>0)) continue;     // without a trade everything waits for the next minute
      if(position?.exit) { sell(minute,shares,open,'TRAIL'); continue; }
      const buy=order(open);
      if(buy && (buy.byDay || low<=buy.limit*PENETRATION)) {
        const price=Math.min(buy.limit,open);
        position??={day:i,money:cash,avg:0,stage:0,sold:0,best:0,exit:false,
          places:buys.map(({at},n)=>!n?price:ladder==='days'?null:
            researchLimit(ladder==='below'?price*(1-at/100):prior*(1-Math.min(90,at*width)/100)))};
        position.avg=(position.avg*shares+price*buy.qty)/(shares+buy.qty);
        position.stage++;
        shares+=buy.qty;
        cash-=buy.qty*price*(1+fee+slip);
        added=true;
        events.push({date,minute,side:'buy',price,qty:buy.qty,cash});
        continue;
      }
      while(offers.length && high*(1-slip)>=offers[0].price) {
        const {qty,price}=offers.shift();
        if(!qty) continue;
        position.sold++;
        sell(minute,qty,price,'TARGET');
      }
    }
    if(position) {
      const {close}=bars.at(-1);
      if(added) position.sold=0;
      position.best=Math.max(position.best,close);
      position.exit||=trail!==null && position.best>cost()*(1+trail.arm/100) && close<position.best*(1-trail.drop/100) &&
        ahead(shares,position.avg,close);
    }
    days.push({plan,next:state()});
  }
  const mark=rows.at(-1).bars.at(-1).close;
  return {events,days,completed,account:{cash,shares,position},net:100*((cash+shares*mark*(1-fee-tax-slip))/POINT_A.initialCapital-1)};
}
