import {importSimulationRuns} from '../tools/import_simulation_runs.mjs';
import {providerRuns} from '../dashboard/swing/policy-lab/v3-runs.mjs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, rmSync, existsSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {createRun} from '../server/handlers/simulation-runs.mjs';
import {orderPlanVersion} from '../tools/agent_order_plans.mjs';
import {LUNA_MODEL, LUNA_EFFORT} from '../dashboard/swing/policy-lab/runtime/v3-decisions.mjs';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {createPrismLocalStore, closePrismLocalStores} from '../tools/prism_local_store.mjs';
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
  process.env.PRISM_STORAGE_ROOT = root;
  t.after(() => {
    closePrismLocalStores();
    if (prior == null) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = prior;
    rmSync(root, {recursive:true, force:true});
  });
  const server = createLocalDashboardServer();
  const request = (url, method = 'GET', host = '127.0.0.1') => new Promise(resolve => {
    server.emit('request', {url, method, headers:{host}}, {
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
  assert.equal((await request(base+'live-policy')).data.policy.name,run.result.policy.name);
  assert.equal((await request(base+'live-status')).data.series.length,2);
  assert.deepEqual((await request(base+'market-intelligence')).data,{view:'market-intelligence',ticker});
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

test('MI publication filter hides unverified captures and preserves restored provenance', async t => {
  const {request,save} = setup(t);
  await save('prism_market_intelligence_reports',{ticker,report_date:day,phase:'preopen',intakeId:'unverified',
    sections:[{summary:'hidden'}]});
  await save('prism_market_intelligence_archive',{ticker,report_date:day,reconstructed_at:day+'T12:00:00Z'});
  const {data} = await request(base+'market-intelligence');
  assert.equal(data.report,undefined);
  assert.equal(data.archive.report_date,day);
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
  const globals = {
    location, window:{addEventListener(name,fn) { change = fn; }},
    document:{querySelector:key=>elements[key],querySelectorAll:()=>tabs,
      createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag)},
    ResizeObserver: class { constructor(fn) { resize = fn; } observe() {} disconnect() {} },
    fetch:async url => {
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
  assert.equal(find('svg').length,1);
  click('분봉');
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
  assert.match(content.textContent,/2026-11-23 주/);
  for (const tab of tabs.slice(1)) {
    location.hash = tab.hash;
    await change();
    assert.doesNotMatch(content.textContent,/읽지 못했습니다/);
    if (tab.dataset.tabId === 'market-intelligence') {
      assert.match(content.textContent,/기업 공시·뉴스/);
      assert.match(content.textContent,/출처 · 공시 원문 · DART · example.org/);
    }
  }
  assert.match(content.textContent,/실전 적용 정책은 미확인/);
  elements['#ticker'].value = '010120';
  await elements['#ticker'].onchange();
  assert.match(content.textContent,/저장된 모의 실행이 없습니다/);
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

test('visible report maps stored section IDs and projects only source attribution', async t => {
  const {request,save} = setup(t);
  await save('prism_market_intelligence_reports',report);
  const {data,text} = await request(base+'market-intelligence');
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
