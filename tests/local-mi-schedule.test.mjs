import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync, openSync, closeSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {validEvidenceAt} from '../tools/market_intelligence_preopen.mjs';
import {normalizePerplexityResults} from '../tools/market_intelligence_capture.mjs';
import {scheduleDay} from '../deploy/local-mi-schedule.mjs';
import {createPrismLocalStore, closePrismLocalStores} from '../tools/prism_local_store.mjs';
import {DAILY_MACRO, DAILY_REPORTS, MACRO, REPORTS, MI_RUNS, MI_SUMMARIES, WATCHLIST} from '../tools/market_intelligence_tables.mjs';
import handler from '../server/handlers/market-intelligence.mjs';

const date = '2025-12-10';
const defaultSession = {date, marketOpen: date + 'T09:00:00+09:00', usSession: '2025-12-09', usClose: '2025-12-09T21:00:00Z'};
const time = minutes => Date.parse(date + 'T00:00:00+09:00') + minutes * 60000;
const read = async () => (await handler(new Request('http://localhost/api/market-intelligence?ticker=010060&date=' + date))).json();

function fixture(t, {mixed = false, rising = false, audit = false, futureSearch = false, metadata} = {}) {
  const session = audit ? {date:'2026-09-11', marketOpen:'2026-09-11T09:00:00+09:00',
    usSession:'2026-09-10', usClose:'2026-09-10T20:00:00Z'} : defaultSession;
  const time = minutes => Date.parse(session.date + 'T00:00:00+09:00') + minutes * 60000;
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
    if (failures.has(id) || failures.has(endpoint.searchParams.get('series_id'))) throw new Error('fixture outage');
    if (id === '/fred/series/observations') return Response.json({observations: [{date: session.usSession, value: rising && now < time(600) ? '95' : '100'}]});
    if (id === '/api/list.json') return Response.json({status: '013'});
    const link = {id: 1, title: 'OCI Holdings', date: session.usSession, snippet: 'solar', url: 'https://example.invalid/oci'};
    const results = metadata ? [link,{...link,id:2,url:'https://example.invalid/second',...metadata}] : null;
    if (id === '/search' && results) return Response.json({id:'fixture',results});
    if (id === '/search') return Response.json({id:'fixture', results:futureSearch
      ? [link,{...link,url:'https://example.invalid/later',date:new Date(now+60000).toISOString()}] : [link]});
    if (id === '/graph/fredgraph.csv') return new Response('observation_date,NASDAQCOM\n2025-12-08,95\n2025-12-09,100');
    if (id === '/etf/tan/history/') return new Response('{t:"2025-12-08",c:95,v:9,h:95},{t:"2025-12-09",c:100,v:9,h:100}');
    const message = body => Response.json({status: 'completed', output: [{type: 'search_results', results: results ?? (mixed ? [link, {...link,id:2,url:'https://example.invalid/later',published_at:new Date(time(570)).toISOString()}] : [link])},
      {type: 'message', content: [{type: 'output_text', text: JSON.stringify(body)}]}]});
    if (id === '/v1/agent') {
      const keys = JSON.parse(options.body).response_format.json_schema.schema.required;
      return message(Object.fromEntries(keys.map((key,i) => [key, {text: 'dated', summary: 'brief', source_ids: (mixed || metadata) && i ? [2] : [1], indicator_ids: []}])));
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
  const query = {id:'eq.MI-close:NASDAQ:'+defaultSession.usSession};
  const [original] = await store(table,query);
  await store(table,query,{method:'PATCH',body:{payload:{...original.payload,synthetic:true}}});
  calls.length = 0;
  assert.equal((await run(550)).closes, 'failed');
  assert.deepEqual(calls.filter(c => c[1].includes('agent') || c[1].includes('fredgraph')).map(c => c[1]), ['/v1/agent']);
  assert.equal((await store(table,query))[0].payload.synthetic,true);
});

test('10:02 DART retry preserves 10:00 material changes across restart', async t => {
  const {run, failures, calls, store} = fixture(t,{rising:true});
  await run(540);
  failures.add('/api/list.json');
  assert.equal((await run(600)).status, 'incomplete');
  const [first] = await store(MI_RUNS, {source:'eq.official_sources',scheduled_slot_kst:'eq.10'});
  assert.equal(first.meaningful_change_count, 7);
  closePrismLocalStores();
  calls.length = 0;
  failures.clear();
  await run(602);
  assert.deepEqual(calls.map(c => c[1]), ['/api/list.json','/v1/responses']);
  const [summary] = await store(MI_SUMMARIES);
  const [retry] = await store(MI_RUNS, {id:'eq.'+summary.source_run_ids[0]});
  assert.equal(retry.meaningful_change_count,7);
  assert.deepEqual(retry.reused_receipt_ids,first.receipt_ids);
  assert.equal(summary.evidence_ids.length,8);
  calls.length = 0;
  await run(603);
  assert.deepEqual(calls, []);
});

