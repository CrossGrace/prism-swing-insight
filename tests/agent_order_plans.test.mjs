import assert from 'node:assert/strict';
import {test} from 'node:test';
import {krxLimit, krxTick} from '../dashboard/swing/policy-lab/runtime/krx-ticks.mjs';
import {runLadder} from '../dashboard/swing/policy-lab/capital-ladder.mjs';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {generateOrderPlan, orderPlanVersion, statefulPlanVersion} from '../tools/agent_order_plans.mjs';
import {createRun} from '../netlify/functions/simulation-runs.mjs';
import {encodeJob, decodeJob, jobTitle} from '../tools/agentic_job_envelope.mjs';
import {statefulSimulation, researchCost} from '../tools/agentic_stateful.mjs';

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
  version: 'A1', as_of: asOf, completed_at: day + 'T15:00:00+09:00', evidence,
  opinion: {action: 'ALLOW', rationale: '당시 시황', evidence_ids: [evidence[0].id]}};
const opinion = {action: 'ALLOW', rationale: '보수적 매수가, 가까운 익절', evidence_ids: [evidence[0].id],
  entryFactor: 1.25, spacingFactor: 1.2, targetFactors: [0.75, 1, 1.25]};

function storeFixture(a1Row) {
  let saved;
  return async (_table, query, options) => {
    if (options?.method === 'POST') {
      saved = JSON.parse(options.body);
      return [saved];
    }
    return query.version === 'eq.A1' ? [a1Row] : saved ? [saved] : [];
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
  for (const change of [{entryFactor: 1.251}, {targetFactors: [1.25, 0.75, 0.75], evidence_ids: ['future']}]) {
    await assert.rejects(generateOrderPlan({...args, store: storeFixture(a1), fetcher: async () => reply({...opinion, ...change})}), /범위 또는 근거/);
  }
  const narrow = {...policy, targets: [4, 4.1, 4.2]};
  await assert.rejects(generateOrderPlan({...args, policy: narrow, store: storeFixture(a1),
    fetcher: async () => reply({...opinion, targetFactors: [1.25, 0.75, 1]})}), /오름차순/);
});

