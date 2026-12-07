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

test('V4 with missing, incomplete or mock evidence cannot claim a verified Luna run', () => {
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

test('signal Luna pause is applied only to a confirmed actionable next-bar order', () => {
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
