// Local hypothetical orders only. No remote store, authorization or broker paths.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {PAPER_SIZING, pointBBudget, pointBPolicy, researchReplay} from './point_b_agentic.mjs';
import {validPlanOpinion, adjustedLadder} from '../dashboard/swing/policy-lab/runtime/order-plans.mjs';
import {validateLadder} from '../dashboard/swing/policy-lab/capital-ladder.mjs';
import {prepareReplay} from '../dashboard/swing/policy-lab/runtime/market.mjs';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';

const p = pointBPolicy();
const capital = POINT_A.initialCapital;
function check(ok) { if (!ok) throw Error('INVALID_LOCAL_PLAN'); }

export function plan(answer, ids) {
  check(answer && ['LOW','MEDIUM','HIGH'].includes(answer.risk));
  check(answer.risk!=='HIGH' || answer.action==='AVOID');
  check(answer.weights?.[6]===0 && validPlanOpinion(answer,ids.map(id=>({id})),p));
  check(typeof answer.warning==='string' && answer.warning.trim() && answer.warning.length<=1000);
  check(Array.isArray(answer.links) && answer.links.length<=10 && answer.links.every(link=>{
    const u=new URL(link);
    return u.protocol==='https:' && !u.username && !u.password && link.length<=1000;
  }));
  const adjusted=adjustedLadder(p,answer);
  validateLadder({...p,...adjusted});
  return {status:answer.action,...adjusted};
}

export function prepared(dataset) {
  check(dataset.ticker==='010060');
  const result=[];
  // One previous session overlaps the Policy Lab 150-day input limit.
  // Point B uses only bars, completeness and the last complete prior price.
  for (let i=0;i<dataset.sessions.length-1;i+=149) {
    const sessions=dataset.sessions.slice(i,i+150);
    const {search,validation}=prepareReplay({...dataset,sessions,validationStart:sessions[1][0]});
    result.push(...(i ? validation : search.concat(validation)));
  }
  check(result.length>=2 && result.length===dataset.sessions.length);
  return result;
}

export function preview(days, previous, answer, ids) {
  const last=days.at(-1);
  check(last.complete && last.close>0);
  const history=new Map();
  for (const {date} of days) {
    if (previous[date]) history.set(date,{
      ...plan(previous[date].answer,previous[date].ids),sizing:previous[date].sizing,
    });
  }
  const {cash,shares,position}=researchReplay(days,history).account;
  const inventory={cash,shares,average:position?.avg??null,stage:position?.stage??0,
    soldTargets:position?.sold??0,holdingDays:position ? days.length-position.day : 0};
  if (!answer) return inventory;
  const op=plan(answer,ids);
  const buys=[];
  const anchor=position?.anchor??last.close;
  const weights=position?.weights??op.weights;
  const budget=pointBBudget(cash,position,PAPER_SIZING);
  let balance=cash;
  if (op.status==='ALLOW' && !position?.sold) {
    for(let i=inventory.stage;i<6;i++) {
      const limit=Math.floor(anchor*(1-op.entryDip/100)*(1-op.spacing/100)**i/500)*500;
      if(limit<=0 || limit>last.close) break;
      const unit=limit*(1+(p.fee+p.slip)/10000);
      const qty=Math.floor(Math.min(balance,budget*weights[i]/100)/unit);
      if(!qty) break;
      buys.push({stage:i+1,limit,weight:weights[i],qty});
      balance-=qty*unit;
    }
  }
  const basis=position?.avg??buys[0]?.limit;
  const sells=basis ? op.targets.slice(inventory.soldTargets).map(t=>Math.ceil(basis*(1+t/100)/500)*500) : [];
  const seed={cash,shares,position:position?{...position,age:inventory.holdingDays}:null};
  return {decisionEligible:false,mode:'PAPER_ONLY',sizing:PAPER_SIZING,seed,inventory,anchor,priorClose:last.close,buys,sells,
    basis:position?'POSITION_AVERAGE':'IF_FIRST_LIMIT_FILLED',stopAfterStage6Pct:p.stop,maxDays:p.maxHoldDays,op};
}

