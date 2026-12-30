// Local watchlist publication only. Never dispatch collectors or share DB reader credentials.
import {lstat, readFile, readdir} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {modelLabel} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {archiveRuns,dailyRun,sessions} from './watch-paper.mjs';
import {flowSnapshot} from './flow.mjs';
import {companyFilings} from './company-filings.mjs';
import {prepared,stats} from '../../tools/pointb_session.mjs';
import {replayR4} from '../../tools/oci_r4.mjs';
import {DatabaseSync} from 'node:sqlite';
import {leftSymbols,locate,newest,symbols} from '../../tools/db1_locate.mjs';

const views = new Set(['live-status','live-policy','paper-policy','market-intelligence','agentic-decision']);
const symbol = value => typeof value==='string' && /^[0-9]{6}$/.test(value);
const text = (value,n=64) => typeof value==='string' ? value.slice(0,n) : null;
const num = value => Number.isFinite(value) ? value : null;
const fields = (obj,keys) => Object.fromEntries(keys.split(' ').map(k=>[k,num(obj?.[k])]));
const list = value => Array.isArray(value) ? value : [];
const day = value => /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;

async function json(dir,name) {
  const file=join(dir,name+'.json');
  const stat=await lstat(file);
  if(!stat.isFile() || stat.size>2_000_000) throw Error('INVALID_PUBLICATION');
  return JSON.parse(await readFile(file,'utf8'));
}

export async function registry(root) {
  if(!root) return [];
  if(!(await lstat(root)).isDirectory()) throw Error('INVALID_ROOT');
  const entries=Object.entries(await symbols(join(root,'symbols.json'),()=>json(root,'symbols')));
  if(!entries.length || entries.length>5000) throw Error('INVALID_REGISTRY');
  return entries.map(([ticker,name])=>{
    if(!symbol(ticker) || typeof name!=='string' || !name.trim() || name.length>50 || /[\x00-\x1f]/.test(name))
      throw Error('INVALID_IDENTITY');
    return {ticker,name};
  });
}

// A stock that left the watchlist is no item of it, but its saved records open. `left` is the day it left.
export const leftRows=root=>root?leftSymbols(join(root,'symbols.json')):[];
export async function lookup(root,ticker) {
  return [...await registry(root),...leftRows(root)].find(row=>row.ticker===ticker);
}

function prices(row) {
  const d=row.daily, m=row.minute;
  return {
    status:row.lastAttempt?.status==='ERROR'?'ERROR':text(row.status),asOf:text(row.as_of),
    daily:{...fields(d,'count close regularClose afterClose sma121'),through:day(d.through),
      closeStatus:text(d.closeStatus),closeVerified:d.closeVerified===true,afterMinute:text(d.afterMinute)},
    minute:{...fields(m,'count gaps days lastPrice'),through:day(m.through),last:text(m.last)},
    patterns:Object.fromEntries(['1m','5m','1d','1w'].map(k=>{
      const p=row.patterns?.[k];
      return [k,{status:text(p?.status),...fields(p,'matches eligible')}];
    })),
  };
}

