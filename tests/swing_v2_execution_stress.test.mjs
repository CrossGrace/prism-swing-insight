import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BASELINE, prepareReplay, replay} from '../dashboard/swing/policy-lab/replay.mjs';
import {summarize, walkForward} from '../dashboard/swing/policy-lab/runtime/study.mjs';

const date = '2026-09-15';
const prices = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 90, 91, 91, 90, 90, 90, 91, 90];
const bars = prices.map((price, index) => [`09${String(index).padStart(2, '0')}00`,
  price, price, price, price, 100]);
const ladder = {...BASELINE, id: 'ladder', entryMode: 'capitalLadder', fee: 0, tax: 0, slip: 0,
  entryDip: 2, addStepPct: 1, targets: [12, 20, 25]};

test('ladder buy uses first observed open after the delay and rejects prices above its ceiling', () => {
  const rows = bars.filter(([time]) => time !== '091300');
  const source = {version: 1, ticker: '010060', validationStart: '2026-09-16',
    sessions: [[date, rows], ['2026-09-16', bars]]};
  const {search} = prepareReplay(source);
  const normal = replay(search, ladder, 1_000_000);
  assert.equal(normal.events[0].time, '091200');
  const options = {executionDelayMinutes: 1};
  const delayed = replay(search, ladder, 1_000_000, undefined, options);
  assert.equal(delayed.events[0].time, '091400');
  const bumped = rows.map(bar => bar[0] === '091400' ? [bar[0], 95, 95, 95, 95, 100] : bar);
  const expensive = prepareReplay({...source, sessions: [[date, bumped], source.sessions[1]]});
  assert.ok(replay(expensive.search, ladder, 1_000_000, undefined, options).events
    .every(event => event.time > '091400'));
});

test('walk-forward stress excludes the holdout, changes test tape only and has a clean comparison', () => {
  const dates = ['2026-09-11', '2026-09-14', date, '2026-09-16'];
  const tape = bars.map(row => row[0] === '091500' ? [row[0], 95, 95, 95, 95, 100] : row);
  const source = {version: 1, ticker: '010060', validationStart: dates[3],
    sessions: dates.map(day => [day, tape.map(row => [...row])])};
  const policy = {...ladder, targets: [1, 2, 3]};
  const settings = {trainSessions: 2, testSessions: 1, minimumTrades: 1};
  const clean = walkForward(source, [policy], settings);
  const halt = {date, from: '091500', through: '091600'};
  const stressed = walkForward(source, [policy], {...settings, executionStress: {delays: [0, 2], halts: [halt]}});
  const [fold] = stressed.folds;
  assert.equal(fold.selectedId, policy.id);
  assert.deepEqual(fold.candidates, clean.folds[0].candidates);
  assert.deepEqual(fold.validation, clean.folds[0].validation);
  assert.equal(fold.executionStress.halts.length, 1);
  assert.notDeepEqual(fold.executionStress.halts[0].metrics, fold.executionStress.delays[0].metrics);
  assert.throws(() => walkForward(source, [policy], {...settings, executionStress: {
    halts: [{...halt, date: dates[3]}],
  }}), /locked holdout/);
});

test('profit factor uses currency from fully closed campaigns, including partial fills', () => {
  const result = {trades: [{id: 'a', net: 10}, {id: 'b', net: -5}], events: [
    {campaignId: 'a', side: 'sell', realizedPnl: 70},
    {campaignId: 'a', side: 'sell', realizedPnl: 30},
    {campaignId: 'b', side: 'sell', realizedPnl: -250},
    {campaignId: 'still-open', side: 'sell', realizedPnl: 50},
  ]};
  assert.equal(summarize(result).profitFactor, 0.4);
});

const resting = {...ladder, entryMode: 'restingLadder', maxHoldDays: 3};
const nextDay = '2026-09-16';
const restingTape = [
  ['090000', 100, 100, 97, 97, 100],
  ['090100', 95, 140, 94, 95, 100],
  ['090200', 110, 111, 109, 110, 100],
];
function restingSessions(rows = restingTape, priorRows = [
  ['090000', 100, 100, 100, 100, 100], ['151900', 100, 100, 100, 100, 100],
]) {
  return prepareReplay({version: 1, ticker: '010060', validationStart: nextDay,
    sessions: [[date, priorRows], [nextDay, rows]]});
}

