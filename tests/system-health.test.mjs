import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile,chmod,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {systemReport,grouped} from '../server/handlers/system-health.mjs';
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
