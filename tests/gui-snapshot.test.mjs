import {importSimulationRuns} from '../tools/import_simulation_runs.mjs';
import {providerRuns} from '../dashboard/swing/policy-lab/v3-runs.mjs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, rmSync, existsSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {marketPresentation} from '../server/handlers/gui-snapshot.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {createRun} from '../server/handlers/simulation-runs.mjs';
import {orderPlanVersion} from '../tools/agent_order_plans.mjs';
import {LUNA_MODEL, LUNA_EFFORT} from '../dashboard/swing/policy-lab/runtime/v3-decisions.mjs';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {createPrismLocalStore, closePrismLocalStores, readDashboardSnapshot} from '../tools/prism_local_store.mjs';
import {candles, eventKey, groupBars, selectionLoader} from '../dashboard/swing/gui/model.mjs';

const ticker = '010060', day = '2026-11-26', warmup = '2026-11-25';
const bars = low => [['090000',100000,100000,low,100000,1000],['090100',100000,120000,100000,110000,1000],
  ['151900',100000,100000,100000,100000,1000]];
const dataset = {version: 1, ticker, validationStart: day, sessions: [[warmup,bars(100000)],[day,bars(94000)]]};
const id = '11111111-1111-1111-1111-111111111111';
const base = '/api/gui/v1/snapshot?ticker=' + ticker + '&view=';
function setup(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'gui-test-'));
  const prior = process.env.PRISM_STORAGE_ROOT;
  const port = process.env.PRISM_MI_PORT;
  delete process.env.PRISM_MI_PORT;
  process.env.PRISM_STORAGE_ROOT = root;
  t.after(() => {
    closePrismLocalStores();
    if (port !== undefined) process.env.PRISM_MI_PORT = port;
    if (prior == null) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = prior;
    rmSync(root, {recursive:true, force:true});
  });
  const server = createLocalDashboardServer();
  const request = (url, method = 'GET', host = '127.0.0.1') => new Promise(resolve => {
    server.emit('request', {url, method, headers:{host,origin:'http://'+host}}, {
      writeHead(status, headers) { Object.assign(this, {status, headers}); },
      end(body) { resolve({status:this.status, headers:this.headers, text:String(body),
        data:this.headers['content-type'].includes('json') ? JSON.parse(body) : null}); },
    });
  });
  const store = createPrismLocalStore({root});
  const save = (table, row) => store(table, {}, {method:'POST',body:JSON.stringify(row)});
  return {request, save, db:path.join(root,'4_local_database','prism.sqlite')};
}

test('private shell, host, GET allowlist and missing store without bootstrap', async t => {
  const {request,db} = setup(t);
  const html = (await request('/')).text;
  assert.equal(html.match(/data-tab-id=/g).length,5);
  assert.doesNotMatch(html,/fixture|policy-lab|synthetic/);
  for (const file of ['app.mjs','model.mjs','styles.css']) assert.equal((await request('/gui/'+file)).status,200);
  assert.equal((await request(base+'live-status','GET','example.org')).status,403);
  assert.equal((await request(base+'live-status','POST')).status,405);
  for (const suffix of ['other','paper-policy&run=bad','live-status&ticker=010120','live-status&write=1'])
    assert.equal((await request(base+suffix)).status,400);
  assert.equal((await request(base+'live-status')).status,503);
  assert.equal(existsSync(db),false);
});

test('actual createRun through isolated SQLite and GET preserves independent order, fill and exit ledgers', async t => {
  const {request,save,db} = setup(t);
  const run = createRun(dataset,{policy:{...POINT_A.policy,entryMode:'restingLadder'},scope:'all',
    start:day,end:day,initialCapital:10000000});
  await save('prism_minute_datasets',{id:'a'.repeat(64),ticker,dataset});
  await save('prism_simulation_runs',{id,owner_id:'local',...run});
  const hidden = id.replace('1','2');
  await save('prism_simulation_runs',{id:hidden,owner_id:'other',...run});
  closePrismLocalStores();
  const before = readFileSync(db);
  const {data} = await request(base+'paper-policy');
  assert.equal(data.runs.length,1);
  assert.equal(data.orders.length,run.result.orders.length);
  assert.equal(data.fills.length,run.result.events.length);
  assert.ok(data.fills.some(x=>x.side==='buy') && data.fills.some(x=>x.side==='sell'));
  assert.ok(data.exits.length);
  assert.equal(data.orders[0].time,null);
  assert.equal(data.orders[0].side,'buy');
  assert.equal(eventKey(data.orders[0]),day+'090000');
  assert.equal(eventKey(data.exits[0]),day+run.result.trades[0].exit);
  assert.equal(data.fills[0].reason,run.result.events[0].reason);
  assert.equal(data.fills[0].links.length,0);
  assert.equal((await request(base+'paper-policy&run='+hidden)).status,404);
  assert.equal((await request((base+'paper-policy&run='+id).replace(ticker,'010120'))).status,404);
  const live = (await request(base+'live-policy&run='+id)).data;
  assert.deepEqual(live.policy,data.policy);
  assert.deepEqual(live.orders,data.orders.filter(row => row.date === day));
  assert.deepEqual(live.close,run.result.metrics.dailyEquity.at(-1));
  assert.equal((await request(base+'live-status')).data.series.length,2);
  assert.equal((await request(base+'market-intelligence')).status,503);
  assert.deepEqual((await request(base+'agentic-decision')).data.decisions,[]);
  assert.deepEqual(readFileSync(db),before);
});

test('Agentic links need the saved ID and a matching visible source, with no ON substitution', async t => {
  const {request,save} = setup(t);
  const row = {ticker,target_date:day,version:'A1-v2',mode:'observed',opinion:{action:'AVOID',rationale:'reason'}};
  const decisionId = [row.version,row.mode,ticker,day].join(':');
  await save('prism_simulation_runs',{id,owner_id:'local',summary:{ticker,start:day,end:day},
    result:{version:2,orders:[{date:day,pauseDecisionIds:[decisionId,'unknown']}],
      agentComparison:{records:[row],missing:[],on:{net:null},off:{net:100}}}});
  const missing = (await request(base+'paper-policy')).data;
  assert.equal(missing.orders[0].links[0].decisionIndex,null);
  assert.equal(missing.fills,null);
  assert.equal(missing.orders[0].side,null);
  assert.equal(JSON.stringify(missing).includes('"net":'), false);
  await save('prism_agent_daily_decisions',row);
  const saved = (await request(base+'paper-policy')).data;
  const links = saved.orders[0].links;
  assert.equal(saved.decisions[links[0].decisionIndex].rationale,'reason');
  assert.equal(links[1].decisionIndex,null);
});

test('KST aggregation and malformed source rejection', () => {
  const minutes = candles(dataset.sessions);
  assert.equal(groupBars(minutes,'date').length,2);
  assert.equal(groupBars(minutes,'week').length,1);
  assert.equal(groupBars(minutes,'week')[0].low,94000);
  assert.deepEqual(candles([[day,[['090000',1,1,null,1]]]]),[]);
  assert.deepEqual(candles([[day,bars(94000)],[day,bars(94000)]]),[]);
});

