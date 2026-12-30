import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {projectHealth} from '../server/handlers/swing-health.mjs';
import {grouped} from '../server/handlers/system-health.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {Element,add,documentStub,globals,settle} from './fixtures/fake-dom.mjs';

const at = '2026-12-21T08:56:15+09:00', now = Date.parse(at);
function sample() {
  const keys = ('auth 034830 012800 009270 010060 services disk storage gui watch schedule close010060 '+
    'collect verify early decision r3 r4 final db1 archive close005850 account bars company').split(' ');
  const rows = Object.fromEntries(keys.map(id => [id, {
    state:'ok',at,lastOk:at,ms:3,reason:/^\d+$/.test(id) ? 'quote' : 'checked',
    values:{day:'2026-12-18',price:980,unit:1,limit:980,token:'secret'}, secret:'private',
  }]));
  return {version:1, date:at.slice(0,10), at, rows, session:true};
}

test('research storage warns on its own without symbols, codes or paper eligibility', () => {
  const d=sample(), check=()=>projectHealth(d,now);
  assert.equal(check().rows.research,undefined);
  const row={state:'warn',reason:'incomplete',at,lastOk:null,ms:1,
    values:{count:2,total:3,day:'2026-12-18',symbols:{'000660':{error:'private'}}}};
  d.rows.research=row;
  assert.deepEqual(check().rows.research.values,{count:2,total:3,day:'2026-12-18'});
  assert.equal(check().state,'warn');
  assert.equal(check().paperReady,true);
  assert.doesNotMatch(JSON.stringify(check()),/000660|private/);
  assert.equal(check().issues,1);
  Object.assign(row,{state:'ok',reason:'partial'});
  assert.equal(check().issues,0);
  Object.assign(row,{reason:'free text'});
  assert.equal(check().rows.research.state,'unknown');
});

test('a daily close that is not final yet is shown as a wait and explained, not counted', async () => {
  const d=sample(), usual=projectHealth(sample(),now);
  Object.assign(d.rows.db1,{state:'wait',reason:'closeWait',values:{day:'2026-12-17'}});
  const {rows,state,issues}=projectHealth(d,now);
  assert.deepEqual([rows.db1.state,rows.db1.reason,rows.db1.values.day],['wait','closeWait','2026-12-17']);
  assert.deepEqual([state,issues],[usual.state,usual.issues]);
  const groups=grouped({calendar:null,rows},{executor:{state:'wait'},feed:{state:'wait'},ledger:{}},false);
  assert.equal(groups.some(g=>g.rows.includes('db1')),false);
  assert.match(await readFile(new URL('../dashboard/swing/gui/health.mjs',import.meta.url),'utf8'),/^  closeWait:'.+',$/m);
});

test('the hour after the close is a wait for the close and the chart store, and later a warning', async () => {
  const d=sample(), usual=projectHealth(sample(),now), off={executor:{state:'wait'},feed:{state:'wait'},ledger:{}};
  const set=state=>{for(const id of ['close010060','close005850','archive'])
    Object.assign(d.rows[id],{state,reason:state==='wait'?'settling':'partial',values:{day:'2026-12-18'}});return projectHealth(d,now);};
  const waits=set('wait');
  assert.deepEqual([waits.state,waits.issues,waits.rows.archive.reason],[usual.state,usual.issues,'settling']);
  assert.deepEqual(grouped({calendar:null,rows:waits.rows},off,false).filter(g=>/종가|보관소/.test(g.label)),[]);
  const late=set('warn');
  assert.deepEqual([late.state,late.issues],['warn',usual.issues+3]);
  assert.deepEqual(grouped({calendar:null,rows:late.rows},off,false).map(g=>g.label).filter(l=>/종가|보관소/.test(l)).sort(),
    ['OCI홀딩스 종가·분봉','시황 보관소','에스엘 종가·분봉']);
  assert.match(await readFile(new URL('../dashboard/swing/gui/health.mjs',import.meta.url),'utf8'),/^  settling:'.+',$/m);
});

