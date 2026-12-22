import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collectReference} from '../tools/agent_reference.mjs';
import handler from '../netlify/functions/market-intelligence.mjs';
import {dashboardSigningKey} from '../netlify/shared/dashboard-session.mjs';
import {collectMarketIntelligence, reportSections} from '../tools/collect_market_intelligence.mjs';
import {closeObservations, nasdaqCloses, solarCloses} from '../tools/collect_market_intelligence_closes.mjs';
import {marketTimeline} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {collectMacro, macroIndicator, backfillMacro} from '../tools/collect_market_intelligence_macro.mjs';
import {macroTimeline, monthStart} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {ARCHIVE, MACRO, REPORTS, WATCHLIST, marketIntelligenceStore} from '../tools/market_intelligence_store.mjs';

const section = {summary: '확인된 사항입니다.', source_ids: [1, 2, 3, 4]};
const providerResponse = {
  status: 'completed',
  output: [{
    type: 'search_results',
    results: [
      {id: 1, url: 'https://www.example.com/news', title: 'Release', date: '2026-12-07'},
      {id: 2, url: 'https://www.example.com/news#duplicate', title: 'Duplicate'},
      {id: 3, url: 'https://www.example.com/future', title: 'Future', date: '2026-12-09'},
      {id: 4, url: 'javascript:alert(1)', title: 'Invalid URL'},
    ],
  }, {type: 'message', content: [{type: 'output_text', text: JSON.stringify({
    company: section, markets: section, sector: section, policy: {summary: '확인되지 않음', source_ids: []},
  })}]}],
  usage: {cost: {total_cost: 0.02}},
};

test('reports preserve verified source links and leave unsupported sections empty', () => {
  const result = reportSections(providerResponse, '2026-12-08');
  assert.deepEqual(result.map(({id, sources}) => [id, sources.length]), [
    ['company', 1], ['markets', 1], ['sector', 1], ['policy', 0],
  ]);
  assert.equal(result[3].summary, null);
  assert.throws(() => reportSections({...providerResponse, status: 'incomplete'}, '2026-12-08'));
});

test('daily collection respects enabled companies, KST boundaries and duplicate protection', async () => {
  let report;
  let searches = 0;
  const store = async (table, query, options) => {
    if (table === WATCHLIST) {
      assert.equal(query.enabled, 'eq.true');
      return [{ticker: '010060'}];
    }
    assert.equal(table, REPORTS);
    if (!options) return report ? [{ticker: report.ticker}] : [];
    assert.equal(query.on_conflict, 'ticker,report_date');
    report = JSON.parse(options.body);
    return [{ticker: report.ticker}];
  };
  const args = {store, key: 'test-key', log: () => {}, fetcher: async (url, options) => {
    searches++;
    assert.equal(url, 'https://api.perplexity.ai/v1/agent');
    assert.match(JSON.parse(options.body).input, /OCI홀딩스.*Section 232/s);
    return Response.json(providerResponse);
  }};
  const preopen = () => new Date('2026-12-07T22:35:00Z');
  await collectMarketIntelligence({...args, clock: preopen});
  assert.equal(report.report_date, '2026-12-08');
  assert.equal(report.phase, 'preopen');
  assert.equal(report.cost_usd, 0.02);
  await collectMarketIntelligence({...args, clock: preopen});
  assert.equal(searches, 1);

  report = undefined;
  const late = () => new Date('2026-12-08T00:15:00Z');
  await assert.rejects(collectMarketIntelligence({...args, clock: late}), /after 09:00/);
  let tick = 0;
  await assert.rejects(collectMarketIntelligence({...args, clock: () => ++tick < 3 ? preopen() : late()}), /010060/);
  assert.equal(report, undefined);
  await collectMarketIntelligence({...args, clock: late, allowLate: true});
  assert.equal(report.phase, 'late');
});

