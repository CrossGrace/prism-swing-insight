import {test} from 'node:test';
import {createPreview} from './fixtures/ws0013-preview.mjs';
import {existsSync, readFileSync, rmSync} from 'node:fs';
import assert from 'node:assert/strict';
import http from 'node:http';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {miSnapshot} from '../server/handlers/mi-reader.mjs';
import {metadata} from '../dashboard/swing/gui/mi-view.mjs';
import {selectionLoader} from '../dashboard/swing/gui/model.mjs';

const asOf = '2025-12-09T15:05:01.123456+00:00', date = '2025-12-10';
const common = {api:1, schema:1, lane:'archive', pit:false, asOf, date};
const row = {day:date, entity:'KR.010060', source:'DAILY', vintage:'version1', origin:'reconstructed',
  captured:'2025-12-08T15:05:01.000000+00:00', available:asOf, quality:'partial', slot:'daily'};
const today = {...common, current:[
  {...row, kind:'market', entity:'GLOBAL', payload:{indicators:[{id:'VIXCLS',value:0,source:'FRED'}]}},
  {...row, kind:'sector', entity:'THEME.sun', payload:{results:[{title:'<img>',snippet:'업종 기사',url:'https://example.invalid/private?key=hidden'}]}},
  {...row, kind:'stock', payload:{phase:'reconstructed',sections:[{id:'company',summary:'기업 자료'}]}},
], previous:[{...row, day:'2025-12-09',kind:'summary',payload:{content:{items:[{text:'지난 요약'}]}}}],
issues:[{target:'GLOBAL',status:'blocked',reason:'quota'}], previousNext:20, currentNext:null};
const chart = {...common,items:[{...row,kind:'series', day:'2025-12-09',slot:'1d',
  payload:{open:2,high:4,low:1,close:3,volume:0,provider:'source-test'}}]};
const env = {PRISM_MI_PORT:'18765',PRISM_MI_LANE:'archive'};
const base = 'view=market-intelligence&ticker=010060';
const snapshot = (extra='',config=env) => miSnapshot(new URLSearchParams(base+extra),config);

function stub(t, respond = path => path.startsWith('/v1/today?') ? today : chart) {
  const calls = [];
  t.mock.method(http,'get',(options, callback) => {
    calls.push(options);
    const data = respond(options.path);
    const reply = Readable.from([Buffer.from(JSON.stringify(data))]);
    reply.statusCode = data.statusCode ?? 200;
    reply.headers = {'content-type':'application/json'};
    callback(reply);
    return new EventEmitter();
  });
  return calls;
}

test('strict opt-in, fixed endpoints, credentials stripped, cutoff pinned across calls', async t => {
  const calls = stub(t);
  for (const port of ['', '0','65536','123abc','http://localhost','123/','-1'])
    assert.equal((await snapshot('',{...env,PRISM_MI_PORT:port})).status,503);
  for (const extra of ['&url=https://invalid','&ticker=010120','&offset=1000001','&series=../','&date=2025-02-29','&date=2999-01-01'])
    assert.equal((await snapshot(extra)).status,400);
  assert.equal(calls.length,0);
  const {body} = await snapshot();
  assert.equal(body.mi.pit,false);
  assert.doesNotMatch(JSON.stringify(body),/private|hidden/);
  assert.equal(body.mi.previous[0].day,'2025-12-09');
  assert.equal(body.mi.chart[0].payload.volume,0);
  assert.equal(calls.length,2);
  for (const c of calls) {
    assert.equal(c.hostname,'127.0.0.1');
    assert.equal(c.port,'18765');
    assert.deepEqual(c.headers,{Host:'127.0.0.1:18765'});
    assert.equal(c.agent,false);
    assert.ok(c.signal instanceof AbortSignal);
  }
  assert.equal(new URLSearchParams(calls[1].path.split('?')[1]).get('asOf'),asOf);
  await snapshot('&date=2025-12-09');
  assert.equal(new URLSearchParams(calls[2].path.split('?')[1]).get('asOf'),'2025-12-09T14:59:59.999999+00:00');
});

