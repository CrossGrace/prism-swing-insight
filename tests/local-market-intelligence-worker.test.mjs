import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, rmSync, symlinkSync, existsSync, mkdirSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {marketIntelligenceStore} from '../tools/local_market_intelligence_store.mjs';
import {DECISIONS, generateAgentDecision, packAgentEvidence, hasLocalKrxSession, readAgentDecisions} from '../tools/agent_daily_decisions.mjs';
import {claimIntake, publishIntake, readLiveEvidence} from '../tools/local_market_intelligence_intake.mjs';
import {fixtureTiming} from '../tools/local_market_intelligence_verification.mjs';
import {runWorker} from '../deploy/local-market-intelligence-worker.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {createPrismLocalReadStore, createPrismLocalStore, closePrismLocalStores} from '../tools/prism_local_store.mjs';
import {MACRO, REPORTS, MI_READS, MI_COMPLETIONS, MI_INTAKE, MI_LOCKS, MI_EVIDENCE, MI_RECEIPTS, MI_RUNS, MI_SNAPSHOTS, WATCHLIST} from '../tools/market_intelligence_tables.mjs';
import handler from '../server/handlers/market-intelligence.mjs';
import {marketIntelligenceContext, marketIntelligenceEvidence} from '../tools/market_intelligence_context.mjs';
import {macroTimeline} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {exportObservedPreopen, validSession} from '../tools/market_intelligence_preopen.mjs';
import {LocalReleaseManager} from '../deploy/local-release-manager.mjs';

const date = '2025-12-10';
const target = Date.parse(date + 'T08:00:00+09:00');
const session = {date, marketOpen: date + 'T09:00:00+09:00', usSession: '2025-12-09',
  usClose: '2025-12-09T21:00:00Z'};