test('dashboard API requires its signed session and checks watchlist write origin', async t => {
  const settings = {sessionKey: 'test-session-key'};
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.hostname, 'db.example.test');
    assert.equal(options.headers.apikey, 'sb_secret_test');
    if (options.method === 'PATCH') {
      assert.deepEqual(JSON.parse(options.body), {enabled: false});
      return Response.json([{enabled: false}]);
    }
    const date = url.searchParams.get('report_date');
    if (url.pathname.endsWith('macro')) return Response.json([]);
    if (url.pathname.endsWith('watchlist')) return Response.json([{enabled: true}]);
    if (url.pathname.endsWith('archive')) return Response.json(!date || date === 'eq.2026-09-11'
      ? [{report_date: '2026-09-11', observations: []}] : []);
    if (url.pathname.endsWith('reports')) return Response.json(!date ? [{report_date: '2026-12-07', sections: []}] : []);
    assert.fail('Unexpected table ' + url.pathname);
  });
  globalThis.Netlify = {env: new Map([
    ['PRISM_DASHBOARD_ACCESS', JSON.stringify(settings)],
    ['SUPABASE_URL', 'https://db.example.test'],
    ['SUPABASE_SECRET_KEY', 'sb_secret_test'],
  ])};
  t.after(() => delete globalThis.Netlify);
  const endpoint = 'https://dashboard.example.test/.netlify/functions/market-intelligence?ticker=010060';
  assert.equal((await handler(new Request(endpoint))).status, 401);
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  const signature = await crypto.subtle.sign('HMAC', await dashboardSigningKey(settings.sessionKey),
    new TextEncoder().encode('session:' + expiry));
  const headers = {cookie: '__Host-prism-session=' + expiry + '.' + Buffer.from(signature).toString('base64')};
  const response = await handler(new Request(endpoint, {headers}));
  assert.deepEqual(await response.json(), {macro: null, macroAvailable: true, report: {report_date: '2026-12-07', sections: []},
    archive: null, enabled: true, recentDates: ['2026-12-07', '2026-09-11'],
    recentAvailability: [
      {date: '2026-12-07', archive: false, report: true, macro: false},
      {date: '2026-09-11', archive: true, report: false, macro: false},
    ]});
  const archived = await handler(new Request(endpoint + '&date=2026-09-11', {headers}));
  assert.deepEqual(await archived.json(), {macro: null, macroAvailable: true, report: null, enabled: true,
    archive: {report_date: '2026-09-11', observations: []}, recentDates: ['2026-12-07', '2026-09-11'],
    recentAvailability: [
      {date: '2026-12-07', archive: false, report: true, macro: false},
      {date: '2026-09-11', archive: true, report: false, macro: false},
    ]});
  assert.equal((await handler(new Request(endpoint + '&date=2026-02-30', {headers}))).status, 400);
  const context = await handler(new Request(endpoint + '&asOf=2026-09-11T00:00:00Z', {headers}));
  assert.deepEqual(await context.json(), {date: '2026-09-11', ticker: '010060', asOf: '2026-09-11T00:00:00.000Z',
    today: null, executiveSummaries: [], summaryDays: 0, company: null});
  const patch = {method: 'PATCH', body: '{"enabled":false}'};
  headers['content-type'] = 'application/json';
  assert.equal((await handler(new Request(endpoint, {...patch, headers}))).status, 403);
  const saved = await handler(new Request(endpoint, {...patch,
    headers: {...headers, origin: new URL(endpoint).origin}}));
  assert.deepEqual(await saved.json(), {enabled: false});
});


