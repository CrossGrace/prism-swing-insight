import {DEFAULT_WEIGHTS, prepareLadder, runLadder} from '../capital-ladder.mjs';
import {validatePolicy} from './contracts.mjs';
import {prepareReplay} from './market.mjs';
import {summarize} from './study.mjs';
import {BENCHMARK_CAPITAL, M11} from './v3-terms.mjs';

const baseline = validatePolicy({...M11, id: 'M11', name: 'M11 눌림 반등 · 3거래일'});
const families = [
  ['signal', 'capitalLadder', 'close'],
  ['rebound', 'capitalLadder', 'up'],
  ['resting', 'restingLadder', 'close'],
];

function* candidates() {
  for (const [family, entryMode, addMode] of families) {
    for (const weights of [DEFAULT_WEIGHTS, [20, 10, 10, 15, 15, 20, 10], [30, 10, 10, 10, 10, 20, 10]]) {
      for (const entryDip of [1.5, 2, 3, 4, 5, 6]) {
        for (const addStepPct of [0.5, 0.75, 1.5, 2.5]) {
          for (const targets of [[1.5, 3, 5], [2, 4, 7], [3, 6, 9], [4, 8, 12], [5, 10, 15]]) {
            const id = [family, weights[0], entryDip, addStepPct, ...targets].join('-');
            yield validatePolicy({...baseline, id, entryMode, addMode, weights, entryDip, addStepPct, targets,
              name: 'OCI 비용 검증 후보'});
          }
        }
      }
    }
  }
}

function measure(tape, policy, slip, delay = 0) {
  const run = runLadder(tape, {...policy, slip}, BENCHMARK_CAPITAL, delay);
  return {...summarize(run), slip, delay, winRate: run.win};
}

export function tuneOciLadder(source) {
  if (source.ticker !== '010060') throw new Error('OCI홀딩스 분봉 데이터가 필요합니다.');
  const {search, validation, barCount} = prepareReplay(source);
  const train = prepareLadder(search);
  const ranked = [];
  for (const policy of candidates()) {
    const tape = policy.entryMode === 'restingLadder' ? search : train;
    const metrics = [20, 30].map(slip => measure(tape, policy, slip));
    const worstNet = Math.min(...metrics.map(item => item.liquidatedNet));
    const maxDrawdown = Math.max(...metrics.map(item => item.drawdown));
    const eligible = worstNet > 0 && maxDrawdown <= 10 && metrics.every(item => item.completed >= 3);
    ranked.push({policy, metrics, worstNet, maxDrawdown, eligible});
  }
  ranked.sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.worstNet - a.worstNet
    || a.maxDrawdown - b.maxDrawdown || a.policy.id.localeCompare(b.policy.id, 'en'));
  const selected = ranked.find(row => row.eligible)?.policy ?? null;
  const test = prepareLadder(validation);
  const scenarios = [[20, 0], [30, 0], [50, 0], [20, 1]];
  const compare = policy => scenarios.map(([slip, delay]) =>
    measure(policy.entryMode === 'restingLadder' ? validation : test, policy, slip, delay));
  return {
    version: 2, ticker: source.ticker, initialCapital: BENCHMARK_CAPITAL, barCount,
    training: [search[0].date, search.at(-1).date], testing: [validation[0].date, validation.at(-1).date],
    trainingSessions: search.length, testingSessions: validation.length, ranked, selected,
    baseline: compare(baseline), candidate: selected ? compare(selected) : null,
  };
}
