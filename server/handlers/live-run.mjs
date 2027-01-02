// Read-only projection of the files written by the executor, the preflight and the price feed.
// It never writes, never opens arm.json, and never turns an unknown value into 0 or a pass.
import {readFileSync} from 'node:fs';
import {lstat,readFile,readdir} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {attachBoard} from './oci-board.mjs';
import {watchSnapshot} from './watch-summary.mjs';
import {ledger} from './live-session-log.mjs';
import {bookOf,extraOpinion,fixedPlan,heldPlan,hideFirst,planOf,todayPlan} from './r5-plan.mjs';
import {closingTrade,tradedSide,holdReturn,hoursOf,livePolicies as POLICIES,morningPolicies,paperRuns,roundTrips,tradingDay} from '../../dashboard/swing/gui/model.mjs';

export const TICKER='010060';
// The stocks that may trade real money, as NAMES in tools/swing_live_symbols.py. Each has its own folder beside OCI's.
export const NAMES={[TICKER]:'OCI홀딩스','005850':'에스엘','005930':'삼성전자'};
export const liveRoot=(env,ticker=TICKER)=>!env.PRISM_LIVE_OCI_ROOT || ticker===TICKER?env.PRISM_LIVE_OCI_ROOT:
  Object.hasOwn(NAMES,ticker)?join(dirname(env.PRISM_LIVE_OCI_ROOT),'prism-live-'+ticker):undefined;
// Null when this stock has no live folder. A link or a folder of somebody else is not opened.
export async function ownFolder(root) {
  try {
    const stat=await lstat(root);
    return stat.isDirectory() && stat.uid===process.getuid();
  } catch(err) { if(err.code==='ENOENT') return null; throw err; }
}
const SKEW=5000;
const requireValue=ok=>{if(!ok) throw Error('INVALID_LIVE_FILE');};
const isObject=v=>v!==null && typeof v==='object' && !Array.isArray(v);
const num=v=>Number.isFinite(v)?v:null;
const positive=v=>Number.isFinite(v) && v>0?v:null;
const count=v=>Number.isSafeInteger(v) && v>=0?v:null;
const bool=v=>typeof v==='boolean'?v:null;
const kstDay=ms=>new Date(ms+32400000).toISOString().slice(0,10);
const day=v=>typeof v==='string' && /^\d{4}-\d\d-\d\d$/.test(v) && new Date(v).toJSON()?.startsWith(v);

// A time without an offset has no agreed meaning, and a time ahead of our clock is not evidence.
function time(v,now) {
  if(typeof v!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d.*(?:Z|[+-]\d\d:?\d\d)$/.test(v)) return null;
  const at=Date.parse(v);
  return Number.isFinite(at) && at<=now+SKEW?new Date(at).toISOString():null;
}

// Reasons are free text from another process. Drop links and anything shaped like an identifier.
function text(v,max=160) {
  if(typeof v!=='string') return null;
  const clean=v.replace(/https?:\/\/\S+/gi,'[링크 생략]').replace(/[A-Za-z0-9+/_=-]{32,}/g,'[가림]')
    .replace(/\d{8,}(?:-\d{2})?/g,'[가림]').replace(/[\x00-\x1f\x7f]+/g,' ').trim();
  return clean?clean.slice(0,max):null;
}

async function json(file,strict,max=1_000_000) {
  let stat;
  try { stat=await lstat(file); }
  catch(err) { if(err.code==='ENOENT') return undefined; throw err; }
  requireValue(stat.isFile() && stat.size<=max && (!strict || (!(stat.mode&0o077) && stat.uid===process.getuid())));
  return JSON.parse(await readFile(file,'utf8'));
}

// Written only for shares bought under A1 or R10, whichever policy is approved now: view() of tools/swing_live_a1.py and
// tools/swing_live_r10.py. A place that R10 has bought has no `down`.
const saleList=v=>Array.isArray(v) && v.length<=9 && v.every(x=>Array.isArray(x) && x.length===2 && x.every(n=>positive(n)))?v.map(x=>[...x]):[];
function fixedPlaces(v) {
  const since=x=>['TODAY','BEFORE'].includes(x)?x:null;
  const r10=v.policy==='r10'?{policy:'r10',sales:saleList(v.sales)}:{};
  return {...r10,p1:positive(v.p1),target:positive(v.target),gain:positive(v.gain),keeps:bool(v.keeps),rebased:since(v.rebased),totalLoss:since(v.totalLoss),
    places:Array.isArray(v.places) && v.places.length<=20?v.places.map(x=>({stage:count(x?.stage),down:positive(x?.down),price:positive(x?.price),
      money:Number.isFinite(x?.money)?Math.max(0,x.money):null})):[]};
}

function position(v) {
  if(v===null) return {held:false};
  if(!isObject(v)) return {held:null};
  if(v.qty===0) return {held:false};
  const qty=count(v.qty), avg=positive(v.avg);
  if(!qty) return {held:null};
  const stage=Number.isInteger(v.stage) && v.stage>=1 && v.stage<=(isObject(v.a1)?v.a1.policy==='r10'?10:9:6)?v.stage:null;
  return {held:true,qty,avg,stage,stopPrice:positive(v.stopPrice),day:count(v.day),
    ...(isObject(v.a1)?{a1:fixedPlaces(v.a1)}:{})};
}

