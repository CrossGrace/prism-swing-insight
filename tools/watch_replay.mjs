// Independent price-only studies. Never import a paper account or submit an order.
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {researchReplay, pointBPolicy} from './point_b_agentic.mjs';
import {changes} from './pointb_compare.mjs';
import {plan, prepared, stats} from './pointb_session.mjs';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';

const R3 = {dip:10, gap:0.625, take:[7,9,11], hour:'pattern', weight:[15,15,15,15,20,20,0], strength:1};
const execution = 'krx-equities-v1';

export function morning(answer) {
  plan(answer, ['PRICE']);
  assert.deepEqual(answer.links, []);
  assert.deepEqual(answer.evidence_ids, ['PRICE']);
  return {status: answer.risk === 'HIGH' || answer.action === 'AVOID' ? 'WAIT' : 'ALLOW',
    entryDip: R3.dip * answer.entryFactor, spacing: R3.gap, weights: R3.weight, targets: R3.take};
}

export function compare({ticker, dataset, calendar, answers, signals, frozen}) {
  assert.match(ticker, /^[0-9]{6}$/);
  assert.equal(dataset.ticker, ticker);
  assert(!dataset.synthetic);
  const days = prepared(dataset, ticker);
  assert.deepEqual(calendar.map(row => row[0]), days.map(row => row.date));
  const dates = days.slice(1).map(row => row.date);
  assert.deepEqual(Object.keys(answers).sort(), dates);
  assert.deepEqual(Object.keys(signals).sort(), dates);
  const plans = new Map(), updates = new Map(), missingHours = [];
  for (const [i,d] of days.entries()) {
    const [day, open, last] = calendar[i];
    assert(d.complete && d.bars.at(-1).minute === last && d.bars[0].minute >= open);
    d.continuousLast = last;
    d.sessionStartMinute = open;
    if (i === 0) continue;
    assert(d.priorCompleteClose > 0);
    const op = morning(answers[day]);
    plans.set(day, op);
    const expected = [];
    for (let slot = open + 60; slot <= last; slot += 60) expected.push(slot);
    assert.deepEqual(signals[day].map(row => row.at), expected);
    for (const row of signals[day]) {
      if (row.status === 'MISSING') missingHours.push([day, row.at]);
      else {
        assert.equal(row.status, 'OK');
        assert.equal(d.bars.find(bar => bar.minute === row.at - 1)?.close, row.close);
      }
    }
    updates.set(day, op.status === 'ALLOW' ? changes(signals[day], R3.hour) : []);
  }
  function run(stress, corrected) {
    const options = corrected ? {execution} : {};
    const fixed = researchReplay(days, null, stress, corrected ? options : null);
    const candidate = researchReplay(days, plans, stress, {...options, changes:updates});
    return {metrics: {fixed:stats(days, fixed, stress), candidate:stats(days, candidate, stress)},
      fills: {fixed:fixed.events, candidate:candidate.events}};
  }
  if (frozen) {
    assert.equal(ticker, '010060');
    assert.deepEqual(frozen.c, R3);
    const legacy = run(false, false);
    assert.deepEqual(legacy.metrics.fixed, frozen.fixed);
    assert.deepEqual(legacy.metrics.candidate, frozen.candidate);
    assert.deepEqual(legacy.fills.candidate, frozen.fills);
  }
  const normal = run(false, true), stress = run(true, true);
  const p = pointBPolicy();
  return {execution, policy:R3, costs:{capital:POINT_A.initialCapital, feeBps:p.fee, sellTaxBps:p.tax,
    slipBps:p.slip, stressSlipBps:40}, normal:normal.metrics, stress:stress.metrics,
    missingHours, audit:{plans:Object.fromEntries(plans), amendments:Object.fromEntries(updates),
      fills:normal.fills, stressFills:stress.fills}};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(JSON.stringify(compare(JSON.parse(readFileSync(0, 'utf8')))));
}
