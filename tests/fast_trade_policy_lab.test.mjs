import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {BASELINE, prepareReplay, replay} from '../dashboard/swing/policy-lab/replay.mjs';
import {MIXED_PRESET, rankSizing, sizingCandidates, sizingMetrics} from '../dashboard/swing/policy-lab/sizing.mjs';
import {execFileSync} from 'node:child_process';
import {assessPaperReadiness} from '../dashboard/swing/policy-lab/runtime/paper-readiness.mjs';
import {readAgentTrace, readWalkForward} from '../dashboard/swing/policy-lab/research.mjs';
import {reviewPositionIntent} from '../dashboard/swing/policy-lab/runtime/position-review.mjs';
import {entryReviewSnapshots} from '../dashboard/swing/policy-lab/runtime/entry-review.mjs';
import {minuteFeatureSnapshots} from '../dashboard/swing/policy-lab/runtime/features.mjs';
import {campaignExcursions} from '../dashboard/swing/policy-lab/runtime/excursions.mjs';
import {recordedEntryDecisionProvider} from '../dashboard/swing/policy-lab/runtime/recorded-decisions.mjs';
import {slippageStress, walkForward} from '../dashboard/swing/policy-lab/runtime/study.mjs';
import {ratioLabel} from '../dashboard/swing/policy-lab/formatters.mjs';
import minuteDataset from '../netlify/functions/minute-dataset.mjs';
import {liveDatasetId, upload} from '../tools/upload_minute_dataset.mjs';
import {cacheOrIssueKisAccessToken} from '../tools/kis_access_token_cache.mjs';

const prices = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 102, 97, 95, 96, 97, 98, 99, 99, 99, 103, 98];
const dayBars = prices.map((price, i) => [
  '09'+String(i).padStart(2, '0')+'00', price, price, price, price, 10,
]);
const file = (bars = dayBars) => ({
  version: 1, ticker: '010060', validationStart: '2026-11-06',
  sessions: [['2026-11-05', bars], ['2026-11-06', bars]],
});
const policy = {...BASELINE, stop: 20, take: 20, fee: 0, slip: 0, tax: 0};

test('legacy simulation results without payoff ratio render safely', () => {
  assert.equal(ratioLabel(undefined), '—');
  assert.equal(ratioLabel(null), '—');
  assert.equal(ratioLabel(1.234), '1.23');
});

test('split sessions, fill on next open, and prioritize minute hold at open', () => {
  const data = prepareReplay(file());
  assert.equal(data.search[0].date, '2026-11-05');
  assert.equal(data.validation[0].date, '2026-11-06');
  const [trade] = replay(data.search, policy, 1_000_000).trades;
  assert.deepEqual([trade.entry, trade.buy, trade.exit, trade.sell, trade.reason],
    ['091500', 97, '092000', 103, 'MINUTE_TIME_EXIT']);
  assert.equal(replay(data.validation, {...policy, dip: 30}, 1_000_000).trades.length, 0);
});

test('count costs in the cash ledger and settle the day trade at the session close', () => {
  const data = prepareReplay(file());
  const withCosts = replay(data.search, {...BASELINE, hold: 390, take: 20, stop: 20}, 1_000_000);
  const [trade] = withCosts.trades;
  assert.equal(trade.reason, 'SESSION_END_EXIT');
  assert.equal(withCosts.shares, 0);
  assert.equal(withCosts.stockValue, 0);
  assert.equal(withCosts.endingEquity, withCosts.cash);
  assert.ok(Math.abs(withCosts.cash - (1_000_000 + withCosts.realizedPnl)) < 0.01);
  assert.ok(withCosts.events.every(event => Math.abs(event.equity - event.cash - event.stockValue) < 0.02));
});

test('hold across sessions and exit at the selected maximum trading-day age', () => {
  const data = prepareReplay(file());
  const result = replay([...data.search, ...data.validation], {
    ...policy, maxHoldDays: 2, hold: 5, stop: 20, take: 20,
  }, 10_000);
  assert.equal(result.trades.length, 1);
  assert.deepEqual([result.trades[0].date, result.trades[0].exitDate, result.trades[0].reason],
    ['2026-11-05', '2026-11-06', 'TIME_EXIT']);
  assert.equal(result.events[0].side, 'buy');
  assert.equal(result.events[0].sharesHeld, 103);
  assert.equal(result.events.at(-1).sharesHeld, 0);
  assert.equal(result.shares, 0);
});

test('pyramid only after favorable movement and record staged sells with balances', () => {
  const data = prepareReplay(file());
  const result = replay([...data.search, ...data.validation], {
    ...BASELINE, hold: 390, maxHoldDays: 2, stop: 20, take: 10,
    buyTranches: 2, addStepPct: 1, sellTranches: 2, fee: 0, tax: 0, slip: 0,
  }, 10_000);
  const buys = result.events.filter(event => event.side === 'buy');
  const sells = result.events.filter(event => event.side === 'sell');
  assert.equal(buys.length, 2);
  assert.equal(buys[0].reason, 'POLICY_SIGNAL');
  assert.equal(buys[1].reason, 'PYRAMID_ADD');
  assert.ok(sells.some(event => ['TAKE_STAGE', 'TAKE_GAP_CAPPED'].includes(event.reason) && event.sharesHeld > 0));
  assert.equal(result.events.at(-1).sharesHeld, 0);
  assert.equal(result.endingEquity, result.cash);
});

test('honor fixed first spend, the per-add share limit and aggregate holding limit', () => {
  const {search} = prepareReplay(file());
  const configured = {...policy, hold: 390, buyTranches: 3, firstEntryKrw: 500, maxAddShares: 2};
  const entries = replay(search, configured, 10_000).events.filter(event => event.side === 'buy');
  assert.deepEqual(entries.map(event => [event.reason, event.shares]), [
    ['POLICY_SIGNAL', 5], ['PYRAMID_ADD', 2],
  ]);
  const capped = replay(search, {...configured, maxPositionShares: 6}, 10_000);
  assert.deepEqual(capped.events.filter(event => event.side === 'buy').map(event => event.shares), [5, 1]);
  assert.ok(capped.events.every(event => event.sharesHeld <= 6));
  assert.throws(() => replay(search, {...configured, maxAddShares: 1.5}, 10_000), /최대 주수/);
});