// H1: the shares that the program never sells, and the average of the others. `position` stays the whole stock. See view() of
// tools/swing_live_h1_view.py. Before the first buy the record has the money of the day instead, and a quantity of 0.
function sides(v) {
  const {core:c,turn:t}=v, entry=x=>day(x?.entry)?x.entry:null;
  return {...(v.way==='H1K20'?{way:'H1K20'}:{}),...(isObject(c)?{core:{qty:count(c.qty),price:positive(c.price),entry:entry(c),money:positive(c.money),off:c.off===true,rest:positive(c.rest)}}:{}),
    ...(isObject(c) && isObject(t)?{turn:{qty:count(t.qty),avg:positive(t.avg),entry:entry(t)}}:{})};
}

function order(v) {
  const qty=isObject(v)?count(v.qty):null;
  if(!qty || !['buy','sell'].includes(v.side)) return {side:null};
  const filled=count(v.filled);
  return {side:v.side,stage:count(v.stage),limit:positive(v.limit),qty,
    filled:filled!==null && filled<=qty?filled:null,state:text(v.state,32),...(v.core===true?{core:true}:{})};
}

// Only executor-defined block codes may leave the status file. A code this page does not know yet reads UNKNOWN,
// so it neither hides the known ones nor passes for "no block".
const buyBlocks=new Set(('NOT_ARMED PREFLIGHT SYSTEM APPROVAL_ERROR UNTRACKED_FILES DECISION DAY_LOSS TOTAL_LOSS '+
  'EXECUTOR_ERROR REVIEWED REBASED DATE MA200 MA200_UNKNOWN HOLD_ONLY EXITED BUY_REJECTED FOREIGN_ORDER HOURS PNL_UNKNOWN SELLING OTHER_RECORD').split(' '));

export function projectStatus(v,date,now,ticker=TICKER) {
  requireValue(isObject(v) && v.version===1 && v.date===date && v.ticker===ticker &&
    ['DRY_RUN','LIVE','HALTED'].includes(v.mode));
  const at=time(v.at,now);
  requireValue(at && kstDay(Date.parse(at))===date);
  const pnl=isObject(v.pnl)?v.pnl:{}, limits=isObject(v.limits)?v.limits:{};
  const reconcile=isObject(v.lastReconcile)?v.lastReconcile:{};
  return {date,at,...(v.synthetic===true?{synthetic:true}:{}),mode:v.mode,armed:bool(v.armed),policy:text(v.policy,16),capitalCap:positive(v.capitalCap),
    buyBlocks:Array.isArray(v.buyBlocks) && v.buyBlocks.length<=50?
      [...new Set(v.buyBlocks.map(k=>buyBlocks.has(k)?k:'UNKNOWN'))]:null,
    position:position(v.position),...sides(v),...(isObject(v.firstBuy)?{firstBuy:{day:count(v.firstBuy.day),
      ...(positive(v.firstBuy.price) && ['THREE','TWO','AI','NONE'].includes(v.firstBuy.by)?{price:v.firstBuy.price,by:v.firstBuy.by}:{})}}:{}),
    openOrders:Array.isArray(v.openOrders) && v.openOrders.length<=50?v.openOrders.map(order):null,
    pnl:Object.fromEntries(['realized','unrealized','day','total'].map(k=>[k,num(pnl[k])])),
    // Limits may be stored with either sign. 0 means that no limit was set.
    limits:{...Object.fromEntries(['dayLoss','totalLoss'].map(k=>[k,Number.isFinite(limits[k])?Math.abs(limits[k])||null:null])),
      hit:limits.hit===null?null:text(limits.hit,64)??'확인 안 됨'},
    unsold:v.unsold===true,
    halt:v.halt===null?null:{reason:text(v.halt?.reason),at:time(v.halt?.at,now)},
    lastReconcile:{at:time(reconcile.at,now),ok:bool(reconcile.ok)}};
}

// tools/swing_preflight.py IDS. A truncated list must never appear as an all-clear.
export const requiredChecks=['session','events','stock','daily_bar','preopen_data','broker_login','broker_balance',
  'broker_cash','broker_debt','broker_orders','reconcile','ai_decision','loss_limit','kill_switch','alert',
  'sleep','disk','clock','approval','system_ready'];

export function projectPreflight(v,date,now) {
  requireValue(isObject(v) && v.version===1 && v.date===date && ['GO','NO_GO'].includes(v.decision) &&
    Array.isArray(v.checks) && v.checks.length<=100);
  const at=time(v.at,now);
  requireValue(at && kstDay(Date.parse(at))===date);
  const checks=v.checks.map(c=>({id:text(c?.id,64),ok:bool(c?.ok),reason:text(c?.reason)}));
  // One unknown or failed check is enough to block, whatever the file claims.
  if(v.decision==='GO') {
    for(const id of requiredChecks) {
      if(!checks.some(c=>c.id===id)) checks.push({id,ok:null,reason:'점검 기록이 없습니다.'});
    }
  }
  const complete=v.checks.length===requiredChecks.length && v.checks.every((c,i)=>
    c?.id===requiredChecks[i] && Object.keys(c).length===3 && typeof c.reason==='string' && c.reason.trim() &&
    (typeof c.ok==='boolean'||c.ok===null));
  const passed=complete && checks.every(c=>c.ok===true);
  return {date,at,decision:v.decision==='GO' && passed?'GO':'NO_GO',complete,conflict:v.decision==='GO' && !passed,
    total:checks.length,passed:checks.filter(c=>c.ok===true).length,failed:checks.filter(c=>c.ok!==true)};
}

