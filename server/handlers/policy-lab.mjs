// Read-only view of the policies that run side by side. tools/swing_policy calculated and stored every result once a day.
import {lstat} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ladderFills,roundTrips} from '../../dashboard/swing/gui/model.mjs';
import {tally} from '../../tools/swing_policy/lab.mjs';
import {pointBPolicy} from '../../tools/point_b_agentic.mjs';
import {todayPlan} from './r5-plan.mjs';
import {paperState} from './selected-paper.mjs';
import {lookup,registry} from './watch-summary.mjs';

const REFERENCE='R5', FIXED='R5F';      // the live policy and the fixed distances it has to beat
// `idle` counts the days without a morning plan or without the prices a formula needs. They never buy.
const NOTHING=['NO_PLAN','NO_RANGE','NO_MEAN'];
const LADDERS=['swing-policy-v2','swing-policy-v3','swing-policy-v4','swing-policy-v5'];       // the same names as in tools/swing_policy/contract.py
// The live policy and the formula it has to beat always stand first.
const place=({id})=>[REFERENCE,FIXED].includes(id)?[REFERENCE,FIXED].indexOf(id):2;
const over=(a,b)=>a===null || !b?null:a/b;
const period=(from,to,{days,net,drawdown,count,winRate,avgWin,avgLoss,payoff,open,stopped},idle)=>
  ({from,to,days,idle,net,drawdown,count,winRate,avgWin,avgLoss,payoff,open,stopped});

// Only swing-policy-v5 has buys for each symbol. Behind this every policy has one list, as in rules_of() of contract.py.
const rulesOf=({contract,rules},ticker)=>contract==='swing-policy-v5'?{...rules,buys:rules.buys[ticker]}:rules;

// The trade that is still open at the end of these days, valued after the cost of selling. Swing-policy-v4 never sells at
// a loss, so its finished trades alone would look far too good. Null: nothing is held. A field nobody knows is null.
function openTrade(rows,{buys,keep}) {
  const {total,mark}=rows.at(-1), {fee,tax,slip}=pointBPolicy();
  if(total.open===false) return null;
  const of=keep?{keep:true}:{};         // the weights are then percent of what is left
  const trip=roundTrips(ladderFills(rows.flatMap(({date,fills})=>fills.map(fill=>({date,...fill})))))?.[0];       // the newest first
  if(!trip || trip.closed) return {net:null,days:null,bought:null,places:buys.length,weight:null,...of};
  const net=100*((trip.received+trip.balances.at(-1)*mark*(1-(fee+tax+slip)/10000))/trip.paid-1);
  const bought=trip.rows.filter(fill=>fill.side==='buy').length;        // the places are bought in their order, one fill each
  return {net:Number.isFinite(net)?net:null,days:rows.filter(row=>row.date>=trip.rows[0].date).length,bought,places:buys.length,
    weight:buys.slice(0,bought).reduce((sum,step)=>sum+step.weight,0),...of};
}

// The shares that are bought once and never sold, apart from every trade. They are in the return of the account.
function keptShares(rows) {
  const day=rows.find(row=>row.fills.some(fill=>fill.reason==='KEEP'));
  if(!day) return {state:rows.some(row=>row.unkept)?'small':'waiting',price:null,days:null,net:null};
  const {price,qty,cost}=day.fills.find(fill=>fill.reason==='KEEP'), {fee,tax,slip}=pointBPolicy(), {mark}=rows.at(-1);
  const net=Number.isFinite(mark) && Number.isFinite(cost)?100*(qty*mark*(1-(fee+tax+slip)/10000)/(price*qty+cost)-1):null;
  return {state:'bought',price,days:rows.length-rows.indexOf(day),net};
}
// What the pages say about a policy without a stop next to its finished trades.
const holding=(rows,rules)=>({held:openTrade(rows,rules),...(rules.keep?{kept:keptShares(rows)}:{})});

function read(file,ticker) {
  const db=new DatabaseSync(file,{readOnly:true,timeout:1000});
  try {
    if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='lab'").get()) return null;
    const policies=db.prepare('SELECT body,(SELECT min(at) FROM runs r WHERE r.id=p.id) AS at FROM policies p ORDER BY rowid').all()
      .map(({body,at})=>({...JSON.parse(body),registered:at})).filter(p=>LADDERS.includes(p.contract));
    const days=db.prepare(`SELECT id,revision,body FROM lab l WHERE ticker=? AND revision=
      (SELECT max(revision) FROM lab WHERE id=l.id AND ticker=l.ticker AND day=l.day) ORDER BY day`).all(ticker)
      .map(({id,revision,body})=>({id,revision,...JSON.parse(body)}));
    const checked=db.prepare('SELECT at,through,waiting,reason FROM lab_runs WHERE ticker=? ORDER BY rowid DESC LIMIT 1').get(ticker);
    const after=db.prepare(`SELECT id,ticker,day,json_extract(body,'$.total') AS total FROM lab l WHERE json_extract(body,'$.phase')='forward'
      AND revision=(SELECT max(revision) FROM lab WHERE id=l.id AND ticker=l.ticker AND day=l.day) ORDER BY day`).all()
      .map(row=>({...row,total:JSON.parse(row.total)}));
    return {policies:policies.filter(p=>p.tickers.includes(ticker)).map(p=>({...p,rules:rulesOf(p,ticker)})),all:policies,after,days,checked:checked?{...checked}:null};
  } finally { db.close(); }
}

