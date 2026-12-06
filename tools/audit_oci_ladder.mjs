import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {prepareLadder, runLadder} from '../dashboard/swing/policy-lab/capital-ladder.mjs';
import {prepareReplay, replay, validatePolicy} from '../dashboard/swing/policy-lab/replay.mjs';
import {summarize} from '../dashboard/swing/policy-lab/runtime/study.mjs';
import {tuneOciLadder} from '../dashboard/swing/policy-lab/runtime/profit-study.mjs';
import {BENCHMARK_CAPITAL as capital, M11} from '../dashboard/swing/policy-lab/runtime/v3-terms.mjs';
import {OCI_STUDY_DATASET} from '../dashboard/swing/policy-lab/v3-runs.mjs';

const {version, ticker, validationStart, sessions} = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const source = {version, ticker, validationStart, sessions};
assert.equal(createHash('sha256').update(JSON.stringify(source)).digest('hex'), OCI_STUDY_DATASET);
const {search, validation} = prepareReplay(source);
const all = [...search, ...validation];
const tape = prepareLadder(all);
const study = tuneOciLadder(source);
const eligible = study.ranked.filter(row => row.eligible);
// The maximum over the already seen full period is explicitly a hindsight diagnostic.
const hindsight = eligible.map(({policy}) => ({policy, net: runLadder(
  policy.entryMode === 'restingLadder' ? all : tape, policy, capital).liquidatedNet}))
  .sort((a, b) => b.net - a.net);
const samples = [
  ['train', '전반 선정 · 눌림 반등', study.selected],
  ['resting', '전반 선정 · 일일 지정가', eligible.find(row => row.policy.entryMode === 'restingLadder').policy],
  ['target', '사후 최고 · 전체 구간에서 선정', hindsight[0].policy],
  ['baseline', 'M11 기준 · 눌림 반등', validatePolicy(M11)],
];

function audit(days, policy, run) {
  const dayByDate = new Map(days.map((day, i) => [day.date, i]));
  const slip = policy.slip / 10000;
  const near = (a, b, tolerance = 0.011) => assert.ok(Math.abs(a - b) <= tolerance, a + ' != ' + b);
  let cash = capital, shares = 0, avg = 0, stage = 0, lastBuy = 0, entryDay, exitStage = 0;

  const filled = (run.orders ?? []).filter(order => order.status === 'FILLED');
  let buys = 0;
  for (const event of run.events) {
    const dayIndex = dayByDate.get(event.date);
    const bars = days[dayIndex].bars;
    const i = bars.findIndex(bar => bar.time === event.time);
    assert.ok(i >= 0);
    const bar = bars[i], prev = bars[i - 1];
    assert.ok(Number.isInteger(event.shares) && event.shares > 0);
    const gross = event.amount;
    near(event.fee, gross * policy.fee / 10000);
    if (event.side === 'buy') {
      if (!shares) { entryDay = dayIndex; stage = 0; exitStage = 0; }
      if (policy.entryMode === 'restingLadder') {
        const order = filled[buys];
        assert.equal(order.date + order.fillTime, event.date + event.time);
        assert.equal(order.stage, stage + 1);
        assert.ok(bar.minute >= order.activeMinute && bar.low <= order.limit);
        near(event.price, Math.min(order.limit, bar.open * (1 + slip)));
      } else {
        assert.ok(prev && bar.minute === prev.minute + 1);
        if (!stage) {
          const prior = bars.slice(Math.max(0, i - 16), i - 1).filter(b => prev.minute - b.minute <= 15);
          const high = Math.max(...prior.map(b => b.high));
          const low = Math.min(prev.low, ...prior.map(b => b.low));
          assert.ok(prior.length >= 10 && prev.close <= (high + low) / 2
            && (1 - prev.close / high) * 100 >= policy.entryDip && prev.close > prior.at(-1).close);
          assert.ok(event.price <= prev.close * 1.005 + 0.01);
        } else {
          const limit = lastBuy * (1 - policy.addStepPct / 100);
          assert.ok(prev.close <= limit + 0.01 && event.price <= limit + 0.01);
          if (policy.addMode === 'up') assert.ok(prev.close > bars[i - 2].close);
        }
        near(event.price, bar.open * (1 + slip));
      }
      near(event.tax, 0);
      buys++; stage++;
      assert.equal(event.reason, '분할매수 ' + stage + '차');
      avg = (avg * shares + gross) / (shares + event.shares);
      lastBuy = event.price;
      shares += event.shares;
      cash -= gross + event.fee;
    } else {
      assert.equal(event.side, 'sell');
      assert.ok(event.shares <= shares);
      near(event.tax, gross * policy.tax / 10000);
      let ref;
      if (event.reason.startsWith('분할익절')) {
        ref = avg * (1 + policy.targets[exitStage] / 100);
        assert.ok(bar.high + 0.01 >= ref);
        assert.equal(event.shares, Math.ceil(shares / (3 - exitStage)));
        assert.equal(event.reason, '분할익절 ' + (++exitStage) + '차');
      } else if (event.reason === '6차 후 손절') {
        assert.ok(stage >= 6 && bar.low <= avg * (1 - policy.stop / 100) + 0.01);
        ref = Math.min(bar.open, avg * (1 - policy.stop / 100));
        assert.equal(event.shares, shares);
      } else {
        assert.equal(event.reason, 'TIME_EXIT');
        assert.ok(days[dayIndex].complete && dayIndex - entryDay + 1 >= 3 && i === bars.length - 1);
        ref = bar.close;
        assert.equal(event.shares, shares);
      }
      near(event.price, ref * (1 - slip), 0.025);
      shares -= event.shares;
      cash += gross - event.fee - event.tax;
    }
    near(cash, event.cash, 0.015 * Number(event.id));
    assert.equal(shares, event.sharesHeld);
    assert.ok(cash >= 0 && shares >= 0);

  }
  if (run.orders) assert.equal(buys, filled.length);
  near(cash + shares * days.at(-1).bars.at(-1).close * (1 - slip) * (1 - (policy.fee + policy.tax) / 10000),
    run.netLiquidationValue, 0.015 * (run.events.length + 1));

}

const runs = [];
const recordedAt = new Date().toISOString();
for (const [key, label, policy] of samples) {
  for (const [scope, days] of [['all', all], ['validation', validation]]) {
    const result = replay(days, policy, capital);
    audit(days, policy, result);
    const {events, trades, orders, dailyEquity, ...metrics} = result;
    const stress = [[30, 0], [50, 0], [20, 1]].map(([slip, delay]) =>
      ({slip, delay, net: replay(days, {...policy, slip}, capital, undefined, {executionDelayMinutes: delay}).liquidatedNet}));
    runs.push({key: key + '-' + scope, created_at: recordedAt,
      summary: {ticker, name: label, scope, start: days[0].date, end: days.at(-1).date, count: trades.length,
        net: metrics.liquidatedNet, origin: 'OCI 체결 검증 · Luna OFF'},
      result: {version: 2, policy, events, trades, orders, metrics: {...metrics, ...summarize(result)}, stress,
        historySource: {kind: 'audit', notes: label}, datasetId: OCI_STUDY_DATASET}});
  }
}
console.log(JSON.stringify({datasetId: OCI_STUDY_DATASET, tested: study.ranked.length, eligible: eligible.length,
  hindsightAboveTarget: hindsight.filter(row => row.net >= 30).length, runs}));