export function projectFeed(v,now,ticker=TICKER) {
  requireValue(isObject(v) && v.version===1);
  const at=time(v.at,now);
  requireValue(at);
  const q=isObject(v.symbols?.[ticker])?v.symbols[ticker]:{};
  const s=v.session, bookAt=time(q.bookAt,now);
  const valid=s?.date===kstDay(now)&&[s.open,s.continuousEnd,s.close].every(x=>/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(x))
    &&s.open<s.continuousEnd&&s.continuousEnd<=s.close;
  const session=valid?{date:s.date,open:s.open,continuousEnd:s.continuousEnd,close:s.close}:null;
  // True only when the feed ran past the close and recorded no outage after the last trade.
  const last=Date.parse(q.tradeAt);
  const unbroken=!!session && Date.parse(at)>=Date.parse(session.date+'T'+session.close+':00+09:00') &&
    Array.isArray(v.gaps) && v.gaps.every(g=>Date.parse(g?.to)<=last);
  return {...(session?{session,bookAt,unbroken}:{}),at,connected:bool(v.connected),price:positive(q.price),changePct:num(q.changePct),
    depth:[q.price,q.bid1,q.ask1,q.bidQty1,q.askQty1].every(x=>Number.isSafeInteger(x)&&x>0)&&q.bid1<=q.ask1,
    receivedAt:time(q.receivedAt,now),tradeAt:time(q.tradeAt,now),vi:bool(q.vi),halted:bool(q.halted)};
}

async function read(file,project,strict=false) {
  try {
    const v=await json(file,strict);
    return v===undefined?{state:'missing'}:{state:'ok',...project(v)};
  } catch { return {state:'invalid'}; }
}

// The newest day with a status file wins. A broken newest file is reported, never replaced by an older one.
async function latestDay(root,today) {
  const days=(await readdir(root,{withFileTypes:true})).filter(e=>e.isDirectory() && day(e.name) && e.name<=today)
    .map(e=>e.name).sort().reverse();
  for(const name of days.slice(0,30)) {
    try { await lstat(join(root,name,'status.json')); return name; }
    catch(err) { if(err.code!=='ENOENT') throw err; }
  }
}

const feedOf=(env,now,ticker)=>read(join(env.PRISM_FEED_ROOT,'latest.json'),v=>projectFeed(v,now,ticker));
export async function liveRun(env=process.env,now=Date.now(),strict=false,saved=null,ticker=TICKER) {
  const root=liveRoot(env,ticker), today=kstDay(now);
  const run={now:new Date(now).toISOString(),today,ticker,status:{state:'unconfigured'},
    preflight:{state:'unconfigured'},feed:{state:'unconfigured'}};
  if(root) {
    try {
      const date=await latestDay(root,today);
      run.status=date?{...await read(join(root,date,'status.json'),v=>projectStatus(v,date,now,ticker),strict),date}:{state:'missing'};
    } catch(err) { run.status={state:err.code==='ENOENT'?'missing':'invalid'}; }
    run.preflight=await read(join(root,today,'preflight.json'),v=>projectPreflight(v,today,now),strict);
    // Until the executor writes today, the display copy of the approval names the policy that it will start with.
    if(run.status.date?run.status.date!==today:run.status.state==='missing') {
      const c=saved??await consentOf(env,now,ticker);
      if(c.state==='ok' && c.event!=='INVALIDATED' && c.policy){run.next=c.policy;if(c.core)run.nextWay='H1K20';}
    }
  }
  if(env.PRISM_FEED_ROOT) run.feed=await feedOf(env,now,ticker);
  return run;
}

// Saved replays by policy, each next to simply holding the share over the same served prices.
async function results(ticker,env) {
  let named;
  if(ticker===TICKER) {
    const {body}=await attachBoard({status:200,body:{view:'paper-policy',ticker}},env);
    named=paperRuns(body).map(run=>[run.id,run]);
  } else {
    const {body}=await watchSnapshot(env.PRISM_WATCH_ROOT,new URLSearchParams({ticker,view:'paper-policy'}));
    const {runs,simulation}=body.watch;
    const ids={'normal-fixed':'base','normal-candidate':simulation?.candidatePolicy==='R4'?'r4':'r3',
      'normal-s1-0':'s1','normal-r4':'r4'};
    named=runs.filter(run=>ids[run.id]).map(run=>[ids[run.id],run]);
  }
  return Object.fromEntries(named.filter(([,run])=>Number.isFinite(run.net) && run.prices?.length).map(([id,run])=>[id,{
    ...Object.fromEntries(['net','drawdown','count','wins','losses','winRate','avgWin','avgLoss','payoff'].map(k=>[k,num(run[k])])),
    from:run.prices[0].date,to:run.prices.at(-1).date,hold:holdReturn(run.prices)}]));
}

// The replays change at most once a day and take up to a second, so polling reuses them.
const cache=new Map();
export async function pastResults(ticker,env=process.env,now=Date.now()) {
  const key=[ticker,env.PRISM_WATCH_ROOT,env.PRISM_OCI_BOARD_ROOT,env.PRISM_OCI_STUDY].join('\n');
  const saved=cache.get(key);
  if(saved && now-saved.at<600000) return saved.value;
  const value=results(ticker,env).catch(()=>null);
  cache.set(key,{at:now,value});
  if(!await value) cache.delete(key);
  return value;
}

