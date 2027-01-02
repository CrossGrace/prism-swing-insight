import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {estimate,liveControl} from '../server/handlers/live-policy.mjs';
import {attachLive,decisionDays,events,liveRun} from '../server/handlers/live-run.mjs';
import {planOf} from '../server/handlers/r5-plan.mjs';
import {Element,add,documentStub,globals,page} from './fixtures/fake-dom.mjs';
import {renderDecision} from '../dashboard/swing/gui/oci-view.mjs';
import {ageText,holdReturn,holdText,isArchived,liveView,policyNotice,roundTrips,tripStats,wayName} from '../dashboard/swing/gui/model.mjs';

const sl='005850';
const sizing={basis:'equity',percent:100,fixed:null,rounding:'floor'};
const sample={settlementProof:{cash:100000,nextCash:100000,settlement:100000,stock:0},
  net:100000,total:100000,loans:0,credit:0,cmaLoan:0,unpaid:0,noMargin:99502,nextCash:100000,settlement:100000,equity:100000,cash:100000,stock:0,price:50100,available:100000,maxQty:1};
test('selections are explicit, pinned, isolated and reversible without broker access',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'prism-select-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  let calls=0;
  const open=()=>liveControl(dir,async ticker=>{calls++;assert.equal(ticker,sl);return sample;});
  const store=open();
  const row=()=>open().snapshot().items.find(r=>r.ticker===sl);
  const update=(action,policy=row().policy,revision=row().revision)=>store.update({ticker:sl,action,policy,revision,...(action==='pin'?{sizing}:{})});
  assert.deepEqual(store.snapshot().items.map(x=>x.ticker),['010060',sl]);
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
  const store=liveControl(root,async()=>({...sample,equity:200000,total:200000,net:200000,stock:100000,
    settlementProof:{...sample.settlementProof,stock:100000}}));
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
  const balance={...sample,settlementProof:{cash:200000,nextCash:200000,settlement:200000,stock:0},
    price:53600,cash:200000,net:200000,total:200000,equity:200000,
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
  for(const changeSet of [{maxQty:0},{noMargin:53000},{available:0},
    {cash:50000,total:50000,settlementProof:{...balance.settlementProof,cash:50000}},
    {settlement:0,equity:100000,net:100000,stock:100000,total:300000,
      settlementProof:{...balance.settlementProof,settlement:0,stock:100000}}]) {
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
  let quote={...sample,equity:99997,net:99997,settlement:99997,settledDifference:true,
    settlementProof:{...sample.settlementProof,settlement:99997}};
  const store=liveControl(root,async()=>quote);
  const update=(action,revision,other)=>store.update({ticker:sl,policy:'r4',action,revision,...other});
  await update('pin',0,{sizing:{...sizing,rounding:'ceil'}});
  const e=(await update('on',1)).items[1].estimate;
  assert.equal(e.capital,99997);
  assert.equal(e.quantity,1);
  quote={...quote,settlement:99996};
  assert.equal((await update('refresh',2)).items[1].estimate.blocked,'BALANCE');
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
    for(const headers of [{},{'sec-fetch-site':'same-origin'},{'x-prism-owner':'1'}]) {
      const res=await fetch(base+view,{headers});
      assert.equal(res.status,200);
      const data=await res.json();
      assert.deepEqual(Object.keys(data).sort(),['live','view']);
      assert.equal(!!data.live.run,view==='live-status');
      if(data.live.run) assert.equal(!!data.live.run.restricted,!headers['sec-fetch-site'] && !headers['x-prism-owner']);
      assert.equal(data.live.mirror,headers['x-prism-owner']?true:undefined);
      // The status page is read every five seconds, so the policy board and its amounts stay out of it.
      if(view==='live-status') assert.equal(data.live.items,undefined);
      else assert.equal(data.live.items[1].estimate,null);
    }
    assert.equal((await fetch(base+view+'&extra=1')).status,400);
  }
});

const today='2026-12-22', kst=time=>today+'T'+time+'+09:00', now=Date.parse(kst('10:30:20'));
const position={qty:20,avg:200000,stage:2,stopPrice:null,day:3};
const status=(change={})=>({version:1,date:today,at:kst('10:30:00'),mode:'DRY_RUN',armed:false,policy:'r4',ticker:'010060',
  buyBlocks:[],capitalCap:7000000,position:null,openOrders:[],pnl:{realized:0,unrealized:0,day:0,total:0},
  limits:{dayLoss:350000,totalLoss:700000,hit:null},halt:null,lastReconcile:{at:kst('10:29:00'),ok:true},...change});
const preflight=(change={})=>({version:1,date:today,at:kst('08:50:00'),decision:'GO',checks:
  'session events stock daily_bar preopen_data broker_login broker_balance broker_cash broker_debt broker_orders reconcile ai_decision loss_limit kill_switch alert sleep disk clock approval system_ready'
  .split(' ').map(id=>({id,ok:true,reason:'확인'})),...change});
const feed=(change={},quote={})=>({version:1,at:kst('10:30:15'),connected:true,gaps:[],index:{},symbols:{'010060':{price:190000,
  changePct:-2,receivedAt:kst('10:30:14'),tradeAt:kst('10:30:13'),vi:false,halted:false,...quote}},...change});

function liveFiles(t) {
  const root=mkdtempSync(join(tmpdir(),'prism-run-'));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  const env={PRISM_LIVE_OCI_ROOT:join(root,'live'),PRISM_FEED_ROOT:join(root,'feed')};
  mkdirSync(env.PRISM_FEED_ROOT);
  const put=(file,value)=>{
    mkdirSync(join(root,file,'..'),{recursive:true});
    writeFileSync(join(root,file),typeof value==='string'?value:JSON.stringify(value));
  };
  const read=async(at=now)=>{
    const run=await liveRun(env,at);
    return {run,view:liveView(JSON.parse(JSON.stringify(run)),at)};
  };
  const save=(s,p=preflight(),f=feed())=>{
    put('live/'+today+'/status.json',s);
    put('live/'+today+'/preflight.json',p);
    put('feed/latest.json',f);
    return read();
  };
  return {root,env,put,read,save};
}
const tile=(view,label)=>view.tiles.find(x=>x.label.includes(label));

test('execution labels do not promote an inquiry selection or a practice run',async()=>{
  const {executionLabel,revokeCommand}=await import('../dashboard/swing/gui/watch-view.mjs');
  const run={today,now:kst('10:30:20'),status:{...status({mode:'LIVE',armed:true}),position:{held:false},state:'ok'}};
  assert.equal(executionLabel('010060',run),'실전 R4 · 운용 중');
  assert.equal(executionLabel('005850',run),'모의투자만');
  for (const change of [{mode:'DRY_RUN'},{state:'invalid'},{date:'2026-12-21'},{policy:'one-share-test'},{policy:null}])
    assert.doesNotMatch(executionLabel('010060',{...run,status:{...run.status,...change}}),/실전 R4/);
  assert.doesNotMatch(executionLabel('010060',null),/운용 중/);
  assert.equal(revokeCommand,'prism-swing live revoke');
});

const liveLabel=async(change={},more={})=>{
  const {executionLabel}=await import('../dashboard/swing/gui/watch-view.mjs');
  return executionLabel('010060',{today,now:kst('14:00:00'),funding:{amount:1},
    status:{...status({mode:'LIVE',armed:true,at:kst('13:59:58'),position:{held:false},...change}),state:'ok'},...more});
};

test('a crashed executor is not shown as running',async()=>{
  assert.equal(await liveLabel(),'실전 R4 · 운용 중');
  assert.equal(await liveLabel({at:kst('10:00:00')}),'실행기 상태 미확인');
  assert.equal(await liveLabel({at:kst('10:00:00'),mode:'HALTED'}),'실행기 정지');
  // The last status can be from before the close, so only a recorded end counts as one.
  assert.equal(await liveLabel({at:kst('15:28:00')},{now:kst('18:00:00')}),'실행기 종료 미확인');
  assert.equal(await liveLabel({at:kst('15:32:00')},{now:kst('18:00:00'),endedAt:kst('15:32:01')}),'실전 R4 · 오늘 종료');
});

test('a revoked approval is not shown as running',async()=>{
  assert.equal(await liveLabel({armed:false}),'실전 R4 · 승인 미확인');
  assert.equal(await liveLabel({at:kst('15:32:00'),armed:false},{now:kst('18:00:00'),endedAt:kst('15:32:01')}),
    '실전 R4 · 승인 미확인');
});

test('a synthetic record is never labelled as live',async()=>{
  assert.equal(await liveLabel({synthetic:true}),'합성 화면 시험');
  assert.equal(await liveLabel({synthetic:true},{restricted:true}),'합성 화면 시험');
});

test('a feed fault before the close never becomes a normal close',async t=>{
  const {save,read}=liveFiles(t);
  const at=time=>Date.parse(kst(time));
  const session=(close='15:30',continuousEnd='15:20')=>({date:today,open:'09:00',continuousEnd,close});
  const view=async(time,change,quote)=>{
    await save(status(),preflight(),feed({session:session(),connected:false,at:kst('15:31:00'),...change},{receivedAt:null,vi:null,halted:null,...quote}));
    return (await read(at(time))).view.quote;
  };
  const closed=/장 마감 · 마지막 체결/;
  const down=[{from:kst('10:12:00'),to:null}];
  const dropped=await view('15:31:00',{gaps:down},{tradeAt:kst('10:12:00')});
  assert.doesNotMatch(dropped.note,closed);
  assert.equal(dropped.value,'연결 끊김');
  assert.equal(dropped.tone,'bad');
  // Halted at 10:12 on a healthy connection.
  assert.doesNotMatch((await view('15:31:00',{connected:true},{tradeAt:kst('10:12:00'),halted:true})).note,closed);
  for(const time of ['15:29:58','15:30:00','15:30:11'])
    assert.match((await view('15:31:00',{gaps:down},{tradeAt:kst(time)})).note,closed);
  // No auction trade: the last continuous minute needs a feed that ran unbroken past the close.
  const last={tradeAt:kst('15:19:58')};
  assert.match((await view('15:45:00',{},last)).note,/마지막 체결 15:19/);
  assert.match((await view('15:45:00',{gaps:[{from:kst('11:00:00'),to:kst('11:01:00')}]},last)).note,closed);
  for(const change of [{at:kst('15:20:05')},{gaps:null},{gaps:[{from:kst('15:20:00'),to:null}]},
    {gaps:[{from:kst('15:20:00'),to:kst('15:25:00')}]}])
    assert.doesNotMatch((await view('15:45:00',change,last)).note,closed);
  // An early close uses its own times.
  const early={session:session('12:30','12:20'),at:kst('12:31:00')};
  assert.match((await view('12:31:00',early,{tradeAt:kst('12:30:09')})).note,/마지막 체결 12:30/);
  assert.doesNotMatch((await view('12:31:00',early,{tradeAt:kst('10:12:00')})).note,closed);
});

test('closed quotes are history, while a missing or foreign trade remains unconfirmed',async t=>{
  const {save,read}=liveFiles(t);
  const session={date:today,open:'09:00',continuousEnd:'15:20',close:'15:30'};
  for(const tradeAt of [kst('15:30:00'),null,'2026-12-21T15:30:00+09:00']) {
    await save(status(),preflight(),feed({session,connected:false,at:kst('15:31:00')},{receivedAt:null,tradeAt}));
    const {view}=await read(Date.parse(kst('17:00:00')));
    assert.equal(view.quote.current,false);
    assert.equal(view.quote.note.includes('장 마감 · 마지막 체결 15:30'),tradeAt===kst('15:30:00'));
  }
});

test('same-day live session evidence is required for funding and a clean close',async t=>{
  const after=Date.parse(kst('17:00:00'));
  t.mock.method(Date,'now',()=>after);
  const {root,env,put,save}=liveFiles(t);
  const {chmodSync}=await import('node:fs');
  const session={date:today,open:'09:00',continuousEnd:'15:20',close:'15:30'};
  const final=status({mode:'LIVE',armed:true,at:kst('15:32:00'),lastReconcile:{ok:true,at:kst('15:32:00')}});
  await save(final,preflight(),feed({session,connected:false,at:kst('15:31:00')},{receivedAt:null,tradeAt:kst('15:30:00')}));
  const load=async(local=true)=>{
    const body={view:'live-status',live:{items:[]}};
    await attachLive(body,env,local);
    return body.live.run;
  };
  const record=(changes={},end=true)=>{
    const log='live/'+today+'/events.jsonl';
    const lines=[{seq:1,book:'LIVE/r4',date:today,policy:'r4',type:'session',at:kst('08:51:00'),
      capitalCap:final.capitalCap,capitalSource:'USER_CONFIRMED',...changes}];
    if(end)lines.push({seq:2,book:'LIVE/r4',type:'session_end',at:kst('15:32:01')});
    put(log,lines.map(x=>JSON.stringify(x)).join('\n')+'\n');
    chmodSync(join(root,log),0o600);
  };
  assert.equal((await load()).funding,undefined);
  record();
  const run=await load();
  assert.equal(run.funding.amount,final.capitalCap);
  assert.equal(Date.parse(run.funding.at),Date.parse(kst('08:51:00')));
  assert.equal(run.evidence.success.feed,'2026-12-22T06:30:00.000Z');
  assert.match(liveView(run,after).mode.text,/장 마감으로 실행기 종료/);
  const remote=await load(false);
  assert.equal(remote.funding,undefined);
  assert.equal(remote.status.capitalCap,undefined);
  const {executionLabel}=await import('../dashboard/swing/gui/watch-view.mjs');
  assert.doesNotMatch(executionLabel('010060',remote),/100%/);
  put('live/'+today+'/status.json',{...final,synthetic:true});
  assert.match(liveView(await load(),after).mode.tag,/합성 화면 시험/);
  put('live/'+today+'/status.json',final);
  for(const change of [{capitalSource:'CARRY_ONLY'},{capitalCap:1},{book:'DRY_RUN/r4'}]){
    record(change);
    assert.equal((await load()).funding,undefined);
  }
  record({},false);
  assert.equal((await load()).endedAt,undefined);
  assert.match(liveView(await load(),after).mode.text,/종료 기록 미확인/);
  record();
  for(const change of [{mode:'HALTED'},{lastReconcile:{ok:null}},{openOrders:[{}]}]){
    put('live/'+today+'/status.json',{...final,...change});
    assert.equal((await load()).endedAt,undefined);
  }
  // R6, R7 and A1 write into the ledger book of R5 under their own names.
  for(const policy of ['r5','r6','r7','a1','r10']) {
    put('live/'+today+'/status.json',{...final,policy});
    put('live/'+today+'/events.jsonl',[{seq:1,book:'LIVE/r5',date:today,policy,type:'session',at:kst('08:51:00'),capitalCap:final.capitalCap,
      capitalSource:'USER_CONFIRMED'},{seq:2,book:'LIVE/r5',type:'session_end',at:kst('15:32:01')}].map(x=>JSON.stringify(x)).join('\n')+'\n');
    chmodSync(join(root,'live/'+today+'/events.jsonl'),0o600);
    const run=await load();
    assert.deepEqual([run.funding.amount,!!run.endedAt],[final.capitalCap,true],policy);
  }
});

