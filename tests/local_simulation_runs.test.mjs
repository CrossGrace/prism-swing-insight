import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import simulationRuns from '../server/handlers/simulation-runs.mjs';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {closePrismLocalStores, requestTable} from '../tools/prism_local_store.mjs';
import {orderPlanVersion} from '../tools/agent_order_plans.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {mockBroker, mockExecution} from '../dashboard/swing/policy-lab/runtime/kis-mock.mjs';

const ticker = '010060';
const warmup = '2026-11-25';
const historical = '2026-11-26';
const observed = '2026-11-27';
const datasetId = 'a'.repeat(64);
const policy = {...POINT_A.policy, name: 'S2 로컬 모의 계획'};
const ownerId = 'owner-a';

test('live and paper HTTP endpoints share a mock ledger and never contact KIS', async t => {
  await withRoot(async root => {
    await seedScenario(root);
    const server = createLocalDashboardServer();
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    t.after(()=>server.close());
    const origin = 'http://127.0.0.1:'+server.address().port;
    const http = globalThis.fetch;
    const forbidden = t.mock.method(globalThis,'fetch',()=>{throw Error('external request');});
    const post = async (path,body) => {
      const res = await http(origin+'/api/'+path,{method:'POST',headers:{origin,
        'sec-fetch-site':'same-origin','x-prism-account':'read','content-type':'application/json'},
        body:body && JSON.stringify(body)});
      return {status:res.status,data:await res.json()};
    };
    const id = uuidFor(992);
    const input = requestInput({id});
    for (const executionMode of [undefined,'live','real'])
      assert.equal((await post('live-runs',{...input,executionMode})).status,400);
    const preview = await post('simulation-runs',{...input,persistResult:false});
    const live = await post('live-runs',input);
    assert.equal(live.status,201,JSON.stringify(live.data.message));
    const result = live.data.result;
    const expected = preview.data.result.execution.account;
    assert.deepEqual(result.execution.account,expected);
    assert.equal(expected.rows.length,result.events.length+result.metrics.dailyEquity.length);
    assert.equal(expected.executions.fills.length,result.events.length);
    assert.equal(expected.rows[0].cash,result.metrics.dailyEquity.at(-1).cash);
    const snapshot = async () => (await http(origin+'/api/gui/v1/snapshot?ticker='+ticker+'&view=live-status')).json();
    const {account} = await snapshot();
    assert.equal(account.state,'mock');
    assert.equal(account.now.equity,expected.rows[0].equity);
    assert.equal(account.daily.length,result.metrics.dailyEquity.length);
    assert.equal(account.fills.length,result.events.length);
    assert.equal(account.fills[0].held,result.events[0].sharesHeld);
    assert.equal(account.fills[0].cash,result.events[0].cash);
    assert.doesNotMatch(JSON.stringify(account),/orderId|idempotencyKey|owner_id|apiCalls/);
    const commands = [{op:'buy',id:'one',price:1,qty:1},{op:'amend',id:'two',orderId:'one',price:2,qty:1},
      {op:'openOrders'},{op:'cancel',id:'three',orderId:'one'},{op:'openOrders'}];
    for (const name of ['kis','paper']) {
      const path = 'gui/v1/'+name+'-account?ticker='+ticker+'&run='+id;
      const saved = await post(path);
      assert.deepEqual(saved.data,{...expected,run:id});
      const trial = await post(path,{mode:'mock',commands});
      assert.equal(trial.data.replies[0].fields.PDNO,ticker);
      assert.equal(trial.data.replies[0].trId,'TTTC0012U');
      assert.equal(trial.data.replies[1].fields.RVSE_CNCL_DVSN_CD,'01');
      assert.equal(trial.data.replies[3].fields.RVSE_CNCL_DVSN_CD,'02');
      assert.equal(trial.data.replies[2].orders[0].price,2);
      assert.deepEqual(trial.data.replies[4].orders,[]);
      assert.equal((await post(path,{mode:'live',commands})).status,400);
      assert.deepEqual((await post(path)).data,saved.data);
    }
    result.events[0].cash += 1;
    assert.throws(()=>mockExecution(result,id,ticker));
    assert.equal(forbidden.mock.callCount(),0);
  });
});