// Keep the public health schema unchanged. Only the display copy is opened here.
function consentStatus(v,now,ticker) {
  const at=time(v.at,now), event=v.event;
  requireValue(v.version===1 && v.ticker===ticker && at &&
    ['STANDING','DAILY','PREPARED','INVALIDATED'].includes(event));
  const stamp=k=>time(v[k],Date.parse(at));
  const standingAt=stamp('standingAt'),dailyAt=stamp('dailyAt'),revokedAt=stamp('revokedAt'),verifiedAt=stamp('verifiedAt');
  requireValue([standingAt,dailyAt,revokedAt,verifiedAt].every(t=>!t || t<=at));
  requireValue(at===(event==='STANDING'?standingAt:event==='INVALIDATED'?revokedAt:dailyAt));
  if(event==='PREPARED') requireValue(standingAt && (!revokedAt || standingAt>revokedAt));
  // Records from before the policy was written stay valid. Their policy is unknown.
  return {event,at,policy:POLICIES.includes(v.policy)?v.policy:null,
    share:event!=='INVALIDATED' && Number.isInteger(v.share) && v.share>=10 && v.share<=95?v.share:null,...(event!=='INVALIDATED' && v.policy==='r10' && v.core===20?{core:20}:{}),standingAt,dailyAt,revokedAt,verifiedAt,
    reason:['REVOKED','TOTAL_LOSS','KILL_SWITCH','MISMATCH','ACCOUNT','CONFIG','REVIEWED'].includes(v.reason)?v.reason:null};
}

// The files of STANDING in tools/swing_live_approval.py.
const STANDING={r4:'standing.json',r5:'standing-r5.json',r6:'standing-r6.json',r7:'standing-r7.json',a1:'standing-a1.json',r10:'standing-r10.json'};
// The display copy does not notice that a new version has other days without buying, which ends the approval.
// Only this list of the approval is read, and only whether it is still that of this version is kept.
async function otherDays(file,ticker) {
  const v=await json(file,true).catch(()=>null), dates=v?.rules?.noBuyDates;
  const days=Object.keys({...events.stocks?.[ticker]?.noBuyDates,...events.noBuyDates}).sort();
  return isObject(events.noBuyDates) && Array.isArray(dates) && JSON.stringify(dates)!==JSON.stringify(days);
}
async function consentOf(env,now,ticker=TICKER) {
  if(!env.PRISM_LIVE_OCI_ROOT) return {state:'unconfigured'};
  const root=liveRoot(env,ticker), c=await read(join(root,'approval-status.json'),v=>consentStatus(v,now,ticker),true);
  return ['STANDING','PREPARED'].includes(c.event) && c.policy && await otherDays(join(root,STANDING[c.policy]),ticker)?
    {...c,event:'INVALIDATED',reason:'DAYS',share:null}:c;
}

async function evidence(env,run,now,consent,ticker) {
  const root=liveRoot(env,ticker), alerts=env.PRISM_SWING_ALERT_ROOT;
  const {feed,status,preflight,today}=run;
  const success={feed:feed.price && feed.receivedAt && feed.tradeAt?feed.tradeAt:closingTrade(feed,now),
    preflight:preflight.decision==='GO'?preflight.at:null,
    executor:status.lastReconcile?.ok===true?status.lastReconcile.at:null,
    consent:consent.state==='ok'?[consent.standingAt,consent.dailyAt].filter(Boolean).sort().at(-1)??null:null,
    alert:null};
  let delivered=null;
  if(alerts) {
    const saved=await read(join(alerts,'state.json'),v=>{
      const deliveries=v.deliveries;
      requireValue(Array.isArray(deliveries)&&deliveries.length<=200);
      const entries=deliveries.map(d=>{
        const at=time(d.at,now);
        requireValue(at && typeof d.delivered==='boolean' && ['fault','test','critical','notice','fill'].includes(d.kind));
        return {at,ok:d.delivered};
      });
      return {at:entries.findLast(d=>d.ok)?.at??null,ok:entries.at(-1)?.ok??null};
    },true);
    success.alert=saved.at??null;
    delivered=saved.ok??null;
  }
  // A previous success is historical evidence only. It never replaces today's gate or current mode.
  if(root && (!success.preflight || !success.executor)) {
    const folders=await readdir(root,{withFileTypes:true}).catch(()=>[]);
    const dates=folders.filter(e=>e.isDirectory() && day(e.name) && e.name<today)
      .map(e=>e.name).sort().reverse().slice(0,30);
    for(const date of dates) {
      if(!success.preflight) {
        const p=await read(join(root,date,'preflight.json'),v=>projectPreflight(v,date,now),true);
        if(p.decision==='GO')success.preflight=p.at;
      }
      if(!success.executor) {
        const s=await read(join(root,date,'status.json'),v=>projectStatus(v,date,now,ticker),true);
        if(s.lastReconcile?.ok===true) success.executor=s.lastReconcile.at;
      }
      if(success.preflight && success.executor)break;
    }
  }
  return {consent,success,delivered};
}

const candidates=['price','pattern','fixed6','fixed7','fixed8','fixed10','volatility','downtrend','loss7',
  'exposure60','day3','staged','trailing','overnight30'];
const reasons=new Set(['SEALED_LOCKED','LONG_AND_FORWARD_NOT_COMBINED','FORWARD_PENDING','NONPOSITIVE_NET',
  'FORWARD_WARMUP','DRAWDOWN','DOUBLE_COST','RANDOM','INSUFFICIENT_TRADES','LOWER_BOUND','WINNER_REMOVAL',
  'INCOMPLETE_MINUTES','PARTIAL_HISTORY','SHUFFLED','PATTERN_OFF','NONPOSITIVE_COHORT','COHORT_DRAWDOWN','COHORT_DOUBLE_COST']);

