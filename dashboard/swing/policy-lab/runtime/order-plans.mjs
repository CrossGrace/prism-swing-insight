import {AGENT_ACTIONS, AGENT_MODES} from './agentic-decisions.mjs';
import {FIELDS, validatePolicy} from './contracts.mjs';
import {isLadderMode, LADDER_FIELDS, prepareLadder, runLadder} from '../capital-ladder.mjs';
import {LUNA_EFFORT, LUNA_MODEL} from './v3-decisions.mjs';
import {openTime, timestamp} from './v3-market.mjs';

export const PLAN_VERSION = 'L4-v3';
export const LEGACY_PLAN_VERSION = 'L4-v1';
export const LEGACY_PLAN_VERSIONS = ['L4-v2', LEGACY_PLAN_VERSION];

export function orderPlanPolicy(input) {
  if (!isLadderMode(input?.entryMode)) throw new Error('분할매수 정책을 선택하세요.');
  const fields = ['id', 'name', 'entryMode', 'strategies', 'restingDepth', ...LADDER_FIELDS, ...FIELDS.map(([name]) => name)];
  return validatePolicy(Object.fromEntries(fields.filter(name => Object.hasOwn(input, name))
    .map(name => [name, input[name]])));
}

const factorValid = value => Number.isFinite(value) && value >= 0.75 && value <= 1.25;

export function validPlanOpinion(opinion, evidence, policy) {
  const weights = opinion?.weights;
  const baseWeights = policy?.weights;
  const weightDelta = Array.isArray(weights) && Array.isArray(baseWeights) && weights.length === baseWeights.length
    ? weights.reduce((sum, value, index) => sum + Math.abs(value - baseWeights[index]), 0) : 0;
  return Object.hasOwn(AGENT_ACTIONS, opinion?.action)
    && factorValid(opinion.entryFactor) && factorValid(opinion.spacingFactor)
    && Array.isArray(weights) && weights.length === 7
    && weights.every((value, index) => Number.isInteger(value) && value >= 0 && value <= 100
      && (index === 6 || value > 0))
    && weights.reduce((sum, value) => sum + value, 0) === 100
    && (!baseWeights || baseWeights.length !== 7 || (weightDelta <= 16
      && weights.every((value, index) => Math.abs(value - baseWeights[index]) <= 8)))
    && Array.isArray(opinion.targetFactors) && opinion.targetFactors.length === 3
    && opinion.targetFactors.every(factorValid)
    && typeof opinion.rationale === 'string' && opinion.rationale.trim() && opinion.rationale.length <= 1000
    && Array.isArray(opinion.evidence_ids) && opinion.evidence_ids.length >= 1 && opinion.evidence_ids.length <= 8
    && opinion.evidence_ids.every(id => evidence.some(item => item.id === id));
}

export function adjustedLadder(policy, opinion) {
  const entryDip = Math.min(99, policy.entryDip * opinion.entryFactor);
  const spacing = Math.min(20, policy.addStepPct * opinion.spacingFactor);
  const weights = [...opinion.weights];
  const targets = policy.targets.map((target, index) => target * opinion.targetFactors[index]);
  if (!targets.every((target, index) => target > (targets[index - 1] ?? 0) && target < 100)) {
    throw new Error('조정된 익절 목표가 오름차순 범위를 벗어났습니다.');
  }
  return {entryDip, spacing, weights, targets};
}