test('stale success and failures cannot replace newer symbol or auth state', async () => {
  const seen = [], pending = [];
  const load = selectionLoader(data=>seen.push(data.ticker),error=>seen.push(error),
    (url,options)=>new Promise(resolve=>pending.push({resolve,options})));
  const a = {ticker,view:'live-status'}, b = {...a,ticker:'010120'};
  const first = load(a), second = load(b);
  assert.equal(pending[0].options.signal.aborted,true);
  assert.equal(pending[0].options.method,'GET');
  pending[1].resolve(Response.json(b));
  await second;
  pending[0].resolve(Response.json(a));
  await first;
  for (const response of [new Response(null,{status:401}),new Response(null,{status:503}),Response.json(b)]) {
    const result = load(a);
    pending.at(-1).resolve(response);
    await result;
  }
  assert.deepEqual(seen,[b.ticker,'auth','not-ready','mismatch']);
});

test('archived V3 reference via the supported provider import keeps unavailable ledgers distinct', async t => {
  const {request,save} = setup(t);
  const reference = new URL('../dashboard/swing/policy-lab/v3-provider-reference.json',import.meta.url);
  const {ticker, period, rows} = JSON.parse(readFileSync(reference,'utf8'));
  const runs = importSimulationRuns({file:'runs.json',content:JSON.stringify({
    schema:'prism-provider-runs-v1',runs:providerRuns(ticker,period,rows),
  })},'local');
  for (const run of runs) {
    await save('prism_simulation_runs',run);
    const {data} = await request(base+'paper-policy&run='+run.id);
    assert.equal(data.fills?.length ?? null,run.result.provider.hasLedger ? run.result.events.length : null);
    assert.equal(data.exits?.length ?? null,run.result.provider.hasLedger ? run.result.trades.length : null);
    assert.equal(data.series.length,0);
  }
});

test('unconfigured GUI does not fall back to old local archives or captures', async t => {
  const {request,save} = setup(t);
  await save('prism_market_intelligence_reports',{ticker,report_date:day,phase:'preopen',intakeId:'unverified',
    sections:[{summary:'hidden'}]});
  await save('prism_market_intelligence_archive',{ticker,report_date:day,reconstructed_at:day+'T12:00:00Z'});
  const {status,data} = await request(base+'market-intelligence');
  assert.equal(status,503);
  assert.deepEqual(data,{state:'unavailable'});
  assert.match((await request('/index.html')).text,/prism-mi-reader/);
  assert.equal((await request('/api/market-intelligence?ticker=010060','PATCH')).status,405);
});

test('GUI mount, bar and marker interaction at mobile and desktop container widths', async t => {
  // DOM contract only. Does not measure CSS, text fit, or native touch hit testing.
  const {request,save} = setup(t);
  const run = createRun(dataset,{policy:{...POINT_A.policy,entryMode:'restingLadder'},scope:'all',
    start:day,end:day,initialCapital:10000000});
  await save('prism_simulation_runs',{id,owner_id:'local',...run});
  await save('prism_market_intelligence_reports', report);
  let width = 320, resize, change;
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.style = {};
      this.attrs = {};
    }
    get clientWidth() { return width; }
    append(...items) { this.children.push(...items); }
    prepend(item) { this.children = [item,...this.children.filter(c=>c!==item)]; }
    replaceChildren() { this.children = []; this.text = ''; }
    set textContent(value) { this.replaceChildren(); this.text = value; }
    get textContent() { return (this.text ?? '') + this.children.map(item => item.textContent).join(''); }
    setAttribute(key,value) { this.attrs[key] = value; }
    all() { return [this,...this.children.flatMap(child => child.all())]; }
  }
  const elements = Object.fromEntries(['#ticker','#refresh','#content','h1'].map(key => [key,new Element(key)]));
  elements['#ticker'].value = ticker;
  const tabs = ['paper-policy','live-status','agentic-decision','market-intelligence','live-policy']
    .map(tabId=>Object.assign(new Element('a'),{hash:'#/'+tabId,dataset:{tabId}}));
  const redirects = [];
  const location = {hash:tabs[0].hash, replace:target=>redirects.push(target)};
  let marketResponse;
  const globals = {
    location, window:{addEventListener(name,fn) { change = fn; }},
    document:{querySelector:key=>elements[key],querySelectorAll:()=>tabs,
      createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag)},
    ResizeObserver: class { constructor(fn) { resize = fn; } observe() {} disconnect() {} },
    fetch:async url => {
      if (marketResponse && new URL(url,'http://localhost').searchParams.get('view') === 'market-intelligence')
        return Response.json({ticker,view:'market-intelligence',...marketResponse});
      const {data,status} = await request(url);
      return Response.json(data,{status});
    },
  };
  for (const [key,value] of Object.entries(globals)) {
    const saved = Object.getOwnPropertyDescriptor(globalThis,key);
    t.after(()=>{ if (saved) Object.defineProperty(globalThis,key,saved); else delete globalThis[key]; });
    globalThis[key] = value;
  }
  await import('../dashboard/swing/gui/app.mjs');
  await new Promise(resolve=>setImmediate(resolve));
  const content = elements['#content'];
  const find = tag => content.all().filter(el=>el.tag===tag);
  const click = label => find('button').find(btn=>btn.textContent===label).onclick();
  assert.equal(content.children[0].className,'trade-board');
  const journal=content.children.at(-1);
  assert.equal(journal.className,'trade-journal');
  assert.equal(journal.all().filter(el=>el.tag==='button').length,run.result.events.length);
  assert.match(journal.textContent,/체결 후 보유/);
  assert.match(journal.textContent,/수수료/);
  assert.equal(find('svg').length,3);
  assert.equal(find('path').length,run.result.events.length);
  assert.match(content.textContent,/누적 수익률/);
  assert.match(content.textContent,/매수 합계/);
  assert.match(content.textContent,/매도 합계/);
  find('button').filter(b=>b.textContent==='분봉').at(-1).onclick();
  assert.match(content.textContent,/09:00|15:19/);
  width = 1200;
  resize();
  const combined = find('g').find(marker => marker.textContent === '+'
    && marker.children[0].attrs.cy === 232);
  assert.ok(combined);
  combined.onclick();
  const first = content.textContent;
  assert.match(first,/매도 체결/);
  combined.onclick();
  assert.notEqual(content.textContent,first);
  assert.match(content.textContent,/기록 번호/);
  click('주봉');
  assert.match(content.textContent,/주간 종가/);
  assert.equal(find('path').length,run.result.events.length);
  click('일봉');
  click('분봉');
  assert.match(content.textContent,/분봉 3개/);
  find('button').filter(b=>b.textContent==='주봉').at(-1).onclick();
  assert.match(content.textContent,/2026-11-23 주/);
  for (const tab of tabs.slice(1)) {
    location.hash = tab.hash;
    await change();
    if (tab.dataset.tabId === 'market-intelligence') {
      for (const response of [undefined, await marketFixture(save), await marketFixture(save,true),
        {mi:{lane:'fixture',pit:false,current:[],previous:[],issues:[],chart:[]}}]) {
        marketResponse = response;
        await change();
        assert.match(content.textContent,/시황을 읽지 못했습니다/);
        assert.doesNotMatch(content.textContent,/일일 해설|일일 종목 요약|봉인 원문|공시 요약|보관 자료/);
      }
      marketResponse = undefined;
    } else assert.doesNotMatch(content.textContent,/읽지 못했습니다/);
  }
  assert.match(content.textContent,/계좌 정보/);
  assert.doesNotMatch(content.textContent,/모의 정책|모의 실행|마지막 종가/);
  elements['#ticker'].value = '010120';
  await elements['#ticker'].onchange();
  assert.doesNotMatch(content.textContent,/모의 실행/);
  const [summary] = importSimulationRuns({file:'summary.json',content:JSON.stringify({
    summary:{ticker:'010120',name:'summary',start:day,end:day,count:5},result:{version:2},
  })},'local');
  await save('prism_simulation_runs',summary);
  location.hash = '#/paper-policy';
  await change();
  assert.match(content.textContent,/요약 기준 완료 거래 5건/);
  assert.match(content.textContent,/체결 미확인/);
  assert.match(content.textContent,/청산 미확인/);
  assert.doesNotMatch(content.textContent,/(체결|청산) 0/);
  const hashes = ['#dashboard','#results','#results/'+id,'#results/v3-S00','#editor','#editor/'+id,
    '#research/v3','#research/v3/policy','#paper-trading/history','#agentic-decision/point-b',
    '#applied','#intelligence','#market-intelligence'];
  for (const hash of hashes) {
    location.hash = hash;
    await change();
  }
  assert.deepEqual(redirects,hashes.map(hash=>'/index.html'+hash));
  assert.match((await request('/policy-lab/index.html')).text,/url=\/index.html#editor/);
  assert.match((await request('/index.html')).text,/id="result-detail"/);
});