function performance(r,legacy=false) {
  if(!isObject(r))return null;
  const net=num(r.net),drawdown=num(legacy?r.drawdown:r.dd),n=count(legacy?r.count:r.n);
  const wins=count(r.wins),losses=count(r.losses);
  if([net,drawdown,n,wins,losses].includes(null) || wins+losses>n || drawdown<0)return null;
  return {net,drawdown,count:n,wins,losses,winRate:n?num(r.winRate):null,
    avgWin:wins?num(r.avgWin):null,avgLoss:losses?num(r.avgLoss):null,payoff:wins&&losses?num(r.payoff):null,
    reasons:Array.isArray(r.reasons)?[...reasons].filter(k=>r.reasons.includes(k)):[]};
}

async function research(root,mode,today) {
  if(!root)return {state:'unconfigured'};
  try {
    const v=await json(join(root,mode+'.json'),true,32_000_000);
    if(!v)return {state:'missing'};
    requireValue(v.profile==='SWING-BLIND-v1' && v.mode===mode && v.holdout==='LOCKED' &&
      v.decisionEligible===false && ['INPUT_UNAVAILABLE','CONTINUE_CAPTURE'].includes(v.status));
    const symbols={};
    for(const ticker of ['010060','005850']) {
      const row=v.symbols?.[ticker], coverage=v.coverage?.[ticker];
      const ref=Object.fromEntries(['r4','s1'].map(id=>[id,performance(v.reference?.[ticker+id.toUpperCase()],true)]));
      const item=symbols[ticker]={reference:ref,missingMinutes:count(coverage?.missingMinutes),state:'insufficient'};
      if(v.status!=='CONTINUE_CAPTURE' || !row?.results || coverage?.complete!==true) continue;
      // These boundaries match research/swing/archive.mjs. Never label sealed observations as new.
      const cutoff='2026-07-10';
      if(!day(row.from) || !day(row.through) || row.from>row.through || row.through>today ||
          (mode==='forward'?row.from<'2026-12-23':row.through>cutoff || row.from<'2025-12-22')){
        item.state='invalid';
        continue;
      }
      const results=Object.fromEntries(candidates.map(id=>[id,performance(row.results[id])]).filter(([,r])=>r));
      if(Object.keys(results).length)Object.assign(item,{state:'held',from:row.from,to:row.through,results});
    }
    return {state:'ok',symbols};
  } catch {return {state:'invalid'};}
}

// A status alone is not evidence of fresh funding or a normal session end.
async function sessionSummary(run,root,now,local) {
  const {status:s,today,feed}=run;
  if(!root || s.state!=='ok' || !POLICIES.includes(s.policy) || !['LIVE','HALTED'].includes(s.mode))return;
  const {r4Session,r4Ended,unresolved,sold}=await ledger(root,s.date,now,bookOf(s.policy),s.policy);
  // Also of the last trading day, because the page still shows its numbers. It tells of held shares, so only the owner gets it.
  if(local && sold)run.sold=sold;
  if(s.date!==today)return;
  if(local && r4Session && s.capitalCap===r4Session.capitalCap && Date.parse(r4Session.at)<=Date.parse(s.at)+2000) {
    const c=run.evidence.consent;
    const confirmed=['DAILY','PREPARED'].includes(c.event) && kstDay(Date.parse(c.dailyAt))===today &&
      Date.parse(c.dailyAt)<=Date.parse(r4Session.at);
    run.funding={amount:s.capitalCap,at:confirmed?c.dailyAt:r4Session.at,confirmed};
  }
  const close=Date.parse(today+'T'+(feed.session?.close??'15:30')+':00+09:00');
  const end=Date.parse(r4Ended), checked=Date.parse(s.lastReconcile.at);
  if(s.mode==='LIVE' && s.halt===null && s.openOrders?.length===0 && unresolved===false &&
     s.lastReconcile.ok===true && checked>=close && checked<=end && end<=now &&
     Math.abs(Date.parse(s.at)-end)<=180000 && end-checked<=180000)run.endedAt=r4Ended;
}

// The other morning answer that can hold back new buys: OCI's comes from 08:40, the one of another stock from its own paper job.
const extraFolder=(env,ticker)=>ticker===TICKER?env.PRISM_OCI_BOARD_ROOT && join(env.PRISM_OCI_BOARD_ROOT,'paper','sessions'):
  env.PRISM_WATCH_ROOT && join(env.PRISM_WATCH_ROOT,ticker,'forward','morning');

// The morning session writes next to the executor's folder.
async function plans(env,run,now,ticker) {
  const root=liveRoot(env,ticker), extra=extraFolder(env,ticker), s=run.status;
  if(!root)return;
  const current=s.state==='ok' && s.date===run.today;
  const policy=current && POLICIES.includes(s.policy)?s.policy:null;
  run.plan={today:planOf(policy??run.next,await todayPlan(join(dirname(root),'prism-r5'),ticker,run.today,now,text),current?s.firstBuy:null,ticker),policy,
    extra:extra?await extraOpinion(extra,ticker,run.today,now,text):null,
    ...(ticker===TICKER?{}:{paperCheck:true}),
    // DECISION also covers a missing plan. Null means that the executor has not said anything today.
    blocked:current && s.buyBlocks?s.buyBlocks.includes('DECISION'):null};
  if(s.state==='ok' && morningPolicies.includes(s.policy) && tradedSide(s).position.held)
    run.plan.held=s.position.a1?fixedPlan(s.position):await heldPlan(root,run.today);
}