// The live policy is not calculated a second time: its finished days come from its own paper book.
async function reference(root,ticker,today,now) {
  const book=(await paperState(root,ticker))?.items.find(row=>row.policy==='r5')?.book;
  const days=(book?.days??[]).filter(day=>day.status==='MARKED'), to=days.at(-1)?.date;
  const fills=(book?.fills??[]).filter(fill=>fill.date<=to).reverse();
  const plan=await todayPlan(join(dirname(root),'prism-r5'),ticker,today,now,()=>null);
  return {days,fills,forward:to?period(days[0].date,to,{...tally(days.map(day=>day.net),fills),
    open:days.at(-1).shares>0,stopped:fills.some(fill=>fill.reason==='TOTAL_LOSS')},days.filter(day=>day.decisionStatus==='MISSING').length):null,
    next:plan.state==='ok'?{date:today,first:plan.stages[0].level,last:plan.stages[5].level,allow:plan.status==='ALLOW',
      reason:plan.status==='ALLOW'?null:'AI_WAIT'}:plan.state==='missing'?{reason:'MORNING'}:null};
}

// Both sides from their first common day to the last one. What either made before that day is left out.
function difference(fixed,ai) {
  const common=fixed.filter(row=>ai.days.some(day=>day.date===row.date)).map(row=>row.date), from=common[0], through=common.at(-1);
  if(!through) return {from:fixed[0]?.date??null,through:null};
  const part=(days,net)=>{
    const before=days.findLast(day=>day.date<from), last=days.findLast(day=>day.date<=through);
    return 100*((100+net(last))/(100+(before?net(before):0))-1);
  };
  const trades=roundTrips(ai.fills.filter(fill=>fill.date<=through))?.filter(trip=>trip.closed && trip.rows.at(-1).date>=from).length;
  return {from,through,days:common.length,ai:{net:part(ai.days,day=>day.net),count:trades??null},
    fixed:{net:part(fixed,day=>day.total.net),count:fixed.findLast(row=>row.date===through).total.count-(fixed.findLast(row=>row.date<from)?.total.count??0)}};
}

// Every stock with the same share of the money: the average of the accounts, which all start at 100 on the same day.
// A number that one account does not know is unknown for all of them together.
// Swing-policy-v4 and v5 are left out: this table has no room for the open trades, and without them its win rate misleads.
// A stock that only such a policy has does not count as one of the stocks, and its page has no such table.
function thirds(names,policies,after) {
  const tickers=[...new Set(policies.filter(p=>!p.rules.buys).flatMap(p=>p.tickers))].filter(ticker=>names.has(ticker));
  const rows=tickers.length<2?[]:policies.filter(p=>p.rules.distances!=='ai' && !p.rules.buys && tickers.every(ticker=>p.tickers.includes(ticker))).map(({id})=>{
    const own=after.filter(row=>row.id===id), books=tickers.map(ticker=>new Map(own.filter(row=>row.ticker===ticker).map(row=>[row.day,row.total])));
    const days=[...new Set(own.map(row=>row.day))], shared=day=>books.every(book=>book.has(day)), first=days.findIndex(shared);
    if(first<0) return {id,from:null,through:null,days:0};
    const hole=days.findIndex((day,i)=>i>first && !shared(day)), common=days.slice(first,hole<0?days.length:hole), through=common.at(-1);
    const sum=values=>values.every(Number.isFinite)?values.reduce((a,b)=>a+b,0):null;
    const net=day=>{ const total=sum(books.map(book=>book.get(day)?.net)); return total===null?null:total/books.length; };
    const last=books.map(book=>book.get(through)), add=key=>sum(last.map(total=>total?.[key])), nets=common.map(net);
    const mean=(key,side)=>{ const n=add(side); return n?over(sum(last.filter(total=>total[side]).map(total=>Number.isFinite(total[key])?total[key]*total[side]:null)),n):null; };
    const number=key=>last.every(total=>typeof total?.[key]==='boolean')?last.filter(total=>total[key]).length:null;
    const count=add('count'), wins=add('wins'), losses=add('losses'), avgWin=mean('avgWin','wins'), avgLoss=mean('avgLoss','losses');
    return {id,from:common[0],through,days:common.length,net:nets.at(-1),drawdown:nets.includes(null)?null:tally(nets,[]).drawdown,
      count,wins,losses,winRate:wins===null?null:over(100*wins,count),avgWin,avgLoss,payoff:avgWin===null?null:over(avgWin,avgLoss===null?null:-avgLoss),
      held:number('open'),stopped:number('stopped'),each:tickers.map((ticker,i)=>({ticker,name:names.get(ticker),net:sum([last[i]?.net])}))};
  });
  return rows.length?{tickers:tickers.map(ticker=>({ticker,name:names.get(ticker)})),rows:rows.sort((a,b)=>place(a)-place(b))}:null;
}

