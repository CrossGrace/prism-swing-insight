import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {createPrismLocalStore,closePrismLocalStores} from '../tools/prism_local_store.mjs';
import {digest} from '../tools/local_market_intelligence_verification.mjs';
import {sessions} from '../tools/krx_sessions_2026.mjs';

const date = '2026-12-16', ticker = 'KR.010060', origin = 'http://127.0.0.1';
const path = '/api/agent-decisions?mode=paper&ticker=010060&date='+date;
const days = sessions.slice(-21,-1), previous = days.at(-1);
const asOf = '2026-12-15T23:40:00.000000Z', future = '2026-12-15T23:40:00.000001Z';
const section = id => ({id,summary:id+' facts',sources:[{url:'https://example.org/doc'}]});
const row = (kind,day,entity=ticker) => ({
  id:digest([kind,day,entity]),kind,entity,day,slot:'daily',source:'DAILY',vintage:digest(day),
  captured:asOf,available:asOf,inserted:asOf,quality:'complete',origin:'reconstructed',
  payload:{phase:'preopen', [kind==='summary'?'content':'sections']:[section('company')]}
});
const bar = (day,entity=ticker) => ({...row('series',day,entity),origin:'late',slot:'1d',source:'ohlcv',
  payload:{provider:'KIS',price_basis:entity===ticker?'unadjusted':'index_reported',
    open:10,high:40,low:5,close:10+days.indexOf(day),volume:1}});

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(),'paper-context-'));
  t.after(async () => {closePrismLocalStores(); await rm(root,{recursive:true,force:true});});
  const calls = [], reads = [];
  const data = {current:[],previous:[],issues:[],history:[],bars:[],change:()=>{}};
  function snapshot(route,params) {
    reads.push({route,params});
    const v = {api:1,schema:1,lane:'archive',pit:false,date,asOf};
    if (route === 'today') Object.assign(v,{current:data.current,previous:data.previous,issues:data.issues,
      currentNext:null,previousNext:null,issuesNext:null});
    else Object.assign(v,{items:(route==='chart'?data.bars:data.history).filter(r=>r.entity===params.entity),itemsNext:null});
    data.change(v,route,params);
    return JSON.stringify(v);
  }
  const paper = {enabled:true,contextMode:'cumulative-v1',policy:'offline',asOf,clock:()=>Date.parse(asOf),
    store:createPrismLocalStore({root}),maxAgeMs:1800000,env:{PRISM_MI_LANE:'archive',PRISM_MI_PORT:'12345'},
    get:async (port,route,params)=>Object.assign(Readable.from([Buffer.from(snapshot(route,params))]),
      {statusCode:200,headers:{'content-type':'application/json'}}),
    decide:async input=>{
      calls.push(input);
      return {action:'WAIT',company:'test',market:'test',sector:'test',rationale:'test',evidence_ids:[input.coverage.anchor]};
    }};
  const app = createLocalDashboardServer({paper});
  const post = (url=path)=>new Promise(resolve=>app.emit('request',Object.assign((async function*(){})(),{
    method:'POST',url,headers:{origin,host:'127.0.0.1'}
  }),{writeHead(){},end:b=>resolve(JSON.parse(b))}));
  return {paper,calls,reads,data,post,snapshot,app};
}

test('partial reports, multiple prior summaries, market and sector survive independently',async t=>{
  const {calls,data,post,reads}=await setup(t);
  const stock=row('stock',date);
  stock.quality='partial';
  stock.payload.sections.push(section('sector'),{...section('policy'),sources:[]});
  data.current=[stock,{...row('market',date,'GLOBAL'),payload:{phase:'preopen',indicators:[
    {id:'SP500',observationDate:'2026-12-14',source:'FRED',value:5},
    {id:'DGS2',observationDate:date,source:'FRED',value:9,status:'stale'}]}}];
  data.previous=days.slice(-3).map(d=>row('summary',d));
  data.issues=[{day:date,at:asOf,job:digest('failed'),status:'missing'}];
  data.bars=[bar(previous,'INDEX.KOSPI')];
  const output=await post();
  assert.equal(output.opinion?.action,'WAIT');
  assert.equal(output.pit,false);
  assert.deepEqual(output.coverage.missing,['candles','indicators']);
  assert.equal(output.coverage.gaps.collection,'INCOMPLETE');
  const e=calls[0].evidence;
  assert.equal(e.filter(x=>x.kind==='summary').length,3);
  assert.equal(e[0].quality,'partial');
  assert.equal(e[0].facts.length,2);
  assert.equal(e[1].facts.length,1);
  assert.equal(e.at(-1).basis,'index_reported');
  assert.ok(!JSON.stringify(output).includes('example.org'));
  assert.equal(reads.length,6);
  assert.ok(reads.every(r=>r.params.asOf===asOf));
  assert.deepEqual(await post(),output);
  assert.equal(calls.length,1);
  data.current[0].payload.sections[0].summary='changed';
  assert.equal((await post()).code,'PAPER_CONFLICT');
  assert.equal(calls.length,1);
});