const report = {ticker, report_date:day, phase:'preopen', collected_at:day+'T08:25:00+09:00',
  available_at:day+'T08:30:00+09:00', provider:'archive-test',
  sections:[{id:'company',summary:'공시 요약',sources:[
    {title:'공시 원문',source:'DART',date:day,url:'https://example.org/article?private=omitted'},
    {title:'별도 자료',url:'javascript:alert(1)'},
  ]}]};

test('legacy report projection maps section IDs and projects only source attribution', async t => {
  const {save} = setup(t);
  await save('prism_market_intelligence_reports',report);
  const data = await readDashboardSnapshot((_db,read)=>marketPresentation(read,ticker,Date.now()));
  const text = JSON.stringify(data);
  const [section] = data.report.sections;
  assert.equal(section.title,'기업 공시·뉴스');
  assert.equal(section.summary,'공시 요약');
  assert.deepEqual(section.sources[0],{title:'공시 원문',source:'DART',date:day,host:'example.org'});
  assert.equal(section.sources[1].host,null);
  assert.doesNotMatch(text,/javascript:|private=omitted/);
});

test('standard summary-only and partial imports keep missing ledgers distinct from native zero trades', async t => {
  const {request,save} = setup(t);
  const summary = {ticker,name:'summary',start:day,end:day,count:5};
  const trade = {id:'1',date:day,entry:'090000',exitDate:day,exit:'090100',buy:100,sell:110,net:10};
  for (const trades of [undefined,[trade]]) {
    const content = JSON.stringify({summary,result:{version:2,trades}});
    const [run] = importSimulationRuns({file:'summary.json',content},'local');
    await save('prism_simulation_runs',run);
    const {data} = await request(base+'paper-policy&run='+run.id);
    assert.equal(data.completedCount,5);
    assert.equal(data.fills,null);
    assert.equal(data.exits?.length ?? null,trades ? 1 : null);
  }
  const native = createRun({...dataset,sessions:[[warmup,bars(100000)],[day,bars(100000)]]},
    {policy:{...POINT_A.policy,entryMode:'restingLadder'},scope:'all',start:day,end:day,initialCapital:10000000});
  await save('prism_simulation_runs',{id,owner_id:'local',...native});
  const {data} = await request(base+'paper-policy&run='+id);
  assert.deepEqual(data.fills,[]);
  assert.deepEqual(data.exits,[]);
});

test('native capitalLadder plan uses resting buy orders without assigning imported directions', async t => {
  const {request,save} = setup(t);
  const policy = POINT_A.policy;
  const plan = {ticker,target_date:day,mode:'retrospective',version:orderPlanVersion(policy),
    model:LUNA_MODEL,effort:LUNA_EFFORT,as_of:day+'T08:59:59+09:00',completed_at:day+'T15:00:00+09:00',
    evidence:[{id:'macro:known',availableAt:day+'T08:40:00+09:00'}],
    opinion:{action:'ALLOW',rationale:'계획 근거',evidence_ids:['macro:known'],entryFactor:1,
      spacingFactor:1.2,weights:[14,8,10,20,18,30,0],targetFactors:[0.75,1,1.25]}};
  const run = createRun(dataset,{policy,orderPlanMode:plan.mode,scope:'all',start:day,end:day,
    initialCapital:10000000},undefined,[],[plan]);
  await save('prism_agent_daily_decisions',plan);
  await save('prism_simulation_runs',{id,owner_id:'local',...run});
  const {data} = await request(base+'paper-policy&run='+id);
  assert.equal(data.policy.entryMode,'capitalLadder');
  assert.equal(data.orders.length,6);
  assert.equal(data.orders[0].limit,96000);
  assert.ok(data.orders.every(order=>order.side==='buy' && order.sideSource==='restingLadder'));
  assert.equal(data.fills[0].shares,14);
  assert.equal(data.orders[0].links[0].decisionIndex,0);
  const imported = id.replace('1','3');
  await save('prism_simulation_runs',{id:imported,owner_id:'local',summary:run.summary,
    result:{...run.result,historySource:{kind:'import'}}});
  const external = await request(base+'paper-policy&run='+imported);
  assert.ok(external.data.orders.every(order=>order.side===null));
});

