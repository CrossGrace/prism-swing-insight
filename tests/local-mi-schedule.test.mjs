import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {scheduleDay} from '../deploy/local-mi-schedule.mjs';
import {createPrismLocalStore, closePrismLocalStores} from '../tools/prism_local_store.mjs';
import {DAILY_MACRO, DAILY_REPORTS, MACRO, REPORTS, MI_RUNS, MI_SUMMARIES, WATCHLIST} from '../tools/market_intelligence_tables.mjs';
import handler from '../server/handlers/market-intelligence.mjs';

const date = '2025-12-10';
const session = {date, marketOpen: date + 'T09:00:00+09:00', usSession: '2025-12-09', usClose: '2025-12-09T21:00:00Z'};
const time = minutes => Date.parse(date + 'T00:00:00+09:00') + minutes * 60000;
const read = async () => (await handler(new Request('http://localhost/api/market-intelligence?ticker=010060&date=' + date))).json();

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'mi-local-test-'));
  const old = process.env.PRISM_STORAGE_ROOT;
  process.env.PRISM_STORAGE_ROOT = root;
  t.after(() => {
    closePrismLocalStores();
    if (old == null) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = old;
    rmSync(root, {recursive: true, force: true});
  });
  const env = {PRISM_STORAGE_ROOT: root, FRED_API_KEY: 'fixture', PERPLEXITY_API_KEY: 'fixture',
    OPENAI_API_KEY: 'fixture', DART_API_KEY: 'fixture', DART_CORP_CODE_010060: '00000000'};
  const calls = [], events = [], failures = new Set();
  let now;
  const fetcher = async (url, options) => {
    const endpoint = new URL(url);
    const id = endpoint.pathname;
    calls.push([now, id]);
    if (failures.has(id)) throw new Error('fixture outage');
    if (id === '/fred/series/observations') return Response.json({observations: [{date: session.usSession, value: '100'}]});
    if (id === '/api/list.json') return Response.json({status: '013'});
    const link = {id: 1, title: 'OCI Holdings', date: session.usSession, snippet: 'solar', url: 'https://example.invalid/oci'};
    if (id === '/search') return Response.json({id: 'fixture', results: [link]});
    if (id === '/graph/fredgraph.csv') return new Response('observation_date,NASDAQCOM\n2025-12-08,95\n2025-12-09,100');
    if (id === '/etf/tan/history/') return new Response('{t:"2025-12-08",c:95,v:9,h:95},{t:"2025-12-09",c:100,v:9,h:100}');
    const message = body => Response.json({status: 'completed', output: [{type: 'search_results', results: [link]},
      {type: 'message', content: [{type: 'output_text', text: JSON.stringify(body)}]}]});
    if (id === '/v1/agent') {
      const keys = JSON.parse(options.body).response_format.json_schema.schema.required;
      return message(Object.fromEntries(keys.map(key => [key, {text: 'dated', summary: 'brief', source_ids: [1], indicator_ids: []}])));
    }
    if (id === '/v1/responses') return message({facts: [], inferences: [], unknowns: []});
    throw new Error('unexpected endpoint');
  };
  async function run(first, last = first) {
    now = time(first);
    events.length = 0;
    await scheduleDay({env, sessions: () => [session], clock: () => new Date(now), fetcher,
      report: event => events.push(event), wait: async target => {now = target <= time(last) ? target : time(1200);}});
    return events.find(event => event.slot === first);
  }
  return {run, env, calls, events, failures, store: createPrismLocalStore({root})};
}

test('whole KRX day, immutable preopen, separate daily output, 9 hourly pairs, restart', async t => {
  const {run, calls, events, store} = fixture(t);
  await run(480, 1020);
  assert.equal(events[0].status, 'published', JSON.stringify(events));
  assert.ok(events.every(e => ['published','saved','skipped_no_change'].includes(e.status)
    || e.macro === 'covered' && e.reports === 'covered' && e.closes === 'covered'), JSON.stringify(events));
  assert.equal(calls.filter(([, id]) => id === '/search').length, 10);
  assert.equal(calls.filter(([, id]) => id === '/v1/agent').length, 2);
  assert.equal((await store(DAILY_MACRO)).length, 1);
  assert.equal((await store(DAILY_REPORTS)).length, 1);
  assert.ok((await store(MI_SUMMARIES)).length >= 2);
  closePrismLocalStores();
  const data = await read();
  assert.equal(data.report.sourceClass, 'observed');
  assert.equal(data.macro.stage, '08');
  assert.equal(data.dailyMacro.executive_summary.items.length, 3);
  assert.equal(data.dailyReport.sections.length, 4);
  calls.length = 0;
  await run(480, 1020);
  assert.deepEqual(calls, []);
  assert.equal(events.at(-1).status, 'already_run');
});