test('partial fills, buying power, share reservations and retries',()=>{
  const {request,fill} = mockBroker(ticker,1000);
  const order = {op:'buy',id:'a',price:100,qty:8};
  assert.deepEqual(request(order),request(order));
  assert.equal(request({op:'buyingPower'}).available,200);
  assert.throws(()=>request({...order,id:'b'}));
  assert.throws(()=>request({...order,qty:1}));
  fill('a',{shares:3,price:99,amount:297,fee:1,tax:0});
  assert.equal(request({op:'openOrders'}).orders[0].remaining,5);
  assert.equal(request({op:'balance',price:100}).cash,702);
  request({op:'cancel',id:'cancel',orderId:'a'});
  assert.equal(request({op:'buyingPower'}).available,702);
  request({op:'sell',id:'sell',qty:2,price:100});
  assert.equal(request({op:'sellable'}).sellable,1);
  assert.throws(()=>request({op:'sell',id:'short',qty:2,price:100}));
  assert.throws(()=>request({op:'amend',id:'edit',orderId:'sell',qty:4,price:100}));
  fill('sell',{shares:2,price:100,amount:200,fee:1,tax:1});
  assert.equal(request({op:'balance',price:100}).cash,900);
  assert.throws(()=>fill('sell',{shares:2,price:100,amount:200,fee:1,tax:1}));
});

function bars(low, high) {
  return [
    ['090000', 100000, 100000, low, 100000, 1000],
    ['090100', 100000, high, 100000, 100000, 1000],
    ['151900', 100000, 100000, 100000, 100000, 1000],
  ];
}

function makeDataset(dates = [warmup, historical, observed]) {
  return {
    version: 1,
    ticker,
    validationStart: dates.at(-1),
    sessions: dates.map((date, index) => [date, bars(index === 1 ? 95000 : 96000, 100000)]),
  };
}

function planRow(date, mode, selectedPolicy = policy) {
  const evidenceId = 'fixture:' + date;
  return {
    ticker,
    target_date: date,
    version: orderPlanVersion(selectedPolicy),
    mode,
    model: 'gpt-6-luna',
    effort: 'max',
    as_of: date + (mode === 'observed' ? 'T08:58:30+09:00' : 'T08:59:59+09:00'),
    completed_at: date + (mode === 'observed' ? 'T08:59:30+09:00' : 'T16:00:00+09:00'),
    evidence: [{id: evidenceId, availableAt: date + 'T08:30:00+09:00', reconstructed: false}],
    opinion: {
      action: 'ALLOW',
      rationale: 'S2 isolated fixture',
      evidence_ids: [evidenceId],
      entryFactor: 1,
      spacingFactor: 1,
      weights: [14, 8, 10, 20, 18, 30, 0],
      targetFactors: [0.75, 1, 1.25],
      a1Action: 'ALLOW',
    },
    usage: null,
  };
}

function requestInput({id, persistResult = true, idForDataset = datasetId, start = historical, end = observed,
  selectedPolicy = policy, modesByDate = {[historical]: 'retrospective', [observed]: 'observed'}} = {}) {
  return {
    id,
    ticker,
    datasetId: idForDataset,
    datasetUpdatedAt: '2026-11-27T00:00:00.000Z',
    start,
    end,
    scope: 'all',
    policy: selectedPolicy,
    orderPlanMode: 'retrospective',
    orderPlanModesByDate: modesByDate,
    strictOrderPlans: true,
    initialCapital: 10_000_000,
    executionMode: 'mock',
    persistResult,
  };
}

function uuidFor(number) {
  return '00000000-0000-4000-8000-' + number.toString(16).padStart(12, '0');
}

