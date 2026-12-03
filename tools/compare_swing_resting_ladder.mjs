import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {LADDER_DEFAULTS, RESTING_DEFAULTS} from '../dashboard/swing/policy-lab/capital-ladder.mjs';
import {prepareReplay, replay} from '../dashboard/swing/policy-lab/replay.mjs';
import {campaignExcursions} from '../dashboard/swing/policy-lab/runtime/excursions.mjs';
import {assessPaperReadiness} from '../dashboard/swing/policy-lab/runtime/paper-readiness.mjs';
import {summarize} from '../dashboard/swing/policy-lab/runtime/study.mjs';

const [, , datasetPath, decisionsPath] = process.argv;
if (!datasetPath || process.argv.length > 4) {
  throw new Error('Usage: node tools/compare_swing_resting_ladder.mjs <oci-dataset.json> [macro-decisions.json]');
}
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const sha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const source = read(datasetPath);
if (source.ticker !== '010060') throw new Error('This comparison is calibrated for OCI (010060).');
const macroDecisions = decisionsPath ? read(decisionsPath) : undefined;
const initialCapital = 10_000_000;
const baseline = {...LADDER_DEFAULTS, entryMode: 'capitalLadder', entryDip: 4, targets: [3, 6, 9]};
const resting = {...baseline, ...RESTING_DEFAULTS, entryMode: 'restingLadder'};
const {search, validation} = prepareReplay(source);
const variants = [
  {id: 'm11', policy: baseline},
  {id: 'm11-hold-matched', policy: baseline, ladderResearch: {signalHoldDays: resting.maxHoldDays}},
  {id: 'resting', policy: resting},
  {id: 'resting-price-through', policy: resting, ladderResearch: {restingPenetrationBps: 10}},
  ...(macroDecisions === undefined ? [] : [{id: 'resting-macro', policy: resting, macroDecisions}]),
];
const scenarios = [[20, 0], [30, 0], [50, 0], [20, 1]];
const windows = Object.fromEntries(Object.entries({search, validation}).map(([name, sessions]) => [
  name, {
    dates: [sessions[0].date, sessions.at(-1).date],
    variants: variants.map(({id, policy, macroDecisions, ladderResearch}) => ({
      id, policy, ladderResearch,
      scenarios: scenarios.map(([slip, executionDelayMinutes]) => {
        const result = replay(sessions, {...policy, slip}, initialCapital, undefined,
          {executionDelayMinutes, macroDecisions, ladderResearch});
        return {
          slip, executionDelayMinutes, ...summarize(result),
          ...(result.orders ? {
            orders: result.orders.length,
            filledOrders: result.orders.filter(row => row.status === 'FILLED').length,
            ordersPausedAtTouch: result.orders.filter(row => row.pausedBy).length,
            reducedFills: result.orders.filter(row => row.decisionId).length,
          } : {}),
          excursions: campaignExcursions(sessions, result.events),
        };
      }),
    })),
  },
]));
console.log(JSON.stringify({
  version: 1, ticker: source.ticker, initialCapital, datasetSha256: sha256(source),
  macroDecisionSha256: macroDecisions === undefined ? null : sha256(macroDecisions),
  independentForwardSample: false,
  readiness: assessPaperReadiness({validation: {independent: false}}),
  windows,
}, null, 2));
