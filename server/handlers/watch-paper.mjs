// Read-only projections. An unverified ledger must never produce a performance graph.
import {createHash} from 'node:crypto';
import {readFile,lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {candles,groupBars} from '../../dashboard/swing/gui/model.mjs';

function requireValue(ok) { if(!ok) throw Error('WATCH_LEDGER_MISMATCH'); }
const equal=(x,y,epsilon=1e-6)=>Number.isFinite(x) && Number.isFinite(y) && Math.abs(x-y)<epsilon;
const date=d=>typeof d==='string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(d).toJSON()?.slice(0,10)===d;
const positive=n=>Number.isFinite(n) && n>0;
const mean=items=>items.length?items.reduce((a,b)=>a+b,0)/items.length:null;

export async function sessions(dir,ticker,s) {
  const file=join(dir,'minutes.json');
  const stat=await lstat(file);
  requireValue(stat.isFile() && stat.size<=5_000_000 && s.ticker===ticker && s.status==='COMPLETE' &&
    s.mode==='PRICE_ONLY_RESEARCH' && s.retrospective===true && s.decisionEligible===false && !s.synthetic);
  const buf=await readFile(file);
  requireValue(createHash('sha256').update(buf).digest('hex')===s.source);
  const data=JSON.parse(buf), rows=data.sessions;
  requireValue(data.ticker===ticker && data.version===1 && !data.synthetic &&
    rows.length===s.coverage.sessions && rows.length===s.days && rows.length<=500 &&
    rows[0][0]===s.from && rows.at(-1)[0]===s.to);
  let count=0;
  for(const [i,[day,bars]] of rows.entries()) {
    requireValue(date(day) && (!i || day>rows[i-1][0]) && Array.isArray(bars) && bars.length>0 && bars.length<=1440);
    count+=bars.length;
    for(const b of bars) requireValue(Array.isArray(b) && b.length===6 && typeof b[0]==='string' &&
      Number.isFinite(b[5]) && b[5]>=0);
  }
  requireValue(count===s.coverage.bars && candles(rows).length===count);
  return rows;
}

// Reconcile one whole-share account in chronological order. Historical prices are before
// slippage, while daily replay prices already contain execution slippage.
function account(prices,events,costs,daily,marks=prices) {
  const {capital,feeBps,sellTaxBps,slipBps}=costs;
  requireValue(positive(capital) && [feeBps,sellTaxBps,slipBps].every(n=>Number.isFinite(n)&&n>=0&&n<10000));
  const fee=feeBps/1e4,tax=sellTaxBps/1e4,slip=slipBps/1e4;
  const fills=[],curve=[],settlements=[];
  let cash=capital,held=0,peak=capital,drawdown=0,cursor=0,opened,basis,invested;
  // Match historical fills at their minute and retain intraday peaks and troughs.
  // Only the final observation of each session belongs in the daily chart.
  for (const [i,{date,close,key}] of marks.entries()) {
    while(events[cursor]?.date===date && (daily || date+events[cursor].time===key)) {
      const event=events[cursor++];
      const {price,side,time,reason}=event;
      requireValue(positive(price) && ['buy','sell'].includes(side));
      const buying=side==='buy';
      const rate=buying?1+fee:1-fee-tax;
      const unit=price*(daily?rate:rate+(buying?slip:-slip));
      const shares=daily?(buying?Math.floor(cash/unit):held):event.qty;
      requireValue(Number.isSafeInteger(shares) && shares>0 && unit>0);
      if (buying) {
        if (!held) { opened=date; basis=cash; invested=0; }
        invested+=unit*shares;
        cash-=unit*shares;
        held+=shares;
      } else {
        cash+=unit*shares;
        held-=shares;
        if (!held) {
          const pnl=cash-basis,net=pnl/invested*100;
          if (daily) requireValue(equal(net,event.net,0.001));
          settlements.push({opened,closed:date,pnl,net});
        }
      }
      requireValue(held>=0 && cash>=-0.0001 && Number.isFinite(cash) && (daily || equal(cash,event.cash,0.01)));
      fills.push({date,time,price,shares,side,reason:typeof reason==='string'?reason.slice(0,40):null});
    }
    const equity=cash+held*close*(daily?(1-slip)*(1-fee-tax):1-fee-tax-slip);
    requireValue(positive(equity));
    peak=Math.max(peak,equity);
    drawdown=Math.max(drawdown,100*(1-equity/peak));
    if(marks[i+1]?.date!==date) curve.push({date,net:100*(equity/capital-1)});
  }
  requireValue(cursor===events.length);
  const returns=settlements.map(t=>t.net);
  const wins=returns.filter(n=>n>0), losses=returns.filter(n=>n<0);
  const avgWin=mean(wins), avgLoss=mean(losses);
  return {prices,curve,fills,settlements,net:curve.at(-1).net,drawdown,held,capital,
    count:returns.length,wins:wins.length,losses:losses.length,avgWin,avgLoss,
    winRate:returns.length?100*wins.length/returns.length:null,payoff:avgLoss && avgWin?avgWin/-avgLoss:null};
}

export function dailyRun(row,summary,bars) {
  requireValue(row.mode==='DAILY_RSI_RESEARCH' && row.version===1 && row.status==='COMPLETE' &&
    summary?.status!=='ERROR' && row.as_of===summary?.asOf && row.days>=32 && row.days<=121 &&
    row.days===bars.length && row.bars.length===bars.length && row.end===summary.daily.through);
  const prices=bars.toReversed().map(({day,payload:p},i)=>{
    const values=row.bars[i];
    requireValue(day===values[0] && ['open','high','low','close'].every((k,j)=>p[k]===values[j+1]));
    return {date:day,open:p.open,high:p.high,low:p.low,close:p.close};
  });
  const policy=row.policy;
  requireValue(row.start===prices[30].date && policy.fee_bps===10 && policy.sell_tax_bps===20 &&
    policy.slippage_bps===10 && policy.rsi_ceiling===45 && policy.three_day_dip_pct===2 &&
    policy.stop_loss_pct===3 && policy.take_profit_pct===5 && policy.max_hold_days===3);
  const events=[];
  let last=-1;
  for (const t of [...row.trades,...(row.position?[row.position]:[])]) {
    const i=prices.findIndex(p=>p.date===t.entry_date);
    requireValue(i>30 && i>last && prices[i-1].date===t.signal_date &&
      equal(t.entry_price,prices[i].open*1.001,0.001));
    events.push({date:t.entry_date,price:t.entry_price,side:'buy',time:null,reason:'POLICY_SIGNAL'});
    if(t!==row.position) {
      last=prices.findIndex(p=>p.date===t.exit_date);
      requireValue(last>=i && last-i<=policy.max_hold_days);
      events.push({date:t.exit_date,price:t.exit_price,side:'sell',time:null,reason:t.exit_reason,net:t.net_return_pct});
    }
  }
  const run=account(prices.slice(30),events,{capital:10000000,feeBps:10,sellTaxBps:20,slipBps:10},true);
  requireValue(Boolean(row.position)===Boolean(run.held));
  return {...run,id:'daily',dailyOnly:true,observed:row.days};
}

export async function archiveRuns(dir,ticker,s,audit,variants=null) {
  requireValue(audit.source===s.source && s.completed===s.expected && s.expected>0 &&
    s.execution==='krx-equities-v1' && s.version===1);
  const rows=await sessions(dir,ticker,s);
  if(s.candidateId===384872) {
    requireValue(rows.every(([day])=>Object.hasOwn(audit.audit.plans,day)));
  }
  const minutes=candles(rows);
  const prices=groupBars(minutes,'date').map(({date,open,high,low,close})=>({date,open,high,low,close}));
  const keys=new Set(minutes.map(m=>m.key));
  const runs=[];
  for(const band of ['normal','stress']) {
    const stress=band==='stress';
    const book=stress?audit.audit.stressFills:audit.audit.fills;
    const order=s.candidateId===384872?['candidate','fixed']:['fixed','candidate'];
    const entries=variants?variants.flatMap((v,i)=>v[band]?[[v.key??'s1-'+i,v[band].metrics,v[band].fills]]:[]):
      order.map(key=>[key,s[band][key],book[key]]);
    for(const [key,stats,fills] of entries) {
      let prior='';
      const events=fills.map(f=>{
        requireValue(Number.isSafeInteger(f.minute) && date(f.date));
        const time=[Math.floor(f.minute/60),f.minute%60,0].map(x=>String(x).padStart(2,'0')).join('');
        requireValue(keys.has(f.date+time) && prior<=f.date+time);
        prior=f.date+time;
        return {...f,time};
      });
      const run=account(prices,events,{...s.costs,slipBps:stress?s.costs.stressSlipBps:s.costs.slipBps},false,minutes);
      requireValue(run.count===stats.count && run.held===stats.shares && run.wins===stats.wins &&
        run.losses===stats.losses && run.count===stats.trades.length && equal(run.net,stats.net) &&
        equal(run.drawdown,stats.drawdown) && events.filter(f=>f.side==='buy').length===stats.entries);
      for(const [i,t] of run.settlements.entries()) {
        const saved=stats.trades[i];
        requireValue(t.opened===saved.opened && t.closed===saved.closed && equal(t.pnl,saved.pnl,0.01) && equal(t.net,saved.net));
      }
      runs.push({...run,id:band+'-'+key});
    }
  }
  return runs;
}
