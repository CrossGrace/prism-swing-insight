import assert from 'node:assert/strict';
import test from 'node:test';
import {lineageForRun} from '../dashboard/swing/policy-lab/lineage.mjs';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {compareRestingDepths, runV4Study} from '../dashboard/swing/policy-lab/runtime/v4-study.mjs';
import {runLadder} from '../dashboard/swing/policy-lab/capital-ladder.mjs';

const ticker = '010060';
const date = '2026-10-19';
const quiet = [['090000', 100, 100, 100, 100, 100], ['151900', 100, 100, 100, 100, 100]];
const volatile = [
  ['090000', 100, 100, 95, 96, 100], ['090100', 96, 97, 93, 96, 100],
  ['090200', 96, 97, 92, 96, 100], ['090300', 96, 97, 92, 96, 100],
  ['151900', 100, 100, 100, 100, 100],
];
const source = {version: 1, ticker, validationStart: date,
  sessions: [['2026-10-18', quiet], [date, volatile]]};
const when = time => date + 'T' + time + '+09:00';
const evidence = [{id: 'index-1', series: 'KOSPI_DAILY', value: -4, source: 'TEST_FIXTURE',
  observedAt: when('08:55:00'), availableAt: when('08:55:00')}];
const opinion = (role, trigger, action) => ({
  id: role + '-1', role, trigger, action, ticker, model: 'gpt-6-luna', effort: 'max',
  status: 'OBSERVED', asOf: when('08:59:15'), requestedAt: when('08:59:18'),
  completedAt: when('08:59:22'), expiresAt: when('09:12:00'), evidenceIds: ['index-1'],
  usesMemory: false, memoryIds: [], apiCostKrw: 100,
});
const decisions = [opinion('market', 'SESSION_OPEN', 'PAUSE'), opinion('buy', 'BUY_REVIEW', 'KEEP'),
  opinion('sell', 'POSITION_REVIEW', 'KEEP')];

test('a stored PointA run opens the exact lineage and an altered policy does not inherit its tag', () => {
  assert.equal(lineageForRun(POINT_A.runId, {}), 'point-a');
  assert.equal(lineageForRun('another-run', {policy: POINT_A.policy}), 'point-a');
  assert.equal(lineageForRun('another-run', {policy: {...POINT_A.policy, stop: 7}}), null);
  assert.equal(lineageForRun('v3-1234567890123-S00', {}), 'm11');
});

test('V4 with missing, incomplete or mock evidence cannot claim a verified Agentic run', () => {
  const noEvidence = runV4Study(source);
  assert.deepEqual(noEvidence.rows.map(row => row.state), ['OFF', 'ON_FAILED', 'OFF', 'ON_FAILED']);
  assert.equal(noEvidence.rows[1].metrics, null);
  const partial = runV4Study(source, {market: evidence, decisions: decisions.slice(0, 1), mode: 'mock'});
  assert.equal(partial.rows[3].state, 'ON_PARTIAL');
  assert.equal(partial.rows[3].metrics, null);
  assert.equal(runV4Study(source, {market: evidence, decisions}).rows[3].state, 'ON_FAILED');

  const mock = runV4Study(source, {market: evidence, decisions, mode: 'mock'});
  assert.equal(mock.rows[3].state, 'ON_MOCK');
  assert.deepEqual(mock.rows[3].appliedDecisionIds, ['market-1']);
  assert.ok(mock.rows[2].metrics.filled > 0);
  assert.equal(mock.rows[3].metrics.filled, 0);
  assert.equal(mock.verdict, 'HOLD');

  const archived = decisions.map(row => ({...row, archiveReplay: true,
    responseReceivedAt: '2026-10-20T17:00:00+09:00', simulatedLatencyMs: 7000}));
  assert.equal(runV4Study(source, {market: evidence, decisions: archived}).rows[3].state, 'ON_REPLAY');
});

test('rolling slots are offered at the open but never fill two stages from one minute bar', () => {
  const {rows} = runV4Study(source, {restingDepth: 3});
  const buys = rows[2].ledger.orders;
  assert.equal(buys.filter(row => row.time === null).length, 3);
  const filled = buys.filter(row => row.status === 'FILLED');
  assert.ok(filled.length >= 2);
  assert.equal(new Set(filled.map(row => row.fillTime)).size, filled.length);
  assert.ok(filled.every(row => row.fillPrice <= row.limit));
  assert.ok(rows[2].ledger.events.every(row => row.cash >= 0 && row.sharesHeld >= 0));
});

test('signal Agentic pause is applied only to a confirmed actionable next-bar order', () => {
  const bars = [
    {time: '090000', minute: 540, open: 100, high: 100, low: 95, close: 95, up: true, dipFromHigh: 5},
    {time: '090100', minute: 541, open: 95, high: 96, low: 94, close: 95},
  ];
  const sessions = [{date, bars, complete: false}];
  const reference = runLadder(sessions, POINT_A.policy);
  assert.equal(reference.events.length, 1);
  const paused = runLadder(sessions, POINT_A.policy, POINT_A.initialCapital, 0, undefined, {},
    {buy: () => ({action: 'PAUSE', requestId: 'market-1'}), exit: () => null});
  assert.equal(paused.events.length, 0);
  assert.deepEqual(paused.supervisorAudit, [{date, time: '090100', decisionId: 'market-1', action: 'PAUSE'}]);
});