test('V3 imports distinguish absent, populated and explicitly empty trade and event ledgers', async t => {
  const {request,save} = setup(t);
  const trades = [{id:'1',date:day,entry:'090000',exit:'090100',buy:100,sell:110,net:10}];
  const events = [{id:'1',date:day,time:'090000',side:'buy',price:100,shares:1}];
  const cases = [
    [{trades}, 1, null],
    [{events}, null, 1],
    [{trades:[]}, 0, null],
    [{events:[]}, null, 0],
    [{trades:[],events:[]}, 0, 0],
    [{}, null, null],
  ];
  const rows = cases.map(([ledger],i) => ({id:'S0'+i,label:'reference',status:'REPLAYED',ledger}));
  const period = [day,day];
  const runs = providerRuns(ticker,period,rows);
  for (const [index,{result}] of runs.entries()) {
    const [,exits,fills] = cases[index];
    assert.equal(result.provider.hasTrades,exits !== null);
    assert.equal(result.provider.hasEvents,fills !== null);
  }
  for (const source of [
    {schema:'prism-swing-v3',ticker,windows:{validation:{period}},providers:{rows}},
    {schema:'prism-provider-runs-v1',runs},
  ]) {
    const saved = importSimulationRuns({file:'v3.json',content:JSON.stringify(source)},'local');
    for (const [index,run] of saved.entries()) {
      const [,exits,fills] = cases[index];
      await save('prism_simulation_runs',run);
      const {data} = await request(base+'paper-policy&run='+run.id);
      assert.equal(data.exits?.length ?? null,exits);
      assert.equal(data.fills?.length ?? null,fills);
    }
  }
});

test('legacy V3 imports cannot prove empty sub-ledgers from hasLedger alone', async t => {
  const {request,save} = setup(t);
  const event = {date:day,time:'090000',side:'buy',price:100,shares:1};
  const trade = {date:day,entry:'090000',exit:'090100',buy:100,sell:110,net:10};
  const rows = [{events:[event]}, {trades:[trade]}, {trades:[],events:[]}];
  for (const [index,ledger] of rows.entries()) {
    const result = {version:2,trades:[],events:[],...ledger,orders:[],
      provider:{id:'S00',status:'REPLAYED',hasLedger:true,decisions:[]}};
    const summary = {ticker,name:'legacy',start:day,end:day};
    const imported = importSimulationRuns({file:'legacy.json',content:JSON.stringify({
      schema:'prism-provider-runs-v1',runs:[{summary,result}],
    })},'local')[0];
    const stored = {id:id.replace('1',String(index+4)),owner_id:'local',summary,
      result:{...result,historySource:{kind:'import'}}};
    for (const run of [stored,imported]) {
      await save('prism_simulation_runs',run);
      const {data} = await request(base+'paper-policy&run='+run.id);
      assert.equal(data.fills?.length ?? null,index === 0 ? 1 : null);
      assert.equal(data.exits?.length ?? null,index === 1 ? 1 : null);
      assert.deepEqual(data.orders,[]);
    }
  }
});

test('native supervised replay without import flags keeps genuine zero counts', async t => {
  const {request,save} = setup(t);
  const run = createRun({...dataset,sessions:[[warmup,bars(100000)],[day,bars(100000)]]},
    {policy:{...POINT_A.policy,entryMode:'restingLadder',adaptivePricing:true},
      scope:'all',start:day,end:day,initialCapital:10000000});
  assert.equal(run.result.provider.hasLedger,true);
  await save('prism_simulation_runs',{id,owner_id:'local',...run});
  const {data} = await request(base+'paper-policy&run='+id);
  assert.deepEqual(data.fills,[]);
  assert.deepEqual(data.exits,[]);
});

// Model rows at the verified store's output boundary. Only disposable fixture tables are used.
async function marketFixture(save, missed = false) {
  const tables = {MACRO:'test_macro',REPORTS:'test_reports',ARCHIVE:'test_archive',
    DAILY_MACRO:'test_daily_macro',DAILY_REPORTS:'test_daily_reports'};
  const date = missed ? '2025-12-11' : '2025-12-10';
  const sealed = {id:'sealed',report_date:'2025-12-10',phase:'preopen',sourceClass:'observed',
    intakeId:'private-id',available_at:'2025-12-09T23:05:00.000Z'};
  const indicator = {id:'DGS10',label:'미국 국채 금리',source:'FRED',value:0,unit:'%',
    receiptId:'private-id',url:'https://example.org/internal'};
  await save(tables.MACRO,{...sealed,stage:'08',captured_at:'2025-12-09T23:00:00.000Z',indicators:[indicator]});
  await save(tables.REPORTS,{...sealed,ticker,collected_at:'2025-12-09T23:01:00.000Z',
    sections:[{id:'company',summary:'봉인 원문'}]});
  const daily = {id:'daily',report_date:date,phase:'late',available_at:date+'T01:01:00.000Z'};
  const source = {title:'시장 자료 https://example.org/private-id',url:'https://example.org/article?private-id',date};
  const macro = {...daily,captured_at:date+'T01:00:00.000Z',stage:'summary',
    executive_summary:{generatedAt:date+'T00:59:00.000Z',provider:'Perplexity',
      items:[{id:'overnight',text:'일일 해설',sources:[source]}]}};
  await save(tables.DAILY_MACRO,macro);
  await save(tables.DAILY_MACRO,{...daily,id:'refresh',stage:'numbers',captured_at:date+'T02:00:00.000Z',
    available_at:date+'T02:01:00.000Z',indicators:[indicator]});
  const briefing = {...daily,ticker,stage:'briefing',provider:'Perplexity',collected_at:date+'T01:00:00.000Z',
    sections:[{id:'company',summary:'일일 종목 요약',sources:[source]}]};
  await save(tables.DAILY_REPORTS,briefing);
  await save(tables.DAILY_REPORTS,{...briefing,id:'other',ticker:'010120',available_at:date+'T02:00:00.000Z',sections:[]});
  await save(tables.DAILY_MACRO,{...macro,id:'future',available_at:date+'T06:00:00.000Z'});
  return readDashboardSnapshot((_db,read) => marketPresentation(read,ticker,Date.parse(date+'T03:00:00Z'),tables));
}

test('verified presentation keeps sealed and daily rows separate, including summary refresh time', async t => {
  const {save} = setup(t);
  const data = await marketFixture(save);
  assert.equal(data.macro.sourceClass,'observed');
  assert.equal(data.macro.indicators[0].value,0);
  assert.deepEqual(data.macro.items,[]);
  assert.equal(data.report.sections[0].summary,'봉인 원문');
  assert.equal(data.dailyReport.sourceClass,'editorial');
  assert.equal(data.dailyReport.sections[0].summary,'일일 종목 요약');
  assert.equal(data.dailyMacro.captured_at,'2025-12-10T02:00:00.000Z');
  assert.equal(data.dailyMacro.summary.available_at,'2025-12-10T01:01:00.000Z');
  assert.equal(data.dailyMacro.items[0].sources[0].host,'example.org');
  assert.doesNotMatch(JSON.stringify(data),/private-id|https?:|receiptId|intakeId/);
});

