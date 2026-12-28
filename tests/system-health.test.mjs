import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,writeFile,chmod,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {systemReport,grouped,jobNames} from '../server/handlers/system-health.mjs';
import {requiredChecks} from '../server/handlers/live-run.mjs';

const date='2026-12-22', at=date+'T10:00:00+09:00', now=Date.parse(at);
const calendar={day:date,previous:'2026-12-21',open:'09:00',close:'15:30'};
const base={calendar,at,session:true,stale:false,symbols:{},rows:{}};
const row=(reason,state='warn',values={})=>({state,reason,at,values});
const off={executor:{state:'wait'},feed:{state:'wait'},ledger:{}};

test('one failed source groups only known downstream failures, with historical empty books separate',()=>{
  const rows={collect:row('incomplete','error'),verify:row('incomplete'),final:row('incomplete'),
    early:row('earlyHold'),account:row('incomplete','warn',{count:0,total:3}),firstAuth:row('missing','unknown'),
    firstNxt:{...row('offline','error'),recoveredAt:at}};
  for(const k of ['034830','012800','009270','010060'])rows[k]={...row('emptyBook'),at:date+'T08:30:10+09:00'};
  const oci={collect:'FAILED',verify:'PARTIAL',failed:['collect','verified']};
  const groups=()=>grouped({...base,rows,oci},off,false);
  assert.deepEqual(groups().map(g=>g.state),['error','unknown','info','info']);
  assert.deepEqual(groups()[0].rows,['collect','verify','final']);
  assert.equal(groups().find(g=>g.id==='opening-book').rows.length,5);
  rows['034830'].at=at;
  rows['012800'].state='error';
  oci.failed.push('decision');
  assert.deepEqual(groups().filter(g=>g.state==='warn').map(g=>g.id).sort(),['034830','account','final']);
  assert.equal(groups().filter(g=>g.state==='error').length,2);
});

test('a collection without an optional part is a warning that names it, with its followers in the same group',()=>{
  const rows={collect:row('partial','warn',{missing:['GLOBAL/domestic']}),verify:row('missing'),final:row('hold')};
  const oci={collect:'PARTIAL',verify:'PARTIAL',failed:['collect','verified']};
  const groups=grouped({...base,rows,oci},off,false);
  assert.deepEqual(groups.map(g=>[g.state,g.label,g.rows]),[['warn',
    'OCI 장전 자료 수집 · 자료 한 가지(국내 경제 요약)가 빠졌습니다. 매매에는 영향이 없습니다.',['collect','verify','final']]]);
});

test('a failed job is named and stays apart from a stopped service',async()=>{
  const services=values=>grouped({...base,rows:{services:row('service','error',values)}},off,false)[0].label;
  assert.equal(services({count:20,total:20,failedJobs:['db1-close','oci-flows']}),'예약 작업 실패 · DB1 마감, 수급 저장');
  assert.equal(services({count:19,total:20,failedJobs:['db1-close']}),'운영 서비스 중지 · 예약 작업 실패 · DB1 마감');
  assert.equal(services({count:19,total:20}),'운영 서비스');
  const source=await readFile(new URL('../tools/swing_health.py',import.meta.url),'utf8');
  const block=source.match(/^CLOSE_JOBS = \{([^}]*)\}/m)[1];
  assert.deepEqual(Object.fromEntries([...block.matchAll(/'([^']+)': '([^']+)'/g)].map(m=>[m[1],m[2]])),jobNames);
});

test('do not infer storage cause from co-occurring price warnings',()=>{
  const rows={storage:row('incomplete'),close005850:row('incomplete')};
  const symbols={'005850':{price:{state:'PARTIAL',dueGaps:1,daily:calendar.previous}}};
  const groups=()=>grouped({...base,rows,symbols},off,false);
  assert.equal(groups().length,2);
  rows.storage.values={day:calendar.previous,minuteGapSymbol:'005850'};
  assert.deepEqual(groups()[0].rows,['storage','close005850']);
  rows.storage.values.day=date;
  assert.equal(groups().length,2);
});

test('missing observations, no trading on closed days, no accidental pass',async()=>{
  const missing=await systemReport(base,{},now);
  assert.equal(missing.state,'unknown');
  assert.equal(missing.oci.ledger.errors,null);
  assert.equal(missing.oci.preflight.unknown.length,20);
  assert.deepEqual(missing.groups.map(g=>g.id),['executor','feed']);
  const closed=await systemReport({...base,session:false},{},now);
  assert.equal(closed.oci.feed.state,'wait');
  assert.equal(closed.counts.warn,0);
  assert.equal((await systemReport({...base,stale:true},{},now)).state,'unknown');
});

