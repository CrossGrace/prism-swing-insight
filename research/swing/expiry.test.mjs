import test from 'node:test';
import assert from 'node:assert/strict';
import { researchReplay } from '../../tools/point_b_agentic.mjs';
import { replayR4, replayS1 } from '../../tools/oci_r4.mjs';
import { baseline, R4, S1, simulate } from './core.mjs';
import { parity } from './reference.mjs';

function bar(minute, price = 94000, volume = 1000) {
  return { minute, open: price, high: price, low: price, close: price, volume };
}

function tape(last = 23, end = 919) {
  return [last - 2, last - 1, last].map((day, i) => ({
    date: '2026-12-' + day, sessionStartMinute: 540, continuousLast: end, priorCompleteClose: 100000,
    ids: ['PRICE'], signals: [],
    answer: { risk: 'LOW', action: 'ALLOW', entryFactor: 1, spacingFactor: 1,
      weights: [35, 25, 10, 10, 10, 10, 0], targetFactors: [1, 1, 1],
      rationale: 'ok', warning: 'risk', evidence_ids: ['PRICE'], links: [] },
    bars: [bar(540, i ? 94000 : 89800), bar(end - 10), bar(end - 9), bar(end - 8), bar(end)],
  }));
}

function check(days, expected) {
  for (const policy of [R4, S1]) {
    const plans = days.map(d => baseline(d, policy));
    const paper = policy === R4 ? replayR4(days, true) : replayS1('005930', days, true);
    const study = simulate(days, plans, { trace: true });
    const times = run => run.events.filter(e => e.reason === 'TIME').map(e => [e.date, e.minute]);
    const wanted = expected ? [[days.at(-1).date, expected]] : [];
    assert.deepEqual(times(paper), wanted);
    assert.deepEqual(times(study), wanted);
    assert.deepEqual(study.events, paper.events);
  }
}

test('expiry changes on the exit date, preserves prior sessions and respects delayed close', () => {
  check(tape(22), 919);
  check(tape(), 910);
  check(tape(23, 979), 970);
});

test('expiry waits for a liquid minute and works on an incomplete paper session', () => {
  const days = tape();
  days[2].bars[2].volume = 0;
  days[2].bars.length = 3;
  check(days, null);
  days[2].bars.push(bar(912));
  check(days, 912);
});

test('legacy reference and new research can use the same historical tape independently', () => {
  const days = tape(22);
  const plans = days.map(d => baseline(d, R4));
  const last = holdExit => simulate(days, plans, { trace: true, holdExit }).events.at(-1).minute;
  assert.equal(last('legacy'), 919);
  assert.equal(last('comparison'), 910);
  parity(days, plans, 'comparison');
  assert.equal(last('legacy'), 919);
});

test('resting additions and targets retain their priority relative to TIME', () => {
  const days = tape();
  const plans = days.map(d => baseline(d, R4));
  function fills(price) {
    days[2].bars[2] = bar(910, price);
    const paper = replayR4(days);
    const study = simulate(days, plans, { trace: true });
    assert.deepEqual(study.events, paper.events);
    return paper.events.slice(1).map(e => [e.reason ?? e.side, e.minute]);
  }
  assert.deepEqual(fills(89000), [['buy', 910], ['TIME', 911]]);
  assert.deepEqual(fills(97000), [['TARGET', 910], ['TIME', 910]]);
});

test('volume-limited exits use the remaining minutes without advancing the overnight trim', () => {
  const days = tape();
  const plans = days.map(d => baseline(d, R4));
  days[2].bars[2].volume = 100;
  const run = simulate(days, plans, { trace: true, participation: 0.01 });
  assert.deepEqual(run.events.filter(e => e.reason === 'TIME').map(e => e.minute), [910, 911]);
  assert.equal(run.shares, 0);
  const trim = simulate(days, plans, { trace: true, overnight: 0 });
  assert.deepEqual(trim.events.filter(e => e.reason).map(e => [e.reason, e.minute]), [['OVERNIGHT', 919]]);
});

test('paper replay without marked sizing also respects the supplied delayed close', () => {
  const days = tape(23, 979);
  const plans = new Map(days.map(d => [d.date, baseline(d, R4)]));
  days[2].bars.unshift(bar(919));
  const run = researchReplay(days, plans);
  assert.deepEqual(run.events.filter(e => e.reason === 'TIME').map(e => e.minute), [970]);
});
