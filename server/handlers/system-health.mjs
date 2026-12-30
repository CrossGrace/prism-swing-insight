// The dashboard, incident skill and MCP all read this public projection.
// Never forward broker text, order references, positions, prices or approval files.
import {closingCall,livePolicies,missingReference,waitingForClose} from '../../dashboard/swing/gui/model.mjs';
import {createHash} from 'node:crypto';
import {lstat, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {displayHistory} from './db1-indicators.mjs';
import {NAMES as tickers, liveRun, requiredChecks} from './live-run.mjs';
import {ledger} from './live-session-log.mjs';
import {leftRows,registry} from './watch-summary.mjs';

const kst=ms=>new Date(ms+32400000).toISOString();
const today=(value,day,now)=>{
  if(typeof value!=='string'||!/(Z|[+-]\d{2}:\d{2})$/.test(value))return null;
  const ms=Date.parse(value);
  return Number.isFinite(ms)&&ms<=now&&kst(ms).startsWith(day)?new Date(ms).toISOString():null;
};
const recent=(at,now,seconds)=>!!at&&Date.parse(at)<=now+2000&&now-Date.parse(at)<=seconds*1000;
const bool=value=>typeof value==='boolean'?value:null;

async function privateText(path,limit){
  const s=await lstat(path);
  if(!s.isFile()||s.size>limit||(s.mode&0o077)||s.uid!==process.getuid())throw Error('invalid record');
  return readFile(path,'utf8');
}

async function alertTest(root,day,now){
  const missing={at:null,delivered:null};
  if(!root)return missing;
  try{
    const {deliveries}=JSON.parse(await privateText(join(root,'state.json'),1000000));
    const entry=deliveries.findLast(d=>d.kind==='test'&&today(d.at,day,now));
    return entry?{at:today(entry.at,day,now),delivered:bool(entry.delivered)}:missing;
  }catch{return missing;}
}

function runtime(run,day,now,trading,log,alert,cal){
  const f=run.feed,s=run.status,p=run.preflight;
  const available=f.state==='ok';
  const current=available&&f.connected===true&&recent(f.at,now,15)&&recent(f.receivedAt,now,60)&&recent(f.tradeAt,now,60);
  const auction=closingCall(f,now);
  const waiting=auction&&waitingForClose(f,now)&&cal?.open===f.session.open&&cal.close===f.session.close;
  const feed={state:!trading||waiting?'wait':!available?'unknown':auction?'warn':current&&f.depth&&f.vi===false&&f.halted===false?'ok':'warn',
    connected:bool(f.connected),tradeAt:f.tradeAt??null,receivedAt:f.receivedAt??null,
    depth:bool(f.depth),vi:bool(f.vi),halted:bool(f.halted)};
  const valid=s.state==='ok'&&s.date===day&&today(s.at,day,now+2000);
  const mode=valid?s.mode:null;
  const reconciled=valid?bool(s.lastReconcile?.ok):null;
  const armed=valid?bool(s.armed):null;
  const unsafe=mode==='HALTED'||reconciled===false||log.unresolved===true
    ||(mode==='LIVE'&&(armed!==true||!s.openOrders||s.openOrders.some(o=>['intent','unknown'].includes(o.state))));
  const executor={mode,at:valid||null,armed,reconciled,
    policy:valid&&['one-share-test',...livePolicies].includes(s.policy)?s.policy:null,
    state:unsafe?'error':!trading?'wait':!valid?'unknown':!recent(s.at,now,180)||reconciled!==true
      ||!recent(s.lastReconcile?.at,now,180)?'warn':log.unresolved===null?'unknown':'ok'};
  const checked=p.state==='ok'&&today(p.at,day,now);
  const complete=checked&&p.complete;
  const preflight={at:checked||null,total:requiredChecks.length,decision:complete?p.decision:null,
    passed:complete?p.passed:null,failed:[],unknown:[]};
  if(complete){
    for(const c of p.failed)preflight[c.ok===false?'failed':'unknown'].push(c.id);
  }else preflight.unknown=[...requiredChecks];
  const fresh=valid&&recent(valid,now,180);
  const hit=s.limits?.hit;
  const monitor={held:fresh?bool(s.position?.held):null,
    limitHit:!fresh?null:hit===null?'NONE':['DAY','TOTAL'].includes(hit)?hit:null,
    buyBlocks:fresh && !s.buyBlocks?.includes('UNKNOWN')?s.buyBlocks:null};
  return {feed,executor,preflight,ledger:log,alert,monitor};
}

const priority=['error','warn','unknown','info'];
const names={auth:'한투 인증',account:'주문 가능 조회',firstAuth:'첫 인증',firstBalance:'첫 잔고 조회',firstNxt:'첫 NXT 호가',
  nxt:'NXT 호가',disk:'디스크',storage:'저장소',gui:'대시보드',tailscale:'Tailscale 웹',mcp:'MCP',services:'운영 서비스',
  db1:'DB1 일봉',archive:'시황 보관소',watch:'관심종목 시세',decision:'장전 판단',schedule:'작업 일정',
  early:'판단 전 사전 점검',bars:'OCI 분봉',company:'기업 자료',research:'연구 3종목 자료 수집',final:'장전 최종 대조',verify:'장전 검증',collect:'장전 자료 수집'};
const penny=['034830','012800','009270'];

// Same ids and names as CLOSE_JOBS in tools/swing_health.py.
export const jobNames={'swing-evening':'야간 연구','oci-feed':'실시간 시세','oci-report':'마감 보고','oci-flows':'수급 저장',
  'db1-close':'DB1 마감','db1-feed':'DB1 시세 기록','company-filings':'공시·실적','db1-gather':'DB1 지표·뉴스·AI 결정',
  'symbol-days':'하루 요약','policy-lab':'나란히 모의','offsite-backup':'D드라이브 사본'};
export function grouped(body,oci,trading){
  const {rows,calendar}=body, groups=new Map();
  function add(id,state,label,row,at){
    const g=groups.get(id)??{id,state,label,rows:[],at:at??null};
    if(priority.indexOf(state)<priority.indexOf(g.state))g.state=state;
    if(row&&!g.rows.includes(row))g.rows.push(row);
    if(at&&(!g.at||Date.parse(at)>Date.parse(g.at)))g.at=at;
    groups.set(id,g);
  }
  const active=id=>!rows[id]?.recoveredAt&&['warn','error'].includes(rows[id]?.state);
  const empty=id=>[...penny,'010060','account'].includes(id)&&rows[id]?.reason==='emptyBook'
      &&['wait','warn'].includes(rows[id]?.state)
      &&!!calendar?.open&&rows[id].at?.slice(11,16)<calendar.open;
  const gap=rows.storage?.values?.minuteGapSymbol;
  const source=active('collect')&&['FAILED','PARTIAL'].includes(body.oci?.collect);
  const dependent=body.oci?.failed?.length&&body.oci.failed.every(x=>['collect','verified'].includes(x));
  for(const [key,r] of Object.entries(rows)){
    if(r.recoveredAt||(!empty(key)&&!['warn','error','unknown'].includes(r.state)))continue;
    const put=(id,label,state=r.state)=>add(id,state,label,key,r.at);
    // The first installed probe was 11:00:15 KST on 22 Dec (#147); never infer a passed test.
    if(r.state==='unknown'&&r.reason==='missing'&&r.at==='2026-12-22T11:00:15+09:00'
        &&calendar?.day==='2026-12-22'&&['firstAuth','firstBalance','firstNxt','nxt'].includes(key)){
      put('before-probe','점검기 설치 전 미실시','info');continue;
    }
    if(key==='early'&&r.state==='warn'&&r.reason==='earlyHold'&&active('collect')){put('early','판단 전 사전 점검 당시 보류','info');continue;}
    if(key==='early'){put('early',names.early);continue;}
    if(r.state==='unknown'){put('missing','미확인 검사');continue;}
    if(empty(key)||(key==='account'&&r.state==='warn'&&penny.some(empty)&&r.reason==='incomplete'&&r.values?.total===3
        &&penny.every(k=>empty(k)||rows[k]?.state==='ok')&&r.values.count===penny.filter(k=>!empty(k)).length)){
      put('opening-book','장전 빈 호가와 매수 가능 조회 보류','info');continue;
    }
    if(key==='collect'||(key==='verify'&&source&&r.state==='warn'&&body.oci.verify==='PARTIAL')||
       (key==='final'&&r.state==='warn'&&dependent&&source)){
      put('collect','OCI 장전 자료 수집'+(rows.collect?.reason==='partial'?' · '+missingReference(rows.collect.values?.missing):''));continue;
    }
    if(key==='storage'&&gap&&r.state==='warn'&&r.reason==='incomplete'&&calendar?.previous===r.values.day
        &&body.symbols?.[gap]?.price?.daily===r.values.day&&body.symbols[gap].price.dueGaps>0){
      put('price'+gap,tickers[gap]+' 전 거래일 분봉 누락');continue;
    }
    if(key.startsWith('close')){const code=key.slice(5);put('price'+code,tickers[code]+' 종가·분봉');continue;}
    if(key.startsWith('paper')){put(key,tickers[key.slice(5)]+' 모의 원장');continue;}
    const failed=key==='services'?r.values?.failedJobs?.map(id=>jobNames[id])??[]:[];
    if(failed.length){
      put(key,(r.values.count<r.values.total?names.services+' 중지 · ':'')+'예약 작업 실패 · '+failed.join(', '));continue;
    }
    put(key,key==='db1'&&r.values?.day?'DB1 일봉 · '+r.values.day:names[key]||key);
  }
  if(!body.stale&&body.session&&calendar)for(const [code,symbol] of Object.entries(body.symbols)){
    if(['FAILED','STALE','CLOSE','PARTIAL'].includes(symbol.price.state))
      add('price'+code,'warn',tickers[code]+' 시세',null,symbol.price.asOf);
    if(['FAILED','NO_PLAN','UNVERIFIED','INCOMPLETE'].includes(symbol.state))
      add('paper'+code,'warn',tickers[code]+' 모의 원장',null,symbol.book.attemptAt);
  }
  const {feed,executor,preflight,ledger}=oci;
  if(executor.state==='error'||executor.state==='warn'||(trading&&executor.state==='unknown'))
    add('executor',executor.state,'주문 실행기 상태 확인',null,executor.at);
  if(trading&&!['ok','wait'].includes(feed.state))add('feed',feed.state,'실시간 시세 확인',null,feed.tradeAt);
  if(ledger.errors>0)add('history','info','당일 실행 오류 기록',null,ledger.lastErrorAt);
  if(executor.mode==='LIVE'&&preflight.decision!=='GO')
    add('live-block','error','실전 실행 중 사전점검 미통과',null,preflight.at);
  if(body.stale||body.calendarUnknown)add('stale','unknown','점검 시각 또는 거래일 미확인',null,body.at);
  return [...groups.values()].sort((a,b)=>priority.indexOf(a.state)-priority.indexOf(b.state));
}

// Match tools/kis_titles.py: the stocks that trade, without one that left, and a later stock of the watchlist in its place.
const titleWords={'010060':['oci','폴리실리콘'],'005850':['에스엘','자동차부품','헤드램프'],'005930':['삼성전자','반도체'],
  '010120':['lselectric','ls일렉트릭','전력기기','변압기']};
function titlePacket(raw){
  // The Python writer sorts keys and preserves floats (100.0) and long integer flows.
  // Retain those exact source tokens and reject duplicate keys before hashing.
  const packet=JSON.parse(raw,(key,value,ctx)=>{
    if(['value','foreign','institution'].includes(key)&&Number.isFinite(value))return JSON.rawJSON(ctx.source);
    if(value&&typeof value==='object'&&!Array.isArray(value)){
      if(Object.keys(value).some((k,i,keys)=>i>0&&keys[i-1]>=k))throw Error('unsorted packet');
    }
    return value;
  });
  if(raw!==JSON.stringify(packet)||!/^[a-f0-9]{64}$/.test(packet.inputHash))return null;
  const {inputHash,...body}=packet;
  return createHash('sha256').update(JSON.stringify(body)).digest('hex')===inputHash?body:null;
}

// R1 display only. Reject reconstructed packets, future data and inconsistent counts.
// A missing title source must never block the rest of the preopen checks.
async function titleSummary(root,day,previous,now,codes){
  if(!root)return null;
  const cutoff=day+'T08:33:00+09:00';
  async function read(code){
    try{
      const v=titlePacket(await privateText(join(root,day,code+'.json'),1000000));
      if(!v)return null;
      const {quality:q,receivedAt:at,titles}=v;
      const stamp=s=>typeof s==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?\+09:00$/.test(s)&&
        Number.isFinite(Date.parse(s));
      if(v.version!==1||v.origin!=='live'||v.decisionEligible!==false||v.ticker!==code||
          v.day!==day||v.cutoff!==cutoff||!Array.isArray(titles)||titles.length>200||
          !previous||previous>=day||v.numbers?.length!==1||v.numbers[0].id!=='KIS.0001'||
          v.numbers[0].observedDay!==previous||v.flows?.length!==1||v.flows[0].day!==previous||
          q.titles!==titles.length||q.tagged!==q.titles)return null;
      if(at!==null||q.titles){
        if(!stamp(at)||!at.startsWith(day)||Date.parse(at)<Date.parse(cutoff)||Date.parse(at)>now||
            Date.parse(at)>=Date.parse(day+'T08:35:00+09:00'))return null;
      }
      const ids=new Set(),texts=new Set();
      let hits=0;
      for(const t of titles){
        if(Object.keys(t).join()!=='id,publishedAt,tagged,title'||t.tagged!==true||
           typeof t.id!=='string'||!t.id||t.id.trim()!==t.id||ids.has(t.id)||
           typeof t.title!=='string'||!t.title||t.title.trim().replace(/\s+/gu,' ')!==t.title||texts.has(t.title)||
           !stamp(t.publishedAt)||t.publishedAt.includes('.')||Date.parse(t.publishedAt)>Date.parse(cutoff)||
           Date.parse(t.publishedAt)<=Date.parse(previous+'T08:33:00+09:00'))return null;
        ids.add(t.id);
        texts.add(t.title);
        const text=t.title.toLowerCase().replaceAll(' ','');
        if(titleWords[code].some(word=>text.includes(word)))hits++;
      }
      const quality=titles.length>=3&&2*hits>=titles.length?'OK':titles.length?'THIN':'MISSING';
      if(q.nameHit!==hits||q.status!==quality)return null;
      return {count:q.titles,quality:q.status,receivedAt:at};
    }catch{return null;}
  }
  return Object.fromEntries(await Promise.all(codes.map(async code=>[code,await read(code)])));
}

// The writer publishes immutable files by atomic replacement. Cache only the
// publication metadata, never the study contents or security-sensitive fields.
const publications=new Map();
async function eveningReport(root,day,now,failed){
  async function read(mode){
    if(!root||!day)return null;
    try{
      const file=join(root,mode+'.json'),s=await lstat(file);
      const key=[file,s.dev,s.ino,s.ctimeMs,s.size,day].join(':');
      if(publications.get(mode)?.key===key)return publications.get(mode).status;
      const v=JSON.parse(await privateText(file,32000000));
      if(v.profile!=='SWING-BLIND-v1'||v.holdout!=='LOCKED'||v.decisionEligible!==false||v.mode!==mode||
          !today(v.archivedAt,day,now)||!v.digest||!['INPUT_UNAVAILABLE','CONTINUE_CAPTURE'].includes(v.status))return null;
      publications.set(mode,{key,status:v.status});
      return v.status;
    }catch{return null;}
  }
  return {day,serviceFailed:failed===true?true:null,development:await read('development'),forward:await read('forward')};
}

export async function systemReport(body,env,now=Date.now()){
  const day=kst(now).slice(0,10), hm=kst(now).slice(11,16), cal=body.calendar;
  const trading=!body.stale&&body.session&&cal?.day===day&&hm>=cal.open&&hm<cal.close;
  const [run,log,alert,history]=await Promise.all([liveRun(env,now,true),ledger(env.PRISM_LIVE_OCI_ROOT,day,now),
    alertTest(env.PRISM_SWING_ALERT_ROOT,day,now),
    displayHistory(env.PRISM_DISPLAY_FRED_ROOT,new Date(now).toISOString()).catch(()=>({}))]);
  const {errors,lastErrorAt,unresolved}=log;
  const oci=runtime(run,day,now,trading,{errors,lastErrorAt,unresolved},alert,cal);
  const groups=grouped(body,oci,trading);
  const indicators=history.indicatorStatus??null;
  if(env.PRISM_DISPLAY_FRED_ROOT){
    const entries=Object.values(indicators??{});
    const failed=entries.filter(r=>r.error||r.delayed);
    const awaiting=entries.filter(r=>r.awaiting);
    const lastCheck=rows=>rows.map(r=>r.checkedAt).filter(Boolean).sort().at(-1)??null;
    if(!entries.length||failed.length)groups.push({id:'fred',state:entries.length?'warn':'unknown',
      label:'거시경제 차트 수집 확인',rows:[],at:lastCheck(failed)});
    if(awaiting.length)groups.push({id:'publication',state:'info',label:'미국 지수 원천 자료 대기',rows:[],at:lastCheck(awaiting)});
    groups.sort((a,b)=>priority.indexOf(a.state)-priority.indexOf(b.state));
  }
  const counts=Object.fromEntries(priority.map(k=>[k,groups.filter(g=>g.state===k).length]));
  const state=counts.error?'error':body.stale||body.calendarUnknown?'unknown':counts.warn?'warn':counts.unknown?'unknown':'ok';
  const eveningDay=body.session&&cal?.close&&hm>=cal.close?day:cal?.previous??null;
  const evening=await eveningReport(env.PRISM_SWING_RESEARCH_ROOT,eveningDay,now,body.rows.services?.values?.eveningFailed);
  let gone=[],later=[];
  try{
    gone=leftRows(env.PRISM_WATCH_ROOT).map(row=>row.ticker);
    if(env.PRISM_WATCH_ROOT)later=(await registry(env.PRISM_WATCH_ROOT)).map(row=>row.ticker).filter(code=>titleWords[code]&&!tickers[code]);
  }catch{ /* an unreadable registry hides no stock */ }
  const kisTitles=await titleSummary(env.PRISM_KIS_TITLES_ROOT,day,cal?.previous,now,
    [...Object.keys(tickers).filter(code=>!gone.includes(code)),...later].slice(0,3));
  return {version:1,at:body.at,state,counts,groups,oci,indicators,kisTitles,evening};
}