function fixture(t, {lag = 0, delay = 2000, searchDate = date, lastUpdated, empty = false, fail = '', title = 'OCI Holdings update'} = {}) {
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
      title, url: 'https://example.invalid/oci', date: searchDate, last_updated: lastUpdated, snippet: 'solar',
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

test('timed offline disk dry run uses explicit operational dispatch tolerance', {timeout: 10000}, async t => {
  const samples = [];
  for (let i = 0; i < 30; i++) {
    const {run, fetcher, store, env} = fixture(t);
    const scheduled = Date.now() + 40;
    const first = new Map();
    const status = await run({env: {...env, PRISM_MI_DISPATCH_TOLERANCE_MS: '1000'}, wait: undefined, clock: () => new Date(target + (Date.now() - scheduled)),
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

test('unsupported vendor precision is rejected before normalization', async t => {
  for (const field of ['searchDate', 'lastUpdated']) {
    const {run, store} = fixture(t, {[field]: date + 'T08:00:02.000999+09:00'});
    assert.equal(await run(), 'failed');
    assert.deepEqual(await store(MI_SNAPSHOTS), []);
  }
});

test('last confirmation visibility, deadline and disappearance before consumer read', async t => {
  for (const lag of [1200000, 3000000, 3000001, null]) {
    const {run, root, store, calls} = fixture(t);
    await store(MI_INTAKE);
    const db = new DatabaseSync(path.join(root, '4_local_database', 'prism.sqlite'), {readOnly: true});
    t.after(() => db.close());
    const seen = db.prepare('SELECT COUNT(*) AS n FROM prism_records WHERE table_name = ?');
    const status = await run({clock() {
      if (seen.get(MI_COMPLETIONS).n < 2) return new Date(target);
      if (lag === null) throw Error('process disappeared');
      return new Date(target + lag);
    }});
    assert.equal(seen.get(MI_COMPLETIONS).n, 2);
    closePrismLocalStores();
    const lookup = ms => marketIntelligenceContext(store, '010060', target + ms);
    assert.equal((await lookup(5000)).today, null);
    if (lag === 1200000) {
      assert.equal(status, 'published');
      assert.equal((await lookup(lag - 1)).company, null);
      assert.equal((await lookup(lag)).today.available_at, new Date(target + lag).toISOString());
      assert.equal(await run(), 'already_run');
    } else {
      assert.equal(status, lag === null ? 'unconfirmed' : 'expired');
      assert.equal(await run(), 'unconfirmed');
      assert.equal((await lookup(3600000)).company, null);
      assert.equal((await exportObservedPreopen(store, {date, asOf: date + 'T08:45:00+09:00'})).status, 'unavailable');
    }
    assert.equal(calls.length, 11);
  }
});

test('operational dispatch gate is explicit, bounded and independent of capture deadline', async t => {
  const {workerEnvironment} = await import('../deploy/local-release-manager.mjs');
  for (const [lag, value, expected] of [[1, '0', 'missed_slot'], [1000, '1000', 'published'],
    [1001, '1000', 'missed_slot'], [0, '1001', 'invalid_timing'], [0, '-1', 'invalid_timing']]) {
    const f = fixture(t, {lag});
    const env = workerEnvironment(f.root, {...f.env, PRISM_MI_DISPATCH_TOLERANCE_MS: value});
    assert.equal(env.PRISM_MI_DISPATCH_TOLERANCE_MS, value);
    assert.equal(await f.run({env: {...env, PRISM_LOCAL_MI_ENABLED: '0'}}), 'disabled');
    assert.equal(await f.run({env}), expected);
    if (expected === 'published') {
      closePrismLocalStores();
      assert.equal(await f.run(), 'timing_mismatch');
      assert.equal(await f.run({env}), 'already_run');
      assert.equal((await f.store(MI_INTAKE))[0].windowMs, 1000);
      assert.ok((await marketIntelligenceContext(f.store, '010060', target + 5000)).today);
      assert.equal(f.calls.length, 11);
    } else assert.deepEqual(f.calls, []);
  }
  const early = fixture(t, {lag: -1});
  assert.equal(await early.run({env: {...early.env, PRISM_MI_DISPATCH_TOLERANCE_MS: '1000'},
    wait: async () => {}}), 'missed_slot');
  assert.deepEqual(early.calls, []);
  const partial = fixture(t);
  const env = {...partial.env, PRISM_MI_DISPATCH_TOLERANCE_MS: '1000'};
  assert.equal(await partial.run({env, clock: () => new Date(target + (partial.calls.length >= 2 ? 1001 : 500))}),
    'missed_slot');
  assert.equal(await partial.run({env}), 'missed_slot');
  assert.equal(partial.calls.length, 2);
  const late = fixture(t, {lag: 500, delay: 900001});
  assert.equal(await late.run({env: {...late.env, PRISM_MI_DISPATCH_TOLERANCE_MS: '1000'}}), 'failed');
});

test('delayed publication through SQLite, decision, plan and actual Point B capture and replay', async t => {
  const {store, root, run} = fixture(t);
  const lag = 1200000;
  await store(MI_INTAKE);
  const db = new DatabaseSync(path.join(root, '4_local_database', 'prism.sqlite'), {readOnly: true});
  t.after(() => db.close());
  const confirmed = db.prepare('SELECT COUNT(*) AS n FROM prism_records WHERE table_name = ?');
  assert.equal(await run({clock: () => new Date(target + (confirmed.get(MI_COMPLETIONS).n === 2 ? lag : 0))}),
    'published');
  const {capturePreopen, compare} = await import('../tools/point_b_agentic.mjs');
  const {generateOrderPlan} = await import('../tools/agent_order_plans.mjs');
  const {POINT_A} = await import('../dashboard/swing/policy-lab/runtime/point-a.mjs');
  const {canonicalJson, createPointBRecordStore, POINT_B_BRIDGE_VERSION, POINT_B_POLICY_V2,
    POINT_B_PROOF_VERSION, runPointBReplayRequest, sha256, sourceProofDigest} =
    await import('../tools/point_b_record_store.mjs');
  const now = target + lag + 100000;
  const asOf = new Date(now).toISOString().replace('.000Z', '.000123Z');
  const {freezePointBCutoff} = await import('../tools/point_b_cutoff.mjs');
  const cutoff = freezePointBCutoff(date, () => asOf);
  const ticker = '010060';
  const source = await exportObservedPreopen(store, {date, asOf});
  assert.equal(source.status, 'ready');
  assert.equal(Date.parse(source.snapshot.asOf), target);
  assert.equal(Date.parse(source.macro.available_at), target + lag);
  let wall = now;
  const clock = () => ++wall;
  const key = 'fixture';
  const fetcher = async (_, options) => {
    const schema = JSON.parse(options.body).text.format.schema;
    const opinion = {action: 'WAIT', rationale: 'fixture', evidence_ids: ['company:company']};
    const text = JSON.stringify({...opinion, ...(!schema.required.includes('weights')
      ? {market: 'fixture', sector: 'fixture', company: 'fixture'}
      : {weights: [35,25,10,10,10,10,0], entryFactor: 1, spacingFactor: 1, targetFactors: [1,1,1]})});
    return Response.json({status: 'completed', output: [{content: [{type: 'output_text', text}]}]});
  };
  const policyVersion = POINT_B_POLICY_V2;
  const original = globalThis.fetch;
  let capture;
  try {
    let attempts = 0;
    globalThis.fetch = async () => { attempts++; throw Error('invalid fixture reached transport'); };
    for (const mutate of [
      input => { input.macro.indicators[0].value = 999; },
      input => { input.macro.indicators[0].source = 'fixture'; },
      input => { input.company.provider = 'fixture'; },
      input => { input.company.sections[0].sources = []; },
      input => { input.company.sections[0].summary = 'tampered'; },
      input => { input.providerOrigin = 'fixture'; },
      input => { input.snapshot = {...input.snapshot, contentSha256:'0'.repeat(64)}; },
      input => { input.sourceClass = 'synthetic'; },
      input => { input.mode = 'retrospective'; },
      input => { input.snapshot = structuredClone(input.snapshot); },
      input => { input.packetRecord.contentSha256 = '0'.repeat(64); },
      input => { input.packetRecord.extra = true; },
      input => { input.macro.indicators[0].contentSha256 = '0'.repeat(64); },
    ]) {
      const input = structuredClone({...source, packetRecord: source.packet, providerOrigin:'direct_provider'});
      input.snapshot = source.snapshot;
      mutate(input);
      assert.deepEqual(await capturePreopen(input, {clock, key, policyVersion, cutoff}),
        {date, status:'UNVERIFIED'});
      assert.equal(attempts, 0);
    }
    globalThis.fetch = fetcher;
    capture = await capturePreopen({...source, packetRecord: source.packet}, {clock, key, policyVersion, cutoff});
  } finally { globalThis.fetch = original; }
  assert.equal(capture.status, 'WAIT');
  const {packet} = capture;
  for (const mutate of [
    input => { input.macro.indicators[0].value = 999; },
    input => { input.company.sections[0].sources = []; },
    input => { input.providerOrigin = 'fixture'; },
  ]) {
    const input = {...structuredClone(packet), snapshot: packet.snapshot};
    mutate(input);
    const replayed = await compare([{date, bars:[{minute:540}]}], {[date]:input}, {policyVersion});
    assert.equal(replayed.coverage.status, 'UNVERIFIED');
  }
  for (const change of [
    input => { input.macro.indicators[0].availableAt = new Date(now).toISOString(); },
    input => { input.company.collected_at = new Date(now).toISOString(); },
    input => { input.company.sections.find(s => s.sources.length).sources[0].publishedAt =
      date + 'T08:00:00.000999+09:00'; },
    input => { input.macro.available_at = new Date(now + 1).toISOString(); },
    input => { input.company.available_at = new Date(now + 1).toISOString(); },
  ]) {
    const input = structuredClone(packet);
    change(input);
    const result = await compare([{date, bars: [{minute: 540}]}], {[date]: input}, {policyVersion});
    assert.equal(result.audit[0].status, 'INVALID_TIME');
  }
  const equivalent = date + 'T08:21:40.000123+09:00';
  const args = {store, key, ticker, date, mode: 'observed', fetcher, clock, cutoff};
  const a1 = await generateAgentDecision(args);
  const l4 = await generateOrderPlan({...args, policy: {...POINT_A.policy, weights: [35,25,10,10,10,10,0]}});
  assert.equal(packet.asOf, asOf);
  assert.ok(Date.parse(a1.sent_at) - Date.parse(packet.l4.completed) >= 1);
  assert.deepEqual(await generateAgentDecision({...args,
    cutoff: freezePointBCutoff(date, () => equivalent)}), a1);
  await assert.rejects(generateAgentDecision({...args,
    cutoff: freezePointBCutoff(date, () => equivalent.replace('123', '124'))}), /INVALID_POINT_B_CUTOFF/);
  // Source linkage is shared. Point B has its own prompt and request hashes.
  assert.notEqual(a1.request_sha256, packet.a1.requestSha256);
  const {snapshot, packet: record} = source;
  for (const row of [a1, l4]) {
    assert.equal(row.as_of, asOf);
    assert.equal(row.snapshotId, snapshot.snapshotId);
    assert.equal(row.packetId, record.packetId);
    assert.equal(row.packetSha256, record.contentSha256);
  }
  const bars = [['090000',100000,101000,99000,100000,100], ['151900',100000,101000,99000,100000,100]];
  const dataset = {version: 1, ticker, validationStart: date, sessions: [[session.usSession, bars], [date, bars]]};
  const datasetId = sha256(JSON.stringify(dataset));
  await store('prism_minute_datasets', {}, {method: 'POST', body: {id: datasetId, ticker, dataset}});
  const records = createPointBRecordStore({root});
  const packetId = 'packet:fixture', attestationId = 'proof:fixture';
  const link = row => ({version: row.version, mode: row.mode, rowSha256: sha256(canonicalJson(row))});
  const proof = {contractVersion: POINT_B_PROOF_VERSION, classification: 'observed', policyVersion,
    tradeDate: date, datasetId, datasetSha256: datasetId, packetRecordId: packetId,
    recordSha256: sha256(canonicalJson(packet)), snapshotId: snapshot.snapshotId,
    snapshotSha256: snapshot.contentSha256, packetId: record.packetId, packetSha256: record.contentSha256,
    a1: link(a1), l4: link(l4)};
  await records.put('packet', packetId, packet);
  await records.put('attestation', attestationId, {...proof, attestationSha256: sourceProofDigest(proof)});
  closePrismLocalStores();
  const replay = () => runPointBReplayRequest({contractVersion: POINT_B_BRIDGE_VERSION, ticker, policyVersion,
    datasetId, scope: 'validation', stress: false, artifacts: {[date]: {packetId, attestationId}}}, {root});
  const result = await replay();
  assert.equal(result.audit[0].status, 'WAIT', JSON.stringify(result.sourceProof));
  assert.equal(result.freeze.expected, 63);
  assert.equal(result.freeze.status, 'UNVERIFIED');
  assert.equal(result.freeze.net, null);
  assert.equal(result.freeze.equity, null);
  async function replayAt(time, suffix) {
    const packetId = 'packet:' + suffix, attestationId = 'proof:' + suffix;
    const altered = {...packet, asOf: time};
    const linked = {...proof, packetRecordId: packetId, recordSha256: sha256(canonicalJson(altered))};
    await records.put('packet', packetId, altered);
    await records.put('attestation', attestationId, {...linked, attestationSha256: sourceProofDigest(linked)});
    return runPointBReplayRequest({contractVersion: POINT_B_BRIDGE_VERSION, ticker, policyVersion,
      datasetId, scope: 'validation', stress: false, artifacts: {[date]: {packetId, attestationId}}}, {root});
  }
  assert.equal((await replayAt(equivalent, 'offset')).sourceProof[date].status, 'VERIFIED_OBSERVED');
  assert.equal((await replayAt(equivalent.replace('123', '124'), 'later')).audit[0].status, 'UNVERIFIED');
  await store(MI_READS, {}, {method: 'DELETE'});
  assert.equal((await replay()).audit[0].status, 'UNVERIFIED');
});

test('live consumer can read final confirmation independently of history audit, restart cannot backfill', async t => {
  const {store, root, run, calls} = fixture(t);
  await store(MI_INTAKE);
  const db = new DatabaseSync(path.join(root, '4_local_database', 'prism.sqlite'));
  t.after(() => db.close());
  db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON prism_records WHEN NEW.table_name = '${MI_READS}'
    BEGIN SELECT RAISE(ABORT, 'fixture'); END;`);
  assert.equal(await run(), 'unconfirmed');
  db.exec('DROP TRIGGER interrupt');
  const at = target + 10000;
  const live = await readLiveEvidence(root, date, () => at);
  assert.equal(live.status, 'ready');
  assert.ok(live.evidence.every(row => Date.parse(row.availableAt) === at));
  assert.equal((await readLiveEvidence(root, date, () => target + 3000000)).status, 'expired');
  closePrismLocalStores();
  assert.equal(await run(), 'unconfirmed');
  assert.deepEqual(await store(MI_READS), []);
  assert.equal((await marketIntelligenceContext(store, '010060', at)).today, null);
  assert.equal(calls.length, 11);
});

test('publisher process exit after confirmation commit never creates a historical observation', async t => {
  const {run, root, store, calls} = fixture(t);
  await store(MI_INTAKE);
  const file = path.join(root, '4_local_database', 'prism.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TRIGGER stop BEFORE INSERT ON prism_records WHEN NEW.table_name = '${MACRO}'
    BEGIN SELECT RAISE(ABORT, 'fixture'); END;`);
  assert.equal(await run(), 'unconfirmed');
  db.exec('DROP TRIGGER stop');
  db.close();
  closePrismLocalStores();
  const child = spawnSync(process.execPath, ['--max-old-space-size=256', '--input-type=module', '-e', `
    import {DatabaseSync} from 'node:sqlite';
    import {publishIntake} from './tools/local_market_intelligence_intake.mjs';
    const db = new DatabaseSync(process.argv[2], {readOnly: true});
    const count = db.prepare('SELECT COUNT(*) AS n FROM prism_records WHERE table_name = ?');
    await publishIntake(process.argv[1], '${date}', () => {
      if (count.get('${MI_COMPLETIONS}').n === 2) process.exit(39);
      return new Date(${target + 5000});
    });
  `, root, file], {env: {}, timeout: 10000, stdio: 'ignore'});
  assert.equal(child.status, 39, child.error?.message);
  assert.equal((await store(MI_COMPLETIONS)).length, 2);
  assert.equal(await run(), 'unconfirmed');
  assert.deepEqual(await store(MI_READS), []);
  assert.equal((await marketIntelligenceContext(store, '010060', target + 60000)).today, null);
  assert.equal(calls.length, 11);
});

test('Point B paper requires authorization, frozen publication, typed receipts and an open commit window', async t => {
  const {runLocalPointBPaper} = await import('../tools/point_b_agentic.mjs');
  const {sha256, canonicalJson} = await import('../tools/point_b_record_store.mjs');
  const {freezePointBCutoff, micros} = await import('../tools/point_b_cutoff.mjs');
  const asOf = date + 'T08:30:00.000123+09:00';
  const ms = Date.parse(asOf);
  const equivalent = new Date(ms).toISOString().replace('.000Z', '.000123Z');
  assert.equal(freezePointBCutoff(date, () => equivalent).us, micros(asOf));
  assert.equal(micros(asOf.replace('123', '124')) - micros(asOf), 1);
  const quote = {ticker: '010060', date, type: 'point-b-preopen-quote-fixture-v1', price: 99000,
    priorCompleteClose: 100000, observedAt: asOf, availableAt: equivalent};
  const deadline = target + 50 * 60000;
  for (const scenario of ['allow', 'wait', 'missing', 'untyped', 'mismatch', 'hash', 'duplicate', 'late', 'commit', 'lost', 'changed']) {
    const {store, root, run} = fixture(t);
    assert.equal(await run(), 'published');
    let wall = ms, calls = 0, after = 0;
    const options = {root, date, quote, cutoff: freezePointBCutoff(date, () => asOf), authorize: () => true,
      clock: () => {
        if (scenario === 'commit' && calls === 2 && ++after === 4) return deadline;
        return ++wall;
      },
      fixture: async request => {
        calls++;
        const {stage, requestId, body} = request;
        assert.equal(request.type, 'point-b-paper-request-v1');
        assert.equal(JSON.parse(JSON.parse(body).input).asOf, asOf);
        if (scenario === 'lost') throw Error('uncertain');
        if (scenario === 'missing') return null;
        if (scenario === 'late') wall = deadline;
        if (scenario === 'changed' && calls === 2) await store(MI_READS, {}, {method: 'DELETE'});
        const text = '  ' + JSON.stringify({action: scenario === 'wait' && calls === 1 ? 'WAIT' : 'ALLOW',
          rationale: 'fixture', evidence_ids: ['company:company'], ...(stage === 'a1'
            ? {market: 'fixture', sector: 'fixture', company: 'fixture'}
            : {weights: [35,25,10,10,10,10,0], entryFactor: 1, spacingFactor: 1, targetFactors: [1,1,1]})}) + '\n';
        return {type: scenario === 'untyped' ? undefined : 'point-b-paper-response-v1', stage, text,
          requestId: scenario === 'mismatch' ? 'wrong' : requestId,
          receiptId: scenario === 'duplicate' ? 'same' : stage,
          responseSha256: sha256(scenario === 'hash' ? text.trim() : text)};
      }};
    const execute = (overrides = {}) => {
      wall = ms;
      return runLocalPointBPaper({...options, enabled: true, ...overrides});
    };
    if (scenario === 'allow') {
      assert.equal((await runLocalPointBPaper(options)).status, 'DISABLED');
      await assert.rejects(execute({authorize: () => false}), /NOT_AUTHORIZED/);
      await assert.rejects(execute({quote: {...quote, availableAt: new Date(deadline).toISOString()}}), /QUOTE_REQUIRED/);
      await assert.rejects(execute({quote: null}), /QUOTE_REQUIRED/);
      await assert.rejects(execute({quote: {...quote, availableAt: asOf.replace('123', '124')}}), /QUOTE_REQUIRED/);
      await assert.rejects(execute({cutoff: undefined, clock: () => target, quote: {...quote, observedAt: new Date(target).toISOString(),
        availableAt: new Date(target).toISOString()}}), /PUBLICATION_REQUIRED/);
      assert.equal(calls, 0);
    }
    if (scenario === 'allow' || scenario === 'wait') {
      const result = await execute();
      assert.equal(result.status, scenario.toUpperCase());
      assert.equal(calls, 2);
      const [row] = await store('prism_point_b_paper_journal');
      const {id, attestationSha256, ...proof} = row;
      assert.equal(sha256(canonicalJson(proof)), attestationSha256);
      assert.equal(proof.claim.asOf, asOf);
      assert.equal(proof.claim.classification, 'synthetic');
      const receipts = await store('prism_point_b_paper_receipts');
      assert.equal(receipts.length, 2);
      for (const item of receipts) {
        assert.equal(sha256(canonicalJson(item)), proof[item.stage]);
        assert.equal(sha256(item.text), item.responseSha256);
        assert.notEqual(sha256(item.text.trim()), item.responseSha256);
        assert.equal(sha256(item.body), item.requestSha256);
      }
      if (scenario === 'allow') {
        assert.equal(result.plan.orders.length, 6);
        assert.equal(result.plan.orders[0].limit, 92000);
      } else assert.equal(result.plan, null);
      const bars = [['090000',100000,101000,99000,100000,100],['151900',100000,101000,99000,100000,100]];
      const dataset = {ticker:'010060',version:1,validationStart:date,
        sessions:[[session.usSession,bars],[date,[['090000',92000,93000,90000,92000,100],
        ['090100',115000,121000,99000,110000,100],bars[1]]]]};
      const datasetId = sha256(JSON.stringify(dataset));
      await store('prism_minute_datasets',{}, {method:'POST', body:{id:datasetId,ticker:'010060',dataset}});
      const {default: handler} = await import('../server/handlers/point-b-replay.mjs');
      const request = new Request('http://localhost/api/point-b-replay?paperDate='+date+'&datasetId='+datasetId);
      closePrismLocalStores();
      const response = await handler(request,{root});
      const view = await response.json();
      assert.equal(response.status,200,JSON.stringify(view));
      assert.equal(view.status,result.status);
      assert.equal(view.classification,'synthetic');
      assert.equal(view.net,null);
      assert.equal(view.brokerOrdersSent,0);
      assert.equal(view.orders.length,scenario === 'wait' ? 0 : 6);
      assert.equal(view.completed,scenario === 'wait' ? 0 : 1);
      assert.deepEqual(view.fills.map(f=>f.side),scenario === 'wait' ? [] : ['buy','sell','sell','sell']);
      await store('prism_point_b_paper_receipts',{stage:'eq.a1'},{method:'PATCH',body:{body:'changed'}});
      assert.equal((await handler(request,{root})).status,422);
    } else {
      await assert.rejects(execute(), undefined, scenario);
      assert.equal((await store('prism_point_b_paper_receipts')).length, 0);
    }
    assert.equal((await store('prism_point_b_paper_plans')).length, scenario === 'allow' ? 1 : 0);
    assert.equal((await store(DECISIONS)).length, 0);
    const before = calls;
    await assert.rejects(execute(), /ALREADY_CLAIMED/);
    assert.equal(calls, before);
  }
});


test('generic earnings news cannot attest OCI even with a valid publication digest', async t => {
  const {run, store} = fixture(t,{title:'Other company earnings'});
  assert.equal(await run(), 'published');
  const {verifiedProjection} = await import('../tools/market_intelligence_preopen.mjs');
  const source = await exportObservedPreopen(store,{date,asOf:new Date(target+60000).toISOString()});
  assert.equal(source.status,'ready');
  assert.equal(verifiedProjection({...source,packetRecord:source.packet}),false);
});