test('mix a breakout and its first confirmed retest under a shared share cap', () => {
  const levels = [100, 103, 104, 104, 103, 102, 103, 104, 103, 104];
  const bars = levels.map((close, index) => ({
    minute: 540 + index, time: `090${index}00`, open: close, high: close,
    low: index === 5 || index === 7 ? 101 : close, close, priorFiveSessionHigh: 101,
  }));
  const result = replay([{date: '2026-11-05', bars}], {...MIXED_PRESET, maxHoldDays: 1,
    maxPositionShares: 5, buyTranches: 1, firstEntryKrw: 350, stop: 20, take: 20, fee: 0, slip: 0, tax: 0,
  }, 10_000);
  assert.deepEqual(result.events.filter(event => event.side === 'buy')
    .map(({lane, time, shares, sharesHeld}) => [lane, time, shares, sharesHeld]), [
    ['breakout', '090200', 3, 3], ['retest', '090600', 2, 5],
  ]);
  assert.equal(result.shares, 0);
});

test('bound and deduplicate sizing candidates, excluding insufficient trades from rank', () => {
  const candidates = sizingCandidates(policy, {entrySizes: '0, 500, 500', shareLimits: '0, 2', buyStages: '1, 3'});
  assert.equal(candidates.length, 6);
  assert.throws(() => sizingCandidates(policy, {entrySizes: '1,', shareLimits: '0', buyStages: '1'}), /후보/);
  const {search} = prepareReplay(file());
  const metrics = sizingMetrics(search, candidates[0], 10_000);
  assert.equal(metrics.count, 1);
  assert.deepEqual(rankSizing([{policy, metrics}, {policy, metrics: {...metrics, net: -1, count: 2}}])
    .map(row => row.metrics.net), [-1]);
});

test('skip a pyramid add when the next open gives back the required advance', () => {
  const gapBars = dayBars.map(bar => [...bar]);
  gapBars[17] = ['091700', 95, 99, 95, 99, 10];
  const data = prepareReplay(file(gapBars));
  const result = replay(data.search, {
    ...BASELINE, hold: 390, maxHoldDays: 2, stop: 20, take: 20,
    buyTranches: 2, addStepPct: 1, fee: 0, tax: 0, slip: 0,
  }, 10_000);
  const buys = result.events.filter(event => event.side === 'buy');
  assert.equal(buys.length, 2);
  assert.equal(buys[1].time, '091800');
});

function minuteBar(index, price) {
  const minute = 9 * 60 + index;
  const time = String(Math.floor(minute / 60)).padStart(2, '0')
    + String(minute % 60).padStart(2, '0') + '00';
  return [time, price, price, price, price, 10];
}

function syntheticSessions(pricesByDay) {
  const sessions = pricesByDay.map((prices, index) => [
    '2026-09-' + String(index + 1).padStart(2, '0'),
    prices.map((price, minute) => minuteBar(minute, price)),
  ]);
  return {version: 1, ticker: '010060', validationStart: sessions.at(-1)[0], sessions};
}

const swingPolicy = strategy => ({
  ...policy, strategies: [strategy], maxHoldDays: 3, stop: 90, take: 90,
});

test('Donchian excludes current highs and executes entry and channel exit at the following open', () => {
  const warm = Array(300).fill(100);
  const prices = [...Array(14).fill(100), 105, ...Array(14).fill(106), 90, 89];
  const source = syntheticSessions([warm, prices]);
  const {validation} = prepareReplay(source);
  const result = replay(validation, swingPolicy('donchianBreakout'), 10_000);
  assert.deepEqual(result.events.map(event => [event.time, event.price, event.reason]), [
    ['091500', 106, 'POLICY_SIGNAL'], ['093000', 89, 'DONCHIAN_LOW_EXIT'],
  ]);
  // Missing one observed minute makes the opening 15-minute candle ineligible.
  source.sessions[1][1].splice(4, 1);
  assert.equal(replay(prepareReplay(source).validation, swingPolicy('donchianBreakout'), 10_000).signals, 0);
});

test('Connors warms up across the split, then buys an oversold pullback and sells the SMA5 recovery', () => {
  const warm = Array.from({length: 10}, (_, day) =>
    Array.from({length: 300}, (_, minute) => 500 + day * 20 + Math.floor(minute / 15)));
  const prices = [695, 690, 685, 680, 700].flatMap(price => Array(15).fill(price));
  prices.push(703);
  const {validation} = prepareReplay(syntheticSessions([...warm, prices]));
  const result = replay(validation, swingPolicy('connorsRsi2'), 100_000);
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0].reason, 'CONNORS_SMA5_EXIT');
  assert.equal(result.trades[0].sell, 703);
  const cold = prepareReplay(syntheticSessions([warm[0], prices])).validation;
  assert.equal(replay(cold, swingPolicy('connorsRsi2'), 100_000).signals, 0);
});

test('NR7 enters on the next open and keeps the setup-session floor for overnight exits', () => {
  const warm = Array.from({length: 7}, (_, day) => {
    const prices = Array(380).fill(100);
    prices[15] = day === 6 ? 101 : 105;
    prices[20] = day === 6 ? 99 : 95;
    return prices;
  });
  const source = syntheticSessions([...warm, [100, 103, 104], [98, 97]]);
  source.validationStart = source.sessions[7][0];
  const result = replay(prepareReplay(source).validation, swingPolicy('crabelNr7'), 10_000);
  assert.deepEqual(result.events.map(event => [event.time, event.price, event.reason]), [
    ['090200', 104, 'POLICY_SIGNAL'], ['090100', 97, 'NR7_LOW_EXIT'],
  ]);
  source.sessions[0][1].pop();
  assert.equal(replay(prepareReplay(source).validation, swingPolicy('crabelNr7'), 10_000).signals, 0);
});

test('turning every entry strategy off keeps the account in cash', () => {
  const data = prepareReplay(file());
  const result = replay(data.search, {...policy, strategies: []}, 1_000_000);
  assert.equal(result.trades.length, 0);
  assert.equal(result.events.length, 0);
  assert.equal(result.signals, 0);
  assert.equal(result.cash, 1_000_000);
  assert.equal(result.shares, 0);
});

