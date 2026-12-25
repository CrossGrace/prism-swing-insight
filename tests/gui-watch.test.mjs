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
  const list=async()=>(await (await get('snapshot?view=watchlist')).json()).items.sort((a,b)=>a.ticker.localeCompare(b.ticker));
  assert.deepEqual(await list(),[{ticker:'010060',name:'OCI홀딩스',error:'missing',close:null,regular:null,change:null,basis:null,date:null,line:[],paper:null},
    {ticker,name,error:null,close:2,regular:null,change:null,basis:null,date:'2025-01-02',line:[2],paper:null}]);
  // The daily close may be an after-hours trade, so a different regular close of the same day is sent too.
  for(const [daily,regular] of [[{regularClose:1.5},1.5],[{regularClose:2},null],[{},null]]) {
    save(ticker+'/prices',{...row,daily:{...row.daily,...daily}});
    assert.deepEqual([(await list())[1].close,(await list())[1].regular],[2,regular]);
  }
  save(ticker+'/prices',{...row,status:'ERROR'});
  assert.equal((await list())[1].error,'collect');
  assert.equal((await get('snapshot?view=watchlist&ticker='+ticker)).status,400);
  for(const changed of [{ticker:'010060'},{symbol:'010060'},{synthetic:true},{decisionEligible:true}]) {
    save(ticker+'/prices',{...row,...changed});
    assert.deepEqual([(await list())[1].error,(await list())[1].close],['missing',null]);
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

test('every page compares a day with the regular close of the day before, and says so when it cannot',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {lastChange,regularResults}=await import('../server/handlers/watch-summary.mjs');
  const state=mkdtempSync(join(tmpdir(),'regular-')), root=join(state,'prism-watchlist'), summary=join(state,'prism-agent-db1/stores/summary');
  t.after(()=>rmSync(state,{recursive:true,force:true}));
  const bars=[{day:'2026-01-06',close:112},{day:'2026-01-05',close:104}], daily={through:'2026-01-06',regularClose:110};
  const book={'2026-01-06':{change:7,fills:1},'2026-01-05':{change:3,fills:0}};
  // Without the daily summary only the two daily bars are left.
  assert.deepEqual(await lastChange(root,'012345',daily,bars),{regular:110,change:100*(112/104-1),basis:'bars'});
  assert.deepEqual(await regularResults(root,'012345',book),
    {'2026-01-06':{change:7,fills:1,basis:'1519'},'2026-01-05':{change:3,fills:0,basis:'1519'}});
  mkdirSync(summary,{recursive:true});
  const db=new DatabaseSync(join(summary,'summary.sqlite3'));
  t.after(()=>db.close());
  db.exec('CREATE TABLE latest(symbol,day,body)');
  const save=(day,price)=>db.prepare('INSERT INTO latest VALUES(?,?,?)').run('012345',day,JSON.stringify({price}));
  save('2026-01-05',{close:100,change:null});
  // The evening summary has not reached the last day: its regular close, or the running price, against the regular close before.
  const last=async(price=daily,rows=bars)=>{const r=await lastChange(root,'012345',price,rows);return [r.regular,Math.round(r.change*100)/100,r.basis];};
  assert.deepEqual(await last(),[110,10,'regular']);
  assert.deepEqual(await last({through:'2026-01-05',regularClose:100}),[null,12,'regular']);
  assert.deepEqual(await lastChange(root,'012345',{},[{day:'2026-01-06',close:20},bars[1]]),{regular:null,change:null,basis:null});     // a split
  save('2026-01-06',{close:109,change:9});
  assert.deepEqual(await last(),[109,9,'regular']);
  assert.deepEqual(await regularResults(root,'012345',book),
    {'2026-01-06':{change:9,fills:1,basis:'regular'},'2026-01-05':{change:3,fills:0,basis:'1519'}});
  assert.deepEqual(await lastChange(root,'999999',null,[bars[0]]),{regular:null,change:null,basis:null});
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
  // The market page asks without a symbol and gets nothing that belongs to one.
  const shared=new URLSearchParams({view:'market-intelligence'});
  assert.deepEqual(await guiSnapshot(shared),{status:200,body:{view:'market-intelligence',watch:{decisionEligible:false}}});
  delete process.env.PRISM_OCI_BOARD_ROOT;
  assert.equal((await guiSnapshot(shared)).status,503);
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

test('a pinned R4 is shown with its own replay of the saved R3 study, including a loss',async t=>{
  const {createHash}=await import('node:crypto');
  const {watchSnapshot}=await import('../server/handlers/watch-summary.mjs');
  const {pastResults}=await import('../server/handlers/live-run.mjs');
  const {replayR4}=await import('../tools/oci_r4.mjs');
  const {prepared,stats}=await import('../tools/pointb_session.mjs');
  const root=mkdtempSync(join(tmpdir(),'watch-sl-r4-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const ticker='005850',dates=['2026-01-05','2026-01-06','2026-01-07'];
  const save=(k,v)=>{mkdirSync(join(root,ticker,k,'..'),{recursive:true});writeFileSync(join(root,ticker,k+'.json'),JSON.stringify(v));};
  writeFileSync(join(root,'symbols.json'),JSON.stringify({[ticker]:'에스엘'}));
  // A flat day, a fall through all six buys, then a fall through the stop.
  const day=(from,to)=>Array.from({length:380},(_,i)=>{
    const m=540+i, price=Math.round((from+(to-from)*i/379)/100)*100;
    return [String(Math.floor(m/60)).padStart(2,'0')+String(m%60).padStart(2,'0')+'00',price,price,price,price,10];
  });
  const sessions=[[dates[0],day(100000,100000)],[dates[1],day(100000,84000)],[dates[2],day(84000,76000)]];
  const minutes={ticker,version:1,sessions}, source=createHash('sha256').update(JSON.stringify(minutes)).digest('hex');
  const answer={action:'WAIT',risk:'LOW',entryFactor:1,spacingFactor:1,targetFactors:[1,1,1],weights:[29,27,12,11,11,10,0],
    evidence_ids:['PRICE'],links:[],rationale:'가격만 보았습니다.',warning:'가격이 더 내리면 무효입니다.'};
  save('blind/pin',{ticker,mode:'masked-price-only',model:'gpt-6-luna',effort:'max'});
  for(const d of dates.slice(1)) save('blind/'+d+'/answer',{answer,web:false,model:'gpt-6-luna',effort:'max'});
  const signals=Object.fromEntries(dates.slice(1).map(d=>[d,[{at:600,status:'MISSING'}]]));
  save('signals',signals);
  save('minutes',minutes);
  const none={net:0,drawdown:0,shares:0,count:0,wins:0,losses:0,entries:0,trades:[],winRate:null,avgWin:null,avgLoss:null,payoff:null};
  const book={candidate:[],fixed:[]}, plan={status:'ALLOW',entryDip:10,spacing:.625};
  save('audit',{ticker,source,audit:{fills:book,stressFills:book,plans:{[dates[1]]:plan,[dates[2]]:plan}}});
  save('simulation',{ticker,source,status:'COMPLETE',mode:'PRICE_ONLY_RESEARCH',version:1,retrospective:true,execution:'krx-equities-v1',
    decisionEligible:false,from:dates[0],to:dates[2],completed:2,expected:2,days:3,coverage:{sessions:3,bars:1140,missingMinutes:0},
    costs:{capital:10000000,feeBps:10,sellTaxBps:20,slipBps:20,stressSlipBps:40},
    normal:{candidate:none,fixed:none},stress:{candidate:none,fixed:none}});
  const read=async()=>(await watchSnapshot(root,new URLSearchParams({view:'paper-policy',ticker}))).body.watch;
  const seen=await read();
  assert.equal(seen.archiveStatus,'COMPLETE');
  assert.deepEqual(seen.runs.map(r=>r.id),['normal-r4','normal-fixed','normal-candidate','stress-fixed','stress-candidate']);
  const days=prepared({version:1,ticker:'010060',sessions});
  const direct=stats(days,replayR4(days.slice(1).map(d=>({...d,continuousLast:919,signals:signals[d.date],answer,ids:['PRICE']}))));
  assert.ok(direct.net<0 && direct.losses===1);
  assert.ok(Math.abs(seen.runs[0].net-direct.net)<1e-6);
  assert.equal(seen.r4.candidatePolicy,'R4');
  assert.equal(seen.r4.normal.candidate.losses,1);
  const record=await pastResults(ticker,{PRISM_WATCH_ROOT:root});
  assert.ok(Math.abs(record.r4.net-direct.net)<1e-6);
  assert.ok(Math.abs(record.r4.hold+24)<1e-9);
  // Without verified answers there is no R4 result, and the R3 study stays.
  save('blind/'+dates[1]+'/answer',{answer:{...answer,entryFactor:1.1},web:false,model:'gpt-6-luna',effort:'max'});
  const rejected=await read();
  assert.equal(rejected.r4,undefined);
  assert.equal(rejected.runs.length,4);
  assert.equal(await pastResults(ticker,{PRISM_WATCH_ROOT:join(root,'none')}),null);
});

test('investor flow keeps estimates, program and published figures apart and explains a missing store',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {flowSnapshot}=await import('../server/handlers/flow.mjs');
  const {watchSnapshot}=await import('../server/handlers/watch-summary.mjs');
  const dir=mkdtempSync(join(tmpdir(),'watch-flow-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'flows.sqlite3'), now=Date.parse('2026-12-22T11:30:00+09:00');
  assert.equal((await flowSnapshot(undefined,'010060',now)).state,'unconfigured');
  assert.equal((await flowSnapshot(file,'010060',now)).state,'missing');
  writeFileSync(file,'not a database');
  assert.equal((await flowSnapshot(file,'010060',now)).state,'invalid');
  rmSync(file);
  // The schema written by tools/swing_feed_flow.py.
  const db=new DatabaseSync(file);
  db.exec(`CREATE TABLE observations(id INTEGER PRIMARY KEY,symbol TEXT,series TEXT,business_date TEXT,date_basis TEXT,slot TEXT,observed_at TEXT,figures TEXT);
    CREATE VIEW latest AS SELECT * FROM observations AS o WHERE id=(SELECT id FROM observations WHERE symbol=o.symbol AND series=o.series
    AND business_date=o.business_date AND slot=o.slot ORDER BY observed_at DESC,id DESC LIMIT 1);`);
  assert.equal((await flowSnapshot(file,'010060',now)).state,'invalid');
  db.exec('PRAGMA application_id='+0x50464c57);
  const put=(series,day,slot,seen,figures,symbol='010060')=>db.prepare(
    'INSERT INTO observations(symbol,series,business_date,date_basis,slot,observed_at,figures) VALUES(?,?,?,?,?,?,?)')
    .run(symbol,series,day,'derived',slot,seen,JSON.stringify(figures));
  const today='2026-12-22', at=time=>today+'T'+time+':00.000+09:00';
  put('investor_estimate',today,'1',at('09:31'),{foreignQty:-1000,institutionQty:0});
  put('investor_estimate',today,'2',at('10:01'),{foreignQty:-2000,institutionQty:500});
  put('investor_estimate',today,'2',at('10:10'),{foreignQty:-2500,institutionQty:600});
  put('investor_estimate','2026-12-21','5','2026-12-21T14:31:00+09:00',{foreignQty:9,institutionQty:9});
  put('program_intraday',today,'100500',at('10:06'),{netQty:-700});
  put('program_live',today,'11:20',at('11:20'),{netQty:-900});
  put('program_live',today,'99:99',at('11:21'),{netQty:1});
  put('investor_daily','2026-12-21','',at('08:00'),{foreignQty:4000,institutionQty:0,foreignAmount:1});
  put('program_daily','2026-12-21','',at('08:01'),{netQty:1234});
  put('investor_daily','2026-12-18','','2026-12-18T16:00:00+09:00',{foreignQty:'5',institutionQty:-3});
  put('investor_daily','2026-12-24','',at('08:00'),{foreignQty:7,institutionQty:7});
  put('investor_daily',today,'','2026-12-22T15:50:00+09:00',{foreignQty:7,institutionQty:7});
  put('investor_daily','2026-12-21','',at('08:00'),{foreignQty:1,institutionQty:1},'005930');
  const seen=await flowSnapshot(file,'010060',now);
  assert.deepEqual(seen.estimates.map(r=>[r.date,r.time,r.foreign,r.institution]),
    [[today,'09:30',-1000,null],[today,'10:00',-2500,600]]);
  assert.deepEqual([seen.program.time,seen.program.net],['11:20',-900]);
  assert.deepEqual(seen.daily.map(({seen,...r})=>r),[{date:'2026-12-21',foreign:4000,institution:0,program:1234},
    {date:'2026-12-18',foreign:null,institution:-3,program:null}]);
  assert.deepEqual(await flowSnapshot(file,'123456',now),{state:'ok',today,estimates:[],program:null,daily:[]});
  db.close();
  // The market view carries it for an enrolled symbol only, and nothing else does.
  writeFileSync(join(dir,'symbols.json'),JSON.stringify({'010060':'OCI홀딩스'}));
  mkdirSync(join(dir,'010060'));
  const saved=process.env.PRISM_FLOW_STORE;
  process.env.PRISM_FLOW_STORE=join(dir,'none');
  t.after(()=>{if(saved===undefined)delete process.env.PRISM_FLOW_STORE;else process.env.PRISM_FLOW_STORE=saved;});
  const get=async view=>(await watchSnapshot(dir,new URLSearchParams({ticker:'010060',view}))).body.watch;
  assert.deepEqual((await get('market-intelligence')).flow,{state:'missing'});
  assert.equal((await get('paper-policy')).flow,undefined);
});
