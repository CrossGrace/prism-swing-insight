import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { bars, codes } from './archive.mjs';
import { baseline, simulate, R4 } from './core.mjs';
import { parity } from './reference.mjs';
import { outcome, predict } from './patterns.mjs';
import { evaluate, uncertainty } from './study.mjs';

const bar = (minute, price = 100000) => ({
  minute,
  open: price,
  close: price,
  low: price,
  high: price,
  volume: 1000,
});
function day(i, dip = false) {
  const date = new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10);
  const bars = Array.from({ length: 64 }, (_, j) =>
    bar(j === 63 ? 919 : 540 + j, dip && j > 48 && j < 62 ? 88700 : 100000),
  );
  return { date, sessionStartMinute: 540, continuousLast: 919, priorCompleteClose: 100000, bars, missing: 0 };
}
test('sealed dates rejected before preparing SQL, including previously seen Samsung dates', () => {
  for (const k of codes) {
    for (const [from, to] of [
      ['2026-07-08', '2026-07-13'],
      ['2026-09-01', '2026-09-10'],
      ['2026-09-14', '2026-12-18'],
    ]) {
      assert.throws(() => bars(null, k, '1m', from, to), /SEALED/);
    }
  }
  assert.throws(() => bars(null, '005930', '1d', '2026-07-08', '2026-07-09'), /SEALED/);
  assert.throws(() => bars(null, '010060', '1m', '2026-07-10', '2026-07-10zzz'));
});
test('latest revision excludes earlier valid row and unrelated malformed rows stay unread', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE db1_bars(symbol,interval,start,available,confirmed,ohlcv,origin,basis)');
  const insert = db.prepare("INSERT INTO db1_bars VALUES ('010060','1m',?,?,?,?,'receipt','unadjusted')");
  insert.run('2026-07-10T00:00:00', 1, 1, JSON.stringify(bar(0)));
  insert.run('2026-07-10T00:00:00', 2, 0, null);
  insert.run('2026-07-10T00:01:00', 1, 1, JSON.stringify(bar(1)));
  insert.run('2026-07-13T00:00:00', 1, 1, 'invalid');
  assert.deepEqual(bars(db, '010060', '1m', '2026-07-10', '2026-07-10').get('2026-07-10'), [bar(541)]);
  db.close();
});
test('simultaneous barrier touch loses, no incomplete outcome or hindsight', () => {
  const tape = [day(0), day(1), day(2)];
  tape[0].bars[0].high = 115000;
  tape[0].bars[1].high = 110000;
  tape[0].bars[1].low = 93000;
  assert.equal(outcome(tape, 0, 541).kind, 'STOP');
  assert.equal(outcome(tape, 1, 541), null);
  tape[0].bars[1].low = 97000;
  assert.equal(outcome(tape, 0, 541).kind, 'TARGET');
  tape[2].missing = 1;
  assert.equal(outcome(tape, 0, 541), null);
});
test('month split purges crossing outcomes and deduplicates nearest days', () => {
  const query = { ticker: '010060', bucket: 7, features: [1], date: '2026-05-07' };
  const rows = Array.from({ length: 10 }, (_, i) => ({
    ...query,
    date: '2026-04-' + (i + 10),
    label: { through: '2026-04-21', kind: 'TARGET', net: 2 },
  }));
  const pred = predict(query, [
    ...rows,
    ...rows,
    { ...query, label: { through: '2026-05-01', kind: 'STOP', net: -500 } },
  ]);
  assert.equal(pred.n, 10);
  assert.equal(pred.expected, 2);
  assert.equal(pred.edge, true);
  assert.equal(predict(query, rows.slice(1)), null);
  assert.equal(uncertainty(rows, 'net', 'label'), null);
});
test('production parity, double cost, deployed cap and integer liquidity', () => {
  const tape = [day(1, true), day(2), day(3)];
  const plans = tape.map((d) => baseline(d, R4));
  const ref = parity(tape, plans);
  assert.ok(ref.fills > 0);
  assert.ok(simulate(tape, plans, { cost: 2 }).net < ref.net);
  assert.ok(simulate(tape, plans, { maxWeight: 0.1 }).trades[0].frac <= 0.1);
  assert.ok(simulate(tape, plans, { participation: 0.001 }).limited > 0);
});
test('development and forward run end to end, guard insufficient sample', () => {
  const sets = {},
    coverage = {};
  for (const k of codes) {
    const learn = Array.from({ length: 76 }, (_, i) => day(i, i % 3 === 0));
    const forward = [day(0, true), day(1), day(2)].map((d, i) => ({ ...d, date: '2026-12-2' + (3 + i) }));
    const daily = learn.map((d, i) => ({
      ...bar(540),
      low: i % 5 === 0 ? 87000 : 99900,
      date: '2025' + d.date.slice(4),
      priorCompleteClose: 100000,
    }));
    sets[k] = { learn, forward, daily };
    coverage[k] = { complete: true };
  }
  const study = evaluate({ sets, coverage }, 'development');
  for (const k of codes) {
    const r = study.symbols[k];
    assert.equal(r.from, sets[k].learn[61].date);
    assert.deepEqual(Object.keys(r.priceOnly), ['R4', 'S1']);
    assert.equal(r.priceOnly[k === '005930' ? 'S1' : 'R4'].net, r.results.price.net);
    assert.equal(r.rolling.months[0].selected, k === '005930' ? 'fixed7' : 'fixed10');
    assert.equal(r.rolling.months[0].trainDays, 0);
    assert.equal(r.longDaily.status, 'DAILY_PROXY_ONLY');
    assert.ok(r.signals.scored > 0);
    assert.equal(r.refs.randomTime.n, 200);
    assert.equal(r.refs.shuffledPattern.n, 200);
    assert.ok(r.results.price.reasons.includes('INSUFFICIENT_TRADES'));
    assert.ok(r.results.price.reasons.includes('SEALED_LOCKED'));
  }
  const next = evaluate({ sets, coverage }, 'forward');
  assert.equal(next.symbols['010060'].from, '2026-12-23');
  assert.equal(next.symbols['010060'].rolling, undefined);
  assert.equal(next.symbols['010060'].combined.price.status, 'HOLDOUT_LOCKED');
  coverage['005930'].complete = false;
  const partial = evaluate({ sets, coverage }, 'development');
  assert.equal(partial.status, 'CONTINUE_CAPTURE');
  assert.equal(partial.symbols['005930'].results, undefined);
  assert.ok(partial.symbols['010060'].results.price);
  assert.equal(partial.symbols['010060'].results.pattern, undefined);
  assert.equal(partial.symbols['005850'].signals.status, 'MISSING_PEER_HISTORY');
  for (const code of codes) coverage[code].complete = false;
  assert.equal(evaluate({ sets, coverage }, 'development').status, 'INPUT_UNAVAILABLE');
});
