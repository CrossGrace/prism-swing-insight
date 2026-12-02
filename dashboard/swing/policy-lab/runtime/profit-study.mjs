import {LADDER_DEFAULTS, prepareLadder, runLadder} from '../capital-ladder.mjs';
import {validatePolicy} from './contracts.mjs';
import {prepareReplay} from './market.mjs';
import {summarize} from './study.mjs';

const capital = 10_000_000;
const baseline = validatePolicy({...LADDER_DEFAULTS, entryMode: 'capitalLadder', id: 'B05', name: '기존 분할매수'});

function measure(tape, policy, slip, delay = 0) {
  const run = runLadder(tape, {...policy, slip}, capital, delay);
  return {...summarize(run), slip, delay, winRate: run.win};
}

export function tuneOciLadder(source) {
  if (source.ticker !== '010060') throw new Error('OCI홀딩스 분봉 데이터가 필요합니다.');
  const {search, validation, barCount} = prepareReplay(source);
  const train = prepareLadder(search);
  const ranked = [];
  for (const entryDip of [1.5, 2, 3, 4]) {
    for (const addStepPct of [0.75, 1.5, 2.5]) {
      for (const targets of [[1.5, 3, 5], [2, 4, 7], [3, 6, 9]]) {
        const policy = validatePolicy({...baseline, entryDip, addStepPct, targets,
          id: ['ladder', entryDip, addStepPct, ...targets].join('-'), name: 'OCI 비용 검증 후보'});
        const metrics = [20, 30].map(slip => measure(train, policy, slip));
        const worstNet = Math.min(...metrics.map(item => item.liquidatedNet));
        const maxDrawdown = Math.max(...metrics.map(item => item.drawdown));
        const eligible = worstNet > 0 && maxDrawdown <= 10 && metrics.every(item => item.completed >= 3);
        ranked.push({policy, metrics, worstNet, maxDrawdown, eligible});
      }
    }
  }
  ranked.sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.worstNet - a.worstNet
    || a.maxDrawdown - b.maxDrawdown || a.policy.id.localeCompare(b.policy.id, 'en'));
  const selected = ranked.find(row => row.eligible)?.policy ?? null;
  const test = prepareLadder(validation);
  const scenarios = [[20, 0], [30, 0], [50, 0], [30, 1]];
  const compare = policy => scenarios.map(([slip, delay]) => measure(test, policy, slip, delay));
  return {
    version: 1, ticker: source.ticker, initialCapital: capital, barCount,
    training: [search[0].date, search.at(-1).date], testing: [validation[0].date, validation.at(-1).date],
    trainingSessions: train.length, testingSessions: test.length, ranked, selected,
    baseline: compare(baseline), candidate: selected ? compare(selected) : null,
  };
}