async function store(root,ticker) {
  const file=join(dirname(root),'prism-swing-policy/policy.sqlite3');
  const stat=await lstat(file).catch(error=>{ if(error.code==='ENOENT') return null; throw error; });
  if(stat && !stat.isFile()) throw Error('INVALID_STORE');
  return stat && read(file,ticker);
}

// The R10F, H1K20, R8, R7 and R6 accounts for the paper filter of the symbol page. The look back before the registration
// and the days after it are two accounts. Without a morning plan the look back says nothing about the AI distances and is left out.
const SHOWN=['R10F','H1K20','R8F','R8F-LS','R8F-3X','R7F','R7A','R6F','R6A'];
export async function labBooks(root,ticker) {
  const saved=await store(root,ticker);
  return SHOWN.flatMap(id=>{
    const policy=saved?.policies.find(p=>p.id===id);
    if(!policy) return [];
    const {rules}=policy, book=phase=>{
      const rows=saved.days.filter(day=>day.id===id && day.phase===phase);
      return rows.length?{...(rules.buys && holding(rows,rules)),total:rows.at(-1).total,shares:rows.at(-1).shares,
        idle:rows.filter(row=>NOTHING.includes(row.plan.reason)).length,fills:rows.flatMap(({date,fills})=>fills.map(fill=>({date,...fill}))),
        days:rows.map(({date,mark,total})=>({date,close:mark,net:total.net}))}:null;
    };
    return [{id,...(rules.buys?{hold:rules}:{distances:rules.distances}),weights:rules.weights??null,ma200:rules.ma200===true,
      lookback:rules.distances==='ai'?null:book('lookback'),forward:book('forward')}];
  });
}

export async function policyLab(root,query,now=Date.now()) {
  const ticker=query.get('ticker');
  if(!/^\d{6}$/.test(ticker??'') || query.size!==1) return {status:400,body:{state:'invalid'}};
  const item=await lookup(root,ticker);
  if(!item) return {status:404,body:{state:'unregistered'}};
  const saved=await store(root,ticker);
  if(!saved?.policies.length) return {status:200,body:{...item,state:'missing',policies:[]}};
  const today=new Date(now+32400000).toISOString().slice(0,10), books=new Map();
  const live=saved.policies.some(p=>p.id===REFERENCE)?await reference(root,ticker,today,now):null;
  const policies=saved.policies.map(({id,note,registered,rules})=>{
    const base={id,note,registered,distances:rules.distances,reference:id===REFERENCE,
      ...(rules.buys && {hold:rules}),winners:rules.holdWinnersUntil?{from:rules.holdDays,until:rules.holdWinnersUntil}:null};
    if(base.reference) return {...base,lookback:null,forward:live.forward,next:live.next,revised:0};
    const days=saved.days.filter(day=>day.id===id);
    books.set(id,days.filter(day=>day.phase==='forward'));
    const part=name=>{
      const rows=days.filter(day=>day.phase===name);
      return rows.length?{...period(rows[0].date,rows.at(-1).date,rows.at(-1).total,rows.filter(row=>NOTHING.includes(row.plan.reason)).length),
        ...(rules.buys && holding(rows,rules))}:null;
    };
    const next=days.at(-1)?.next;
    // Without a run for the newest close the plan on file belongs to a day that is over.
    return {...base,lookback:part('lookback'),forward:part('forward'),next:rules.distances==='ai'?{reason:'MORNING'}:next && next.date>=today?next:null,
      revised:days.filter(day=>day.revision>1).length};
  });
  policies.sort((a,b)=>place(a)-place(b));
  return {status:200,body:{...item,state:'ok',today,checked:saved.checked,policies,
    thirds:item.left || saved.policies.every(p=>p.rules.buys)?null:thirds(new Map((await registry(root)).map(row=>[row.ticker,row.name])),saved.all,saved.after),
    compared:live && books.has(FIXED)?[REFERENCE,FIXED]:null,gap:live && books.has(FIXED)?difference(books.get(FIXED),live):null}};
}
