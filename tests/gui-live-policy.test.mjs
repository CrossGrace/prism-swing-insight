import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {liveControl} from '../server/handlers/live-policy.mjs';

const sl='005850';
const sizing={basis:'equity',percent:100,fixed:null,rounding:'floor'};
const sample={net:100000,total:100000,loans:0,credit:0,cmaLoan:0,unpaid:0,noMargin:99502,nextCash:100000,settlement:100000,equity:100000,cash:100000,stock:0,price:50100,available:100000,maxQty:1};
test('selections are explicit, pinned, isolated and reversible without broker access',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'prism-select-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  let calls=0;
  const open=()=>liveControl(dir,async ticker=>{calls++;assert.equal(ticker,sl);return sample;});
  const store=open();
  const row=()=>open().snapshot().items.find(r=>r.ticker===sl);
  const update=(action,policy=row().policy,revision=row().revision)=>store.update({ticker:sl,action,policy,revision,...(action==='pin'?{sizing}:{})});
  assert.deepEqual(store.snapshot().items.map(x=>x.ticker),['010060',sl,'005930']);
  assert.equal(row().policy,null);
  await assert.rejects(update('on'));
  await assert.rejects(update('pin','invalid'));
  await update('pin','r4');
  await assert.rejects(update('pin','base',0));
  assert.equal(calls,0);
  await update('on');
  assert.equal(row().enabled,true);
  assert.equal(row().estimate.budget,10000);
  assert.equal(row().estimate.quantity,0);
  assert.equal(row().policy,'r4');
  assert.equal(open().snapshot().items.filter(r=>r.enabled).length,1);
  await assert.rejects(update('pin','base'));
  await assert.rejects(update('on'));
  assert.equal(calls,1);
  await update('off');
  assert.equal(row().enabled,false);
  await update('pin','base');
  assert.equal(row().policy,'base');
  assert.equal(row().estimate,null);
});

test('unknown balance, partial inquiry, stale writes and unsolicited actions cannot enable a stock',async t=>{
  const root=mkdtempSync(join(tmpdir(),'prism-conflict-'));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  const change=(action,revision)=>({ticker:sl,policy:'base',action,revision,...(action==='pin'?{sizing}:{})});
  const store=liveControl(root,async()=>({...sample,equity:200000,total:200000,net:200000}));
  await store.update(change('pin',0));
  for(const equity of [null,0,'200000',NaN,-1]) {
    await assert.rejects(liveControl(root,async()=>({...sample,equity})).update(change('on',1)));
  }
  await assert.rejects(store.update({...change('on',1),equity:200000}));
  const result=await store.update(change('on',1));
  const e=result.items[1].estimate;
  assert.equal(e.quantity,1);
  assert.equal(e.budget,70000);
  let finish;
  const slow=liveControl(root,()=>new Promise(resolve=>finish=resolve)).update(change('refresh',2));
  await store.update(change('off',2));
  finish(sample);
  await assert.rejects(slow);
  assert.equal(store.snapshot().items[1].enabled,false);
});

test('the policy write route rejects forwarded, cross-site and unmarked requests',async t=>{
  const {createLocalDashboardServer}=await import('../server/local-dashboard.mjs');
  const dir=mkdtempSync(join(tmpdir(),'prism-web-'));
  const old=process.env.PRISM_SWING_CONTROL;
  process.env.PRISM_SWING_CONTROL=dir;
  const server=createLocalDashboardServer();
  if(old==null) delete process.env.PRISM_SWING_CONTROL;
  else process.env.PRISM_SWING_CONTROL=old;
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.close();rmSync(dir,{force:true,recursive:true});});
  const origin='http://127.0.0.1:'+server.address().port;
  const post=extra=>fetch(origin+'/api/gui/v1/live-policy',{method:'POST',headers:{
    origin,'content-type':'application/json','sec-fetch-site':'same-origin','x-prism-policy':'inquiry-only',...extra},
    body:JSON.stringify({action:'pin',ticker:sl,policy:'r3',revision:0,sizing})});
  for (const change of [{origin:'http://example.com'},{'x-forwarded-for':'127.0.0.1'},{'sec-fetch-site':'cross-site'},
    {'x-prism-policy':'live'}]) assert.equal((await post(change)).status,403);
  assert.equal((await post({})).status,200);
  assert.equal((await post({})).status,409);
});

test('R4 applies the fixed amount or marked equity share once and never borrows',async t=>{
  const root=mkdtempSync(join(tmpdir(),'prism-cash-'));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  let quote={...sample,price:9000,maxQty:10};
  const store=liveControl(root,async()=>quote);
  const change=(action,revision,other={})=>store.update({ticker:sl,action,revision,policy:'r4',...other});
  for(const fixed of [0,-1,null,0.1]) await assert.rejects(change('pin',0,{sizing:{...sizing,basis:'fixed',percent:50,fixed}}));
  for(const percent of [0,101,NaN]) await assert.rejects(change('pin',0,{sizing:{...sizing,percent}}));
  await change('pin',0,{sizing:{...sizing,basis:'fixed',fixed:400000,percent:50}});
  const e=(await change('on',1)).items[1].estimate;
  assert.equal(e.capital,200000);
  assert.equal(e.budget,20000);
  assert.equal(e.quantity,2);
  let rev=2;
  for(const key of ['unpaid','credit','loans','cmaLoan','total','net','noMargin','maxQty','settlement','available','cash']) {
    quote={...sample,price:9000,maxQty:10,[key]:1};
    if(key==='maxQty') quote.maxQty=0;
    const result=(await change('refresh',rev++)).items[1].estimate;
    assert.ok(result.quantity===null || result.quantity===0);
  }
  quote={...sample,noMargin:null};
  await assert.rejects(change('refresh',rev));
});