test('live files that are absent, broken, foreign or future are unknown, never 0 or normal',async t=>{
  const {read,put,save}=liveFiles(t);
  const unknown=({view})=>{
    assert.equal(view.mode.label,'확인 안 됨');
    assert.equal(view.mode.kind,'unknown');
    assert.deepEqual(view.tiles.map(x=>x.value),Array(4).fill('확인 안 됨'));
  };
  let result=await read();
  unknown(result);
  assert.equal(result.view.quote.value,'확인 안 됨');
  assert.equal(result.view.preflight.value,'확인 안 됨');
  assert.equal(liveView((await liveRun({},now)),now).mode.label,'확인 안 됨');
  assert.equal(liveView(null,now).mode.label,'확인 안 됨');
  for(const bad of ['{"version":1','null','[]',status({version:2}),status({date:'2026-12-21'}),status({ticker:'005930'}),
    status({mode:'READY'}),status({at:'2026-12-21T15:00:00+09:00'}),status({at:kst('10:31:00')}),status({at:today+'T10:30:00'})]) {
    result=await save(bad);
    assert.equal(result.run.status.state,'invalid');
    unknown(result);
  }
  // A broken newest day must not be replaced by an older readable one.
  put('live/2026-12-21/status.json',status({date:'2026-12-21',at:'2026-12-21T15:30:00+09:00'}));
  unknown(await read());
  for(const bad of [preflight({decision:'YES'}),preflight({date:'2026-12-21'}),preflight({checks:{}})])
    assert.equal((await save(status(),bad)).view.preflight.value,'확인 안 됨');
  assert.equal((await save(status(),preflight(),'[]')).view.quote.value,'확인 안 됨');
});

test('practice, real and halted runs are distinct, and unknown values inside a file stay unknown',async t=>{
  const {save}=liveFiles(t);
  let {view}=await save(status({position,pnl:{realized:0,unrealized:-200000,day:-50000,total:-200000}}));
  assert.equal(view.mode.label,'연습');
  assert.match(view.mode.tag,/실제 돈 아님/);
  assert.ok(view.tiles.every(x=>x.label.startsWith('연습 ')));
  assert.equal(tile(view,'잃을 수 있는 돈').value,'최대 4,000,000원');
  assert.equal(view.limits[0].left,'300,000원');
  assert.equal(view.limits[1].left,'500,000원');

  ({view}=await save(status({mode:'LIVE',armed:true,position:{...position,stage:6,stopPrice:190000},
    openOrders:[{side:'sell',stage:1,limit:214000,qty:10,filled:4,state:'PARTIAL'}]})));
  assert.equal(view.mode.label,'실전');
  assert.equal(view.mode.tag,'실제 돈 · R4');
  assert.equal(tile(view,'손절 때 예상 손실').value,'-200,000원');
  assert.equal(view.orders[0].progress,'10주 중 4주 체결');
  assert.deepEqual(view.warnings,[]);

  ({view}=await save(status({mode:'LIVE',armed:false}),preflight({decision:'NO_GO'})));
  assert.equal(view.warnings.length,2);
  ({view}=await save(status({mode:'HALTED',armed:false,halt:{reason:'주문 상태 불명',at:kst('10:20:00')}})));
  assert.equal(view.mode.label,'정지');
  assert.equal(view.mode.tag,'실제 돈인지 확인 안 됨');
  assert.equal(view.halt.reason,'주문 상태 불명');

  ({view}=await save(status({mode:'HALTED',halt:{reason:'[연습] 장애',at:kst('10:20:00')}})));
  assert.equal(view.mode.kind,'practice');
  assert.ok(view.tiles.every(x=>x.label.startsWith('연습 ')));
  ({view}=await save(status({policy:'one-share-test'})));
  assert.match(view.warnings.join(),/1주 시험/);
  const {position:_,openOrders,...partial}=status({pnl:{day:null,total:'0'},limits:{dayLoss:0,totalLoss:null},halt:null,lastReconcile:{ok:null}});
  ({view}=await save(partial));
  for(const label of ['보유','잃을 수 있는 돈','오늘 손익','누적 손익']) assert.equal(tile(view,label).value,'확인 안 됨',label);
  assert.equal(view.orders,null);
  assert.deepEqual(view.limits.map(x=>x.left),['확인 안 됨','확인 안 됨']);
  assert.equal(view.reconcile.value,'확인 안 됨');
  ({view}=await save(status({position,openOrders:[{side:'buy',limit:190000,qty:3,filled:9,state:'OPEN'},{}],lastReconcile:{at:kst('10:29:00'),ok:false}})));
  assert.deepEqual(view.orders.map(x=>x.tone),['bad','bad']);
  assert.equal(view.reconcile.value,'불일치');
  assert.match(view.warnings.join(),/보유 수량이 실제와 다를 수 있습니다/);
});

test('one failed or unknown preflight check blocks even when the file says GO',async t=>{
  const {save}=liveFiles(t);
  const check=(ok,id='auth')=>({id,ok,reason:'사유'});
  for(const checks of [[],[check(true)],[check(true),check(null)],[check(true),check(false)],[check(true),check('true')]]) {
    const {view}=await save(status(),preflight({checks}));
    assert.equal(view.preflight.value,'실행 금지');
  }
  const {view}=await save(status(),preflight({decision:'NO_GO',checks:[check(true),check(false,'bar'),check(null)]}));
  assert.deepEqual(view.preflight.checks.map(x=>[x.name,x.state]),[['bar','실패'],['auth','확인 안 됨']]);
  assert.match(view.preflight.note,/3개 중 1개 통과/);
  assert.equal((await save(status())).view.preflight.value,'통과');
});

test('old records and prices carry their age and lose their normal state',async t=>{
  const {save,read,put}=liveFiles(t);
  let {view}=await save(status({mode:'LIVE',armed:true,at:kst('09:40:00'),position}));
  assert.equal(view.mode.label,'확인 안 됨');
  assert.equal(view.mode.tag,'실제 돈 · R4');
  assert.match(view.mode.stamp,/09:40 · 50분 전/);
  // One line dates every number below it, so the labels stay plain.
  assert.match(view.mode.stamp,/09:40 · 50분 전 · 아래 보유, 손익, 한도, 주문은 그때 값입니다/);
  assert.equal(view.stale,true);
  assert.deepEqual([...view.tiles,...view.limits].filter(r=>/기록|\d/.test(r.label)),[]);
  assert.doesNotMatch((await save(status())).view.mode.stamp,/그때 값/);
  // Elapsed time in an open page has the same effect as an old file.
  const {run}=await save(status());
  assert.equal(liveView(run,now).mode.label,'연습');
  assert.equal(liveView(run,now+240000).mode.label,'확인 안 됨');
  // The executor stops after the close, so its last session record remains valid that evening.
  await save(status({at:kst('10:30:00')}));
  put('live/'+today+'/status.json',status({at:kst('15:30:30')}));
  assert.equal((await read(Date.parse(kst('18:00:00')))).view.mode.label,'연습');
  ({view}=await read(Date.parse('2026-12-23T09:10:00+09:00')));
  assert.equal(view.mode.label,'확인 안 됨');
  assert.match(view.mode.stamp,/12\/22 15:30/);

  ({view}=await save(status({position}),preflight(),feed({connected:false},{receivedAt:kst('10:12:00')})));
  assert.equal(view.quote.value,'연결 끊김');
  assert.match(view.quote.note,/190,000원 · 10:12 · 18분 전/);
  assert.match(view.warnings.join(),/평가손익이 지금과 다를 수 있습니다/);
  for(const old of [feed({at:kst('10:30:01')}),feed({},{tradeAt:kst('10:20:00')}),feed({at:kst('10:20:00')}),feed({},{receivedAt:kst('10:20:00')})])
    assert.equal((await save(status(),preflight(),old)).view.quote.value,'오래된 시세');
  for(const lost of [feed({},{tradeAt:null}),feed({connected:null}),feed({},{price:null}),feed({},{receivedAt:null})])
    assert.equal((await save(status(),preflight(),lost)).view.quote.value,'확인 안 됨');
  assert.equal(ageText(NaN),'시각 확인 안 됨');
  assert.equal(ageText(26*3600000),'1일 전');
});

test('the live projection is read-only and drops identifiers, links and unknown fields',async t=>{
  t.mock.method(Date,'now',()=>now);
  const {root,env,put,save}=liveFiles(t);
  put('live/'+today+'/other.json',{approval:'ARM-SECRET'});
  await save(status({account:'12345678-01',position:{...position,orderNo:'0001234567'},mode:'HALTED',
    halt:{reason:'계좌 12345678-01 https://example.org/?token=abc '+'k'.repeat(40),at:kst('10:20:00')}}));
  const list=()=>readdirSync(root,{recursive:true}).sort().map(f=>{try{return f+readFileSync(join(root,f));}catch{return f;}});
  const before=list();
  const body={view:'live-status',live:{items:[]}};
  await attachLive(body,env);
  assert.equal(body.live.run.status.mode,'HALTED');
  assert.equal(body.live.run.restricted,true);
  assert.doesNotMatch(JSON.stringify(body.live.run),/capitalCap|position|pnl|openOrders|limits|12345678|example\.org/);
  assert.equal(liveView(body.live.run,now).tiles.length,0);
  await attachLive(body,env,true);
  assert.deepEqual(list(),before);
  const text=JSON.stringify(await liveRun(env,now));
  assert.doesNotMatch(text,/12345678|0001234567|example\.org|kkkk|ARM-SECRET|approval|account/);
  assert.match(text,/가림/);
  const policy={view:'live-policy',live:{items:[]}};
  await attachLive(policy,env);
  assert.equal(policy.live.run,undefined);
});

test('the dashboard has no route that places, cancels or arms anything',async t=>{
  const {createLocalDashboardServer}=await import('../server/local-dashboard.mjs');
  const server=createLocalDashboardServer();
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.address().port;
  const post=(path,method='POST')=>fetch(origin+path,{method,body:method==='DELETE'?undefined:'{}',headers:{origin,'content-type':'application/json'}});
  for(const method of ['POST','PUT','DELETE'])
    assert.equal((await post('/api/gui/v1/snapshot?view=live-status',method)).status,405);
  for(const path of ['arm','order','orders','cancel','halt','live-run'])
    assert.equal((await post('/api/gui/v1/'+path)).status,404);
  const {live}=await (await fetch(origin+'/api/gui/v1/snapshot?view=live-status')).json();
  assert.equal(live.run.status.state,'unconfigured');
});

test('the live panel draws the state in words and offers no control',async t=>{
  globals(t,{document:documentStub({hidden:true}),location:{hostname:'127.0.0.1',hash:'#/live-status'},fetch:async()=>{throw Error('offline');}});
  const {renderStatus}=await import('../dashboard/swing/gui/watch-view.mjs');
  const {save}=liveFiles(t);
  const controls=box=>box.all().filter(e=>['button','input','select','form','textarea'].includes(e.tag));
  const paint=run=>{
    const ui=page();
    renderStatus({view:'live-status',live:{items:[],run}},ui).disconnect();
    assert.equal(controls(ui.content).length,0);
    return ui.content.children[0];
  };
  const draw=async(...files)=>paint((await save(...files)).run);
  let box=await draw(status({position}));
  assert.equal(box.className,'run-panel');
  assert.equal(box.attrs['data-money'],'practice');
  assert.match(box.textContent,/연습.*가짜 주문 · 실제 돈 아님.*20주.*미체결 주문.*없음/s);
  box=await draw(status({mode:'LIVE',armed:true,openOrders:[{side:'buy',stage:2,limit:190000,qty:5,filled:2,state:'PARTIAL'}]}));
  assert.equal(box.attrs['data-mode'],'LIVE');
  assert.match(box.textContent,/5주 중 2주 체결/);

  // The signed-in phone shows the same amounts as this PC. A restricted reader sees neither amounts nor funding.
  const {run}=await save(status());
  const local=paint(run).textContent;
  assert.match(local,/당일 확정 운용금/);
  globalThis.location={hostname:'device.example.net',hash:'#/live-status'};
  assert.equal(paint(run).textContent,local);
  const other=paint({...run,restricted:true}).textContent;
  assert.doesNotMatch(other,/당일 확정 운용금|두 거래일 뒤|손실 한도/);
});

test('Samsung stays paper-only with S1 replay values while existing live policies remain valid',async t=>{
  const root=mkdtempSync(join(tmpdir(),'prism-s1-'));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  const store=liveControl(root,async()=>sample);
  const [oci,slRow]=store.snapshot().items;
  for(const row of [oci,slRow]) assert.deepEqual(row.choices.filter(c=>c.archived).map(c=>c.id),['r3','base']);
  const source=readFileSync(new URL('../tools/oci_r4.mjs',import.meta.url),'utf8').match(/const S1 = (\{.*\});/)[1];
  const definition=readFileSync(new URL('../server/handlers/live-policy.mjs',import.meta.url),'utf8').match(/s1:(\{.*\}),/)[1];
  const R4={plan:oci.choices[0]};
  const {id,name,...s1}=new Function('R4','return '+definition)(R4);
  assert.deepEqual(s1,new Function('R4','return '+source)(R4));
  for(const ticker of ['005930','000660','009830','012330']){
    for(const policy of ['s1','r4','base'])await assert.rejects(store.update({action:'pin',ticker,policy,revision:0,sizing}));
  }
  await assert.rejects(store.update({action:'pin',ticker:sl,policy:'s1',revision:0,sizing}));
  // An existing R3 selection remains valid and unchanged.
  await store.update({action:'pin',ticker:sl,policy:'r3',revision:0,sizing});
  assert.equal(store.snapshot().items[1].changed,false);
});

test('saved results are compared with holding and say how their policy was chosen',()=>{
  const prices=[{close:200},{close:150},{close:160}];
  assert.ok(Math.abs(holdReturn(prices)+20)<1e-9);
  assert.equal(holdReturn([{close:200}]),null);
  assert.equal(holdReturn([{close:null},{close:1}]),null);
  assert.match(holdText(-11,-2.9),/-2\.9%.*8\.1%p 낮습니다/);
  assert.match(holdText(44.9,-15.8),/60\.7%p 높습니다/);
  assert.match(holdText(1,null),/확인할 수 없습니다/);
  assert.match(holdText(1,1),/같습니다/);
  assert.match(policyNotice('r4','010060'),/바로 이 OCI홀딩스 기간에서 395,920개/);
  assert.match(policyNotice('r4',sl),/이 종목에 맞춰 검증한 정책이 아닙니다/);
  assert.match(policyNotice('s1','005930'),/바로 이 삼성전자 기간/);
  for(const p of ['r4','s1','r3','base','daily',undefined]) assert.match(policyNotice(p,'010060'),/앞으로의 수익을 뜻하지 않습니다/);
  assert.deepEqual(['r4','s1','r3','base','daily',undefined].map(isArchived),[false,false,true,true,true,false]);
});


test('independent position and two-day settlement checks are mandatory and private',()=>{
  const funds={...sample,total:101000,equity:100994,net:100994,nextCash:99997,settlement:99994,
    stock:1000,settledDifference:true,settlementProof:{cash:100000,nextCash:99997,settlement:99994,stock:1000}};
  const check=patch=>estimate({...funds,...patch},{weight:[10]},sizing);
  const result=check({});
  assert.equal(result.blocked,null);
  assert.equal(result.limit,99502);
  assert.equal(result.reconciled,true);
  assert.ok(!('settlementProof' in result));
  for (const key of ['cash','nextCash','settlement','stock','total','equity','net'])
    assert.equal(check({[key]:funds[key]+1}).blocked,'BALANCE');
  for (const patch of [null,undefined,true,{}, {...funds.settlementProof,stock:false}])
    assert.equal(check({settlementProof:patch}).blocked,'BALANCE');
  for (const key of ['loans','credit','cmaLoan','unpaid'])
    assert.equal(check({[key]:1}).blocked,'DEBT');
  // The two days can cancel out, so equality between gross totals alone proves nothing.
  assert.equal(check({...sample,nextCash:100001}).blocked,'BALANCE');
});


