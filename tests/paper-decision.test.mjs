import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'paper-only-'));
  t.after(async () => { closePrismLocalStores(); await rm(root, {recursive: true, force: true}); });
  const data = view(), reads = [], calls = [];
  const store = createPrismLocalStore({root});
  const context = {paper: {store: async (name, ...args) => {
    assert.equal(name, table);
    return store(name, ...args);
  }, clock: () => Date.parse(asOf), enabled: true, asOf, policy: 'offline-test',
    maxAgeMs: 1800000, port: 12345,
    get: async (url, options) => {
      reads.push({url, options});
      return Response.json(data);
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
  context.paper.port = '12345@external.invalid';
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
  for (const {url, options} of reads) {
    assert.equal(url, 'http://127.0.0.1:12345/v1/today?entity=KR.010060&asOf=2026-12-15T23%3A40%3A00.000000Z&limit=1');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
  }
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
    ['MI_UNAVAILABLE', () => new Response(null, {status: 503})],
    ['MI_HTTP', () => Response.redirect('https://example.org/')],
    ['MI_TOO_LARGE', () => new Response('a'.repeat(1048577))],
    ['MI_SCHEMA', () => new Response('{')], ['MI_TRANSPORT', () => { throw Error('private'); }],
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
    res.end(JSON.stringify(view()));
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('sandbox denied listen');
    throw error;
  }
  t.after(() => server.close());
  context.paper.port = server.address().port;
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
