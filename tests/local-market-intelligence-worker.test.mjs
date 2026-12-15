import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync, symlinkSync, existsSync, mkdirSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {marketIntelligenceStore} from '../tools/local_market_intelligence_store.mjs';
import {DECISIONS, generateAgentDecision, packAgentEvidence, hasLocalKrxSession, readAgentDecisions} from '../tools/agent_daily_decisions.mjs';
import {claimIntake, publishIntake} from '../tools/local_market_intelligence_intake.mjs';
import {fixtureTiming} from '../tools/local_market_intelligence_verification.mjs';
import {runWorker} from '../deploy/local-market-intelligence-worker.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {createPrismLocalReadStore, createPrismLocalStore, closePrismLocalStores} from '../tools/prism_local_store.mjs';
import {MACRO, REPORTS, MI_COMPLETIONS, MI_INTAKE, MI_LOCKS, MI_EVIDENCE, MI_RECEIPTS, MI_RUNS, MI_SNAPSHOTS, WATCHLIST} from '../tools/market_intelligence_tables.mjs';
import handler from '../server/handlers/market-intelligence.mjs';
import {marketIntelligenceContext, marketIntelligenceEvidence} from '../tools/market_intelligence_context.mjs';
import {macroTimeline} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {exportObservedPreopen, validSession} from '../tools/market_intelligence_preopen.mjs';
import {LocalReleaseManager} from '../deploy/local-release-manager.mjs';

const date = '2025-12-10';
const target = Date.parse(date + 'T08:00:00+09:00');
const session = {date, marketOpen: date + 'T09:00:00+09:00', usSession: '2025-12-09',
  usClose: '2025-12-09T21:00:00Z'};

function fixture(t, {lag = 0, delay = 2000, searchDate = date, empty = false, fail = ''} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'prism-mi-worker-'));
  t.after(() => {
    closePrismLocalStores();
    rmSync(root, {recursive: true, force: true});
  });
  let now = target + lag;
  const calls = [];
  const env = {PRISM_STORAGE_ROOT: root, PRISM_LOCAL_MI_ENABLED: '1', DART_CORP_CODE_010060: '00000000',
    FRED_API_KEY: 'fixture', DART_API_KEY: 'fixture', PERPLEXITY_API_KEY: 'fixture'};
  const fetcher = async (input, options) => {
    const url = new URL(input);
    calls.push([url.hostname, url.pathname, options.method ?? 'GET', options.redirect]);
    await new Promise(resolve => setImmediate(resolve));
    now = target + delay;
    if (url.hostname === fail) throw new Error('fixture');
    if (url.hostname === 'api.stlouisfed.org') return Response.json({
      observations: [{date: session.usSession, value: '4.2'}],
    });
    if (url.hostname === 'opendart.fss.or.kr') return Response.json({status: '013'});
    if (url.hostname === 'api.perplexity.ai') return Response.json({id: 'req-1', results: empty ? [] : [{
      title: 'OCI Holdings update', url: 'https://example.invalid/oci', date: searchDate, snippet: 'solar',
    }]});
    throw new Error('unexpected_endpoint');
  };
  const run = (args = {}) => runWorker({env, sessions: () => [session], clock: () => new Date(now),
    wait: async at => { assert.equal(at, target); now = target; }, once: true, report() {}, fetcher, ...args});
  return {run, root, env, calls, fetcher, store: createPrismLocalStore({root})};
}