// Only the most recent published daily window and last minute session, as of prices.json.
// Rank revisions before dropping exclusions to avoid resurrecting a quarantined bar.
async function charts(root,ticker,p,dailyOnly=false) {
  const folder=locate(join(root,'market')), file=join(folder,'mi.sqlite3');
  if(!p || !Number.isFinite(Date.parse(p.asOf)) || Date.parse(p.asOf)>Date.now() ||
      !(await lstat(folder)).isDirectory() || !(await lstat(file)).isFile()) return null;
  const db=new DatabaseSync(file,{readOnly:true,timeout:1000});
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    const cfg=JSON.parse(db.prepare('SELECT calendar FROM db1_config').get().calendar);
    if(cfg.watch_prices!==1 || !cfg.symbols.includes(ticker)) return null;
    const query=db.prepare(`WITH versions AS (
      SELECT start,ohlcv,confirmed,written,row_number() OVER(PARTITION BY end ORDER BY ${newest(db)}) AS n
      FROM db1_bars WHERE symbol=? AND interval=? AND origin='receipt' AND basis='unadjusted'
      AND start>=? AND end>? AND end<=? AND written<=? AND available<=?)
      SELECT start,ohlcv,written FROM versions WHERE n=1 AND confirmed=1 ORDER BY start DESC LIMIT ?`);
    const chart=(interval,through,limit)=>{
      if(!through) return [];
      const minute=interval==='1m';
      const since=minute?through+'T00:00:00.000000+00:00':'';
      return query.all(ticker,interval,since,since,p.asOf,p.asOf,p.asOf,limit).map(r=>{
        const kst=new Date(Date.parse(r.start)+9*3600000).toISOString(), date=kst.slice(0,10);
        const raw=JSON.parse(r.ohlcv);
        const payload=Object.fromEntries(['open','high','low','close','volume'].map(k=>[k,Number(raw[k])]));
        if(date>through || (minute && date!==through) || !Object.values(payload).every(n=>Number.isFinite(n)&&n>0) ||
           payload.low>Math.min(payload.open,payload.close) || payload.high<Math.max(payload.open,payload.close))
          throw Error('INVALID_BAR');
        return {day:date,slot:minute?'1m:'+kst.slice(11,16).replace(':','')+'00':'1d',
          entity:'KR.'+ticker,payload,written:r.written};
      });
    };
    return {'1d':chart('1d',p.daily.through,121),'1m':dailyOnly?[]:chart('1m',p.minute.through,400)};
  } finally { db.close(); }
}

function company(row) {
  const sections=(values,reference)=>list(values).slice(0,4).map(s=>({
    id:text(s.id),summary:text(s.summary,2000),reference,
    sources:list(s.sources).slice(0,6).flatMap(source=>{
      const url=URL.parse(source?.url);
      if(url?.protocol!=='https:' || url.username || url.password) return [];
      const link=url.hostname==='dart.fss.or.kr' && /^\d{14}$/.test(url.searchParams.get('rcpNo'))
        ? 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo='+url.searchParams.get('rcpNo') : null;
      return [{title:text(source.title,100),host:url.hostname,date:day(source.date),link}];
    }),
  }));
  return {date:day(row.report_date),phase:text(row.phase),status:text(row.status),received:text(row.collected_at),
    sections:[...sections(row.sections,row.phase==='reference'),...sections(row.profile?.sections,true)]};
}

async function companyHistory(dir,item) {
  const folder=join(dir,'company-history');
  if(!(await lstat(dir)).isDirectory() || !(await lstat(folder)).isDirectory()) return [];
  const files=(await readdir(folder)).filter(f=>/^\d{4}-\d\d-\d\d\.json$/.test(f)).sort().reverse().slice(0,60);
  const result=[];
  for(const file of files) {
    try {
      const v=await json(folder,file.slice(0,-5));
      if(v.ticker!==item.ticker || (v.symbol!=null && v.symbol!==item.ticker) || v.name!==item.name ||
         v.decisionEligible!==false || v.synthetic || file!==v.report_date+'.json' ||
         !new Date(v.report_date).toJSON()?.startsWith(v.report_date) ||
         !(Date.parse(v.collected_at)<=Date.now()) || (v.available_at && !(Date.parse(v.available_at)<=Date.now())) ||
         v.report_date>new Date(Date.now()+32400000).toISOString().slice(0,10)) continue;
      result.push(company(v));
    } catch { /* One unreadable publication must not hide other dates. */ }
  }
  return result;
}