test('intrabar drawdown stops at the stop-gap fill before later prices in the bar', () => {
  const gapBars = dayBars.map(bar => [...bar]);
  gapBars[17] = ['091700', 75, 150, 50, 70, 10];
  const data = prepareReplay(file(gapBars));
  const result = replay(data.search, {
    ...BASELINE, hold: 390, stop: 20, take: 20, fee: 0, tax: 0, slip: 0,
  }, 10_000);
  assert.equal(result.trades[0].reason, 'STOP_GAP');
  assert.ok(result.drawdown > 20 && result.drawdown < 30);
});

test('reject malformed, unordered or unsplit inputs', () => {
  assert.throws(() => prepareReplay(file([...dayBars, dayBars[0]])), /시각/);
  assert.throws(() => prepareReplay({...file(), validationStart: '2026-11-01'}), /양쪽/);
  assert.throws(() => replay(prepareReplay(file()).search, {...policy, hold: 1.5}), /최대 보유/);
});

test('ingest once, require team login, and replay the stored dataset', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'prism-minute-'));
  t.after(() => rm(folder, {recursive: true, force: true}));
  const path = join(folder, 'data.json');
  const source = {...file(), ticker: '010120'};
  await writeFile(path, JSON.stringify(source));
  const url = 'https://example.supabase.co';
  const key = 'sb_secret_fixture';
  t.mock.method(globalThis, 'fetch', async (endpoint, options) => {
    assert.equal(endpoint.origin + endpoint.pathname, url + '/rest/v1/prism_minute_datasets');
    assert.equal(options.headers.apikey, key);
    assert.equal(options.headers.Authorization, undefined);
    if (options.method === 'POST') {
      assert.equal(endpoint.searchParams.get('on_conflict'), 'id');
      assert.equal(options.headers.Prefer, 'resolution=ignore-duplicates,return=minimal');
      const row = JSON.parse(options.body);
      if (!rows.has(row.id)) rows.set(row.id, {...row, created_at: '2026-12-08T00:00:00.000Z'});
      return new Response(null, {status: 201});
    }
    const snapshots = [...rows.values()].filter(row => 'eq.' + row.ticker === endpoint.searchParams.get('ticker'));
    if (endpoint.searchParams.get('select').includes('start:')) {
      return Response.json(snapshots.map(({id, dataset, created_at}) =>
        ({id, created_at, start: dataset.sessions[0][0], end: dataset.sessions.at(-1)[0]})));
    }
    assert.equal(endpoint.searchParams.get('limit'), '1');
    return Response.json(snapshots.filter(({id}) => 'eq.' + id === endpoint.searchParams.get('id')));
  });
  const rows = new Map();
  globalThis.Netlify = {env: new Map([['SUPABASE_URL', url], ['SUPABASE_SECRET_KEY', key]])};
  t.after(() => Reflect.deleteProperty(globalThis, 'Netlify'));
  const request = new Request('https://dashboard.test/.netlify/functions/minute-dataset?ticker=010120');
  assert.equal((await minuteDataset(request, {})).status, 401);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await minuteDataset(request, {user: {id: 'team-user'}})).status, 404);

  const stored = await upload(path, url, key);
  assert.deepEqual(await upload(path, url, key), stored);
  assert.equal(rows.size, 1);
  assert.equal(stored.bars, 44);
  const response = await minuteDataset(request, {user: {id: 'team-user'}});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(response.headers.get('X-Dataset-Id'), stored.id);
  assert.equal(response.headers.get('X-Dataset-Updated-At'), '2026-12-08T00:00:00.000Z');
  const data = await response.json();
  assert.deepEqual(data, source);
  assert.deepEqual(replay(prepareReplay(data).search, policy, 1_000_000), replay(prepareReplay(file()).search, policy, 1_000_000));
  assert.deepEqual(replay(prepareReplay(data).validation, policy, 1_000_000), replay(prepareReplay(file()).validation, policy, 1_000_000));
  const status = await (await minuteDataset(new Request(request.url + '&status=1'), {user: {id: 'team-user'}})).json();
  assert.deepEqual(status, {datasetId: stored.id, datasetUpdatedAt: '2026-12-08T00:00:00.000Z',
    start: source.sessions[0][0], end: source.sessions.at(-1)[0]});
});

