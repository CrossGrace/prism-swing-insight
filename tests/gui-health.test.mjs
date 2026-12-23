import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {projectHealth} from '../server/handlers/swing-health.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';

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
  assert.equal((await (await fetch(url)).json()).rows.quick.state,'unknown');
  const quick = async (host,at=stamp) => {
    await writeFile(join(home,'quick.json'),JSON.stringify({host,at,ok:true,token:'secret'}));
    return (await (await fetch(url)).json()).rows.quick;
  };
  assert.deepEqual((await quick('example.trycloudflare.com')).values,{host:'example.trycloudflare.com'});
  assert.equal((await quick('example.trycloudflare.com.evil.test')).state,'unknown');
  assert.equal((await quick('example.trycloudflare.com','2020-01-01T00:00:00+09:00')).state,'unknown');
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