// {day: {close,change}} of the regular session from the daily summary (tools/symbol_days.py). Empty without a summary.
export async function regularCloses(root,ticker,days) {
  const file=join(dirname(root),'prism-agent-db1/stores/summary/summary.sqlite3');
  let db;
  try {
    if(!(await lstat(file)).isFile()) return new Map();
    db=new DatabaseSync(file,{readOnly:true,timeout:1000});
    return new Map(db.prepare(`SELECT day,body->>'$.price.close' AS close,body->>'$.price.change' AS change FROM latest
      WHERE symbol=? AND day IN (SELECT value FROM json_each(?))`).all(ticker,JSON.stringify(days))
      .filter(r=>r.close>0).map(({day,close,change})=>[day,{close,change}]));
  } catch { return new Map(); }
  finally { db?.close(); }
}

// Every page compares a day in one way: against the regular close of the trading day before. `regular` is the regular close
// of the day itself, null while nobody knows it. Without the earlier regular close only two daily bars are left ('bars').
export async function lastChange(root,ticker,daily,[now,before]) {
  const closes=await regularCloses(root,ticker,[now.day,before?.day].filter(Boolean)), known=closes.get(now.day);
  const regular=known?.close??(daily?.through===now.day?daily.regularClose:null)??null;
  if(known) return {regular,change:known.change,basis:known.change===null?null:'regular'};
  const prior=closes.get(before?.day)?.close, base=prior??before?.close, change=base?100*((prior && regular || now.close)/base-1):null;
  // Beyond the daily price limit the two prices are on different scales, as after a split.
  if(change===null || Math.abs(change)>32) return {regular,change:null,basis:null};
  return {regular,change,basis:prior?'regular':'bars'};
}

// The result of a day beside a decision. It keeps the 15:19 comparison of the paper book until the regular close is saved.
export async function regularResults(root,ticker,results) {
  const closes=await regularCloses(root,ticker,Object.keys(results));
  return Object.fromEntries(Object.entries(results).map(([day,r])=>{
    const change=closes.get(day)?.change;
    return [day,Number.isFinite(change)?{...r,change,basis:'regular'}:{...r,basis:'1519'}];
  }));
}

export async function savedPrices(root,item) {
  const saved=await json(join(root,item.ticker),'prices');
  if((saved.symbol??saved.ticker)!==item.ticker || saved.decisionEligible!==false || saved.synthetic) throw Error('INVALID_PUBLICATION');
  return prices(saved);
}

// One row per symbol: the last daily close and the line of the last 60 sessions.
export async function watchRows(root) {
  return Promise.all((await registry(root)).map(async item=>{
    const row={...item,error:null,close:null,regular:null,change:null,basis:null,date:null,line:[]};
    try {
      const p=await savedPrices(root,item), bars=(await charts(root,item.ticker,p,true))?.['1d'] ?? [];
      const line=bars.slice(0,60).reverse().map(b=>b.payload.close);
      if(p.status==='ERROR') row.error='collect';
      if(!line.length) return {...row,error:'missing'};
      // The daily close may be an after-hours trade. The regular close is sent beside it when the two differ.
      const last=await lastChange(root,item.ticker,p.daily,bars.map(b=>({day:b.day,close:b.payload.close})));
      return {...row,line,...last,regular:last.regular===line.at(-1)?null:last.regular,date:bars[0].day,close:line.at(-1)};
    } catch { return {...row,error:'missing'}; }
  }));
}

function diagnostics(v) {
  return v.mode==='MINUTE_DIAGNOSTIC'?{dates:list(v.dates).map(day).slice(-2),status:text(v.status),
    count:num(v.minute_execution_metrics?.count),signals:num(v.signals)}:null;
}