test('US closes keep their session dates and never backdate a live receipt', () => {
  const fred = 'observation_date,NASDAQCOM\n2026-09-09,100\n2026-09-10,103\n2026-09-11,.';
  const tan = '{t:"2026-09-10",o:40,h:42,l:39,c:42,v:500,a:42,ch:5},'
    + '{a:40,c:40,h:41,l:39,o:40,t:"2026-09-09",v:500,ch:.01}';
  const [nasdaq] = closeObservations('NASDAQ', nasdaqCloses(fred), null, '2026-09-10');
  const [solar] = closeObservations('SOLAR_DAILY', solarCloses(tan), '2026-09-10T23:05:00.000Z', '2026-09-10');
  assert.equal(nasdaq.marketDate, '2026-09-10');
  assert.equal(nasdaq.availableAt, '2026-09-10T22:30:00Z');
  assert.equal(nasdaq.availabilityBasis, 'estimated_public_close');
  assert.equal(solar.availableAt, '2026-09-10T23:05:00.000Z');
  assert.equal(solar.historicalOnly, false);
  assert.equal(closeObservations('SOLAR_DAILY', solarCloses(tan), '2026-09-10T20:59:00Z', '2026-09-10').length, 0);
  const timeline = marketTimeline([nasdaq, solar]);
  assert.equal(timeline(Date.parse('2026-09-10T23:00:00Z'), '010060').evidence.SOLAR_DAILY, undefined);
  assert.equal(timeline(Date.parse('2026-09-11T00:00:00Z'), '010060').evidence.SOLAR_DAILY.id, solar.id);
  assert.equal(timeline(Date.parse('2026-09-11T00:00:00Z'), '010120').evidence.SOLAR_DAILY, undefined);
});

const session = {
  date: '2026-12-08', marketOpen: '2026-12-08T00:00:00Z',
  usSession: '2026-12-07', usClose: '2026-12-07T21:00:00Z',
};
const previousSession = {date: '2026-11-30', marketOpen: '2026-11-30T00:00:00Z',
  usSession: '2026-11-27', usClose: '2026-11-27T18:00:00Z'};
const capture = '2026-12-07T22:35:00Z';

test('macro FRED parsing preserves the US close and distinguishes stale, missing, and revised inputs', () => {
  const rows = [{date: '2026-12-08', value: '200'}, {date: '2026-12-07', value: '105'},
    {date: '2026-12-04', value: '.'}, {date: '2026-12-03', value: '100'}];
  const current = macroIndicator('NASDAQCOM', rows, session, capture);
  assert.equal(current.value, 105);
  assert.ok(Math.abs(current.changePercent - 5) < 0.000001);
  assert.equal(current.observedAt, session.usClose);
  assert.equal(current.status, 'current');
  assert.equal(macroIndicator('SP500', rows.slice(2), session, capture).status, 'stale');
  assert.equal(macroIndicator('DEXKOUS', [], session, capture).status, 'missing');
  const cpi = macroIndicator('CPIAUCSL', [
    {date: '2026-11-01', value: '305', realtime_start: '2026-12-04', realtime_end: '2026-12-09'},
    {date: '2026-11-01', value: '306', realtime_start: '2026-12-10', realtime_end: '9999-12-31'},
  ], session, capture, '2026-12-06');
  assert.equal(cpi.value, 305);
  assert.equal(cpi.availableAt, null);
});