test('health requires all penny quotes, independently verifies OCI and expires', () => {
  const d = sample(), check = () => projectHealth(d,now);
  assert.equal(check().count,3);
  assert.equal(check().paperReady,true);
  assert.equal(check().decisionEligible,false);
  d.rows.close010060.state = 'warn';
  assert.equal(check().paperReady,false);
  d.rows.close010060.state = 'ok';
  d.rows['034830'].state = 'error';
  assert.equal(check().state,'warn');
  assert.equal(check().paperReady,false);
  d.rows['012800'].state = 'error';
  assert.equal(check().state,'error');
  assert.equal(projectHealth(sample(),now+480000).state,'unknown');
  assert.equal(projectHealth(sample(),now+480000).paperReady,false);
  delete d.rows['009270'];
  assert.throws(check);
});

test('health API is read-only, opt-in and projects only safe fields', async t => {
  const home = await mkdtemp(join(tmpdir(),'swing-health-'));
  const prior = process.env.PRISM_SWING_HEALTH;
  process.env.PRISM_SWING_HEALTH = home;
  const server = createLocalDashboardServer().listen(0,'127.0.0.1');
  t.after(async () => {
    if (prior === undefined) delete process.env.PRISM_SWING_HEALTH;
    else process.env.PRISM_SWING_HEALTH = prior;
    server.close();
    await rm(home,{recursive:true,force:true});
  });
  await once(server,'listening');
  const url = 'http://127.0.0.1:'+server.address().port+'/api/gui/v1/health';
  assert.equal((await fetch(url)).status,503);
  assert.equal((await fetch(url+'?ticker=010060')).status,400);
  assert.equal((await fetch(url,{method:'POST'})).status,405);
  const d = sample();
  const stamp = new Date(Date.now()+9*3600000-60000).toISOString().slice(0,19)+'+09:00';
  d.at = stamp; d.date = stamp.slice(0,10);
  for (const row of Object.values(d.rows)) row.at = row.lastOk = stamp;
  await writeFile(join(home,'latest.json'), JSON.stringify(d));
  const response = await fetch(url);
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.doesNotMatch(await response.text(),/secret|private/);
  await writeFile(join(home,'quick.json'),JSON.stringify({host:'example.trycloudflare.com',at:stamp,ok:true}));
  const before = await (await fetch(url)).json();
  assert.equal(before.rows.tailscale.state,'unknown');
  assert.ok(!('quick' in before.rows));
  assert.doesNotMatch(JSON.stringify(before),/trycloudflare/);
  const web = async (host,at=stamp,ok=true) => {
    await writeFile(join(home,'tailscale-web.json'),JSON.stringify({host,at,ok,token:'secret'}));
    return (await (await fetch(url)).json()).rows.tailscale;
  };
  assert.equal((await web('example.trycloudflare.com')).state,'unknown');
  assert.equal((await web('phone.tail123.ts.net.evil')).state,'unknown');
  assert.equal((await web('phone.tail123.ts.net','2020-01-01T00:00:00+09:00')).state,'unknown');
  assert.equal((await web('',stamp,false)).state,'error');
  assert.deepEqual((await web('phone.tail123.ts.net')).values,{host:'phone.tail123.ts.net'});
  assert.doesNotMatch(await (await fetch(url)).text(),/secret/);
});

test('session prices are public but account and precheck are informational', () => {
  const d = sample();
  Object.assign(d.rows.close010060, {reason:'sessions',values:{day:'2026-12-18',price:184800,regular:184100,continuous:183600}});
  Object.assign(d.rows.account, {state:'unknown',reason:'unconfigured',values:{cash:990}});
  Object.assign(d.rows.early, {state:'warn',reason:'earlyHold'});
  const p = projectHealth(d,now);
  assert.equal(p.rows.close010060.values.continuous,183600);
  assert.deepEqual(p.rows.account.values,{});
  assert.equal(p.paperReady,true);
  assert.equal(p.state,'warn');
  delete d.rows.early;
  assert.equal(projectHealth(d,now).state,'unknown');
});

test('penny account checks have independent totals and never expose cash', () => {
  const d = sample();
  const row = d.rows.account;
  row.values = {count:3,total:3,ord_psbl_cash:1234};
  assert.deepEqual(projectHealth(d,now).rows.account.values,{count:3,total:3});
  row.values.count = 2;
  assert.throws(() => projectHealth(d,now));
  Object.assign(row, {state:'warn', reason:'cash'});
  assert.equal(projectHealth(d,now).paperReady,true);
  assert.equal(projectHealth(d,now).issues,1);
  Object.assign(row, {state:'ok', reason:'balance',values:{}});
  assert.equal(projectHealth(d,now).rows.account.reason,'balance');
});