test('audit keeps success separate from failure, omits private controls and never grants trading rights',async t=>{
  t.mock.method(Date,'now',()=>now);
  const {root,env,put,save}=liveFiles(t);
  const {chmodSync}=await import('node:fs');
  const privateFile=(file,data)=>{put(file,data);chmodSync(join(root,file),0o600);};
  env.PRISM_SWING_ALERT_ROOT=join(root,'alarm');
  const body={view:'live-status',live:{items:[]}};
  await save(status({mode:'LIVE',armed:false}),preflight({decision:'NO_GO'}));
  privateFile('live/2026-12-21/preflight.json',preflight({date:'2026-12-21',at:'2026-12-21T08:55:00+09:00'}));
  privateFile('live/standing.json',{secret:'NEVER-EXPOSE'});
  privateFile('live/approval-status.json',{version:1,ticker:'010060',event:'INVALIDATED',reason:'REVOKED',
    at:kst('10:18:00'),standingAt:kst('08:01:00'),dailyAt:kst('08:04:00'),revokedAt:kst('10:18:00'),
    verifiedAt:kst('08:04:00'),binding:'NEVER-EXPOSE'});
  privateFile('alarm/state.json',{deliveries:[{kind:'notice',at:kst('08:45:00'),delivered:true},{kind:'test',at:kst('09:00:00'),delivered:true},
    {kind:'critical',at:kst('09:01:00'),delivered:false,keys:['NEVER-EXPOSE']}]});
  await attachLive(body,env);
  const {evidence:ev,preflight:gate}=body.live.run;
  assert.equal(gate.decision,'NO_GO');
  assert.equal(ev.consent.reason,'REVOKED');
  assert.equal(ev.delivered,false);
  assert.deepEqual(ev.success,{feed:'2026-12-22T01:30:13.000Z',preflight:'2026-12-20T23:55:00.000Z',
    executor:'2026-12-22T01:29:00.000Z',consent:'2026-12-21T23:04:00.000Z',alert:'2026-12-22T00:00:00.000Z'});
  assert.doesNotMatch(JSON.stringify(body),/NEVER-EXPOSE|binding|standing.json/);
  privateFile('live/approval-status.json',{version:1,ticker:'010060',event:'STANDING',at:kst('10:32:00')});
  await attachLive(body,env);
  assert.equal(body.live.run.evidence.consent.state,'invalid');
  assert.equal(body.live.run.evidence.success.consent,null);
});

test('research displays only allowed policy aggregates and rejects sealed, mismatched and incomplete windows',async t=>{
  t.mock.method(Date,'now',()=>Date.parse('2027-01-10T09:00:00+09:00'));
  const {root,env,put}=liveFiles(t);
  const {chmodSync}=await import('node:fs');
  const ticker='010060',row={ticker};
  const body={view:'live-status',live:{items:[row]}};
  await attachLive(body,env);
  assert.equal(row.study.forward.state,'unconfigured');
  env.PRISM_SWING_RESEARCH_ROOT=join(root,'study');
  const save=(mode,from,through,patch={})=>{
    const r={net:1.2,dd:1,n:3,wins:2,losses:1,winRate:66.67,avgWin:1,avgLoss:-.8,payoff:1.25,
      reasons:['SEALED_LOCKED','PARTIAL_HISTORY','NEVER-EXPOSE'],trades:['NEVER-EXPOSE']};
    const path='study/'+mode+'.json';
    put(path,{profile:'SWING-BLIND-v1',mode,holdout:'LOCKED',decisionEligible:false,status:'CONTINUE_CAPTURE',
      coverage:{[ticker]:{complete:true,missingMinutes:0}},symbols:{[ticker]:{from,through,results:{
        price:r,pattern:{...r,n:1},unlisted:r}}},...patch});
    chmodSync(join(root,path),0o600);
  };
  save('development','2026-03-23','2026-07-10');
  save('forward','2026-12-23','2027-01-04');
  await attachLive(body,env);
  assert.equal(row.study.development.results.price.net,1.2);
  assert.equal(row.study.forward.results.price.count,3);
  assert.equal(row.study.forward.state,'held');
  assert.deepEqual(row.study.forward.results.price.reasons,['SEALED_LOCKED','PARTIAL_HISTORY']);
  const {validation}=await import('../dashboard/swing/gui/research-view.mjs');
  const box=new Element('section');
  validation({add},box,row);
  assert.match(box.shown,/^ ?합격 보류.*이미 본 기간.*\+1\.20%.*66\.7% · 3건.*처음 보는 기간.*보류 · 일봉 일부 누락.*최종 검증 기간은 잠겨 있습니다/s);
  assert.doesNotMatch(box.textContent,/NEVER-EXPOSE|SEALED_LOCKED|undefined/);
  assert.doesNotMatch(JSON.stringify(body),/NEVER-EXPOSE|trades|unlisted|pattern/);
  save('forward','2026-12-22','2026-12-24');
  save('development','2026-03-23','2026-07-11');
  await attachLive(body,env);
  assert.equal(row.study.forward.state,'invalid');
  assert.equal(row.study.development.state,'invalid');
  save('forward','2026-12-23','2026-12-24',{decisionEligible:true});
  save('development','2026-03-23','2026-07-10',{status:'INPUT_UNAVAILABLE'});
  await attachLive(body,env);
  assert.equal(row.study.forward.state,'invalid');
  assert.equal(row.study.development.state,'insufficient');
  assert.equal(row.study.development.results,undefined);
  const empty=new Element('section');
  validation({add},empty,row);
  assert.match(empty.shown,/합격 미판정.*이미 본 기간 · 입력 자료 부족.*처음 보는 기간 · 자료 검증 실패/s);
});

const ladder={levels:[20/3,131/15,11.4,14.8,284/15,361/15],weights:[7,7,8,11,12,10],targets:[],stop:20/3,stopFrom:6,hold:10,exitAt:'close'};
const r5Plan=(change={})=>({version:1,policy:'r5',ticker:'010060',date:today,completed:kst('08:23:00'),priorClose:181100,
  status:'ALLOW',veto:true,recipe:'mhl/2/2/own/none/c10/six/both',sources:{},packet:'x',...ladder,...change});
const answer=(change={})=>({model:'gpt-6.3-astra',effort:'high',invalid:null,
  answer:{action:'ALLOW',risk:'MEDIUM',firstDip:3,rationale:'간격을 좁혔습니다.',warning:'7% 이탈',...change}});

async function planFiles(t,at=now) {
  const {chmodSync}=await import('node:fs');
  const files=liveFiles(t), clock=t.mock.method(Date,'now',()=>at);
  const secret=(file,value)=>{ files.put(file,value); chmodSync(join(files.root,file),0o600); };
  const load=async(local=true)=>{
    const body={view:'live-status',live:{items:[]}};
    await attachLive(body,files.env,local);
    const run=JSON.parse(JSON.stringify(body.live.run));
    return {run,view:liveView(run,Date.now())};
  };
  const plan=(change,text)=>secret('prism-r5/010060/'+today+'/plan.json',text??r5Plan(change));
  return {...files,secret,load,plan,at:v=>clock.mock.mockImplementation(()=>Date.parse(kst(v)))};
}
const live=(change={})=>status({mode:'LIVE',armed:true,policy:'r5',...change});

test('a stop of the buys says why and what to do, a normal one stays calm, and an unknown code never reads as fine',async t=>{
  const {save,read}=liveFiles(t);
  const at=clock=>Date.parse(kst(clock)), card=async(change,clock='10:30:15')=>{
    const {view}=await save(live(change),preflight(),feed());
    return clock==='10:30:15'?view:(await read(at(clock))).view;
  };
  // Every cause that needs a look: its reason below, its task in the status box, and no "nothing to do".
  for(const [code,why,task] of [['FOREIGN_ORDER',/프로그램이 내지 않은 주문.*매도까지 멈춥니다/,/증권사 앱에서 취소/],['BUY_REJECTED',/거절되거나 증권사에 접수되지/,/주문 내역/],
    ['EXECUTOR_ERROR',/오류가 반복/,/오류 기록/],['UNTRACKED_FILES',/배포하지 않은 파일/,/배포 폴더/],['SYSTEM',/시스템 준비/,/시스템 준비/],
    ['APPROVAL_ERROR',/승인 기록/,/승인 상태/],['NOT_ARMED',/오늘 승인이/,/승인 상태/],['PNL_UNKNOWN',/손익을 확인하지/,/거래 기록/],['MA200_UNKNOWN',/200일 평균을 계산할 자료가 모자라거나/,/저장된 일봉/],['A_NEW_CODE',/이 화면이 모르는/,/상태를 확인/]]) {
    const view=await card({buyBlocks:['HOURS',code]});
    assert.match(view.warnings.join('\n'),why,code);
    assert.match(view.mode.text,/^새 매수를 멈췄습니다\./,code);
    assert.doesNotMatch(view.mode.text+view.reach.join(),/주문할 수 있는|차 매수까지/,code);
  }
  // Two causes at once: known ones survive an unknown one, and each keeps its own task.
  const two=await card({buyBlocks:['A_NEW_CODE','FOREIGN_ORDER'],position});
  assert.equal(two.warnings.length,2);
  assert.match(two.warnings.join('\n'),/PC에서 주문 프로그램의 상태를 확인하십시오/);
  assert.equal(two.mode.text,'새 매수를 멈췄습니다. 가진 주식은 계속 관리합니다.');
  // A list that is absent or broken is not an empty list.
  for(const buyBlocks of [undefined,null,'FOREIGN_ORDER',Array(51).fill('HOURS')])
    assert.match((await card({buyBlocks})).warnings.join('\n'),/열려 있는지 기록이 없어/);
  // Codes of every normal day.
  for(const buyBlocks of [[],['HOURS'],['PREFLIGHT'],['DECISION'],['HOURS','PREFLIGHT','DECISION']])
    assert.deepEqual([(await card({buyBlocks})).warnings,(await card({buyBlocks})).mode.text],[[],'실제 돈으로 주문할 수 있는 상태입니다.']);
  for(const [code,text] of [['DATE',/새로 사지 않기로 정한 날/],['EXITED',/모두 팔아/],['SELLING',/파는 중/],['REVIEWED',/정지를 확인하고 푼 날/],
    ['REBASED',/^오늘 거래소 기준가가 어제 종가와 크게 다릅니다\(증자·분할 가능\)\. 새로 사지 않습니다\./],['MA200',/200일 평균보다 높지 않아/],['HOLD_ONLY',/열 번째 거래일이 되어 더 사지 않고/]]) {
    const view=await card({buyBlocks:[code]});
    assert.match(view.mode.text,text);
    assert.deepEqual(view.warnings,[]);
  }
  // Until the end of the day the program lists both once everything is sold.
  assert.equal((await card({buyBlocks:['EXITED','SELLING']})).mode.text,'오늘 모두 팔아 더 사지 않습니다.');
  // Shares held over a moved base price: their count and average may be old, as the message on the phone says.
  const moved=await card({buyBlocks:['REBASED'],position});
  assert.match(moved.warnings.join(),/수량, 평균과 손익이 실제와 다르게.*증권사 앱에서 확인/);
  assert.match(moved.mode.text,/^오늘 거래소 기준가가 어제 종가와 크게 다릅니다/);
  // The order of a stranger ends with the day. A halt tells its own reason.
  assert.deepEqual((await card({buyBlocks:['HOURS','FOREIGN_ORDER'],at:kst('15:31:00')},'15:32:00')).warnings,[]);
  const halted=await card({mode:'HALTED',armed:false,buyBlocks:['EXECUTOR_ERROR'],halt:{reason:'주문 상태 불명',at:kst('10:20:00')}});
  assert.doesNotMatch(halted.warnings.join('\n'),/오류가 반복/);
  // The loss limits keep their own sentence.
  assert.match((await card({buyBlocks:['DAY_LOSS'],position,limits:{dayLoss:350000,totalLoss:700000,hit:'DAY'}})).mode.text,/^오늘은 새로 사지 않습니다\. 가진 주식은 계속/);
  assert.match((await card({buyBlocks:['TOTAL_LOSS'],position,limits:{dayLoss:350000,totalLoss:700000,hit:'TOTAL'}})).mode.text,/^더는 새로 사지 않습니다\. 가진 주식을 모두 파는/);
});

test('a reader without amounts hears why buying stopped, and gets fixed words only',async t=>{
  const {env,save,read}=liveFiles(t);
  t.mock.method(Date,'now',()=>now);
  const words=new Set(('NOT_ARMED PREFLIGHT SYSTEM APPROVAL_ERROR UNTRACKED_FILES DECISION DAY_LOSS TOTAL_LOSS EXECUTOR_ERROR REVIEWED '+
    'REBASED DATE BUY_REJECTED FOREIGN_ORDER HOURS PNL_UNKNOWN PRIVATE UNKNOWN').split(' '));
  const seen=async(change,trusted=false)=>{
    await save(live({position:{qty:7319,avg:187654,stage:2,stopPrice:176543,day:3},pnl:{realized:-81234,unrealized:-91234,day:-172468,total:-172468},
      openOrders:[{side:'buy',stage:3,limit:165432,qty:6417,filled:0,state:'OPEN'}],...change}),preflight(),feed());
    const body={view:'live-status',live:{items:[]}};
    await attachLive(body,env,trusted);
    const run=JSON.parse(JSON.stringify(body.live.run));
    if(!trusted) {
      // The account part has no number at all: every value is a fixed word, a date, a time or a yes or no.
      const {buyBlocks,halt,...rest}=run.status;
      assert.deepEqual(Object.keys(rest).sort(),['armed','at','date','mode','policy','practiceHalt','state']);
      assert.ok(Object.values(rest).every(v=>typeof v!=='number'));
      assert.ok(buyBlocks===null || buyBlocks.every(k=>words.has(k)),String(buyBlocks));
      assert.doesNotMatch(JSON.stringify(run),/7319|187654|176543|81234|91234|172468|165432|6417|350000|700000|0001234567/);
    }
    return {run,view:liveView(run,now)};
  };
  for(const [codes,text,why] of [[[],/주문할 수 있는 상태/],[['HOURS','DECISION'],/주문할 수 있는 상태/],
    [['FOREIGN_ORDER'],/^새 매수를 멈췄습니다\.$/,/프로그램이 내지 않은 주문/],[['DAY_LOSS'],/^하루 손실 한도에 닿아/],[['DAY_LOSS','TOTAL_LOSS'],/^누적 손실 한도에 닿아/],
    [undefined,/확인이 필요합니다\.$/,/기록이 없어 확인하지 못했습니다/],[['0001234567','매수 6417주',165432],/^새 매수를 멈췄습니다\.$/,/이 화면이 모르는 것/],
    [['REVIEWED'],/정지를 확인하고 푼 날/],[['REBASED'],/기준가가 어제 종가와 크게 다릅니다/]]) {
    const {view}=await seen({buyBlocks:codes});
    assert.match(view.mode.text,text,String(codes));
    if(why) assert.match(view.warnings.join('\n'),why); else assert.deepEqual(view.warnings,[]);
    if(!/주문할 수/.test(text.source)) assert.doesNotMatch(view.mode.text+view.next.text+view.plan?.buying,/주문할 수 있는|매수 주문을 냅니다|true/);
  }
  // Selling, sold out and only holding on tell of held shares, so this reader learns only that buying has stopped.
  for(const code of ['SELLING','EXITED','HOLD_ONLY']) {
    const {run,view}=await seen({buyBlocks:[code]});
    assert.deepEqual(run.status.buyBlocks,['PRIVATE']);
    assert.match(view.mode.text,/^지금은 새로 사지 않습니다\. 이유는 PC의 로컬 화면에서/);
    assert.match((await seen({buyBlocks:[code]},true)).view.mode.text,/파는 중|모두 팔아|열 번째 거래일/);
  }
});

