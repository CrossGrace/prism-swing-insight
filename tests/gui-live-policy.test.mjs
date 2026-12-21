import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {liveControl} from '../server/handlers/live-policy.mjs';

const sl='005850';
const sample={equity:100000,cash:100000,stock:0,price:50100,available:100000,maxQty:1};
test('selections are explicit, pinned, isolated and reversible without broker access',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'prism-select-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  let calls=0;
  const open=()=>liveControl(dir,async ticker=>{calls++;assert.equal(ticker,sl);return sample;});
  const store=open();
  const row=()=>open().snapshot().items.find(r=>r.ticker===sl);
  const update=(action,policy=row().policy,revision=row().revision)=>store.update({ticker:sl,action,policy,revision});
  assert.deepEqual(store.snapshot().items.map(x=>x.ticker),['010060',sl,'005930']);
  assert.equal(row().policy,null);
  await assert.rejects(update('on'));
  await assert.rejects(update('pin','r4'));
  await update('pin','r3');
  await assert.rejects(update('pin','base',0));
  assert.equal(calls,0);
  await update('on');
  assert.equal(row().enabled,true);
  assert.equal(row().estimate.budget,15000);
  assert.equal(row().estimate.quantity,0);
  assert.equal(row().policy,'r3');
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
  const change=(action,revision)=>({ticker:sl,policy:'base',action,revision});
  const store=liveControl(root,async()=>({...sample,equity:200000}));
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
    body:JSON.stringify({action:'pin',ticker:sl,policy:'r3',revision:0})});
  for (const change of [{origin:'http://example.com'},{'x-forwarded-for':'127.0.0.1'},{'sec-fetch-site':'cross-site'},
    {'x-prism-policy':'live'}]) assert.equal((await post(change)).status,403);
  assert.equal((await post({})).status,200);
  assert.equal((await post({})).status,409);
});