// The days without new buys that the executor obeys, too. The first sentence says why.
// The pages must open without this list as well: the pre-open check still reports such a day.
export let events={};
try { events=Object(JSON.parse(readFileSync(new URL('../../tools/swing_events.json',import.meta.url),'utf8'))); } catch {}

// The exchange calendar of today, as the health check saved it. Null means that nobody confirmed the day.
export async function calendarToday(env=process.env,now=Date.now(),ticker=TICKER) {
  const own=events.stocks?.[ticker];
  // OCI's days hold for every stock. The same order as no_buy_days() in tools/swing_events.py.
  const noBuyDates={...own?.laterNoBuyDates,...events.laterNoBuyDates,...own?.noBuyDates,...events.noBuyDates};
  const today=kstDay(now), v=env.PRISM_SWING_HEALTH?await json(join(env.PRISM_SWING_HEALTH,'latest.json'),false).catch(()=>null):null;
  const c=v?.observation?.calendar;
  if(v?.date!==today || c?.day!==today || v.calendarUnknown || typeof v.session!=='boolean')return null;
  const next=day(c.next)?c.next:null, clock=t=>/^([01]\d|2[0-3]):[0-5]\d$/.test(t)?t:null;
  return {day:today,trading:v.session,previous:day(c.previous)?c.previous:null,next,open:clock(c.open),close:clock(c.close),nextOpen:clock(v.nextOpen),
    noBuy:Object.fromEntries([today,next].filter(d=>noBuyDates[d]).map(d=>[d,noBuyDates[d].match(/^.*?\.(?=\s|$)/)?.[0]??noBuyDates[d]]))};
}

// Every morning with a saved plan or an 08:40 answer, newest first. Today is always listed, even when both are missing.
// Only the owner is told that shares are held.
export async function decisionDays(env=process.env,now=Date.now(),ticker=TICKER,trusted=false) {
  const live=liveRoot(env,ticker), extra=extraFolder(env,ticker), today=kstDay(now), none={state:'missing'};
  const root=live && join(dirname(live),'prism-r5');
  const folders=await Promise.all([root && join(root,ticker),extra]
    .map(dir=>dir?readdir(dir).catch(()=>[]):[]));
  const dates=[...new Set([today,...folders.flat()])].filter(d=>day(d) && d<=today).sort().reverse().slice(0,30);
  const run=await liveRun(env,now,ticker!==TICKER,null,ticker), policy=run.status.date===today?run.status.policy:run.next;
  const first=trusted && tradedSide(run.status).position?.held?{held:true}:run.status.date===today?run.status.firstBuy:null, seen=trusted?plan=>plan:hideFirst;
  return Promise.all(dates.map(async date=>({date,
    plan:root?seen(planOf(date===today?policy:null,await todayPlan(root,ticker,date,now,text),first,ticker)):none,
    extra:extra?await extraOpinion(extra,ticker,date,now,text):none})));
}

// Everything about one stock that a reader without amounts may see.
function restrict(run) {
  run.restricted=true;
  if(run.plan) {
    delete run.plan.held;
    run.plan.today=hideFirst(run.plan.today);
  }
  const {state,date,at,mode,armed,policy,halt,way}=run.status;
  // Why buying stopped, as fixed words only. Those that tell of held shares become one word that does not.
  const buyBlocks=run.status.buyBlocks && [...new Set(run.status.buyBlocks.map(k=>['SELLING','EXITED','HOLD_ONLY'].includes(k)?'PRIVATE':k))];
  if(state==='ok') run.status={state,date,at,mode,armed,buyBlocks,...(run.status.synthetic?{synthetic:true}:{}),
    policy:[...POLICIES,'one-share-test'].includes(policy)?policy:null,...(way?{way}:{}),
    practiceHalt:mode==='HALTED' && !armed && !!halt?.reason?.startsWith('[연습]'),
    halt:halt?{at:halt.at,reason:null}:null};
  if(run.preflight.failed) run.preflight.failed=run.preflight.failed.map(({id,ok})=>({
    id:requiredChecks.includes(id)?id:null,ok,reason:null}));
}

async function stockRun(env,now,trusted,ticker=TICKER) {
  const consent=await consentOf(env,now,ticker),run=await liveRun(env,now,ticker!==TICKER,consent,ticker);
  run.evidence=await evidence(env,run,now,consent,ticker);
  await sessionSummary(run,liveRoot(env,ticker),now,trusted);
  await plans(env,run,now,ticker);
  run.calendar=await calendarToday(env,now,ticker);
  return run;
}