test('save the selected date range and immutable policy, then reload account-private history', async t => {
  const {default: simulationRuns} = await import('../netlify/functions/simulation-runs.mjs');
  const endpoint = 'https://dashboard.test/.netlify/functions/simulation-runs';
  const owner = {user: {id: 'owner'}};
  const other = {user: {id: 'other'}};
  const id = 'f684230d-5662-4743-bb77-204b8e6e4001';
  const datasetId = 'a'.repeat(64);
  const source = file();
  const runs = new Map();
  let hasSource = true;
  globalThis.Netlify = {env: new Map([['SUPABASE_URL', 'https://example.supabase.co'], ['SUPABASE_SECRET_KEY', 'sb_secret_fixture']])};
  t.after(() => Reflect.deleteProperty(globalThis, 'Netlify'));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.pathname.endsWith('/prism_minute_datasets')) {
      assert.equal(url.searchParams.get('id'), 'eq.' + datasetId);
      return Response.json(hasSource ? [{dataset: source}] : []);
    }
    assert.ok(url.pathname.endsWith('/prism_simulation_runs'));
    if (options.method === 'POST') {
      const row = JSON.parse(options.body);
      assert.equal(row.owner_id, 'owner');
      if (runs.has(row.id)) return Response.json([]);
      const saved = {...row, created_at: '2026-12-01T08:40:00.000001+00:00'};
      runs.set(row.id, saved);
      return Response.json([{id: row.id, created_at: saved.created_at, summary: row.summary}]);
    }
    const rows = [...runs.values()].filter(row => url.searchParams.get('owner_id') === 'eq.' + row.owner_id
      && (!url.searchParams.has('id') || url.searchParams.get('id') === 'eq.' + row.id));
    if (options.method === 'PATCH') {
      assert.deepEqual(Object.keys(JSON.parse(options.body)), ['favorite_at']);
      const [row] = rows;
      if (!row) return Response.json([]);
      Object.assign(row, JSON.parse(options.body));
      return Response.json([row]);
    }
    return Response.json(url.searchParams.get('favorite_at') === 'not.is.null'
      ? rows.filter(row => Boolean(row.favorite_at)) : rows);
  });
  const customPolicy = {...policy, firstEntryKrw: 500, maxAddShares: 3, maxPositionShares: 12};
  const input = {id, ticker: source.ticker, datasetId, policy: customPolicy, scope: 'all', start: '2026-11-05', end: '2026-11-05', initialCapital: 1_000_000};
  const post = values => new Request(endpoint, {method: 'POST', body: JSON.stringify({...input, ...values})});
  assert.equal((await simulationRuns(post(), {})).status, 401);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await simulationRuns(post({scope: 'validation'}), owner)).status, 400);
  assert.equal(runs.size, 0);

  const saved = await simulationRuns(post(), owner);
  assert.equal(saved.status, 201);
  assert.equal((await saved.json()).summary.start, input.start);
  assert.equal((await simulationRuns(post(), owner)).status, 200);
  assert.equal(runs.size, 1);
  const list = await simulationRuns(new Request(endpoint), owner);
  assert.equal((await list.json()).items.length, 1);
  const detailRequest = new Request(endpoint + '?id=' + id);
  assert.equal((await simulationRuns(detailRequest, other)).status, 404);
  const detail = await simulationRuns(detailRequest, owner);
  const {result, summary} = await detail.json();
  assert.equal(summary.end, input.end);
  assert.deepEqual(result.policy, customPolicy);
  assert.deepEqual(result.trades, replay(prepareReplay(source).search, customPolicy, 1_000_000).trades);
  assert.deepEqual(result.events, replay(prepareReplay(source).search, customPolicy, 1_000_000).events);
  assert.deepEqual(result.series.map(([date]) => date), [input.start]);
  assert.deepEqual(result.series[0][1][15].slice(0, 2), ['091500', 97]);

  const archived = runs.get(id);
  archived.result = {...archived.result, series: [], historySource: {kind: 'archive'}};
  const restored = await (await simulationRuns(detailRequest, owner)).json();
  assert.deepEqual(restored.result.series, result.series);
  assert.deepEqual(restored.result.events, result.events);
  assert.equal((await simulationRuns(detailRequest, other)).status, 404);

  hasSource = false;
  const unavailable = await (await simulationRuns(detailRequest, owner)).json();
  assert.deepEqual(unavailable.result.series, []);
  assert.deepEqual(unavailable.result.events, result.events);

  const changeFavorite = (user, favorite) => simulationRuns(new Request(detailRequest.url, {
    method: 'PATCH', body: JSON.stringify({favorite}),
  }), user);
  const listFavorites = user => simulationRuns(new Request(endpoint + '?favorites=1'), user);
  assert.equal((await changeFavorite({}, true)).status, 401);
  assert.equal((await changeFavorite(other, true)).status, 404);
  assert.equal((await changeFavorite(owner, 'true')).status, 400);
  assert.equal((await (await listFavorites(owner)).json()).items.length, 0);

  const favorite = await (await changeFavorite(owner, true)).json();
  assert.ok(favorite.favorite_at);
  assert.equal((await (await listFavorites(owner)).json()).items[0].id, id);
  assert.equal((await (await listFavorites(other)).json()).items.length, 0);
  assert.ok((await (await changeFavorite(owner, true)).json()).favorite_at);
  assert.equal(runs.size, 1);
  assert.equal((await (await changeFavorite(owner, false)).json()).favorite_at, null);
  assert.equal((await (await listFavorites(owner)).json()).items.length, 0);
  assert.equal((await (await simulationRuns(new Request(endpoint), owner)).json()).items.length, 1);
});

test('capital weights fund each next-open batch, including an optional seventh stage', () => {
  const prices = [...Array(11).fill(100), 97, 97.2, 97.2, 96,96,95,95,94,94,93,93,92,92,91,91,91];
  const raw = prices.map((x,i)=>['09'+String(i).padStart(2,'0')+'00',x,x,x,x,10]);
  const data = prepareReplay(file(raw)).search;
  const p = {entryMode:'capitalLadder', fee:0,tax:0,slip:0,addStepPct:0.75};
  const first = replay(data,p,10_000_000);
  assert.deepEqual(first.stageCounts,[1,1,1,1,1,1,0]);
  const weights = [10,10,10,20,20,20,10];
  const custom = replay(data,{...p,weights},10_000_000);
  assert.deepEqual(custom.stageCounts,[1,1,1,1,1,1,1]);
  assert.deepEqual(custom.events.map((e,i)=>e.shares),
    custom.events.map((e,i)=>Math.floor(10_000_000*weights[i]/100/e.price)));
  assert.throws(()=>replay(data,{...p,weights:[10,10,10,20,20,30,10]},10_000_000),/100%/);
  assert.throws(()=>replay(data,{...p,targets:[2,1,3]},10_000_000),/오름차순/);
});

test('ladder protects the remaining average only after six fills and sells positive targets in thirds', () => {
  const prefix=[...Array(11).fill(100),97,97.2,97.2];
  const make=prices=>prepareReplay(file(prices.map((x,i)=>['09'+String(i).padStart(2,'0')+'00',x,x,x,x,10]))).search;
  const p={entryMode:'capitalLadder',fee:0,tax:0,slip:0};
  const before=replay(make([...prefix,88]),p,1e7);
  assert.equal(before.events.filter(e=>e.side==='sell').length,0);
  assert.ok(before.unrealizedPnl<0);
  const gains=replay(make([...prefix,99,101,103]),p,1e7);
  assert.deepEqual(gains.events.filter(e=>e.side==='sell').map(e=>e.reason),['분할익절 1차','분할익절 2차','분할익절 3차']);
  const gap=replay(make([...prefix,96,96,95,95,94,94,93,93,92,92,80]),p,1e7);
  assert.deepEqual([gap.trades[0].buyStages,gap.events.at(-1).reason,gap.events.at(-1).price,gap.shares],[6,'6차 후 손절',80,0]);
});

