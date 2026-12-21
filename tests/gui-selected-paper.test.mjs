import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {paperState,changePaper} from '../server/handlers/selected-paper.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {calculate} from '../tools/selected_paper.mjs';
import {forward} from '../tools/oci_r4.mjs';

test('the R4 book uses the existing policy and matches the original engine',()=>{
  const rows=[{date:'2026-12-21',priorCompleteClose:200000,sessionStartMinute:540,continuousLast:919,
    ids:['PRICE'],signals:[],bars:[{minute:540,open:185000,low:179000,high:185000,close:184000,volume:20}],
    answer:{action:'WAIT',risk:'LOW',entryFactor:1,spacingFactor:1,weights:[35,25,10,10,10,10,0],
      targetFactors:[1,1,1],rationale:'fixture',warning:'risk',evidence_ids:['PRICE'],links:[]}}];
  const original=forward(rows), result=calculate('r4',rows);
  for(const key of ['cash','shares','equity','fills'])assert.deepEqual(result[key],original[key]);
  assert.equal(result.shares,5);
  assert.throws(()=>calculate('undefined',rows));
});
test('paper endpoint projects the last valid ledger separately from a failed update',async t=>{
  const root=await mkdtemp(join(tmpdir(),'selected-paper-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const ticker='005930', dir=join(root,ticker,'forward');
  await mkdir(dir,{recursive:true});
  const record={ticker,policy:'r4',mode:'PAPER_ONLY',decisionEligible:false,updated:'2025-01-02T03:00:00Z',revision:1};
  const put=(name,data)=>writeFile(join(dir,name+'.json'),JSON.stringify({...record,...data}));
  await put('selection',{});
  await put('r4-status',{status:'MISSING',reason:'NO_PLAN',automatic:true});
  const book={shares:1,cash:2000,equity:3000,mark:1000,net:1,fills:[],gaps:0,missingHours:0,
    startedOn:'2025-01-01',date:'2025-01-02',asOf:'2025-01-02T02:00:00Z',secret:'redacted'};
  await put('r4',book);
  const state=await paperState(root,ticker);
  assert.equal(state.items[0].status,'MISSING');
  assert.equal(state.items[0].book.equity,3000);
  assert.doesNotMatch(JSON.stringify(state),/redacted/);
  await put('r4',{...book,equity:123});
  assert.equal((await paperState(root,ticker)).items[0].book,undefined);
  await assert.rejects(changePaper(root,'invalid',{ticker,policy:'r3',action:'prepare',revision:1}),/INVALID_PAPER/);
  await assert.rejects(changePaper(root,'invalid',{ticker,policy:'r3',action:'select',revision:0}),/INVALID_PAPER/);
  assert.equal(await paperState(root,'../'),null);
  await put('selection',{decisionEligible:true});
  assert.equal(await paperState(root,ticker),null);
});
test('no forwarded or cross-origin write and no model preparation route',async t=>{
  const server=createLocalDashboardServer().listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  for (const headers of [{origin:'http://example.com'},{origin,'x-forwarded-for':'127.0.0.1'}]) {
    const r=await fetch(origin+'/api/gui/v1/paper-policy',{method:'POST',headers:{
      'content-type':'application/json','sec-fetch-site':'same-origin','x-prism-policy':'inquiry-only',...headers},
      body:JSON.stringify({ticker:'005930',policy:'r4',action:'prepare',revision:1})});
    assert.equal(r.status,403);
  }
});

test('scheduled decisions survive a missing live account and reject stale or mismatched evidence',async t=>{
  const {paperDecision}=await import('../server/handlers/selected-paper.mjs');
  const {createHash}=await import('node:crypto');
  const root=await mkdtemp(join(tmpdir(),'agentic-schedule-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const ticker='005850',dir=join(root,ticker,'forward'),day='2026-01-05';
  const turn=join(dir,'morning',day);
  await mkdir(turn,{recursive:true});
  const common={mode:'PAPER_ONLY',decisionEligible:false,ticker,policy:'r4',revision:1};
  const updated=day+'T08:52:00+09:00';
  const save=(p,x)=>writeFile(join(dir,p+'.json'),JSON.stringify(x));
  await save('selection',{...common,updated});
  await save('scheduled',{...common,updated,status:'MISSING',reason:'NO_PLAN',automatic:true});
  const answer={action:'WAIT',risk:'LOW',rationale:'보류합니다.',warning:'주의합니다.',evidence_ids:['PRICE'],links:[]};
  const reply={answer,web:false,web_searches:0,thread:'private',start:day+'T08:00:00+09:00',end:day+'T08:04:10.000001+09:00'};
  await save('morning/'+day+'/answer',reply);
  const plan={...common,date:day,ids:['PRICE'],answer,priorClose:51000,completed:day+'T08:04:11+09:00',
    source:createHash('sha256').update(JSON.stringify(reply)).digest('hex')};
  await save('morning/'+day+'/plan',plan);
  const state=await paperDecision(root,ticker);
  assert.equal(state.history[0].action,'WAIT');
  assert.equal(state.scheduled.status,'MISSING');
  assert.equal(state.book,null);
  assert.doesNotMatch(JSON.stringify(state),/private|thread/);
  for(const change of [{ticker:'005930'},{decisionEligible:true},{source:'bad'},
    {completed:day+'T08:04:10.000000+09:00'},{completed:day+'T08:50:00+09:00'}]){
    await save('morning/'+day+'/plan',{...plan,...change});
    const item=(await paperDecision(root,ticker)).history[0];
    assert.equal(item.status,'UNKNOWN');
    assert.equal(item.action,undefined);
  }
  await save('scheduled',{...common,updated,status:'PREOPEN',automatic:true,revision:2});
  assert.equal((await paperDecision(root,ticker)).scheduled,null);
  assert.equal(await paperDecision(root,'../'),null);
});