function simulation(row,audit,view) {
  if(row.mode!=='PRICE_ONLY_RESEARCH' || row.version!==1 || !Number.isInteger(row.completed) ||
     !Number.isInteger(row.expected) || row.completed<0 || row.completed>row.expected) return null;
  const result={status:text(row.status),from:day(row.from),to:day(row.to),
    ...fields(row,'days completed expected'),coverage:fields(row.coverage,'sessions bars missingMinutes')};
  if(row.status!=='COMPLETE') return result;
  if(row.completed!==row.expected || !row.expected || row.execution!=='krx-equities-v1' ||
     row.retrospective!==true || !row.source || row.source!==audit?.source) return null;
  // Legacy R3 publications have no candidate ID or sizing tag.
  if([row,audit].some(v=>'candidateId' in v || 'sizing' in v)) {
    if(![row,audit].every(v=>v.candidateId===384872 && v.sizing==='R4_MARKED_EQUITY_V1')) return null;
    const plans=Object.entries(audit.audit.plans);
    if(!result.from || !result.to || plans.length!==row.completed || row.days!==row.completed) return null;
    const rejected=new Set();
    for(const [date,p] of plans) {
      if(!day(date) || date<row.from || date>row.to) return null;
      if(p.status==='INVALID') {
        if(p.entryDip!==null || p.action!=null || audit.audit.amendments?.[date]!=null) return null;
        rejected.add(date);
        continue;
      }
      if(!['ALLOW','WAIT'].includes(p.status) || !Number.isFinite(p.entryDip) ||
         p.entryDip<7.5 || p.entryDip>12.5 || p.spacing!==0.75 ||
         JSON.stringify(p.weights)!=='[10,10,10,20,20,30,0]' || JSON.stringify(p.targets)!=='[7,9,11]') return null;
      if(p.action!=null && (!['ALLOW','WAIT','AVOID'].includes(p.action) ||
          (p.action==='AVOID')!==(p.status==='WAIT'))) return null;
    }
    if(rejected.size) {
      if(!audit.audit.amendments || [audit.audit.fills,audit.audit.stressFills].some(book=>
        book.candidate.some(e=>e.side==='buy' && rejected.has(e.date)))) return null;
      result.invalidDates=[...rejected].sort();
    }
    result.candidatePolicy='R4';
  }
  if(view==='agentic-decision') {
    const plans=Object.entries(audit.audit.plans);
    if(plans.length!==row.completed) return null;
    result.plans=plans.map(([date,p])=>({date:day(date),status:text(p.status),entryDip:num(p.entryDip),
      ...(result.candidatePolicy==='R4' && p.action?{action:p.action}:{})}))
      .sort((a,b)=>b.date.localeCompare(a.date));
  }
  if(view==='paper-policy') {
    result.costs=fields(row.costs,'capital feeBps sellTaxBps slipBps stressSlipBps');
    for(const band of ['normal','stress']) {
      result[band]={};
      for(const key of ['fixed','candidate']) {
        const m=row[band][key];
        if(!Number.isFinite(m.net) || m.count!==m.trades.length || m.count!==m.wins+m.losses) return null;
        result[band][key]={...fields(m,'net drawdown count wins losses winRate avgWin avgLoss payoff'),
          trades:m.trades.slice(-100).map(t=>({opened:day(t.opened),closed:day(t.closed),reason:text(t.reason),
            ...fields(t,'net pnl maxFavorable maxAdverse')}))};
      }
    }
  }
  return result;
}

// Bind model names to archived results, never to the current preopen preference.
function verifiedLabel(profile,row,audit) {
  const label=modelLabel(profile);
  const digest=createHash('sha256').update(JSON.stringify([profile.model,profile.effort,row,audit])).digest('hex');
  if(!label || profile.digest!==digest || !/^[a-f0-9]{64}$/.test(row.answers)) throw Error('INVALID_R4_PROFILE');
  return label;
}

