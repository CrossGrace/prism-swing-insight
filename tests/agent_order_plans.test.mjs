import assert from 'node:assert/strict';
import {test} from 'node:test';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {AGENT_VERSION} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {generateOrderPlan, orderPlanVersion} from '../tools/agent_order_plans.mjs';
import simulationRuns, {createRun} from '../netlify/functions/simulation-runs.mjs';
import {callMockTradingApi} from '../dashboard/swing/policy-lab/runtime/mock-trading-api.mjs';

const ticker = '010060';
const warmup = '2026-11-25';
const day = '2026-11-26';
const later = '2026-11-27';
const mode = 'retrospective';
const asOf = day + 'T08:59:59+09:00';
const now = Date.parse(day + 'T16:00:00+09:00');
const policy = {...POINT_A.policy, name: 'PointA 테스트'};
const evidence = [{id: 'macro:known', availableAt: day + 'T08:40:00+09:00'}];
const a1 = {ticker, target_date: day, mode, model: 'gpt-6-luna', effort: 'max',
  version: AGENT_VERSION, as_of: asOf, completed_at: day + 'T15:00:00+09:00', evidence,
  opinion: {action: 'ALLOW', rationale: '당시 시황', evidence_ids: [evidence[0].id]}};
const opinion = {action: 'ALLOW', rationale: '보수적 매수가, 가까운 익절', evidence_ids: [evidence[0].id],
  entryFactor: 1.25, spacingFactor: 1.2, weights: [14, 8, 10, 20, 18, 30, 0], targetFactors: [0.75, 1, 1.25]};

function storeFixture(a1Row) {
  let saved;
  return async (_table, query, options) => {
    if (options?.method === 'POST') {
      saved = JSON.parse(options.body);
      return [saved];
    }
    return query.version === 'eq.' + AGENT_VERSION ? [a1Row] : saved ? [saved] : [];
  };
}
const reply = result => Response.json({status: 'completed',
  output: [{content: [{type: 'output_text', text: JSON.stringify(result)}]}]});

const bars = (low, exitHigh) => [
  ['090000', 100000, 100000, low, 100000, 1000],
  ['090100', 100000, exitHigh, 100000, 100000, 1000],
  ['151900', 100000, 100000, 100000, 100000, 1000],
];
const data = {version: 1, ticker, validationStart: day,
  sessions: [[warmup, bars(100000, 100000)], [day, bars(95000, 100000)], [later, bars(96000, 100000)]]};
const input = {policy, orderPlanMode: mode, scope: 'all', start: day, end: later, initialCapital: 10_000_000};
const run = (row, source = data) => createRun(source, input, undefined, [], [row]).result;

test('L4 calls Luna once per policy and date, with no minute bars and no future evidence', async () => {
  const store = storeFixture({...a1, evidence: [...evidence, {id: 'future', availableAt: day + 'T10:00:00+09:00'}]});
  const args = {store, ticker, policy, mode, key: 'fixture', date: day, clock: () => now,
    fetcher: async (_url, request) => {
      const body = JSON.parse(request.body);
      assert.equal(body.reasoning.effort, 'max');
      assert.equal(body.max_output_tokens, 32768);
      const context = JSON.parse(body.input);
      assert.deepEqual(Object.keys(context).sort(), ['agentIntelligence', 'asOf', 'basePolicy', 'date', 'marketIntelligence', 'ticker']);
      assert.deepEqual(context.marketIntelligence, evidence);
      assert.equal(context.basePolicy.entryDip, 4);
      assert.equal(context.basePolicy.addStepPct, 0.5);
      assert.deepEqual(context.basePolicy.targets, [4, 8, 12]);
      assert.deepEqual(context.basePolicy.weights, POINT_A.policy.weights);
      assert.equal(context.basePolicy.stop, POINT_A.policy.stop);
      assert.equal(context.basePolicy.maxExposurePct, POINT_A.policy.maxExposurePct);
      return reply(opinion);
    }};
  const row = await generateOrderPlan(args);
  assert.equal(row.version, orderPlanVersion(policy));
  assert.equal(row.version, orderPlanVersion({...policy, name: '다른 이름', marketEnabled: true}));
  assert.notEqual(row.version, orderPlanVersion({...policy, targets: [4, 9, 12]}));
  assert.deepEqual(await generateOrderPlan({...args, key: ''}), row);
  for (const change of [{entryFactor: 1.251}, {weights: [19, 8, 10, 20, 18, 25, 0]},
    {targetFactors: [1.25, 0.75, 0.75], evidence_ids: ['future']}]) {
    await assert.rejects(generateOrderPlan({...args, store: storeFixture(a1), fetcher: async () => reply({...opinion, ...change})}), /범위 또는 근거/);
  }
  const narrow = {...policy, targets: [4, 4.1, 4.2]};
  await assert.rejects(generateOrderPlan({...args, policy: narrow, store: storeFixture(a1),
    fetcher: async () => reply({...opinion, targetFactors: [1.25, 0.75, 1]})}), /오름차순/);
});