test('MCP status contributes to system health without gating paper readiness', () => {
  const d = sample();
  assert.equal(projectHealth(d, now).rows.mcp.state, 'unknown');
  d.rows.mcp = {...d.rows.gui, values:{token:'private'}};
  const verified = projectHealth(d, now);
  assert.equal(verified.state,'ok');
  assert.deepEqual(verified.rows.mcp.values,{});
  Object.assign(d.rows.mcp, {state:'error',reason:'offline'});
  const down = projectHealth(d, now);
  assert.equal(down.state,'error');
  assert.equal(down.paperReady,true);
});

test('one missing selected symbol does not hide OCI and the remaining rows', () => {
  const d=sample();
  delete d.rows.r3; delete d.rows.r4;
  d.rows.paper010060=d.rows.gui;
  d.rows.paper005930=d.rows.gui;
  const p=projectHealth(d,now);
  assert.equal(p.rows.paper005850.state,'unknown');
  assert.equal(p.paperReady,true);
  assert.equal(p.paperSummary.ready,null);
});

test('the three books, OCI and quote counts are independent, bounded and time limited',()=>{
  const d=sample();
  const record=()=>({state:'OK',book:{state:'PREOPEN',revision:1,policy:'r4',asOf:at,attemptAt:at,token:'private'}});
  d.observation={calendar:{day:d.date,open:'09:00',close:'15:30'},phase:'PREOPEN',
    symbols:{'010060':record(),'005850':record(),'005930':record()},oci:{verify:'PRICE_ONLY',failed:['private','paper']}};
  d.orderSchedule={state:'SCHEDULED',ticker:'034830',quantity:1,checkedAt:at,scheduledAt:'2026-12-22T08:58:45+09:00',order:'secret'};
  d.rows.final={...d.rows.final,state:'warn',reason:'hold'};
  const check=(t=now)=>projectHealth(d,t);
  assert.equal(check().paperSummary.ready,3);
  assert.equal(check().paperReady,false);
  assert.equal(check().orderSchedule.state,'SCHEDULED');
  assert.equal(check(now+420001).paperSummary.ready,null);
  assert.equal(check(now+420001).orderSchedule.state,'UNKNOWN');
  assert.equal(check(now+2*86400000).orderSchedule.state,'EXPIRED');
  d.observation.symbols['005850'].book=null;
  assert.equal(check().paperSummary.ready,2);
  assert.equal(check().paperSummary.unknown,1);
  assert.equal(check().count,3);
  assert.doesNotMatch(JSON.stringify(check()),/private|secret/);
  assert.ok(JSON.stringify(check()).length<12000);
});

test('a book that left is not counted, and a missing one of the others still is',()=>{
  const d=sample(), book={state:'PREOPEN',revision:1,policy:'r4',asOf:at,attemptAt:at}, codes=['010060','005850','005930'];
  const check=papers=>projectHealth({...d,...(papers && {papers})},now), some=codes.slice(0,2);
  delete d.rows.r3; delete d.rows.r4;
  d.rows.mcp=d.rows.gui;
  for(const code of codes) d.rows['paper'+code]=d.rows.gui;
  d.observation={calendar:{day:d.date,open:'09:00',close:'15:30'},phase:'PREOPEN',oci:{},symbols:Object.fromEntries(codes.map(code=>[code,{state:'OK',book}]))};
  // A report of an older version has no list and counts all three.
  assert.deepEqual(check(codes),check());
  assert.deepEqual([check().paperSummary.ready,check().paperSummary.total,check().state],[3,3,'ok']);
  delete d.rows.paper005930; delete d.observation.symbols['005930'];
  assert.deepEqual([check(some).paperSummary.ready,check(some).paperSummary.total,check(some).state],[2,2,'ok']);
  assert.deepEqual([Object.keys(check(some).symbols).sort(),'paper005930' in check(some).rows],[[...some].sort(),false]);
  assert.equal(check(codes).rows.paper005930.state,'unknown');
  assert.equal(check(codes).state,'unknown');
  delete d.rows.paper005850;
  assert.equal(check(some).rows.paper005850.state,'unknown');
  assert.equal(check(some).state,'unknown');
});

