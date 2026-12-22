import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';

test('watch publication follows enrollment, isolates issuers, revisions and private inputs', async t=>{
  const root=mkdtempSync(join(tmpdir(),'watch-'));
  const previous=process.env.PRISM_WATCH_ROOT;
  process.env.PRISM_WATCH_ROOT=root;
  const server=createLocalDashboardServer();
  t.after(()=>{
    server.closeAllConnections();
    server.close();
    if(previous==null) delete process.env.PRISM_WATCH_ROOT;
    else process.env.PRISM_WATCH_ROOT=previous;
    rmSync(root,{recursive:true,force:true});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const get=(path,method='GET')=>fetch('http://127.0.0.1:'+server.address().port+'/api/gui/v1/'+path,{method});
  const save=(file,v)=>writeFileSync(join(root,file+'.json'),JSON.stringify(v));
  const ticker='123456', name='새 기업', base='snapshot?ticker='+ticker+'&view=';
  const summary=base+'live-status';
  save('symbols',{'010060':'OCI홀딩스'});
  assert.equal((await get(summary)).status,404);
  save('symbols',{'010060':'OCI홀딩스',[ticker]:name});
  assert.ok((await (await get('watchlist')).json()).items.some(e=>e.ticker===ticker && e.name===name));
  assert.equal((await get('watchlist','POST')).status,405);
  assert.equal((await get('watchlist?x=1')).status,400);
  assert.equal((await get(summary+'&ticker=010060')).status,400);
  assert.equal((await get(summary+'&run=x')).status,400);
  assert.equal((await get(summary,'POST')).status,405);
  assert.equal((await (await get(summary)).json()).watch.prices,null);
  mkdirSync(join(root,ticker));
  mkdirSync(join(root,'market'));
  const db=new DatabaseSync(join(root,'market/mi.sqlite3'));
  db.exec(`CREATE TABLE db1_config(calendar); CREATE TABLE db1_raw(id,seen);
    CREATE TABLE db1_bars(id,symbol,interval,origin,basis,start,end,available,written,confirmed,ohlcv);`);
  db.prepare('INSERT INTO db1_config VALUES (?)').run(JSON.stringify({watch_prices:1,symbols:[ticker]}));
  for(const [id,day,confirmed] of [[1,'01',1],[2,'01',0],[3,'02',1]]) {
    const stamp='2025-01-'+day+'T00:00:00.000000+00:00';
    db.prepare('INSERT INTO db1_raw VALUES (?,?)').run(id,stamp);
    db.prepare('INSERT INTO db1_bars VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id,ticker,'1d','receipt','unadjusted',
      stamp,stamp,stamp,stamp,confirmed,JSON.stringify({open:1,high:2,low:1,close:2,volume:100}));
  }
  db.close();
  const row={ticker,decisionEligible:false,as_of:'2025-01-03T00:00:00.000000+00:00',daily:{through:'2025-01-02'},minute:{},private:'SECRET'};
  save(ticker+'/prices',row);
  save(ticker+'/company',{...row,name,sections:[{id:'company',summary:'정보',sources:[{url:'https://example.com/?key=SECRET'}]}]});
  save(ticker+'/diagnostic',{...row,mode:'MINUTE_DIAGNOSTIC',status:'INSUFFICIENT'});
  save(ticker+'/simulation',{...row,version:1,mode:'PRICE_ONLY_RESEARCH',status:'COMPLETE',expected:1,completed:1,
    execution:'krx-equities-v1',retrospective:true,source:'SECRET'});
  save(ticker+'/audit',{ticker,source:'other',audit:{plans:{}}});
  for(const view of ['live-status','live-policy','agentic-decision','paper-policy','market-intelligence']) {
    const body=await (await get(base+view)).json();
    assert.equal(body.watch.ticker,ticker);
    assert.equal(body.watch.decisionEligible,false);
    assert.doesNotMatch(JSON.stringify(body),/SECRET|010060/);
    if(view==='live-status') assert.deepEqual(body.watch.charts['1d'].map(b=>b.day),['2025-01-02']);
    if(view==='market-intelligence') assert.equal(body.watch.company.sections[0].summary,'정보');
    if(view==='paper-policy') {
      assert.equal(body.watch.simulation,null);
      assert.equal(body.watch.diagnostic.status,'INSUFFICIENT');
    }
  }
  for(const changed of [{ticker:'010060'},{symbol:'010060'},{synthetic:true},{decisionEligible:true}]) {
    save(ticker+'/prices',{...row,...changed});
    assert.equal((await (await get(summary)).json()).watch.prices,null);
  }
  save('symbols',{'654321':'두번째'});
  symlinkSync(join(root,ticker),join(root,'654321'));
  assert.equal((await get(summary)).status,404);
  assert.equal((await (await get(summary.replace(ticker,'654321'))).json()).watch.prices,null);
  save('symbols',{'010120':'LS ELECTRIC'});
  assert.equal((await (await get(summary.replace(ticker,'010120'))).json()).watch.name,'LS ELECTRIC');
  save('symbols',{'../':'bad'});
  assert.equal((await get('watchlist')).status,503);
});

test('archived graph requires matching minute bytes, issuer, inventory, cash and settlements',async t=>{
  const {createHash}=await import('node:crypto');
  const {watchSnapshot}=await import('../server/handlers/watch-summary.mjs');
  const root=mkdtempSync(join(tmpdir(),'watch-ledger-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const ticker='012345',day='2026-01-05';
  mkdirSync(join(root,ticker));
  const save=(k,v)=>writeFileSync(join(root,ticker,k+'.json'),JSON.stringify(v));
  writeFileSync(join(root,'symbols.json'),JSON.stringify({[ticker]:'Test'}));
  const minutes={ticker,version:1,sessions:[[day,[['090000',10,10,10,10,1],['090100',11,11,11,11,1]]]]};
  const source=createHash('sha256').update(JSON.stringify(minutes)).digest('hex');
  const metric={net:1,drawdown:0,shares:0,count:1,wins:1,losses:0,entries:1,
    trades:[{opened:day,closed:day,net:10,pnl:1}]};
  const band={candidate:metric,fixed:metric};
  const sim={ticker,source,status:'COMPLETE',mode:'PRICE_ONLY_RESEARCH',version:1,retrospective:true,execution:'krx-equities-v1',
    decisionEligible:false,from:day,to:day,completed:1,expected:1,days:1,coverage:{sessions:1,bars:2,missingMinutes:0},
    costs:{capital:100,feeBps:0,sellTaxBps:0,slipBps:0,stressSlipBps:0},normal:band,stress:band};
  const events=[{date:day,minute:540,side:'buy',price:10,qty:1,cash:90},
                {date:day,minute:541,side:'sell',price:11,qty:1,cash:101}];
  const fills={candidate:events,fixed:events};
  const audit={ticker,source,audit:{fills,stressFills:fills}};
  save('minutes',minutes);
  save('audit',audit);
  save('simulation',sim);
  const snapshot=(extra='')=>watchSnapshot(root,new URLSearchParams('view=paper-policy&ticker='+ticker+extra));
  const view=(await snapshot()).body.watch;
  assert.equal(view.runs.length,4);
  assert.equal(view.runs[0].fills.length,2);
  assert.ok(Math.abs(view.runs[0].curve[0].net-1)<1e-6);
  assert.doesNotMatch(JSON.stringify(view),/cash|source|stressFills/);
  assert.equal((await snapshot('&date='+day)).body.bars.length,2);
  assert.equal((await snapshot('&date='+day+'&date='+day)).status,400);
  assert.equal((await snapshot('&date=2026-01-01')).status,404);
  for(const changed of [{cash:91},{qty:2},{minute:542},{side:'sell'}]) {
    save('audit',{ticker,source,audit:{fills:{...fills,fixed:[{...events[0],...changed},events[1]]},stressFills:fills}});
    assert.equal((await snapshot()).body.watch.runs.length,0);
  }
  save('audit',audit);
  metric.trades[0].pnl=2;
  save('simulation',sim);
  assert.equal((await snapshot()).body.watch.simulation,null);
  save('minutes',{...minutes,ticker:'010060'});
  assert.equal((await snapshot('&date='+day)).status,404);
});

test('R4 price replay checks policy identity and intraday drawdown independently of a daily gap',async t=>{
  const {createHash}=await import('node:crypto');
  const {watchSnapshot}=await import('../server/handlers/watch-summary.mjs');
  const root=mkdtempSync(join(tmpdir(),'watch-r4-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const ticker='005930',day='2026-01-05';
  mkdirSync(join(root,ticker));
  const save=(k,v)=>writeFileSync(join(root,ticker,k+'.json'),JSON.stringify(v));
  writeFileSync(join(root,'symbols.json'),JSON.stringify({[ticker]:'Test'}));
  const minutes={ticker,version:1,sessions:[[day,[['090000',10,10,10,10,1],['090100',8,8,8,8,1],['090200',11,11,11,11,1]]]]};
  const source=createHash('sha256').update(JSON.stringify(minutes)).digest('hex');
  const metric={net:1,drawdown:2,shares:0,count:1,wins:1,losses:0,entries:1,
    trades:[{opened:day,closed:day,net:10,pnl:1}]};
  const band={candidate:metric,fixed:metric};
  const sim={ticker,source,status:'COMPLETE',mode:'PRICE_ONLY_RESEARCH',version:1,retrospective:true,execution:'krx-equities-v1',
    decisionEligible:false,from:day,to:day,completed:1,expected:1,days:1,coverage:{sessions:1,bars:3,missingMinutes:0},
    costs:{capital:100,feeBps:0,sellTaxBps:0,slipBps:0,stressSlipBps:0},normal:band,stress:band,
    candidateId:384872,sizing:'R4_MARKED_EQUITY_V1'};
  const events=[{date:day,minute:540,side:'buy',price:10,qty:1,cash:90},
                {date:day,minute:542,side:'sell',price:11,qty:1,cash:101}];
  const fills={candidate:events,fixed:events};
  const audit={ticker,source,candidateId:384872,sizing:sim.sizing,audit:{fills,stressFills:fills,
    plans:{[day]:{status:'ALLOW',entryDip:10,spacing:0.75,weights:[10,10,10,20,20,30,0],targets:[7,9,11]}}}};
  save('minutes',minutes);
  save('prices',{symbol:ticker,decisionEligible:false,daily:{},minute:{},as_of:'2026-01-06'});
  save('daily-replay',{ticker,decisionEligible:false,status:'GAP',as_of:'2026-01-06'});
  save('audit',audit);
  save('simulation',sim);
  const snap=async(view='paper-policy')=>(await watchSnapshot(root,new URLSearchParams({view,ticker}))).body.watch;
  const result=await snap();
  assert.equal(result.dailyStatus,'GAP');
  assert.equal(result.archiveStatus,'COMPLETE');
  assert.equal(result.simulation.candidatePolicy,'R4');
  assert.equal(result.runs[0].id,'normal-candidate');
  assert.equal(result.runs[0].curve.length,1);
  assert.ok(Math.abs(result.runs[0].drawdown-2)<1e-6);
  assert.equal((await snap('agentic-decision')).simulation.plans.length,1);
  for(const patch of [{candidateId:123},{sizing:null},{candidateId:undefined,sizing:undefined}]) {
    save('audit',{...audit,...patch});
    assert.equal((await snap()).simulation,null);
  }
  const valid=audit.audit.plans[day];
  valid.action='WAIT';
  save('audit',audit);
  assert.deepEqual((await snap('agentic-decision')).simulation.plans[0],{date:day,status:'ALLOW',action:'WAIT',entryDip:10});
  assert.equal((await snap()).comparisonStatus,undefined);
  sim.answers='a'.repeat(64);
  sim.signals='b'.repeat(64);
  save('simulation',sim);
  const other=structuredClone(sim);
  other.answers='c'.repeat(64);
  const book=JSON.parse(JSON.stringify(audit));
  book.audit.plans[day].action='ALLOW';
  const profile=(model,effort,row,ledger)=>({model,effort,digest:createHash('sha256')
    .update(JSON.stringify([model,effort,row,ledger])).digest('hex')});
  const publish=(row=other,ledger=book,patch={})=>save('r4-models',{
    version:1,ticker,decisionEligible:false,mode:'PRICE_ONLY_RESEARCH',
    original:profile('gpt-6-luna','max',sim,audit),additional:profile('gpt-6.3-astra','low',row,ledger),
    simulation:row,audit:ledger,...patch});
  publish();
  const paired=await snap();
  assert.equal(paired.comparisonStatus,'COMPLETE');
  assert.equal(paired.simulation.modelLabel,'Luna 6 · max');
  assert.equal(paired.additional.modelLabel,'Astra 6.3 · low');
  assert.deepEqual(paired.runs.map(r=>r.id),['normal-candidate','normal-additional','normal-fixed',
    'stress-candidate','stress-additional','stress-fixed']);
  const decisions=await snap('agentic-decision');
  assert.equal(decisions.simulation.plans[0].action,'WAIT');
  assert.equal(decisions.additional.plans[0].action,'ALLOW');
  const r4=JSON.parse(readFileSync(join(root,ticker,'r4-models.json')));
  const variant=(profile,qty=1)=>{
    const normal={metrics:metric,fills:[{...events[0],qty},events[1]]};
    const digest=createHash('sha256').update(JSON.stringify(['005930.S1',profile.digest,normal,normal])).digest('hex');
    return {digest,normal,stress:normal};
  };
  const s1={ticker,version:1,policy:'005930.S1',mode:'PRICE_ONLY_RESEARCH',decisionEligible:false,
    models:[variant(r4.original),variant(r4.additional)]};
  save('s1-models',s1);
  const archived=await snap();
  assert.equal(archived.s1Status,'COMPLETE');
  assert.deepEqual(archived.runs.map(r=>r.id),['normal-s1-0','normal-s1-1','normal-candidate','normal-additional',
    'normal-fixed','stress-s1-0','stress-s1-1','stress-candidate','stress-additional','stress-fixed']);
  assert.equal(archived.s1[1].modelLabel,'Astra 6.3 · low');
  assert.ok(Math.abs(archived.s1[1].normal.candidate.net-1)<1e-6);
  assert.equal((await snap('agentic-decision')).s1[0].plans[0].entryDip,7);
  for(const patch of [{ticker:'005850'},{decisionEligible:true},{models:s1.models.slice().reverse()},
    {models:[variant(r4.original),variant(r4.additional,2)]}]){
    save('s1-models',{...s1,...patch});
    const rejected=await snap();
    assert.equal(rejected.s1Status,'UNVERIFIED');
    assert.equal(rejected.s1,undefined);
    assert.equal(rejected.runs.length,6);
    assert.equal(rejected.comparisonStatus,'COMPLETE');
  }
  const invalidBook=structuredClone(book);
  invalidBook.audit.fills.candidate[0].qty=2;
  for(const args of [[{...other,signals:sim.answers}],[sim],[{...other,costs:{...sim.costs,feeBps:10}}],
    [{...other,to:'2026-02-02'}],[{...other,decisionEligible:true}],[other,invalidBook],
    [other,book,{original:{...profile('gpt-6-luna','max',sim,audit),effort:'low'}}]]) {
    publish(...args);
    const rejected=await snap();
    assert.equal(rejected.comparisonStatus,'UNVERIFIED');
    assert.equal(rejected.additional,undefined);
    assert.equal(rejected.runs.length,4);
    assert.equal((await snap('agentic-decision')).additional,undefined);
  }
  audit.audit.plans[day]={status:'INVALID',entryDip:null};
  save('audit',audit);
  assert.equal((await snap()).simulation,null); // A rejected day cannot contain candidate buys.
  const empty={net:0,drawdown:0,shares:0,count:0,wins:0,losses:0,entries:0,trades:[]};
  const noBuy={fixed:events,candidate:[]};
  save('simulation',{...sim,normal:{...band,candidate:empty},stress:{...band,candidate:empty}});
  save('audit',{...audit,audit:{...audit.audit,fills:noBuy,stressFills:noBuy,amendments:{}}});
  assert.deepEqual((await snap()).simulation.invalidDates,[day]);
  assert.equal((await snap('agentic-decision')).simulation.plans[0].entryDip,null);
  save('audit',{...audit,audit:{...audit.audit,fills:noBuy,stressFills:noBuy,amendments:{[day]:[{status:'ALLOW'}]}}});
  assert.equal((await snap()).simulation,null);
  save('simulation',sim);
  audit.audit.plans[day]=valid;
  audit.audit.plans[day].spacing=0.625;
  save('audit',audit);
  assert.equal((await snap('agentic-decision')).simulation,null);
});

test('watch intelligence shares only GLOBAL references and survives an unavailable reader', async () => {
  const {attachBoard}=await import('../server/handlers/oci-board.mjs');
  const ticker='005930', env={PRISM_OCI_BOARD_ROOT:'test'};
  const result=(view='market-intelligence')=>({status:200,body:{ticker,view,
    watch:{ticker,decisionEligible:false,company:null}}});
  const global={scope:'GLOBAL',market_date:'2026-12-21',items:[{section:'events',text:'calendar'}]};
  const company={scope:'KR.010060',items:[{section:'company',text:'issuer only'}]};
  let calls=0;
  const read=async (root,kind,at)=>{
    calls++;
    assert.equal(root,'test');
    assert.equal(kind,'intelligence');
    assert.ok(Number.isFinite(Date.parse(at)));
    return [company,global];
  };
  const {body}=await attachBoard(result(),env,read);
  assert.deepEqual(body.watch.macro,[global]);
  assert.equal(body.watch.company,null);
  assert.doesNotMatch(JSON.stringify(body),/010060|issuer only/);
  for(const view of ['live-status','paper-policy','agentic-decision'])
    await attachBoard(result(view),env,read);
  await attachBoard(result(),{},read);
  assert.equal(calls,1);
  assert.deepEqual((await attachBoard(result(),env,async()=>[company])).body.watch.macro,[]);
  const failure=await attachBoard(result(),env,async()=>{throw Error('offline');});
  assert.equal(failure.status,200);
  assert.equal(failure.body.watch.macro,null);
});

test('DB1 board needs no chart service and only opens matching daily company publications', async t=>{
  const {guiSnapshot}=await import('../server/handlers/gui-snapshot.mjs');
  const root=mkdtempSync(join(tmpdir(),'research-'));
  const initial={...process.env};
  t.after(()=>{
    for(const k of ['PRISM_OCI_BOARD_ROOT','PRISM_WATCH_ROOT','PRISM_MI_PORT','PRISM_MI_LANE']) {
      if(initial[k]===undefined) delete process.env[k]; else process.env[k]=initial[k];
    }
    rmSync(root,{recursive:true,force:true});
  });
  process.env.PRISM_OCI_BOARD_ROOT=root;
  process.env.PRISM_WATCH_ROOT=root;
  delete process.env.PRISM_MI_PORT;
  const ticker='010060', name='OCI홀딩스';
  writeFileSync(join(root,'symbols.json'),JSON.stringify({[ticker]:name}));
  const dir=join(root,ticker,'company-history');
  mkdirSync(dir,{recursive:true});
  const save=(day,patch={})=>writeFileSync(join(dir,day+'.json'),JSON.stringify({
    ticker,name,decisionEligible:false,report_date:day,collected_at:day+'T00:00:00Z',phase:'preopen',
    sections:[{id:'company',summary:'verified',private:'HIDDEN'}],...patch}));
  save('2025-12-09');
  save('2025-12-10',{ticker:'005850'});
  save('2025-12-11',{decisionEligible:true});
  save('2025-12-12',{report_date:'2025-12-09'});
  save('2025-12-13',{collected_at:'2099-12-13T00:00:00Z'});
  save('2025-12-14',{synthetic:true});
  const result=await guiSnapshot(new URLSearchParams({ticker,view:'market-intelligence'}));
  assert.equal(result.status,200);
  assert.deepEqual(result.body.watch.history.map(x=>x.date),['2025-12-09']);
  assert.doesNotMatch(JSON.stringify(result.body),/HIDDEN/);
  assert.equal((await guiSnapshot(new URLSearchParams({ticker,view:'market-intelligence',extra:'x'}))).status,503);
});

test('FRED charts verify the DB1 job revision and exclude future, wrong-lane and unrelated rows',async t=>{
  const {db1Indicators}=await import('../server/handlers/db1-indicators.mjs');
  const {createHash}=await import('node:crypto');
  const root=mkdtempSync(join(tmpdir(),'indicator-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const base=join(root,'local-feed'), path=join(base,'reference','mi.sqlite3');
  for(const dir of ['reference','jobs']) mkdirSync(join(base,dir),{recursive:true});
  const report='2025-12-11', at=report+'T00:00:00.000000+00:00', cutoff=report+'T01:00:00.000Z';
  const job=JSON.stringify({captured_at:at,report_date:report,indicators:[
    {id:'SP500',value:3,observationDate:'2025-12-10',status:'stale',private:'hidden'},
    {id:'DGS2',value:4,observationDate:report,status:'current'}]});
  const file=join(base,'jobs',report+'-macro.json');
  writeFileSync(file,job);
  const db=new DatabaseSync(path);
  db.exec(`CREATE TABLE config(lane); INSERT INTO config VALUES ('archive');
    CREATE TABLE series(entity,slot,source,quality,captured,available,inserted,day,origin,payload);
    CREATE TABLE summary(entity,slot,source,quality,captured,available,inserted,day,origin,vintage);`);
  db.prepare("INSERT INTO summary VALUES ('GLOBAL','daily','WSL','partial',?,?,?,?,'late',?)")
    .run(at,at,at,report,createHash('sha256').update(job).digest('hex'));
  for(const [date,value,inserted] of [['2025-12-10',1,'2025-12-10T01:00:00.000000+00:00'],
    ['2025-12-09',0,at],['2025-12-08',99,'2025-12-12T00:00:00.000000+00:00']])
    db.prepare("INSERT INTO series VALUES ('FRED.SP500','1d','DAILY','complete',?,?,?,?,'late',?)")
      .run(inserted,inserted,inserted,date,JSON.stringify({id:'SP500',value,observationDate:date,status:'current'}));
  const b={scope:'GLOBAL',market_date:report,origin:'late',inserted_at:at,available_at:at};
  const read=()=>db1Indicators(root,[b],cutoff);
  const chart=await read();
  assert.deepEqual(chart['FRED.SP500'].map(p=>p.value),[3,0]);
  assert.deepEqual(chart['FRED.DGS2'],[]);
  assert.doesNotMatch(JSON.stringify(chart),/hidden/);
  writeFileSync(file,job.replace('"value":3','"value":33'));
  assert.deepEqual((await read())['FRED.SP500'].map(p=>p.value),[1,0]);
  db.exec("UPDATE config SET lane='fixture'");
  db.close();
  await assert.rejects(read());
});
