// Paper book of swing-policy-v4: fixed buying places, sales only above the average price, no price stop and no last day.
// Swing-policy-v5 adds shares that are bought once and never sold (`keep`), and a first buy that no longer waits (`wait`).
// Fills, price steps, whole shares, costs and the order inside a minute are those of tools/r5_paper.mjs. Pure function.
// The loss limits of the live program are stops, so they do not exist here.
import {POINT_A} from '../../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {pointBPolicy,researchLimit} from '../point_b_agentic.mjs';
import {ahead} from '../r5_paper.mjs';

const check=ok=>{if(!ok) throw Error('INVALID_HOLD_PAPER');};
const p=pointBPolicy(), fee=p.fee/10000, tax=p.tax/10000, slip=p.slip/10000;
const PENETRATION=.999;             // a resting buy needs a trade below its price, as in the R5 book

// The late first buy of the live R10 (LATE_MINUTES and LATE_HIGHEST in tools/swing_live_a1.py): near the end of continuous
// trading, but not at the upper limit, where nobody sells. The next day tries again.
const LATE_MINUTES=5, LATE_HIGHEST=1.295;

// `shares`, `position` and the weights are those of the ladder alone. `kept` is what `keep` bought, once for the whole book.
// rows: {date, priorCompleteClose, sessionStartMinute, continuousLast, bars, hold:{first,buys,ladder,sells,trail,width,rest,keep,wait}}
export function replayHold(rows) {
  const events=[], days=[];
  let cash=POINT_A.initialCapital, shares=0, position=null, completed=0, kept=null, missed=0;
  for(const [i,{date,priorCompleteClose:prior,bars,continuousLast,sessionStartMinute:start,hold}] of rows.entries()) {
    check((!i || date>rows[i-1].date) && Number.isFinite(prior) && prior>0 && bars.at(-1)?.minute===continuousLast);
    const {first,buys,ladder,sells,trail,width,rest,keep=0,wait=null}=hold;
    check(buys?.length>1 && (width===null || width>=0) && typeof rest==='boolean');
    // The average price holds the cost of buying. A sale lowers the shares and leaves the average alone.
    const cost=()=>position.avg*(1+fee+slip);
    const offer=({gain,part})=>({gain,part,price:researchLimit(cost()*(1+gain/100),true)});
    const state=()=>position && {exit:position.exit,sell:position.exit || !sells.length?null:offer(sells[position.sold]),
      steps:buys.map(({at,weight},n)=>({at,weight,price:position.places[n],done:n<position.stage}))};
    const plan=state();
    // The sales of a day are fixed in the morning, so shares bought today are never sold today.
    let left=shares, blocked=false, added=false, capped=false;
    const offers=!position || position.exit?[]:sells.slice(position.sold).map(step=>{
      const qty=Math.ceil(left/step.part);
      left-=qty;
      return {...offer(step),qty};
    });
    // One buy a minute, in the order of the places. A place stays open until it is bought, also when the price is already below it.
    const order=(open,minute)=>{
      const n=position?.stage??0;
      if(rest || blocked || position?.exit || n===buys.length) return null;
      const byDay=n>0 && ladder==='days';
      const late=!n && wait!==null && missed>=wait-1 && minute>continuousLast-LATE_MINUTES;
      if(late && (capped||=open>=prior*LATE_HIGHEST)) return null;
      if(byDay?i-position.day<buys[n].at:!n && !late && width===null) return null;
      const atOnce=byDay || late, limit=atOnce?open:n?position.places[n]:researchLimit(prior*(1-first*width/100));
      if(!atOnce && limit<prior*.7) return null;     // the exchange refuses a price below the daily limit
      const qty=Math.floor(Math.min(cash,(position?.money??cash)*buys[n].weight/100)/(limit*(1+fee+slip)));
      return qty>0?{limit,qty,atOnce}:null;
    };
    const sell=(minute,qty,price,reason)=>{
      cash+=qty*price*(1-fee-tax-slip);
      shares-=qty;
      events.push({date,minute,side:'sell',price,qty,cash,reason});
      if(!shares) { position=null; completed++; blocked=true; }
    };
    for(const {minute,open,high,low,volume} of bars) {
      if(minute<start || !(volume>0)) continue;     // without a trade everything waits for the next minute
      if(keep && !kept && !rest) {
        // A share that costs more than this part is not bought, and nobody tries again.
        kept={date,qty:Math.floor(POINT_A.initialCapital*keep/100/(open*(1+fee+slip)))};
        cash-=kept.qty*open*(1+fee+slip);
        if(kept.qty) events.push({date,minute,side:'buy',price:open,qty:kept.qty,cash,reason:'KEEP'});
      }
      if(position?.exit) { sell(minute,shares,open,'TRAIL'); continue; }
      const buy=order(open,minute);
      if(buy && (buy.atOnce || low<=buy.limit*PENETRATION)) {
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
    // As waited() in tools/swing_live_a1.py counts: only days on which the first buy was ordered and nothing was bought.
    // A day without such an order changes nothing. Shares, also those sold on this day, start anew.
    if(position || blocked) missed=0;
    else if(order(0,start)) missed++;
    if(position) {
      const {close}=bars.at(-1);
      if(added) position.sold=0;
      position.best=Math.max(position.best,close);
      position.exit||=trail!==null && position.best>cost()*(1+trail.arm/100) && close<position.best*(1-trail.drop/100) &&
        ahead(shares,position.avg,close);
    }
    days.push({plan,next:state()});
  }
  const all=shares+(kept?.qty??0), mark=rows.at(-1).bars.at(-1).close;
  return {events,days,completed,unkept:kept?.qty===0?kept.date:null,account:{cash,shares:all,position},net:100*((cash+all*mark*(1-fee-tax-slip))/POINT_A.initialCapital-1)};
}