test('NXT book stays separate from KRX penny count and paper eligibility', () => {
  const d=sample(), check=()=>projectHealth(d,now);
  d.rows.nxt={...d.rows.auth,reason:'nxtQuote',at:'2026-12-21T08:30:15+09:00',
    lastOk:null,values:{price:2810,bid:2805,ask:2815,token:'private'}};
  assert.deepEqual(check().rows.nxt.values,{price:2810,bid:2805,ask:2815});
  assert.equal(check().count,3);
  d.rows.nxt.values.bid=2815;
  assert.equal(check().rows.nxt.state,'unknown');
  Object.assign(d.rows.nxt,{state:'error',reason:'timeout',values:{}});
  assert.equal(check().paperReady,true);
  assert.equal(check().decisionEligible,false);
});

test('08:05 checks are independent, private and preserve failures after 08:30', () => {
  const d=sample(), check=()=>projectHealth(d,now);
  const first={...d.rows.auth,at:'2026-12-21T08:05:15+09:00',lastOk:null};
  d.rows.firstAuth={...first,values:{token:'hidden'}};
  d.rows.firstBalance={...first,reason:'balance',values:{price:777,day:d.date,balance:888}};
  d.rows.firstNxt={...first,reason:'nxtQuote',values:{price:2810,bid:2805,ask:2815,token:'hidden'}};
  assert.deepEqual(check().rows.firstBalance.values,{});
  assert.equal(check().rows.firstNxt.values.ask,2815);
  assert.equal(check().count,3);
  assert.equal(check().paperReady,true);
  assert.ok(!JSON.stringify(check()).includes('hidden'));
  d.rows.firstBalance={...first,state:'error',reason:'invalid',brokerCode:'EGW00201',httpStatus:503,values:{}};
  assert.ok(!JSON.stringify(check()).includes('EGW00201'));
  assert.equal(check().state,'error');
  d.rows.account={...d.rows.account,reason:'balance',at:'2026-12-21T08:30:26+09:00',lastOk:null,values:{}};
  assert.equal(check().rows.firstBalance.state,'error');
  assert.equal(check().rows.firstBalance.recoveredAt,d.rows.account.at);
  assert.notEqual(check().state,'error');
  d.rows.firstNxt.at=d.rows.account.at;
  assert.equal(check().rows.firstNxt.reason,'missing');
  delete d.rows.firstAuth;
  assert.equal(check().rows.firstAuth.state,'unknown');
});

test('an unopened 08:30 book is waiting, while a recorded failure stays a fault', () => {
  const d=sample(), check=()=>projectHealth(d,now);
  for (const id of ['034830','012800','009270','010060'])
    Object.assign(d.rows[id],{state:'wait',reason:'emptyBook'});
  Object.assign(d.rows.account,{state:'wait',reason:'emptyBook',values:{count:0,total:3}});
  d.rows.mcp={...d.rows.gui};
  assert.deepEqual([check().state,check().issues,check().faults],['ok',0,0]);
  assert.equal(check().rows['010060'].reason,'emptyBook');
  assert.equal(check().paperReady,false);
  Object.assign(d.rows.verify,{state:'warn',reason:'missing'});
  assert.deepEqual([check().state,check().issues,check().faults],['warn',1,0]);
  Object.assign(d.rows.collect,{state:'error',reason:'missing'});
  assert.deepEqual([check().state,check().issues,check().faults],['error',2,1]);
  // Losing two real quotes is still an outage.
  for (const id of ['034830','012800'])Object.assign(d.rows[id],{state:'warn',reason:'price'});
  Object.assign(d.rows.collect,{state:'ok',reason:'checked'});
  assert.equal(check().state,'error');
});

