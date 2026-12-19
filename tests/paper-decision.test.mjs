import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {createServer} from 'node:http';
import {digest} from '../tools/local_market_intelligence_verification.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import handler from '../server/handlers/agent-decisions.mjs';
import {createPrismLocalStore, closePrismLocalStores} from '../tools/prism_local_store.mjs';
import {validAgentDecision} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';

const date = '2026-12-16', ticker = '010060', origin = 'http://127.0.0.1';
const asOf = date + 'T08:40:00+09:00', utc = '2026-12-15T23:40:00.000000Z';
const table = 'prism_agent_paper_decisions';
const endpoint = origin + '/agent-decisions?mode=paper&ticker=' + ticker + '&date=' + date;
const submit = async (context, url = endpoint) =>
  (await handler(new Request(url, {method: 'POST', headers: {origin}}), context)).json();

function view() {
  const common = {day: date, slot: 'daily', source: 'DAILY', quality: 'complete',
    origin: 'reconstructed', captured: date + 'T08:20:00+09:00', available: asOf, inserted: asOf};
  return {api: 1, schema: 1, lane: 'archive', pit: false, date, asOf: utc, currentNext: null,
    previous: [], previousNext: null, issues: [], issuesNext: null, current: [
      {...common, kind: 'stock', entity: 'KR.' + ticker, id: 'a'.repeat(64), vintage: 'c'.repeat(64),
        payload: {phase: 'preopen', sections: [{summary: 'Test', sources: [{url: 'https://example.org/'}]}]}},
      {...common, kind: 'market', entity: 'GLOBAL', id: 'b'.repeat(64), vintage: 'd'.repeat(64),
        payload: {phase: 'reconstructed', indicators: [{id: 'NASDAQCOM', source: 'FRED',
          observationDate: '2026-12-14', value: 10}]}},
    ]};
}

function response(body, statusCode = 200) {
  return Object.assign(Readable.from([Buffer.from(body)]), {statusCode, headers: {'content-type':'application/json'}});
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'paper-only-'));
  t.after(async () => { closePrismLocalStores(); await rm(root, {recursive: true, force: true}); });
  const data = view(), reads = [], calls = [];
  const store = createPrismLocalStore({root});
  const context = {paper: {store: async (name, ...args) => {
    assert.equal(name, table);
    return store(name, ...args);
  }, clock: () => Date.parse(asOf), enabled: true, asOf, policy: 'offline-test',
    maxAgeMs: 1800000, env: {PRISM_MI_PORT: '12345', PRISM_MI_LANE: 'archive'},
    get: async (port, route, params) => {
      reads.push({port, route, params});
      return response(JSON.stringify(data));
    },
    decide: async input => {
      calls.push(input);
      return {action: 'WAIT', market: 'test', sector: 'test', company: 'test', rationale: 'test',
        evidence_ids: input.evidence.map(e => e.id)};
    }}};
  return {context, data, reads, calls, root, store};
}

test('no default model, credentials, client-configurable transport or session fallback', async t => {
  const {context, reads} = await setup(t);
  assert.equal((await submit({})).code, 'PAPER_DISABLED');
  assert.equal((await submit(context, endpoint + '&port=1')).code, 'INVALID_REQUEST');
  assert.equal((await submit(context, endpoint.replace(date, '2026-12-13'))).code, 'SESSION_UNVERIFIED');
  context.paper.env.PRISM_MI_PORT = '12345@external.invalid';
  assert.equal((await submit(context)).code, 'MI_CONFIG');
  delete context.paper.decide;
  assert.equal((await submit(context)).code, 'PAPER_CONFIG');
  assert.equal(reads.length, 0);
});