// A legacy R3 publication has one saved blind response per planned session.
async function r3Label(dir,ticker,audit) {
  try {
    const folder=join(dir,'blind');
    if(!(await lstat(folder)).isDirectory())return null;
    const pin=await json(folder,'pin');
    if(pin.ticker!==ticker || pin.mode!=='masked-price-only')return null;
    const label=modelLabel(pin), plans=Object.entries(audit.audit.plans);
    if(!label || !plans.length || plans.length>500)return null;
    for(const [date,op] of plans) {
      if(!day(date) || !(await lstat(join(folder,date))).isDirectory())return null;
      const r=await json(join(folder,date),'answer');
      const a=r.answer;
      if(r.web!==false || modelLabel(r)!==label || !isDeepStrictEqual(a.evidence_ids,['PRICE']) ||
         (a.action!=='AVOID' && a.risk!=='HIGH')!==(op.status==='ALLOW') ||
         Math.abs(10*a.entryFactor-op.entryDip)>1e-8 || !Number.isFinite(a.entryFactor))return null;
    }
    return label;
  } catch {return null;}
}

// The operator can pin R4 for a stock whose saved study is R3. Apply R4 to the same verified bars,
// hourly signals and blind answers, so that its result is shown and not only its name.
async function r4Replay(dir,ticker,row,audit,modelLabel) {
  const signals=await json(dir,'signals');
  // The replay engine accepts one code. Bars, not the code, determine the result.
  const days=prepared({version:1,ticker:'010060',sessions:await sessions(dir,ticker,row)});
  const plans=[];
  for(const d of days.slice(1)) {
    const {answer}=await json(join(dir,'blind',d.date),'answer');
    plans.push({...d,continuousLast:d.bars.at(-1).minute,signals:signals[d.date],answer,ids:['PRICE']});
  }
  const run=replayR4(plans), metrics=stats(days,run);
  const [verified]=await archiveRuns(dir,ticker,row,audit,[{key:'r4',normal:{metrics,fills:run.events}}]);
  return {run:verified,study:{candidatePolicy:'R4',modelLabel,completed:row.completed,
    normal:{candidate:{...fields(verified,'net drawdown count wins losses winRate avgWin avgLoss payoff'),
      trades:verified.settlements.map((t,i)=>({...t,reason:text(metrics.trades[i].reason)}))}}}};
}

// S1 uses the same two preopen decisions as R4. The digest binds each ledger
// to the exact R4 responses, dates, minute source, signals and cost assumptions.
async function samsungStudies(dir,row,audit,view,watch,profiles,studies) {
  let file;
  try {
    file=await json(dir,'s1-models');
    const variants=file.models;
    if(file.ticker!=='005930' || file.policy!=='005930.S1' || file.mode!=='PRICE_ONLY_RESEARCH' ||
       file.version!==1 || file.decisionEligible!==false || file.synthetic ||
       !Array.isArray(variants) || variants.length!==profiles.length)throw Error('INVALID_S1');
    for(const [i,{normal,stress,digest}] of variants.entries()) {
      const input=JSON.stringify([file.policy,profiles[i].digest,normal,stress]);
      if(createHash('sha256').update(input).digest('hex')!==digest)throw Error('INVALID_S1_BINDING');
      for(const band of [normal,stress])
        if(band.fills.some(f=>f.side==='buy' && studies[i].invalidDates?.includes(f.date)))throw Error('INVALID_S1_BUY');
    }
    const runs=await archiveRuns(dir,'005930',row,audit,variants);
    const models=studies.map((study,i)=>{
      const item={candidatePolicy:'S1',modelLabel:study.modelLabel,completed:study.completed,invalidDates:study.invalidDates};
      if(view==='agentic-decision') {
        item.plans=study.plans.map(p=>({...p,entryDip:p.entryDip===null?null:p.entryDip*7/10}));
      } else for(const band of ['normal','stress']) {
        const r=runs.find(x=>x.id===band+'-s1-'+i);
        item[band]={candidate:{...fields(r,'net drawdown count wins losses winRate avgWin avgLoss payoff'),
          trades:r.settlements.map((t,j)=>({...t,reason:text(variants[i][band].metrics.trades[j].reason)}))}};
      }
      return item;
    });
    if(view==='paper-policy')for(const band of ['normal','stress']) {
      const at=watch.runs.findIndex(r=>r.id===band+'-candidate');
      watch.runs.splice(at,0,...runs.filter(r=>r.id.startsWith(band+'-')));
    }
    watch.s1=models;
    watch.s1Status='COMPLETE';
  } catch(err) {
    if(err.code!=='ENOENT' || file)watch.s1Status='UNVERIFIED';
  }
}