test('secure runtime summary validates fresh observations, private evidence and all preflight checks',async t=>{
  const root=await mkdtemp(join(tmpdir(),'prism-system-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(root,date));
  const env={PRISM_LIVE_OCI_ROOT:root,PRISM_FEED_ROOT:root,PRISM_SWING_ALERT_ROOT:root};
  const put=(name,v)=>writeFile(join(root,name),typeof v==='string'?v:JSON.stringify(v),{mode:0o600});
  const read=(ms=now)=>systemReport(base,env,ms);
  const status={version:1,date,at,ticker:'010060',mode:'DRY_RUN',policy:'r4',armed:false,
    lastReconcile:{at,ok:true},openOrders:[],capitalCap:12345678};
  const checks=requiredChecks.map(id=>({id,ok:true,reason:'private value'}));
  const save=()=>put(date+'/preflight.json',{version:1,date,at,checks,decision:'GO'});
  await save();
  await put(date+'/status.json',status);
  await put('latest.json',{version:1,at,connected:true,symbols:{'010060':{
    price:10,ask1:11,bid1:9,askQty1:1,bidQty1:1,receivedAt:at,tradeAt:at,vi:false,halted:false}}});
  await put('state.json',{deliveries:[{at,kind:'test',delivered:false,detail:'private value'}]});
  const event=(seq,type)=>JSON.stringify({seq,type,book:'LIVE/r4',at,id:'private value'})+'\n';
  await put(date+'/events.jsonl',event(1,'error'));
  const good=await read();
  assert.equal(good.state,'ok');
  assert.equal(good.oci.alert.delivered,false);
  assert.equal(good.oci.preflight.decision,'GO');
  assert.equal(good.oci.ledger.errors,1);
  assert.doesNotMatch(JSON.stringify(good),/12345678|private value/);
  assert.equal((await read(now+61000)).oci.feed.state,'warn');
  checks[0].ok=false;
  await save();
  assert.equal((await read()).oci.preflight.decision,'NO_GO');
  checks[0]=checks[1];
  await save();
  assert.equal((await read()).oci.preflight.decision,null);
  await put(date+'/events.jsonl',event(1,'intent')+event(2,'unknown'));
  assert.equal((await read()).state,'error');
  // A buy whose cancel had nothing left to cancel is settled by its complete fill, not by a partial one.
  const fill=(filled)=>JSON.stringify({seq:3,type:'fill',book:'LIVE/r4',at,id:'private value',filled})+'\n';
  const lost=JSON.stringify({seq:1,type:'intent',book:'LIVE/r4',at,id:'private value',qty:2})+'\n'+event(2,'cancel_unknown');
  await put(date+'/events.jsonl',lost+fill(1));
  assert.equal((await read()).oci.ledger.unresolved,true);
  await put(date+'/events.jsonl',lost+fill(2));
  assert.equal((await read()).oci.ledger.unresolved,false);
  await put(date+'/events.jsonl',event(2,'accepted'));
  assert.equal((await read()).oci.ledger.unresolved,null);
  await put(date+'/status.json',{...status,mode:'HALTED'});
  assert.equal((await read()).oci.executor.state,'error');
  await chmod(join(root,date,'status.json'),0o644);
  assert.equal((await read()).oci.executor.mode,null);
});

test('one missing chart cache raises one cause, never counts nine missing series as nine failures',async()=>{
  const report=await systemReport({...base,session:false},{PRISM_DISPLAY_FRED_ROOT:'/nonexistent/absent-fred-cache'},now);
  assert.equal(report.counts.warn,1);
  assert.equal(report.groups[0].id,'fred');
  assert.equal(report.indicators['FRED.SP500'].error,'missing');
});

test('closing call requires fresh book evidence, normal connection and no positive halt or VI',async t=>{
  const root=await mkdtemp(join(tmpdir(),'prism-call-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  async function check(hm,changes={},cal=calendar,connected=true){
    const stamp=date+'T'+hm+'+09:00', trade=date+'T13:01:00+09:00';
    const quote={price:10,ask1:11,bid1:9,askQty1:1,bidQty1:1,receivedAt:trade,tradeAt:trade,
      bookAt:stamp,vi:null,halted:false,...changes};
    const session={date,open:cal.open,close:cal.close,continuousEnd:cal.continuousEnd??'15:20'};
    await writeFile(join(root,'latest.json'),JSON.stringify({version:1,at:stamp,session,connected,
      symbols:{'010060':quote}}),{mode:0o600});
    return systemReport({...base,calendar:cal},{PRISM_FEED_ROOT:root},Date.parse(stamp));
  }
  for(const [hm,state] of [['15:19:59','warn'],['15:20:00','wait'],['15:29:59','wait'],['15:30:00','wait']]){
    const result=await check(hm);
    assert.equal(result.oci.feed.state,state);
    assert.equal(result.oci.feed.vi,null);
    assert.equal(result.groups.some(g=>g.id==='feed'),state==='warn');
  }
  for(const x of [{vi:true},{halted:true},{halted:null},{bookAt:null},{bookAt:at},{ask1:0},{askQty1:0}]){
    assert.equal((await check('15:25:00',x)).oci.feed.state,'warn');
  }
  assert.equal((await check('15:25:00',{},calendar,false)).oci.feed.state,'warn');
  const short={...calendar,open:'10:00',close:'14:00',continuousEnd:'13:50'};
  assert.equal((await check('13:55:00',{},short)).oci.feed.state,'wait');
  assert.equal((await check('13:49:59',{},short)).oci.feed.state,'warn');
});

test('deployment evidence covers only the four missed 22 December checks',()=>{
  const rows=Object.fromEntries(['firstAuth','firstNxt','firstBalance','nxt'].map(k=>[k,
    {...row('missing','unknown'),at:'2026-12-22T11:00:15+09:00'}]));
  assert.equal(grouped({...base,rows},off,false)[0].state,'info');
  rows.firstAuth.at='2026-12-23T08:06:15+09:00';
  assert.equal(grouped({...base,rows},off,false)[0].state,'unknown');
});