test('daily-only date does not inherit prior sealed publications or claim observed input', async t => {
  const {save} = setup(t);
  const data = await marketFixture(save,true);
  assert.equal(data.macro,undefined);
  assert.equal(data.report,undefined);
  assert.equal(data.dailyMacro.report_date,'2025-12-11');
  assert.equal(data.dailyReport.report_date,'2025-12-11');
  assert.equal(data.dailyMacro.sourceClass,'editorial');
  assert.doesNotMatch(JSON.stringify(data),/observed"|봉인 원문/);
});

test('root MI refuses local editorial tables even when populated', async t => {
  const {request,save} = setup(t);
  const available_at = '2025-12-10T03:00:00.000Z';
  const row = {id:'editorial',phase:'late',report_date:'2025-12-10',available_at};
  const sources = [{date:'2025-12-09',title:'공시 자료',url:'https://example.invalid/hidden'}];
  await save('prism_mi_daily_macro',{...row,captured_at:available_at,stage:'summary',executive_summary:{
    provider:'Perplexity',generatedAt:'2025-12-10T02:59:00.000Z',items:[{id:'overnight',text:'해설',sources}],
  }});
  await save('prism_mi_daily_reports',{...row,ticker,stage:'briefing',provider:'Perplexity',collected_at:available_at,
    sections:[{id:'company',summary:'일일 자료',sources}]});
  const {status,data} = await request(base+'market-intelligence');
  assert.equal(status,503);
  assert.deepEqual(data,{state:'unavailable'});
  assert.deepEqual((await request(base+'agentic-decision')).data.decisions,[]);
});

test('OCI board is opt-in, separates tickers and does not overwrite a saved replay', async () => {
  const {attachBoard} = await import('../server/handlers/oci-board.mjs');
  const env = {PRISM_OCI_BOARD_ROOT:'/missing'};
  const ok = fields => ({status:200,body:{ticker,view:'paper-policy',runs:[],...fields}});
  assert.equal((await attachBoard(ok(),{})).body.oci, undefined);
  assert.equal((await attachBoard(ok({ticker:'010120'}),env)).body.oci, undefined);
  assert.equal((await attachBoard(ok({selected:id}),env)).body.oci, undefined);
  assert.deepEqual((await attachBoard(ok(),env)).body.oci, {study:null});
});

test('price study matches the ordered daily ledger and has no execution authority', async () => {
  const {priceStudy} = await import('../server/handlers/oci-board.mjs');
  const m = {net:0,drawdown:0,count:0,wins:0,losses:0,trades:[],private:1};
  const pair = {base:m,trial:m};
  const report = {from:warmup,to:day,days:2,mode:'PRICE_ONLY_RESEARCH',decisionEligible:false,
    observedAgentReturn:null,missing:[],invalid:[],actions:{ALLOW:0,WAIT:1,AVOID:0},
    normal:pair,stress:pair,lastFive:pair};
  const row = {date:day,action:'WAIT',risk:'MEDIUM',base:0,trial:0,why:'https://example.invalid/test',
    buy:[],sells:[],fills:[],baseFills:[],private:1};
  const result = priceStudy(report,[row]);
  assert.equal(result.scenarios.normal.trial.payoff,null);
  assert.doesNotMatch(JSON.stringify(result),/private|https:/);
  for (const patch of [{decisionEligible:true},{mode:'PAPER_ONLY'},{days:3},{observedAgentReturn:1}])
    assert.throws(()=>priceStudy({...report,...patch},[row]));
  for (const patch of [{trial:1},{action:'ALLOW'},{date:warmup}])
    assert.throws(()=>priceStudy(report,[{...row,...patch}]));
});

test('reference and price projections enforce scope, storage cutoff and field allowlists', async () => {
  const {dbView,boardStatus} = await import('../server/handlers/oci-board.mjs');
  const t = day+'T00:00:00.000001+00:00';
  const item = {market_date:day,scope:'GLOBAL',origin:'reconstructed',inserted_at:t,
    available_at:t,items:[{section:'overnight',text:'ok',private:true}]};
  const env = {as_of:t,symbol:ticker,decisionEligible:false,status:'partial',lane:'archive',origin:'reference'};
  const show = patch => dbView({...env,blocks:[{...item,...patch}]},'intelligence',t);
  assert.doesNotMatch(JSON.stringify(show({})),/private/);
  for (const patch of [{scope:'KR.010120'},{inserted_at:t.replace('001+','002+')},{available_at:'bad'}])
    assert.throws(()=>show(patch));
  const p = {open:'10',low:'9',high:'12',close:'11',volume:'0',day,available_at:t,first_seen_at:t,end:t};
  const prices = patch => dbView({...env,origin:'receipt',interval:'1d',count:1,gaps:[],points:[{...p,...patch}]},'market',t);
  assert.equal(prices({}).prices[0].close,11);
  assert.throws(()=>prices({open:null}));
  const status = {date:day,updated:t,rows:['collect','verify','decision'].map(task=>({task,status:'CLOSED'})),
    plan:{action:'ALLOW',buys:[],sells:[],private:true}};
  assert.equal(boardStatus(status,day).plan,null);
  assert.throws(()=>boardStatus(status,warmup));
  status.rows[2].status='PAPER_READY';
  assert.equal(boardStatus(status,day).plan.action,'ALLOW');
  assert.doesNotMatch(JSON.stringify(boardStatus(status,day)),/private/);
});

test('on-demand minute detail is restricted to the exact OCI study calendar', async t => {
  const {studySession} = await import('../server/handlers/oci-board.mjs');
  const {writeFileSync} = await import('node:fs');
  const dir = mkdtempSync(path.join(tmpdir(),'gui-study-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const write = (file,data) => writeFileSync(path.join(dir,file),JSON.stringify(data));
  const m = {net:0,drawdown:0,count:0,wins:0,losses:0,trades:[]};
  const pair = {base:m,trial:m};
  write('result.json',{from:warmup,to:day,days:2,mode:'PRICE_ONLY_RESEARCH',decisionEligible:false,
    observedAgentReturn:null,missing:[],invalid:[],actions:{ALLOW:0,WAIT:1,AVOID:0},
    normal:pair,stress:pair,lastFive:pair});
  write('daily-plans.json',[{date:day,action:'WAIT',risk:'MEDIUM',base:0,trial:0,buy:[],sells:[],fills:[],baseFills:[]}]);
  const env = {PRISM_OCI_BOARD_ROOT:dir,PRISM_OCI_STUDY:dir};
  const read = fields => studySession(new URLSearchParams({view:'paper-policy',ticker,date:day,...fields}),env);
  const minutes = dataset;
  write('minutes.json',minutes);
  assert.deepEqual((await read()).body.bars,minutes.sessions[1][1]);
  assert.equal((await read({ticker:'010120'})).status,400);
  assert.equal((await read({run:id})).status,400);
  assert.equal((await read({date:'2025-01-01'})).status,404);
  write('minutes.json',{...minutes,synthetic:true});
  assert.equal((await read()).status,404);
  write('minutes.json',{...minutes,sessions:minutes.sessions.toReversed()});
  assert.equal((await read()).status,404);
});

test('pattern comparison requires a matching fixed control and omits private source fields',async()=>{
  const {patternStudy}=await import('../server/handlers/oci-board.mjs');
  const m={net:12,drawdown:5,count:1,wins:1,losses:0,trades:[{}],private:true};
  const keys=['drop','pattern','rebound','flow'];
  const group=Object.fromEntries(['base',...keys].map(k=>[k,m]));
  const study={from:warmup,to:day,days:[{date:day}],scenarios:{normal:{base:m},stress:{base:m}}};
  const x={at:600,methods:Object.fromEntries(keys.map(k=>[k,[7,'private']]))};
  const doc={mode:'PATTERN_REPLAY',decisionEligible:false,from:warmup,to:day,split:day,
    scenarios:{normal:group,stress:group,early:group,late:group},signals:{[day]:[x]}};
  const view=patternStudy(doc,study);
  assert.deepEqual(view.days[0].checks[0].levels,[7,7,7,7]);
  assert.doesNotMatch(JSON.stringify(view),/private/);
  assert.throws(()=>patternStudy({...doc,decisionEligible:true},study));
  assert.throws(()=>patternStudy({...doc,signals:{[day]:[x,x]}},study));
  assert.throws(()=>patternStudy(doc,{...study,scenarios:{normal:{base:{...m,net:0}}}}));
});

test('investment display totals count fills only and distinguish missing, flat and unpriced data',async()=>{
  const {paperRuns,fillTotals}=await import('../dashboard/swing/gui/model.mjs');
  const fills=[{side:'buy',shares:2,price:100},{side:'buy',shares:1,price:97},
    {side:'sell',shares:2,price:110,amount:219.99}];
  assert.deepEqual(fillTotals(fills),{buy:{shares:3,amount:297},sell:{shares:2,amount:219.99}});
  assert.equal(fillTotals(null),null);
  assert.equal(fillTotals([{...fills[0],shares:null}]),null);
  assert.equal(fillTotals([]).sell.shares,0);
  const [run,other]=paperRuns({runs:[{id},{id:'other'}],selected:id,fills,capital:1000,
    daily:[{date:warmup,equity:1000},{date:day,equity:750}],series:dataset.sessions});
  assert.equal(run.prices[1].low,94000);
  assert.equal(run.curve[1].net,-25);
  assert.equal(other.fills,undefined);
  assert.equal(other.curve,undefined);
});

test('OCI separates each book and never substitutes a control fill for unavailable replay detail',async()=>{
  const {paperRuns}=await import('../dashboard/swing/gui/model.mjs');
  const f={time:'09:01',side:'buy',qty:4,price:110};
  const study={from:warmup,to:day,scenarios:{normal:{base:{net:1},trial:{net:2}}},
    days:[{date:day,base:1,trial:2,baseFills:[f],fills:[]}]};
  const [base,trial,drop]=paperRuns({oci:{study,pattern:{scenarios:{normal:{drop:{net:3}}}}}});
  assert.deepEqual(base.fills,[{date:day,time:'090100',side:'buy',price:110,shares:4,reason:null}]);
  assert.deepEqual(trial.fills,[]);
  assert.equal(trial.curve.at(-1).net,2);
  assert.equal(drop.net,3);
  assert.equal(drop.fills,undefined);
  assert.equal(drop.curve,undefined);
});

test('pattern overlays require matching settlement and expose only confirmed display fields',async()=>{
  const {patternLedger}=await import('../server/handlers/oci-board.mjs');
  const {comparison}=await import('../tools/pointb_compare.mjs');
  const {prepared}=await import('../tools/pointb_session.mjs');
  const source={...dataset,validationStart:'2026-11-27',sessions:[...dataset.sessions,
    ['2026-11-27',bars(80000)]]};
  const report=comparison(source,{[day]:[],'2026-11-27':[]});
  const days=prepared(source);
  const {fills,curve}=patternLedger(days,report,'drop');
  assert.ok(fills.length>0);
  assert.deepEqual(Object.keys(fills[0]),['date','time','side','price','shares','reason']);
  assert.equal(curve.length,3);
  assert.ok(Math.abs(curve.at(-1).net-report.scenarios.normal.drop.net)<1e-6);
  report.scenarios.normal.drop.net++;
  assert.throws(()=>patternLedger(days,report,'drop'));
});

test('journal matches split fills through final liquidation, preserving open and missing outcomes',async()=>{
  const {journalGroups}=await import('../dashboard/swing/gui/model.mjs');
  const buy={date:warmup,side:'buy',price:100,shares:3};
  const sell={date:day,side:'sell',price:110,shares:2};
  const fills=[buy,{...buy,shares:1},sell,sell,{...buy,date:day}];
  const trade={opened:warmup,closed:day,net:8,pnl:32};
  const [open,closed]=journalGroups({fills,settlements:[trade]});
  assert.deepEqual(open.balances,[3]);
  assert.equal(open.pnl,undefined);
  assert.deepEqual(closed.balances,[3,4,2,0]);
  assert.equal(closed.pnl,32);
  assert.equal(closed.net,8);
  for (const settlements of [[],[{...trade,closed:warmup}],[trade,trade]]) {
    const rows=journalGroups({fills,settlements});
    assert.ok(rows.every(g=>g.dayOnly && g.pnl==null && !g.balances));
    assert.equal(rows.flatMap(g=>g.rows).length,5);
  }
});

test('journal requires campaign and exit linkage before showing stored run profit',async()=>{
  const {journalGroups}=await import('../dashboard/swing/gui/model.mjs');
  const buy={date:warmup,side:'buy',price:100,shares:3,campaignId:'a'};
  const sell={date:day,time:'090100',side:'sell',price:95,shares:3,campaignId:'a',realizedPnl:-16};
  const fills=[buy,{...buy,campaignId:'b'},sell];
  const exit={id:'a',exitDate:day,exit:'090100',shares:3,net:-5.3};
  const [open,closed]=journalGroups({fills,exits:[exit]});
  assert.equal(open.pnl,null);
  assert.equal(closed.pnl,-16);
  assert.equal(closed.net,-5.3);
  assert.equal(journalGroups({fills,exits:[exit,exit]})[1].pnl,null);
  assert.equal(journalGroups({fills,exits:[{...exit,shares:4}]})[1].net,null);
  assert.equal(journalGroups({fills:[buy,{...sell,realizedPnl:null}],exits:[exit]})[0].pnl,null);
});

test('weekly chart groups only observed sessions and keeps the real dates of fills',async()=>{
  const {chartFrames}=await import('../dashboard/swing/gui/model.mjs');
  const days=[
    {date:'2026-12-29',open:22,high:33,low:20,close:30},
    {date:'2026-12-31',open:30,high:36,low:26,close:32},
    {date:'2027-01-01',open:32,high:34,low:19,close:29},
    {date:'2027-01-04',open:30,high:31,low:28,close:29},
  ];
  const {weeks,levels,byDate}=chartFrames(days);
  assert.deepEqual(weeks[0],{week:'2026-12-28',date:'2026-12-29',open:22,high:36,low:19,close:29});
  assert.equal(weeks.length,2);
  assert.equal(byDate.get('2027-01-01'),weeks[0].week);
  assert.equal(byDate.has('2026-12-30'),false);
  assert.equal(byDate.get('2027-01-04'),weeks[1].week);
  assert.deepEqual(levels.slice(0,4).map(l=>l.frame),['week','date','date','key']);
  assert.equal(days[0].week,undefined);
});

test('price zoom keeps the anchor in view at both edges and near the pointer',async()=>{
  const {chartWindow}=await import('../dashboard/swing/gui/model.mjs');
  const rows=Array.from({length:67},(_,i)=>i);
  for (const size of [Infinity,120,45,24,15,8,5,3]) {
    for (const i of [0,1,22,50,66]) for (const fraction of [0,.25,.5,.9,1]) {
      const {visible,start}=chartWindow(rows,size,i,fraction);
      assert.ok(visible.includes(i));
      assert.equal(visible.length,Math.min(size,67));
      assert.equal(visible[0],start);
    }
  }
  assert.equal(chartWindow(rows,5,33,.25).visible[1],33);
  assert.deepEqual(chartWindow([],5,0),{start:0,visible:[]});
});

test('OCI R3 requires its exact paper config, hourly decisions, fills and settlement',async t=>{
  const {attachBoard}=await import('../server/handlers/oci-board.mjs');
  const {paperRuns,journalGroups}=await import('../dashboard/swing/gui/model.mjs');
  const {comparison}=await import('../tools/pointb_compare.mjs');
  const {prepared,stats}=await import('../tools/pointb_session.mjs');
  const {researchReplay}=await import('../tools/point_b_agentic.mjs');
  const {writeFileSync,mkdirSync}=await import('node:fs');
  const dir=mkdtempSync(path.join(tmpdir(),'r3-board-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(path.join(dir,'paper'));
  const write=(file,value)=>writeFileSync(path.join(dir,file),JSON.stringify(value));
  const end='2026-11-27';
  const data={...dataset,validationStart:end,sessions:[[warmup,bars(100000)],[day,bars(80000)],[end,bars(100000)]]};
  const report=comparison(data,{[day]:[],[end]:[]});
  const days=prepared(data);
  const c={dip:10,gap:.625,take:[7,9,11],hour:'pattern',weight:[15,15,15,15,20,20,0],strength:1};
  const op={status:'ALLOW',entryDip:10,spacing:c.gap,weights:c.weight,targets:c.take};
  const plans={[day]:op,[end]:op}, amendments={[day]:[],[end]:[]};
  const run=researchReplay(days,new Map(Object.entries(plans)),false,{changes:new Map(Object.entries(amendments))});
  const final=stats(days,run);
  assert.ok(final.count>0);
  const audit={c,plans,amendments,fills:run.events,audit:{final},private:'hidden'};
  const active={name:'OCI-20261219-R3',firstDay:'2026-12-21',mode:'PAPER_ONLY',decisionEligible:false,symbol:ticker,c};
  const pair=key=>({base:report.scenarios[key].base,trial:report.scenarios[key].base});
  write('minutes.json',data);
  write('result.json',{from:warmup,to:end,days:3,mode:'PRICE_ONLY_RESEARCH',decisionEligible:false,
    observedAgentReturn:null,missing:[],invalid:[],actions:{ALLOW:0,WAIT:2,AVOID:0},
    normal:pair('normal'),stress:pair('stress'),lastFive:pair('late')});
  write('daily-plans.json',[day,end].map(date=>({date,action:'WAIT',risk:'MEDIUM',base:pair('normal').base.net,
    trial:pair('normal').base.net,buy:[],sells:[],fills:[],baseFills:[]})));
  write('paper/pattern-comparison.json',report);
  write('active.json',active);
  write('audit.json',audit);
  const env={PRISM_OCI_BOARD_ROOT:dir,PRISM_OCI_STUDY:dir};
  const read=async()=>paperRuns((await attachBoard({status:200,body:{ticker,view:'paper-policy'}},env)).body);
  assert.equal((await read()).length,6);
  env.PRISM_OCI_R3=dir;
  const runs=await read();
  assert.equal(runs.length,7);
  assert.equal(runs[0].id,'base');
  const r=runs.find(x=>x.id==='r3');
  assert.equal(r.net,final.net);
  assert.equal(r.latest,null);
  assert.equal(journalGroups(r).length,final.count);
  assert.equal(r.fills.length,run.events.length);
  assert.doesNotMatch(JSON.stringify(r),/hidden|entryDip|cash/);
  const latest={policy:active.name,mode:'PAPER_ONLY',decisionEligible:false,status:'MARKED',date:active.firstDay,
    from:active.firstDay,updated:'2026-12-21T15:26:00+09:00',candidate:{totals:{net:3}},fixed:{totals:{net:1}}};
  write('latest.json',latest);
  assert.equal((await read()).find(x=>x.id==='r3').latest.candidate,3);
  for(const patch of [{fills:[]},{plans:{}},{amendments:{}},{audit:{final:{...final,net:99}}}]){
    write('audit.json',{...audit,...patch});
    assert.equal((await read()).length,6);
  }
  write('audit.json',audit);
  write('active.json',{...active,decisionEligible:true});
  assert.equal((await read()).length,6);
});

test('OCI daily history distinguishes failed verification from a verified WAIT and strips private fields',async()=>{
  const {boardStatus}=await import('../server/handlers/oci-board.mjs');
  const rows=['collect','verify','decision'].map(task=>({task,status:'FAILED'}));
  const history=[{date:'2026-12-21',status:'FAILED',reason:'VERIFY_FAILED',action:'ALLOW',error:'private'},
    {date:'2026-12-18',status:'PAPER_READY',action:'WAIT',risk:'LOW',completed:'2026-12-18T08:43:00+09:00',
      rationale:'ok',warning:'risk',prompt:'private'}];
  const show=items=>boardStatus({date:'2026-12-21',updated:'2026-12-21T08:46:00+09:00',rows,history:items},'2026-12-21');
  const view=show(history);
  assert.equal(view.history[0].reason,'VERIFY_FAILED');
  assert.equal(view.history[1].action,'WAIT');
  const inputs={mode:'REFERENCE',today:6,prior:7,history:3};
  assert.deepEqual(show([{...history[1],inputs:{...inputs,prompt:'private'}}]).history[0].inputs,inputs);
  assert.equal(show([{...history[1],inputs:{...inputs,history:-1}}]).history[0].inputs,undefined);
  assert.doesNotMatch(JSON.stringify(view),/private|ALLOW/);
  assert.throws(()=>show([{...history[0],date:'2026-12-22'}]));
  assert.throws(()=>show([history[1],history[1]]));
});

test('the selected paper day never inherits a later account or fill, even across missing decisions',async()=>{
  const {paperDay}=await import('../dashboard/swing/gui/model.mjs');
  const first='2026-12-18',gap='2026-12-21',last='2026-12-22';
  const fills=[{date:last,side:'sell'},{date:first,side:'buy'}];
  const book={historyThrough:first,missingDecisions:[gap],date:last,net:1.7,equity:1010,cash:1010,
    mark:120,shares:0,fills,count:2};
  const held={date:first,net:1,equity:1005,cash:900,shares:1,mark:105,count:1};
  assert.deepEqual(paperDay(book,held),{...held,historical:true,missing:false,fills:[fills[1]]});
  const middle=paperDay(book,{...held,date:gap,mark:111,equity:1011,net:1.1});
  assert.deepEqual(middle.fills,[fills[1]]);
  assert.equal(middle.net,1.1);
  assert.equal(middle.missing,true);
  assert.equal(middle.historical,false);
  assert.equal(paperDay(book,{date:last}).equity,1010);
  assert.equal(paperDay(book,{date:last}).count,2);
  const partial=paperDay({...book,fills:[fills[0]]},{date:first});
  for(const key of ['count','cash','shares','net','equity'])assert.equal(partial[key],null);
});

test('selected model orders only the separate historical menu, retaining actual source labels',async()=>{
  const {preferredPaperRuns}=await import('../dashboard/swing/gui/model.mjs');
  const known=['Luna 6','Astra 6.3'].map((name,i)=>({name,id:'model'+i}));
  const data={forward:{policy:'s1'},decisionModel:{model:'model1',models:known,effort:'high'}};
  const rows=[{id:'normal-legacy',policy:'r4',name:'R4 | Astra 6.3 High'},
    {id:'normal-s1-0',policy:'s1',name:'S1 | Luna 6 Max'},
    {id:'normal-s1-1',policy:'s1',name:'S1 | Astra 6.3 Low'},
    {id:'stress-s1-1',policy:'s1',name:'S1 | Astra 6.3 Low · 비용 상승'}];
  assert.equal(preferredPaperRuns(rows,data)[0],rows[2]);
  assert.equal(rows[2].name,'S1 | Astra 6.3 Low');
  data.decisionModel.model='model0';
  assert.equal(preferredPaperRuns(rows,data)[0],rows[1]);
  assert.equal(preferredPaperRuns(rows,{})[0],rows[0]);
});

test('health counts faults apart from warnings and never calls empty preopen books a fault',async()=>{
  const {healthTally}=await import('../dashboard/swing/gui/health.mjs');
  const row=(state,reason='checked')=>({state,reason});
  const empty=row('warn','emptyBook');
  const quotes={'034830':empty,'012800':empty,'009270':empty,'010060':empty};
  const seen=healthTally({state:'error',issues:5,rows:{...quotes,account:row('warn','incomplete'),disk:row('ok')}});
  assert.equal(seen.state,'warn');
  assert.equal(seen.text,'시스템 주의 5건');
  assert.match(seen.note,/빈 호가 4건/);
  const fault=healthTally({state:'error',issues:6,rows:{...quotes,storage:row('error'),fixed:{...row('error'),recoveredAt:'x'}}});
  assert.equal(fault.text,'시스템 장애 1건 · 주의 4건');
  // A quote that failed for any other reason keeps the server's verdict.
  assert.equal(healthTally({state:'error',rows:{...quotes,'012800':row('warn','staleBook')}}).state,'error');
  assert.equal(healthTally({state:'warn',rows:{disk:row('warn')}}).text,'시스템 주의 1건');
  assert.equal(healthTally({state:'ok',rows:{disk:row('ok')}}).text,'시스템 정상');
  for(const lost of [null,{state:'error',stale:true,rows:quotes},{state:'ok'}]) assert.equal(healthTally(lost).text,'시스템 미확인');
});

test('paper supplements distinguish reconstruction from preopen fallback and name the real input cutoff',async()=>{
  const {decisionSupplements}=await import('../dashboard/swing/gui/oci-view.mjs');
  const lines=[];
  const ui={panel:title=>{lines.push(title);return {};},add:(_,tag,text)=>lines.push(text)};
  for(const empty of [undefined,[]])assert.equal(decisionSupplements(ui,empty),undefined);
  assert.deepEqual(lines,[]);
  const record={date:'2026-12-21',completed:'2026-12-22T10:43:15Z',through:'2026-12-18',
    kind:'RECONSTRUCTED',modelLabel:'Luna 6 · max',action:'WAIT',risk:'LOW',applied:true,
    rationale:'판단 근거',warning:'위험 안내',private:'hidden'};
  const card=decisionSupplements(ui,[record,{...record,kind:'PRICE_ONLY',date:'2026-12-23',
    completed:'2026-12-23T08:47:30+09:00',through:'2026-12-22',applied:false,modelLabel:'Astra 6.3 · low'}]);
  assert.equal(card.className,'paper-supplements');
  const text=lines.join(' ');
  assert.match(text,/모의 전용.*정기 장전 판단 원본/);
  assert.match(text,/2026-12-21 · 사후 재구성.*모의 원장 반영 · 보류 · 위험 낮음/);
  assert.match(text,/실제 생성 2026-12-22 19:43:15 KST · Luna 6 · max.*2026-12-18까지의 가격과 거래량만 사용/);
  assert.match(text,/판단 근거.*위험 안내/);
  assert.match(text,/2026-12-23 · 장전 가격·거래량 보완.*모의 원장 미반영/);
  assert.match(text,/실제 생성 2026-12-23 08:47:30 KST · Astra 6.3 · low.*2026-12-22까지/);
  assert.doesNotMatch(text,/hidden|undefined|장전 모의 판단 기록/);
});

test('OCI decision history names index closes only from the recorded inputs',async()=>{
  const {boardStatus}=await import('../server/handlers/oci-board.mjs');
  const {decisionHistory}=await import('../dashboard/swing/gui/oci-view.mjs');
  const rows=['collect','verify','decision'].map(task=>({task,status:'FAILED'}));
  const date='2026-12-21';
  function text(mode,indexClose){
    const record={date,status:'PAPER_READY',action:'WAIT',risk:'LOW',completed:date+'T08:43:00+09:00',
      inputs:{mode,today:0,prior:0,history:2,indexClose,indexCloses:{private:true}}};
    const {history}=boardStatus({date,updated:date+'T08:46:00+09:00',rows,history:[record]},date);
    assert.doesNotMatch(JSON.stringify(history),/private/);
    const lines=[];
    decisionHistory({panel:()=>({}),add:(_,tag,text)=>lines.push(text)},history);
    return lines.join(' ');
  }
  assert.match(text('PRICE_INDEX',true),/가격·거래량과 지수 종가/);
  assert.match(text('REFERENCE',true),/지수 종가.*당일 요약/);
  assert.doesNotMatch(text('REFERENCE','true'),/지수 종가/);
  assert.match(text('PRICE_ONLY'),/가격·거래량만 사용/);
});
