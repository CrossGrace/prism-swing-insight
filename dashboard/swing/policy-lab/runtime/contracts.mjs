import {AGENT_MODES} from './agentic-decisions.mjs';
import {LADDER_DEFAULTS, RESTING_DEFAULTS, isLadderMode, validateLadder} from '../capital-ladder.mjs';
import {STRATEGY_IDS} from './registry.mjs';

export const FIELDS = [
  ['firstEntryKrw', '첫 매수 한도 (원, 0은 균등 분할)', 0, 1000000000, 1],
  ['maxAddShares', '추가매수 1회 최대 주수 (0은 제한 없음)', 0, 1000000, 1],
  ['maxPositionShares', '종목 합산 최대 보유 주수 (0은 제한 없음)', 0, 1000000, 1],
  ['dip', '3분 하락폭 (%)', 0.01, 99, 0.01],
  ['rsi', 'RSI 상한', 1, 99, 0.1],
  ['maxHoldDays', '최대 보유 거래일', 1, 3, 1],
  ['hold', '당일 최대 보유 (분)', 1, 390, 1],
  ['stop', '손절 (%)', 0.01, 99, 0.01],
  ['take', '최종 익절 목표 (%)', 0.01, 99, 0.01],
  ['maxExposurePct', '최대 투자 비중 (%)', 1, 100, 1],
  ['buyTranches', '분할매수 단계 (최대 7)', 1, 7, 1],
  ['addStepPct', '추가매수 간격 (%)', 0.01, 20, 0.01],
  ['sellTranches', '분할매도 단계 (최대 7)', 1, 7, 1],
  ['fee', '편도 수수료 (bp)', 0, 999, 0.1],
  ['tax', '매도세 (bp)', 0, 999, 0.1],
  ['slip', '편도 슬리피지 (bp)', 0, 999, 0.1],
];

export const ENTRY_MODES = {
  restingLadder: '일일 지정가 분할매수',
  capitalLadder: '자본금 비중 분할매수 · 3단계 익절',
  standard: '선택한 매수 신호', breakout: '1분봉 돌파 하루 1회',
  retest: '5분봉 돌파 후 첫 되돌림', mixed: '1분봉 돌파 + 5분봉 첫 되돌림',
};

/** Defaults for the PolicyConfig accepted by browser and server replay. */
export const BASELINE = {
  id: 'baseline', name: '기존 분봉 정책', dip: 0.2, rsi: 50, maxHoldDays: 1, hold: 5,
  stop: 3, take: 5, maxExposurePct: 100, buyTranches: 1, addStepPct: 1,
  entryMode: 'standard', firstEntryKrw: 0, maxAddShares: 0, maxPositionShares: 0,
  sellTranches: 1, fee: 10, tax: 20, slip: 10, strategies: ['dipReversal'],
};

export const TICKERS = new Map([['010060', 'OCI홀딩스'], ['010120', 'LS ELECTRIC'], ['005850', '에스엘']]);
export const MAX_DATASET_BYTES = 4_000_000;

export const REPLAY_OPTIONS = ['lunaEnabled', 'marketEnabled', 'adaptivePricing', 'evidenceArm',
  'restingDepth', 'sourceRunId', 'agentMode'];

export function validatePolicy(input) {
  const policy = {
    ...BASELINE,
    ...(isLadderMode(input?.entryMode) ? LADDER_DEFAULTS : {}),
    ...(input?.entryMode === 'restingLadder' ? RESTING_DEFAULTS : {}),
    ...Object.fromEntries(Object.entries(input ?? {}).filter(([, value]) => value !== undefined)),
    entryMode: input?.entryMode ?? 'standard',
    firstEntryKrw: input?.firstEntryKrw ?? 0,
    maxAddShares: input?.maxAddShares ?? 0,
    maxPositionShares: input?.maxPositionShares ?? 0,
    strategies: Array.isArray(input?.strategies) ? [...input.strategies] : [...BASELINE.strategies],
  };
  if (!Object.hasOwn(ENTRY_MODES, policy.entryMode)) throw new Error('진입 방식을 확인하세요.');
  if (typeof policy.name !== 'string' || !policy.name.trim() || policy.name.length > 56) {
    throw new Error('정책 이름을 1~56자로 입력하세요.');
  }
  for (const [key, label, min, max] of FIELDS) {
    const value = policy[key];
    if (!Number.isFinite(value) || value < min || value > max
        || (['maxHoldDays', 'hold', 'buyTranches', 'sellTranches', 'firstEntryKrw', 'maxAddShares', 'maxPositionShares'].includes(key) && !Number.isInteger(value))) {
      throw new Error(label + ' 입력 범위를 확인하세요.');
    }
  }
  if (!Array.isArray(policy.strategies) || policy.strategies.some(id => !STRATEGY_IDS.has(id))
      || new Set(policy.strategies).size !== policy.strategies.length) {
    throw new Error('매수 신호 선택을 확인하세요.');
  }
  if (['lunaEnabled', 'marketEnabled', 'adaptivePricing'].some(key =>
    policy[key] !== undefined && typeof policy[key] !== 'boolean')
      || (policy.evidenceArm != null && !/^(?:S0[1-6]|B0[1-5])$/.test(policy.evidenceArm))
      || (policy.sourceRunId != null && !/^(?:[a-f0-9-]{36}|v3-(?:(?:\d{13}-)?S0[0-6]|m70-B0[1-5]))$/i.test(policy.sourceRunId))
      || (policy.restingDepth !== undefined && (!Number.isInteger(policy.restingDepth)
        || policy.restingDepth < 1 || policy.restingDepth > 7))) {
    throw new Error('판단 옵션 또는 동시 지정가 주문 수를 확인하세요.');
  }
  if (policy.agentMode != null && (!AGENT_MODES.includes(policy.agentMode)
      || !isLadderMode(policy.entryMode) || policy.lunaEnabled)) {
    throw new Error('A1 재생은 분할매수 정책에서 사용하며 기존 Luna 재생과 동시에 켤 수 없습니다.');
  }
  if (isLadderMode(policy.entryMode)) validateLadder(policy);
  if (policy.entryMode === 'restingLadder' && policy.stopAnchor !== 'average') {
    throw new Error('일일 지정가 정책의 손절 기준은 잔량 가중평단입니다.');
  }
  return policy;
}