test('paper only, one snapshot per call, exact equivalent retry after SQLite reopen', async t => {
  const {context, reads, data, calls, root} = await setup(t);
  const first = await submit(context);
  assert.equal(first.opinion?.action, 'WAIT', JSON.stringify(first));
  assert.equal(validAgentDecision(first, ticker, 'observed'), false);
  assert.equal(first.pit, false);
  assert.equal(first.sources[0].ageMs, 1200000);
  assert.equal(calls[0].mode, 'paper');
  assert.equal(calls[0].evidence[1].origin, 'reconstructed');
  closePrismLocalStores();
  context.paper.store = createPrismLocalStore({root});
  context.paper.asOf = utc;
  data.current.reverse();
  data.current[0].available = utc;
  assert.deepEqual(await submit(context), first);
  assert.equal(reads.length, 2);
  for (const read of reads) assert.deepEqual(read, {
    port: '12345', route: 'today', params: {entity:'KR.010060', asOf:utc, limit:'8'},
  });
  data.current[0].payload.indicators[0].value++;
  for (let n = 0; n < 2; n++) assert.equal((await submit(context)).code, 'PAPER_CONFLICT');
  data.current[0].payload.indicators[0].value--;
  data.current[0].payload.provider = 'changed';
  assert.equal((await submit(context)).code, 'PAPER_CONFLICT');
  assert.equal(calls.length, 1);
});

for (const [code, change] of [
  ['MI_VERSION', d => d.schema++], ['MI_ASOF', d => d.asOf = utc.replace('000000','000001')],
  ['MI_FIXTURE', d => d.lane = 'fixture'], ['MI_FIXTURE', d => d.current[0].origin = 'fixture'],
  ['MI_FIXTURE', d => d.current[1].payload.provider = 'synthetic'],
  ['MI_SCHEMA', d => d.pit = true], ['MI_MISSING', d => d.current = []],
  ['MI_MISSING', d => d.current.pop()], ['MI_INCOMPLETE', d => d.currentNext = 100],
  ['MI_INCOMPLETE', d => d.current[0].quality = 'partial'],
  ['MI_STALE', d => d.current[0].captured = date + 'T07:10:00+09:00'],
  ['MI_FUTURE', d => d.current[0].day = '2026-12-17'],
  ['MI_FUTURE', d => d.current[0].inserted = utc.replace('000000','000001')],
  ['MI_FUTURE', d => d.current[1].payload.indicators[0].observationDate = '2026-12-17'],
  ['MI_FUTURE', d => d.current[0].payload.sections[0].sources.push({published_at: utc.replace('000000','000001')})],
  ['MI_SCHEMA', d => d.current[0].available = date + 'T08:30:00'],
]) test(code + ' ' + change, async t => {
  const {context, data, calls} = await setup(t);
  change(data);
  assert.equal((await submit(context)).code, code);
  assert.equal(calls.length, 0);
});

test('no fallback for 503, redirects, oversized body, malformed JSON or transport failure', async t => {
  const {context, calls} = await setup(t);
  for (const [code, get] of [
    ['MI_UNAVAILABLE', () => response('', 503)],
    ['MI_HTTP', () => response('', 302)],
    ['MI_TOO_LARGE', () => response('a'.repeat(1048577))],
    ['MI_SCHEMA', () => response('{')], ['MI_TRANSPORT', () => { throw Error('private'); }],
  ]) {
    context.paper.get = get;
    assert.deepEqual(await submit(context), {code});
  }
  assert.equal(calls.length, 0);
});

test('exclusive execution, ambiguous transport is never resubmitted', async t => {
  const {context, reads} = await setup(t);
  let busy;
  context.paper.decide = async () => { busy = await submit(context); throw Error('private'); };
  assert.deepEqual(await submit(context), {code: 'PAPER_TRANSPORT'});
  assert.equal(busy.code, 'PAPER_BUSY');
  assert.equal(reads.length, 1);
  assert.equal((await submit(context)).code, 'PAPER_UNRESOLVED');
});

