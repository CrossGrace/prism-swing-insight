// Approved SL research only. No model trading input or broker interface.
import {existsSync,lstatSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {randomUUID, createHash} from 'node:crypto';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {WATCH_COMPANIES as COMPANIES,SECTIONS} from '../dashboard/swing/policy-lab/market-intelligence-config.mjs';
import {kstDate} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {fetchReport,reportSections} from './collect_market_intelligence.mjs';
import {sourceTimes} from './market_intelligence_source_time.mjs';
import {publicProfile} from './watch_company_profile.mjs';
import {locate} from './db1_locate.mjs';

const ticker='005850', identity={ticker,symbol:ticker,name:'에스엘',corp_code:'00125521',market:'KOSPI'};
const home=join(homedir(),'.local/state/prism-watchlist',ticker);
const check=(ok,code='INVALID_COMPANY_RECORD')=>{if(!ok) throw Error(code);};
const privateFile=(file,dir=false)=>{
  const st=lstatSync(file);
  check((dir?st.isDirectory():st.isFile()) && st.uid===process.getuid() && !(st.mode&0o077),'PRIVATE_FILE_REQUIRED');
};
function read(file) {
  privateFile(file);
  check(lstatSync(file).size<8_000_000);
  return JSON.parse(readFileSync(file,'utf8'));
}
function create(file,object) {
  writeFileSync(file,JSON.stringify(object)+'\n',{flag:'wx',mode:0o600,flush:true});
}
function calendar(root,day) {
  const path=locate(join(root,'../market/mi.sqlite3'));
  const db=new DatabaseSync(path,{readOnly:true});
  try {
    const {calendar,revision}=db.prepare('SELECT calendar, revision FROM db1_config').get();
    check(createHash('sha256').update(calendar).digest('hex')===revision,'CALENDAR_CHANGED');
    const cfg=JSON.parse(calendar);
    check(cfg.watch_prices===1 && cfg.symbols.includes(ticker) &&
      cfg.coverage.from<=day && cfg.coverage.to>=day,'CALENDAR_OUT_OF_RANGE');
    return cfg.sessions.find(row=>row.date===day);
  } finally {db.close();}
}
function verify(row) {
  check(Object.entries(identity).every(([k,v])=>row[k]===v) && row.decisionEligible===false &&
    row.report_date===kstDate(Date.parse(row.collected_at)) &&
    row.sections.length===4 && new Set(row.sections.map(s=>s.id)).size===4);
  for (const s of row.sections) {
    check(Object.hasOwn(SECTIONS,s.id) && (s.summary===null || (typeof s.summary==='string' &&
      s.summary.trim() && s.sources.length>0)));
    for (const link of s.sources) {
      const url=new URL(link.url);
      check(link.title && url.protocol==='https:' && !url.username && !url.password &&
        (!link.date || link.date<=row.report_date) &&
        (!link.publishedAt || Date.parse(link.publishedAt)<=Date.parse(row.collected_at)));
    }
  }
  check(row.profile.filing==='20261116001175' && row.profile.sources.length>=8 &&
    row.status===(row.sections.every(s=>s.summary)?'COMPLETE':'PARTIAL'));
  return row;
}
function publish(root,row) {
  verify(row);
  const file=join(root,'company.json');
  if (existsSync(file)) {
    const previous=verify(read(file));
    if (previous.collected_at>row.collected_at || (previous.collected_at===row.collected_at &&
      (previous.phase!=='reference' || row.phase==='reference'))) return;
  }
  const temp=file+'.'+randomUUID();
  create(temp,row);
  renameSync(temp,file);
  verify(read(file));
}
function approved(root) {
  const flag=join(root,'company.enabled');
  if (!existsSync(flag)) return false;
  privateFile(flag);
  return true;
}
function present(row) {
  return {ticker,status:row.status,date:row.report_date,phase:row.phase,
    collected_at:row.collected_at,missing:row.sections.filter(s=>!s.summary).map(s=>s.id)};
}
export async function company(action,{root=home,clock=()=>new Date(),fetcher=fetch,
  key=process.env.PERPLEXITY_API_KEY?.trim(),session=calendar,profile=publicProfile}={}) {
  check(['init','refresh','status'].includes(action),'ACTION_REQUIRED');
  privateFile(root,true);
  const dir=join(root,'company-history');
  if (action==='status') {
    const latest=present(verify(read(join(root,'company.json'))));
    const today=join(dir,kstDate(+clock()));
    const enabled=approved(root);
    if (existsSync(today+'.claim') && !existsSync(today+'.json'))
      return {ticker,enabled,status:existsSync(today+'.response')?'PENDING_REVIEW':'PAID_RESULT_UNKNOWN',latest};
    return {...latest,enabled};
  }
  if (action==='refresh' && !approved(root)) return {ticker,status:'DISABLED'};
  if (!existsSync(dir)) mkdirSync(dir,{mode:0o700});
  privateFile(dir,true);
  const seed=join(dir,'profile-2026Q3.json');
  if (action==='init') {
    if (!existsSync(seed)) {
      const data=await profile(fetcher);
      const received=clock();
      check(kstDate(+received)>='2026-12-09');
      create(seed,verify({...identity,...data,provider:'DART/KIND/SL',phase:'reference',status:'COMPLETE',
        decisionEligible:false,report_date:kstDate(+received),collected_at:received.toISOString()}));
    }
    const row=verify(read(seed));
    publish(root,row);
    return present(row);
  }
  const startedAt=clock(), day=kstDate(+startedAt);
  const active=session(root,day);
  if (!active) return {ticker,status:'CLOSED',date:day};
  const at=time=>Date.parse(day+'T'+time+':00+09:00');
  const prefix=join(dir,day), done=prefix+'.json', raw=prefix+'.response', claim=prefix+'.claim';
  if (existsSync(done)) {
    const row=verify(read(done));
    check(row.report_date===day);
    publish(root,row);
    return present(row);
  }
  const baseline=verify(read(seed));
  if (!existsSync(raw)) {
    check(!existsSync(claim),'PAID_RESULT_UNKNOWN');
    check(+startedAt>=at('08:18') && +startedAt<at('08:30') && +startedAt<at(active.open),'OUTSIDE_WINDOW');
    check(key && COMPANIES[ticker]?.name===identity.name,'CONFIG_REQUIRED');
    await fetchReport({ticker,key,startedAt,reportDate:day,maxTokens:5500,fetcher:async(url,init)=>{
      check(approved(root) && url==='https://api.perplexity.ai/v1/agent','NOT_APPROVED');
      // Claim before any network activity. A timeout cannot safely be retried.
      create(claim,{ticker,day,at:startedAt.toISOString()});
      const reply=await fetcher(url,init);
      check(reply.ok,'PROVIDER_ERROR');
      const bytes=Buffer.from(await reply.arrayBuffer());
      check(bytes.length<5_000_000 && !bytes.includes(key),'UNSAFE_REPLY');
      const received=clock();
      create(raw,{ticker,day,received:received.toISOString(),body:bytes.toString('base64')});
      return new Response(bytes);
    }});
  }
  const saved=read(raw), request=read(claim), captured=Date.parse(saved.received), start=Date.parse(request.at);
  check(request.ticker===ticker && request.day===day && saved.ticker===ticker && saved.day===day &&
    start>=at('08:18') && start<at('08:30') && start<=captured && captured<=+clock() && kstDate(captured)===day);
  const body=JSON.parse(Buffer.from(saved.body,'base64').toString('utf8'));
  const sections=reportSections(body,day,source=>sourceTimes(source,start)?{}:null);
  const available=clock();
  check(+available>=captured);
  const row=verify({...identity,provider:'Perplexity',decisionEligible:false,report_date:day,
    collected_at:saved.received,available_at:available.toISOString(),phase:+available<at(active.open)?'preopen':'late',
    status:sections.every(s=>s.summary)?'COMPLETE':'PARTIAL',sections,
    profile:{...baseline.profile,sections:baseline.sections}});
  create(done,row);
  publish(root,row);
  return present(row);
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  try {
    const result=await company(process.argv[2]);
    console.log(JSON.stringify(result));
    if (!['COMPLETE','CLOSED','DISABLED'].includes(result.status) || result.phase==='late') process.exitCode=1;
  } catch(error) {
    console.error(/^[A-Z_]{3,32}$/.test(error.message)?error.message:'COMPANY_INCOMPLETE');
    process.exitCode=1;
  }
}