async function compareModels(dir,ticker,row,audit,view,watch,original) {
  let pair;
  try {
    pair=await json(dir,'r4-models');
    if(pair.version!==1 || pair.ticker!==ticker || pair.decisionEligible!==false || pair.synthetic ||
       pair.mode!=='PRICE_ONLY_RESEARCH') throw Error('INVALID_R4_COMPARISON');
    const baseLabel=verifiedLabel(pair.original,row,audit);
    const {simulation:other,audit:book}=pair;
    const label=verifiedLabel(pair.additional,other,book);
    if(other.ticker!==ticker || other.decisionEligible!==false || other.synthetic ||
       label===baseLabel || book.ticker!==ticker || book.synthetic || other.answers===row.answers ||
       !/^[a-f0-9]{64}$/.test(row.signals) ||
       !['source','signals','candidateId','sizing','from','to','coverage','costs'].every(k=>isDeepStrictEqual(row[k],other[k])) ||
       !['normal','stress'].every(k=>isDeepStrictEqual(row[k].fixed,other[k].fixed)) ||
       !['fills','stressFills'].every(k=>isDeepStrictEqual(audit.audit[k].fixed,book.audit[k].fixed)))
      throw Error('MISMATCHED_R4_COMPARISON');
    const extra=simulation(other,book,view);
    if(extra?.candidatePolicy!=='R4') throw Error('INVALID_R4_COMPARISON');
    // Reconcile both ledgers before identifying either model on the decisions tab.
    if(view==='agentic-decision')await archiveRuns(dir,ticker,row,audit);
    const runs=await archiveRuns(dir,ticker,other,book);
    if(view==='paper-policy') {
      for(const band of ['normal','stress']) {
        const id=band+'-candidate';
        const run=runs.find(x=>x.id===id);
        watch.runs.splice(watch.runs.findIndex(x=>x.id===id)+1,0,{...run,id:band+'-additional'});
      }
    }
    original.modelLabel=baseLabel;
    watch.additional={...extra,modelLabel:label};
    watch.comparisonStatus='COMPLETE';
    if(ticker==='005930')await samsungStudies(dir,row,audit,view,watch,
      [pair.original,pair.additional],[original,watch.additional]);
  } catch(err) {
    if(err.code!=='ENOENT' || pair)watch.comparisonStatus='UNVERIFIED';
  }
}

