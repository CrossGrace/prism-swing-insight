import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BASELINE, prepareReplay, replay} from '../dashboard/swing/policy-lab/replay.mjs';
import {summarize, walkForward} from '../dashboard/swing/policy-lab/runtime/study.mjs';

const date = '2026-09-15';
const prices = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 90, 91, 91, 90, 90, 90, 91, 90];
const bars = prices.map((price, index) => [`09${String(index).padStart(2, '0')}00`,
  price, price, price, price, 100]);
const ladder = {...BASELINE, id: 'ladder', entryMode: 'capitalLadder', fee: 0, tax: 0, slip: 0,
  entryDip: 2, addStepPct: 1, targets: [12, 20, 25]};

test('ladder buy uses first observed open after the delay and rejects prices above its ceiling', () => {
  const rows = bars.filter(([time]) => time !== '091300');
  const source = {version: 1, ticker: '010060', validationStart: '2026-09-16',
    sessions: [[date, rows], ['2026-09-16', bars]]};
  const {search} = prepareReplay(source);
  const normal = replay(search, ladder, 1_000_000);
  assert.equal(normal.events[0].time, '091200');
  const options = {executionDelayMinutes: 1};
  const delayed = replay(search, ladder, 1_000_000, undefined, options);
  assert.equal(delayed.events[0].time, '091400');
  const bumped = rows.map(bar => bar[0] === '091400' ? [bar[0], 95, 95, 95, 95, 100] : bar);
  const expensive = prepareReplay({...source, sessions: [[date, bumped], source.sessions[1]]});
  assert.ok(replay(expensive.search, ladder, 1_000_000, undefined, options).events
    .every(event => event.time > '091400'));
});

test('walk-forward stress excludes the holdout, changes test tape only and has a clean comparison', () => {
  const dates = ['2026-09-11', '2026-09-14', date, '2026-09-16'];
  const tape = bars.map(row => row[0] === '091500' ? [row[0], 95, 95, 95, 95, 100] : row);
  const source = {version: 1, ticker: '010060', validationStart: dates[3],
    sessions: dates.map(day => [day, tape.map(row => [...row])])};
  const policy = {...ladder, targets: [1, 2, 3]};
  const settings = {trainSessions: 2, testSessions: 1, minimumTrades: 1};
  const clean = walkForward(source, [policy], settings);
  const halt = {date, from: '091500', through: '091600'};
  const stressed = walkForward(source, [policy], {...settings, executionStress: {delays: [0, 2], halts: [halt]}});
  const [fold] = stressed.folds;
  assert.equal(fold.selectedId, policy.id);
  assert.deepEqual(fold.candidates, clean.folds[0].candidates);
  assert.deepEqual(fold.validation, clean.folds[0].validation);
  assert.equal(fold.executionStress.halts.length, 1);
  assert.notDeepEqual(fold.executionStress.halts[0].metrics, fold.executionStress.delays[0].metrics);
  assert.throws(() => walkForward(source, [policy], {...settings, executionStress: {
    halts: [{...halt, date: dates[3]}],
  }}), /locked holdout/);
});

test('profit factor uses currency from fully closed campaigns, including partial fills', () => {
  const result = {trades: [{id: 'a', net: 10}, {id: 'b', net: -5}], events: [
    {campaignId: 'a', side: 'sell', realizedPnl: 70},
    {campaignId: 'a', side: 'sell', realizedPnl: 30},
    {campaignId: 'b', side: 'sell', realizedPnl: -250},
    {campaignId: 'still-open', side: 'sell', realizedPnl: 50},
  ]};
  assert.equal(summarize(result).profitFactor, 0.4);
});