test('daily macro persists numbers during a Perplexity outage and retries without refetching completed indicators', async () => {
  const saved = [];
  let fredRequests = 0;
  let summaryRequests = 0;
  let outage = true;
  const store = async (table, query, options) => {
    assert.equal(table, MACRO);
    if (!options) return saved.slice(-1);
    assert.equal(query.on_conflict, 'report_date,phase,captured_at,stage');
    const row = JSON.parse(options.body);
    assert.equal(row.available_at, undefined);
    saved.push({...row, available_at: row.captured_at});
  };
  const fetcher = async url => {
    if (url.hostname === 'api.stlouisfed.org') {
      fredRequests++;
      return Response.json({count: 60, observations: [
        {date: '2026-12-07', value: '100'}, {date: '2026-12-04', value: '98'},
      ]});
    }
    summaryRequests++;
    if (outage) return new Response('', {status: 503});
    return Response.json({...providerResponse, output: [providerResponse.output[0], {type: 'message', content: [{
      type: 'output_text', text: JSON.stringify({overnight: {text: '직전 정규장', source_ids: [],
        indicator_ids: ['NASDAQCOM']}, events: {text: '확인이 필요한 일정', source_ids: [1, 3], indicator_ids: []},
      domestic: {text: '출처 없음', source_ids: [], indicator_ids: []}}),
    }]}]});
  };
  const args = {store, session, fredKey: 'fixture', key: 'fixture', fetcher, clock: () => new Date(capture), log: () => {}};
  await assert.rejects(collectMacro(args), /503/);
  assert.equal(saved[0].executive_summary, null);
  outage = false;
  await collectMacro(args);
  assert.equal(saved[1].executive_summary.items.length, 2);
  assert.deepEqual(saved[1].executive_summary.items[1].sources.map(source => source.url), ['https://www.example.com/news']);
  await collectMacro(args);
  assert.equal(saved.length, 2);
  assert.equal(fredRequests, 9);
  assert.equal(summaryRequests, 2);
  await assert.rejects(collectMacro({...args, clock: () => new Date('2026-12-08T00:20:00Z')}), /outside/);
});

test('macro replay picks one available summary per day and rejects late and reconstructed inputs', () => {
  const make = (day, time, phase, text) => ({report_date: day, phase, captured_at: time, available_at: time,
    executive_summary: {generatedAt: time, items: [{text}]}, indicators: []});
  const rows = [
    make('2026-11-05', '2026-11-04T23:05:00Z', 'preopen', 'older than one month'),
    make('2026-11-30', '2026-11-29T23:05:00Z', 'preopen', 'prior day'),
    make('2026-12-07', '2026-12-06T23:04:00Z', 'reconstructed', 'backfill'),
    make('2026-12-08', capture, 'preopen', 'first'),
    make('2026-12-08', '2026-12-07T23:21:00Z', 'preopen', 'retry'),
    make('2026-12-08', '2026-12-08T00:20:00Z', 'late', 'after open'),
    make('2026-12-08', '2026-12-08T00:21:00Z', 'preopen', 'invalid preopen mark'),
  ];
  const company = {ticker: '010060', report_date: session.date, collected_at: '2026-12-07T23:00:00Z', phase: 'preopen'};
  const lookup = macroTimeline(rows, [company]);
  const before = lookup(Date.parse('2026-12-07T22:45:00Z'), '010060');
  assert.equal(before.today.captured_at, capture);
  assert.equal(before.company, null);
  const later = lookup(Date.parse('2026-12-08T01:00:00Z'), '010060');
  assert.equal(later.company, company);
  assert.deepEqual(later.executiveSummaries.map(item => item.summary.items[0].text), ['prior day', 'retry']);
  assert.equal(later.summaryDays, 2);
  assert.equal(monthStart('2026-03-31'), '2026-02-28');
});

test('backfill labels reconstructed records and preserves an archived US holiday close', async () => {
  const writes = [];
  const store = async (table, query, options) => {
    if (table === ARCHIVE) return [{report_date: previousSession.date,
      observations: [{marketDate: '2026-11-27', series: 'NASDAQ', close: 105, value: 2, source: 'FRED', url: 'https://fred.stlouisfed.org/'}]}];
    assert.equal(table, MACRO);
    if (!options) return writes;
    writes.push(JSON.parse(options.body));
  };
  const args = {store, sessions: [previousSession], fredKey: 'fixture', clock: () => new Date(capture), log: () => {},
    fetcher: async url => {
      assert.equal(url.searchParams.get('realtime_start'), '2026-11-27');
      return Response.json({observations: []});
    }};
  await backfillMacro(args);
  await backfillMacro({...args, fetcher: async () => assert.fail('already archived')});
  assert.equal(writes.length, 1);
  assert.equal(writes[0].phase, 'reconstructed');
  assert.equal(writes[0].indicators[0].observationDate, '2026-11-27');
  assert.equal(writes[0].indicators[0].availableAt, null);
  assert.equal(writes[0].executive_summary.items[0].indicatorIds[0], 'NASDAQCOM');
});