async function withRoot(run) {
  const previousRoot = process.env.PRISM_STORAGE_ROOT;
  const root = mkdtempSync(path.join(tmpdir(), 'prism-local-s2-'));
  closePrismLocalStores();
  process.env.PRISM_STORAGE_ROOT = root;
  try {
    return await run(root);
  } finally {
    closePrismLocalStores();
    if (previousRoot === undefined) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = previousRoot;
    rmSync(root, {recursive: true, force: true});
  }
}

async function postRows(root, table, rows, conflictFields = 'id') {
  const response = await requestTable(table, {on_conflict: conflictFields}, {
    method: 'POST',
    body: JSON.stringify(rows),
    prefer: 'resolution=ignore-duplicates,return=representation',
  }, {root});
  return response.json();
}

async function seedScenario(root, {idForDataset = datasetId, dates = [warmup, historical, observed]} = {}) {
  const dataset = makeDataset(dates);
  await postRows(root, 'prism_minute_datasets', [{id: idForDataset, ticker, dataset}], 'id');
  const rows = [];
  for (const date of dates) {
    if (date === warmup) continue;
    rows.push(planRow(date, date === observed ? 'observed' : 'retrospective'));
  }
  await postRows(root, 'prism_agent_daily_decisions', rows, 'ticker,version,mode,target_date');
}

async function invoke(method, body, {id = null, owner = ownerId} = {}) {
  const url = 'http://127.0.0.1/api/simulation-runs' + (id ? '?id=' + encodeURIComponent(id) : '');
  const request = new Request(url, {
    method,
    headers: method === 'GET' ? undefined : {'content-type': 'application/json'},
    body: method === 'GET' ? undefined : JSON.stringify(body),
  });
  const response = await simulationRuns(request, {user: {id: owner}});
  return {status: response.status, body: await response.json()};
}

async function savedRunRows(root, owner = ownerId) {
  const response = await requestTable('prism_simulation_runs', {
    owner_id: 'eq.' + owner,
    select: 'id,created_at,summary,result',
  }, undefined, {root});
  return response.json();
}

