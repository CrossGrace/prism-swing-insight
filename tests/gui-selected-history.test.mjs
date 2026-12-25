import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {calculate} from '../tools/selected_paper.mjs';
import {paperDecision,paperState,paperSummary} from '../server/handlers/selected-paper.mjs';

const date='2026-12-22',ticker='005850',digest=s=>createHash('sha256').update(s).digest('hex');
const answer={action:'WAIT',risk:'LOW',entryFactor:1,spacingFactor:1,weights:[35,25,10,10,10,10,0],
  targetFactors:[1,1,1],rationale:'fixture',warning:'risk',evidence_ids:['PRICE'],links:[]};
const profile={model:'gpt-6.3-astra',effort:'low',revision:0};
const bar=(minute,price)=>({minute,open:price,high:price,low:price,close:price,volume:20});
const tape={date,sessionStartMinute:540,continuousLast:919,priorCompleteClose:200000,
  signals:[],gaps:0,bars:[bar(540,200000),bar(919,199000)]};
const run=rows=>calculate('r4',rows.map(r=>({...r,ids:['PRICE'],answer})),ticker);

test('daily net and equity agree with each independent replay prefix including no trades and preopen',()=>{
  const rows=[tape,{...tape,date:'2026-12-23',priorCompleteClose:199000,bars:[bar(540,178000),bar(919,180000)]},
    {...tape,date:'2026-12-24',priorCompleteClose:180000,bars:[]}];
  const all=run(rows);
  assert.equal(all.days[0].net,0);
  assert.ok(all.shares>0);
  assert.deepEqual(all.days.map(r=>r.status),['MARKED','MARKED','PREOPEN']);
  assert.equal(all.days[2].close,null);
  assert.equal(all.days[2].lastMinute,null);
  for(const [i,day] of all.days.entries()){
    const prefix=run(rows.slice(0,i+1));
    assert.equal(day.net,prefix.net);
    assert.equal(day.equity,prefix.equity);
  }
  rows[2].bars=[bar(540,180000),bar(541,202000)];
  assert.equal(run(rows).days[2].status,'INTRADAY');
  assert.deepEqual(run(rows).days.slice(0,2),all.days.slice(0,2));
});