test('no reports required for prior finalized candle, exact contiguous indicators',async t=>{
  const {calls,data,post}=await setup(t);
  data.bars=days.map(d=>bar(d)).reverse();
  const output=await post();
  assert.equal(output.opinion?.action,'WAIT');
  assert.deepEqual(output.coverage.missing,['market','sector','tickerReport','summaries']);
  assert.deepEqual(calls[0].evidence.filter(r=>r.kind==='indicator').map(r=>r.facts[0].value),[27,19.5]);
});

test('closed session history with a gap never silently fills a moving average',async t=>{
  const {calls,data,post}=await setup(t);
  data.bars=days.slice(-6).map(d=>bar(d));
  data.bars[3].payload.daily_finality={status:'provisional'};
  assert.ok((await post()).coverage.missing.includes('indicators'));
  assert.equal(calls[0].evidence.length,5);
});

test('previous raw report is last known, never re-dated, current chart may be unavailable',async t=>{
  const {calls,data,post,paper}=await setup(t);
  const old=row('stock',previous);
  old.captured=previous+'T17:00:00+09:00';
  data.history=[old];
  const get=paper.get;
  paper.get=(p,r,a)=>r==='chart'?Promise.reject(Error('PRIVATE')):get(p,r,a);
  const result=await post();
  assert.equal(result.coverage.gaps[ticker],'MI_TRANSPORT');
  assert.equal(calls[0].evidence[0].freshness,'last_known');
  assert.equal(calls[0].evidence[0].day,previous);
  assert.equal(calls[0].evidence[0].ageMs,56400000);
});

test('microsecond cutoff, nested future citations and late insertions never supply evidence',async t=>{
  const {calls,data,post}=await setup(t);
  const unsafe=row('stock',date);
  unsafe.payload.sections[0].sources.push({url:'https://example.org/private',publishedAt:future});
  data.current=[unsafe];
  data.bars=[{...bar(previous),inserted:future}];
  data.previous=[{...row('summary',previous),receiptAt:future}];
  assert.equal((await post()).code,'MI_FUTURE');
  assert.equal(calls.length,0);
  data.bars=[bar(previous)];
  const first=await post();
  assert.deepEqual(calls[0].evidence.map(r=>r.kind),['candle']);
  unsafe.payload.sections[0].summary='tomorrow';
  assert.deepEqual(await post(),first);
  assert.equal(calls.length,1);
});

test('empty, stale, foreign, sector-only and malformed inputs cannot invent issuer evidence',async t=>{
  const {data,calls,post}=await setup(t);
  assert.equal((await post()).code,'MI_NO_TICKER_EVIDENCE');
  data.previous=[row('summary',days.at(-2))];
  assert.equal((await post()).code,'MI_STALE_TICKER');
  data.previous=[];
  data.current=[row('stock',date,'KR.010120'),{...row('stock',date),payload:{phase:'preopen',sections:[section('sector')]}}];
  assert.equal((await post()).code,'MI_NO_TICKER_EVIDENCE');
  data.current[1].payload.sections=[{...section('company'),sources:[{url:'https://name:PRIVATE@example.org'}]}];
  assert.equal((await post()).code,'MI_NO_USABLE_FACT');
  assert.equal(calls.length,0);
});

test('app gates remain authoritative, including explicit retrospective refusal',async t=>{
  const {data,calls,post,paper}=await setup(t);
  data.bars=[bar(previous)];
  assert.equal((await post(path+'&contextMode=cumulative-v1')).code,'INVALID_REQUEST');
  for (const [field,value,code] of [['lane','fixture','MI_FIXTURE'],['pit',true,'MI_FIXTURE'],
    ['decisionEligible',false,'MI_UNSEALED'],['asOf',future,'MI_ASOF']]) {
    data.change=v=>v[field]=value;
    assert.equal((await post()).code,code);
  }
  data.change=()=>{};
  paper.requireObserved=true;
  assert.equal((await post()).code,'MI_UNSEALED');
  paper.requireObserved=false;
  paper.policy='point-b-research-v2';
  assert.equal((await post()).code,'MI_UNSEALED');
  paper.clock=()=>Date.parse(date+'T08:50:00+09:00');
  assert.equal((await post()).code,'PAPER_WINDOW');
  assert.equal(calls.length,0);
});