test('R4 round up can exceed stage one but cannot exceed cash, capital or no-margin shares',async t=>{
  const root=mkdtempSync(join(tmpdir(),'prism-ceil-'));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  const balance={...sample,price:53600,cash:200000,net:200000,total:200000,equity:200000,
    noMargin:199004,maxQty:3,available:200000,nextCash:200000,settlement:200000};
  let quote=balance;
  const store=liveControl(root,async()=>quote);
  let rev=0;
  const change=async(action,other={})=>{
    const response=await store.update({ticker:sl,policy:'r4',action,revision:rev,...other});
    rev++;
    return response.items[1].estimate;
  };
  await change('pin',{sizing:{...sizing,rounding:'ceil'}});
  const e=await change('on');
  assert.equal(e.budget,20000);
  assert.equal(e.quantity,1);
  assert.equal(e.excess,33600);
  for(const changeSet of [{maxQty:0},{noMargin:53000},{cash:50000},{available:0},{settlement:0}]) {
    quote={...balance,...changeSet};
    assert.equal((await change('refresh')).quantity,0);
  }
  quote=balance;
  await change('off');
  await change('pin',{sizing:{basis:'fixed',fixed:50000,percent:100,rounding:'ceil'}});
  assert.equal((await change('on')).quantity,0);
});

test('flat account with exact settlement bridge keeps the marked amount and lower cash ceiling',async t=>{
  const root=mkdtempSync(join(tmpdir(),'prism-settled-'));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  let quote={...sample,equity:99997,net:99997,settlement:99997,settledDifference:true};
  const store=liveControl(root,async()=>quote);
  const update=(action,revision,other)=>store.update({ticker:sl,policy:'r4',action,revision,...other});
  await update('pin',0,{sizing:{...sizing,rounding:'ceil'}});
  const e=(await update('on',1)).items[1].estimate;
  assert.equal(e.capital,99997);
  assert.equal(e.quantity,1);
  quote={...quote,settlement:99996};
  assert.equal((await update('refresh',2)).items[1].estimate.blocked,'BALANCE');
});

test('account overview uses one latest balance, never sums estimates or falls back past a block',async()=>{
  const {latestBalance}=await import('../dashboard/swing/gui/watch-view.mjs');
  const row=(hour,cash)=>({enabled:true,estimate:{cash,stock:150,equity:cash+150,at:'2026-12-21T0'+hour+':00:00Z'}});
  const first=row(1,1000),last=row(2,500);
  assert.equal(latestBalance([last,first,{...row(3,800),enabled:false},{...row(4,900),changed:true}]),last.estimate);
  for(const patch of [{blocked:'BALANCE'},{blocked:'DEBT'},{cash:null}])
    assert.equal(latestBalance([first,{...last,estimate:{...last.estimate,...patch}}]),null);
  assert.equal(latestBalance([{enabled:true,estimate:null}]),null);
});

test('live board is independent of ticker and paper DB, with existing balance privacy',async t=>{
  const {createLocalDashboardServer}=await import('../server/local-dashboard.mjs');
  const dir=mkdtempSync(join(tmpdir(),'prism-board-'));
  const old=process.env.PRISM_SWING_CONTROL;
  process.env.PRISM_SWING_CONTROL=dir;
  const server=createLocalDashboardServer();
  if(old==null) delete process.env.PRISM_SWING_CONTROL;
  else process.env.PRISM_SWING_CONTROL=old;
  t.after(()=>{server.close();rmSync(dir,{force:true,recursive:true});});
  const store=liveControl(dir,async()=>sample);
  await store.update({action:'pin',ticker:sl,policy:'r4',revision:0,sizing});
  await store.update({action:'on',ticker:sl,policy:'r4',revision:1});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port+'/api/gui/v1/snapshot?view=';
  for(const view of ['live-status','live-policy']) {
    for(const headers of [{},{'sec-fetch-site':'same-origin'}]) {
      const res=await fetch(base+view,{headers});
      assert.equal(res.status,200);
      const data=await res.json();
      assert.deepEqual(Object.keys(data).sort(),['live','view']);
      const estimate=data.live.items[1].estimate;
      if(view==='live-status' && headers['sec-fetch-site']) assert.equal(estimate.equity,sample.equity);
      else assert.equal(estimate,null);
    }
    assert.equal((await fetch(base+view+'&extra=1')).status,400);
  }
});