test('no fallback on unavailable, oversize, future, cross-stock, mock or inconsistent evidence', async t => {
  let data;
  stub(t,()=>data);
  for (data of [{statusCode:302},{statusCode:503},{...today,api:2},{...today,pit:true},{...today,date:'2025-12-09'},
    {...today,lane:'fixture'}, {...today,current:Array(101).fill(today.current[0])},
    {...today,current:[{...today.current[2],entity:'KR.010120'}]},
    {...today,current:[{...today.current[2],available:'2025-12-10T15:00:00Z'}]},
    {...today,current:[{...today.current[2],available:'2025-12-09T15:05:01.123457+00:00'}]},
    {...today,padding:'x'.repeat(2097152)}]) assert.equal((await snapshot()).status,503);
  data = {...today,lane:'fixture',current:[],previous:[],issues:[]};
  assert.equal((await snapshot('',{...env,PRISM_MI_LANE:'fixture'})).status,503);
  for (const marker of [{origin:'fixture'},{stageMock:true},{source:'mock'},{payload:{provider:'MOCK'}},
    {payload:{sections:[{synthetic:true}]}},{payload:{origin:'fixture'}}]) {
    data = {...today,current:[{...today.current[2],...marker}]};
    assert.equal((await snapshot()).status,503);
  }
});

test('archive-only config refuses fixture data even when one endpoint switches lanes', async t => {
  let result = {...chart,lane:'fixture'};
  const calls = stub(t, path => path.startsWith('/v1/today?') ? today : result);
  assert.deepEqual(await snapshot('',{}), {status:503,body:{state:'unavailable'}});
  for (const config of [{PRISM_MI_PORT:env.PRISM_MI_PORT}, {PRISM_MI_LANE:'archive'},
    {...env,PRISM_LOCAL_PORT:env.PRISM_MI_PORT}, {...env,PRISM_MI_LANE:'fixture'}, {...env,PRISM_MI_LANE:'mock'}])
    assert.deepEqual(await snapshot('',config), {status:503,body:{state:'unavailable',reason:'mi_archive_config'}});
  assert.equal(calls.length,0);
  for (const bad of [result,{...chart,items:[{...chart.items[0],origin:'fixture'}]},
      {...chart,items:[{...chart.items[0],payload:{close:123,provider:'MOCK'}}]}]) {
    result = bad;
    const {body} = await snapshot('',{...env,PRISM_MI_LANE:'archive'});
    assert.equal(body.mi.lane,'archive');
    assert.equal(body.mi.chart,null);
    assert.deepEqual(body.mi.previous,today.previous);
  }
});

test('superseded dates and series ignore late success and failure even if transport ignores abort', async () => {
  const pending = [], seen = [];
  const load = selectionLoader(data=>seen.push(data.mi.series),()=>seen.push('error'),
    ()=>new Promise((resolve,reject)=>pending.push({resolve,reject})));
  const params = {ticker:'010060',view:'market-intelligence'};
  const all = [load({...params,date}),load({...params,series:'1d'}),load({...params,series:'1m'})];
  pending[2].resolve(Response.json({...params,mi:{series:'1m'}}));
  await all[2];
  pending[1].reject(Error());
  pending[0].resolve(Response.json({...params,mi:{series:'1d'}}));
  await Promise.all(all);
  assert.deepEqual(seen,['1m']);
});

async function preview(t) {
  const work = await createPreview();
  assert.match(work,/^\/tmp\/prism-ws0013-[a-zA-Z0-9]{6}$/);
  const original = process.env.PRISM_STORAGE_ROOT;
  t.after(()=>{
    if (original === undefined) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = original;
    rmSync(work,{recursive:true,force:true});
  });
  return work + '/dashboard';
}