// The other stocks with a live folder. `part`: approved, at work today, still holding shares, or not to be read.
// An approval that the owner took back ends it, any other end is still shown, as given() in tools/swing_live_symbols.py.
export async function otherRuns(env,now,trusted) {
  if(!env.PRISM_LIVE_OCI_ROOT)return [];
  const rows=await Promise.all(Object.keys(NAMES).filter(ticker=>ticker!==TICKER).map(async ticker=>{
    const own=await ownFolder(liveRoot(env,ticker)).catch(()=>false);
    if(own===null)return null;
    const invalid={state:'invalid'}, run=own && await stockRun(env,now,trusted,ticker).catch(()=>null) ||
      {now:new Date(now).toISOString(),today:kstDay(now),status:invalid,preflight:invalid,
        feed:env.PRISM_FEED_ROOT?await feedOf(env,now,ticker):{state:'unconfigured'},
        evidence:{consent:invalid,success:{},delivered:null},calendar:await calendarToday(env,now,ticker)};
    const s=run.status, c=run.evidence.consent;
    const given=c.state==='ok' && c.reason!=='REVOKED' && (c.event!=='DAILY' || kstDay(Date.parse(c.at))===run.today);
    // Without amounts a stock that is listed only for its shares would tell of them.
    const holds=trusted && s.state==='ok' && !(s.position.held===false && s.openOrders?.length===0);
    return {ticker,name:NAMES[ticker],run,part:given || holds || s.date===run.today || [s.state,c.state].includes('invalid')};
  }));
  return rows.filter(Boolean);
}

// The result since the start of the total limit, or null when it is not known at this moment.
function knownTotal({run,part},now) {
  const s=run.status, value=s.pnl?.total??null, {open,close}=hoursOf(run,run.today);
  if(s.state!=='ok' || s.mode==='DRY_RUN' || s.lastReconcile.ok===false)return null;
  const at=Date.parse(s.at), time=clock=>Date.parse(run.today+'T'+clock+':00+09:00'), opened=now>=time(open);
  if(s.date===run.today)return opened && Math.min(now,time(close))-at>180000?null:value;
  // An earlier record without shares and orders is final when nothing could start today.
  const flat=s.position.held===false && s.openOrders?.length===0;
  if(flat && (!part || run.preflight.decision==='NO_GO'))return value;
  if(opened && tradingDay(run,run.today)!==false)return null;
  // Held shares need the last price of the last trading day.
  return flat || !(run.calendar?.previous>s.date) && new Date(at+32400000).toISOString().slice(11,16)>='15:27'?value:null;
}

// Stocks with the same limit share it, also one that has left. A stock whose limit is unknown may belong to it, too.
function together(rows,now) {
  const limitOf=row=>row.run.status.limits?.totalLoss??null;
  const groups=rows.filter(limitOf).map(row=>rows.filter(other=>limitOf(other)===limitOf(row) || other.part && !limitOf(other)));
  const group=groups.sort((a,b)=>b.length-a.length)[0];
  if(!(group?.length>1))return null;
  const values=group.map(row=>limitOf(row) && knownTotal(row,now)), complete=!values.includes(null);
  return {tickers:group.map(row=>row.ticker),left:group.filter(row=>!row.part).map(row=>row.name),complete,
    sum:complete?values.reduce((a,b)=>a+b):null,limit:limitOf(group.find(limitOf)),
    ...(group.some(({run})=>run.status.position?.a1?.keeps || ['a1','r10'].includes(run.status.date===run.today?run.status.policy:run.next))?{keeps:true}:{}),hit:group.some(row=>row.run.status.limits?.hit==='TOTAL')};
}

// The ways and shares that went through the finished tests (range-data.mjs).
const WAYS={'r7 50+r7 50':'R7_TWO','r6 50+r6 50':'R6_TWO','r7 50':'R7_HALF','r5 100':'R5_ALL'};
const dayFiles=new Map();
// The last status of one day. The page asks every five seconds, so an unchanged file is not read again.
async function dayStatus(root,date,now,ticker) {
  const file=join(root,date,'status.json');
  try {
    const stat=await lstat(file), key=stat.mtimeMs+'/'+stat.size, saved=dayFiles.get(file);
    if(saved?.key===key) return saved.value;
    const value=await read(file,v=>projectStatus(v,date,now,ticker),ticker!==TICKER);
    if(value.state==='ok') dayFiles.set(file,{key,value});
    return value;
  } catch(err) { return {state:err.code==='ENOENT'?'missing':'invalid'}; }
}
const folders=async(root,today)=>(await readdir(root,{withFileTypes:true})).filter(e=>e.isDirectory() && day(e.name) && e.name<=today).map(e=>e.name).sort();
const isFlat=s=>s.position.held===false && s.openOrders?.length===0;
// A day with a session of real money. Without a session there is no limit either.
const isReal=s=>s.state==='ok' && !s.synthetic && s.limits.totalLoss!==null &&
  (s.mode==='LIVE' || s.mode==='HALTED' && !(!s.armed && s.halt?.reason?.startsWith('[연습]')));

// The finished trades that began since `from` (the test accounts start without shares), counted as liveRecord does. liveBook ends 120 folders before its last day, so older ones are asked for in turn.
async function finished(root,dates,from) {
  const {liveBook}=await import('./symbol-chart.mjs');
  const fills=[];
  for(let i=dates.length;i>0;i-=120) {
    const book=await liveBook(root,dates[i-1]);
    if(book.unread.length)return null;
    fills.unshift(...book.fills);
  }
  const nets=roundTrips(fills.filter(f=>f.policy!=='one-share-test'))?.filter(trip=>trip.closed && trip.rows[0].date>=from).map(trip=>trip.net);
  return nets?.every(Number.isFinite)?{ended:nets.length,wins:nets.filter(n=>n>0).length}:null;
}