test('resting orders use the completed prior close, cap gap fills, and never use the fill bar to take profit', () => {
  const {search, validation} = restingSessions();
  assert.deepEqual(replay(search, resting, 10_000).orders, []);
  const result = replay(validation, resting, 10_000);
  assert.deepEqual(result.events.filter(event => event.side === 'buy').map(({price, time, shares}) => [price, time, shares]),
    [[98, '090000', 10], [95, '090100', 10]]);
  assert.equal(result.orders[0].time, null);
  assert.equal(result.orders[1].limit, 98 * 0.99);
  assert.equal(result.orders[2].status, 'CANCELLED_EXIT');
  assert.ok(result.events.filter(event => event.side === 'sell').every(event => event.time > '090100'));
  const incomplete = restingSessions(restingTape, [['090000', 100, 100, 100, 100, 100]]);
  assert.deepEqual(replay(incomplete.validation, resting, 10_000).orders, []);
});

test('resting execution delay skips earlier touches and stop precedes a seventh-stage add', () => {
  const rows = Array.from({length: 8}, (_, index) => [
    '090' + index + '00', 98 - index, 98 - index, index >= 6 ? 70 : 98 - index, 98 - index, 100,
  ]);
  const {validation} = restingSessions(rows);
  const policy = {...resting, weights: [10, 10, 10, 20, 20, 20, 10]};
  const normal = replay(validation, policy, 10_000);
  assert.equal(normal.maxStage, 6);
  assert.equal(normal.events.at(-1).reason, '6차 후 손절');
  assert.equal(normal.orders.at(-1).status, 'CANCELLED_EXIT');
  const delayed = replay(validation, policy, 10_000, undefined, {executionDelayMinutes: 2});
  assert.equal(delayed.events[0].time, '090200');
  assert.ok(delayed.events.filter(event => event.side === 'buy').length < 6);
});

function macroRecord({decision = 'VETO', delta = 0, completed = '09:00:30', until = '09:02:00'} = {}) {
  const asOf = nextDay + 'T08:59:00+09:00';
  return {
    status: 'OBSERVED', model: 'gpt-6-luna', reasoning_effort: 'max', target_session: nextDay,
    request_id: 'a'.repeat(64), snapshot_as_of: asOf, requested_at: asOf,
    completed_at: nextDay + 'T' + completed + '+09:00',
    macro_evidence: [{id: 'rates', kind: 'RATE_DECISION', available_at: asOf}],
    opinion: {role: 'MACRO', ticker: '010060', as_of: asOf, decision, allocation_delta_pct_points: delta,
      evidence_ids: ['rates'], next_review_at: nextDay + 'T' + until + '+09:00'},
  };
}

test('macro decisions affect pending buys only after receipt and before expiry', () => {
  const {validation} = restingSessions(restingTape.map((row, i) => i ? [row[0], 95, 95, 94, 95, 100] : row));
  const run = records => replay(validation, resting, 10_000, undefined, {macroDecisions: records});
  const paused = run([macroRecord()]);
  assert.deepEqual(paused.events.map(event => event.time), ['090000', '090200']);
  assert.equal(paused.orders[1].pausedBy, 'a'.repeat(64));
  assert.deepEqual(paused.orders[1].pauseDecisionIds, ['a'.repeat(64)]);
  assert.equal(paused.orders[1].pausedTouches, 1);
  const reduced = run([macroRecord({decision: 'WAIT', delta: -3})]);
  assert.deepEqual(reduced.events.map(event => event.shares), [10, 9, 10]);
  assert.equal(reduced.orders[1].decisionId, 'a'.repeat(64));
  assert.equal(reduced.orders[1].reductionPct, 3);
  assert.deepEqual(run([]), replay(validation, resting, 10_000));
  assert.throws(() => run([macroRecord(), macroRecord()]), /중복/);
  assert.throws(() => run([macroRecord({decision: 'WAIT', delta: -4})]), /감액/);
  const unproven = macroRecord();
  unproven.macro_evidence[0].available_at = nextDay + 'T09:00:00+09:00';
  assert.throws(() => run([unproven]), /근거/);
});