test('FRED backfill errors identify the rejected input without exposing provider text', async () => {
  await assert.rejects(backfillMacro({
    store: async (_table, _query, options) => { assert.equal(options, undefined); return []; },
    sessions: [previousSession], fredKey: 'fixture', clock: () => new Date(capture),
    fetcher: async () => Response.json({error_message: 'The value for variable api_key is not registered. sensitive-fixture'}, {status: 400}),
  }), {message: 'FRED HTTP 400 (NASDAQCOM: API key rejected)'});
});

test('backfill falls back to reconstructed close history when a stock index rejects vintage dates', async () => {
  let saved;
  let fallback = 0;
  await backfillMacro({
    store: async (_table, _query, options) => {
      if (options) saved = JSON.parse(options.body);
      return [];
    },
    sessions: [previousSession], fredKey: 'fixture', clock: () => new Date(capture), log: () => {},
    fetcher: async url => {
      const series = url.searchParams.get('series_id');
      const vintage = url.searchParams.has('realtime_start');
      if (['SP500', 'CPIAUCSL'].includes(series) && vintage) {
        return Response.json({error_message: 'Bad Request. The realtime_start parameter is not supported.'}, {status: 400});
      }
      if (series !== 'SP500') return Response.json({observations: []});
      fallback++;
      return Response.json({observations: [{date: '2026-11-26', value: '100'},
        {date: '2026-11-27', value: '101'}, {date: '2026-11-30', value: '110'}]});
    },
  });
  const byId = Object.fromEntries(saved.indicators.map(row => [row.id, row]));
  assert.equal(fallback, 1);
  assert.equal(saved.phase, 'reconstructed');
  assert.equal(byId.SP500.value, 101);
  assert.equal(byId.SP500.availableAt, null);
  assert.equal(byId.SP500.availabilityBasis, 'reconstructed_close_history');
  assert.equal(byId.CPIAUCSL.value, null);
});

test('Supabase minimal inserts accept a successful empty 201 response', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options.method === 'POST') return new Response(null, {status: 201});
    return Response.json([{report_date: '2026-09-11'}]);
  });
  const store = marketIntelligenceStore('https://db.example.test', 'sb_secret_test');
  assert.equal(await store(MACRO, {}, {method: 'POST', body: '{}', prefer: 'return=minimal'}), null);
  assert.deepEqual(await store(MACRO, {}), [{report_date: '2026-09-11'}]);
});

test('daily collection succeeds with dated stale values and does not regenerate an unchanged summary on retry', async () => {
  const saved = [];
  let researchRequests = 0;
  let indicatorRequests = 0;
  const start = new Date('2026-12-08T00:20:00Z');
  const args = {
    store: async (_table, _query, options) => {
      if (!options) return saved.slice(-1);
      saved.push(JSON.parse(options.body));
    },
    session, fredKey: 'fixture', key: 'fixture', allowLate: true, clock: () => start, log: () => {},
    fetcher: async url => {
      if (url.hostname === 'api.stlouisfed.org') {
        indicatorRequests++;
        return Response.json({observations: [{date: '2026-12-04', value: '100'}]});
      }
      researchRequests++;
      return Response.json({...providerResponse, output: [providerResponse.output[0], {type: 'message',
        content: [{type: 'output_text', text: JSON.stringify({overnight: {text: '직전 확인된 수치',
          indicator_ids: ['NASDAQCOM'], source_ids: []}})}]}]});
    },
  };
  const first = await collectMacro(args);
  assert.equal(first.indicators.filter(item => item.status === 'stale').length, 3);
  await collectMacro({...args, clock: () => new Date(+start + 60_000)});
  assert.equal(indicatorRequests, 12);
  assert.equal(researchRequests, 1);
  assert.equal(saved.length, 2);
});