test('depth search evaluates stress assumptions before passing one depth to validation', () => {
  const study = compareRestingDepths(source);
  assert.equal(study.ranked.length, 4);
  assert.equal(study.selected, study.ranked[0].depth);
  assert.equal(study.validation.length, 5);
  assert.equal(study.verdict, 'HOLD');
  assert.deepEqual(study.validation.map(({scenario}) => scenario),
    study.ranked[0].search.map(({scenario}) => scenario));
});

test('the dashboard replays saved policy settings, applies toggles and rejects incomplete evidence', async () => {
  const {createRun} = await import('../netlify/functions/simulation-runs.mjs');
  const indexPair = [...evidence, {...evidence[0], id: 'index-2', series: 'KOSDAQ_DAILY'}];
  const policy = {...POINT_A.policy, name: '편집본', entryMode: 'restingLadder', restingDepth: 2};
  const args = {policy, start: date, end: date, scope: 'all', initialCapital: 12_000_000};
  const baseline = createRun(source, args).result;
  assert.equal(baseline.policy.name, '편집본');
  assert.equal(baseline.policy.restingDepth, 2);
  assert.equal(baseline.metrics.initialCapital, 12_000_000);
  assert.ok(baseline.events.length > 0);
  assert.equal(POINT_A.policy.entryMode, 'capitalLadder');
  const market = createRun(source, {...args, policy: {...policy, marketEnabled: true},
    evidence: {market: indexPair}}).result;
  assert.equal(market.events.length, 0);
  assert.equal(market.provider.lunaEnabled, false);
  const luna = createRun(source, {...args, policy: {...policy, marketEnabled: true, lunaEnabled: true},
    evidence: {market: indexPair.map(row => ({...row, value: 0})), decisions}}).result;
  assert.ok(luna.provider.decisions.some(row => row.id === 'market-1' && row.applied));
  assert.throws(() => createRun(source, {...args, policy: {...policy, lunaEnabled: true},
    evidence: {market: indexPair, decisions}}), /Agentic 판단 기록이 부족/);
  assert.throws(() => createRun(source, {...args, policy: {...policy, marketEnabled: true},
    evidence: {market: []}}), /시황 기록이 부족/);
});

test('minute refresh starts an authenticated ticker-specific workflow and verifies its status', async t => {
  const {default: refresh} = await import('../netlify/functions/minute-refresh.mjs');
  const origin = 'https://dashboard.test';
  const endpoint = origin + '/.netlify/functions/minute-refresh?ticker=010060';
  const context = {user: {id: 'fixture'}};
  const previousJob = {id: 22, path: '.github/workflows/supabase-minute-ingest.yml@refs/heads/main',
    event: 'workflow_dispatch', head_branch: 'main', display_title: 'Refresh KIS minute bars · 010060'};
  const job = {id: 23, created_at: new Date().toISOString(), path: '.github/workflows/supabase-minute-ingest.yml@refs/heads/main', event: 'workflow_dispatch',
    head_branch: 'main', display_title: 'Refresh KIS minute bars · 010060', status: 'completed', conclusion: 'success'};
  let runListCalls = 0;
  globalThis.Netlify = {env: new Map([['PRISM_MINUTE_WORKFLOW_TOKEN', 'fixture']])};
  t.after(() => Reflect.deleteProperty(globalThis, 'Netlify'));
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/supabase-minute-ingest.yml/runs?branch=main&event=workflow_dispatch&per_page=20')) {
      runListCalls++;
      return Response.json({workflow_runs: runListCalls === 1 ? [previousJob] : [job, previousJob]});
    }
    if (options.method === 'POST') {
      assert.ok(url.endsWith('/supabase-minute-ingest.yml/dispatches'));
      assert.deepEqual(JSON.parse(options.body), {ref: 'main', inputs: {ticker: '010060', refresh: true}});
      return new Response(null, {status: 204});
    }
    if (url.endsWith('/runs/23/artifacts?per_page=10')) {
      return Response.json({artifacts: [{name: 'minute-dataset-' + 'b'.repeat(64), expired: false}]});
    }
    assert.ok(url.endsWith('/runs/23'));
    return Response.json(job);
  });
  const post = new Request(endpoint, {method: 'POST', headers: {origin}});
  assert.equal((await refresh(post, {})).status, 401);
  assert.equal((await refresh(new Request(endpoint, {method: 'POST'}), context)).status, 403);
  assert.deepEqual(await (await refresh(post, context)).json(), {id: 23});
  assert.deepEqual(await (await refresh(new Request(endpoint + '&id=23'), context)).json(), {status: 'completed', datasetId: 'b'.repeat(64)});
  job.conclusion = 'failure';
  assert.deepEqual(await (await refresh(new Request(endpoint + '&id=23'), context)).json(), {status: 'failed'});
  job.display_title = 'Refresh KIS minute bars · 010120';
  assert.equal((await refresh(new Request(endpoint + '&id=23'), context)).status, 404);
  assert.equal(fetch.mock.callCount(), 7);
});

test('short recent imports preserve the wider overlapping stored range', async () => {
  const {historySources, storedHistory} = await import('../tools/minute_dataset_history.mjs');
  const recent = {id: 'new', start: '2026-12-03', end: '2026-12-04'};
  const long = {id: 'long', start: '2026-09-11', end: '2026-12-03'};
  const contained = {id: 'contained', start: '2026-11-05', end: '2026-12-02'};
  assert.deepEqual(historySources([recent, long, contained]), [recent, long]);
  assert.equal(storedHistory([recent, long, contained]), long);
  const merged = {id: 'merged', start: long.start, end: recent.end};
  assert.equal(storedHistory([merged, recent, long]), merged);
  assert.equal(storedHistory([{...merged, full: '2026-12-04'}, {...long, start: '2026-06-01'}]).id, 'merged');
});