test('a partial collection stays a warning and only the known part names leave the server', async () => {
  const d=sample();
  Object.assign(d.rows.collect,{state:'warn',reason:'partial',values:{missing:['GLOBAL/domestic','private']}});
  d.observation={oci:{collect:'PARTIAL',verify:'PARTIAL'}};
  const body=projectHealth(d,now);
  assert.deepEqual([body.rows.collect.state,body.rows.collect.values,body.state],['warn',{missing:['GLOBAL/domestic']},'warn']);
  assert.equal(body.oci.collect,'PARTIAL');
  const {missingReference,referenceParts}=await import('../dashboard/swing/gui/model.mjs');
  assert.equal(missingReference(null),'자료 일부가 빠졌습니다.');
  // The names cover the list that the pre-open check decides with, except FRED, which a collection never reports.
  const source=await readFile(new URL('../tools/pointb_local.py',import.meta.url),'utf8');
  const optional=[...source.match(/^OPTIONAL=frozenset\(\((.*)\)\)$/m)[1].matchAll(/'([^']+)'/g)].map(m=>m[1]);
  assert.deepEqual(referenceParts(optional),optional.filter(id=>id!=='FRED'));
});

test('the badge uses shared causes, keeps unknowns visible and leaves reference records out',async()=>{
  const {healthTally}=await import('../dashboard/swing/gui/health.mjs');
  const d=sample();
  d.state='error';
  for(const row of Object.values(d.rows))row.state='warn';
  d.system={version:1,state:'error',counts:{error:1,warn:2,info:4,unknown:1}};
  assert.equal(healthTally(d).text,'시스템 장애 1건 · 주의 2건 · 미확인 1건');
  d.system={version:1,state:'ok',counts:{error:0,warn:0,info:4,unknown:0}};
  assert.equal(healthTally(d).text,'시스템 정상');
  d.system={version:1,state:'unknown',counts:{error:0,warn:0,info:0,unknown:1}};
  assert.equal(healthTally(d).state,'unknown');
  d.stale=true;
  d.system.counts.error=1;
  assert.equal(healthTally(d).text,'시스템 미확인');
});

test('08:06 authenticated recheck cannot rewrite or predate the first failure', () => {
  const d=sample(), check=()=>projectHealth(d,now);
  const first={...d.rows.auth,at:'2026-12-21T08:05:15+09:00',lastOk:null,state:'error',reason:'invalid',values:{}};
  d.rows.firstAuth=first;
  d.rows.auth={...first};
  const retry={...first,state:'ok',reason:'checked',at:'2026-12-21T08:06:20+09:00'};
  d.firstRetry={firstAuth:retry};
  assert.equal(check().rows.firstAuth.state,'error');
  assert.equal(check().rows.firstAuth.recoveredAt,retry.at);
  retry.at='2026-12-21T08:06:01+09:00';
  assert.equal(check().rows.firstAuth.recoveredAt,undefined);
});

test('invalid retry quotes or inconsistent first stamps cannot clear first NXT', () => {
  const d=sample(), check=()=>projectHealth(d,now).rows.firstNxt.recoveredAt;
  const first={...d.rows.auth,at:'2026-12-21T08:05:15+09:00',lastOk:null,state:'error',reason:'invalid',values:{}};
  d.rows.firstAuth=first;
  d.rows.firstNxt={...first,state:'unknown',reason:'auth'};
  const retry={...first,state:'ok',reason:'checked',at:'2026-12-21T08:06:20+09:00'};
  const quote={...retry,reason:'nxtQuote',values:{price:105,bid:110,ask:100}};
  d.firstRetry={firstAuth:retry,firstNxt:quote};
  assert.equal(check(),undefined);
  quote.values.ask=120;
  assert.equal(check(),retry.at);
  first.at='2026-12-21T08:05:59+09:00';
  assert.equal(check(),undefined);
});

// The first check is historical only when its source is still being collected.
// Errors and unknown checks must remain visible.
test('pre-decision checks have a readable cause and retain real faults',async()=>{
  const {grouped}=await import('../server/handlers/system-health.mjs');
  const d=projectHealth(sample(),now);
  const oci={feed:{state:'wait'},executor:{state:'wait'},preflight:{decision:'GO'},ledger:{errors:0}};
  const find=()=>grouped(d,oci,false).find(g=>g.rows.includes('early'));
  Object.assign(d.rows.early,{state:'warn',reason:'earlyHold'});
  Object.assign(d.rows.collect,{state:'warn',reason:'missing'});
  assert.deepEqual([find().id,find().state,find().label],['early','info','판단 전 사전 점검 당시 보류']);
  d.rows.collect.state='ok';
  assert.deepEqual([find().id,find().state,find().label],['early','warn','판단 전 사전 점검']);
  d.rows.early.state='error';
  assert.deepEqual([find().id,find().state],['early','error']);
  d.rows.early.state='unknown';
  assert.deepEqual([find().id,find().state],['early','unknown']);
});