test('walk-forward selection ignores test bars until evaluation and never reads holdout bars', () => {
  const dates = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06'];
  const source = {...file(), sessions: dates.map(date => [date, dayBars])};
  const options = {trainSessions: 2, testSessions: 1, minimumTrades: 1};
  const candidates = [policy, {...policy, id: 'cash', strategies: []}];
  const first = walkForward(source, candidates, options);
  assert.equal(first.folds.length, 2);
  assert.equal(first.folds[0].selectedId, policy.id);
  const changedHoldout = {...source, sessions: [...source.sessions.slice(0, -1), [dates.at(-1), null]]};
  assert.deepEqual(walkForward(changedHoldout, candidates, options), first);
  const changedTest = {...source, sessions: source.sessions.map(([date, bars], index) =>
    [date, index === 2 ? bars.slice(0, 5) : bars])};
  const changed = walkForward(changedTest, candidates, options);
  assert.deepEqual(changed.folds[0].candidates, first.folds[0].candidates);
  assert.notDeepEqual(changed.folds[0].validation, first.folds[0].validation);
  assert.throws(() => walkForward({...source, validationStart: dates[3]}, candidates,
    {...options, holdoutStart: dates[4]}), /cannot be moved later/);
});

test('recorded entry veto is deterministic and rejects future and duplicate decisions', () => {
  const {search} = prepareReplay(file());
  const baseline = replay(search, policy, 1_000_000);
  assert.deepEqual(replay(search, policy, 1_000_000, recordedEntryDecisionProvider([])), baseline);
  const decision = {date: '2026-11-05', time: '091400', availableAt: '2026-11-05T091400',
    lane: 'standard', decision: 'VETO'};
  const run = () => replay(search, policy, 1_000_000, recordedEntryDecisionProvider([decision]));
  assert.deepEqual(run(), run());
  assert.equal(run().events.some(event => event.side === 'buy' && event.time === '091500'), false);
  assert.throws(() => recordedEntryDecisionProvider([decision, decision]), /duplicate/);
  assert.throws(() => recordedEntryDecisionProvider([{...decision, availableAt: '2026-11-05T091500'}]), /future/);
});

test('slippage stress retains the same input and charges configured execution costs', () => {
  const {search} = prepareReplay(file());
  const zeroCosts = {...policy};
  const stresses = slippageStress(search, zeroCosts, 1_000_000);
  assert.deepEqual(stresses.map(({slip}) => slip), [10, 20, 30, 50]);
  assert.ok(stresses.every(({metrics}, index) =>
    !index || metrics.netLiquidationValue < stresses[index - 1].metrics.netLiquidationValue));
  assert.equal(zeroCosts.slip, 0);
});

test('additional execution delay waits through a missing minute and leaves mandatory stops immediate', () => {
  const delayedBars = dayBars.filter(([time]) => time !== '091600');
  const {search} = prepareReplay(file(delayedBars));
  const options = {executionDelayMinutes: 1};
  const delayed = replay(search, policy, 1_000_000, undefined, options);
  assert.equal(delayed.events.find(event => event.side === 'buy').time, '091700');
  const protectedRun = replay(search, {...policy, stop: 0.1}, 1_000_000, undefined, options);
  assert.equal(protectedRun.events.find(event => event.side === 'sell').time, '092100');
  assert.equal(protectedRun.events.find(event => event.side === 'sell').reason, 'STOP_GAP');
});

test('campaign excursions exclude fill minutes and preserve missing observations', () => {
  const date = '2026-11-05';
  const bars = [
    {time: '090000', high: 200, low: 1},
    {time: '090100', high: 110, low: 95},
    {time: '090200', high: 200, low: 1},
  ];
  const buy = {side: 'buy', time: '090000', amount: 100, shares: 1, fee: 0, tax: 0, date, campaignId: '1'};
  const sell = {...buy, side: 'sell', time: '090200'};
  assert.deepEqual(campaignExcursions([{date, bars}], [buy, sell]), [{id: '1', mfePct: 10, maePct: -5}]);
  assert.deepEqual(campaignExcursions([{date, bars}], [buy, {...sell, time: '090100'}]),
    [{id: '1', mfePct: null, maePct: null}]);
});

test('feature snapshots ignore future sessions and match the PRISM ATR reference', () => {
  const source = file();
  const observations = [...minuteFeatureSnapshots(source)];
  const changed = {...source, sessions: [
    source.sessions[0], ['2026-11-06', dayBars.map(([time, open, high, low, close, volume]) =>
      [time, open * 2, high * 2, low * 2, close * 2, volume])],
  ]};
  assert.deepEqual([...minuteFeatureSnapshots(changed)].slice(0, dayBars.length), observations.slice(0, dayBars.length));
  assert.equal(observations[0].asOf, '2026-11-05T09:01:00+09:00');
  assert.equal(observations[0].atr14, null);
  assert.equal(observations[0].ema[5].value, null);
  assert.equal(observations[4].ema[5].value, 100);
  assert.equal(observations[0].netFlow, null);
  const python = [
    'import json, sys',
    'from prism_core.decision_snapshot import snapshot',
    'bars = [dict(zip(("date","open","high","low","close","volume"), row)) for row in json.load(sys.stdin)]',
    'print(json.dumps([snapshot(bars[:i])["atr14_pct"] for i in range(1, len(bars)+1)]))',
  ].join('\n');
  const expected = JSON.parse(execFileSync('python3', ['-c', python], {input: JSON.stringify(dayBars)}));
  assert.deepEqual(observations.slice(0, dayBars.length).map(({natr14Pct}) => natr14Pct), expected);
  const asOf = observations[0].asOf;
  const tooLate = new Map([[asOf, {availableAt: '2026-11-05T09:02:00+09:00', netFlow: 500}]]);
  assert.equal(minuteFeatureSnapshots(source, {microstructure: tooLate}).next().value.netFlow, null);
});

