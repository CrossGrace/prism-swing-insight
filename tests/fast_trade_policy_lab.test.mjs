import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {BASELINE, prepareReplay, replay} from '../dashboard/swing/policy-lab/replay.mjs';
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

test('split sessions, fill on next open, and prioritize minute hold at open', () => {
  const data = prepareReplay(file());
  assert.equal(data.search[0].date, '2026-11-05');
  assert.equal(data.validation[0].date, '2026-11-06');
  const [trade] = replay(data.search, policy).trades;
  assert.deepEqual([trade.entry, trade.buy, trade.exit, trade.sell, trade.reason],
    ['091500', 97, '092000', 103, 'MINUTE_TIME_EXIT']);
  assert.equal(replay(data.validation, {...policy, dip: 30}).trades.length, 0);
});

test('count net after costs and settle open trades before switching sessions', () => {
  const data = prepareReplay(file());
  const withCosts = replay(data.search, {...BASELINE, hold: 390, take: 20, stop: 20});
  const [trade] = withCosts.trades;
  assert.equal(trade.reason, 'SESSION_END_EXIT');
  assert.ok(Math.abs(trade.net - ((98 * 0.999 * 0.997) / (97 * 1.001 * 1.001) - 1) * 100) < 1e-10);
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
  assert.deepEqual(replay(prepareReplay(data).search, policy), replay(prepareReplay(file()).search, policy));
  assert.deepEqual(replay(prepareReplay(data).validation, policy), replay(prepareReplay(file()).validation, policy));
});