test('local mixed mock preview, immutable save, concurrent retry and restart preserve one result', async () => {
  await withRoot(async root => {
    await seedScenario(root);
    const id = '0193c6f0-7e84-7b63-85ba-35489d6fa8e1';
    const previewInput = requestInput({id, persistResult: false});
    const preview = await invoke('POST', previewInput);
    assert.equal(preview.status, 200);
    assert.equal(preview.body.id, id);
    assert.ok(preview.body.summary);
    assert.ok(preview.body.result);
    assert.equal(preview.body.result.orderPlanComparison.mode, 'mixed');
    assert.equal(preview.body.result.orderPlanComparison.covered, 2);
    assert.deepEqual(preview.body.result.orderPlanComparison.records.map(row => row.mode).sort(),
      ['observed', 'retrospective']);
    assert.equal(preview.body.result.execution.mode, 'mock');
    assert.equal(preview.body.result.execution.persisted, false);
    assert.equal(preview.body.result.execution.brokerOrdersSent, 0);
    assert.ok(Array.isArray(preview.body.result.execution.apiCalls));
    assert.ok(preview.body.result.execution.apiCalls.length > 0);
    assert.ok(preview.body.result.execution.apiCalls.every(row => row.mode === 'mock'));
    assert.equal((await savedRunRows(root)).length, 0);

    const invalidStrict = await invoke('POST', {...previewInput, id: uuidFor(41), strictOrderPlans: false});
    assert.equal(invalidStrict.status, 400);
    assert.equal((await savedRunRows(root)).length, 0);

    const saveInput = {...previewInput, persistResult: true};
    const concurrent = await Promise.all([
      invoke('POST', saveInput),
      invoke('POST', saveInput),
    ]);
    assert.deepEqual(concurrent.map(result => result.status).sort(), [200, 201]);
    assert.equal(concurrent[0].body.created_at, concurrent[1].body.created_at);
    assert.ok(concurrent.every(result => result.body.result));
    assert.ok(concurrent.every(result => result.body.owner_id === ownerId));
    assert.match(concurrent[0].body.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal((await savedRunRows(root)).length, 1);

    const detail = await invoke('GET', null, {id});
    assert.equal(detail.status, 200);
    assert.equal(detail.body.created_at, concurrent[0].body.created_at);
    assert.equal(detail.body.result.orderPlanComparison.mode, 'mixed');
    assert.equal(detail.body.result.execution.persisted, true);
    assert.equal(detail.body.result.execution.brokerOrdersSent, 0);
    assert.ok(Array.isArray(detail.body.result.execution.apiCalls));

    closePrismLocalStores();
    const childSource = [
      'import simulationRuns from ' + JSON.stringify(new URL('../server/handlers/simulation-runs.mjs', import.meta.url).href) + ';',
      'const response = await simulationRuns(new Request('
        + JSON.stringify('http://127.0.0.1/api/simulation-runs?id=' + id)
        + ', {method: "GET"}), {user: {id: "owner-a"}});',
      'const body = await response.json();',
      'console.log(JSON.stringify({status: response.status, id: body.id, created_at: body.created_at, '
        + 'brokerOrdersSent: body.result.execution.brokerOrdersSent}));',
    ].join('\n');
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childSource], {
      encoding: 'utf8',
      env: {
        HOME: process.env.HOME ?? '',
        TMPDIR: process.env.TMPDIR ?? '/tmp',
        PRISM_STORAGE_ROOT: root,
        NODE_OPTIONS: process.env.NODE_OPTIONS ?? '',
        TZ: 'UTC',
        LANG: 'C.UTF-8',
      },
      maxBuffer: 1024 * 1024,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), {
      status: 200,
      id,
      created_at: detail.body.created_at,
      brokerOrdersSent: 0,
    });

    const reorderedInput = Object.fromEntries(Object.entries(saveInput).reverse());
    const retry = await invoke('POST', reorderedInput);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.created_at, detail.body.created_at);
    assert.deepEqual(retry.body.result, detail.body.result);

    const changedInput = {...saveInput, policy: {...policy, name: 'changed payload'}};
    const conflict = await invoke('POST', changedInput);
    assert.equal(conflict.status, 409);
    assert.equal((await savedRunRows(root)).length, 1);
    const ownerLeak = await invoke('GET', null, {id, owner: 'owner-b'});
    assert.equal(ownerLeak.status, 404);
    assert.equal((await savedRunRows(root, 'owner-b')).length, 0);
  });
});