test('isolated preview needs a separate application fixture for both tickers', async t => {
  const root = await preview(t);
  const server = createLocalDashboardServer();
  const original = process.env.PRISM_MI_PORT;
  const originalLane = process.env.PRISM_MI_LANE;
  process.env.PRISM_MI_LANE = env.PRISM_MI_LANE;
  t.after(()=>{ if (originalLane === undefined) delete process.env.PRISM_MI_LANE; else process.env.PRISM_MI_LANE = originalLane; });
  process.env.PRISM_MI_PORT = env.PRISM_MI_PORT;
  t.after(()=>{ if (original === undefined) delete process.env.PRISM_MI_PORT; else process.env.PRISM_MI_PORT = original; });
  const calls = stub(t);
  const get = (view,ticker) => new Promise(resolve=>server.emit('request',{
    method:'GET',headers:{host:'localhost'},url:'/api/gui/v1/snapshot?'+new URLSearchParams({view,ticker}),
  },{writeHead(status){this.status=status;},end(body){resolve({status:this.status,data:JSON.parse(body)});}}));
  const tickers = ['010060','010120'];
  for (const enabled of [false,true]) {
    if (enabled) process.env.PRISM_MI_PORT = env.PRISM_MI_PORT;
    else delete process.env.PRISM_MI_PORT;
    process.env.PRISM_STORAGE_ROOT = root + '-missing';
    for (const ticker of tickers) assert.equal((await get('live-status',ticker)).status,503);
    if (enabled) assert.equal((await get('market-intelligence','010060')).status,200);
    assert.equal(existsSync(root + '-missing'),false);
    process.env.PRISM_STORAGE_ROOT = root;
    const db = root + '/4_local_database/prism.sqlite';
    const before = readFileSync(db);
    for (const ticker of tickers) {
      for (const view of ['live-status','live-policy','paper-policy','agentic-decision']) {
        const {status,data} = await get(view,ticker);
        assert.equal(status,200,view+' '+ticker);
        if (view === 'live-status') assert.equal(data.series.length,ticker === '010060' ? 2 : 0);
        if (view === 'paper-policy' && ticker === '010060') {
          assert.match(data.policy.name,/MOCK/);
          assert.ok(data.fills.length > 0);
        }
      }
    }
    assert.deepEqual(readFileSync(db),before);
  }
  assert.equal(calls.length,2);
});

test('root navigation through actual GUI module and local request handler', async t => {
  process.env.PRISM_STORAGE_ROOT = await preview(t);
  const server = createLocalDashboardServer();
  const original = process.env.PRISM_MI_PORT;
  const originalLane = process.env.PRISM_MI_LANE;
  process.env.PRISM_MI_LANE = env.PRISM_MI_LANE;
  t.after(()=>{ if (originalLane === undefined) delete process.env.PRISM_MI_LANE; else process.env.PRISM_MI_LANE = originalLane; });
  process.env.PRISM_MI_PORT = env.PRISM_MI_PORT;
  t.after(()=>{ if (original === undefined) delete process.env.PRISM_MI_PORT; else process.env.PRISM_MI_PORT = original; });
  let mode = 'full';
  const calls = stub(t,path => {
    if (mode === 'down') return {statusCode:503};
    if (mode === 'empty') return {...common,items:[],current:[],previous:[],issues:[]};
    if (path.includes('interval=1m')) return {...chart,items:[{...chart.items[0],slot:'1m:090100'}]};
    return path.startsWith('/v1/today?') ? today : chart;
  });
  function request(url,{method='GET'}={}) {
    return new Promise(resolve=>server.emit('request',{url,method,headers:{host:'localhost',authorization:'private',cookie:'private'}},
      {writeHead(status,headers){this.init={status,headers};},end(body){resolve(new Response(body,this.init));}}));
  }
  assert.match(await (await request('/')).text(),/href="#\/market-intelligence"/);
  assert.match(await (await request('/index.html')).text(),/prism-mi-reader/);
  assert.equal((await request('/api/gui/v1/snapshot?'+base,{method:'PATCH'})).status,405);
  class Element {
    children = [];
    clientWidth = 360;
    append(el){ this.children.push(el); }
    replaceChildren(){ this.children=[]; this.text=''; }
    set textContent(v){ this.replaceChildren(); this.text=v; }
    get textContent(){ return (this.text ?? '') + this.children.map(c=>c.textContent).join(' '); }
    setAttribute(k,v){ this[k]=v; }
  }
  const nodes = Object.fromEntries(['#ticker','#content','#refresh','h1'].map(k=>[k,new Element()]));
  nodes['#ticker'].value='010060';
  const tab = Object.assign(new Element(),{hash:'#/market-intelligence',dataset:{tabId:'market-intelligence'}});
  const live = Object.assign(new Element(),{hash:'#/live-status',dataset:{tabId:'live-status'}});
  let navigate;
  const globals = {fetch:request,window:{addEventListener(name,callback){navigate=callback;}},location:{hash:tab.hash},
    ResizeObserver:class {observe(){} disconnect(){}},
    document:{querySelector:k=>nodes[k],querySelectorAll:()=>[tab,live],createElement:()=>new Element(),createElementNS:()=>new Element()}};
  for (const [key,value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis,key);
    t.after(()=>old ? Object.defineProperty(globalThis,key,old) : delete globalThis[key]);
    globalThis[key]=value;
  }
  await import('../dashboard/swing/gui/app.mjs');
  await new Promise(resolve=>setImmediate(resolve));
  const text = ()=>nodes['#content'].textContent;
  assert.match(calls.at(-1).path,/^\/v1\/indicators\?/);
  assert.match(text(),/차트를 읽지 못했습니다/);
  const fallback = nodes['#content'].children[1].children.find(el=>el['aria-label']==='차트 선택');
  fallback.value='1d';
  await fallback.onchange();
  for (const expected of ['2025-12-10 00:05:01','과거 복원','입증하지 않습니다','수집 후 1일','VIXCLS','0 · FRED',
    '업종 기사','기업 자료','원본 구분 reconstructed','지난 요약','거래량 0','source-test','version1','이전 자료','quota']) assert.ok(text().includes(expected),text());
  for (const c of calls) assert.deepEqual(c.headers,{Host:'127.0.0.1:18765'});
  const menu = nodes['#content'].children[1].children.find(el=>el['aria-label']==='차트 선택');
  menu.value='1m';
  await menu.onchange();
  assert.match(text(),/2025-12-09 09:01/);
  globals.location.hash = live.hash;
  await navigate();
  assert.match(text(),/마지막 종가/);
  nodes['#ticker'].value='010120';
  await nodes['#ticker'].onchange();
  assert.match(text(),/사용할 수 있는 저장 가격이 없습니다/);
  globals.location.hash = tab.hash;
  mode='empty';
  await navigate();
  assert.match(calls.at(-1).path,/interval=1d/);
  assert.match(text(),/차트 자료가 없습니다/);
  assert.doesNotMatch(text(),/지난 요약/);
  mode='down';
  await nodes['#refresh'].onclick();
  assert.match(text(),/시황을 읽지 못했습니다/);
});