test('OCI readiness explains the actual blockers and never hides a failure behind waiting',async()=>{
  const {readiness}=await import('../dashboard/swing/gui/health.mjs');
  const d=projectHealth(sample(),now);
  assert.equal(readiness(d),'모의 통과');
  Object.assign(d.rows['010060'],{state:'wait',reason:'emptyBook'});
  d.paperReady=false;
  assert.match(readiness(d),/보류.*OCI홀딩스/);
  Object.assign(d.rows.final,{state:'wait',reason:'waiting'});
  Object.assign(d.rows.verify,{state:'error',reason:'invalid'});
  assert.match(readiness(d),/원본 검증/);
  assert.doesNotMatch(readiness(d),/^모의 대기/);
  d.stale=true;
  assert.equal(readiness(d),'모의 미확인');
});

test('several empty books become one count behind the real causes and leave the headline after a finished day',async()=>{
  const {readiness,headline}=await import('../dashboard/swing/gui/health.mjs');
  const d=projectHealth(sample(),now);
  for(const id of ['034830','012800','009270'])Object.assign(d.rows[id],{state:'wait',reason:'emptyBook'});
  Object.assign(d.rows.services,{state:'error',reason:'service'});
  d.paperReady=false;
  assert.equal(readiness(d),'모의 보류 · WSL 서비스 및 예약 · 개장 전 빈 호가 3건');
  d.paperSummary={phase:'MARKED',total:3,ready:3,waiting:0};
  assert.equal(headline(d),'마감 원장 3/3');
  d.paperSummary.ready=2;
  assert.match(headline(d),/^마감 원장 2\/3 · OCI 모의 보류/);
  Object.assign(d.paperSummary,{phase:'PLAN',ready:3});
  assert.match(headline(d),/ · OCI 모의 보류/);
  Object.assign(d.paperSummary,{phase:'INTRADAY',total:0,ready:0});
  assert.match(headline(d),/ · OCI 모의 보류/);
  assert.equal(headline(null),'모의 미확인');
});

test('failed jobs are named from a fixed list and only when unit states could be matched',()=>{
  const d=sample(), values=()=>projectHealth(d,now).rows.services.values;
  Object.assign(d.rows.services,{state:'error',reason:'service',
    values:{count:20,total:20,failedJobs:['db1-close','/private/path'],stopped:[]}});
  assert.deepEqual(values(),{failedJobs:['db1-close'],count:20,total:20});
  d.rows.services.values={count:0,total:20,failedJobs:['swing-evening']};
  assert.deepEqual(values(),{eveningFailed:true,count:0,total:20});
  d.rows.services.values={count:20,total:20,failedJobs:'db1-close',stopped:[]};
  assert.deepEqual(values(),{count:20,total:20});
  // Waiting for minute bars is told beside the count and is no failure.
  d.rows.services={...d.rows.services,state:'ok',reason:'checked',values:{count:20,total:20,waitingJobs:['policy-lab','/private/path']}};
  assert.deepEqual(values(),{labWaiting:true,count:20,total:20});
});