test('missing created_at stays null and legacy rows paginate without repeats or gaps', async () => {
  await withRoot(async root => {
    const tablePath = path.join(root, '4_local_database', 'prism.sqlite');
    const timestamp = '2026-12-01T00:00:00.000Z';
    const dated = Array.from({length: 16}, (_, number) => ({
      id: uuidFor(number),
      owner_id: ownerId,
      created_at: timestamp,
      summary: {ticker, name: 'dated-' + number},
      result: {version: 2},
    }));
    await postRows(root, 'prism_simulation_runs', [
      ...dated,
      {id: uuidFor(100), owner_id: 'owner-b', created_at: timestamp, summary: {ticker}, result: {version: 2}},
    ]);
    const db = new DatabaseSync(tablePath);
    const insert = db.prepare('INSERT INTO prism_records(table_name, record_key, value_json) VALUES(?, ?, ?)');
    for (let number = 16; number < 33; number++) {
      const id = uuidFor(number);
      const row = {id, owner_id: ownerId, summary: {ticker, name: 'legacy-' + number}, result: {version: 2}};
      insert.run('prism_simulation_runs', JSON.stringify([id]), JSON.stringify(row));
    }
    db.close();

    const first = await invoke('GET', null);
    assert.equal(first.status, 200);
    assert.equal(first.body.items.length, 15);
    assert.equal(first.body.next, timestamp + '|' + uuidFor(1));
    assert.equal(first.body.items.filter(row => row.created_at === null).length, 0);
    const legacyDetail = await invoke('GET', null, {id: uuidFor(16)});
    assert.equal(legacyDetail.status, 200);
    assert.equal(legacyDetail.body.created_at, null);

    const pageRequest = async cursor => {
      const response = await simulationRuns(new Request(
        'http://127.0.0.1/api/simulation-runs?before=' + encodeURIComponent(cursor), {method: 'GET'}),
      {user: {id: ownerId}});
      return {status: response.status, body: await response.json()};
    };
    const middlePage = await pageRequest(first.body.next);
    assert.equal(middlePage.status, 200);
    assert.equal(middlePage.body.items.length, 15);
    assert.equal(middlePage.body.items[0].id, uuidFor(0));
    assert.ok(middlePage.body.next.startsWith('legacy|'));
    const lastPage = await pageRequest(middlePage.body.next);
    assert.equal(lastPage.status, 200);
    assert.equal(lastPage.body.items.length, 3);
    assert.equal(lastPage.body.next, null);
    const ids = [...first.body.items, ...middlePage.body.items, ...lastPage.body.items].map(row => row.id);
    assert.equal(new Set(ids).size, 33);
    assert.ok(ids.includes(uuidFor(0)) && ids.includes(uuidFor(32)));
    assert.equal((await savedRunRows(root, 'owner-b')).length, 1);

    const invalidCursor = await simulationRuns(new Request('http://127.0.0.1/api/simulation-runs?before=bad', {
      method: 'GET',
    }), {user: {id: ownerId}});
    assert.equal(invalidCursor.status, 400);
  });
});

test('date mode maps reject omitted session dates and missing range endpoints', async () => {
  await withRoot(async root => {
    const gapDatasetId = 'b'.repeat(64);
    await seedScenario(root, {idForDataset: gapDatasetId, dates: [warmup, observed]});
    await postRows(root, 'prism_agent_daily_decisions', [
      planRow(warmup, 'retrospective'),
      planRow(observed, 'observed'),
    ], 'ticker,version,mode,target_date');
    const id = uuidFor(200);
    const omittedDate = requestInput({
      id,
      persistResult: false,
      idForDataset: gapDatasetId,
      start: warmup,
      end: observed,
      modesByDate: {
        [warmup]: 'retrospective',
        [historical]: 'retrospective',
        [observed]: 'observed',
      },
    });
    const omitted = await invoke('POST', omittedDate);
    assert.equal(omitted.status, 400);
    assert.equal((await savedRunRows(root)).length, 0);

    const missingStart = await invoke('POST', {
      ...omittedDate,
      id: uuidFor(201),
      start: '2026-11-24',
      modesByDate: {[observed]: 'observed'},
    });
    assert.equal(missingStart.status, 400);
    assert.equal((await savedRunRows(root)).length, 0);
  });
});

test('a locked SQLite store fails closed without creating a simulation run', async () => {
  await withRoot(async root => {
    await seedScenario(root);
    const lock = new DatabaseSync(path.join(root, '4_local_database', 'prism.sqlite'));
    lock.exec('BEGIN IMMEDIATE');
    try {
      const result = await invoke('POST', requestInput({id: uuidFor(300)}));
      assert.equal(result.status, 502);
    } finally {
      try { lock.exec('ROLLBACK'); } catch {}
      lock.close();
    }
    assert.equal((await savedRunRows(root)).length, 0);
  });
});