test('pinned pages and FRED zero retain source and distinguish missing chart from error', async t => {
  const item = {...row,kind:'series',slot:'1d',entity:'FRED.VIXCLS',payload:{value:0,source:'FRED'}};
  let items = [item];
  const calls = stub(t,path=>path.startsWith('/v1/today?') ? today : {...common,items});
  const params = '&series=FRED.VIXCLS&offset=20&currentOffset=100&asOf='+encodeURIComponent(asOf);
  const result = await snapshot(params);
  assert.equal(result.body.mi.chart[0].payload.value,0);
  const urls = calls.map(c=>new URL(c.path,'http://localhost'));
  assert.equal(urls[0].searchParams.get('offset'),'20');
  assert.equal(urls[0].searchParams.get('currentOffset'),'100');
  assert.equal(urls[1].searchParams.get('entity'),'FRED.VIXCLS');
  assert.equal(urls[1].searchParams.get('interval'),'1d');
  assert.ok(urls.every(u=>u.searchParams.get('asOf')===asOf));
  items = [];
  assert.deepEqual((await snapshot(params)).body.mi.chart,[]);
  items = Array(101).fill(item);
  assert.equal((await snapshot(params)).body.mi.chart,null);
});

test('limit concurrent loads and release capacity after transport errors', async t => {
  const requests = [];
  t.mock.method(http,'get',()=>{
    const request = new EventEmitter();
    requests.push(request);
    return request;
  });
  const pending = [snapshot(),snapshot(),snapshot()];
  assert.equal((await snapshot()).status,503);
  assert.equal(requests.length,3);
  for (const req of requests) req.emit('error',Error('unreachable'));
  for (const response of await Promise.all(pending)) assert.equal(response.status,503);
  const retry = snapshot();
  assert.equal(requests.length,4);
  requests.at(-1).emit('error',Error());
  assert.equal((await retry).status,503);
});

