import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BASELINE, prepareReplay, replay} from '../dashboard/swing/policy-lab/replay.mjs';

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