// Where the live account stands since its present way began, in % of the account. Unknown values stay null.
// approved: how many stocks have an approval. started: null when the first day cannot be told.
async function soFar(rows,env,now) {
  const today=kstDay(now), out={approved:null,revoked:false,way:null,started:null,from:null,sessions:null,days:null,ended:null,wins:null};
  const given=({run:{evidence:{consent:c}}})=>c.state==='missing'?false:c.state!=='ok'?null:
    c.event==='INVALIDATED' || c.event==='DAILY' && kstDay(Date.parse(c.at))!==today?false:c.policy?true:null;
  const states=rows.map(given), live=rows.filter((_,i)=>states[i]);
  if(states.includes(null))return out;
  Object.assign(out,{approved:live.length,revoked:!live.length && rows.some(row=>row.run.evidence.consent.event==='INVALIDATED')});
  if(!live.length)return {...out,started:false};
  out.way=WAYS[live.map(({run:{evidence:{consent:c}}})=>c.policy+' '+(c.share??100)).join('+')]??null;
  if(!out.way)return out;
  try {
    const stocks=await Promise.all(live.map(async row=>{
      const {ticker,run}=row, c=run.evidence.consent, root=liveRoot(env,ticker), dates=await folders(root,today), since=Date.parse(c.standingAt);
      requireValue(c.event!=='DAILY' && Number.isFinite(since));
      const stock={row,root,dates,start:null,status:date=>dayStatus(root,date,now,ticker)};
      // Approved before noon and at work after it: that day already belongs to the approval. An evening approval begins with the next day.
      for(const date of dates.filter(date=>Date.parse(date+'T12:00:00+09:00')>since)) {
        const s=await stock.status(date);
        requireValue(s.state!=='invalid');
        if(isReal(s) && s.policy===c.policy && Date.parse(s.at)>since) { stock.start=date; break; }
      }
      return stock;
    }));
    if(stocks.some(stock=>!stock.start))return {...out,started:false};
    const from=stocks.map(stock=>stock.start).sort().at(-1), all=[...new Set(stocks.flatMap(stock=>stock.dates.filter(date=>date>=stock.start)))].sort();
    const opened=now>=Date.parse(today+'T'+hoursOf(live[0].run,today).open+':00+09:00');
    const lines=await Promise.all(stocks.map(async stock=>{
      const line={zero:null,at:new Map()};
      let last=null;
      for(const date of all.filter(date=>date>=stock.start)) {
        const s=await stock.status(date);
        // The result before the first session, on the scale of that session: a new approval can start the total again at 0.
        if(date===from) line.zero=s.state==='missing'?last?.flat?last.total:null:isReal(s) && s.pnl.total!==null && s.pnl.day!==null?s.pnl.total-s.pnl.day:null;
        if(s.state==='missing') last=last?.flat?last:null;      // nothing ran, so without shares nothing changed
        else {
          const flat=isReal(s) && isFlat(s), end=isReal(s) && (flat || new Date(Date.parse(s.at)+32400000).toISOString().slice(11,16)>='15:27');
          const total=!isReal(s) || s.lastReconcile.ok===false?null:date===today?knownTotal(stock.row,now):end?s.pnl.total:null;
          last=total===null?null:{total,flat,base:s.limits.totalLoss*10};
        }
        line.at.set(date,{...last,seen:s.state!=='missing'});
      }
      return line;
    }));
    // Before the opening a folder of today is only prepared.
    const dates=all.filter(date=>date>=from && (date!==today || opened || lines.some(line=>line.at.get(date)?.seen)));
    const zero=lines.every(line=>line.zero!==null)?lines.reduce((sum,line)=>sum+line.zero,0):null;
    const days=dates.map(date=>{
      const parts=lines.map(line=>line.at.get(date)), base=parts[0].base;
      const sure=zero!==null && parts.every(part=>Number.isFinite(part.total) && part.base===base);
      return {date,percent:sure?100*(parts.reduce((sum,part)=>sum+part.total,0)-zero)/base:null};
    });
    const books=await Promise.all(stocks.map(stock=>finished(stock.root,stock.dates,from).catch(()=>null)));
    const sum=key=>books.every(Boolean)?books.reduce((n,book)=>n+book[key],0):null;
    return {...out,started:true,from,sessions:days.length,days,ended:sum('ended'),wins:sum('wins')};
  } catch { return out; }
}

// Trusted means the local page or the owner's signed-in phone. Every other reader gets the restricted run.
export async function attachLive(body,env=process.env,trusted=false) {
  if(body.view==='live-status') {
    const now=Date.now(),run=await stockRun(env,now,trusted),rows=await otherRuns(env,now,trusted);
    const every=[{ticker:TICKER,name:NAMES[TICKER],run,part:true},...rows], total=trusted?together(every,now):null;
    if(trusted && env.PRISM_LIVE_OCI_ROOT) body.live.sofar=await soFar(every,env,now);
    const others=rows.filter(row=>row.part).map(({ticker,name,run})=>({ticker,name,run}));
    if(!trusted) for(const row of [{run},...others]) restrict(row.run);
    Object.assign(body.live,{run},others.length?{others}:{},total?{total}:{});
  }
  if(!body.live.items?.length)return;
  const root=env.PRISM_SWING_RESEARCH_ROOT,today=kstDay(Date.now());
  const [dev,fwd]=await Promise.all(['development','forward'].map(mode=>research(root,mode,today)));
  for(const row of body.live.items) {
    const development=dev.symbols?.[row.ticker]??{state:dev.state};
    const forward=fwd.symbols?.[row.ticker]??{state:fwd.state};
    row.study={development,forward};
  }
  await Promise.all(body.live.items.map(async row=>{row.record=await pastResults(row.ticker,env);}));
}