test('shares left after a decided sale are a warning, also the next morning, and an old record without the field says nothing',async t=>{
  const {save,read}=liveFiles(t);
  const left=view=>view.warnings.filter(w=>w.includes('마감까지 다 팔리지 않았습니다'));
  for(const unsold of [undefined,false,'true',null]) assert.deepEqual(left((await save(status({mode:'LIVE',armed:true,position,unsold}))).view),[]);
  const {view}=await save(status({mode:'LIVE',armed:true,position,unsold:true}));
  assert.deepEqual(left(view),['팔기로 한 주식이 마감까지 다 팔리지 않았습니다. 다음 거래일에 이어서 팝니다.']);
  assert.equal(left((await read(Date.parse('2026-12-23T08:30:00+09:00'))).view).length,1);
});

test('a sold-out day says when and why, also the next morning, and only to the owner',async t=>{
  const {save,secret,load,at}=await planFiles(t);
  const day=(reason,filled=4)=>secret('live/'+today+'/events.jsonl',[{type:'session',position:{qty:4}},{type:'intent',id:'s',side:'sell',qty:4,reason},{type:'fill',id:'s',filled}]
    .map((e,i)=>JSON.stringify({seq:i+1,book:'LIVE/r5',at:kst('09:3'+i+':00'),...e})).join('\n')+'\n');
  const line=async local=>(await load(local)).view.sold;
  await save(live({position:null,buyBlocks:['EXITED']}));
  assert.equal(await line(),undefined);
  for(const [reason,text] of [['STOP','손절 가격에 닿아'],['TIME','보유 기한이 끝나'],['TOTAL_LOSS','누적 손실 한도에 닿아'],['A_NEW_ONE','이유는 확인되지 않지만']]) {
    day(reason);
    assert.equal(await line(),'09:32 '+text+' 가진 주식을 모두 팔았습니다.');
  }
  const other=await load(false);
  assert.equal(other.view.sold,undefined);
  assert.equal('sold' in other.run,false);
  day('STOP',3);
  assert.equal(await line(),undefined);
  // Shares in the status file and an empty record contradict each other, so the page claims no sale.
  day('STOP');
  await save(live({position}));
  assert.equal(await line(),undefined);
  await save(live({position:null}));
  t.mock.method(Date,'now',()=>Date.parse('2026-12-23T07:30:00+09:00'));
  assert.equal(await line(),today.slice(5).replace('-','/')+' 09:32 손절 가격에 닿아 가진 주식을 모두 팔았습니다.');
});

test('the plan says that the sixth buy sells at once only when the stop is above it',async t=>{
  const {save,load,plan}=await planFiles(t);
  const stop=async()=>(await load()).view.plan?.facts.find(f=>f[0]==='손절')?.[1];
  await save(live());
  assert.equal(await stop(),undefined);
  // Six buys average 153,001 won. 6.67% below is 142,801 won, above the sixth buy at 137,500 won.
  plan();
  assert.match(await stop(),/6차가 체결되면 바로 모두 팝니다. 그때 손절선\(약 142,801원\)이 6차 매수가보다 높기/);
  // 15% below the same average is about 130,000 won, under the sixth buy.
  plan({stop:15});
  assert.match(await stop(),/15% 낮은 가격 · 6차 매수가 체결된 뒤부터$/);
  // A stop that works from the first buy sells earlier, so the sentence would be wrong.
  plan({stopFrom:1});
  assert.match(await stop(),/1차 매수부터$/);
});

test('the R5 ladder shows executor prices, and only the local view adds order states',async t=>{
  const {save,load,plan,secret,env,root}=await planFiles(t);
  plan();
  for(const id of ['m','h','l']) secret('prism-r5/010060/'+today+'/'+id+'/answer.json',answer());
  await save(live({openOrders:[{side:'buy',stage:1,limit:169000,qty:3,filled:0,state:'accepted'},
    {side:'buy',stage:2,limit:165200,qty:3,filled:1,state:'partially_filled'}]}));
  const local=(await load()).view.plan;
  assert.deepEqual(local.rows.map(r=>r.price),['169,000원','165,200원','160,400원','154,200원','146,800원','137,500원']);
  assert.deepEqual(local.rows.map(r=>r.weight),['7%','7%','8%','11%','12%','10%']);
  assert.deepEqual(local.rows.map(r=>r.state),['주문 중','일부 체결','주문 없음','주문 없음','주문 없음','주문 없음']);
  assert.match(local.stamp,/08:23.*181,100원\(전 거래일 15:19 가격\).*55%/);
  assert.match(local.rule,/평균의 2배/);
  assert.equal(local.opinions.length,3);
  assert.match(local.opinions[0].text,/매수 허용 · 위험 보통 · 첫 매수 -3%/);
  assert.match(JSON.stringify(local.facts),/막지 않음/);
  // A web-search opinion to wait is shown as such, although only a ban or a high risk blocks buying.
  secret('board/paper/sessions/'+today+'/plan.json',{date:today,mode:'PAPER_ONLY',decisionEligible:false,completed:kst('08:41:31'),
    decisionModel:{model:'gpt-6-luna',effort:'max'},answer:{action:'WAIT',risk:'MEDIUM',rationale:'지지 확인 전',warning:'이탈'}});
  env.PRISM_OCI_BOARD_ROOT=join(root,'board');
  const extra=(await load()).view.plan;
  assert.match(JSON.stringify(extra.facts),/08:40 의견 매수 보류 · 위험 보통 → 막지 않음/);
  assert.equal(extra.opinions.at(-1).name,'08:40 추가 확인');
  assert.equal(extra.opinions.length,4);

  const {run,view}=await load(false);
  assert.ok(view.plan.rows.every(r=>r.state==='' && r.tone===''));
  assert.deepEqual(view.plan.rows.map(r=>r.price),local.rows.map(r=>r.price));
  assert.doesNotMatch(JSON.stringify(run),/openOrders|"qty"|capitalCap/);
  assert.equal(view.warnings.length,0);
  assert.match(view.notes.join(),/PC의 로컬 화면/);
});

test('a trusted page sees shares, orders and the confirmed funding, and any other reader does not',async t=>{
  const {save,load,plan,secret}=await planFiles(t);
  plan();
  secret('live/'+today+'/events.jsonl',[{seq:1,book:'LIVE/r5',date:today,policy:'r5',type:'session',at:kst('08:51:00'),
    capitalCap:status().capitalCap,capitalSource:'USER_CONFIRMED'},
    {seq:2,book:'LIVE/r5',type:'plan',at:kst('09:00:00'),anchor:181100,r5:ladder}]
    .map(x=>JSON.stringify(x)).join('\n')+'\n');
  await save(live({position,openOrders:[{side:'buy',stage:3,limit:160400,qty:4,filled:0,state:'accepted'}]}));
  const page=await load(), other=await load(false);
  assert.ok(page.run.funding);
  assert.equal(page.run.restricted,undefined);
  assert.match(page.view.tiles[0].value,/20주/);
  assert.equal(other.run.funding,undefined);
  assert.equal(other.run.restricted,true);
  assert.equal(other.view.tiles.length,0);
  await save(live({policy:'a1',position:null,firstBuy:{day:2}}));
  assert.equal((await load()).run.status.firstBuy.day,2);
  assert.doesNotMatch(JSON.stringify((await load(false)).run),/firstBuy/);
});

test('a held position shows the plan of its entry day, and a remote view never learns about it',async t=>{
  const {save,load,plan,secret}=await planFiles(t);
  plan();
  const entry={...ladder,levels:[3,5,7,9,11,13]};
  secret('live/2026-12-21/events.jsonl',[{type:'plan',book:'DRY_RUN/r5',anchor:1000,r5:ladder},
    {type:'plan',book:'LIVE/r5',anchor:200000,r5:entry},{type:'fill',book:'LIVE/r5'}].map(x=>JSON.stringify(x)).join('\n')+'\n');
  await save(live({position:{...position,stage:2,stopPrice:null}}));
  const {plan:view,tiles}=(await load()).view;
  assert.equal(tiles[1].note,'산 금액 전체입니다. 손절가는 6차 매수 뒤에 생깁니다.');
  assert.match(view.title,/보유분/);
  assert.match(view.notes.join(),/처음 산 날의 계획/);
  assert.deepEqual(view.rows.map(r=>r.price),['194,000원','190,000원','186,000원','182,000원','178,000원','174,000원']);
  assert.deepEqual(view.rows.map(r=>r.state).slice(0,3),['체결','체결','주문 없음']);
  const remote=await load(false);
  assert.equal(remote.run.plan.held,undefined);
  assert.doesNotMatch(JSON.stringify(remote.run.plan),/200000/);
  assert.equal(remote.view.plan.title,'오늘의 분할매수 계획');

  // Without the entry-day record the page says so instead of passing today's plan off as the one in force.
  secret('live/2026-12-21/events.jsonl','{"type":"plan","book":"LIVE/r5"}\n');
  const {plan:lost,tiles:unsure}=(await load()).view;
  assert.match(unsure[1].note,/손절가 기록이 없어/);
  assert.equal(lost.tone,'warn');
  assert.match(lost.notes.join(),/확인하지 못했습니다/);
});

test('R6 shows five buys, the price that sells everything and its own name, and shares of R5 keep their six',async t=>{
  const {save,load,plan,secret}=await planFiles(t);
  plan();
  await save(live({policy:'r6',openOrders:[{side:'buy',stage:1,limit:169000,qty:4,filled:0,state:'accepted'}]}));
  const flat=(await load()).view, {rows,facts,stamp}=flat.plan;
  assert.match(flat.mode.tag,/R6/);
  assert.deepEqual(flat.warnings,[]);
  assert.deepEqual(rows.map(r=>[r.stage,r.state]),[[1,'주문 중'],[2,'주문 없음'],[3,'주문 없음'],[4,'주문 없음'],[5,'주문 없음']]);
  assert.match(stamp,/모두 사면 평가금의 45%/);
  assert.match(facts[0][1],/여섯 번째 가격 137,500원에 닿으면 사지 않고 모두 팝니다 · 1차 매수부터/);
  assert.match(facts[2][1],/마감 동시호가/);

  const held=(day,r5,change)=>{
    secret('live/'+day+'/events.jsonl',JSON.stringify({type:'plan',book:'LIVE/r5',anchor:181100,r5})+'\n');
    return save(live({policy:'r6',position:{...position,stage:2,...change}}));
  };
  await held('2026-12-20',ladder,{stopPrice:null});       // bought under R5
  let {view}=await load();
  assert.equal(view.plan.rows.length,6);
  assert.match(view.tiles[0].note,/6회 중 2회/);
  assert.match(view.tiles[1].note,/6차 매수 뒤에/);
  await held('2026-12-21',{...ladder,policy:'r6'},{stopPrice:137500});
  ({view}=await load());
  assert.deepEqual([view.plan.rows.length,/보유분/.test(view.plan.title)],[5,true]);
  assert.match(view.tiles[0].note,/5회 중 2회/);
  assert.match(view.tiles[1].note,/손절가 137,500원/);
  const remote=await load(false);
  assert.equal(remote.run.status.policy,'r6');
  assert.equal(remote.view.plan.rows.length,5);
});

test('R7 shows its own money, the looks from the tenth day on, and shares held for weeks keep their plan',async t=>{
  const {save,load,plan,secret}=await planFiles(t);
  plan();
  await save(live({policy:'r7'}));
  const flat=(await load()).view, {rows,facts,stamp}=flat.plan;
  assert.match(flat.mode.tag,/R7/);
  assert.deepEqual(flat.warnings,[]);
  assert.deepEqual(rows.map(r=>[r.stage,r.weight]),[[1,'14%'],[2,'3%'],[3,'3%'],[4,'3%'],[5,'3%']]);
  assert.match(stamp,/모두 사면 평가금의 26%/);
  assert.match(facts[0][1],/여섯 번째 가격 137,500원에 닿으면 사지 않고 모두 팝니다/);
  assert.equal(facts[1][1],'목표가 없음');
  assert.match(facts[2][1],/10거래일째부터 날마다 .*비용을 빼고 이익이면 더 들고.*40거래일째에는 모두 팝니다/);

  // The ladder of the entry day is the last one written, more than thirty day folders ago.
  const entry='2026-11-02';
  secret('live/'+entry+'/events.jsonl',JSON.stringify({type:'plan',book:'LIVE/r5',anchor:181100,
    r5:{...ladder,policy:'r7',weights:[14,3,3,3,3,1],targets:[]}})+'\n');
  for(let i=1;i<=36;i++) secret('live/'+new Date(Date.parse(entry)+i*86400000).toISOString().slice(0,10)+'/events.jsonl','');
  await save(live({policy:'r7',buyBlocks:['HOLD_ONLY'],position:{...position,stage:2,stopPrice:137500}}));
  const {view}=await load();
  assert.deepEqual([view.plan.rows.length,/보유분/.test(view.plan.title)],[5,true]);
  assert.match(view.tiles[0].note,/5회 중 2회/);
  assert.match(view.mode.text,/더 사지 않고/);
  assert.deepEqual(view.plan.rows.map(r=>r.state),['체결','체결','더 사지 않음','더 사지 않음','더 사지 않음']);
  assert.equal((await load(false)).run.status.policy,'r7');
});

// What the executor writes for shares bought under A1, with a first buy at 200,000 won: view() of tools/swing_live_a1.py.
const kept=(change={},from=3,money=700000)=>({p1:200000,gain:205,keeps:true,rebased:null,totalLoss:null,target:620000,
  places:[7,14,21,28,35,42,49,56].map((down,i)=>({stage:i+2,down,price:200000*(100-down)/100,...(i+2>=from && (i<5 || from>6)?{money}:{})})),...change});

test('A1 shows half at the first price and the fixed places below it',async t=>{
  const {save,load,plan}=await planFiles(t);
  plan();
  await save(live({policy:'a1'}));
  for(const local of [true,false]) {
    const {view}=await load(local), {rows,facts,heads}=view.plan;
    assert.match(view.mode.tag,/A1/);
    if(local) assert.deepEqual(view.warnings,[]);
    assert.deepEqual(rows.map(r=>[r.stage,r.drop,r.weight]),[[1,'기준','50%'],[2,'-7%','10%'],[3,'-14%','10%'],[4,'-21%','10%'],[5,'-28%','10%'],[6,'-35%','10%']]);
    assert.deepEqual(heads,['1차 대비','비중']);
    assert.match(facts[0].join(),/손절,없습니다/);
    assert.match(facts[1].join(),/\+205%/);
    assert.match(facts[2].join(),/보유 기한,없음/);
    assert.match(facts.find(f=>f[0]==='첫 매수')[1],/^첫 가격에 이틀 동안 사지 못하면 3일째 마감 무렵\(15:15부터\)/);
    assert.doesNotMatch(JSON.stringify(view),/여섯 번째 가격|undefined|NaN|null%/);
  }
  assert.match((await load()).view.limits[1].result,/^여기에 닿으면 새로 사지 않습니다\.$/);
  for(const [day,text] of [[2,/^2일째입니다\. 첫 가격에/],[3,/^3일째입니다\. 오늘 15:15까지 .*올라 있어도 삽니다/],[null,/^첫 가격에/]]) {
    await save(live({policy:'a1',position:null,firstBuy:{day}}));
    assert.match((await load()).view.plan.facts.find(f=>f[0]==='첫 매수')[1],text);
  }
  plan({status:'WAIT'});
  assert.match((await load()).view.plan.notes.join(),/새로 사지 않기로 했습니다/);
});