test('adaptive risk sizes to a stated loss budget and retains the default replay', () => {
  const {search} = prepareReplay(file());
  const adaptiveRisk = {firstEntry: {mode: 'riskBudget'}, accountRiskPct: 1,
    emergencyDrawdownPct: 50, cooldownSessions: 1};
  const settings = {...policy, stop: 5};
  const adaptive = replay(search, settings, 10_000_000, undefined, {adaptiveRisk});
  const [entry] = adaptive.events;
  assert.ok(entry.amount <= 2_000_000);
  assert.ok(entry.amount > 1_999_800);
  assert.ok(replay(search, settings, 10_000_000).events[0].amount > entry.amount);
  assert.throws(() => replay(search, settings, 10_000_000, undefined, {
    adaptiveRisk: {...adaptiveRisk, accountRiskPct: 0},
  }), /explicit sizing/);
});

test('adaptive account stop exits a gap at the first available open and blocks further buys', () => {
  const bars = dayBars.map(row => row[0] === '091600' ? ['091600', 50, 50, 50, 50, 10] : row);
  const {search} = prepareReplay(file(bars));
  const adaptiveRisk = {firstEntry: {mode: 'capitalPct', capitalPct: 100}, accountRiskPct: 5,
    emergencyDrawdownPct: 2, trailingPct: 2, cooldownSessions: 0};
  const result = replay(search, {...policy, stop: 10}, 100_000, undefined, {adaptiveRisk});
  assert.deepEqual(result.events.map(({side, time, reason}) => [side, time, reason]), [
    ['buy', '091500', 'POLICY_SIGNAL'], ['sell', '091600', 'ACCOUNT_RISK_EXIT'],
  ]);
  assert.equal(result.events[1].price, 50);
});

test('entry shadow queue deduplicates rule and 15-minute requests and exposes completed data only', () => {
  const {search, validation} = prepareReplay(file());
  const cutoff = '2026-11-05T09:16:00+09:00';
  const snapshots = [...entryReviewSnapshots([...search, ...validation], policy, 1_000_000, cutoff)];
  assert.equal(snapshots.length, 1);
  const [snapshot] = snapshots;
  assert.deepEqual(snapshot.review_triggers, ['RULE_SIGNAL', 'FIFTEEN_MINUTE']);
  assert.equal(snapshot.as_of, '2026-11-05T09:15:00+09:00');
  assert.ok(snapshot.minute_bars.every(bar => bar.available_at <= snapshot.as_of));
  assert.equal(snapshot.five_minute_bars.length, 3);
  assert.equal(snapshot.daily_bars.length, 0);
  assert.deepEqual([...entryReviewSnapshots(search, policy, 1_000_000, snapshot.as_of)], snapshots);
});

test('position review gives mandatory stop priority and rejects increased risk', () => {
  const asOf = '2026-11-05T09:15:00+09:00';
  const state = {asOf, id: 'p1', shares: 10, buyStages: 6, maxStages: 7, mark: 100,
    protectiveStop: 95, availableAddShares: 2, canAdd: true};
  const intent = {asOf, validUntil: '2026-11-05T09:16:00+09:00', positionId: 'p1'};
  assert.deepEqual(reviewPositionIntent({...state, mark: 93}, {...intent, action: 'ADD', shares: 1}),
    {status: 'RULE_EXIT', reason: 'PROTECTIVE_STOP'});
  assert.equal(reviewPositionIntent(state, {...intent, action: 'TIGHTEN_STOP', stop: 93}).status, 'REJECTED');
  assert.deepEqual(reviewPositionIntent(state, {...intent, action: 'TIGHTEN_STOP', stop: 97}),
    {status: 'REVIEW', action: 'TIGHTEN_STOP', stop: 97});
  assert.equal(reviewPositionIntent(state, {...intent, action: 'ADD', shares: 3}).status, 'REJECTED');
  assert.equal(reviewPositionIntent({...state, buyStages: 7}, {...intent, action: 'ADD', shares: 1}).status,
    'REJECTED');
  assert.equal(reviewPositionIntent(state, {...intent, action: 'TAKE_PARTIAL', shares: 10}).status, 'REJECTED');
  assert.equal(reviewPositionIntent({...state, id: 'p2'}, {...intent, action: 'EXIT_EARLY'}).status, 'REJECTED');
});

test('V2 research reader keeps prior validation separate and rejects other result formats', () => {
  const study = {manifest: {version: 1, mode: 'walk-forward', result: 'research',
    commit: '1'.repeat(40), datasetSha256: '2'.repeat(64)},
  holdoutStart: '2026-11-06',
  folds: [{training: ['2026-10-01', '2026-10-30'], testing: ['2026-11-02', '2026-11-05'],
    selectedId: null, validation: null}]};
  assert.equal(readWalkForward(study), study);
  assert.throws(() => readWalkForward({...study, holdoutStart: '2026-11-05'}), /결과 파일/);
  const trace = {mode: 'shadow', status: 'TIMEOUT', request_id: '3'.repeat(64), model: 'gpt-6-luna', latency_ms: 25};
  assert.equal(readAgentTrace(trace), trace);
  assert.throws(() => readAgentTrace({...trace, mode: 'live'}), /관찰 결과/);
});

test('paper gate distinguishes losses, missing actual evidence, and eligible review', () => {
  const accepted = {validation: {independent: true, costsVerified: true, netPct: 1, profitFactor: 1.2,
    drawdownPct: 10, expectancyKrw: 10, netPctAt30Bps: 0.1},
  forward: {sessions: 20, reviewed: true}, repeats: [1, 1, 2, 0.5, 2], worstAllowedNetPct: 0,
  incidents: {futureData: 0, duplicateOrders: 0, riskViolations: 0, orderErrors: 0}};
  assert.equal(assessPaperReadiness(accepted).status, 'READY_FOR_REVIEW');
  const actual = assessPaperReadiness({
    ...accepted, validation: {...accepted.validation, netPctAt30Bps: -1}, forward: {},
  });
  assert.equal(actual.status, 'HOLD');
  assert.equal(actual.checks.positiveAt30BpsSlippage, 'FAIL');
  assert.equal(actual.checks.forwardPaperSessions, 'UNVERIFIED');
  assert.equal(assessPaperReadiness({}).status, 'HOLD');
});

