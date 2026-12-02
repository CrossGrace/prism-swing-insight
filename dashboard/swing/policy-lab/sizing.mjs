import {BASELINE, replay, validatePolicy} from './replay.mjs';

export const MIXED_PRESET = {
  ...BASELINE, name: 'OCI 혼합 돌파·첫 되돌림', entryMode: 'mixed',
  firstEntryKrw: 500000, maxExposurePct: 50, buyTranches: 7, sellTranches: 7,
  maxHoldDays: 2, hold: 390, slip: 20,
};

function numbers(value, label, min, max, decimals = false) {
  const parts = String(value).split(',').map(part => part.trim());
  const values = parts.map(Number);
  if (parts.length > 12 || parts.some(part => !(decimals ? /^\d+(?:\.\d{1,2})?$/ : /^\d+$/).test(part))
      || values.some(number => !Number.isFinite(number) || number < min || number > max)) {
    throw new Error(label + ' 후보를 확인하세요.');
  }
  return [...new Set(values)];
}

export function sizingCandidates(policy, input) {
  const amounts = numbers(input.entrySizes, '첫 매수 금액', 0, 1000000000);
  const limits = numbers(input.shareLimits, '추가매수 주수', 0, 1000000);
  const stages = numbers(input.buyStages, '매수 단계', 1, 7);
  const addSteps = numbers(input.addSteps ?? String(policy.addStepPct), '추가매수 간격', 0.01, 20, true);
  const noAdds = Number(stages.includes(1));
  const count = amounts.length * (noAdds + (stages.length - noAdds) * limits.length * addSteps.length);
  if (count > 216) throw new Error('후보 조합을 216개 이하로 줄이세요.');
  return amounts.flatMap(firstEntryKrw => stages.flatMap(buyTranches => {
    const applicableLimits = buyTranches === 1 ? [policy.maxAddShares] : limits;
    const applicableSteps = buyTranches === 1 ? [policy.addStepPct] : addSteps;
    return applicableLimits.flatMap(maxAddShares => applicableSteps.map(addStepPct =>
      validatePolicy({...policy, firstEntryKrw, buyTranches, maxAddShares, addStepPct})));
  }));
}

export function sizingMetrics(sessions, policy, capital) {
  const result = replay(sessions, policy, capital);
  return {
    net: result.liquidatedNet, drawdown: result.drawdown, count: result.trades.length,
    wins: result.trades.filter(trade => trade.net > 0).length,
    averageWin: result.averageWin, averageLoss: result.averageLoss, payoffRatio: result.payoffRatio,
    adds: result.events.filter(event => event.reason === 'PYRAMID_ADD').length,
  };
}

export function rankSizing(rows) {
  return rows.filter(row => row.metrics.count >= 2).sort((a, b) =>
    b.metrics.net - a.metrics.net || a.metrics.drawdown - b.metrics.drawdown
    || a.policy.firstEntryKrw - b.policy.firstEntryKrw
    || a.policy.buyTranches - b.policy.buyTranches || a.policy.maxAddShares - b.policy.maxAddShares
    || b.policy.addStepPct - a.policy.addStepPct);
}