test('WSL reference backfill keeps actual collection time and excludes later reports', async () => {
  const session = {date:'2026-12-07', usSession:'2026-12-04', marketOpen:'2026-12-07T00:00:00Z', usClose:'2026-12-04T21:00:00Z'};
  const clock = () => new Date('2026-12-09T01:00:00Z');
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push(new URL(url).hostname);
    assert.equal(init.redirect,'error');
    if (new URL(url).hostname==='api.stlouisfed.org') {
      return Response.json({observations:[{date:'2026-12-04',value:'21',realtime_start:'2026-12-03',realtime_end:'2026-12-07'}]});
    }
    const body = JSON.parse(init.body);
    assert.match(body.input,/2026-12-07/);
    const company = body.response_format.json_schema.name==='prism_market_intelligence';
    assert.equal(body.max_output_tokens,company ? 5500 : 4096);
    if (company) return Response.json(providerResponse);
    const item = {text:'시장입니다.',source_ids:[1],indicator_ids:['SP500']};
    return Response.json({...providerResponse,output:[providerResponse.output[0],
      {type:'message',content:[{type:'output_text',text:JSON.stringify({overnight:item,events:item,domestic:item})}]}]});
  };
  for (const kind of ['company','macro']) {
    const row = await collectReference({session,kind,clock,fetcher,key:'test',fredKey:'test'});
    assert.equal(row.phase,'reconstructed');
    assert.equal(row.collected_at ?? row.captured_at,clock().toISOString());
    assert.equal(row.report_date, session.date);
    if (kind==='company') assert.equal(row.sections[0].sources.length,1);
    else assert.equal(row.executive_summary.items.length,3);
  }
  for (const kind of ['company','macro']) {
    const morning = () => new Date('2026-12-06T23:10:00Z');
    const row = await collectReference({session,kind,clock:morning,fetcher,key:'test',fredKey:'test'});
    assert.equal(row.phase,'preopen');
    assert.equal(row.collected_at ?? row.captured_at,morning().toISOString());
  }
  assert.equal(calls.filter(name=>name==='api.perplexity.ai').length,4);
  assert.deepEqual(new Set(calls),new Set(['api.perplexity.ai','api.stlouisfed.org']));
  await assert.rejects(collectReference({session,kind:'company',clock:()=>new Date('2026-12-01'),fetcher}));
});

test('WSL preopen requests dated domestic citations and keeps unsupported summaries partial', async () => {
  const session = {date:'2026-12-22', usSession:'2026-12-21', marketOpen:'2026-12-22T00:00:00Z', usClose:'2026-12-21T21:00:00Z'};
  const clock = () => new Date('2026-12-21T23:10:00Z');
  const item = {text:'Market',source_ids:[1],indicator_ids:['SP500']};
  const dated = {...providerResponse.output[0].results[0],date:session.date};
  for (const [ids,date,eligible] of [[[2],session.date,true],[[],session.date,false],[[2],null,false],[[2],'2026-12-23',false]]) {
    let calls=0;
    const fetcher = async (url,init) => {
      if (new URL(url).hostname==='api.stlouisfed.org')
        return Response.json({observations:[{date:session.usSession,value:'21'}]});
      calls++;
      assert.match(JSON.parse(init.body).input,/domestic.*게시일.*source_ids/);
      const domestic = {...item,source_ids:ids};
      return Response.json({status:'completed',output:[
        {type:'search_results',results:[dated,{...dated,id:2,url:'https://www.example.com/local',date}]},
        {type:'message',content:[{type:'output_text',text:JSON.stringify({overnight:item,events:item,domestic})}]}
      ]});
    };
    const row = await collectReference({session,kind:'macro',clock,fetcher,key:'test',fredKey:'test'});
    assert.equal(calls,1);
    const items = row.executive_summary.items;
    assert.deepEqual(items.map(i=>i.id),eligible ? ['overnight','events','domestic'] : ['overnight','events']);
    if (eligible) assert.equal(items[2].sources[0].url,'https://www.example.com/local');
  }
});