test('ATR trailing exit uses completed bars and can only tighten the stop', () => {
  const {search} = prepareReplay(file());
  const adaptiveRisk = {firstEntry: {mode: 'riskBudget'}, accountRiskPct: 10,
    emergencyDrawdownPct: 50, trailingAtrMultiple: 2, cooldownSessions: 1};
  const settings = {...policy, stop: 10, hold: 390};
  const protectedRun = replay(search, settings, 100_000, undefined, {adaptiveRisk});
  const ordinary = replay(search, settings, 100_000);
  assert.equal(protectedRun.events[0].time, ordinary.events[0].time);
  assert.equal(protectedRun.events.at(-1).reason, 'STOP_GAP');
  assert.equal(ordinary.events.at(-1).reason, 'SESSION_END_EXIT');
  assert.throws(() => replay(search, settings, 100_000, undefined, {
    adaptiveRisk: {...adaptiveRisk, trailingPct: 2},
  }), /explicit sizing/);
});

test('profit search excludes subsequent prices from selection and preserves the baseline ledger', async () => {
  const {tuneOciLadder} = await import('../dashboard/swing/policy-lab/runtime/profit-study.mjs');
  const data = file();
  const first = tuneOciLadder(data);
  assert.equal(first.ranked.length, 1080);
  assert.equal(new Set(first.ranked.map(item => item.policy.id)).size, 1080);
  assert.equal(first.selected, null);
  const altered = structuredClone(data);
  altered.sessions[1][1] = dayBars.map(([time, o, h, l, c, v]) => [time, o*3, h*3, l*3, c*3, v]);
  assert.deepEqual(tuneOciLadder(altered).ranked, first.ranked);
  const {validation} = prepareReplay(data);
  const expected = replay(validation, {entryMode: 'capitalLadder', entryDip: 4, targets: [3, 6, 9], signalHoldDays: 3}, 10_000_000);
  assert.equal(first.baseline[0].netLiquidationValue, expected.netLiquidationValue);
  assert.equal(first.baseline[0].drawdown, expected.drawdown);
});

test('recorded entry ablation uses actual response availability at fill and rejects repeated records', async () => {
  const {compareEntryTraces} = await import('../dashboard/swing/policy-lab/runtime/entry-comparison.mjs');
  const cutoff = '2026-11-06T09:15:00+09:00';
  const trace = {mode: 'shadow', status: 'OBSERVED', request_id: 'b'.repeat(64), snapshot_as_of: cutoff,
    requested_at: cutoff, completed_at: '2026-11-06T09:15:20+09:00', opinion: {role: 'ENTRY', ticker: '010060',
      snapshot_id: '2026-11-06T091400', as_of: cutoff, decision: 'VETO', strategy_id: 'dipReversal'}};
  const late = compareEntryTraces(file(), policy, [trace]);
  assert.deepEqual(late.rules, late.recordedVetoes);
  assert.equal(late.coverage.late, 1);
  const delayed = compareEntryTraces(file(), policy, [trace], 1);
  assert.equal(delayed.coverage.vetoes, 1);
  assert.equal(delayed.rules.completed, 1);
  assert.equal(delayed.recordedVetoes.completed, 0);
  assert.throws(() => compareEntryTraces(file(), policy, [trace, trace]), /duplicate/i);
  assert.equal(reviewPositionIntent({shares: 2, mark: 90, protectiveStop: 95}, null).status, 'RULE_EXIT');
});

test('import external JSON and quoted CSV as private history, with idempotent retries', async t => {
  const {default: handler} = await import('../netlify/functions/simulation-runs.mjs');
  const endpoint = 'https://dashboard.test/.netlify/functions/simulation-runs';
  const owner = {user: {id: 'import-owner'}};
  const other = {user: {id: 'another-user'}};
  const runs = new Map();
  globalThis.Netlify = {env: new Map([['SUPABASE_URL', 'https://example.supabase.co'],
    ['SUPABASE_SECRET_KEY', 'sb_secret_fixture']])};
  t.after(() => Reflect.deleteProperty(globalThis, 'Netlify'));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(url.pathname.endsWith('/prism_simulation_runs'));
    if (options.method === 'POST') {
      const inserted = [];
      for (const row of JSON.parse(options.body)) {
        if (runs.has(row.id)) continue;
        runs.set(row.id, {...row, created_at: '2026-12-02T00:00:00Z'});
        inserted.push({id: row.id});
      }
      return Response.json(inserted);
    }
    const selected = [...runs.values()].filter(row => url.searchParams.get('owner_id') === 'eq.' + row.owner_id
      && (!url.searchParams.has('id') || url.searchParams.get('id') === 'eq.' + row.id));
    return Response.json(selected);
  });
  const post = (file, content, user = owner) => handler(new Request(endpoint + '?import=1', {method: 'POST',
    body: JSON.stringify({file, ticker: '010060', content, owner_id: 'untrusted'})}), user);
  const report = {ticker: '010060', startDate: '2026-12-02', lastInputDate: '2026-12-02',
    initialCapital: 10_000_000, runs: [10, 20].map(slip =>
      ({policy: {name: '진입', firstRetest: true, slip}, net: 0, trades: [], events: []}))};
  const raw = JSON.stringify(report);
  assert.equal((await post('result.json', raw, {})).status, 401);
  assert.equal((await post('result.json', JSON.stringify({...report, lastInputDate: '2026-12-32'}))).status, 400);
  assert.equal(fetch.mock.callCount(), 0);
  const first = await post('result.json', raw);
  assert.equal(first.status, 201);
  const saved = await first.json();
  assert.equal(saved.inserted, 2);
  const retry = await post('renamed.json', raw);
  assert.deepEqual(await retry.json(), {...saved, inserted: 0});
  const detail = new Request(endpoint + '?id=' + saved.id);
  assert.equal((await handler(detail, other)).status, 404);
  const {summary, result} = await (await handler(detail, owner)).json();
  assert.equal(summary.origin, '외부 가져오기');
  assert.equal(result.policy.entryMode, 'retest');
  assert.equal(result.historySource.count, 0);

  const csv = '\uFEFF전략,슬리피지(bp),매수일,매수 시각(KST),평균 매수가(원),최종 청산일,최종 청산 시각(KST),평균 매도가(원),총 매수 수량(주),비용 후 거래수익률(%),비용 후 실현손익(원)\r\n'
    + '"돌파, 첫 되돌림",20,2026-11-05,09:15,100,2026-11-05,09:16,101,2,1,2\r\n';
  const imported = await post('trades.csv', csv);
  const {id} = await imported.json();
  const ledger = await (await handler(new Request(endpoint + '?id=' + id), owner)).json();
  assert.equal(ledger.summary.name, '돌파, 첫 되돌림 · 20bp');
  assert.equal(ledger.result.trades[0].entry, '091500');
  assert.equal(ledger.result.trades[0].realizedPnl, 2);
  assert.equal(ledger.summary.net, null);
  assert.equal((await post('trades.csv', csv + 'broken\n')).status, 400);
  assert.equal((await (await handler(new Request(endpoint), owner)).json()).items.length, 3);
});