export function runOrderPlanReplay(ticker, sessions, policy, capital, mode, version, records,
  {strict = false, modesByDate = null} = {}) {
  const plans = new Map();
  const missing = [];
  const noAnchor = [];
  for (const {date, priorCompleteClose} of sessions) {
    const rowMode = modesByDate?.[date] ?? mode;
    if (!AGENT_MODES.includes(rowMode)) throw new Error('거래일별 Agentic 모드를 확인하세요.');
    const row = records.find(item => item.target_date === date && item.ticker === ticker
      && item.version === version && item.mode === rowMode);
    const open = openTime(date, 540);
    const asOf = timestamp(row?.as_of);
    const completed = timestamp(row?.completed_at);
    if (!(priorCompleteClose > 0)) noAnchor.push(date);
    if (!row || !(asOf >= openTime(date, 0) && asOf < open && completed >= asOf)
        || (rowMode === 'observed' ? !(completed < open) : !(completed >= open))
        || row.model !== LUNA_MODEL || row.effort !== LUNA_EFFORT
        || !Array.isArray(row.evidence) || !validPlanOpinion(row.opinion, row.evidence, policy)
        || !row.opinion.evidence_ids.every(id => row.evidence.some(item => item.id === id
          && timestamp(item.availableAt) <= asOf && (rowMode !== 'observed' || !item.reconstructed)))) {
      missing.push(date);
      continue;
    }
    const {opinion} = row;
    const adjustment = adjustedLadder(policy, opinion);
    plans.set(date, {row, id: [row.version, rowMode, date].join(':'), adjustment});
  }
  if (strict && (missing.length || noAnchor.length)) throw new Error('엄격 재생 불가 · 계획 누락: ' + (missing.join(', ') || '없음') + ' · 전일 기준가 누락: ' + (noAnchor.join(', ') || '없음'));
  if (!plans.size) throw new Error('선택한 기간에 저장된 L4 주문 계획이 없습니다. 장전 주문 계획을 먼저 생성하세요.');
  const resting = {...policy, entryMode: 'restingLadder',
    maxHoldDays: policy.entryMode === 'capitalLadder' ? policy.signalHoldDays ?? policy.maxHoldDays : policy.maxHoldDays};
  const research = {restingDepth: policy.restingDepth ?? 7, fixedSessionOrders: true};
  const baseline = runLadder(sessions, resting, capital, 0, undefined, research);
  const pure = runLadder(policy.entryMode === 'capitalLadder' ? prepareLadder(sessions) : sessions, policy, capital, 0, undefined, {restingDepth: policy.restingDepth ?? 1});
  const a1 = runLadder(sessions, resting, capital, 0, undefined, research, {
    order(date) { const plan = plans.get(date); return plan ? {skip: (plan.row.opinion.a1Action ?? plan.row.opinion.action) === 'AVOID'} : undefined; },
  });
  const ledger = runLadder(sessions, resting, capital, 0, undefined, research, {
    order(date) {
      const plan = plans.get(date);
      if (plan) return {...plan.adjustment, id: plan.id, skip: plan.row.opinion.action === 'AVOID'};
    },
    exit(date) {
      const plan = plans.get(date);
      if (plan) return {targets: plan.adjustment.targets, id: plan.id};
    },
  });
  const metrics = ({liquidatedNet: net, drawdown, win, averageWin, averageLoss, payoffRatio, trades, orders}) =>
    ({net, drawdown, win, averageWin, averageLoss, payoffRatio, count: trades.length, submitted: orders?.length ?? 0});
  return {ledger, comparison: {
    mode: modesByDate ? 'mixed' : mode, version: PLAN_VERSION, strict, covered: plans.size, expected: sessions.length, missing, noAnchor,
    pure: metrics(pure), a1: metrics(a1), off: metrics(baseline), on: metrics(ledger),
    equity: {pure: pure.dailyEquity, resting: baseline.dailyEquity, a1: a1.dailyEquity, agentic: ledger.dailyEquity},
    difference: ledger.liquidatedNet - baseline.liquidatedNet,
    blockedDays: [...plans].filter(([, plan]) => plan.row.opinion.action === 'AVOID').map(([date]) => date),
    records: [...plans.values()].map(({row, adjustment}) => ({...row, adjustment})),
    cost: {status: 'UNPRICED', inputTokens: [...plans.values()].reduce((sum, {row}) => sum + (row.usage?.input_tokens ?? 0), 0), outputTokens: [...plans.values()].reduce((sum, {row}) => sum + (row.usage?.output_tokens ?? 0), 0)},
  }};
}