test('scheduled worker, durable claim, closed/reopened SQLite and actual local API', async t => {
  const {run, calls, store, root} = fixture(t, {lag: -1});
  const statuses = await Promise.all([run(), run()]);
  assert.ok(statuses.includes('published'), JSON.stringify(statuses));
  assert.equal(await run(), 'already_run');
  assert.equal(calls.length, 11);
  assert.equal(calls.filter(([host]) => host === 'api.stlouisfed.org').length, 9);
  assert.ok(calls.every(([, , , redirect]) => redirect === 'error'));
  assert.deepEqual(calls.find(([host]) => host === 'api.perplexity.ai'),
    ['api.perplexity.ai', '/search', 'POST', 'error']);
  assert.equal((await store(MI_RUNS)).length, 2);
  assert.equal((await store(MI_INTAKE)).length, 1);
  closePrismLocalStores();
  const old = process.env.PRISM_STORAGE_ROOT;
  process.env.PRISM_STORAGE_ROOT = root;
  const server = process.env.LC04_IN_PROCESS ? null : createLocalDashboardServer();
  t.after(() => {
    server?.close();
    if (old == null) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = old;
  });
  if (server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  const base = server ? 'http://127.0.0.1:' + server.address().port : 'http://localhost';
  const request = server ? fetch : (url, options) => handler(new Request(url, options));
  const read = async params => {
    const url = new URL('/api/market-intelligence', base);
    url.search = new URLSearchParams({ticker: '010060', ...params});
    const response = await request(url);
    assert.equal(response.status, 200);
    return response.json();
  };
  const {macro, report} = await read({date});
  await checkDashboardView(t, base, request);
  assert.equal(macro.indicators.length, 9);
  assert.equal(macro.sourceClass, 'observed');
  assert.equal(report.sourceClass, 'observed');
  assert.equal(report.snapshotSha256, macro.snapshotSha256);
  assert.equal(report.sections.find(s => s.id === 'company').sources[0].publishedAt, null);
  assert.ok(macro.indicators.every(item => item.receiptId && item.runId && item.contentSha256));
  const before = await read({asOf: new Date(target + 1999).toISOString()});
  assert.equal(before.today, null);
  assert.equal(before.company, null);
  const at = await read({asOf: new Date(target + 2000).toISOString()});
  assert.deepEqual(at.today, macro);
  assert.deepEqual(at.company, report);
  await store(REPORTS, {}, {method: 'PATCH', body: {sections: []}});
  assert.equal(await run(), 'conflict');
  assert.equal((await read({date})).report, null);
  assert.equal(calls.length, 11);
});

test('disabled, calendar, dispatch limit and prerequisites fail closed', async t => {
  const {run, env, calls, store} = fixture(t);
  assert.equal(await run({env: {}}), 'disabled');
  assert.equal(await run({sessions: () => []}), 'holiday');
  assert.equal(await run({sessions: () => [{...session, usClose: date + 'T08:00:01+09:00'}]}), 'invalid_calendar');
  assert.equal(await run({clock: () => new Date(target + 1001)}), 'missed_slot');
  assert.equal(await run(), 'missed_slot');
  assert.equal((await store(MI_INTAKE)).length, 1);
  assert.equal(calls.length, 0);
  const missing = fixture(t);
  assert.equal(await missing.run({env: {...env, PRISM_STORAGE_ROOT: missing.root, FRED_API_KEY: ''}}), 'missed_slot');
  assert.equal(missing.calls.length, 0);
  const off = fixture(t);
  await off.store(WATCHLIST, {}, {method: 'PATCH', body: {enabled: false}});
  assert.equal(await off.run(), 'missed_slot');
  assert.equal(off.calls.length, 0);
});

test('capture limit, missing search, future evidence and provider failure', async t => {
  assert.equal(await fixture(t, {delay: 900000}).run(), 'published');
  for (const config of [{delay: 900001}, {empty: true}, {searchDate: '2025-12-11'},
    {fail: 'opendart.fss.or.kr'}, {fail: 'api.stlouisfed.org'}]) {
    const {run, calls, store} = fixture(t, config);
    assert.equal(await run(), 'failed');
    const count = calls.length;
    assert.equal(await run(), 'failed');
    assert.equal(calls.length, count);
    assert.deepEqual(await store(MACRO), []);
    assert.deepEqual(await store(REPORTS), []);
  }
});

test('second write failure rolls back both rows, recovery only uses sealed evidence', async t => {
  const {run, calls, store, root} = fixture(t);
  await store(MI_INTAKE);
  const db = new DatabaseSync(path.join(root, '4_local_database', 'prism.sqlite'));
  t.after(() => db.close());
  db.exec(`CREATE TRIGGER fail_report BEFORE INSERT ON prism_records WHEN NEW.table_name = '${REPORTS}'
    BEGIN SELECT RAISE(ABORT, 'offline failure'); END;`);
  assert.equal(await run(), 'unconfirmed');
  assert.equal((await store(MI_SNAPSHOTS)).length, 1);
  assert.deepEqual(await store(MACRO), []);
  assert.deepEqual(await store(REPORTS), []);
  db.exec('DROP TRIGGER fail_report');
  closePrismLocalStores();
  const recoveredAt = new Date(target + 20 * 60_000);
  let reads = 0;
  assert.equal(await publishIntake(root, date, () => ++reads === 1 ? new Date(target + 2000)
    : reads === 2 ? new Date(target + 3000) : recoveredAt), 'published');
  const [row] = await store(REPORTS);
  assert.equal(row.available_at, recoveredAt.toISOString());
  assert.equal(row.snapshotAsOf, new Date(target + 2000).toISOString());
  const at = Date.parse(date + 'T08:10:00+09:00');
  assert.equal((await marketIntelligenceContext(store, '010060', at)).company, null);
  assert.equal((await marketIntelligenceContext(store, '010060', date + 'T08:10:00+09:00')).company, null);
  assert.equal((await marketIntelligenceContext(store, '010060', date + 'T08:20:00+09:00')).company.available_at,
    recoveredAt.toISOString());
  const context = await marketIntelligenceContext(store, '010060', +recoveredAt);
  const unverified = (...args) => store(...args);
  const unsafe = await marketIntelligenceContext(unverified, '010060', +recoveredAt);
  assert.equal(unsafe.today, null);
  assert.equal(unsafe.company, null);
  assert.equal((await exportObservedPreopen(unverified, {date, asOf: recoveredAt.toISOString()})).status, 'unavailable');
  assert.ok(context.today.indicators.some(item => item.observedPrecision === 'date' && item.observedAt === null));
  const raw = at => exportObservedPreopen(store, {date, asOf: new Date(at).toISOString()});
  assert.equal((await raw(+recoveredAt - 1)).status, 'unavailable');
  assert.equal((await raw(+recoveredAt)).company.available_at, recoveredAt.toISOString());
  const packed = packAgentEvidence(context, null, +recoveredAt);
  assert.ok(packed.some(item => item.id.startsWith('company:')));
  assert.ok(packed.every(item => item.availableAt === recoveredAt.toISOString()));
  assert.equal((await marketIntelligenceContext(createPrismLocalReadStore({root}), '010060',
    +recoveredAt - 1)).company, null);
  const evidence = await marketIntelligenceEvidence(store, {start: date, end: date, ticker: '010060'});
  const replay = macroTimeline(evidence.rows, evidence.reports);
  assert.equal(replay(at, '010060').company, null);
  assert.equal(replay(+recoveredAt, '010060').company.available_at, row.available_at);
  await store(MI_EVIDENCE, {kind: 'eq.perplexity_search'}, {method: 'PATCH', body: {title: 'tampered'}});
  assert.equal(await run(), 'conflict');
  assert.equal(calls.length, 11);
});

test('uncertain external call and pre-existing data never trigger another attempt', async t => {
  const {run, root, calls, store} = fixture(t);
  assert.equal((await claimIntake(root, date, target, true)).acquired, true);
  closePrismLocalStores();
  assert.equal(await run(), 'unconfirmed');
  assert.equal(await run({clock: () => new Date(target + 301000)}), 'unconfirmed');
  assert.deepEqual(await store(MI_RUNS), []);
  assert.deepEqual(calls, []);
  const prior = fixture(t);
  const existing = {ticker: '010060', report_date: date, phase: 'preopen', sourceClass: 'synthetic'};
  await prior.store(REPORTS, {}, {method: 'POST', body: existing});
  assert.equal(await prior.run(), 'conflict');
  assert.deepEqual(await prior.store(REPORTS), [existing]);
  assert.deepEqual(prior.calls, []);
});

test('a sealed snapshot cannot be newly published at 08:50', async t => {
  const {run, root, store, calls} = fixture(t);
  await store(MI_INTAKE);
  const db = new DatabaseSync(path.join(root, '4_local_database', 'prism.sqlite'));
  db.exec(`CREATE TRIGGER fail_macro BEFORE INSERT ON prism_records WHEN NEW.table_name = '${MACRO}'
    BEGIN SELECT RAISE(ABORT, 'fixture'); END;`);
  assert.equal(await run(), 'unconfirmed');
  db.exec('DROP TRIGGER fail_macro');
  db.close();
  let tick = 0;
  assert.equal(await publishIntake(root, date, () => new Date(target + 3000000 - Math.max(0, 2 - tick++))), 'expired');
  assert.equal(await run({clock: () => new Date(target + 50 * 60_000)}), 'expired');
  assert.equal((await store(MI_SNAPSHOTS)).length, 1);
  assert.deepEqual(await store(MACRO), []);
  assert.deepEqual(await store(REPORTS), []);
  assert.equal(calls.length, 11);
});

// Exercise the actual mount and renderer without a browser or a hosted endpoint.
async function checkDashboardView(t, base, request) {
  const {mountMarketIntelligence} = await import('../dashboard/swing/policy-lab/market-intelligence-view.mjs');
  const elements = new Map();
  const rendered = Promise.withResolvers();
  class Element {
    value = '010060';
    children = [];
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    addEventListener() {}
    set textContent(text) {
      this.label = text;
      if (this === elements.get('mi-status') && !text) rendered.resolve();
    }
  }
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(url, '/api/market-intelligence?ticker=010060');
    return request(base + url, options);
  });
  globalThis.Option = Element;
  globalThis.document = {
    createElement: () => new Element(),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
  };
  t.after(() => { delete globalThis.Option; delete globalThis.document; });
  const timer = setTimeout(() => rendered.reject(new Error('dashboard_render_timeout')), 3000);
  try {
    mountMarketIntelligence();
    await rendered.promise;
    for (const id of ['mi-macro', 'mi-report'])
      assert.match(JSON.stringify(elements.get(id)), /장전 실측 · 출처 확인/);
  } finally {
    clearTimeout(timer);
    globalThis.fetch.mock.restore();
  }
}