test('loopback dashboard POST through archive HTTP GETs on disposable ports',async t=>{
  const {app,paper,snapshot,data,calls}=await setup(t);
  indicatorFixture(data);
  const reader=createServer((req,res)=>{
    const u=new URL(req.url,origin);
    assert.equal(req.method,'GET');
    assert.ok(['/v1/today','/v1/history','/v1/chart','/v1/indicators'].includes(u.pathname));
    res.setHeader('Content-Type','application/json');
    res.end(snapshot(u.pathname.slice(4),Object.fromEntries(u.searchParams)));
  });
  for (const server of [reader,app]) {
    try { await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok)); }
    catch (err) {if (err.code==='EPERM') return t.skip('sandbox denied listen'); throw err;}
    t.after(()=>server.close());
  }
  delete paper.get;
  paper.env.PRISM_MI_PORT=String(reader.address().port);
  const base=origin+':'+app.address().port;
  const res=await fetch(base+path,{method:'POST',headers:{origin:base},signal:AbortSignal.timeout(5000)});
  assert.equal(res.status,200);
  assert.equal(calls[0].coverage.indicators[ticker].ma1,'ready');
  assert.equal((await res.json()).opinion.action,'WAIT');
  assert.equal(calls.length,1);
});

test('issuer summary alone from the previous KRX session is explicitly last-known',async t=>{
  const {calls,data,post}=await setup(t);
  data.previous=[row('summary',previous)];
  const output=await post();
  assert.equal(output.opinion?.action,'WAIT');
  assert.deepEqual(output.coverage.lastKnown,['tickerReport','summaries']);
  assert.equal(calls[0].evidence[0].origin,'reconstructed');
});

test('an independent sector source and a recent DART filing work without DAILY',async t=>{
  const {calls,data,paper,post}=await setup(t);
  paper.sector='SECTOR.SOLAR';
  data.current=[{...row('stock',date),source:'dart',payload:{filings:[{id:'20261216000001',title:'filing'}]}},
    {...row('sector',date,paper.sector),source:'perplexity',payload:{results:[{title:'sector',url:'https://example.org/s'}]}}];
  assert.equal((await post()).opinion.action,'WAIT');
  assert.deepEqual(calls[0].evidence.map(r=>r.kind),['stock','sector']);
});

test('mixed basis, gaps and another index cannot create a ticker average',async t=>{
  const {calls,data,post}=await setup(t);
  data.bars=days.slice(-5).map(d=>bar(d));
  data.bars[0].payload.price_basis='adjusted';
  data.bars.push(bar(previous,'INDEX.KOSDAQ'));
  const output=await post();
  assert.ok(output.coverage.missing.includes('indicators'));
  assert.ok(!calls[0].evidence.some(r=>r.kind==='indicator'));
});

test('newer unavailable article invalidates its whole citation group only',async t=>{
  const {calls,data,post}=await setup(t);
  const r=row('stock',date);
  r.payload.sections.push({...section('sector'),sources:[{url:'https://example.org/a'},
    {url:'https://example.org/b',publishedAt:future}]});
  data.current=[r];
  assert.equal((await post()).opinion.action,'WAIT');
  assert.equal(calls[0].evidence[0].quality,'partial');
  assert.deepEqual(calls[0].evidence[0].facts.map(f=>f.section),['company']);
});

test('post-cutoff inserts cannot affect an earlier paper request or create a conflict',async t=>{
  const {calls,data,post}=await setup(t);
  data.bars=[bar(previous)];
  const before=await post();
  data.current=[{...row('stock',date),inserted:future}];
  data.previous=[{...row('summary',previous),available:future}];
  assert.deepEqual(await post(),before);
  assert.equal(calls.length,1);
});

test('asset attribution is bound to the saved request and cannot be silently changed',async t=>{
  const {calls,data,post}=await setup(t);
  data.current=[row('stock',date)];
  assert.equal((await post()).opinion.action,'WAIT');
  data.current[0].payload.provider='other';
  assert.equal((await post()).code,'PAPER_CONFLICT');
  assert.equal(calls.length,1);
});

function indicatorFixture(data, change = () => {}) {
  const version='mi-daily-indicators-read-v1';
  const config={ma_method:'simple_moving_average',ma_periods:[5,20,60,120],
    ichimoku:{conversion:9,base:26,span_b:52,displacement_sessions:26},
    macd:{fast:12,slow:26,signal:9,ema_seed:'first_full_period_sma'},
    rsi:{period:14,signal_period:9,method:'wilder_rma',signal_method:'sma_of_rsi',flat_value:50}};
  const configHash=digest(config);
  data.bars=days.slice(-5).map((d,i)=>{
    const r=bar(d);
    r.payload.session={calendar_source:'KRX',calendar_revision:'a',calendar_quality:'complete',sequence:i};
    return r;
  });
  const latest=data.bars.at(-1);
  const point=(name,value)=>({ready:value!==null,value,readiness:value===null?'warming_up':'ready',
    captured_at:asOf,available_at:asOf,t:asOf,source_quality:'complete',
    source_revision:digest([version,'ohlcv','KIS','late','unadjusted',configHash,name,
      data.bars.map(r=>r.id),latest.payload.session]),
    plot_source_date:previous,plot_date:previous,plot_status:'same_day',displacement_sessions:0});
  const meta={version,config,source:'ohlcv',provider:'KIS',origin:'late',priceBasis:'unadjusted'};
  data.change=(v,route)=>{
    if (route!=='indicators') return;
    const item={...meta,config_hash:configHash,d:previous,bar_quality:'complete',vintage:latest.vintage,
      raw:{open:10,high:40,low:5,close:29,volume:1},points:{ma1:point('ma1',27),ma2:point('ma2',null),
        ichimoku_conversion:point('ichimoku_conversion',null)}};
    Object.assign(v,meta,{entity:ticker,configHash,inputReadiness:'session_calendar_verified',items:[item]});
    change(v,item,item.points.ma1);
  };
}