test('reject changed output, missing hash, unbounded completion and foreign claim on reuse', async t => {
  const {context, store, calls} = await setup(t);
  await submit(context);
  const rows = await store(table);
  const result = rows.find(r => r.opinion);
  const write = row => store(table, {}, {method: 'POST', body: JSON.stringify(row)});
  for (const change of [{opinion: {...result.opinion, action: 'ALLOW'}}, {responseHash: undefined},
    {completed: date + 'T10:00:00+09:00'}, {opinion: {...result.opinion, weights: [999]}}]) {
    await write({...result, ...change});
    assert.equal((await submit(context)).code, 'PAPER_INVALID_RECORD');
  }
  const {responseHash, ...core} = result;
  core.completed = '2026-12-15T23:40:45.001000Z';
  context.paper.clock = () => Date.parse(asOf) + 46000;
  await write({...core, responseHash: digest(core)});
  assert.equal((await submit(context)).code, 'PAPER_INVALID_RECORD');
  await write({...result, sent: asOf, completed: asOf});
  assert.equal((await submit(context)).opinion.action, 'WAIT');
  await write({...rows.find(r => !r.opinion), requestHash: 'wrong'});
  assert.equal((await submit(context)).code, 'PAPER_CONFLICT');
  assert.equal(calls.length, 1);
});

test('exact exclusive cutoff at request and completion, no dispatch on future asOf', async t => {
  const {context, calls} = await setup(t);
  let now = Date.parse(date + 'T08:50:00+09:00');
  context.paper.clock = () => now;
  assert.equal((await submit(context)).code, 'PAPER_WINDOW');
  now = Date.parse(asOf) - 1;
  assert.equal((await submit(context)).code, 'PAPER_WINDOW');
  assert.equal(calls.length, 0);
  now = Date.parse(date + 'T08:49:59+09:00');
  const decide = context.paper.decide;
  context.paper.decide = input => { now += 1000; return decide(input); };
  assert.equal((await submit(context)).code, 'PAPER_WINDOW');
  assert.equal(calls.length, 1);
});

test('real loopback GET on disposable port', async t => {
  const {context} = await setup(t);
  const server = createServer((req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(new URL(req.url, origin).searchParams.get('asOf'), utc);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(view()));
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('sandbox denied listen');
    throw error;
  }
  t.after(() => server.close());
  context.paper.env.PRISM_MI_PORT = String(server.address().port);
  delete context.paper.get;
  assert.equal((await submit(context)).opinion.action, 'WAIT');
});

test('local server dispatch only injects paper capability for agent decisions', async t => {
  const {context, calls} = await setup(t);
  const server = createLocalDashboardServer(context);
  const request = Object.assign((async function* () {})(), {
    method: 'POST', headers: {origin, host: '127.0.0.1'},
    url: endpoint.replace(origin, '/api'),
  });
  const body = await new Promise(resolve => server.emit('request', request, {
    writeHead() {}, end: data => resolve(JSON.parse(data)),
  }));
  assert.equal(body.opinion?.action, 'WAIT');
  assert.equal(calls.length, 1);
});

test('refuse mismatched reservation on conflict and restart without a model call', async t => {
  const {context, store, calls, root} = await setup(t);
  const id = 'paper-v1:A1-v2:' + ticker + ':' + date;
  await store(table, {}, {method: 'POST', body: JSON.stringify({id, requestHash: 'foreign', sent: utc})});
  assert.equal((await submit(context)).code, 'PAPER_CONFLICT');
  closePrismLocalStores();
  context.paper.store = createPrismLocalStore({root});
  assert.equal((await submit(context)).code, 'PAPER_CONFLICT');
  assert.equal(calls.length, 0);
});

test('invalid citations cannot create a result', async t => {
  const {context, store} = await setup(t);
  const decide = context.paper.decide;
  context.paper.decide = async input => ({...await decide(input), evidence_ids: ['unknown']});
  assert.equal((await submit(context)).code, 'PAPER_INVALID_OPINION');
  assert.equal((await store(table)).length, 1);
});

test('45 second limit enforced before saving', async t => {
  const {context, store} = await setup(t);
  const decide = context.paper.decide;
  let now = Date.parse(asOf);
  context.paper.clock = () => now;
  context.paper.decide = input => { now += 45001; return decide(input); };
  assert.equal((await submit(context)).code, 'PAPER_TIMING');
  assert.equal((await store(table)).length, 1);
});

