import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {BASELINE, prepareReplay, replay, validatePolicy} from '../dashboard/swing/policy-lab/replay.mjs';
import {LADDER_DEFAULTS} from '../dashboard/swing/policy-lab/capital-ladder.mjs';
import {MIXED_PRESET} from '../dashboard/swing/policy-lab/sizing.mjs';

const sha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const datasetId = 'a3ec982832b865d4ac48355320530cdd41da38debbfa9f397964d31659c28ff2';
const initialCapital = 10_000_000;
const ladder = {
  ...LADDER_DEFAULTS, entryMode: 'capitalLadder',
};
const savedBreakoutTerms = {
  maxHoldDays: 2, hold: 390, maxExposurePct: 50, buyTranches: 7, sellTranches: 7,
  strategies: ['priorFiveDayBreakout'],
};
const configurations = [
  ['B01', 'RSI 반등', BASELINE],
  ['B02', '1분봉 돌파 하루 1회', {...savedBreakoutTerms, entryMode: 'breakout'}],
  ['B03', '5분봉 돌파 후 첫 되돌림', {...savedBreakoutTerms, entryMode: 'retest', slip: 20}],
  ['B04', '1분봉 돌파 및 5분봉 첫 되돌림 혼합',
    {...MIXED_PRESET, buyTranches: 3, maxAddShares: 5, addStepPct: 0.25}],
  ['B05', '자본 비중 분할매수', ladder],
  ['B06', '단순 보유', {fee: 10, tax: 20, slip: 20}],
  ['B07', '현금 보유', {strategies: []}],
];

function buyAndHold(sessions, policy) {
  const first = sessions[0].bars[0];
  const fill = first.open * (1 + policy.slip / 10_000);
  const fee = policy.fee / 10_000;
  const tax = policy.tax / 10_000;
  const slip = policy.slip / 10_000;
  const shares = Math.floor(initialCapital / (fill * (1 + fee)));
  const cash = initialCapital - shares * fill * (1 + fee);
  const events = [{date: sessions[0].date, time: first.time, side: 'buy', price: fill, shares, cash}];
  const dailyEquity = [];
  let peak = initialCapital;
  let drawdown = 0;
  for (const {date, bars} of sessions) {
    for (const bar of bars) {
      peak = Math.max(peak, cash + shares * bar.high);
      drawdown = Math.max(drawdown, (1 - (cash + shares * bar.low) / peak) * 100);
    }
    dailyEquity.push({date, cash, shares, equity: cash + shares * bars.at(-1).close});
  }
  const endingEquity = dailyEquity.at(-1).equity;
  const netLiquidationValue = cash + (endingEquity - cash) * (1 - slip) * (1 - fee - tax);
  return {
    events, trades: [], dailyEquity, cash, shares, endingEquity, netLiquidationValue,
    realizedPnl: 0, liquidatedNet: (netLiquidationValue / initialCapital - 1) * 100, drawdown,
  };
}

const [, , datasetPath, mode] = process.argv;
assert.ok(datasetPath && (mode === undefined || mode === '--print'),
  'Usage: node tools/check_swing_v2_baseline.mjs <minute-dataset.json> [--print]');
const {version, ticker, validationStart, sessions} = JSON.parse(readFileSync(datasetPath, 'utf8'));
const dataset = {version, ticker, validationStart, sessions};
assert.equal(sha256(dataset), datasetId, 'Wrong OCI dataset revision or validation boundary');
const {search, validation, barCount} = prepareReplay(dataset);
const windows = {all: [...search, ...validation], search, validation};
const baseline = {
  dataset: {id: datasetId, ticker, start: sessions[0][0], end: sessions.at(-1)[0],
    validationStart, searchSessions: search.length, validationSessions: validation.length, barCount},
  initialCapital,
  cases: configurations.map(([id, name, terms]) => {
    const policy = id === 'B06' ? terms : validatePolicy({...terms, id, name});
    const results = Object.fromEntries(Object.entries(windows).map(([scope, bars]) => {
      const run = id === 'B06' ? buyAndHold(bars, policy) : replay(bars, policy, initialCapital);
      const {events, trades, dailyEquity, cash, shares, endingEquity, netLiquidationValue,
        realizedPnl, liquidatedNet, drawdown} = run;
      return [scope, {
        events: events.length, trades: trades.length, cash, shares, endingEquity, netLiquidationValue,
        realizedPnl, liquidatedNet, drawdown,
        ledgerSha256: sha256({events, trades, dailyEquity}),
      }];
    }));
    return {id, name, policy, results};
  }),
};
if (mode === '--print') {
  process.stdout.write(JSON.stringify(baseline, null, 2) + '\n');
} else {
  const expected = JSON.parse(readFileSync(new URL('../docs/swing-v2/oci-baseline.json', import.meta.url), 'utf8'));
  assert.deepEqual(baseline, expected);
  console.log('OCI golden baseline verified: B01–B07 × all/search/validation (21 cases).');
}