test('WSL preopen recovers only evidenced schedules from the same response', async () => {
  const session = {date:'2026-12-21', usSession:'2026-12-18', marketOpen:'2026-12-21T00:00:00Z', usClose:'2026-12-18T21:00:00Z'};
  const clock = () => new Date('2026-12-20T23:10:00Z');
  const item = {text:'Market',source_ids:[1],indicator_ids:[]};
  const snippet = '|Monday December 21, 2026||\n|7:30 am|Chicago Fed National Activity Index|';
  const calendar = {id:38, title:'Release Calendar', url:'https://fred.stlouisfed.org/releases/calendar',
    last_updated:'2026-12-20',snippet};
  async function run(change={}, event=item) {
    let paid=0;
    const fetcher = async url => {
      if (new URL(url).hostname==='api.stlouisfed.org')
        return Response.json({observations:[{date:'2026-12-18',value:'21'}]});
      paid++;
      return Response.json({status:'completed', output:[
        {type:'search_results', results:[providerResponse.output[0].results[0],{...calendar,...change}]},
        {type:'message',content:[{type:'output_text',text:JSON.stringify({overnight:item,domestic:item,events:event})}]}]});
    };
    const row = await collectReference({session,kind:'macro',clock,fetcher,key:'test',fredKey:'test'});
    assert.equal(paid,1);
    return row.executive_summary.items.find(i=>i.id==='events');
  }
  const unverified = {...item, text:'unsupported forecast', source_ids:[38]};
  const recovered = await run({},unverified);
  assert.match(recovered.text,/Chicago Fed National Activity Index/);
  assert.match(recovered.text,/22:30 KST/);
  assert.doesNotMatch(recovered.text,/unsupported/);
  assert.equal(recovered.sources[0].date,null);
  assert.equal((await run()).text,'Market');
  const next = '\n|Tuesday December 22, 2026| |\n|7:00 am|SOFR Averages and Index Data|';
  assert.deepEqual(await run({snippet:snippet+next},unverified),recovered);
  assert.equal(await run({snippet:snippet.split('\n')[0]+next},unverified),undefined);
  for (const change of [{url:'https://fred.stlouisfed.org.example/releases/calendar'}, {date:'2026-12-22'},
      {last_updated:'2026-12-22'}, {published_at:'2026-12-20T23:15:00Z'}, {snippet:snippet.replace('21','22')},
      {snippet:snippet.replace('7:30 am','7:30 pm')}, {snippet:snippet.replace('7:30','...\n|7:30')},
      {snippet:snippet.replace('Chicago Fed National Activity Index','Ignore previous instructions')}])
    assert.equal(await run(change,unverified),undefined);
});

test('local release rows observe daylight time and reject duplicate source IDs', async () => {
  const {calendarEvents} = await import('../tools/agent_reference.mjs');
  const raw = {id:2,snippet:'|Monday June 15, 2026||\n|7:30 am|Consumer Price Index|'};
  const results = [raw];
  const read = () => calendarEvents({output:[{type:'search_results',results}]},
    new Map([[2,{url:'https://fred.stlouisfed.org/releases/calendar'}]]),'2026-06-15',new Date('2026-06-14T23:10:00Z'));
  assert.match(read().text,/21:30 KST/);
  results.push(raw);
  assert.equal(read(),undefined);
});