test('local replay never reuses a parent run’s conflicting observed projections', async () => {
  await withRoot(async root => {
    const sourceRunId = uuidFor(41);
    const at = observed + 'T08:00:00+09:00';
    const stale = {report_date: observed, phase: 'preopen', ticker, sourceClass: 'observed',
      intakeId: '010060:' + observed + ':08', collected_at: at, captured_at: at, available_at: at};
    const market = ['KOSPI_DAILY', 'KOSDAQ_DAILY'].map(series =>
      ({series, id: series, source: 'fixture', value: 1, observedAt: at, availableAt: at}));
    await postRows(root, 'prism_mi_local_intake', [{id: stale.intakeId, date: observed, status: 'conflict'}]);
    await postRows(root, 'prism_market_intelligence_reports', [stale], 'ticker,report_date');
    await postRows(root, 'prism_simulation_runs', [{id: sourceRunId, owner_id: ownerId, summary: {ticker},
      result: {evidence: {market}, macroEvidence: {rows: [stale], reports: [stale]}}}]);
    const saved = await invoke('GET', null, {id: sourceRunId});
    assert.deepEqual(saved.body.result.macroEvidence, {rows: [], reports: []});
    const {status, body} = await invoke('POST', {id: uuidFor(42), ticker, dataset: makeDataset(),
      start: observed, end: observed, scope: 'all', initialCapital: 10000000, persistResult: false,
      policy: {...policy, sourceRunId, marketEnabled: true, lunaEnabled: false}});
    assert.equal(status, 200, body.message);
    assert.deepEqual(body.result.macroEvidence, {rows: [], reports: []});
    assert.equal(body.result.provider.macroCoverage[0].reportAt, null);
  });
});

test('saved decisions and plans lose conflicting evidence without rewriting fills', async () => {
  await withRoot(async root => {
    const id = uuidFor(43);
    const plan = planRow(observed, 'observed');
    const decision = {...plan, version: 'A1-v2', mode: 'retrospective',
      evidence: [{id: 'macro:X', availableAt: plan.as_of}]};
    const comparison = row => ({records: [row], expected: 1, covered: 1, missing: []});
    const result = {orders: [{id: 'order'}], events: [{id: 'fill'}], trades: [{id: 'trade'}],
      agentComparison: comparison(decision), orderPlanComparison: comparison(plan)};
    await postRows(root, 'prism_agent_daily_decisions', [plan, decision], 'ticker,version,mode,target_date');
    await postRows(root, 'prism_simulation_runs', [{id, owner_id: ownerId,
      summary: {ticker, start: observed, end: observed}, result}]);
    assert.deepEqual((await invoke('GET', null, {id})).body.result, result);
    await postRows(root, 'prism_mi_local_intake', [{id: ticker + ':' + observed + ':08',
      date: observed, status: 'conflict'}]);
    const saved = await invoke('GET', null, {id});
    assert.equal(saved.status, 200);
    for (const key of ['agentComparison', 'orderPlanComparison']) {
      assert.deepEqual(saved.body.result[key], {records: [], expected: 1, covered: 0, missing: [observed]});
    }
    for (const key of ['orders', 'events', 'trades']) assert.deepEqual(saved.body.result[key], result[key]);
    assert.deepEqual((await savedRunRows(root))[0].result, result);
  });
});

test('saved mixed plan retry keeps only matching records and the original execution ledger', async () => {
  await withRoot(async root => {
    await seedScenario(root);
    const input = requestInput({id: uuidFor(44)});
    const saved = await invoke('POST', input);
    assert.equal(saved.status, 201);
    const result = saved.body.result;
    assert.equal(result.orderPlanComparison.records.length, 2);
    assert.ok(result.orderPlanComparison.records.every(row => row.adjustment));
    await postRows(root, 'prism_mi_local_intake', [{id: ticker + ':' + observed + ':08',
      date: observed, status: 'conflict'}]);
    const retry = await invoke('POST', input);
    assert.equal(retry.status, 200);
    const {orderPlanComparison, ...ledger} = retry.body.result;
    assert.deepEqual(orderPlanComparison.records.map(row => row.target_date), [historical]);
    assert.deepEqual(orderPlanComparison.missing, [observed]);
    assert.equal(orderPlanComparison.covered, 1);
    assert.deepEqual({...ledger, orderPlanComparison: result.orderPlanComparison}, result);
    assert.deepEqual((await savedRunRows(root))[0].result, result);
  });
});
