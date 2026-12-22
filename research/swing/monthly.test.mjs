import test from 'node:test';
import assert from 'node:assert/strict';
import { bars, codes, ingest } from './archive.mjs';
import { R4, S1 } from './core.mjs';
import { selectPrior, rolling } from './study.mjs';
import { predict } from './patterns.mjs';

test('both attempted holdout reads fail before SQL or file access', () => {
  let queries = 0;
  const db = {
    prepare() {
      queries++;
      throw Error('unexpected SQL');
    },
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.throws(() => ingest('/never/read/holdout.sqlite', 'holdout'), /HOLDOUT_LOCKED/);
    for (const ticker of codes)
      for (const interval of ['1d', '1m']) {
        assert.throws(() => bars(db, ticker, interval, '2026-07-13', '2026-09-10'), /SEALED_OR_SEEN_RANGE/);
      }
  }
  assert.equal(queries, 0);
});

test('ten distinct mature dates are required, same-date duplicates and late outcomes do not count', () => {
  const query = { ticker: codes[0], bucket: 5, date: '2026-05-01', features: [1] };
  const prior = Array.from({ length: 10 }, (_, i) => ({
    ...query,
    date: '2026-04-' + (10 + i),
    label: { kind: 'TARGET', through: '2026-04-24', net: 2 },
  }));
  const nine = prior.slice(0, 9);
  assert.equal(
    predict(query, [
      ...nine,
      ...nine,
      { ...prior[9], label: { through: '2026-05-01', kind: 'TARGET', net: 500 } },
    ]),
    null,
  );
  assert.equal(predict(query, prior).n, 10);
});

test('ranking requires positive net, bounded drawdown, exits and strict superiority to both controls', () => {
  const r = (net, dd = 3, n = 2) => ({ net, dd, n });
  const fixed = { fixed6: r(1), fixed7: r(4), fixed8: r(2), fixed10: r(-2) };
  assert.equal(selectPrior({}, null, S1).selected, 'fixed7');
  assert.equal(
    selectPrior({ price: r(0), day3: r(10, 11), loss7: r(2, 0, 0) }, null, R4).selected,
    'fixed10',
  );
  assert.equal(selectPrior({ ...fixed, pattern: r(5) }, 5, R4).selected, 'fixed7');
  assert.equal(selectPrior({ pattern: r(4, 1), ...fixed }, 1, R4).selected, 'fixed7');
  assert.equal(selectPrior({ pattern: r(8), ...fixed }, 7, R4).selected, 'pattern');
  assert.equal(
    selectPrior({ ...fixed, volatility: r(4, 2, 4), day3: r(4, 2, 6) }, null, R4).selected,
    'day3',
  );
});

function day(date, close) {
  const b = (minute, price) => ({
    minute,
    open: price,
    high: price,
    low: price,
    close: price,
    volume: 10000,
  });
  return {
    date,
    priorCompleteClose: 100000,
    sessionStartMinute: 540,
    continuousLast: 919,
    missing: 0,
    bars: [b(540, 100000), b(601, 93000), b(919, close)],
  };
}
test('validation month prices, outcomes, and later signals cannot change its chosen policy', () => {
  const prior = ['2026-03-25', '2026-03-26', '2026-03-27', '2026-03-30', '2026-03-31'].map((d) =>
    day(d, 110000),
  );
  const testDays = ['2026-04-01', '2026-04-02', '2026-04-03'];
  const run = (close, edge) => {
    const days = [...prior, ...testDays.map((d) => day(d, close)), day('2026-05-04', close)];
    const features = days.map(() => ({ vol: 5, below: false }));
    const scores = days.map((d) => ({
      date: d.date,
      at: 600,
      close: 100000,
      edge: d.date.slice(0, 7) === '2026-03' || edge,
      label: { net: close },
    }));
    return rolling(days, R4, features, scores).months;
  };
  const a = run(110000, true),
    b = run(86000, false);
  assert.deepEqual(a[0], b[0]);
  assert.equal(a[0].trainThrough, null);
  assert.equal(a[1].trainThrough, '2026-03-31');
  assert.equal(a[1].trainDays, 5);
  assert.ok(Number.isFinite(a[1].shuffle95));
  const { result: good, double: costA, ...choiceA } = a[1];
  const { result: bad, double: costB, ...choiceB } = b[1];
  assert.deepEqual(choiceA, choiceB);
  assert.notEqual(good.net, bad.net);
  assert.notEqual(costA.net, costB.net);
  assert.equal(a[2].trainThrough, '2026-04-03');
});