// Conservative marked equity (including liquidation cost). Omit ambiguous order-bar
// extrema from excursions and treat a remaining open position separately.
export function stats(days, run, stress=false, onClose=null) {
  let peak=capital, drawdown=0, equity=capital, cash=capital, shares=0, cost=0, proceeds=0;
  let high=null, low=null, opened, cursor=0;
  const trades=[];
  const exit=1-(p.fee+p.tax+(stress?40:p.slip))/10000;
  for (const d of days) for (const b of d.bars) {
    let changed=false;
    while (run.events[cursor]?.date===d.date && run.events[cursor].minute===b.minute) {
      const e=run.events[cursor++];
      changed=true;
      if(e.side==='buy') {
        if(!shares) opened=d.date;
        cost+=cash-e.cash;
        shares+=e.qty;
      } else {
        shares-=e.qty;
        proceeds+=e.cash-cash;
        if(!shares) {
          trades.push({opened,closed:e.date,reason:e.reason,net:100*(proceeds/cost-1),pnl:proceeds-cost,
            maxFavorable:high,maxAdverse:low});
          cost=proceeds=0;
          high=low=null;
        }
      }
      cash=e.cash;
    }
    if(shares && !changed) {
      high=Math.max(high??-Infinity,100*((proceeds+shares*b.high*exit)/cost-1));
      low=Math.min(low??Infinity,100*((proceeds+shares*b.low*exit)/cost-1));
    }
    equity=cash+shares*b.close*exit;
    if (onClose && b===d.bars.at(-1)) onClose(d.date,100*(equity/capital-1));
    peak=Math.max(peak,equity);
    drawdown=Math.max(drawdown,100*(1-equity/peak));
  }
  check(cursor===run.events.length && Math.abs(100*(equity/capital-1)-run.net)<1e-7);
  const net=trades.map(t=>t.net);
  const wins=net.filter(x=>x>0), losses=net.filter(x=>x<0);
  const mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
  return {net:run.net,drawdown,count:net.length,wins:wins.length,losses:losses.length,
    winRate:net.length?wins.length/net.length*100:null,avgWin:mean(wins),avgLoss:mean(losses),
    payoff:wins.length&&losses.length?-mean(wins)/mean(losses):null,
    withoutBestPnlPct:wins.length?run.net-100*Math.max(...trades.map(t=>t.pnl))/capital:null,
    shares,orders:run.orders.length,entries:run.events.filter(e=>e.side==='buy').length,trades};
}

export function evaluate(dataset,answers) {
  const days=prepared(dataset);
  const plans=new Map(), missing=[],invalid=[],actions={};
  for (const d of days.slice(1)) {
    const a=answers[d.date];
    if(!a){missing.push(d.date);continue;}
    check(a.links.length===0);
    try { plans.set(d.date,plan(a,['PRICE'])); }
    catch { invalid.push(d.date); continue; }
    actions[a.action]=(actions[a.action]??0)+1;
  }
  function compare(slice,stress) {
    const base=stats(slice,researchReplay(slice,null,stress),stress);
    const trial=missing.length?null:stats(slice,researchReplay(slice,plans,stress),stress);
    return {base,trial};
  }
  return {from:days[0].date,to:days.at(-1).date,days:days.length,actions,missing,
    invalid,mode:'PRICE_ONLY_RESEARCH',observedAgentReturn:null,decisionEligible:false,
    normal:compare(days,false),stress:compare(days,true),lastFive:compare(days.slice(-5),false)};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const input=JSON.parse(readFileSync(0,'utf8'));
  const result=input.mode==='study'?evaluate(input.dataset,input.answers):
    preview(prepared(input.dataset),input.previous,input.answer,input.ids);
  console.log(JSON.stringify(result));
}