test('WS0012 observedAt resolves calendar day but FRED vintage still waits for UTC end', async t => {
  const {context, data, calls} = await setup(t);
  const item = data.current[1].payload.indicators[0];
  Object.assign(item, {observedAt: asOf, observationDate: date, vintage: date});
  assert.equal((await submit(context)).code, 'MI_FUTURE');
  item.vintage = '2026-12-14';
  item.observationDate = '2026-12-17';
  assert.equal((await submit(context)).code, 'MI_FUTURE');
  item.observationDate = date;
  context.paper.requireObserved = true;
  assert.equal((await submit(context)).code, 'MI_UNSEALED');
  assert.equal(calls.length, 0);
  context.paper.requireObserved = false;
  context.paper.policy = 'point-b-research-v2';
  assert.equal((await submit(context)).code, 'MI_UNSEALED');
  assert.equal(calls.length, 0);
  context.paper.policy = 'offline-test';
  assert.equal((await submit(context)).pit, false);
});

test('only a dated optional FRED no-data receipt can coexist with complete DAILY inputs', async t => {
  const {context, data, calls} = await setup(t);
  const issue = {source: 'fred', target: 'DGS10/daily', status: 'missing', reason: 'no_data',
    job: 'a'.repeat(64), day: date, at: utc};
  data.issues = [{...issue, at: utc.replace('000000','000001')}];
  assert.equal((await submit(context)).code, 'MI_RECEIPT');
  data.issues = [{...issue, status: 'error'}];
  assert.equal((await submit(context)).code, 'MI_INCOMPLETE');
  data.issues = [issue];
  const stock = data.current.shift();
  assert.equal((await submit(context)).code, 'MI_MISSING');
  data.current.push(stock);
  assert.equal((await submit(context)).opinion.action, 'WAIT');
  assert.equal(calls.length, 1);
});

test('prior summary is optional, attributable and frozen against future changes', async t => {
  const {context, data, calls} = await setup(t);
  const at = '2026-12-15T12:00:00+09:00';
  const prior = {...data.current[1], id: 'e'.repeat(64), kind: 'summary', day: '2026-12-15',
    captured: at, inserted: at, available: at, payload: {phase: 'late',
      content: {items: [{text: 'prior', sources: [{url: 'https://example.org/'}]}]}}};
  const future = {...structuredClone(prior), id: 'f'.repeat(64), inserted: utc.replace('000000','000001')};
  data.previous = [future, prior];
  const first = await submit(context);
  assert.equal(first.sources.length, 3);
  assert.equal(calls[0].evidence.at(-1).id, prior.id);
  future.payload.content.items[0].text = 'future change';
  assert.deepEqual(await submit(context), first);
  future.inserted = at;
  future.payload.content.generatedAt = date + 'T12:00:00+09:00';
  assert.deepEqual(await submit(context), first);
  prior.payload.content.items[0].text = 'prior change';
  assert.equal((await submit(context)).code, 'PAPER_CONFLICT');
  assert.equal(calls.length, 1);
});

test('late DAILY is never the required current preopen row, holidays never dispatch', async t => {
  const {context, data, calls, reads} = await setup(t);
  assert.equal((await submit(context, endpoint.replace(date, '2026-10-09'))).code, 'SESSION_UNVERIFIED');
  assert.equal(reads.length, 0);
  data.current[0].payload.phase = 'late';
  data.current[0].origin = 'late';
  assert.equal((await submit(context)).code, 'MI_LATE');
  assert.equal(calls.length, 0);
});

test('paper requires the same explicit independent archive configuration as the dashboard', async t => {
  const {context, reads} = await setup(t);
  for (const env of [{}, {PRISM_MI_PORT:'18784'}, {PRISM_MI_PORT:'18784', PRISM_MI_LANE:'fixture'},
    {PRISM_MI_PORT:'8284', PRISM_LOCAL_PORT:'8284', PRISM_MI_LANE:'archive'}]) {
    context.paper.env = env;
    assert.deepEqual(await submit(context), {code: 'MI_CONFIG'});
  }
  assert.equal(reads.length, 0);
});

test('dashboard archive marker rules apply to nested paper sources', async t => {
  const {context, data, calls} = await setup(t);
  data.current[0].payload.sections[0].sources[0].stage_mock = true;
  assert.deepEqual(await submit(context), {code: 'MI_FIXTURE'});
  assert.equal(calls.length, 0);
});