test('L4 preserves the API incomplete reason and does not save an incomplete plan', async () => {
  let writes = 0;
  const store = async (_table, query, options) => {
    if (options?.method === 'POST') {
      writes++;
      return [];
    }
    return query.version === 'eq.' + AGENT_VERSION ? [a1] : [];
  };
  let failure;
  try {
    await generateOrderPlan({store, ticker, date: day, policy, mode, key: 'fixture', clock: () => now,
      fetcher: async () => Response.json({status: 'incomplete',
        incomplete_details: {reason: 'max_output_tokens'},
        usage: {output_tokens: 8192, output_tokens_details: {reasoning_tokens: 8192}}, output: []})});
  } catch (error) {
    failure = error;
  }
  assert.equal(failure?.status, 502);
  assert.match(failure?.diagnostic ?? '', /luna_incomplete_max_output_tokens/);
  assert.match(failure?.diagnostic ?? '', /output_tokens=8192 reasoning_tokens=8192/);
  assert.equal(writes, 0);
});

test('L4 pre-submits prices independent of that session bars and applies the adjusted sell target', () => {
  const row = {...a1, version: orderPlanVersion(policy), opinion};
  const result = run(row);
  const dayOrders = result.orders.filter(order => order.date === day);
  assert.equal(dayOrders.length, 6);
  assert.equal(dayOrders[0].limit, 95000);
  assert.equal(dayOrders[0].weight, 14);
  assert.ok(Math.abs(dayOrders[1].limit - 94430) < 1e-8);
  assert.ok(dayOrders.every(order => order.activeMinute === 540 && order.time === null));
  const changed = {...data, sessions: [[warmup, bars(100000, 100000)],
    [day, bars(99900, 100000)], [later, bars(96000, 100000)]]};
  const changedOrders = run(row, changed).orders.filter(order => order.date === day);
  assert.deepEqual(changedOrders.map(order => order.limit), dayOrders.map(order => order.limit));
  assert.equal(changedOrders[0].status, 'EXPIRED');
  assert.equal(dayOrders[0].status, 'FILLED');
  assert.equal(result.events.find(event => event.side === 'buy').priceDecisionId, dayOrders[0].priceDecisionId);
  assert.equal(result.events.find(event => event.date === day && event.side === 'buy').shares, 14);
  const firstExit = result.events.find(event => event.date === day && event.side === 'sell');
  assert.equal(firstExit.price, 97850);
  assert.equal(firstExit.reason, '분할익절 1차');
  assert.deepEqual(result.orderPlanComparison.missing, [later]);
  assert.equal(result.orderPlanComparison.covered, 1);
});

test('L4 inherits A1 avoidance before the open and rejects late observed or wrong-policy plans', async () => {
  const avoid = {...a1, opinion: {...a1.opinion, action: 'AVOID'}};
  const row = await generateOrderPlan({store: storeFixture(avoid), ticker, date: day, policy, mode, key: 'fixture', clock: () => now,
    fetcher: async () => reply(opinion)});
  const result = run(row);
  assert.equal(row.opinion.action, 'AVOID');
  assert.equal(row.opinion.a1Action, 'AVOID');
  assert.deepEqual(result.orderPlanComparison.blockedDays, [day]);
  assert.equal(result.orders.some(order => order.date === day), false);
  assert.ok(result.orders.some(order => order.date === later));
  for (const wrong of [{version: 'L4-v1:other'}, {ticker: '010120'}, {completed_at: day + 'T08:59:59+09:00'}]) {
    assert.throws(() => run({...row, ...wrong}), /저장된 L4 주문 계획이 없습니다/);
  }
  const observed = {...a1, mode: 'observed', completed_at: asOf};
  const times = [Date.parse(asOf), Date.parse(asOf), Date.parse(day + 'T09:00:00+09:00')];
  await assert.rejects(generateOrderPlan({store: storeFixture(observed), key: 'fixture', ticker, date: day,
    policy, mode: 'observed', fetcher: async () => reply(opinion), clock: () => times.shift()}), /장 시작 전까지/);
});

test('L4 keeps the PointA limit ladder active when A1-v2 says WAIT', () => {
  const row = {...a1, version: orderPlanVersion(policy), opinion: {...opinion, a1Action: 'WAIT'}};
  const result = run(row);
  assert.ok(result.orders.some(order => order.date === day));
  assert.deepEqual(result.orderPlanComparison.blockedDays, []);
});


test('strict workbench replay blocks partial coverage while legacy research remains reproducible', () => {
  const row = {...a1, version: orderPlanVersion(policy), opinion};
  assert.throws(() => createRun(data, {...input, strictOrderPlans: true}, undefined, [], [row]), /엄격 재생 불가/);
  const second = {...row, target_date: later, as_of: later + 'T08:59:59+09:00', completed_at: later + 'T16:00:00+09:00'};
  const result = createRun(data, {...input, strictOrderPlans: true}, undefined, [], [row, second]).result;
  assert.equal(result.orderPlanComparison.strict, true);
  assert.equal(result.orderPlanComparison.covered, 2);
  assert.equal(result.orderPlanComparison.equity.agentic.length, 2);
  assert.ok(Number.isFinite(result.orderPlanComparison.pure.net));
  assert.ok(Number.isFinite(result.orderPlanComparison.a1.net));
});