test('retry just the failed FRED series even with an empty successful DART response', async t => {
  const {run, failures, calls} = fixture(t,{rising:true});
  await run(540);
  failures.add('SP500');
  assert.equal((await run(600)).status,'incomplete');
  failures.clear();
  calls.length = 0;
  await run(602);
  assert.deepEqual(calls.map(c => c[1]), ['/fred/series/observations','/v1/responses']);
});

test('mixed future citations cannot complete or persist an editorial report or summary', async t => {
  const {run, store} = fixture(t, {mixed:true});
  const event = await run(530);
  assert.equal(event.reports, 'failed');
  assert.equal(event.macro, 'failed');
  assert.deepEqual(await store(DAILY_REPORTS), []);
  assert.equal((await store(DAILY_MACRO)).some(row => row.executive_summary),false);
});

test('stored future-backed text cannot suppress retry while valid numbers remain reusable', async t => {
  const {run, store, calls} = fixture(t);
  await run(530);
  const [row] = await store(DAILY_MACRO,{stage:'eq.summary'});
  const summary = row.executive_summary;
  summary.items.at(-1).sources[0].publishedAt = new Date(time(570)).toISOString();
  await store(DAILY_MACRO,{stage:'eq.summary'},{method:'PATCH',body:{executive_summary:summary}});
  assert.equal((await read()).dailyMacro.executive_summary,null);
  calls.length = 0;
  await run(531);
  assert.deepEqual(calls.map(c=>c[1]), ['/v1/agent']);
});

function auditFixture(env) {
  const file = path.join(env.PRISM_STORAGE_ROOT,'minutes.json');
  writeFileSync(file,JSON.stringify({version:1,ticker:'010060',sessions:[]}));
  return () => {
    const output = file + '.audit';
    const fd = openSync(output,'w');
    try {
      execFileSync(process.execPath,['--max-old-space-size=128','tools/audit_mi_coverage.mjs',env.PRISM_STORAGE_ROOT,file],
        {stdio:['ignore',fd,'ignore'],timeout:8000});
    } finally { closeSync(fd); }
    return JSON.parse(readFileSync(output)).scopes;
  };
}

test('date audit and restart agree after a failed summary followed by success', async t => {
  const {run, failures, env, calls, store} = fixture(t,{audit:true});
  failures.add('/v1/responses');
  assert.equal((await run(960)).status,'incomplete');
  failures.clear();
  assert.equal((await run(960)).status,'saved');
  const query = {source:'eq.luna_summary'};
  const rows = await store(MI_RUNS,query);
  assert.equal(rows.length,2);
  const audit = auditFixture(env);
  for (const order of [rows,[...rows].reverse()]) {
    await store(MI_RUNS,query,{method:'DELETE'});
    for (const row of order) await store(MI_RUNS,{}, {method:'POST',body:row});
    assert.deepEqual(audit()['summary.16'].complete,['2026-09-11']);
    calls.length = 0;
    assert.equal((await run(960)).status,'already_run');
    assert.deepEqual(calls,[]);
  }
  await store(MI_SUMMARIES,{}, {method:'PATCH',body:{evidence_ids:['unlinked']}});
  assert.deepEqual(audit()['summary.16'].partial,['2026-09-11']);
});


test('one future search citation blocks the observed pair and hourly summary', async t => {
  const {run, store, calls} = fixture(t,{futureSearch:true});
  assert.equal((await run(480)).status,'failed');
  assert.deepEqual(await store(REPORTS),[]);
  assert.equal((await run(960)).status,'incomplete');
  assert.equal(calls.filter(c=>c[1]==='/v1/responses').length,0);
});

