// One symbol for the chart page: daily bars, one day of minutes, the paper books and the live record. Read only.
import {lstat,readFile,readdir} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {locate,newest} from '../../tools/db1_locate.mjs';
import {liveDays} from './live-days.mjs';
import {lastChange,lookup,savedPrices} from './watch-summary.mjs';
import {hasPaper,paperState} from './selected-paper.mjs';
import {labBooks} from './policy-lab.mjs';
import {TICKER as LIVE_TICKER,liveRoot,liveRun,ownFolder} from './live-run.mjs';
import {fixedPlan,heldPlan,hideFirst,planOf,todayPlan} from './r5-plan.mjs';
import {doneBuying,livePolicies,morningPolicies,roundTrips,tradedSide,tripStats} from '../../dashboard/swing/gui/model.mjs';

const BARS=750, MINUTES=800, LIVE_DAYS=120;
const isDay=v=>/^\d{4}-\d\d-\d\d$/.test(v) && new Date(v).toJSON()?.startsWith(v);
const kst=t=>new Date(Date.parse(t)+32400000).toISOString();
const positive=v=>Number.isFinite(v) && v>0?v:null;

// The minute archive holds years, the watchlist store the newest evening. Both are DB1 stores with the same tables.
const stores=root=>[join(dirname(root),'prism-minute-archive','market'),join(root,'market')];

async function open(folder) {
  const file=join(locate(folder),'mi.sqlite3');
  try { if((await lstat(file)).isFile()) return new DatabaseSync(file,{readOnly:true,timeout:1000}); }
  catch(error) { if(error.code!=='ENOENT') throw error; }
}

// The last receipt of a bar counts, and a bar withdrawn later does not come back.
// The index holds the end of a bar. A bar of the range starts at or after `from` and ends at `to` at the latest.
function bars(db,ticker,interval,from,to,limit) {
  return db.prepare(`WITH versions AS (
    SELECT start,ohlcv,confirmed,available,row_number() OVER(PARTITION BY end ORDER BY ${newest(db)}) AS n
    FROM db1_bars WHERE symbol=? AND interval=? AND origin='receipt' AND basis='unadjusted'
    AND start>=? AND start<? AND end>? AND end<=?)
    SELECT start,ohlcv,available FROM versions WHERE n=1 AND confirmed=1 ORDER BY start DESC LIMIT ?`)
    .all(ticker,interval,from,to,from,to,limit).flatMap(row=>{
      const raw=JSON.parse(row.ohlcv), [open,high,low,close,volume]=['open','high','low','close','volume'].map(k=>Number(raw[k]));
      if(![open,high,low,close].every(n=>Number.isFinite(n) && n>0) || !(volume>=0) ||
        low>Math.min(open,close) || high<Math.max(open,close)) return [];
      return [{at:kst(row.start),values:[open,high,low,close,volume],available:row.available}];
    });
}

async function read(root,ticker,interval,from,to,limit) {
  const found=new Map();
  for(const folder of stores(root)) {
    const db=await open(folder);
    if(!db) continue;
    try {
      for(const bar of bars(db,ticker,interval,from,to,limit)) {
        const key=interval==='1d'?bar.at.slice(0,10):bar.at.slice(11,16), old=found.get(key);
        if(!old || old.available<bar.available) found.set(key,bar);
      }
    } finally { db.close(); }
  }
  const rows=[...found].sort(([a],[b])=>a<b?-1:1).slice(-limit);
  return {rows:rows.map(([key,bar])=>[key,...bar.values]),
    asOf:rows.reduce((last,[,bar])=>!last || bar.available>last?bar.available:last,null)};
}

// The first day with minutes. Later days without any answer an empty list.
async function minuteStart(root,ticker) {
  let first=null;
  for(const folder of stores(root)) {
    const db=await open(folder);
    if(!db) continue;
    try {
      const start=db.prepare("SELECT start FROM db1_bars WHERE symbol=? AND interval='1m' ORDER BY end LIMIT 1").get(ticker)?.start;
      if(start && (!first || start<first)) first=start;
    } finally { db.close(); }
  }
  return first && kst(first).slice(0,10);
}

async function ledger(root,day) {
  const file=join(root,day,'events.jsonl');
  const stat=await lstat(file).catch(error=>{ if(error.code==='ENOENT') return null; throw error; });
  if(!stat) return {live:false,policies:[],fills:[],orders:[]};
  if(!stat.isFile() || stat.size>16_000_000 || stat.mode&0o077 || stat.uid!==process.getuid()) throw Error('INVALID_LEDGER');
  // The status page asks every five seconds, and a file of an earlier day never changes.
  const key=stat.mtimeMs+'/'+stat.size, saved=ledgers.get(file);
  if(saved?.key===key) return saved.book;
  // A line that ends in \x18 was torn while it was written and does not count.
  const book=dayBook(day,(await readFile(file,'utf8')).split('\n').filter(line=>line && !line.endsWith('\x18')).map(line=>JSON.parse(line)));
  ledgers.set(file,{key,book});
  return book;
}
const ledgers=new Map();