test('older chart pages use their own bounded offset and pinned cutoff',async t=>{
  const calls = stub(t,path=>{
    if (path.startsWith('/v1/today?')) return today;
    const offset = new URL(path,'http://localhost').searchParams.get('offset');
    const items = Array.from({length:offset==='0'?100:1},(_,i)=>({...chart.items[0],
      day:new Date(Date.parse('2025-12-09')-(i+Number(offset))*86400000).toISOString().slice(0,10)}));
    return {...chart,items,itemsNext:offset==='0'?100:null};
  });
  for (const offset of ['1','-100','1000100','100&chartOffset=100'])
    assert.equal((await snapshot('&chartOffset='+offset)).status,400);
  assert.equal(calls.length,0);
  const first = (await snapshot()).body.mi;
  assert.equal(first.chartNext,100);
  const older = (await snapshot('&chartOffset='+first.chartNext+'&asOf='+encodeURIComponent(first.asOf))).body.mi;
  assert.equal(older.chartNext,null);
  assert.equal(new Set([...first.chart,...older.chart].map(r=>r.day)).size,101);
  const queries = calls.map(c=>new URL(c.path,'http://localhost').searchParams);
  assert.equal(queries[2].get('offset'),'0');
  assert.equal(queries[3].get('offset'),'100');
  assert.equal(queries[3].get('asOf'),first.asOf);
});

test('reconstructed sessions label import, availability and insertion separately',()=>{
  const message = metadata({...chart.items[0],source:'sessions.v1',inserted:asOf},asOf);
  assert.match(message,/가져오기 2025-12-09 00:05:01/);
  assert.match(message,/공개 2025-12-10 00:05:01/);
  assert.match(message,/보관 DB 저장 2025-12-10 00:05:01/);
  assert.doesNotMatch(message,/수집|장전 실측/);
});

test('partial daily bars preserve the supplied coverage and source staleness is explicit',()=>{
  const p = {minutes:300,first:'100000',last:'145900',coverage:'calendar_unverified'};
  const label = metadata({...row,source:'sessions.v1',payload:p},asOf);
  assert.match(label,/분봉 300개 합산 .*10:00–14:59/);
  assert.match(label,/거래일 전체 범위 미확인/);
  assert.match(metadata({...row,payload:{status:'stale'}},asOf),/원본 지연/);
});

test('KIS identity, explicit MA periods, cutoff and aligned source date are mandatory', async t => {
  const config = {ma_method:'simple_moving_average',ma_periods:[5,20,61,121]};
  const identity = {provider:'KIS',source:'ohlcv',origin:'late',priceBasis:'unadjusted',
    version:'mi-daily-indicators-read-v1', config};
  const d = '2025-12-09';
  const point = {ready:true,readiness:'ready',plot_date:d,plot_source_date:d,plot_status:'same_day',
    source_quality:'complete',captured_at:asOf,available_at:asOf,value:3};
  const item = {...identity,d,raw:{open:3,low:1,high:5,close:4,volume:123},vintage:'first',
    session:{calendar_source:'XKRX',calendar_revision:'v1',calendar_quality:'complete',sequence:4},
    bar_quality:'complete',captured:asOf,available:asOf,config_hash:'hash',points:{ma1:point}};
  const data = {...common,...identity,entity:'KR.010060',settingsStatus:'explicit_request',
    configHash:'hash',itemsNext:null,items:[item]};
  let reply = data;
  const calls = stub(t,path=>path.startsWith('/v1/today?') ? today : reply);
  const get = async () => (await snapshot('&series=KIS.010060')).body.mi;
  assert.deepEqual((await get()).chart[0].averages,[3,null,null,null]);
  const q = new URL(calls[1].path,'http://localhost').searchParams;
  assert.equal(q.get('asOf'),asOf);
  assert.equal(q.get('maPeriods'),'5,20,61,121');
  for (const change of [{d:date},{origin:'observed'},{bar_quality:'partial'},{priceBasis:'adjusted'},
    {points:{ma1:{...point,plot_date:date}}},{points:{ma1:{...point,available_at:'2025-12-10T00:00:00Z'}}}]) {
    reply = {...data,items:[{...item,...change}]};
    const mi = await get();
    assert.equal(mi.chart,null);
    assert.deepEqual(mi.previous,today.previous);
  }
  reply = {...data,items:[]};
  assert.deepEqual((await get()).chart,[]);
  assert.ok(calls.every(c=>!c.path.startsWith('/v1/chart?')));
});