for (const [name,metadata] of [
  ['zone-less next day',{date:'2025-12-11T01:00:00'}],
  ['ambiguous date',{date:date+'T07:00:00'}],
  ['unqualified update',{last_updated:date+'T07:00:00'}],
  ['future instant',{date,published_at:date+'T16:02:00+09:00'}],
  ['conflicting day',{date,published_at:'2025-12-09T07:00:00+09:00'}],
  ['conflicting times',{date:date+'T07:00:00+09:00',published_at:date+'T07:01:00+09:00'}],
]) test('mixed good and bad source metadata blocks all phases: '+name, async t => {
  const {run,store,calls} = fixture(t,{metadata});
  const sealed = await run(480);
  const editorial = await run(530);
  const hourly = await run(960);
  assert.deepEqual([sealed.status,editorial.reports,editorial.macro,hourly.status],
    ['failed','failed','failed','incomplete']);
  assert.deepEqual(await store(REPORTS),[]);
  assert.deepEqual(await store(DAILY_REPORTS),[]);
  assert.equal((await store(DAILY_MACRO)).some(row => row.executive_summary),false);
  assert.equal(calls.filter(c=>c[1]==='/v1/responses').length,0);
});

test('date precision survives capture and ambiguous persisted metadata fails ingestion', () => {
  const capturedAt = new Date(time(480)).toISOString();
  const link = {title:'OCI',url:'https://example.invalid/oci',date,last_updated:date};
  const capture = fields => normalizePerplexityResults({results:[{...link,...fields}]},{capturedAt})[0];
  const row = capture({});
  const receipt = {...row,source_version_id:row.id,content_sha256:row.content_hash};
  const valid = (source,proof=receipt) => validEvidenceAt(source,proof,date,time(480));
  assert.equal(row.published_at,null);
  assert.equal(row.publication_precision,'date');
  assert.equal(valid(row),true);
  assert.equal(valid({...row,published_raw:date+'T07:00:00'}),false);
  assert.equal(valid(row,{...receipt,published_at:date+'T07:00:00'}),false);
  assert.equal(valid({...row,published_at:'2025-12-09T01:00:00Z'}),false);
  const instant = '2025-12-09T22:30:00.000Z';
  assert.equal(capture({published_at:date+'T07:30:00+09:00'}).published_at,instant);
  assert.equal(capture({date:date+'T07:30:00+09:00',published_at:instant}).published_at,instant);
  assert.equal(valid({...row,published_date:'2025-12-09'},{...receipt,published_date:'2025-12-09'}),false);
});

test('same-day date and update without times remain editorial at 08:50', async t => {
  const {run,store} = fixture(t,{metadata:{date,last_updated:date}});
  const editorial = await run(530);
  assert.deepEqual([editorial.reports,editorial.macro],['covered','covered']);
  assert.equal((await store(DAILY_REPORTS)).length,1);
  assert.deepEqual(await store(REPORTS),[]);
  assert.deepEqual(await store(MACRO),[]);
});

for (const [phase,early,start,end] of [
  ['preopen','08:05','08:50','09:00'], ['late','09:05','09:10','09:25'],
]) test('audit bounds each capture, receipt and summary for '+phase, async t => {
  const {run,env,store} = fixture(t,{audit:true});
  const audit = auditFixture(env);
  const day = '2026-09-11';
  await run(530);
  const [report] = await store(DAILY_REPORTS);
  const [macro] = await store(DAILY_MACRO,{stage:'eq.summary'});
  const iso = hhmm => new Date(day+'T'+hhmm+':00+09:00').toISOString();
  for (const [capture,receipt,inner,expected] of [
    [early,early,early,false],[early,start,early,false],[start,end,start,false],
    [start,start,early,false],[start,start,start,true],
  ]) {
    await store(DAILY_REPORTS,{}, {method:'DELETE'});
    await store(DAILY_MACRO,{}, {method:'DELETE'});
    const sections = report.sections.map(section=>({...section,sources:section.sources.map(source=>
      ({...source,capturedAt:iso(inner),availableAt:iso(inner)}))}));
    await store(DAILY_REPORTS,{on_conflict:'ticker,report_date,phase,collected_at'}, {method:'POST',body:{...report,phase,sections,
      collected_at:iso(capture),available_at:iso(receipt)}});
    await store(DAILY_MACRO,{on_conflict:'report_date,phase,captured_at,stage'}, {method:'POST',body:{...macro,phase,captured_at:iso(capture),available_at:iso(receipt),
      executive_summary:{...macro.executive_summary,generatedAt:iso(inner)},
      indicators:macro.indicators.map(item=>({...item,capturedAt:iso(inner),availableAt:iso(inner)}))}});
    const scopes = audit();
    for (const scope of ['oci','macro','indicators','executive'])
      assert.equal(scopes[scope+'.'+phase].complete.includes(day),expected,[scope,phase,capture,receipt,inner].join(' '));
  }
});
