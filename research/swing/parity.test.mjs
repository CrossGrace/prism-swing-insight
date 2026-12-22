import test from 'node:test';
import assert from 'node:assert/strict';
import { baseline, R4, simulate } from './core.mjs';
import { compare, quoteReplay, sensitivity } from './parity.mjs';

function fixture(prices, volume = 1000) {
  const bars = prices.map((close, i) => ({
    minute: i === prices.length - 1 ? 919 : 540 + i,
    close, open: close, low: close, high: close, volume,
  }));
  const day = { date: '2026-01-05', priorCompleteClose: 100000, sessionStartMinute: 540, continuousLast: 919, bars };
  return [[day], [baseline(day, R4)]];
}

test('orders share displayed depth and cannot consume a duplicated final quote', () => {
  const args = fixture([100000, 88900], 3);
  const run = quoteReplay(...args);
  assert.equal(run.shares, 3);
  assert.equal(run.events.length, 1);
  assert.equal(run.events[0].amount, 3 * 89000);
  assert.equal(run.events[0].stage, 1);
  assert(quoteReplay(...args, { depth: false }).shares > run.shares);
});

test('a low alone cannot execute the synthetic ask and a non-grid print is unavailable', () => {
  const args = fixture([100000, 89950, 90000, 91000]);
  args[0][0].bars[1].low = 88000;
  assert.equal(quoteReplay(...args).events.length, 0);
  assert(simulate(...args, { trace: true }).events.length);
});

test('cancelling bids can match the target now, while confirmation arrives next observation', () => {
  const args = fixture([100000, 89800, 97400, 98000, 98000]);
  const run = quoteReplay(...args);
  const target = run.events.find(e => e.reason === 'TARGET');
  assert.equal(target.minute, 543);
  assert.equal(target.amount, target.qty * 97300);
  assert.equal(quoteReplay(...args, { wait: false }).events[1].minute, 542);
});

test('diagnostics preserve the base case and a mismatched fill cannot pass the comparison', () => {
  const args = fixture([100000, 89000, 92000]);
  const initial = simulate(...args, { trace: true });
  const steps = sensitivity(...args);
  assert.deepEqual(initial, simulate(...args, { trace: true }));
  assert.equal(steps[0].net, initial.net);
  const run = quoteReplay(...args);
  const d = run.curve[0];
  const observed = [{ ...d, pnl: { total: d.equity - 1e7 }, opening: {
    buys: run.opening[0].orders.map(([limit, qty]) => ({ limit, qty })),
  }, fills: run.events.map(e => ({ ...e, amount: e.amount + 1 })) }];
  assert.throws(() => compare(run, observed));
});