test('the dashboard saves resting order outcomes and immutable macro inputs per owner', async t => {
  const {default: simulationRuns} = await import('../netlify/functions/simulation-runs.mjs');
  const endpoint = 'https://dashboard.test/.netlify/functions/simulation-runs';
  const owner = {user: {id: 'owner'}};
  const id = 'f684230d-5662-4743-bb77-204b8e6e4001';
  const macroDecisions = [macroRecord()];
  const source = {version: 1, ticker: '010060', validationStart: nextDay,
    sessions: [[date, [['090000', 100, 100, 100, 100, 100], ['151900', 100, 100, 100, 100, 100]]],
      [nextDay, restingTape.map((row, i) => i ? [row[0], 95, 95, 94, 95, 100] : row)]]};
  const input = {id, ticker: source.ticker, dataset: source, policy: resting, scope: 'validation',
    start: nextDay, end: nextDay, initialCapital: 10_000, macroDecisions};
  globalThis.Netlify = {env: new Map([['SUPABASE_URL', 'https://example.supabase.co'], ['SUPABASE_SECRET_KEY', 'fixture']])};
  t.after(() => Reflect.deleteProperty(globalThis, 'Netlify'));
  let stored;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'POST') {
      assert.equal(stored, undefined);
      stored = JSON.parse(options.body);
      return Response.json([stored]);
    }
    return Response.json(url.searchParams.get('owner_id') === 'eq.owner' ? [stored] : []);
  });
  const post = body => simulationRuns(new Request(endpoint, {method: 'POST', body: JSON.stringify(body)}), owner);
  assert.equal((await post({...input, macroDecisions: [macroRecord(), macroRecord()]})).status, 400);
  assert.equal((await post(input)).status, 201);
  const request = new Request(endpoint + '?id=' + id);
  assert.equal((await simulationRuns(request, {user: {id: 'other'}})).status, 404);
  const {result} = await (await simulationRuns(request, owner)).json();
  assert.equal(result.policy.entryMode, 'restingLadder');
  assert.equal(result.orders[1].pausedBy, macroDecisions[0].request_id);
  assert.deepEqual(result.macroDecisions, macroDecisions);
  assert.deepEqual(result.events.map(event => event.time), ['090000', '090200']);
});


test('hold-matched and price-through controls leave production-style defaults intact', () => {
  const fixture = fileForHoldComparison();
  const result = replay(fixture, ladder, 1_000_000, undefined, {ladderResearch: {signalHoldDays: 1}});
  assert.equal(result.events.at(-1).reason, 'TIME_EXIT');
  assert.notEqual(replay(fixture, ladder, 1_000_000).events.at(-1).reason, 'TIME_EXIT');
  const {validation} = restingSessions([['090000', 99, 99, 98, 99, 100]]);
  assert.equal(replay(validation, resting, 10_000).orders[0].status, 'FILLED');
  const stressed = replay(validation, resting, 10_000, undefined, {ladderResearch: {restingPenetrationBps: 10}});
  assert.equal(stressed.orders[0].status, 'EXPIRED');
  assert.throws(() => replay(validation, resting, 10_000, undefined,
    {ladderResearch: {signalHoldDays: 3}}), /보유일/);
});

function fileForHoldComparison() {
  const rows = [...bars, ['151900', 90, 90, 90, 90, 100]];
  return prepareReplay({version: 1, ticker: '010060', validationStart: nextDay,
    sessions: [[date, rows], [nextDay, rows]]}).search;
}

test('a saved signal holding limit uses the same exits as the research replay', () => {
  const days = fileForHoldComparison();
  const report = replay(days, ladder, 1_000_000, undefined, {ladderResearch: {signalHoldDays: 1}});
  assert.deepEqual(replay(days, {...ladder, signalHoldDays: 1}, 1_000_000), report);
  assert.throws(() => replay(days, {...ladder, signalHoldDays: 4}, 1_000_000), /보유일/);
});
