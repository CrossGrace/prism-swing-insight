import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {BASELINE, prepareReplay, replay} from '../dashboard/swing/policy-lab/replay.mjs';
import {ratioLabel} from '../dashboard/swing/policy-lab/formatters.mjs';
import minuteDataset from '../netlify/functions/minute-dataset.mjs';
import {upload} from '../tools/upload_minute_dataset.mjs';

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
      if (!rows.has(row.id)) rows.set(row.id, row);
      return new Response(null, {status: 201});
    }
    assert.equal(endpoint.searchParams.get('limit'), '1');
    assert.equal(endpoint.searchParams.get('order'), 'created_at.desc,id.desc');
    return Response.json([...rows.values()].filter(row => 'eq.' + row.ticker === endpoint.searchParams.get('ticker')));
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
  const data = await response.json();
  assert.deepEqual(data, source);
  assert.deepEqual(replay(prepareReplay(data).search, policy, 1_000_000), replay(prepareReplay(file()).search, policy, 1_000_000));
  assert.deepEqual(replay(prepareReplay(data).validation, policy, 1_000_000), replay(prepareReplay(file()).validation, policy, 1_000_000));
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
  globalThis.Netlify = {env: new Map([['SUPABASE_URL', 'https://example.supabase.co'], ['SUPABASE_SECRET_KEY', 'sb_secret_fixture']])};
  t.after(() => Reflect.deleteProperty(globalThis, 'Netlify'));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.pathname.endsWith('/prism_minute_datasets')) {
      assert.equal(url.searchParams.get('id'), 'eq.' + datasetId);
      return Response.json([{dataset: source}]);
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
    return Response.json(rows);
  });
  const input = {id, ticker: source.ticker, datasetId, policy, scope: 'all', start: '2026-11-05', end: '2026-11-05', initialCapital: 1_000_000};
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
  assert.deepEqual(result.policy, policy);
  assert.deepEqual(result.trades, replay(prepareReplay(source).search, policy, 1_000_000).trades);
  assert.deepEqual(result.events, replay(prepareReplay(source).search, policy, 1_000_000).events);
  assert.deepEqual(result.series.map(([date]) => date), [input.start]);
  assert.deepEqual(result.series[0][1][15].slice(0, 2), ['091500', 97]);
});
