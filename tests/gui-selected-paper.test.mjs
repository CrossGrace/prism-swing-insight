import './linked-paper.test.mjs';
import './paper-history.test.mjs';
import './gui-selected-history.test.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,mkdir,readFile,symlink,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPrismLocalStore,closePrismLocalStores} from '../tools/prism_local_store.mjs';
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

test('Agentic Decision inherits a shared preference until pinned per symbol by local controls',async t=>{
  const root=await mkdtemp(join(tmpdir(),'decision-model-'));
  const previous=Object.fromEntries(['PRISM_STORAGE_ROOT','PRISM_WATCH_ROOT','PRISM_PAPER_PYTHON',
    'PRISM_OCI_BOARD_ROOT','PRISM_MI_PORT'].map(key=>[key,process.env[key]]));
  t.after(async ()=>{
    for (const [k,v] of Object.entries(previous)) {
      if (v==null) delete process.env[k]; else process.env[k]=v;
    }
    await rm(root,{recursive:true,force:true});
  });
  delete process.env.PRISM_OCI_BOARD_ROOT;
  delete process.env.PRISM_MI_PORT;
  Object.assign(process.env,{PRISM_STORAGE_ROOT:root,PRISM_WATCH_ROOT:root,PRISM_PAPER_PYTHON:'/usr/bin/python3'});
  await createPrismLocalStore({root}).localRead(()=>[]);
  closePrismLocalStores();
  await writeFile(join(root,'symbols.json'),JSON.stringify({'005850':'에스엘','005930':'삼성전자'}));
  const server=createLocalDashboardServer().listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const snapshot=async ticker=>(await (await fetch(origin+'/api/gui/v1/snapshot?view=agentic-decision&ticker='+ticker)).json()).decisionModel;
  const save=(body,headers={})=>fetch(origin+'/api/gui/v1/decision-model',{method:'POST',headers:{origin,
    'content-type':'application/json','sec-fetch-site':'same-origin','x-prism-policy':'inquiry-only',...headers},
    body:JSON.stringify(body)});
  const {model,effort,revision,editable,inherited,ticker}=await snapshot('005850');
  assert.deepEqual({model,effort,revision,editable,inherited,ticker},
    {model:'gpt-6.3-astra',effort:'low',revision:0,editable:true,inherited:true,ticker:'005850'});
  const shared=join(root,'decision-model.json');
  const common={model,effort,revision:4};
  await writeFile(shared,JSON.stringify(common));
  assert.equal((await snapshot('005930')).revision,4);
  const luna={ticker:'010060',model:'gpt-6-luna',effort:'max',revision:4};
  for (const headers of [{origin:'http://example.org'},{'cf-connecting-ip':'127.0.0.1'},{'sec-fetch-site':'cross-site'}])
    assert.equal((await save(luna,headers)).status,403);
  for (const change of [{model:'other'},{effort:'bad'},{revision:-1},{revision:false},{action:'prepare'},
      {ticker:undefined},{ticker:10060},{ticker:'000000'},{ticker:'../010060'},{ticker:['010060']}])
    assert.equal((await save({...luna,...change})).status,409);
  const replies=await Promise.all([save(luna),save(luna)]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  assert.deepEqual(await replies.find(r=>r.ok).json(),{...luna,revision:5,inherited:false});
  assert.equal((await snapshot('010060')).model,luna.model);
  assert.equal((await snapshot('005930')).model,model);
  assert.equal((await save(luna)).status,409);
  const astra={ticker:'005930',...common};
  assert.deepEqual(await (await save(astra)).json(),{...astra,revision:5,inherited:false});
  assert.equal((await snapshot('005930')).inherited,false);
  assert.deepEqual(JSON.parse(await readFile(shared,'utf8')),common);
  await writeFile(shared,JSON.stringify({model:luna.model,effort:'high',revision:5}));
  assert.equal((await snapshot('005850')).effort,'high');
  assert.equal((await snapshot('005930')).effort,'low');
  assert.equal((await snapshot('010060')).effort,'max');
  assert.equal((await save({...astra,ticker:'005850'})).status,409);
  await symlink(shared,join(root,'decision-model-005850.json'));
  assert.deepEqual(await snapshot('005850'),{state:'unavailable'});
  assert.equal((await save({...luna,ticker:'005850',revision:5})).status,409);
  delete process.env.PRISM_PAPER_PYTHON;
  assert.equal((await snapshot('005930')).editable,false);
  assert.equal((await save({...astra,revision:5})).status,403);
  await writeFile(join(root,'decision-model-005930.json'),JSON.stringify({...common,model:'bogus'}));
  assert.deepEqual(await snapshot('005930'),{state:'unavailable'});
  assert.equal((await snapshot('010060')).model,luna.model);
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

test('Samsung S1 applies marked sizing, price-only opinion, rebound and 3/5/7 exits',()=>{
  const row={date:'2026-12-22',priorCompleteClose:200000,sessionStartMinute:540,continuousLast:919,
    ids:['PRICE'],signals:[],bars:[],answer:{action:'WAIT',risk:'LOW',entryFactor:1,spacingFactor:1,
      weights:[35,25,10,10,10,10,0],targetFactors:[1,1,1],rationale:'fixture',warning:'risk',evidence_ids:['PRICE'],links:[]}};
  const bar=(minute,low,high=190000)=>({minute,open:190000,low,high,close:190000,volume:10});
  const s1=()=>calculate('s1',[row],'005930');
  row.bars=[bar(540,185500),bar(541,190000,201000)];
  const result=s1();
  assert.equal(result.closed,1);
  assert.deepEqual(result.fills.map(f=>[f.price,f.qty]),[[186000,5],[191600,2],[195300,2],[199100,1]]);
  assert.equal(calculate('r4',[row]).fills.length,0);
  for(const ticker of [undefined,'010060','005850'])assert.throws(()=>calculate('s1',[row],ticker),/INVALID_S1/);
  row.answer.entryFactor=1.1;
  assert.equal(s1().fills.length,0);
  row.answer.entryFactor=1;
  row.bars=[bar(599,189000),bar(600,187000),bar(601,187000)];
  row.signals=[{status:'OK',at:600,close:190000,methods:{pattern:[7],rebound:[5]}}];
  assert.equal(s1().fills.length,0);
  row.signals[0].methods.rebound=[7];
  assert.deepEqual(s1().fills.map(x=>[x.minute,x.price]),[[601,188000]]);
  row.answer.action='AVOID';
  assert.equal(s1().fills.length,0);
  row.answer.action='ALLOW';
  row.answer.weights[0]--;
  assert.deepEqual(s1().invalidDates,[row.date]);
  assert.equal(s1().fills.length,0);
  row.ids.push('FRED');
  assert.throws(s1,/INVALID_S1/);
});

test('only Samsung exposes S1 for selection and paper decisions',async t=>{
  const {paperDecision}=await import('../server/handlers/selected-paper.mjs');
  const root=await mkdtemp(join(tmpdir(),'s1-paper-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const ticker of ['005930','005850','010060']){
    const dir=join(root,ticker,'forward');
    await mkdir(dir,{recursive:true});
    const put=policy=>writeFile(join(dir,'selection.json'),JSON.stringify({ticker,policy,
      mode:'PAPER_ONLY',decisionEligible:false,updated:'2025-01-01T00:00:00Z',revision:1}));
    await put('r4');
    const samsung=ticker==='005930';
    assert.equal((await paperState(root,ticker)).items.some(x=>x.policy==='s1'),samsung);
    if(!samsung)await assert.rejects(changePaper(root,'invalid',{ticker,policy:'s1',action:'select',revision:1}),/INVALID_PAPER/);
    await put('s1');
    assert.equal((await paperDecision(root,ticker))?.policy,samsung?'s1':undefined);
  }
});