test('shares of A1 show their places and money, no stop, and no unexplained warning',async t=>{
  const {save,load,plan}=await planFiles(t), held=(a1,change={},more={})=>save(live({policy:'a1',position:{...position,avg:195000,a1,...change},
    openOrders:[{id:'x',side:'buy',stage:3,limit:172000,qty:4,filled:0,state:'open'}],...more}));
  plan();
  await held(kept());
  let {view}=await load();
  assert.deepEqual(view.warnings,[]);
  assert.equal(view.tiles.some(x=>x.tone==='warn'),false);
  assert.match(view.tiles[0].note,/6회 중 2회/);
  assert.deepEqual([view.tiles[1].value,view.tiles[1].note,view.tiles[1].tone],['최대 3,900,000원','손절 없음. 산 금액 전체입니다.','']);
  assert.deepEqual(view.plan.rows.map(r=>[r.stage,r.price,r.weight,r.state]),[[1,'200,000원','','체결'],[2,'186,000원','','체결'],[3,'172,000원','70만원','주문 중'],
    [4,'158,000원','70만원','주문 없음'],[5,'144,000원','70만원','주문 없음'],[6,'130,000원','70만원','주문 없음']]);
  assert.match(view.plan.facts[1][1],/620,000원/);
  assert.match(view.limits[1].result,/새로 사는 것만 멈추고, 가진 주식은 팔지 않습니다/);
  assert.match(view.reach.join(),/^3차 매수까지/);
  // The way approved now does not matter, and a reader without amounts sees none of it.
  await held(kept(),{},{policy:'r7'});
  assert.equal((await load()).view.plan.rows[2].weight,'70만원');
  const remote=JSON.stringify(await load(false));
  assert.doesNotMatch(remote,/700000|700,000|70만원|620000|620,000/);
  // The first day, a morning without a plan, and the deeper places once the six are bought.
  await held(kept({},2),{stage:1,day:1},{openOrders:[]});
  ({view}=await load());
  assert.deepEqual(view.plan.rows.map(r=>r.state),['체결',...Array(5).fill('다음 거래일부터')]);
  assert.deepEqual(view.reach,[]);
  await held(kept({},7),{stage:6},{openOrders:[]});
  assert.deepEqual((await load()).view.plan.rows.map(r=>r.stage),[1,2,3,4,5,6,7,8,9]);
});

// What the executor writes for shares bought under R10: view() of tools/swing_live_r10.py. Two places are bought, five are ahead.
const grown=(change={})=>({policy:'r10',p1:186000,gain:10,sales:[[10,3],[20,2],[30,1]],keeps:true,rebased:null,totalLoss:null,target:213000,
  places:[{stage:1,price:200000},{stage:2,price:186000},...[173000,161000,150000,139000,129000].map((price,i)=>({stage:i+3,price,money:800000,down:i+7}))],...change});

test('R10 tells its first price when the session has found it, and why it is there',async t=>{
  const {save,load,plan}=await planFiles(t);
  plan();
  await save(live({policy:'r10',position:null,firstBuy:{day:1}}));
  let {view}=await load();
  assert.match(view.mode.tag,/ · R10O1( |$)/);
  assert.deepEqual([view.plan.rows,view.plan.stamp,view.warnings],[[],'첫 가격은 08:51에 정해집니다.',[]]);
  assert.match(view.plan.facts.find(f=>f[0]==='첫 매수')[1],/^1일째입니다\. 첫 가격에 이틀 동안/);
  for(const [by,text] of [['THREE',/세 갈래가 겹치는/],['TWO',/두 갈래가 겹치는/],['AI',/겹치는 자리가 없어 AI의 첫 가격/],['NONE',/선을 계산하지 못해 AI의 첫 가격/]]) {
    await save(live({policy:'r10',position:null,firstBuy:{day:2,price:175000,by}}));
    ({view}=await load());
    assert.deepEqual(view.plan.rows.slice(0,3).map(r=>[r.stage,r.price,r.drop,r.weight]),[[1,'175,000원','기준','30%'],[2,'162,700원','-7%','9%'],[3,'151,300원','-13.5%','10%']]);
    assert.equal(view.plan.rows.length,7);
    assert.match(view.plan.stamp,text);
    assert.match(view.plan.facts.find(f=>f[0]==='R10O1')[1],/R10과 같고 첫 매수만 30%/);
    assert.doesNotMatch(JSON.stringify(view),/여섯 번째 가격|undefined|NaN|null%/);
  }
  assert.match((await load()).view.plan.facts.find(f=>f[0]==='첫 매수')[1],/^2일째입니다\. 첫 가격은 175,000원/);
  assert.match(view.plan.facts[1][1],/\+10%에 가진 것의 1\/3, \+20%에 가진 것의 1\/2, \+30%에 나머지 모두/);
});

test('a reader without amounts sees the same plan of R10 with and without shares',async t=>{
  const {save,load,plan,env}=await planFiles(t);
  plan();
  const seen=async()=>{
    const {view,run}=await load(false), [day]=await decisionDays(env,now,'010060',false);
    assert.doesNotMatch(JSON.stringify([view.plan,run.plan,day.plan]),/175000|175,000|undefined|NaN/);
    return JSON.stringify([view.plan,run.plan.today,day.plan]);
  };
  await save(live({policy:'r10',position:null,firstBuy:{day:2,price:175000,by:'TWO'}}));
  const without=await seen();
  assert.match(without,/첫 가격은 PC나 로그인한 휴대폰에서 확인하십시오/);
  await save(live({policy:'r10',position:{...position,avg:195000,a1:grown()}}));
  assert.equal(await seen(),without);
  await save(live({policy:'r10',position:null,firstBuy:{day:1}}));
  assert.equal(await seen(),without);
});

test('the name and the parts of R10 follow the stock and the rules of tools/swing_live_r10.py',()=>{
  const plan={state:'ok',stages:[]}, of=ticker=>planOf('r10',plan,{price:100000,by:'TWO'},ticker);
  assert.deepEqual([of('010060').a1.name,of('010060').stages.map(x=>x.weight)],['R10O1',[30,9,10,11,12,14,14]]);
  for(const ticker of ['005850',null]) assert.deepEqual([of(ticker).a1.name,of(ticker).stages.map(x=>x.weight)],['R10',[10,11,12,14,16,18,19]]);
  for(const ticker of ['010060','005850']) assert.equal(wayName('r10',ticker),of(ticker).a1.name);
  assert.equal(wayName('r7','010060'),'R7');
});

test('the AI page tells the first price of R10 once, and the owner that the first buy is done',async t=>{
  const {save,plan,env}=await planFiles(t);
  globals(t,{document:documentStub(),location:{hostname:'127.0.0.1',hash:''}});
  plan();
  const show=async(trusted=true)=>{
    const [day]=await decisionDays(env,now,'010060',trusted), ui=page();
    renderDecision({view:'agentic-decision',ticker:'010060',today,days:[day],paperDecision:{policy:'r5',results:{}}},ui);
    return ui.content.textContent;
  };
  const once=(text,part)=>assert.equal(text.split(part).length,2,part+' in '+text);
  await save(live({policy:'r10',position:null,firstBuy:{day:1}}));
  once(await show(),'첫 가격은 08:51에 정해집니다.');
  await save(live({policy:'r10',position:null,firstBuy:{day:1,price:175000,by:'TWO'}}));
  once(await show(),'두 갈래가 겹치는 자리입니다.');
  await save(live({policy:'r10',position:{...position,avg:195000,a1:grown()}}));
  const text=await show();
  once(text,'첫 매수는 끝났습니다. 다음에 살 자리는 현황에 있습니다.');
  assert.doesNotMatch(text,/08:51에/);
  assert.doesNotMatch(await show(false),/첫 매수는 끝났습니다/);
  // The shares that H1 never sells are not the first buy.
  const core={qty:5,price:210000,entry:today,rest:5600000}, a1={policy:'r10',first:null,p1:null,rebased:false,places:[]};
  await save(live({policy:'r10',way:'H1K20',core,position:{qty:5,avg:210000,stage:0,stopPrice:null,day:1,a1},firstBuy:{day:1,price:175000,by:'TWO'}}));
  const kept=await show();
  once(kept,'두 갈래가 겹치는 자리입니다.');
  assert.doesNotMatch(kept,/첫 매수는 끝났습니다/);
  await save(live({policy:'r10',way:'H1K20',core,turn:{qty:20,avg:195000,entry:'2026-12-20'},position:{qty:25,avg:198000,stage:2,stopPrice:null,day:4,a1:grown()}}));
  once(await show(),'첫 매수는 끝났습니다. 다음에 살 자리는 현황에 있습니다.');
});

test('shares of R10 show what was bought and the places of today',async t=>{
  const {save,load,plan}=await planFiles(t), held=(a1,more={})=>save(live({policy:'r10',position:{...position,avg:195000,a1},...more}));
  plan();
  await held(grown(),{openOrders:[{id:'x',side:'buy',stage:3,limit:173000,qty:4,filled:0,state:'open'}]});
  const {view}=await load();
  assert.deepEqual(view.warnings,[]);
  assert.match(view.tiles[0].note,/7회 중 2회/);
  assert.deepEqual(view.plan.rows.slice(0,4).map(r=>[r.stage,r.price,r.drop,r.weight,r.state]),[[1,'200,000원','','','체결'],[2,'186,000원','','','체결'],
    [3,'173,000원','-7%','80만원','주문 중'],[4,'161,000원','-8%','80만원','주문 없음']]);
  assert.match(view.plan.facts[1][1],/다음에 팔 가격은 213,000원/);
  assert.match(view.limits[1].result,/가진 주식은 팔지 않습니다/);
  assert.doesNotMatch(JSON.stringify(view),/undefined|NaN|A1/);
  assert.doesNotMatch(JSON.stringify(await load(false)),/800000|800,000|80만원|213000|213,000/);
  await held(grown({sales:'x'}));
  assert.match((await load()).view.plan.notes.join(),/확인하지 못했습니다/);
});