test('v1 indicator revision reaches paper input despite absent GLOBAL, warmup stays missing',async t=>{
  const {data,post,calls,reads}=await setup(t);
  indicatorFixture(data);
  const output=await post();
  assert.equal(output.opinion.action,'WAIT');
  const req=calls[0];
  assert.equal(req.coverage.currentGlobal,'missing');
  assert.equal(req.coverage.indicators[ticker].ma2,'warming_up');
  assert.deepEqual(reads.filter(r=>r.route==='indicators').map(r=>r.params),[
    {entity:ticker,source:'ohlcv',provider:'KIS',origin:'late',priceBasis:'unadjusted',
      from:previous,to:previous,asOf,limit:'1'}]);
  const points=req.evidence.filter(e=>e.kind==='indicator');
  assert.equal(points.length,1);
  assert.equal(points[0].facts[0].value,27);
  assert.equal(points[0].facts[0].name,'ma1');
  assert.match(points[0].sourceRevision,/^[a-f0-9]{64}$/);
  assert.equal(points[0].day,previous);
  assert.equal(points[0].source,'ohlcv');
  assert.equal(points[0].basis,'unadjusted');
  assert.equal(points[0].inputOrigin,'late');
  assert.ok(!JSON.stringify(req).includes('calendar_source'));
});

test('bad indicator never replaces independently usable candles or falls back to local SMA',async t=>{
  for (const change of [
    (v,i,p)=>p.decisionEligible=false,(v,i,p)=>p.stale=true,(v,i)=>i.failed=true,
    (v,i,p)=>p.available_at=future,(v,i,p)=>p.plot_date=date,(v,i,p)=>p.source_revision='f'.repeat(64),
    (v,i,p)=>p.value=270,(v,i,p)=>p.ready=false,(v,i,p)=>p.source_quality='partial',
    (v,i)=>i.priceBasis='adjusted',(v,i)=>i.vintage='wrong',(v,i)=>i.raw.close=42,
    v=>v.configHash='e'.repeat(64),v=>v.items=[]
  ]) {
    const {data,post,calls}=await setup(t);
    indicatorFixture(data,change);
    const result=await post();
    assert.equal(result.opinion?.action,'WAIT');
    assert.ok(!calls[0].evidence.some(r=>r.kind==='indicator'),String(change));
    assert.ok(calls[0].coverage.missing.includes('indicators'));
  }
});

test('prior-close evidence requires actual receipt, all inputs, and contiguous sessions',async t=>{
  for (const corrupt of [r=>r.inserted=future,r=>r.payload.session.sequence=9,
    r=>r.payload.session.calendar_revision='changed',r=>r.origin='reconstructed']) {
    const {data,post,calls}=await setup(t);
    indicatorFixture(data);
    corrupt(data.bars[1]);
    assert.equal((await post()).opinion.action,'WAIT');
    assert.equal(calls[0].coverage.indicators[ticker].ma1,'unverified');
    assert.ok(!calls[0].evidence.some(e=>e.kind==='indicator'));
  }
  const {data,post,calls,reads}=await setup(t);
  indicatorFixture(data);
  data.bars.at(-1).inserted=future;
  assert.equal((await post()).code,'MI_FUTURE');
  assert.equal(calls.length,0);
  assert.ok(!reads.some(r=>r.route==='indicators'));
});

test('indicator route outage preserves valid candle and records the gap',async t=>{
  const {data,paper,post,calls}=await setup(t);
  indicatorFixture(data);
  const get=paper.get;
  paper.get=(port,route,params)=>route==='indicators'?Promise.reject(Error('private')):get(port,route,params);
  assert.equal((await post()).opinion.action,'WAIT');
  assert.equal(calls[0].coverage.gaps[ticker+'.indicators'],'MI_TRANSPORT');
  assert.equal(calls[0].coverage.indicators[ticker].response,'unavailable');
  assert.ok(!calls[0].evidence.some(e=>e.kind==='indicator'));
});
