import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {claimIntake} from '../tools/local_market_intelligence_intake.mjs';
import {runWorker} from '../deploy/local-market-intelligence-worker.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {createPrismLocalStore, closePrismLocalStores} from '../tools/prism_local_store.mjs';
import {MACRO, REPORTS, MI_INTAKE, MI_EVIDENCE, MI_RUNS, MI_SNAPSHOTS, WATCHLIST} from '../tools/market_intelligence_tables.mjs';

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
    now = target + delay;
    if (url.hostname === fail) throw new Error('fixture');
    if (url.hostname === 'api.stlouisfed.org') return Response.json({
      observations: [{date: session.usSession, value: '4.2'}],
    });
    if (url.hostname === 'opendart.fss.or.kr') return Response.json({status: '013'});
    if (url.hostname === 'api.perplexity.ai') return Response.json({results: empty ? [] : [{
      title: 'OCI Holdings update', url: 'https://example.invalid/oci', date: searchDate, snippet: 'solar',
    }]});
    throw new Error('unexpected_endpoint');
  };
  const run = (args = {}) => runWorker({env, sessions: () => [session], clock: () => new Date(now),
    wait: async at => { assert.equal(at, target); now = target; }, once: true, report() {}, fetcher, ...args});
  return {run, root, env, calls, store: createPrismLocalStore({root})};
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
  const server = createLocalDashboardServer();
  t.after(() => {
    server.close();
    if (old == null) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = old;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const read = async params => {
    const url = new URL('http://127.0.0.1:' + server.address().port + '/api/market-intelligence');
    url.search = new URLSearchParams({ticker: '010060', ...params});
    const response = await fetch(url);
    assert.equal(response.status, 200);
    return response.json();
  };
  const {macro, report} = await read({date});
  await checkDashboardView(t, server.address().port);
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

test('disabled, calendar, exact start and prerequisites fail closed', async t => {
  const {run, env, calls, store} = fixture(t);
  assert.equal(await run({env: {}}), 'disabled');
  assert.equal(await run({sessions: () => []}), 'holiday');
  assert.equal(await run({sessions: () => [{...session, usClose: date + 'T08:00:01+09:00'}]}), 'invalid_calendar');
  assert.equal(await run({clock: () => new Date(target + 1)}), 'missed_slot');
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
  assert.equal(await run({clock: () => recoveredAt}), 'published');
  const [row] = await store(REPORTS);
  assert.equal(row.available_at, recoveredAt.toISOString());
  assert.equal(row.snapshotAsOf, new Date(target + 2000).toISOString());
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
  assert.equal(await run({clock: () => new Date(target + 50 * 60_000)}), 'expired');
  assert.equal((await store(MI_SNAPSHOTS)).length, 1);
  assert.deepEqual(await store(MACRO), []);
  assert.deepEqual(await store(REPORTS), []);
  assert.equal(calls.length, 11);
});

// Exercise the actual mount and renderer without a browser or a hosted endpoint.
async function checkDashboardView(t, port) {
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
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(url, '/api/market-intelligence?ticker=010060');
    return originalFetch('http://127.0.0.1:' + port + url, options);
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