test('private session ledger proves a clean end and only confirms an approved r4 capital',async t=>{
  const {ledger}=await import('../server/handlers/live-session-log.mjs');
  const {mkdir,chmod}=await import('node:fs/promises');
  const root=await mkdtemp(join(tmpdir(),'swing-session-log-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const day='2026-12-21', folder=join(root,day), path=join(folder,'events.jsonl');
  await mkdir(folder);
  const session={book:'LIVE/r4',type:'session',at:day+'T09:00:00+09:00',
    date:day,policy:'r4',capitalSource:'USER_CONFIRMED',capitalCap:123456};
  const end={book:'LIVE/r4',type:'session_end',at:day+'T20:00:00+09:00'};
  const event=(type,book='LIVE/r4',extra={})=>({book,type,at:day+'T20:01:00+09:00',...extra});
  const write=async events=>writeFile(path,events.map((e,i)=>JSON.stringify({...e,seq:i+1})).join('\n')+'\n',{mode:0o600});
  const clock=Date.parse(day+'T21:00:00+09:00');
  const read=()=>ledger(root,day,clock);
  await write([session,end,event('session_end','DRY_RUN/r4')]);
  let log=await read();
  assert.equal(log.r4Ended,new Date(end.at).toISOString());
  assert.deepEqual(log.r4Session,{at:new Date(session.at).toISOString(),capitalCap:123456});
  await write([session,end,event('plan')]);
  assert.equal((await read()).r4Ended,null);
  await write([session,end,event('error','DRY_RUN/r4')]);
  assert.equal((await read()).r4Ended,null);
  await write([session,event('intent','LIVE/r4',{id:'synthetic'}),end]);
  assert.equal((await read()).r4Ended,null);
  await write([end]);
  assert.equal((await read()).r4Ended,null);
  for(const change of [{capitalSource:'CARRY_ONLY'},{policy:'other'},{date:'2026-12-20'},
                       {capitalCap:0},{capitalCap:2**53}]){
    await write([{...session,...change}]);
    assert.equal((await read()).r4Session,null);
  }
  await write([session,end]);
  await chmod(path,0o644);
  assert.deepEqual(await read(),{errors:null,lastErrorAt:null,unresolved:null,r4Ended:null,r4Session:null,sold:null});
});

test('the day\'s record tells when and why the last share went, and nothing while shares are held',async t=>{
  const {ledger}=await import('../server/handlers/live-session-log.mjs');
  const {mkdir}=await import('node:fs/promises');
  const root=await mkdtemp(join(tmpdir(),'swing-session-sold-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const day='2026-12-21', at=n=>day+'T09:00:'+String(n).padStart(2,'0')+'+09:00', iso=n=>new Date(at(n)).toISOString();
  await mkdir(join(root,day));
  const sold=async(...events)=>{
    await writeFile(join(root,day,'events.jsonl'),events.map((e,i)=>JSON.stringify({seq:i+1,at:at(i+1),book:'LIVE/r5',...e})).join('\n')+'\n',{mode:0o600});
    return (await ledger(root,day,Date.parse(day+'T21:00:00+09:00'),'r5')).sold;
  };
  const open={type:'session',position:{qty:4}}, none={type:'session',position:null};
  const order=(id,side,qty,reason=null)=>({type:'intent',id,side,qty,reason}), fill=(id,filled)=>({type:'fill',id,filled});
  const stopped=[open,order('s','sell',4,'STOP'),fill('s',3)];
  assert.equal(await sold(none),null);
  assert.equal(await sold(open),null);
  assert.equal(await sold(none,order('b','buy',2),fill('b',2)),null);
  assert.equal(await sold(...stopped),null);
  assert.deepEqual(await sold(...stopped,fill('s',4)),{at:iso(4),reason:'STOP'});
  // A repeated notice changes nothing, and another book is another account.
  assert.deepEqual(await sold(...stopped,fill('s',4),fill('s',4),{...fill('s',9),book:'DRY_RUN/r5'}),{at:iso(4),reason:'STOP'});
  // A buy that was still resting fills after the sale. Its shares go for the same reason a little later.
  const late=[open,order('b','buy',2),...stopped.slice(1),fill('s',4),fill('b',2)];
  assert.equal(await sold(...late),null);
  assert.deepEqual(await sold(...late,order('r','sell',2,'STOP'),fill('r',2)),{at:iso(8),reason:'STOP'});
  assert.deepEqual(await sold(open,{type:'manual',fills:[],qty:0}),{at:iso(2),reason:'MANUAL'});
  assert.equal(await sold(open,{type:'manual',fills:[],qty:1}),null);
});

// A critical delivery must never masquerade as the separate test notification.
// Private session evidence must remain absent from the public projection.
test('public system health excludes session details and keeps critical deliveries separate',async t=>{
  const {systemReport}=await import('../server/handlers/system-health.mjs');
  const {mkdir}=await import('node:fs/promises');
  const root=await mkdtemp(join(tmpdir(),'swing-public-log-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const day='2026-12-21', folder=join(root,day);
  await mkdir(folder);
  const events=[{seq:1,book:'LIVE/r4',type:'session',at:day+'T08:50:00+09:00',
    date:day,policy:'r4',capitalSource:'USER_CONFIRMED',capitalCap:987654321,binding:'PRIVATE_MARKER'}];
  await writeFile(join(folder,'events.jsonl'),JSON.stringify(events[0])+'\n',{mode:0o600});
  const state=join(root,'state.json');
  const write=deliveries=>writeFile(state,JSON.stringify({deliveries}),{mode:0o600});
  const critical={kind:'critical',at,delivered:false,keys:['PRIVATE_MARKER']};
  const env={PRISM_LIVE_OCI_ROOT:root,PRISM_SWING_ALERT_ROOT:root};
  const report=()=>systemReport(projectHealth(sample(),now),env,now);
  await write([critical]);
  let system=await report();
  assert.deepEqual(system.oci.alert,{at:null,delivered:null});
  assert.deepEqual(Object.keys(system.oci.ledger).sort(),['errors','lastErrorAt','unresolved']);
  assert.doesNotMatch(JSON.stringify(system),/PRIVATE_MARKER|987654321|r4Session|r4Ended/);
  await write([{kind:'test',at,delivered:true},critical]);
  system=await report();
  assert.equal(system.oci.alert.delivered,true);
});

test('fine groups fold into one line, a fault opens its group, and a closed day is not a list of missing records',async t=>{
  const {mountHealth,headline}=await import('../dashboard/swing/gui/health.mjs');
  const nodes=Object.fromEntries(['#health-toggle','#health','#health-body','#health-refresh','#health-close','#stage-status'].map(k=>[k,new Element(k)]));
  nodes['#health'].showModal=()=>{};
  let data;
  globals(t,{document:documentStub({querySelector:key=>nodes[key]??null}),fetch:async()=>Response.json(data)});
  t.mock.method(globalThis,'setInterval',()=>0);
  const shown=async next=>{ data=next; await settle(); nodes['#health-refresh'].onclick?.(); await settle(); return nodes['#health-body']; };
  const fine=()=>{ const d=sample(); for(const id of ['tailscale','mcp']) d.rows[id]={state:'ok',at,lastOk:at,ms:3,reason:'checked',values:{}}; return d; };
  data=projectHealth(fine(),now);
  mountHealth(add);
  const group=(body,name)=>body.all().find(el=>el.className==='health-group' && el.children[0].textContent.includes(name));
  let body=await shown(data);
  assert.equal(group(body,'프로그램 및 데이터').open,false);
  assert.match(group(body,'프로그램 및 데이터').shown,/정상 \d+/);
  const bad=fine();
  Object.assign(bad.rows.disk,{state:'error',reason:'space'});
  body=await shown(projectHealth(bad,now));
  assert.equal(group(body,'프로그램 및 데이터').open,true);
  assert.match(group(body,'프로그램 및 데이터').shown,/확인 필요.*디스크 여유/s);
  assert.equal(group(body,'동전주').open,false);

  const closed={...projectHealth(fine(),now),session:false,calendarUnknown:false,stale:false,paperReady:false};
  closed.system={state:'ok',at,counts:{error:0,warn:0,unknown:0,info:0},groups:[],kisTitles:{'010060':null,'005850':null,'005930':null},
    oci:{feed:{state:'wait'},executor:{state:'wait',at:null},preflight:{at:null,total:2,failed:[],unknown:['a','b']},ledger:{},alert:{}}};
  body=await shown(closed);
  assert.equal(headline(closed),'휴장');
  assert.match(body.shown,/휴장일 · 확인하실 문제가 없습니다/);
  assert.match(body.shown,/08:33 한투\(KIS\) 뉴스 제목.*휴장일에는 받지 않습니다/s);
  assert.match(body.shown,/주문 실행기, 사전점검은 쉽니다/);
  assert.doesNotMatch(body.shown,/수집 미확인|모드 미확인|항목 미확인/);
  // A record that exists on a closed day is shown, and an old or unconfirmed answer is never called closed.
  closed.system.oci.executor={state:'error',at,mode:'HALTED'};
  assert.doesNotMatch((await shown(closed)).shown,/사전점검은 쉽니다/);
  for(const change of [{stale:true},{calendarUnknown:true}]) assert.notEqual(headline({...closed,...change}),'휴장');
});