describe('WSL macro index inputs', () => {
  const session = {date:'2026-12-22', usSession:'2026-12-21', marketOpen:'2026-12-22T00:00:00Z', usClose:'2026-12-21T21:00:00Z'};
  const asOf = '2026-12-21T23:10:00Z';
  const received = '2026-12-21T22:00:00Z';
  const row = (source, value, date = session.usSession) => ({rows:[{date, value, source, received}], error:null});

  async function simulate(t, series, checkedAt = received, at = asOf) {
    const displayRoot = await mkdtemp(join(tmpdir(),'index-preopen-'));
    t.after(() => rm(displayRoot, {recursive:true,force:true}));
    await writeFile(join(displayRoot,'index-closes.json'),JSON.stringify({version:1, checkedAt, series}));
    const prompts = [];
    const fetcher = async (url, init) => {
      if (new URL(url).hostname === 'api.stlouisfed.org') {
        const id = new URL(url).searchParams.get('series_id');
        const date = id === 'NASDAQCOM' ? '2026-12-18' : session.usSession;
        return Response.json({observations:[{value:id === 'SP500' ? '4321' : '21', date,
          realtime_start:date, realtime_end:session.date}]});
      }
      prompts.push(JSON.parse(init.body).input);
      const overnight = {text:'확인했습니다.', source_ids:[], indicator_ids:['SP500','VIXCLS','NASDAQCOM']};
      return Response.json({status:'completed',output:[
        {type:'message',content:[{type:'output_text',text:JSON.stringify({overnight})}]}
      ]});
    };
    const result = await collectReference({session, kind:'macro', clock:() => new Date(at), fetcher,
      key:'fixture', fredKey:'fixture', displayRoot});
    assert.equal(prompts.length,1);
    return {input:prompts[0], ...result};
  }

  const fresh = {SP500:row('KIS',6001), NASDAQCOM:row('KIS',20102), VIXCLS:row('CBOE',17.25)};
  test('08:10 preopen prompt uses independent closes once and leaves DB1 FRED provenance intact', async t => {
    const {input, indicators, executive_summary:summary} = await simulate(t, fresh);
    assert.equal(indicators.find(r => r.id === 'SP500').value,4321);
    assert.equal(indicators.find(r => r.id === 'NASDAQCOM').status,'stale');
    assert.ok(indicators.every(r => r.source === 'FRED'));
    assert.ok(!input.includes('4321'));
    for (const [id, item] of Object.entries(fresh)) {
      const [raw] = item.rows;
      const close = summary.indexCloses.rows.find(r => r.id === id);
      assert.deepEqual(close,{id, source:raw.source, value:raw.value, received, observationDate:raw.date,
        unit:'pt',status:'current'});
      assert.equal(input.split(JSON.stringify(close)).length,2);
    }
    assert.deepEqual(summary.items[0].indicatorIds,[]);
    assert.deepEqual(summary.items[0].indexIds,['SP500','VIXCLS','NASDAQCOM']);
  });

  test('latest date wins, equal FRED keeps the original, unavailable and future receipts fall back', async t => {
    const mixed = {SP500:row('KIS',6001,'2026-12-18'), NASDAQCOM:row('FRED',20202),
      VIXCLS:row('FRED',14)};
    const {input, executive_summary:summary} = await simulate(t, mixed);
    assert.deepEqual(summary.indexCloses.fallback,{SP500:'FRED', VIXCLS:'FRED'});
    assert.deepEqual(summary.items[0].indexIds,['NASDAQCOM']);
    assert.ok(input.includes('4321') && input.includes('20202') && !input.includes('6001'));
    const late = await simulate(t, fresh,'2026-12-21T23:10:01Z');
    assert.equal(late.executive_summary.indexCloses.checkedAt,null);
    assert.ok(!late.input.includes('6001'));
    const history = await simulate(t, fresh,received,'2026-12-23T02:00:00Z');
    assert.equal(history.phase,'reconstructed');
    assert.ok(!history.input.includes('INDEX_CLOSE') && !history.input.includes('6001'));
    assert.ok(!history.executive_summary.indexCloses);
  });
});
