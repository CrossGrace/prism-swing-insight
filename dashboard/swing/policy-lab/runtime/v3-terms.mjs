import {LADDER_DEFAULTS, RESTING_DEFAULTS} from '../capital-ladder.mjs';

export const BENCHMARK_CAPITAL = 10_000_000;
export const M11 = {...LADDER_DEFAULTS, ...RESTING_DEFAULTS, entryMode: 'capitalLadder', signalHoldDays: 3};
export const FIXED = {...M11, entryMode: 'restingLadder'};
export const SCENARIOS = [
  {id: '20bp', slip: 20, delay: 0, penetration: 0},
  {id: '30bp', slip: 30, delay: 0, penetration: 0},
  {id: '50bp', slip: 50, delay: 0, penetration: 0},
  {id: '1분 지연', slip: 20, delay: 1, penetration: 0},
  {id: '10bp 가격 관통', slip: 20, delay: 0, penetration: 10},
  {id: 'Luna 중단', slip: 20, delay: 0, penetration: 0, offline: true},
];
const scenarios = [
  ['V3-E00', '변동성 지정가', {}],
  ['V3-E01', '시장 감독', {market: true}],
  ['V3-E02', '매수 감독', {buy: true}],
  ['V3-E03', '매도 감독', {sell: true}],
  ['V3-E04', '시장·매수 감독', {market: true, buy: true}],
  ['V3-E05', '시장·매수·매도 감독', {market: true, buy: true, sell: true}],
  ['V3-E06', '감독 및 경험 메모리', {market: true, buy: true, sell: true, memory: true}],
  ['V3-E07', '시장 규칙 감독', {rules: true}],
];
export const ARMS = [
  {id: 'M11', label: '장중 눌림 반등', policy: M11},
  {id: 'FIXED', label: '고정 지정가', policy: FIXED},
  ...scenarios.map(([id, label, features]) => ({id, label, policy: FIXED, adaptive: true, ...features})),
];