test('interrupted wait after durable preparation cannot retry', async t => {
  const {run, calls, store} = fixture(t, {lag: -20});
  const status = await run({
    wait: async () => { throw new Error('interrupted'); }});
  assert.equal(status, 'unconfirmed');
  assert.equal((await store(MI_INTAKE))[0].status, 'claimed');
  assert.equal(await run(), 'unconfirmed');
  assert.deepEqual(calls, []);
});

test('NYSE Sunday Dec 13, Saturday and mismatched New York dates fail before claim', async t => {
  const {run, calls, store} = fixture(t);
  const monday = '2026-12-14';
  assert.equal(validSession({date: monday, marketOpen: monday + 'T09:00:00+09:00',
    usSession: '2026-12-11', usClose: '2026-12-11T21:00:00Z'}), true);
  for (const [usSession, usClose] of [['2026-12-13', '2026-12-13T21:00:00Z'],
    ['2026-12-12', '2026-12-12T21:00:00Z'], ['2026-12-11', '2026-12-11T01:00:00Z']]) {
    assert.equal(await run({clock: () => new Date(monday + 'T08:00:00+09:00'),
      sessions: () => [{date: monday, marketOpen: monday + 'T09:00:00+09:00', usSession, usClose}]}),
    'invalid_calendar');
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await store(MI_INTAKE), []);
});