test('mixed replay uses retrospective plans for history and observed plans for today', () => {
  const historical = {...a1, version: orderPlanVersion(policy), opinion};
  const observed = {...historical, target_date: later, mode: 'observed',
    as_of: later + 'T08:59:00+09:00', completed_at: later + 'T08:59:30+09:00',
    evidence: [{...evidence[0], availableAt: later + 'T08:40:00+09:00'}]};
  const mixedInput = {...input, strictOrderPlans: true, orderPlanModesByDate: {
    [day]: 'retrospective', [later]: 'observed',
  }};
  const result = createRun(data, mixedInput, undefined, [], [historical, observed]).result;
  assert.equal(result.orderPlanComparison.mode, 'mixed');
  assert.equal(result.orderPlanComparison.covered, 2);
  assert.equal(result.orderPlanComparison.expected, 2);
  assert.deepEqual(result.orderPlanComparison.missing, []);
});

test('mock simulation calls buy and sell functions, stays offline, and keeps stable intent keys', async t => {
  const fillEvents = [
    {id: '1', campaignId: '1', date: day, time: '090100', side: 'buy', reason: '분할매수 1차', price: 95000, shares: 14},
    {id: '2', campaignId: '1', date: day, time: '090200', side: 'sell', reason: '분할익절 1차', price: 97850, shares: 5},
  ];
  const invokes = [];
  const api = {
    buy: order => { invokes.push(['buy', order]); return {functionName: 'buy', status: 'accepted', mode: 'mock', idempotencyKey: order.idempotencyKey}; },
    sell: order => { invokes.push(['sell', order]); return {functionName: 'sell', status: 'accepted', mode: 'mock', idempotencyKey: order.idempotencyKey}; },
  };
  const first = callMockTradingApi(fillEvents, 'run-a', ticker, api);
  const second = callMockTradingApi(fillEvents, 'run-b', ticker, api);
  assert.deepEqual(invokes.map(([side]) => side), ['buy', 'sell', 'buy', 'sell']);
  assert.deepEqual(first.map(item => item.status), ['accepted', 'accepted']);
  assert.equal(first[0].idempotencyKey, second[0].idempotencyKey);
  assert.notEqual(invokes[0][1].requestId, invokes[2][1].requestId);
  assert.equal(first[0].mode, 'mock');
});

test('simulation-runs POST invokes only mock buy/sell functions for fills', async t => {
  const id = 'f684230d-5662-4743-bb77-204b8e6e4002';
  const datasetId = 'c'.repeat(64);
  const planRow = {...a1, version: orderPlanVersion(policy), opinion};
  globalThis.Netlify = {env: new Map([['SUPABASE_URL', 'https://example.supabase.co'],
    ['SUPABASE_SECRET_KEY', 'sb_secret_fixture']])};
  t.after(() => Reflect.deleteProperty(globalThis, 'Netlify'));
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.pathname.endsWith('/prism_minute_datasets')) {
      assert.equal(url.searchParams.get('id'), 'eq.' + datasetId);
      return Response.json([{dataset: data, created_at: '2026-11-27T00:00:00.000Z'}]);
    }
    assert.ok(url.pathname.endsWith('/prism_agent_daily_decisions'));
    assert.equal(url.searchParams.get('version'), 'eq.' + orderPlanVersion(policy));
    return Response.json([planRow]);
  });
  const payload = {id, ticker, datasetId, datasetUpdatedAt: '2026-11-27T00:00:00.000Z',
    policy, scope: 'all', start: day, end: day, initialCapital: 10_000_000,
    orderPlanMode: 'retrospective', strictOrderPlans: true, executionMode: 'mock', persistResult: false};
  const response = await simulationRuns(new Request('https://dashboard.test/.netlify/functions/simulation-runs', {
    method: 'POST', body: JSON.stringify(payload),
  }), {user: {id: 'fixture-user'}});
  assert.equal(response.status, 200);
  const run = await response.json();
  assert.equal(run.result.execution.mode, 'mock');
  assert.equal(run.result.execution.brokerOrdersSent, 0);
  assert.equal(run.result.execution.persisted, false);
  assert.ok(run.result.events.some(event => event.side === 'buy'));
  assert.ok(run.result.events.some(event => event.side === 'sell'));
  assert.deepEqual(run.result.execution.apiCalls.map(call => call.functionName),
    run.result.events.map(event => event.side));
  assert.ok(run.result.execution.apiCalls.every(call => call.status === 'accepted' && call.mode === 'mock'));
  assert.equal(run.result.execution.account.executions.fills.length,run.result.events.length);
  assert.equal(run.result.execution.account.rows[0].cash,run.result.metrics.dailyEquity.at(-1).cash);
  assert.equal(fetch.mock.callCount(), 2);
});