test('selected book projects the frozen first session before the next refresh and tolerates missing plans',async t=>{
  t.mock.method(Date,"now",()=>Date.parse("2026-12-23T01:00:00Z"));
  const root=await mkdtemp(join(tmpdir(),'selected-day-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dir=join(root,ticker,'forward'),morning=join(dir,'morning',date);
  await mkdir(morning,{recursive:true});
  await mkdir(join(dir,'inputs'));
  const put=(folder,name,data)=>writeFile(join(folder,name+'.json'),JSON.stringify(data));
  const meta={ticker,policy:'r4',mode:'PAPER_ONLY',decisionEligible:false,revision:1,automatic:true,
    updated:date+'T16:46:00+09:00',status:'MARKED'};
  const asOf=date+'T16:40:00+09:00';
  const {days,...account}=run([tape]);
  const old={...meta,...account,startedOn:date,date,missingBeforeStart:['2026-12-21'],asOf,
    lastMinute:919,sources:['fixture'],gaps:0,missingHours:0};
  const row={asOf,closed:true,digest:digest(JSON.stringify(tape)),row:tape,ticker};
  const req={...profile,prompt:'private',input_sha256:digest('private')};
  const reply={...profile,answer,start:date+'T08:00:00+09:00',end:date+'T08:02:00+09:00',
    input_sha256:req.input_sha256,thread:'secret'};
  const plan={...meta,date,answer,priorClose:tape.priorCompleteClose,decisionModel:profile,
    source:digest(JSON.stringify(reply)),completed:date+'T08:03:00+09:00'};
  await put(dir,'selection',meta);
  await put(dir,'r4-status',meta);
  await put(dir,'r4',old);
  await put(join(dir,'inputs'),date,row);
  await put(morning,'request',req);
  await put(morning,'answer',reply);
  await put(morning,'plan',plan);
  const current=async()=>(await paperState(root,ticker)).items.find(r=>r.policy==='r4');
  const {book}=await current();
  assert.deepEqual(book.missingBeforeStart,['2026-12-21']);
  assert.equal(book.days[0].modelLabel,'Astra 6.3 · low');
  assert.equal(book.days[0].close,199000);
  assert.equal(book.days[0].net,0);
  assert.equal(book.count,0);
  assert.doesNotMatch(JSON.stringify(book),/private|secret|rationale/);
  // The list of symbols and the past decisions repeat the same book, and never its amounts.
  assert.ok(Math.abs(book.days[0].change+.5)<1e-9);
  assert.deepEqual(await paperSummary(root,ticker),{policy:'r4',policies:['r4'],status:'MARKED',noPlan:false,net:0,date,start:date});
  assert.deepEqual((await paperDecision(root,ticker)).results,{[date]:{date,policy:'r4',change:book.days[0].change,fills:0}});
  for(const other of ['005930','../']) assert.equal(await paperSummary(root,other),null);
  await put(morning,'plan',{...plan,decisionModel:{...profile,effort:'high'}});
  assert.equal((await current()).book.days[0].modelLabel,null);
  await put(join(dir,'inputs'),date,{...row,digest:'bad'});
  assert.equal((await current()).book.days,undefined);
  const snapshot={...old,days:[{...days[0],decisionModel:profile}]};
  await put(dir,'r4',snapshot);
  await put(dir,'r4-status',{...meta,updated:'2026-12-23T08:52:00+09:00',status:'MISSING',reason:'NO_PLAN'});
  const missing=await current();
  assert.equal(missing.status,'MISSING');
  assert.deepEqual(missing.book.days,book.days);
  for(const change of [{net:1},{date:'2026-12-18'},{close:200000},{lastMinute:930},{equity:88}]) {
    await put(dir,'r4',{...old,days:[{...days[0],...change}]});
    assert.equal((await current()).book.days,undefined);
  }
});

test('a continuous representative book exposes all fills and rejects a broken boundary or daily balance',async t=>{
  t.mock.method(Date,'now',()=>Date.parse('2026-12-23T01:00:00Z'));
  const root=await mkdtemp(join(tmpdir(),'linked-days-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dir=join(root,ticker,'forward');
  await mkdir(dir,{recursive:true});
  const dates=[];
  for(let d=new Date('2026-09-14');d<=new Date(date);d.setUTCDate(d.getUTCDate()+1)){
    const iso=d.toISOString().slice(0,10);
    if(![0,6].includes(d.getUTCDay()) && !['2026-09-24','2026-09-25','2026-10-05','2026-10-09'].includes(iso))
      dates.push(iso);
  }
  const rows=dates.map((day,i)=>({...tape,date:day,
    bars:[bar(540,i<66?179000:200000),bar(919,200000)],
    ...(i===66?{missingDecision:true}:{answer,ids:['PRICE']})}));
  const account=calculate('r4',rows,ticker);
  account.days.forEach((d,i)=>{d.decisionModel=i<66?{model:'gpt-6-luna',effort:'max',revision:0}:i===66?null:profile;});
  const meta={ticker,policy:'r4',mode:'PAPER_ONLY',decisionEligible:false,revision:1,automatic:true,
    updated:date+'T16:46:00+09:00',status:'MARKED'};
  const book={...meta,...account,startedOn:dates[0],date,asOf:date+'T16:40:00+09:00',lastMinute:919,
    linkedAt:meta.updated,historyThrough:'2026-12-18',historyDigest:digest('fixture'),
    sources:dates.map(digest),gaps:0,missingHours:0};
  await writeFile(join(dir,'selection.json'),JSON.stringify(meta));
  await writeFile(join(dir,'r4-status.json'),JSON.stringify(meta));
  const project=async data=>{
    await writeFile(join(dir,'r4.json'),JSON.stringify(data));
    return (await paperState(root,ticker)).items.find(r=>r.policy==='r4').book;
  };
  const saved=await project(book);
  assert.equal(saved.days.length,68);
  assert.equal(saved.fills.length,account.fills.length);
  assert.ok(saved.count>40);
  assert.deepEqual(saved.missingDecisions,['2026-12-21']);
  assert.equal(saved.days.at(-1).modelLabel,'Astra 6.3 · low');
  assert.equal(saved.days.at(-2).modelLabel,null);
  assert.equal(saved.days.at(-3).equity,saved.equity);
  for(const change of [{historyThrough:'2026-12-17'},{missingDecisions:[]},
    {days:book.days.map((d,i)=>i===65?{...d,cash:d.cash+1}:d)}]){
    assert.equal((await project({...book,...change})).historyStatus,'UNVERIFIED');
  }
});

test('a verified retrospective decision stays separate from the morning record and exposes no raw prompt',async t=>{
  t.mock.method(Date,'now',()=>Date.parse('2026-12-23T01:00:00Z'));
  const {paperDecision}=await import('../server/handlers/selected-paper.mjs');
  const root=await mkdtemp(join(tmpdir(),'paper-supplement-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const day='2026-12-21',dir=join(root,ticker,'forward'),dest=join(dir,'supplements',day);
  await mkdir(dest,{recursive:true});
  const write=(file,value)=>writeFile(join(dest,file+'.json'),JSON.stringify(value));
  const meta={ticker,mode:'PAPER_ONLY',decisionEligible:false};
  const completed=date+'T19:42:00+09:00';
  await writeFile(join(dir,'selection.json'),JSON.stringify({...meta,policy:'r4',revision:1,updated:completed}));
  const packet={PRICE:Array(20).fill([100,100,100,100,1])};
  const prompt='private\n'+JSON.stringify(packet);
  const common={...profile,web:false,start:date+'T19:40:00+09:00',input_sha256:digest(prompt)};
  const reply={...common,answer,web_searches:0,thread:'secret',end:date+'T19:41:00+09:00'};
  const item={...meta,completed,kind:'RECONSTRUCTED',packet,date:day,through:'2026-12-18',priorClose:200000,
    source:digest(JSON.stringify(reply)),answer,asOf:day+'T08:40:00+09:00',ids:['PRICE'],decisionModel:profile};
  await write('request',{...common,prompt});
  await write('answer',reply);
  await write('plan',item);
  const result=await paperDecision(root,ticker);
  assert.equal(result.supplements[0].applied,false);
  assert.equal(result.supplements[0].kind,'RECONSTRUCTED');
  assert.equal(result.supplements[0].action,answer.action);
  assert.deepEqual(result.history,[]);
  assert.equal(result.scheduled,null);
  assert.doesNotMatch(JSON.stringify(result),/prompt|secret|private|input_sha256|packet/);
  for(const patch of [{kind:'PRICE_ONLY'},{decisionEligible:true},{source:'invalid'},
    {through:day},{asOf:day+'T08:40:00.000001+09:00'},{packet:{PRICE:[]}}]){
    await write('plan',{...item,...patch});
    assert.deepEqual((await paperDecision(root,ticker)).supplements,[]);
  }
});

const plan={levels:[5,7,9,12,16,20],weights:[7,8,10,15,25,35],targets:[],stop:5,stopFrom:6,hold:2,exitAt:'close'};
const r5Day=(date,prior,bars,extra={allow:true,r5:plan})=>({...tape,date,priorCompleteClose:prior,bars,...extra});

test('R5 buys its own ladder, keeps the entry plan and closes on its last day',()=>{
  const rows=[r5Day('2026-12-24',200000,[bar(540,200000),bar(600,185000),bar(919,186000)]),
    r5Day('2026-12-28',186000,[bar(540,186000),bar(909,188000),bar(910,189000),bar(911,190000),bar(912,191000),
      bar(919,192000)],{missingDecision:true})];
  const first=calculate('r5',rows.slice(0,1),'010060');
  assert.deepEqual(first.fills.map(f=>[f.side,f.price]),[['buy',185000]]);     // opened below the first limit
  assert.ok(first.shares>0);
  const all=calculate('r5',rows,'010060');
  assert.equal(all.shares,0);
  assert.equal(all.fills.at(-1).side,'sell');
  assert.deepEqual(all.missingDecisions,['2026-12-28']);
  assert.deepEqual(all.days[0],first.days[0]);
  assert.throws(()=>calculate('r5',rows,'005850'),/INVALID_POLICY/);
  assert.throws(()=>calculate('r5',[r5Day('2026-12-24',200000,rows[0].bars,{allow:true})],'010060'));
});

test('R5 days without a plan never buy, however far the price falls',()=>{
  const rows=[r5Day('2026-12-24',200000,[bar(540,150000),bar(919,150000)],{missingDecision:true})];
  assert.deepEqual(calculate('r5',rows,'010060').fills,[]);
  rows[0]=r5Day('2026-12-24',200000,rows[0].bars,{allow:false,r5:plan});
  assert.deepEqual(calculate('r5',rows,'010060').fills,[]);
});

test('the R5 book is the OCI representative with its own label and never backdates its start',async t=>{
  t.mock.method(Date,'now',()=>Date.parse('2026-12-28T08:00:00Z'));
  const root=await mkdtemp(join(tmpdir(),'selected-r5-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dir=join(root,'010060','forward');
  await mkdir(join(dir,'inputs'),{recursive:true});
  const put=(name,data)=>writeFile(join(dir,name+'.json'),JSON.stringify(data));
  const rows=[r5Day('2026-12-24',200000,[bar(540,200000),bar(919,199000)]),
    r5Day('2026-12-28',199000,[bar(540,199000),bar(919,198000)],{missingDecision:true})];
  const result=calculate('r5',rows,'010060');
  const updated='2026-12-28T16:46:00+09:00', asOf='2026-12-28T16:40:00+09:00';
  const meta={ticker:'010060',policy:'r5',mode:'PAPER_ONLY',decisionEligible:false,revision:2,automatic:true,updated,status:'MARKED'};
  const days=result.days.map(d=>({...d,decisionModel:null}));
  const book={...meta,...result,days,startedOn:'2026-12-24',date:'2026-12-28',missingBeforeStart:[],asOf,lastMinute:919,
    sources:['one','two'],gaps:0,missingHours:0};
  await put('selection',meta);
  await put('r5-status',meta);
  await put('r5',book);
  const read=async()=>{
    const f=await paperState(root,'010060');
    assert.equal(f.policy,'r5');
    return f.items.find(r=>r.policy==='r5').book;
  };
  const shown=await read();
  assert.deepEqual(shown.missingDecisions,['2026-12-28']);
  assert.deepEqual(shown.days.map(d=>d.modelLabel),['아침 AI 3개 의견 평균',null]);
  assert.equal(shown.start,'2026-12-24');
  // The list of symbols shows the joined result: the R4 days before 12/24 and then R5.
  assert.deepEqual(await paperSummary(root,'010060'),{policy:'r5',policies:['r5'],status:'MARKED',noPlan:false,net:0,date:'2026-12-28',start:'2026-12-24'});
  const before=[{...tape,signals:[],bars:[bar(540,200000),bar(600,178000),bar(919,178000)]},
    {...tape,date:'2026-12-23',priorCompleteClose:178000,bars:[bar(540,178000),bar(600,199000),bar(919,199000)]}];
  const earlier=async rows=>{
    const old=calculate('r4',rows.map(r=>({...r,ids:['PRICE'],answer:{...answer,action:'ALLOW'}})),'010060'), end=rows.at(-1).date;
    const at={updated:end+'T16:46:00+09:00',asOf:end+'T16:40:00+09:00',policy:'r4'};
    await put('r4-status',{...meta,...at});
    await put('r4',{...book,...old,...at,days:old.days.map(d=>({...d,decisionModel:profile})),startedOn:'2026-12-22',date:end,sources:rows.map(r=>r.date)});
    return old;
  };
  const flat=await earlier(before);
  assert.ok(flat.net>0 && flat.shares===0);
  assert.deepEqual(await paperSummary(root,'010060'),{policy:'r5',policies:['r4','r5'],status:'MARKED',noPlan:false,net:flat.net,date:'2026-12-28',start:'2026-12-22'});
  const held=await earlier(before.slice(0,1));
  assert.ok(held.shares>0);
  assert.deepEqual((await paperSummary(root,'010060')).policies,['r5']);
  await put('r5',{...book,startedOn:'2026-12-23'});
  assert.equal((await read()).days,undefined);
  await put('r5',{...book,missingDecisions:[]});
  assert.equal((await read()).days,undefined);
  await put('selection',{...meta,ticker:'005850'});
  assert.equal(await paperState(root,'010060'),null);
});