test('receipt identity is bound before recovery even for plausible ranks', async t => {
  for (const body of [{source_id: 'perplexity:other:999'}, {source_id: 'perplexity:req-1:2'},
    {provider_request_id: 'other'}]) {
    const {run, calls, store, root} = fixture(t);
    await store(MI_INTAKE);
    const db = new DatabaseSync(path.join(root, '4_local_database', 'prism.sqlite'));
    db.exec(`CREATE TRIGGER offline BEFORE INSERT ON prism_records WHEN NEW.table_name = '${REPORTS}'
      BEGIN SELECT RAISE(ABORT, 'fixture'); END;`);
    assert.equal(await run(), 'unconfirmed');
    db.exec('DROP TRIGGER offline');
    db.close();
    await store(MI_RECEIPTS, {source_id: 'eq.perplexity:req-1:1'}, {method: 'PATCH', body});
    assert.equal(await run(), 'unconfirmed');
    assert.deepEqual(await store(REPORTS), []);
    assert.equal(calls.length, 11);
  }
});

test('API rejects broken raw lineage before recheck and after conflict, including equivalent copies', async t => {
  const {run, store, root} = fixture(t);
  const old = process.env.PRISM_STORAGE_ROOT;
  process.env.PRISM_STORAGE_ROOT = root;
  t.after(() => {
    if (old === undefined) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = old;
  });
  const read = async params => {
    const response = await handler(new Request('http://localhost/api/market-intelligence?' +
      new URLSearchParams({ticker: '010060', ...params})));
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal(await run(), 'published');
  const [macro] = await store(MACRO);
  await store(DECISIONS, {}, {method: 'POST', body: {mode: 'observed', ticker: '010060',
    version: 'A1-v2', target_date: date, as_of: macro.available_at}});
  assert.equal((await readAgentDecisions(store, '010060', {start: date, mode: 'observed'})).length, 1);
  closePrismLocalStores();
  assert.deepEqual((await read({date})).macro, macro);
  assert.equal((await read({asOf: date + 'T08:10:00+09:00'})).company.sourceClass, 'observed');
  await store(MI_EVIDENCE, {kind: 'eq.perplexity_search'}, {method: 'PATCH', body: {title: 'tampered'}});
  const checkConsumers = async () => {
    const asOf = new Date(target + 600000).toISOString();
    assert.equal((await exportObservedPreopen(store, {date, asOf})).status, 'unavailable');
    assert.equal((await marketIntelligenceContext(marketIntelligenceStore(), '010060', asOf)).today, null);
    assert.deepEqual(await readAgentDecisions(store, '010060', {start: date, mode: 'observed'}), []);
    assert.equal((await marketIntelligenceContext(createPrismLocalReadStore({root}), '010060',
      target + 600000)).today, null);
    const at = target + 600000;
    assert.equal((await marketIntelligenceContext(store, '010060', at)).company, null);
    assert.deepEqual(await marketIntelligenceEvidence(store, {start: date, end: date, ticker: '010060'}),
      {rows: [], reports: []});
    assert.equal(await hasLocalKrxSession(store, '010060', date), false);
    await assert.rejects(generateAgentDecision({store, ticker: '010060', date, mode: 'observed',
      clock: () => at, fetcher: assert.fail}), /장전 거시/);
  };
  await checkConsumers();
  assert.equal((await read({date})).report, null);
  assert.equal((await read({})).macro, null);
  assert.equal(await run(), 'conflict');
  assert.equal((await store(MI_INTAKE))[0].status, 'conflict');
  await checkConsumers();
  await store(MACRO, {}, {method: 'POST', body: {...macro, stage: '07', sourceClass: null, intakeId: null}});
  const view = await read({asOf: date + 'T08:10:00+09:00'});
  await checkConsumers();
  assert.equal(view.today, null);
  assert.equal(view.company, null);
  assert.deepEqual((await read({})).recentDates, []);
  await store(REPORTS, {}, {method: 'POST', body: {ticker: '010060', report_date: session.usSession,
    phase: 'preopen', collected_at: session.usSession + 'T08:00:00+09:00', sections: []}});
  assert.equal((await read({})).report.report_date, session.usSession);
  assert.equal((await read({date})).report, null);
});

test('manager and worker reject overlapping roots and database redirects before initialization', async t => {
  const {root, run, env, calls} = fixture(t);
  const release = fixture(t).root;
  const alias = path.join(root, 'alias');
  symlinkSync(release, alias, 'dir');
  for (const storageRoot of ['relative', release, path.dirname(release), path.join(alias, 'missing')])
    assert.throws(() => new LocalReleaseManager({root: release, storageRoot, env}), /sqlite_root/);
  assert.equal(await run({env: {...env, PRISM_LOCAL_RELEASE_HOME: release, PRISM_STORAGE_ROOT: alias}}),
    'invalid_storage');
  assert.equal(await run({env: {...env, PRISM_STORAGE_ROOT: 'relative'}}), 'invalid_storage');
  symlinkSync(release, path.join(root, '4_local_database'), 'dir');
  assert.equal(await run(), 'invalid_storage');
  await assert.rejects(createPrismLocalStore({root})(MI_INTAKE), /sqlite_root_redirect/);
  assert.equal(existsSync(path.join(release, 'prism.sqlite')), false);
  const other = fixture(t);
  const dir = path.join(other.root, '4_local_database');
  mkdirSync(dir);
  const destination = path.join(release, 'missing.sqlite');
  symlinkSync(destination, path.join(dir, 'prism.sqlite'));
  assert.equal(await other.run(), 'invalid_storage');
  assert.equal(existsSync(destination), false);
  assert.deepEqual(calls, []);
});

test('first dispatch per provider is measured, further series can follow later', async t => {
  const {run, fetcher, store, calls} = fixture(t);
  let lag = 14;
  const first = new Map();
  const status = await run({testTiming: fixtureTiming, clock: () => new Date(target + lag), fetcher(url, options) {
    const host = new URL(url).hostname;
    if (!first.has(host)) first.set(host, lag);
    lag = first.size === 3 ? 2000 : lag + 10;
    return fetcher(url, options);
  }});
  assert.equal(status, 'published');
  assert.equal(calls.length, 11);
  const [official] = await store(MI_RUNS, {source: 'eq.official_sources'});
  assert.equal(official.slot_lag_ms, 14);
  assert.equal(Date.parse(official.started_at), target + 14);
  assert.equal(Date.parse(official.dart_started_at), target + first.get('opendart.fss.or.kr'));
  assert.equal((await store(MI_RUNS, {source: 'eq.perplexity_search'}))[0].slot_lag_ms,
    first.get('api.perplexity.ai'));
  assert.equal(await fixture(t, {lag: 1000}).run({testTiming: fixtureTiming}), 'published');
  assert.equal((await marketIntelligenceContext(store, '010060', target + 5000)).today, null);
  assert.equal(await run(), 'conflict');
});

test('timed WSL disk dry run records actual first dispatch', {timeout: 10000}, async t => {
  const samples = [];
  for (let i = 0; i < 30; i++) {
    const {run, fetcher, store} = fixture(t);
    const scheduled = Date.now() + 40;
    const first = new Map();
    const status = await run({testTiming: fixtureTiming, wait: undefined, clock: () => new Date(target + (Date.now() - scheduled)),
      fetcher(url, options) {
        const host = new URL(url).hostname;
        if (!first.has(host)) first.set(host, Date.now() - scheduled);
        return fetcher(url, options);
      }});
    assert.equal(status, 'published');
    assert.equal(first.size, 3);
    assert.equal((await store(MI_INTAKE)).length, 1);
    samples.push(...first.values());
    closePrismLocalStores();
  }
  assert.ok(samples.every(ms => ms >= 0 && ms <= 1000));
  t.diagnostic('dispatch ms ' + JSON.stringify({n: samples.length, min: Math.min(...samples), max: Math.max(...samples)}));
});

test('calendar Python must be absolute and documented with pinned dependencies', async t => {
  const {run, calls, env, store} = fixture(t);
  for (const python of ['', 'relative/python']) {
    assert.equal(await run({env: {...env, PRISM_MI_PYTHON: python}, sessions: undefined}), 'unconfirmed');
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await store(MI_INTAKE), []);
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  for (const text of ['PRISM_MI_PYTHON', 'absolute path', 'pandas-market-calendars==5.3.1.2', 'Asia/Seoul'])
    assert.ok(readme.includes(text));
});

test('observed company reports require a valid publication time and legacy reports retain collection time', () => {
  const legacy = {ticker: '010060', report_date: date, phase: 'preopen', collected_at: date + 'T08:00:02+09:00'};
  const at = target + 30 * 60_000;
  const lookup = row => macroTimeline([], [row])(at, legacy.ticker).company;
  assert.equal(lookup(legacy), legacy);
  for (const fields of [{}, {available_at: null}, {available_at: 'invalid'},
    {available_at: date + 'T08:00:01+09:00'}, {available_at: date + 'T09:00:00+09:00'}])
    assert.equal(lookup({...legacy, sourceClass: 'observed', ...fields}), null);
});

test('altering a run request ID or start time invalidates both published rows', async t => {
  for (const body of [{provider_request_id: 'other'}, {started_at: new Date(target + 1).toISOString()},
    {slot_lag_ms: 1}]) {
    const {run, store, calls} = fixture(t);
    assert.equal(await run(), 'published');
    await store(MI_RUNS, {source: 'eq.perplexity_search'}, {method: 'PATCH', body});
    assert.equal(await run(), 'conflict');
    assert.equal(await run(), 'conflict');
    assert.equal(calls.length, 11);
  }
});

test('the actual SQLite lock commit can move the clock beyond dispatch', async t => {
  const {run, root, calls, store} = fixture(t);
  await store(MI_INTAKE);
  const db = new DatabaseSync(path.join(root, '4_local_database', 'prism.sqlite'), {readOnly: true});
  t.after(() => db.close());
  const locks = db.prepare('SELECT COUNT(*) AS n FROM prism_records WHERE table_name = ?');
  const clock = () => new Date(target + (locks.get(MI_LOCKS).n ? 600000 : 0));
  assert.equal(await run({clock}), 'missed_slot');
  assert.equal(locks.get(MI_LOCKS).n, 2);
  assert.equal(await run(), 'missed_slot');
  assert.deepEqual(calls, []);
});

test('no early request or later first dispatch, even if other providers have started', async t => {
  const early = fixture(t, {lag: -1});
  assert.equal(await early.run({wait: async () => {}}), 'missed_slot');
  assert.deepEqual(early.calls, []);
  for (const [n, lag] of [[1, 1001], [2, 1001], [3, 900001]]) {
    const {run, calls, store} = fixture(t);
    const status = await run({clock: () => new Date(target + (calls.length >= n ? lag : 0))});
    assert.equal(status, 'missed_slot');
    assert.equal(await run(), 'missed_slot');
    assert.equal(calls.length, n);
    assert.deepEqual(await store(MI_SNAPSHOTS), []);
  }
});

test('snapshot validation and insertion crossing 08:15 roll back without retry', async t => {
  for (const after of [1, 3]) {
    const {run, root, store, calls} = fixture(t);
    await store(MI_INTAKE);
    const db = new DatabaseSync(path.join(root, '4_local_database', 'prism.sqlite'), {readOnly: true});
    t.after(() => db.close());
    const released = db.prepare("SELECT COUNT(*) AS n FROM prism_records WHERE table_name = ? AND json_extract(value_json,'$.released_at') IS NOT NULL");
    let ticks = 0;
    const clock = () => new Date(target + (released.get(MI_LOCKS).n === 2 ? 900000 + Number(++ticks > after) : 0));
    assert.equal(await run({clock}), 'failed');
    assert.deepEqual(await store(MI_SNAPSHOTS), []);
    assert.equal(await run(), 'failed');
    assert.equal(calls.length, 11);
  }
});

test('staged disk rows stay unavailable until validation and final transaction finish', async t => {
  for (const lag of [2999999, 3000000]) {
    const {run, root, store, calls} = fixture(t);
    await store(MI_INTAKE);
    const db = new DatabaseSync(path.join(root, '4_local_database', 'prism.sqlite'));
    t.after(() => db.close());
    db.exec(`CREATE TRIGGER interrupt BEFORE UPDATE ON prism_records WHEN NEW.table_name = '${MI_INTAKE}'
      AND json_extract(NEW.value_json,'$.status') = 'published'
      BEGIN SELECT RAISE(ABORT, 'fixture'); END;`);
    assert.equal(await run(), 'unconfirmed');
    db.exec('DROP TRIGGER interrupt');
    closePrismLocalStores();
    assert.equal((await store(MI_INTAKE))[0].status, 'staged');
    const lookup = ms => marketIntelligenceContext(store, '010060', target + ms);
    assert.equal((await lookup(lag)).company, null);
    let reads = 0;
    const status = await publishIntake(root, date, () => new Date(target + (++reads < 3 ? 2000 : lag)));
    assert.equal(status, lag === 3000000 ? 'expired' : 'published');
    assert.equal((await lookup(lag - 1)).today, null);
    if (status === 'published') {
      assert.equal((await lookup(lag)).company.available_at, new Date(target + lag).toISOString());
      assert.equal(await run(), 'already_run');
    } else {
      assert.equal((await lookup(lag)).company, null);
    }
    assert.equal(calls.length, 11);
  }
});

test('wrapped fetch does not enable fixture timing', async t => {
  const {run, calls, fetcher} = fixture(t, {lag: 14});
  assert.equal(await run({fetcher: fetcher.bind(globalThis)}), 'missed_slot');
  assert.deepEqual(calls, []);
});

test('completion observed through a second connection gates both durable commits', async t => {
  for (const [table, lag] of [[MI_SNAPSHOTS, 900001], [MI_INTAKE, 3000001], [MI_INTAKE, 1200000]]) {
    const {run, root, store, calls} = fixture(t);
    await store(MI_INTAKE);
    const db = new DatabaseSync(path.join(root, '4_local_database', 'prism.sqlite'), {readOnly: true});
    t.after(() => db.close());
    const seen = db.prepare(`SELECT 1 FROM prism_records WHERE table_name = ?
      AND (table_name = '${MI_SNAPSHOTS}' OR json_extract(value_json,'$.status') = 'published')`);
    const clock = () => new Date(target + (seen.get(table) ? lag : 0));
    const status = await run({clock});
    const lookup = ms => marketIntelligenceContext(store, '010060', target + ms);
    assert.ok(seen.get(table));
    assert.equal((await lookup(5000)).today, null);
    closePrismLocalStores();
    if (lag === 1200000) {
      assert.equal(status, 'published');
      assert.equal((await lookup(lag - 1)).company, null);
      assert.equal((await lookup(lag)).company.available_at, new Date(target + lag).toISOString());
    } else {
      assert.notEqual(status, 'published');
      assert.equal((await lookup(3600000)).company, null);
      assert.notEqual(await run(), 'already_run');
      assert.equal((await lookup(5000)).today, null);
    }
    assert.equal(calls.length, 11);
  }
});

test('source version timing and first reception identity cannot be rewritten', async t => {
  for (const body of [{available_at: date + 'T10:00:00+09:00'}, {captured_at: 'invalid'},
    {provider_request_id: 'other', source_id: 'perplexity:other:1'}]) {
    const {run, store} = fixture(t);
    assert.equal(await run(), 'published');
    await store(MI_EVIDENCE, {kind: 'eq.perplexity_search'}, {method: 'PATCH', body});
    assert.equal((await marketIntelligenceContext(store, '010060', target + 5000)).company, null);
    assert.equal(await run(), 'conflict');
  }
});

test('missing completion cannot be inferred on restart or reused by retrospective readers', async t => {
  for (const id of ['preopen:010060:' + date, '010060:' + date + ':08']) {
    const {run, store, calls} = fixture(t);
    assert.equal(await run(), 'published');
    const at = target + 5000;
    const asOf = new Date(at).toISOString();
    const evidence = packAgentEvidence(await marketIntelligenceContext(store, '010060', at), null, at);
    assert.ok(evidence.length);
    await store(DECISIONS, {}, {method: 'POST', body: {mode: 'retrospective', ticker: '010060',
      version: 'A1-v2', target_date: date, as_of: asOf, evidence}});
    const decisions = () => readAgentDecisions(store, '010060', {start: date, mode: 'retrospective'});
    assert.equal((await decisions()).length, 1);
    await store(MI_COMPLETIONS, {id: 'eq.' + id}, {method: 'DELETE'});
    closePrismLocalStores();
    assert.deepEqual(await decisions(), []);
    assert.deepEqual(await marketIntelligenceEvidence(store, {start: date, end: date, ticker: '010060'}),
      {rows: [], reports: []});
    assert.equal((await exportObservedPreopen(store, {date, asOf})).status, 'unavailable');
    assert.ok(['conflict', 'unconfirmed'].includes(await run()));
    assert.equal((await store(MI_COMPLETIONS)).length, 1);
    assert.equal(calls.length, 11);
  }
});

test('a later receipt can reuse an older version but never a future version', async t => {
  for (const delay of [1000, 3000]) {
    const original = fixture(t, {delay});
    assert.equal(await original.run(), 'published');
    const [version] = await original.store(MI_EVIDENCE, {kind: 'eq.perplexity_search'});
    const {run, store} = fixture(t);
    await store(MI_EVIDENCE, {}, {method: 'POST', body: version});
    assert.equal(await run(), delay === 1000 ? 'published' : 'failed');
    assert.equal(!!(await marketIntelligenceContext(store, '010060', target + 5000)).company, delay === 1000);
  }
});

test('crash between payload and completion commits never opens a recovery path', async t => {
  for (const id of ['preopen:010060:' + date, '010060:' + date + ':08']) {
    const {run, store, root, calls} = fixture(t);
    await store(MI_INTAKE);
    const db = new DatabaseSync(path.join(root, '4_local_database', 'prism.sqlite'));
    try {
      db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON prism_records WHEN NEW.table_name = '${MI_COMPLETIONS}'
        AND json_extract(NEW.value_json,'$.id') = '${id}'
        BEGIN SELECT RAISE(ABORT, 'fixture'); END;`);
      assert.equal(await run(), 'unconfirmed');
      db.exec('DROP TRIGGER interrupt');
    } finally { db.close(); }
    closePrismLocalStores();
    assert.equal((await store(MI_SNAPSHOTS)).length, 1);
    assert.equal((await store(MACRO)).length, Number(id.startsWith('010060:')));
    assert.equal(await run(), 'unconfirmed');
    assert.equal((await marketIntelligenceContext(store, '010060', target + 5000)).today, null);
    assert.equal((await exportObservedPreopen(store, {date, asOf: new Date(target + 5000).toISOString()})).status,
      'unavailable');
    assert.deepEqual(await store(MI_COMPLETIONS, {id: 'eq.' + id}), []);
    assert.equal(calls.length, 11);
  }
});