export async function watchSnapshot(root,query) {
  const ticker=query.get('ticker'), view=query.get('view');
  const requested=view==='paper-policy' && query.has('date');
  if(!symbol(ticker) || !views.has(view) || query.size!==(requested?3:2) || requested && !day(query.get('date'))) return {status:400,body:{state:'invalid'}};
  const item=await lookup(root,ticker);
  if(!item) return {status:404,body:{state:'unregistered'}};
  const dir=join(root,ticker);
  async function load(file,extract) {
    try {
      if(!(await lstat(dir)).isDirectory()) return null;
      const v=await json(dir,file);
      if((v.ticker??v.symbol)!==ticker || (v.symbol!=null && v.symbol!==ticker) ||
         (file==='company' && v.name!==item.name) ||
         (file!=='audit' && v.decisionEligible!==false) || v.synthetic) return null;
      return await extract(v);
    } catch { return null; }
  }
  if(requested) {
    const target=query.get('date');
    const bars=await load('simulation',async row=>{
      const audit=await load('audit',v=>v);
      if(!simulation(row,audit,'paper-policy')) return null;
      const found=(await sessions(dir,ticker,row)).find(([d])=>d===target);
      return found?.[1].map(b=>b.slice(0,6));
    });
    return bars?{status:200,body:{ticker,view,date:target,bars}}:{status:404,body:{state:'unavailable'}};
  }
  const watch={...item,decisionEligible:false};
  if(view==='live-status' || view==='market-intelligence') {
    watch.prices=await load('prices',prices);
    watch.charts=await charts(root,ticker,watch.prices).catch(()=>null);
    if(view==='market-intelligence') {
      const {PRISM_FLOW_STORE,PRISM_FEED_ROOT}=process.env;
      watch.flow=await flowSnapshot(PRISM_FLOW_STORE || (PRISM_FEED_ROOT && join(PRISM_FEED_ROOT,'flows.sqlite3')),ticker);
      watch.company=await load('company',v=>{
        if((v.collected_at && !(Date.parse(v.collected_at)<=Date.now())) ||
           (v.available_at && !(Date.parse(v.available_at)<=Date.now())) ||
           (v.report_date && v.report_date>new Date(Date.now()+32400000).toISOString().slice(0,10))) return null;
        return company(v);
      });
      watch.filings=await companyFilings(root,ticker);
      watch.history=await companyHistory(dir,item).catch(error=>error.code==='ENOENT'?[]:null);
    }
  } else {
    watch.diagnostic=await load('diagnostic',diagnostics);
    if(view==='paper-policy') {
      watch.runs=[];
      const p=await load('prices',prices);
      watch.dailyStatus='UNAVAILABLE';
      const daily=await load('daily-replay',async row=>{
        if(!p || p.status==='ERROR') return null;
        let vintage=p;
        if(p.asOf!==row.as_of) {
          // Keep the user's last daily research ledger alongside newer forward prices.
          if(!day(row.end) || !(Date.parse(row.as_of)<Date.parse(p.asOf))) return null;
          const selected=await json(join(dir,'forward'),'selection');
          if(selected.ticker!==ticker || selected.mode!=='PAPER_ONLY' || selected.decisionEligible!==false)return null;
          vintage={...p,asOf:row.as_of,daily:{through:row.end}};
          watch.dailyFrozen=true;
          watch.asOf=row.as_of;
        }
        if(['GAP','INSUFFICIENT'].includes(row.status)) {
          watch.dailyStatus=row.status;
          return null;
        }
        return dailyRun(row,vintage,(await charts(root,ticker,vintage,true))['1d']);
      });
      if(daily) {
        watch.runs.push(daily);
        watch.dailyStatus='COMPLETE';
        if(!watch.dailyFrozen) watch.asOf=p.asOf;
      }
    }
    watch.simulation=await load('simulation',async row=>{
      const audit=await load('audit',v=>v);
      const result=simulation(row,audit,view);
      if(view==='paper-policy' && result?.status==='COMPLETE') {
        watch.archiveStatus='UNVERIFIED';
        watch.runs.unshift(...await archiveRuns(dir,ticker,row,audit));
        watch.archiveStatus='COMPLETE';
      }
      if(result?.candidatePolicy==='R4' && ['paper-policy','agentic-decision'].includes(view))
        await compareModels(dir,ticker,row,audit,view,watch,result);
      if(result?.status==='COMPLETE' && !result.candidatePolicy && ['paper-policy','agentic-decision'].includes(view))
        result.modelLabel=await r3Label(dir,ticker,audit);
      if(result?.status==='COMPLETE' && result.modelLabel && !result.candidatePolicy && view==='paper-policy') {
        const extra=await r4Replay(dir,ticker,row,audit,result.modelLabel).catch(()=>null);
        if(extra) {
          watch.runs.unshift(extra.run);
          watch.r4=extra.study;
        }
      }
      return result;
    });
  }
  return {status:200,body:{ticker,view,watch}};
}