test('preserve summary counts and scenario metrics without inventing a trade ledger', async () => {
  const {importSimulationRuns} = await import('../tools/import_simulation_runs.mjs');
  const study = {version: 1, ticker: '010060', testing: ['2026-11-06', '2026-12-01'],
    baseline: [{slip: 20, delay: 0, completed: 12, liquidatedNet: 4.5}], candidate: null};
  const [run] = importSimulationRuns({file: 'study.json', content: JSON.stringify(study)}, 'test-owner');
  assert.equal(run.summary.count, 12);
  assert.equal(run.summary.net, 4.5);
  assert.deepEqual(run.result.trades, []);
  assert.deepEqual(run.result.events, []);
});

test('minute upload accepts today only when opted in and the regular session has closed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prism-current-session-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'data.json');
  const source = file();
  const last = source.sessions.at(-1);
  const original = last[1];
  const closed = [...original, ['151900', 100, 100, 100, 100, 100]];
  const day = last[0];
  const url = 'https://example.supabase.co';
  const before = new Date(day + 'T15:29:59+09:00');
  const after = new Date(day + 'T15:30:00+09:00');
  t.mock.method(globalThis, 'fetch', async () => new Response(null, {status: 201}));
  await writeFile(path, JSON.stringify(source));
  await assert.rejects(upload(path, url, 'fixture', {completedToday: true, now: after}), /completed continuous session/);
  last[1] = closed;
  await writeFile(path, JSON.stringify(source));
  await assert.rejects(upload(path, url, 'fixture', {now: after}), /unless completed-today/);
  await assert.rejects(upload(path, url, 'fixture', {completedToday: true, now: before}), /after the close/);
  assert.equal(fetch.mock.callCount(), 0);
  const stored = await upload(path, url, 'fixture', {completedToday: true, now: after});
  assert.equal(stored.sessions, 2);
  assert.equal(fetch.mock.callCount(), 1);
});

test('intraday snapshots use one stable ticker id and replace it as new minutes arrive', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prism-live-minute-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'data.json');
  const url = 'https://example.supabase.co';
  const writes = [];
  const rows = new Map();
  t.mock.method(globalThis, 'fetch', async (endpoint, options) => {
    assert.equal(endpoint.origin + endpoint.pathname, url + '/rest/v1/prism_minute_datasets');
    assert.equal(options.headers.Prefer, 'resolution=merge-duplicates,return=minimal');
    const row = JSON.parse(options.body);
    writes.push(row);
    rows.set(row.id, row);
    return new Response(null, {status: 201});
  });
  const makeSource = end => ({version: 1, ticker: '010060', validationStart: '2026-11-06', sessions: [
    ['2026-11-05', dayBars],
    ['2026-12-10', [['090000', 100, 100, 99, 100, 10], ['090100', 100, 101, 99, 100, 10],
      ...(end === '090500' ? [['090500', 100, 102, 99, 101, 10]] : [])]],
  ]});
  await writeFile(path, JSON.stringify(makeSource('090100')));
  const first = await upload(path, url, 'fixture', {allowPartialToday: true,
    now: new Date('2026-12-10T00:10:00.000Z')});
  await writeFile(path, JSON.stringify(makeSource('090500')));
  const second = await upload(path, url, 'fixture', {allowPartialToday: true,
    now: new Date('2026-12-10T00:16:00.000Z')});
  assert.equal(first.id, liveDatasetId('010060'));
  assert.equal(second.id, first.id);
  assert.equal(rows.size, 1);
  assert.equal(rows.get(first.id).dataset.sessions.at(-1)[1].at(-1)[0], '090500');
  assert.equal(writes.length, 2);
});

test('KIS refreshes reuse an encrypted cached access token instead of issuing one per run', async () => {
  const supabaseUrl = 'https://example.supabase.co';
  const appSecret = 'fixture-kis-app-secret';
  const token = 'fixture.access.token.20261210';
  let stored = null;
  let tokenRequests = 0;
  const fetcher = async (input, options = {}) => {
    const url = new URL(input);
    if (url.origin === supabaseUrl && url.pathname.endsWith('/prism_kis_access_token_cache')) {
      if (options.method === 'POST') {
        assert.equal(options.headers.Prefer, 'resolution=merge-duplicates,return=minimal');
        stored = JSON.parse(options.body);
        return new Response(null, {status: 201});
      }
      return Response.json(stored ? [stored] : []);
    }
    if (url.toString() === 'https://openapi.koreainvestment.com:9443/oauth2/tokenP') {
      tokenRequests++;
      assert.deepEqual(JSON.parse(options.body), {grant_type: 'client_credentials',
        appkey: 'fixture-kis-app-key', appsecret: appSecret});
      return Response.json({access_token: token});
    }
    throw new Error('Unexpected token-cache request.');
  };
  const first = await cacheOrIssueKisAccessToken({supabaseUrl, serviceKey: 'fixture-service-key',
    appKey: 'fixture-kis-app-key', appSecret, fetcher, now: () => Date.parse('2026-12-10T00:00:00.000Z')});
  assert.deepEqual(first, {token, source: 'issued'});
  assert.ok(stored.ciphertext && stored.salt && stored.nonce && stored.auth_tag);
  assert.equal(stored.ciphertext.includes(token), false);
  const second = await cacheOrIssueKisAccessToken({supabaseUrl, serviceKey: 'fixture-service-key',
    appKey: 'fixture-kis-app-key', appSecret, fetcher, now: () => Date.parse('2026-12-10T00:05:00.000Z')});
  assert.deepEqual(second, {token, source: 'cache'});
  assert.equal(tokenRequests, 1);
});