test('H1 has its own name and keeps the shares that are never sold apart from those of R10',async t=>{
  const {save,load,plan,put,secret,env,root}=await planFiles(t), core={qty:5,price:210000,entry:today,rest:5600000};
  plan();
  const h1=(change={})=>save(live({policy:'r10',way:'H1K20',position:null,firstBuy:{day:1,price:175000,by:'TWO'},...change}));
  const fact=view=>view.plan.facts.find(f=>f[0]==='기본 보유')?.[1], tile=(view,name)=>view.tiles.find(x=>x.label===name);
  // Approved, and nothing is bought yet.
  await h1({core:{qty:0,money:1400000,off:false,rest:5600000},openOrders:[{id:'x',side:'buy',stage:0,limit:190000,qty:7,filled:0,state:'accepted',core:true}]});
  let {view,run}=await load();
  assert.match(view.mode.tag,/ · H1K20( |$)/);
  assert.match(tile(view,'기본 보유').value+tile(view,'기본 보유').note,/아직 없음첫 거래일, 장 시작 10분 뒤에/);
  assert.match(fact(view),/장 시작 10분 뒤에.*아래의 비중과 돈, 익절은 기본 보유를 빼고 셉니다/);
  assert.match(view.orders[0].title,/^매수 기본 보유 · 190,000원/);
  assert.equal(view.plan.rows.length,7);
  await h1({core:{qty:0,money:1400000,off:true,rest:5600000}});
  assert.match(tile((await load()).view,'기본 보유').note,/상한가에 가까워/);
  // A place is skipped by its part of the money without the core: 30% of 560,000 is less than a share.
  await h1({capitalCap:700000,core:{qty:0,money:140000,off:false,rest:560000}});
  assert.match((await load()).view.plan.notes.join(),/한 주 값보다 적어 오늘은 사지 않습니다/);
  // Only the core is held: R10 still waits for its first buy.
  const a1={policy:'r10',p1:null,gain:null,sales:[],keeps:true,rebased:null,totalLoss:null,target:null,places:[]};
  await h1({core,position:{qty:5,avg:210000,stage:0,stopPrice:null,day:1,a1}});
  ({view,run}=await load());
  assert.deepEqual(view.warnings,[]);
  assert.equal(run.plan.held,undefined);
  assert.deepEqual([tile(view,'보유').value,tile(view,'기본 보유').value,tile(view,'나눠 산 주식').value],['5주','5주','없음']);
  assert.match(tile(view,'기본 보유').note,/산 가격 210,000원 · 프로그램이 팔지 않습니다/);
  assert.deepEqual(view.plan.rows.slice(0,2).map(r=>[r.price,r.state]),[['175,000원','주문 없음'],['162,700원','주문 없음']]);
  assert.match(view.limits[1].result,/가진 주식은 팔지 않습니다/);
  // Both sides.
  await h1({firstBuy:undefined,core,turn:{qty:20,avg:195000,entry:'2026-12-20'},position:{qty:25,avg:198000,stage:2,stopPrice:null,day:4,a1:grown()}});
  ({view,run}=await load());
  assert.deepEqual(view.warnings,[]);
  assert.deepEqual([tile(view,'보유').value,tile(view,'나눠 산 주식').value],['25주','20주']);
  assert.match(tile(view,'나눠 산 주식').note,/평균 195,000원 · 7회 중 2회 매수 · 다음에 팔 가격 213,000원/);
  assert.deepEqual(view.plan.rows.slice(1,3).map(r=>[r.stage,r.state]),[[2,'체결'],[3,'주문 없음']]);
  assert.doesNotMatch(JSON.stringify(view),/undefined|NaN|R10O1/);
  // A reader without amounts hears the name and the rule, but neither shares nor prices.
  const other=await load(false);
  assert.match(other.view.mode.tag,/H1K20/);
  assert.doesNotMatch(JSON.stringify([other.run,other.view]),/210000|210,000|195000|195,000|198,000|"core":\{|"turn"|5주|20주/);
  // After the approval was taken back: what is still sold and what is not.
  const both={core,turn:{qty:20,avg:195000,entry:'2026-12-20'},position:{qty:25,avg:198000,stage:2,stopPrice:null,day:4,a1:grown()},firstBuy:undefined};
  const {run:held}=(await h1(both),await load()), todo=change=>
    // After the close: in the session the status box already says that the shares are looked after.
    liveView({...held,status:{...held.status,...change},evidence:{...held.evidence,consent:{...held.evidence.consent,state:'ok',event:'INVALIDATED',reason:'REVOKED'}}},Date.parse(kst('16:00:00'))).todo.text;
  assert.match(todo({}),/나눠 산 주식은 규칙대로 팔고, 기본 보유는 그대로 들고 있습니다\.$/);
  assert.match(todo({turn:undefined}),/ 기본 보유는 팔지 않고 그대로 들고 있습니다\.$/);
  assert.match(todo({core:undefined,turn:undefined}),/가진 주식은 계속 관리하고 규칙대로 팝니다\.$/);
  // R10 approved again: the shares stay, the name changes.
  await save(live({policy:'r10',core,position:{qty:5,avg:210000,stage:0,stopPrice:null,day:9,a1}}));
  assert.match((await load()).view.mode.tag,/R10O1/);
  // A damaged record of the shares is unknown, never 0.
  await h1({core:{qty:'x'}});
  assert.equal(tile((await load()).view,'기본 보유').tone,'warn');
  // Before the first start only the approval knows the name.
  await save(live({policy:'r10',date:'2026-12-22',at:'2026-12-22T15:30:00+09:00'}));
  secret('live/approval-status.json',{version:1,ticker:'010060',event:'STANDING',at:kst('07:00:00'),standingAt:kst('07:00:00'),dailyAt:null,revokedAt:null,
    verifiedAt:kst('07:00:00'),policy:'r10',share:50,core:20});
});

test('a trade of R10 ends beside the shares that H1 never sells',()=>{
  const row=(date,side,qty,price,reason=null)=>({date,time:'09:10',side,stage:null,price,qty,cost:0,policy:'r10',reason});
  const fills=[row('2027-01-04','buy',5,200,'CORE'),row('2027-01-05','buy',10,100),row('2027-01-06','sell',10,120,'TARGET')];
  let [own,kept]=roundTrips(fills);
  assert.deepEqual([own.closed,own.net,own.average,kept.kept,kept.closed,kept.average],[true,19.999999999999996,null,true,false,200]);
  assert.equal(tripStats([own,kept]).count,1);
  // A sale by hand takes the shares of R10 first.
  [own,kept]=roundTrips([...fills.slice(0,2),row('2027-01-06','sell',12,120,'MANUAL')]);
  assert.deepEqual([own.rows.at(-1).qty,own.closed,kept.rows.at(-1).qty,kept.balances.at(-1)],[10,true,2,3]);
  assert.equal(roundTrips([...fills.slice(0,2),row('2027-01-06','sell',16,120,'MANUAL')]),null);
});

test('a morning without a plan, the total limit and a split of A1 shares are told in words',async t=>{
  const {save,load}=await planFiles(t), held=(a1,more={})=>save(live({policy:'a1',position:{...position,avg:195000,a1},...more}));
  await held(kept());
  let {view}=await load();
  assert.match(view.plan.notes.join(),/오늘은 AI 계획이 없습니다\. 이미 산 주식은 그래도 아래 가격에 더 삽니다/);
  assert.equal(view.plan.tone,'');
  await held(kept({totalLoss:'TODAY'}),{buyBlocks:['TOTAL_LOSS'],limits:{dayLoss:350000,totalLoss:700000,hit:'TOTAL'},pnl:{realized:0,unrealized:-710000,day:-10000,total:-710000}});
  ({view}=await load());
  assert.match(view.mode.text,/더는 새로 사지 않습니다\. 가진 주식은 팔지 않고 그대로 들고 있습니다/);
  assert.doesNotMatch(JSON.stringify(view),/모두 파는 주문/);
  assert.match(liveView((await load()).run,Date.now(),{tickers:['010060','005850'],left:[],complete:true,sum:-1,limit:700000,hit:false,keeps:true}).limits[1].result,
    /A1 공격형, R10, H1K20으로 산 주식은 그대로 두고, 나머지 주식은 모두 파는/);
  await held(kept({rebased:'BEFORE'}),{buyBlocks:['REBASED'],pnl:{realized:0,unrealized:null,day:null,total:null}});
  ({view}=await load());
  assert.match(view.warnings.join(),/더 사지도, 목표 가격에 팔지도 않습니다/);
  assert.match(view.mode.text,/증자나 분할이 있었던 주식을 다 팔 때까지 새로 사지 않습니다/);
  assert.match(view.plan.notes.join(),/아래 가격은 쓰지 않습니다/);
  // A damaged record is unknown and invents no place.
  await held(kept({places:'x'}));
  assert.match((await load()).view.plan.notes.join(),/확인하지 못했습니다/);
});

test('a plan that is absent, damaged, blocked or not in use is never shown as today\'s orders',async t=>{
  const {save,load,plan}=await planFiles(t);
  await save(live());
  let view=(await load()).view.plan;
  assert.equal(view.tone,'warn');
  assert.match(view.notes.join(),/계획이 없습니다.*새로 사지 않습니다/);
  for(const change of [{date:'2026-12-21'},{ticker:'005850'},{policy:'r4'},{levels:[1,2,3]},{levels:[5,4,6,7,8,9]},{weights:[50,50,50,1,1,1]},
    {stop:0},{hold:0},{priorClose:null},{status:'GO'},{completed:kst('11:00:00')}]) {
    plan(change);
    view=(await load()).view.plan;
    assert.equal(view.rows.length,0,JSON.stringify(change));
    assert.match(view.notes.join(),/읽을 수 없습니다/);
  }
  plan({status:'WAIT'});
  assert.match((await load()).view.plan.notes.join(),/새로 사지 않기로/);
  plan();
  await save(live({buyBlocks:['DECISION']}));
  assert.match((await load(false)).view.plan.notes.join(),/08:40 추가 확인.*새로 사지 않습니다/);
  await save(live({policy:'r4'}));
  assert.match((await load()).view.plan.notes.join(),/오늘 실전은 R4/);
});

test('the days list keeps today first, joins both answers of a day and never fills a gap',async t=>{
  const {plan,secret,env,root}=await planFiles(t);
  env.PRISM_OCI_BOARD_ROOT=join(root,'board');
  assert.deepEqual((await decisionDays(env,now)).map(d=>[d.date,d.plan.state,d.extra.state]),[[today,'missing','missing']]);
  assert.deepEqual((await decisionDays({},now)).map(d=>[d.date,d.plan.state,d.extra.state]),[[today,'missing','missing']]);
  plan({levels:[1,2,3]});
  secret('board/paper/sessions/2026-12-21/plan.json',{date:'2026-12-21',mode:'PAPER_ONLY',decisionEligible:false,completed:'2026-12-21T08:41:31+09:00',
    decisionModel:{model:'gpt-6-luna',effort:'max'},answer:{action:'WAIT',risk:'MEDIUM',rationale:'이유',warning:'주의'}});
  for(const name of ['2026-12-23','not-a-day']) secret('prism-r5/010060/'+name+'/plan.json',r5Plan());
  for(let i=1;i<=40;i++) secret('prism-r5/010060/2026-11-'+String(i%30+1).padStart(2,'0')+'/plan.json','{');
  const days=await decisionDays(env,now);
  assert.equal(days.length,30);
  assert.deepEqual(days.slice(0,2).map(d=>[d.date,d.plan.state,d.extra.state,d.extra.action]),[[today,'invalid','missing',undefined],['2026-12-21','missing','ok','WAIT']]);
  assert.ok(days.every((d,i)=>!i || d.date<days[i-1].date));
});

test('before the morning jobs start the page says so, and a late start is a fault again',async t=>{
  const {put,load,at}=await planFiles(t);
  const before='2026-12-21';
  put('live/'+before+'/status.json',{...live(),date:before,at:before+'T15:32:00+09:00'});
  put('feed/latest.json',feed({connected:false,at:before+'T15:45:00+09:00'},{receivedAt:null,tradeAt:before+'T15:30:00+09:00'}));
  at('08:42:00');
  let {view}=await load(false);
  assert.deepEqual([view.mode.label,view.quote.value,view.preflight.value],['시작 전','190,000원','점검 전']);
  assert.match(view.quote.note,/^12\/21 15:30 거래 .*새 시세는 08:45부터/);
  assert.match(view.plan.notes.join(),/08:20부터 08:50/);
  at('08:55:00');
  ({view}=await load(false));
  assert.deepEqual([view.mode.label,view.quote.value,view.preflight.value],['확인 안 됨','연결 끊김','확인 안 됨']);
  // A stop carried from the day before is not a normal wait.
  put('live/'+before+'/status.json',{...live({halt:{reason:'정지',at:before+'T15:00:00+09:00'},mode:'HALTED'}),date:before,at:before+'T15:32:00+09:00'});
  at('08:42:00');
  assert.equal((await load(false)).view.mode.label,'확인 안 됨');
});

test('a connected feed without a price is calm only before the opening',async t=>{
  const {put,load,at}=await planFiles(t);
  const wait=(clock,change={})=>put('feed/latest.json',feed({at:kst(clock),session:{date:today,open:'09:00',continuousEnd:'15:20',close:'15:30'},...change},
    {price:null,changePct:null,receivedAt:null,tradeAt:null}));
  const quote=async(clock,...rest)=>{ at(clock); wait(clock,...rest); return (await load(false)).view.quote; };
  const calm=await quote('08:55:00');
  assert.deepEqual([calm.value,calm.tone,calm.current],['개장 전','',false]);
  assert.match(calm.note,/09:00에 장이 열리면/);
  // Late opening, an outage, an old record and an open market.
  assert.equal((await quote('09:30:00',{session:{date:today,open:'10:00',continuousEnd:'15:20',close:'15:30'}})).value,'개장 전');
  assert.equal((await quote('08:55:00',{connected:false})).value,'연결 끊김');
  assert.equal((await quote('08:55:00',{at:kst('08:54:00')})).tone,'warn');
  assert.deepEqual([(await quote('09:01:00')).value,(await quote('09:01:00')).tone],['확인 안 됨','warn']);
});

test('a day without buying and without shares is told as such, and nothing else is hidden behind it',async t=>{
  const {put,load,at,plan}=await planFiles(t);
  const before='2026-12-21';
  const last=(change={})=>put('live/'+before+'/status.json',{...live(change),date:before,at:before+'T15:32:00+09:00'});
  const refused=(...ids)=>put('live/'+today+'/preflight.json',preflight({decision:'NO_GO',at:kst('08:50:00'),
    checks:preflight().checks.map(c=>ids.includes(c.id)?{...c,ok:false,reason:'이유'}:c)}));
  put('feed/latest.json',feed());
  plan(); last(); refused('events');
  for(const clock of ['08:52:00','10:30:15']) {
    at(clock);
    const {view}=await load();
    assert.deepEqual([view.mode.key,view.mode.label,view.preflight.value,view.preflight.tone],['WAITING','쉬는 날','새로 사지 않는 날',''],clock);
    assert.match(view.mode.text,/새로 사지 않기로 정한 날.*주문 프로그램도 쉽니다/);
    assert.equal(view.plan.buying,false);
    assert.match(view.plan.notes.join(),/아래 가격에 새로 사지 않습니다/);
    assert.doesNotMatch(view.mode.text+view.next.text+view.todo.text,/확인 안 됨|상태를 확인|주문합니다/);
  }
  // Another failed check is no planned rest and keeps its color.
  refused('events','disk');
  let {view}=await load();
  assert.deepEqual([view.mode.label,view.preflight.value,view.preflight.tone,view.todo.tone],['쉬는 중','실행 금지','bad','warn']);
  assert.match(view.mode.text,/통과하지 못해/);
  assert.equal(view.plan.buying,false);
  // Shares, a passed preflight or no preflight: a silent executor is still a fault.
  last({position:{qty:5,avg:190000,stage:1,stopPrice:null,day:1}});
  refused('events');
  assert.equal((await load()).view.mode.label,'확인 안 됨');
  last();
  put('live/'+today+'/preflight.json',preflight());
  assert.equal((await load()).view.mode.label,'확인 안 됨');
});

// The saved health answer carries the exchange calendar of the day.
const calendar=(day,trading,previous,next,{open=null,close=null,...more}={})=>({date:day,session:trading,calendarUnknown:false,
  observation:{calendar:{day,previous,next,open,close}},...more});

test('a closed day is calm, names the next morning and keeps the last numbers with their date',async t=>{
  const {put,load,env,root}=await planFiles(t);
  env.PRISM_SWING_HEALTH=join(root,'health');
  const clock=t.mock.method(Date,'now',()=>Date.parse('2026-12-25T11:00:00+09:00'));
  put('health/latest.json',calendar('2026-12-25',false,'2026-12-24','2026-12-28'));
  put('live/2026-12-24/status.json',{...live(),date:'2026-12-24',at:'2026-12-24T15:32:00+09:00'});
  put('feed/latest.json',feed({connected:false,at:'2026-12-24T15:45:00+09:00'},{receivedAt:null,tradeAt:'2026-12-24T15:30:00+09:00'}));
  let {run,view}=await load();
  assert.deepEqual(run.calendar,{day:'2026-12-25',trading:false,previous:'2026-12-24',next:'2026-12-28',open:null,close:null,nextOpen:null,noBuy:{}});
  assert.deepEqual([view.mode.key,view.mode.label,view.plan,view.preflight.value],['CLOSED','휴장',null,'휴장']);
  assert.match(view.mode.stamp,/12\/24 15:32 기록/);
  assert.deepEqual([view.quote.value,view.quote.tone],['190,000원','']);
  assert.match(view.quote.note,/^12\/24 15:30 거래/);
  assert.equal(view.next.when,'12/28(월) 08:20');
  assert.ok(view.tiles.some(x=>x.label==='12/24 손익'));
  assert.doesNotMatch(JSON.stringify(view),/끊김|확인 안 됨|오늘 손익/);
  // A trading day without any record is not covered by the calm closed day.
  put('health/latest.json',calendar('2026-12-25',false,'2026-12-25','2026-12-28'));
  ({view}=await load());
  assert.match(view.warnings.join(),/직전 거래일 12\/25\(금\)의 실행 기록이 없습니다/);
  // A stop stays a stop on a closed day.
  put('health/latest.json',calendar('2026-12-25',false,'2026-12-24','2026-12-28'));
  put('live/2026-12-24/status.json',{...live({mode:'HALTED',halt:{reason:'비상 정지',at:'2026-12-24T14:00:00+09:00'}}),date:'2026-12-24',at:'2026-12-24T15:32:00+09:00'});
  ({view}=await load());
  assert.deepEqual([view.mode.key,view.mode.label,view.todo.tone],['HALTED','정지','bad']);
  assert.match(view.next.text,/정지를 풀기 전에는 새로 사지 않습니다/);
  // An unconfirmed weekday is never called closed, and a Saturday needs no calendar.
  for(const bad of [calendar('2026-12-24',false,null,null),calendar('2026-12-25',false,null,null,{calendarUnknown:true}),calendar('2026-12-25',null,null,null),'{']) {
    put('health/latest.json',bad);
    ({run,view}=await load());
    assert.equal(run.calendar,null);
    assert.notEqual(view.mode.key,'CLOSED');
    assert.match(view.next.when,/^거래일이면 오늘 |^다음 거래일/);
  }
  clock.mock.mockImplementation(()=>Date.parse('2026-12-26T11:00:00+09:00'));
  put('live/2026-12-24/status.json',{...live(),date:'2026-12-24',at:'2026-12-24T15:32:00+09:00'});
  ({view}=await load());
  assert.deepEqual([view.mode.key,view.next.when],['CLOSED','다음 거래일 08:20']);
});

// The last record is one of an earlier day. Each step then looks at the page at another moment.
async function moments(t,last) {
  const {put,secret,env,root,load}=await planFiles(t), clock=t.mock.method(Date,'now');
  env.PRISM_SWING_HEALTH=join(root,'health');
  put('live/'+last+'/status.json',{...live(),date:last,at:last+'T15:32:00+09:00'});
  put('feed/latest.json',feed({connected:false,at:last+'T15:45:00+09:00'},{receivedAt:null,tradeAt:last+'T15:30:00+09:00'}));
  return {put,secret,health:(...args)=>put('health/latest.json',calendar(...args)),see:async(day,time,...rest)=>{
    clock.mock.mockImplementation(()=>Date.parse(day+'T'+time+':00+09:00'));
    return (await load(...rest)).view;
  }};
}

test('on a day that opens late nothing is missing before its time, and the days before name the real hours',async t=>{
  const day='2027-01-04', {health,see}=await moments(t,'2026-12-30');
  health('2027-01-03',false,'2026-12-30',day,{nextOpen:'10:00'});
  let view=await see('2027-01-03','11:00');
  assert.deepEqual(view.next,{when:'01/04(월) 08:20',text:'AI가 매수 가격을 정합니다. 09:51에 주문 프로그램이 시작하고 10:00에 장이 열리면 주문합니다.'});
  assert.match(view.preflight.note,/09:46에 점검/);
  health(day,true,'2026-12-30','2027-01-05',{open:'10:00',close:'15:30',nextOpen:'09:00'});
  for(const [time,when] of [['07:00','08:20'],['08:55','09:51'],['09:20','09:51'],['09:47','09:51'],['09:53','10:00']]) {
    view=await see(day,time);
    assert.deepEqual([view.mode.label,view.warnings,view.next.when],['시작 전',[],'오늘 '+when],time);
    assert.match(view.mode.text,/오늘 09:51에 주문 프로그램이 시작합니다/);
    // Prices and the check have three minutes from their own start on.
    if(time>'09:48') { assert.deepEqual([view.quote.value,view.preflight.value],['연결 끊김','확인 안 됨']); continue; }
    assert.deepEqual([view.quote.value,view.quote.tone,view.preflight.value,view.preflight.note],['190,000원','','점검 전','거래일에는 09:46에 점검합니다.'],time);
    assert.match(view.quote.note,/새 시세는 09:45부터/);
  }
  // After its own time a silent program is a fault as on any other day.
  assert.equal((await see(day,'09:55')).mode.label,'확인 안 됨');
  assert.match((await see(day,'16:00')).next.text,/08:51에 주문 프로그램이 시작하고 09:00에/);
  // Without the hour nobody promises one, and a usual day keeps its times.
  health('2027-01-03',false,'2026-12-30',day,{nextOpen:'25:00'});
  assert.match((await see('2027-01-03','11:00')).next.text,/08:51에 주문 프로그램이 시작하고 장이 열리면/);
  health('2027-01-05',true,day,'2027-01-06',{open:'09:00',close:'15:30',nextOpen:'09:00'});
  assert.deepEqual([(await see('2027-01-05','08:52')).mode.label,(await see('2027-01-05','08:55')).mode.label],['시작 전','확인 안 됨']);
});

test('a day chosen long before as one without new buys is named in time and never promised an order',async t=>{
  const {put,secret,health,see}=await moments(t,'2026-12-28'), keep={...events};
  t.after(()=>Object.assign(events,keep));
  // As the list stands, the last two sessions of 2026 are usual days.
  health('2026-12-28',true,'2026-12-24','2026-12-29',{open:'09:00',close:'15:30',nextOpen:'09:00'});
  assert.deepEqual(events.noBuyDates,{});
  assert.doesNotMatch((await see('2026-12-28','16:05')).next.text,/새로 사지 않습니다/);
  events.noBuyDates={'2026-12-29':'12월 결산 배당락일입니다. 더 긴 설명.','2026-12-30':'연말 마지막 거래일입니다. 더 긴 설명.'};
  const dividend='12월 결산 배당락일입니다. 장은 열리지만 새로 사지 않습니다.';
  assert.deepEqual((await see('2026-12-28','16:05')).next,{when:'12/29(화)',text:dividend});
  assert.deepEqual((await see('2026-12-28','16:05',false)).next.text,dividend);
  health('2026-12-29',true,'2026-12-28','2026-12-30',{open:'09:00',close:'15:30',nextOpen:'09:00'});
  secret('prism-r5/010060/2026-12-29/plan.json',r5Plan({date:'2026-12-29',completed:'2026-12-29T08:23:00+09:00'}));
  for(const time of ['07:00','08:30','08:52']) {
    const view=await see('2026-12-29',time);
    assert.deepEqual(view.next,{when:'오늘 09:00',text:dividend},time);
    if(time<'08:23') continue;
    assert.equal(view.plan.buying,false);
    assert.match(view.plan.notes.join(),/새로 사지 않기로 정한 날입니다. 아래 가격에 새로 사지 않습니다/);
  }
  assert.deepEqual((await see('2026-12-29','10:00')).next,{when:'오늘 15:30',text:'장이 끝납니다.'});
  assert.equal((await see('2026-12-29','16:05')).next.text,'연말 마지막 거래일입니다. 장은 열리지만 새로 사지 않습니다.');
  // A stop or an ended approval says more, and the day after such a day is a usual one.
  put('live/2026-12-29/status.json',{...live({mode:'HALTED',halt:{reason:'수량 불일치',at:'2026-12-29T10:00:00+09:00'}}),date:'2026-12-29',at:'2026-12-29T15:32:00+09:00'});
  assert.match((await see('2026-12-29','16:05')).next.text,/정지를 풀기 전에는/);
  health('2026-12-30',true,'2026-12-29','2027-01-04',{open:'09:00',close:'15:30',nextOpen:'10:00'});
  put('live/2026-12-30/status.json',{...live(),date:'2026-12-30',at:'2026-12-30T15:32:00+09:00'});
  assert.match((await see('2026-12-30','16:05')).next.text,/09:51에 주문 프로그램이 시작하고 10:00에 장이 열리면 주문합니다/);
});

test('the next step follows the fixed times of the day',async t=>{
  const {save,load,plan,put,env,root,at}=await planFiles(t);
  env.PRISM_SWING_HEALTH=join(root,'health');
  put('health/latest.json',calendar(today,true,'2026-12-21','2026-12-23'));
  plan();
  const order={side:'buy',stage:1,limit:169000,qty:3,filled:0,state:'accepted'};
  const next=async(time,openOrders=[])=>{
    at(time);
    await save(live({at:kst(time),openOrders}),preflight(),feed({at:kst(time)}));
    return (await load()).view.next;
  };
  assert.equal((await next('07:30:00')).when,'오늘 08:20');
  assert.equal((await next('08:30:00')).when,'오늘 08:51');
  const open=await next('08:55:00');
  assert.equal(open.when,'오늘 09:00');
  assert.match(open.text,/매수 주문을 냅니다/);
  assert.equal((await next('11:00:00',[order])).when,'오늘 15:20');
  assert.equal((await next('11:00:00')).when,'오늘 15:30');
  assert.equal((await next('15:25:00',[order])).when,'오늘 15:30');
  assert.equal((await next('16:00:00')).when,'12/23(수) 08:20');
  plan({status:'WAIT'});
  assert.doesNotMatch((await next('08:55:00')).text,/매수 주문/);
});

test('the distance to the next buy and to the stop needs a current price and known shares',async t=>{
  const {save,load,plan}=await planFiles(t);
  plan();
  await save(live(),preflight(),feed());
  assert.deepEqual((await load()).view.reach,['1차 매수까지 11.1% 남음']);
  await save(live({position:{...position,stopPrice:180500}}),preflight(),feed());
  assert.ok((await load()).view.reach.includes('손절까지 5.0% 남음'));
  await save(live(),preflight(),feed({connected:false}));
  assert.deepEqual((await load()).view.reach,[]);
  await save(live({position:{qty:'x'}}),preflight(),feed());
  assert.deepEqual((await load()).view.reach,[]);
  await save(live({buyBlocks:['DECISION']}),preflight(),feed());
  assert.deepEqual((await load()).view.reach,[]);
  // A stopped program sells nothing at the stop price either.
  await save(live({mode:'HALTED',halt:{reason:'수량 불일치',at:kst('10:00:00')},position:{...position,stopPrice:180500}}),preflight(),feed());
  assert.deepEqual((await load()).view.reach,[]);
});

test('a step whose money does not pay one share says so and is never the next buy',async t=>{
  const {save,load,plan}=await planFiles(t);
  plan();
  const seen=async change=>{
    await save(live({policy:'r7',capitalCap:4000000,position:{...position,stage:1,stopPrice:137500},...change}),preflight(),feed());
    const {view}=await load();
    return [view.plan.rows.map(r=>r.state),view.reach,view.plan.notes.filter(x=>/한 주 값/.test(x))];
  };
  const none='사지 않음', all=Array(5).fill(none);
  assert.deepEqual(await seen(),[['체결',...all.slice(1)],['손절까지 27.6% 남음'],['2차부터는 정한 돈이 한 주 값보다 적어 사지 않습니다.']]);
  assert.deepEqual(await seen({position:null,capitalCap:1000000}),[all,[],['정한 돈이 한 주 값보다 적어 오늘은 사지 않습니다.']]);
  const order={side:'buy',stage:2,limit:165200,qty:1,filled:0,state:'accepted'};
  for(const change of [{capitalCap:7000000},{capitalCap:null},{openOrders:[order]},{openOrders:null},{position:{qty:'x'}}]) {
    const [states,,notes]=await seen(change);
    assert.deepEqual([states.includes(none),notes],[false,[]],JSON.stringify(change));
  }
  assert.deepEqual(await seen({buyBlocks:['HOLD_ONLY']}).then(([states,,notes])=>[states[1],notes]),['더 사지 않음',[]]);
  assert.equal((await load(false)).view.plan?.notes.some(x=>/한 주 값/.test(x)),false);
});

test('nothing to do is said only when every check is known and good',async t=>{
  const {save,load,plan,secret,env,root}=await planFiles(t);
  plan();
  const approve=(event,reason='REVOKED')=>secret('live/approval-status.json',{version:1,ticker:'010060',event,...(event==='INVALIDATED'?{reason,revokedAt:kst('10:18:00')}:{}),
    at:kst(event==='INVALIDATED'?'10:18:00':'08:04:00'),standingAt:kst('08:01:00'),dailyAt:kst('08:04:00'),verifiedAt:kst('08:04:00')});
  const todo=async()=>(await load()).view.todo;
  await save(live());
  assert.equal((await todo()).tone,'warn');
  approve('PREPARED');
  assert.deepEqual(await todo(),{text:'지금 하실 일은 없습니다.',tone:''});
  const task='직접 내신 주문이 있으면 증권사 앱에서 취소하십시오.', lines=async()=>(await load()).view.warnings.filter(w=>w.includes(task)).length;
  await save(live({buyBlocks:['FOREIGN_ORDER']}));
  assert.deepEqual([await todo(),await lines()],[{text:task,tone:'warn'},0]);
  await save(live({buyBlocks:['DATE']}));
  assert.equal((await todo()).tone,'');
  for(const [s,p,f] of [[live({armed:false})],[live({lastReconcile:{at:null,ok:null}})],[live({unsold:true})],
    [live(),preflight({decision:'NO_GO'})],[live(),preflight(),feed({connected:false})],
    [live({limits:{dayLoss:350000,totalLoss:700000,hit:'DAY'}})],[live({at:kst('10:00:00')})]]) {
    await save(s,p,f);
    assert.equal((await todo()).tone,'warn',JSON.stringify([s.armed,s.lastReconcile,s.at]));
  }
  await save(live({mode:'HALTED',halt:{reason:'수량 불일치',at:kst('10:00:00')}}));
  assert.equal((await todo()).tone,'bad');
  await save(live());
  const again=' 다시 승인하시기 전에는 새로 사지 않습니다.';
  for(const [reason,text,tone] of [['REVOKED','승인을 해제하셨습니다.'+again,'warn'],['TOTAL_LOSS','누적 손실 한도에 닿아 승인이 풀렸습니다.'+again,'bad'],
    ['MISMATCH','승인이 풀렸습니다. PC에서 확인하십시오.','bad'],['A_NEW_ONE','승인이 풀렸습니다. PC에서 확인하십시오.','bad']]) {
    approve('INVALIDATED',reason);
    assert.deepEqual(await todo(),{text,tone});
  }
  await save(live({buyBlocks:['FOREIGN_ORDER']}));
  assert.match((await todo()).text,/승인이 풀렸습니다/);
  assert.equal(await lines(),1);
  // Another reader gets no private fact and no verdict built on one.
  assert.equal((await load(false)).view.todo,null);
});

test('without an approval no line promises an order, and a known reason is not told as a contradiction',async t=>{
  const {save,load,plan,secret,at}=await planFiles(t);
  plan();
  const approval=change=>secret('live/approval-status.json',{version:1,ticker:'010060',event:'PREPARED',at:kst('08:46:00'),standingAt:kst('08:01:00'),dailyAt:kst('08:46:00'),...change});
  const next=async()=>(await load()).view.next, held={position,buyBlocks:['NOT_ARMED']};
  approval({});
  await save(live(held));
  at('18:00:00');
  assert.match((await next()).text,/장이 열리면 주문합니다/);
  approval({event:'INVALIDATED',reason:'REVOKED',at:kst('10:18:00'),revokedAt:kst('10:18:00')});
  assert.deepEqual([(await next()).text,/08:20/.test((await next()).when)],['장이 열리는 날입니다. 다시 승인하시기 전에는 새로 사지 않습니다.',false]);
  // Between the sessions this line alone says what happens to the shares. During one the status box says it.
  assert.equal((await load()).view.todo.text,'승인을 해제하셨습니다. 다시 승인하시기 전에는 새로 사지 않습니다. 가진 주식은 계속 관리하고 규칙대로 팝니다.');
  at('10:30:15');
  await save(live({...held,armed:false}));
  const {view}=await load();
  assert.deepEqual([view.mode.text,view.warnings,view.next.text],['새로 사지 않습니다. 가진 주식은 계속 관리합니다.',[],'장이 끝납니다.']);
  assert.equal(view.todo.text,'승인을 해제하셨습니다. 다시 승인하시기 전에는 새로 사지 않습니다.');
  // The program knows that the morning check failed. Only a record that says nothing about it is odd.
  approval({});
  const refused=async buyBlocks=>{ await save(live({position,buyBlocks}),preflight({decision:'NO_GO'})); return (await load()).view; };
  // It then manages the shares without the approval of the day, and writes both codes although the approval is fine.
  for(const codes of [['PREFLIGHT'],['NOT_ARMED','PREFLIGHT'],['NOT_ARMED','PREFLIGHT','HOURS']]) {
    const {mode,warnings,todo}=await refused(codes);
    assert.deepEqual([mode.text,warnings,todo.text],['장전 점검을 통과하지 못해 오늘은 새로 사지 않습니다. 가진 주식은 계속 관리합니다.',[],'아래에 색으로 표시한 항목을 확인하십시오.']);
  }
  const day=await refused([]);
  assert.match(day.warnings.join(),/사전점검이 통과로 확인되지 않습니다/);
  assert.match(day.mode.text,/확인하지 못했습니다/);
});

test('an approval with other days without buying than this version has ended on every page',async t=>{
  const {approval,seen,secret,at}=await morning(t), days=events.noBuyDates;
  t.after(()=>{events.noBuyDates=days;});
  const approved=(dates,event='STANDING')=>{
    secret('live/standing-r7.json',{version:1,at:kst('08:12:00'),binding:'NEVER-EXPOSE',rules:{noBuyDates:dates,funding:'NEVER-EXPOSE'}});
    approval({policy:'r7',share:50,event,...(event==='PREPARED'?{at:kst('08:21:00'),dailyAt:kst('08:21:00')}:{})});
  };
  events.noBuyDates={};
  approved([]);
  assert.match((await seen()).text,/R7 · 계좌의 50% 상시 승인 기록/);
  at('18:00:00');
  for(const event of ['STANDING','PREPARED']) {
    approved(['2026-12-29','2026-12-30'],event);
    const {run,view,text}=await seen();
    assert.deepEqual([run.evidence.consent.event,run.evidence.consent.reason,run.next],['INVALIDATED','DAYS',undefined]);
    assert.equal(view.next.text,'장이 열리는 날입니다. 다시 승인하시기 전에는 새로 사지 않습니다.');
    assert.equal(view.todo.text,'새로 사지 않는 날이 바뀌어 승인이 끝났습니다. 다시 승인하시기 전에는 새로 사지 않습니다.');
    assert.match(text,/승인 무효 · 새로 사지 않는 날이 바뀜/);
    assert.doesNotMatch(JSON.stringify(run)+text,/NEVER-EXPOSE|2026-12-30/);
  }
  // A day that this version adds ends it as well. The same days, or an approval that cannot be read, change nothing.
  events.noBuyDates={'2026-12-30':'쉬는 날의 예입니다.','2026-12-29':'쉬는 날의 예입니다.'};
  assert.equal((await seen()).run.evidence.consent.event,'PREPARED');
  approved(['2026-12-29']);
  assert.equal((await seen()).run.evidence.consent.reason,'DAYS');
  secret('live/standing-r7.json','broken');
  assert.equal((await seen()).run.evidence.consent.event,'STANDING');
});

test('an order that stands on the plan is listed once, any other order keeps its own line',async t=>{
  const {renderStatus}=await import('../dashboard/swing/gui/watch-view.mjs');
  const {save,load,plan}=await planFiles(t);
  globals(t,{document:documentStub({hidden:true}),location:{hostname:'127.0.0.1',hash:''},fetch:async()=>{throw Error('offline');}});
  plan();
  const shown=async openOrders=>{
    await save(live({openOrders}));
    const {run}=await load(), ui=page();
    renderStatus({live:{run}},ui).disconnect();
    return ui.content.children[0].textContent;
  };
  const on={side:'buy',stage:1,limit:169000,qty:3,filled:0,state:'accepted'};
  const text=await shown([on]);
  assert.match(text,/주문 중 3주/);
  assert.doesNotMatch(text,/미체결 주문/);
  assert.match(await shown([on,{...on,stage:2,limit:150000}]),/계획표 밖의 미체결 주문 · 1건.*매수 2차 · 150,000원/);
  assert.match(await shown([on,{...on,side:'sell',stage:null,limit:200000}]),/계획표 밖의 미체결 주문 · 1건.*매도 · 200,000원/);
  assert.match(await shown([{...on,filled:null}]),/계획표 밖의 미체결 주문 · 1건/);
  assert.match(await shown('x'),/주문 기록을 읽을 수 없어/);
});

// Yesterday ended under R5 and the user approves another policy before the executor starts.
async function morning(t) {
  const files=await planFiles(t), before='2026-12-21';
  files.put('live/'+before+'/status.json',{...live(),date:before,at:before+'T15:32:00+09:00'});
  files.put('feed/latest.json',feed({connected:false,at:before+'T15:45:00+09:00'},{receivedAt:null,tradeAt:before+'T15:30:00+09:00'}));
  files.plan({completed:kst('08:21:00')});
  files.at('08:30:00');
  const approval=(change={})=>files.secret('live/approval-status.json',{version:1,ticker:'010060',event:'STANDING',at:kst('08:12:00'),
    standingAt:kst('08:12:00'),dailyAt:before+'T08:46:00+09:00',revokedAt:null,verifiedAt:kst('08:12:00'),...change});
  const {executionLabel,renderStatus}=await import('../dashboard/swing/gui/watch-view.mjs');
  globals(t,{document:documentStub({hidden:true}),location:{hostname:'127.0.0.1',hash:''},fetch:async()=>{throw Error('offline');}});
  const seen=async()=>{
    const {run,view}=await files.load(), ui=page();
    renderStatus({live:{run}},ui).disconnect();
    return {run,view,label:executionLabel('010060',run),text:ui.content.textContent,days:await decisionDays(files.env,Date.now())};
  };
  return {...files,approval,seen};
}

test('an approval of R7 shows on every page before the executor starts',async t=>{
  const {approval,seen,load,secret}=await morning(t);
  approval({policy:'r7'});
  secret('prism-r5/010060/2026-12-21/plan.json',r5Plan({date:'2026-12-21',completed:'2026-12-21T08:23:00+09:00'}));
  const {run,view,label,text,days}=await seen();
  assert.deepEqual([run.next,run.plan.policy,run.status.policy],['r7',null,'r5']);
  assert.equal(view.mode.tag,'실제 돈 · R7');
  assert.equal(view.mode.text,'승인된 방식은 R7입니다. 거래일에는 08:51에 주문 프로그램이 시작합니다.');
  assert.deepEqual(view.plan.rows.map(r=>r.weight),['14%','3%','3%','3%','3%']);
  assert.match(view.plan.facts[0][1],/여섯 번째 가격 137,500원에 닿으면 사지 않고 모두 팝니다/);
  assert.equal(label,'실전 R7 · 시작 전');
  assert.match(text,/R7 상시 승인 기록 · 당일 금액 미확정/);
  // Only the morning of today follows the approval.
  assert.deepEqual(days.map(d=>[d.date,d.plan.stages.length]),[[today,5],['2026-12-21',6]]);
  assert.equal((await load(false)).view.mode.tag,'실제 돈 · R7');
  approval({policy:'r7',event:'PREPARED',at:kst('08:21:00'),dailyAt:kst('08:21:00')});
  assert.match((await seen()).text,/R7 상시 승인 기록 · 당일 금액 확정/);
  approval({policy:'r7',event:'DAILY',at:kst('08:21:00'),dailyAt:kst('08:21:00')});
  assert.match((await seen()).text,/R7 당일 승인 기록/);
  approval({policy:'r4'});
  assert.match((await seen()).view.plan.notes.join(),/오늘 실전은 R4/);
});

test('an approval for a part of the account says which part, a damaged part is left out',async t=>{
  const {approval,seen,put,at}=await morning(t);
  approval({policy:'r5',share:50});
  let page=await seen();
  assert.equal(page.run.evidence.consent.share,50);
  assert.match(page.text,/R5 · 계좌의 50% 상시 승인 기록 · 당일 금액 미확정/);
  assert.equal(page.view.mode.tag,'실제 돈 · R5 50%');
  assert.equal(page.view.mode.text,'승인된 방식은 R5(계좌의 50%)입니다. 거래일에는 08:51에 주문 프로그램이 시작합니다.');
  assert.match(page.view.plan.stamp,/ · 모두 사면 쓰기로 정한 돈\(계좌의 50%\)의 \d+%$/);
  approval({policy:'r7',share:75,event:'PREPARED',at:kst('08:21:00'),dailyAt:kst('08:21:00')});
  assert.match((await seen()).text,/R7 · 계좌의 75% 상시 승인 기록 · 당일 금액 확정/);
  for(const share of [undefined,null,0,5,50.5,96,100,'50',true,{}]) {
    approval({policy:'r5',share});
    page=await seen();
    assert.equal(page.run.evidence.consent.share,null);
    assert.match(page.text,/R5 상시 승인 기록 · 당일 금액 미확정/);
    assert.match(page.view.plan.stamp,/ · 모두 사면 평가금의 \d+%$/);
    assert.equal(page.view.mode.tag,'실제 돈 · R5');
    assert.doesNotMatch(page.text,/계좌의/);
  }
  approval({policy:'r5',share:50,event:'INVALIDATED',reason:'REVOKED',at:kst('08:20:00'),revokedAt:kst('08:20:00')});
  assert.doesNotMatch((await seen()).text,/계좌의/);
  // The session of today keeps its own amount. An approval given after the close belongs to the next one.
  const day=status=>put('live/'+today+'/status.json',{...live(),policy:'r7',...status});
  at('15:50:00');
  day({at:kst('15:32:00')});
  approval({policy:'r7',share:75,event:'PREPARED',at:kst('08:46:00'),dailyAt:kst('08:46:00')});
  assert.equal((await seen()).view.mode.tag,'실제 돈 · R7 75%');
  approval({policy:'r7',share:50,at:kst('15:48:00'),standingAt:kst('15:48:00'),dailyAt:kst('08:46:00'),verifiedAt:kst('15:48:00')});
  page=await seen();
  assert.equal(page.view.mode.tag,'실제 돈 · R7');
  assert.match(page.text,/R7 · 계좌의 50% 상시 승인 기록/);
  approval({policy:'r5',share:50,at:kst('15:48:00'),standingAt:kst('15:48:00'),dailyAt:kst('08:46:00'),verifiedAt:kst('15:48:00')});
  assert.equal((await seen()).view.mode.tag,'실제 돈 · R7');
});

test('an approval without a known policy, a withdrawn one and a record of today change nothing',async t=>{
  const {approval,seen,save}=await morning(t);
  const old=({run,view,label,days})=>{
    assert.equal('next' in run,false);
    assert.deepEqual([view.mode.tag,label,view.plan.rows.length,days[0].plan.stages.length],['실제 돈 · R5','실전 R5 · 시작 전',6,6]);
    assert.equal(view.mode.text,'거래일에는 08:51에 주문 프로그램이 시작합니다.');
  };
  for(const change of [{},{policy:null},{policy:'r9'},{policy:'one-share-test'}]) {
    approval(change);
    const page=await seen();
    old(page);
    assert.equal(page.run.evidence.consent.state,'ok');
    assert.match(page.text,/운영 기록과 승인\s*상시 승인 기록 · 당일 금액 미확정/);
  }
  approval({policy:'r7',event:'INVALIDATED',reason:'REVOKED',at:kst('08:20:00'),revokedAt:kst('08:20:00')});
  old(await seen());
  approval({policy:'r7'});
  await save(live({at:kst('08:30:00')}));
  const {run,view,label,days}=await seen();
  assert.equal('next' in run,false);
  assert.deepEqual([run.plan.policy,view.mode.tag,view.plan.rows.length,days[0].plan.stages.length],['r5','실제 돈 · R5',6,6]);
  assert.doesNotMatch(label,/R7/);
});

test('a sale in the closing auction explains its low price, and a sale is not told as holding on',async t=>{
  const {renderStatus}=await import('../dashboard/swing/gui/watch-view.mjs');
  const {save,load,at}=await planFiles(t);
  globals(t,{document:documentStub({hidden:true}),location:{hostname:'127.0.0.1',hash:''},fetch:async()=>{throw Error('offline');}});
  const sell={side:'sell',stage:null,limit:132700,qty:20,filled:0,state:'accepted'}, buy={...sell,side:'buy',stage:1};
  const shown=async(clock,session)=>{
    at(clock);
    await save(live({policy:'r7',at:kst(clock),position,buyBlocks:['HOLD_ONLY','SELLING'],openOrders:[sell,buy]}),preflight(),feed({at:kst(clock),...(session?{session}:{})}));
    const {run,view}=await load(), ui=page();
    renderStatus({live:{run}},ui).disconnect();
    return {view,text:ui.content.textContent};
  };
  const early=await shown('15:19:59');
  assert.ok(early.view.orders.every(o=>!o.note));
  assert.doesNotMatch(early.text,/마감 동시호가 주문입니다/);
  assert.match(early.view.mode.text,/파는 중/);
  assert.doesNotMatch(early.view.mode.text,/더 들고 갈지/);
  const late=await shown('15:20:00');
  assert.equal(late.view.orders[0].note,'마감 동시호가 주문입니다. 적힌 가격은 이보다 싸게는 팔지 않는다는 뜻이고, 실제로는 15:30에 정해지는 한 가격에 팔립니다.');
  assert.equal(late.view.orders[1].note,undefined);
  assert.match(late.text,/마감 동시호가 주문입니다/);
  assert.equal((await shown('15:30:00')).view.orders[0].note,undefined);
  // A day with other hours uses its own.
  const session={date:today,open:'10:00',continuousEnd:'16:20',close:'16:30'};
  assert.equal((await shown('15:25:00',session)).view.orders[0].note,undefined);
  assert.match((await shown('16:21:00',session)).view.orders[0].note,/16:30에 정해지는/);
});

test('without a trade yet the profit waits, and only then',async t=>{
  const {save,load,at}=await planFiles(t);
  const session={date:today,open:'09:00',continuousEnd:'15:20',close:'15:30'}, none={price:null,changePct:null,receivedAt:null,tradeAt:null};
  const call={bid1:189900,ask1:190000,bidQty1:5,askQty1:5,receivedAt:kst('15:19:58'),tradeAt:kst('15:19:58')};
  const shown=async(clock,quote,{change={},held=position,pnl={realized:0,unrealized:null,day:null,total:null}}={})=>{
    at(clock);
    await save(live({at:kst(clock),position:held,pnl,lastReconcile:{ok:true,at:kst(clock)}}),preflight(),feed({session,at:kst(clock),...change},{bookAt:kst(clock),...quote}));
    const {view}=await load(), tile=name=>view.tiles.find(x=>x.label===name);
    return {notes:view.notes.join(),today:tile('오늘 손익'),total:tile('누적 손익'),limits:view.limits,warnings:view.warnings.join()};
  };
  for(const [clock,quote,why] of [['08:55:00',none,/장이 열리기 전이라 09:00까지 평가손익을 계산하지 않습니다\./],['15:24:00',call,/마감 동시호가에는 체결이 없어 15:30까지/]]) {
    const {notes,today,total,limits,warnings}=await shown(clock,quote);
    assert.match(notes,why);
    assert.deepEqual([today.value,today.tone,total.value,total.tone,total.note],['계산 전','','계산 전','','실현 0원']);
    assert.deepEqual(limits.map(x=>[x.value,x.tone,x.ratio,x.text]),[['계산 전','wait',null,'한도 350,000원 ·'],['계산 전','wait',null,'한도 700,000원 ·']]);
    assert.doesNotMatch(warnings,/평가손익/);
    // Numbers that are there stay, and a limit that cannot be read is still named.
    const known=await shown(clock,quote,{pnl:{realized:-1000,unrealized:null,day:-1000,total:null}});
    assert.deepEqual([known.today.value,known.today.tone,known.total.value,known.total.note],['-1,000원','loss','계산 전','실현 -1,000원']);
    assert.deepEqual(known.limits.map(x=>x.tone),['','wait']);
  }
  // A broken line before the opening, the open market, and an account without shares keep the plain "unknown".
  for(const [clock,quote,more] of [['08:55:00',none,{change:{connected:false}}],['10:00:00',none],['08:55:00',none,{held:null}]]) {
    const {notes,today,total,limits}=await shown(clock,quote,more);
    assert.doesNotMatch(notes,/계산하지 않습니다/);
    assert.deepEqual([today.value,today.tone,total.value,total.tone],['확인 안 됨','warn','확인 안 됨','warn']);
    assert.ok(limits.every(x=>x.tone==='warn' && x.value==='남은 금액 확인 안 됨'));
  }
});

test('a normal closing auction is no alarm for shares in hand, a silent feed stays one',async t=>{
  const {save,load,at}=await planFiles(t);
  const session={date:today,open:'09:00',continuousEnd:'15:20',close:'15:30'};
  const calm=/마감 동시호가에는 체결이 없어 15:30까지 평가손익을 계산하지 않습니다\./, alarm=/현재 시세를 확인할 수 없어/;
  const shown=async(clock,{held=position,change={},quote={}}={})=>{
    at(clock);
    await save(live({policy:'r7',at:kst(clock),position:held,lastReconcile:{ok:true,at:kst(clock)}}),preflight(),
      feed({session,at:kst(clock),...change},{bid1:189900,ask1:190000,bidQty1:5,askQty1:5,bookAt:kst(clock),receivedAt:kst('15:19:58'),tradeAt:kst('15:19:58'),...quote}));
    const {view}=await load();
    return {value:view.quote.value,notes:view.notes.join(),warnings:view.warnings.join()};
  };
  const usual=await shown('15:24:00');
  assert.equal(usual.value,'마감 동시호가');
  assert.match(usual.notes,calm);
  assert.doesNotMatch(usual.warnings,alarm);
  const flat=await shown('15:24:00',{held:null});
  assert.doesNotMatch(flat.notes+flat.warnings,/평가손익/);
  // The same minutes without an order book, without a connection or in a halt, and a stale price at noon.
  for(const [clock,more] of [['15:24:00',{quote:{bookAt:kst('15:22:00')}}],['15:24:00',{change:{connected:false}}],['15:24:00',{quote:{halted:true}}],
    ['12:00:00',{quote:{receivedAt:kst('11:50:00'),tradeAt:kst('11:50:00')}}]]) {
    const odd=await shown(clock,more);
    assert.match(odd.warnings,alarm);
    assert.doesNotMatch(odd.notes,calm);
  }
});