function dayBook(day,events) {
  const orders=new Map(), fills=[], rates=new Map(), held=new Map(), policies=new Set();
  const policyOf=book=>rates.get(book)?.policy??book.slice(5);      // R6 and R7 write into the book of R5
  const move=(book,side,qty)=>held.set(book,(held.get(book)??0)+(side==='buy'?qty:-qty));
  let live=false;
  for(const e of events) {
    if(!e.book?.startsWith('LIVE/')) continue;
    if(e.type==='session') { rates.set(e.book,e); held.set(e.book,e.position?.qty??0); }
    live=true;
    policies.add(policyOf(e.book));
    if(e.type==='manual') {
      // Trades the user made by hand and confirmed. The executor's own ledger counts them at this point, too.
      const {fee,tax}=rates.get(e.book)??{};
      for(const f of e.fills) {
        const cost=f.amount*(fee+(f.side==='sell'?tax:0));
        if(!isDay(f.date) || !/^\d{6}$/.test(f.time) || !['buy','sell'].includes(f.side) || !(Number.isSafeInteger(f.filled) && f.filled>0) ||
          !positive(f.amount) || !Number.isFinite(cost)) throw Error('INVALID_MANUAL');
        move(e.book,f.side,f.filled);
        if(held.get(e.book)<0) throw Error('INVALID_MANUAL');
        fills.push({date:f.date,time:f.time.slice(0,2)+':'+f.time.slice(2,4),side:f.side,stage:null,price:f.amount/f.filled,qty:f.filled,
          cost,policy:policyOf(e.book),reason:'MANUAL'});
      }
      if(held.get(e.book)!==e.qty) throw Error('INVALID_MANUAL');
      continue;
    }
    const key=e.book+e.id, order=orders.get(key);
    if(e.type==='intent') orders.set(key,{date:day,time:kst(e.at).slice(11,16),side:e.side,stage:e.stage??null,price:positive(e.limit),
      qty:e.qty,policy:policyOf(e.book),reason:typeof e.reason==='string'?e.reason.slice(0,32):null,filled:0,amount:0,state:'SENDING'});
    else if(!order) continue;
    else if(e.type==='fill') {
      // Both numbers are running totals of the order.
      const qty=e.filled-order.filled, amount=e.amount-order.amount;
      const {fee,tax}=rates.get(e.book)??{}, cost=amount*(fee+(order.side==='sell'?tax:0));
      if(qty>0) fills.push({date:day,time:kst(e.at).slice(11,16),side:order.side,stage:order.stage,price:amount/qty,qty,
        cost:Number.isFinite(cost)?cost:null,policy:order.policy,reason:order.reason});
      if(qty>0) move(e.book,order.side,qty);
      Object.assign(order,{filled:e.filled,amount:e.amount,state:e.filled>=order.qty?'FILLED':'PARTIAL'});
    } else if(e.type==='accepted') order.state='OPEN';
    else if(e.type==='closed') order.state=e.state==='not_submitted'?'NOT_SENT':e.state==='rejected'?'REJECTED':'CANCELLED';
  }
  return {live,policies:[...policies],fills,orders:[...orders.values()].filter(order=>order.state!=='NOT_SENT').map(({amount,...order})=>order)};
}

const ledgerDays=async (root,today)=>(await readdir(root)).filter(d=>isDay(d) && d<=today).sort().slice(-LIVE_DAYS);

// The policies that have run with real money. Names only. Null when a day cannot be read, because a name could be missing.
export async function ranPolicies(root,today) {
  try { return [...new Set((await Promise.all((await ledgerDays(root,today)).map(day=>ledger(root,day)))).flatMap(book=>book.policies))].sort(); }
  catch { return null; }
}

// Orders and fills of real money, without broker numbers or our own order names.
export async function liveBook(root,today) {
  const book={from:null,fills:[],orders:[],unread:[]};
  const days=await ledgerDays(root,today);
  for(const day of days) {
    try {
      const {live,fills,orders}=await ledger(root,day);
      if(live) book.from??=day;
      book.fills.push(...fills);
      book.orders.push(...orders);
    } catch { book.unread.push(day); }
  }
  return book;
}

// Finished trades of the running policy since its first order. The one-share trial of the order path is no result of it.
export async function liveRecord(root,today) {
  try {
    const {fills,orders,unread}=await liveBook(root,today), own=row=>row.policy!=='one-share-test';
    const trips=unread.length?null:roundTrips(fills.filter(own)), stats=trips && tripStats(trips);
    return stats?{state:'ok',from:orders.find(own)?.date??null,trial:orders.some(row=>!own(row)),
      manual:trips.some(trip=>trip.closed && trip.rows.some(row=>row.reason==='MANUAL')),...stats}:{state:'unknown'};
  } catch { return {state:'unknown'}; }
}