test('retry only missing source and summary, not other hours', async t => {
  const {run, failures, calls, store} = fixture(t);
  failures.add('/search');
  assert.equal((await run(960)).status, 'incomplete');
  failures.clear();
  failures.add('/v1/responses');
  calls.length = 0;
  assert.equal((await run(960)).status, 'incomplete');
  assert.deepEqual(calls.map(c => c[1]), ['/search', '/v1/responses']);
  failures.clear();
  calls.length = 0;
  assert.equal((await run(960)).status, 'saved');
  assert.deepEqual(calls.map(c => c[1]), ['/v1/responses']);
  await run(1020);
  assert.equal((await store(MI_RUNS, {source: 'eq.official_sources'})).length, 2);
});

test('legacy per-company coverage, reconstructed macro and late retry', async t => {
  const {run, store, calls, failures} = fixture(t);
  await store(WATCHLIST, {ticker: 'eq.010120'}, {method: 'PATCH', body: {enabled: true}});
  const at = new Date(time(510)).toISOString();
  await store(REPORTS, {}, {method: 'POST', body: {ticker: '010060', report_date: date, collected_at: at,
    phase: 'preopen', provider: 'Perplexity', sections: [{summary: 'existing', sources: [{url: 'https://example.invalid'}]}]}});
  await store(MACRO, {}, {method: 'POST', body: {ticker: '010060', report_date: date, phase: 'reconstructed', stage: 'archive'}});
  failures.add('/v1/agent');
  assert.equal((await run(530)).macro, 'failed');
  assert.equal(calls.filter(c => c[1] === '/v1/agent').length, 2);
  assert.equal(calls.filter(c => c[1] === '/fred/series/observations').length, 9);
  failures.clear();
  calls.length = 0;
  await run(550);
  assert.equal(calls.filter(c => c[1] === '/v1/agent').length, 2);
  assert.equal((await store(DAILY_REPORTS))[0].phase, 'late');
  assert.equal((await read()).report.sections[0].summary, 'existing');
  assert.equal((await read()).macro.phase, 'late');
});

test('missing credentials, missed dispatch and cutoff never create observed evidence', async t => {
  const {run, env, calls, events, store} = fixture(t);
  delete env.FRED_API_KEY;
  await run(481, 481);
  assert.equal(events[0].status, 'missed_slot');
  assert.equal((await run(600)).status, 'missing_config');
  await run(1036);
  assert.deepEqual(calls, []);
  assert.deepEqual(await store(MI_RUNS), []);
});

test('a legacy daily summary and briefing prevent repeat charges but cannot prove 08:00', async t => {
  const {run, calls, store} = fixture(t);
  await run(530);
  const [macro] = await store(DAILY_MACRO, {stage: 'eq.summary'});
  const [report] = await store(DAILY_REPORTS);
  for (const [table, row] of [[MACRO, macro], [REPORTS, report]]) {
    await store(table, {on_conflict: 'report_date'}, {method: 'POST', body: row});
  }
  await store(DAILY_MACRO, {}, {method: 'DELETE'});
  await store(DAILY_REPORTS, {}, {method: 'DELETE'});
  calls.length = 0;
  await run(530);
  assert.deepEqual(calls, []);
  assert.equal((await read()).report.sourceClass, undefined);
  await store(REPORTS, {}, {method: 'PATCH', body: {status: 'partial'}});
  await store(MACRO, {}, {method: 'PATCH', body: {executive_summary: null}});
  await run(530);
  assert.deepEqual(calls.map(c => c[1]), ['/v1/agent', '/v1/agent']);
});

test('a partial official run does not cover its slot or invalidate a successful search', async t => {
  const {run, failures, calls} = fixture(t);
  failures.add('/api/list.json');
  assert.equal((await run(1020)).status, 'incomplete');
  failures.clear();
  calls.length = 0;
  assert.equal((await run(1020)).status, 'saved');
  assert.equal(calls.filter(c => c[1] === '/search').length, 0);
  assert.equal(calls.filter(c => c[1] === '/api/list.json').length, 1);
});

test('future citation cannot cover a daily briefing and a conflicting close is preserved', async t => {
  const {run, calls, store} = fixture(t);
  await run(530);
  const [report] = await store(DAILY_REPORTS);
  const sections = report.sections.map(section => ({...section, sources:section.sources.map(source =>
    ({...source, publishedAt:new Date(time(555)).toISOString()}))}));
  await store(DAILY_REPORTS, {}, {method:'PATCH',body:{sections}});
  const table = 'prism_v3_market_history';
  const query = {id:'eq.MI-close:NASDAQ:'+session.usSession};
  const [original] = await store(table,query);
  await store(table,query,{method:'PATCH',body:{payload:{...original.payload,synthetic:true}}});
  calls.length = 0;
  assert.equal((await run(550)).closes, 'failed');
  assert.deepEqual(calls.filter(c => c[1].includes('agent') || c[1].includes('fredgraph')).map(c => c[1]), ['/v1/agent']);
  assert.equal((await store(table,query))[0].payload.synthetic,true);
});