test('L4 pre-submits prices independent of that session bars and applies the adjusted sell target', () => {
  const row = {...a1, version: orderPlanVersion(policy), opinion};
  const result = run(row);
  const dayOrders = result.orders.filter(order => order.date === day);
  assert.equal(dayOrders.length, 6);
  assert.equal(dayOrders[0].limit, 95000);
  assert.ok(Math.abs(dayOrders[1].limit - 94430) < 1e-8);
  assert.ok(dayOrders.every(order => order.activeMinute === 540 && order.time === null));
  const changed = {...data, sessions: [[warmup, bars(100000, 100000)],
    [day, bars(99900, 100000)], [later, bars(96000, 100000)]]};
  const changedOrders = run(row, changed).orders.filter(order => order.date === day);
  assert.deepEqual(changedOrders.map(order => order.limit), dayOrders.map(order => order.limit));
  assert.equal(changedOrders[0].status, 'EXPIRED');
  assert.equal(dayOrders[0].status, 'FILLED');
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

test('stateful replay calls each day with prior account state and no current bars; freeze quantity', async () => {
  const calls=[];
  const datasetId='a'.repeat(64);
  const args={...input,ticker,datasetId};
  const generate=async ({date,portfolioState,policy,datasetId})=>{
    calls.push({date,portfolioState});
    return {...a1,target_date:date,as_of:date+'T08:59:59+09:00',completed_at:date+'T16:00:00+09:00',version:statefulPlanVersion(policy,datasetId,portfolioState),
      opinion:{...opinion,sizeFactor:0.5,a1Action:'ALLOW',portfolioState},evidence:[{id:'macro:known',availableAt:date+'T08:40:00+09:00'}]};
  };
  const result=await statefulSimulation(data,args,{generate,generateA1:async()=>{}});
  assert.equal(calls.length,2);
  assert.equal(calls[0].portfolioState.cash,10000000);
  assert.equal(calls[0].portfolioState.shares,0);
  assert.ok(calls[1].portfolioState.shares>0);
  assert.ok(calls[1].portfolioState.cash<10000000);
  assert.equal(Object.hasOwn(calls[1].portfolioState,'bars'),false);
  assert.ok(result.result.orders.every(o=>Number.isSafeInteger(o.quantity)&&o.quantity>0));
  assert.equal(result.result.orderPlanComparison.version,'L4-v3-stateful');
  const altered={...data,sessions:[[warmup,bars(100000,100000)],[day,bars(95000,100000)],[later,bars(99900,100000)]]};
  const firstCalls=calls.slice();
  calls.length=0;
  const second=await statefulSimulation(altered,args,{generate,generateA1:async()=>{}});
  assert.deepEqual(calls,firstCalls);
  assert.deepEqual(second.result.orders.filter(o=>o.date===later).map(o=>[o.limit,o.quantity]),result.result.orders.filter(o=>o.date===later).map(o=>[o.limit,o.quantity]));
});

test('research cost is explicitly unknown without complete usage and configured rates', () => {
  const usage={input_tokens:1000000,output_tokens:1000000,input_tokens_details:{cached_tokens:500000}};
  const rates={inputUsdPerMillion:2,cachedUsdPerMillion:1,outputUsdPerMillion:4,krwPerUsd:1000};
  assert.equal(researchCost([{usage}],undefined,1000000,10).costKrw,null);
  assert.equal(researchCost([{usage},null],rates,1000000,10).status,'MISSING_USAGE');
  const priced=researchCost([{usage}],rates,1000000,10);
  assert.equal(priced.costKrw,5500);
  assert.equal(priced.netAfterApi,9.45);
});

test('public workflow envelope encrypts request and rejects tampering or the wrong key',()=>{
  const secret='fixture-key-not-a-real-secret-123456';
  const payload={owner:'fixture-user',runId:'fixture-run',initialCapital:10000000};
  const encoded=encodeJob(payload,secret);
  assert.deepEqual(decodeJob(encoded,secret),payload);
  assert.notEqual(encoded,encodeJob(payload,secret));
  assert.throws(()=>decodeJob(encoded,'other-fixture-key-not-a-real-secret'));
  const bytes=Buffer.from(encoded,'base64url'); bytes[bytes.length-1]^=1;
  assert.throws(()=>decodeJob(bytes.toString('base64url'),secret));
  assert.notEqual(jobTitle(payload.owner,payload.runId,secret),jobTitle('other',payload.runId,secret));
});

test('KRX common stock ticks round buy down and take-profit up, including band boundaries',()=>{
  for (const [price,tick] of [[1999,1],[2000,5],[5000,10],[20000,50],[50000,100],[200000,500],[500000,1000]]) assert.equal(krxTick(price),tick);
  assert.equal(krxLimit(94430,'buy'),94400);
  assert.equal(krxLimit(97850,'sell'),97900);
  assert.equal(krxLimit(199999,'sell'),200000);
});
test('stateful profit-taking carries partial quantity without enabling additional buys',()=>{
  const p={...POINT_A.policy,entryMode:'restingLadder',maxHoldDays:3,entryDip:5,targets:[3,8,12]};
  const bars=[{minute:540,time:'090000',open:100000,high:100000,low:95000,close:95000,volume:1000},
    {minute:541,time:'090100',open:98000,high:100000,low:98000,close:99000,volume:20},
    {minute:542,time:'090200',open:98000,high:100000,low:93000,close:99000,volume:20}];
  const result=runLadder([{date:day,bars,complete:true,priorCompleteClose:100000,sessionStartMinute:540}],p,10000000,0,undefined,{fixedSessionOrders:true,frozenQuantity:true,volumeParticipation:0.05,restingDepth:7});
  const sells=result.events.filter(e=>e.side==='sell');
  assert.equal(sells.length,2);
  assert.ok(sells.every(e=>e.shares===1 && e.reason==='분할익절 1차' && e.price===97900));
  assert.equal(result.events.filter(e=>e.side==='buy').length,1);
});