// Account figures go only to the owner: the same rule as the live status page. Prices of the plan are policy.
async function live(env,trusted,now,ticker) {
  const root=liveRoot(env,ticker);
  if(ticker!==LIVE_TICKER) {
    const own=root?await ownFolder(root):null;
    if(!own) return own===null?null:{state:'invalid'};
  }
  if(!root) return {state:'unconfigured'};
  const run=await liveRun(env,now,ticker!==LIVE_TICKER,null,ticker), s=run.status.state==='ok'?run.status:null, own=tradedSide(s), held=own?.position.held===true;
  const none=()=>null, seen=trusted?plan=>plan:hideFirst, plan=seen(planOf(s?.date===run.today?s.policy:run.next??null,await todayPlan(join(dirname(root),'prism-r5'),ticker,run.today,now,none),s?.date===run.today?s.firstBuy:null,ticker));
  // A position keeps the plan of the day it was opened.
  const kept=trusted && held && morningPolicies.includes(s.policy)?s.position.a1?fixedPlan(s.position):await heldPlan(root,run.today):null;
  const using=kept?.state==='ok'?{...kept,held:true}:plan.state==='ok'?plan:null;
  const view={state:run.status.state,today:run.today,date:s?.date??null,at:s?.at??null,mode:s?.mode??null,
    policy:[...livePolicies,'one-share-test'].includes(s?.policy)?s.policy:null,...(s?.way?{way:s.way}:{}),...(run.next?{next:run.next}:{}),...(run.nextWay?{nextWay:run.nextWay}:{}),...(s?.synthetic?{synthetic:true}:{}),
    plan:using && {date:using.date??run.today,held:!!using.held,status:using.held?null:using.status,anchor:using.anchor,
      stop:using.stop,stopFrom:using.stopFrom,hold:using.hold,targets:using.targets,stages:using.stages,...(using.sellAll?{sellAll:using.sellAll}:{}),...(using.a1?{a1:{gain:using.a1.gain??null,target:using.a1.target??null,...(using.a1.policy?{policy:using.a1.policy,sales:using.a1.sales,by:using.a1.by??null}:{})}}:{}),...(using.winnersUntil?{winnersUntil:using.winnersUntil}:{})}};
  if(!trusted) return {...view,restricted:true};
  const book=await liveBook(root,run.today).catch(()=>null);
  if(view.plan && morningPolicies.includes(s?.policy) && s.mode==='LIVE' && s.date===run.today)
    view.plan.stages=using.stages.map(stage=>{
      const order=s.openOrders?.find(o=>o.side==='buy' && o.stage===stage.stage);
      return {...stage,state:order?'OPEN':held && own.position.stage>=stage.stage?'FILLED':
        s.openOrders===null || s.position.held===null?null:doneBuying(s)?'DONE':'WAIT'};
    });
  return {...view,position:s?.position??{held:null},...(s?.core?{core:s.core}:{}),...(s?.turn?{turn:s.turn}:{}),pnl:s?.pnl??null,book,days:await liveDays(root,run.today).catch(()=>null)};
}

export async function symbolChart(root,query,{env=process.env,trusted=false,now=Date.now()}={}) {
  const ticker=query.get('ticker'), day=query.get('day');
  if(!/^\d{6}$/.test(ticker??'') || query.size!==(day===null?1:2) || day!==null && !isDay(day))
    return {status:400,body:{state:'invalid'}};
  const item=await lookup(root,ticker);
  if(!item) return {status:404,body:{state:'unregistered'}};
  if(day) {
    const noon=Date.parse(day+'T00:00:00+09:00'), utc=ms=>new Date(ms).toISOString().replace('Z','000+00:00');
    const {rows,asOf}=await read(root,ticker,'1m',utc(noon),utc(noon+86400000),MINUTES);
    return {status:200,body:{ticker,day,rows,asOf}};
  }
  const missing=[];
  const daily=await read(root,ticker,'1d','','9',BARS).catch(()=>null);
  if(!daily?.rows.length) missing.push({part:'daily',reason:daily?'EMPTY':'UNREADABLE'});
  // Beyond the daily price limit means a split or a rights issue: older prices are on another scale.
  const scale=daily?.rows.findLastIndex((row,i,all)=>i && !(row[4]/all[i-1][4]>=.68 && row[4]/all[i-1][4]<=1.32))??-1;
  if(scale>0) {
    missing.push({part:'daily',reason:'SPLIT',day:daily.rows[scale][0]});
    daily.rows.splice(0,scale);
  }
  const minutesFrom=await minuteStart(root,ticker).catch(()=>null);
  if(!minutesFrom) missing.push({part:'minutes',reason:'EMPTY'});
  const paper=await paperState(root,ticker).catch(()=>null);
  if(!paper) missing.push({part:'paper',reason:hasPaper(ticker)?'EMPTY':'NONE'});
  const lab=await labBooks(root,ticker).catch(()=>null);
  if(!lab) missing.push({part:'lab',reason:'UNREADABLE'});
  const bars=(daily?.rows??[]).slice(-2).reverse().map(row=>({day:row[0],close:row[4]}));
  const last=bars.length?await lastChange(root,ticker,(await savedPrices(root,item).catch(()=>null))?.daily,bars):null;
  const own=await live(env,trusted,now,ticker).catch(()=>({state:'invalid'}));
  return {status:200,body:{...item,daily,last,minutesFrom,paper:paper && {policy:paper.policy,revision:paper.revision,
    items:paper.items.filter(row=>row.book || row.policy===paper.policy)},lab,live:own,missing}};
}
