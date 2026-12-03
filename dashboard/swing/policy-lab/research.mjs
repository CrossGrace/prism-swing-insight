import {assessPaperReadiness} from './runtime/paper-readiness.mjs';

const isDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const range = value => Array.isArray(value) && value.length === 2 && value.every(isDate) && value[0] <= value[1];
const hex = (value, length) => typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value);
const studyMetrics = value => value === null || (value && Number.isSafeInteger(value.completed) && value.completed >= 0
  && Number.isFinite(value.liquidatedNet) && Number.isFinite(value.drawdown)
  && (value.profitFactor === null || Number.isFinite(value.profitFactor)));

export function readWalkForward(value) {
  const manifest = value?.manifest;
  if (manifest?.version !== 1 || manifest.mode !== 'walk-forward' || manifest.result !== 'research'
      || !hex(manifest.commit, 40) || !hex(manifest.datasetSha256, 64)
      || !isDate(value.holdoutStart) || !Array.isArray(value.folds) || !value.folds.length || value.folds.length > 150
      || !value.folds.every(fold => fold && range(fold.training) && range(fold.testing)
        && fold.training[1] < fold.testing[0] && fold.testing[1] < value.holdoutStart
        && (fold.selectedId === null || (typeof fold.selectedId === 'string' && fold.selectedId.length <= 128))
        && studyMetrics(fold.validation) && Boolean(fold.selectedId) === Boolean(fold.validation))) {
    throw new Error('지원하는 순차 검증 결과 파일 형식이 아닙니다.');
  }
  return value;
}

export function readAgentTrace(value) {
  if (value?.mode !== 'shadow' || typeof value.status !== 'string'
      || !hex(value.request_id, 64) || typeof value.model !== 'string'
      || !Number.isFinite(value.latency_ms) || value.latency_ms < 0
      || (value.opinion && (typeof value.opinion.summary !== 'string'
        || value.opinion.ticker !== '010060' || typeof value.opinion.decision !== 'string'))) {
    throw new Error('지원하는 Agent 관찰 결과 파일 형식이 아닙니다.');
  }
  return value;
}

export function readForwardPaper(value) {
  const statuses = ['PASS', 'FAIL', 'UNVERIFIED'];
  const expectedChecks = [...Object.keys(assessPaperReadiness({}).checks), 'completeFrozenCalendar', 'completeMinuteEvidence',
    'macroCoverage', 'forwardApiCostsRecorded', 'forwardPositiveAfterApi', 'forwardPositiveAt30Bp', 'forwardMaxDrawdown'];
  const {planned, captured, observed, noEvent, macroMissing, unexplainedGaps, readiness, scenarios} = value ?? {};
  const percent = number => number === null || Number.isFinite(number);
  const count = number => Number.isSafeInteger(number) && number >= 0;
  const ids = ['m11', 'resting', 'luna'];
  const validScenario = scenario => [20, 30, 50].includes(scenario?.slip)
    && [0, 1].includes(scenario.delay) && Array.isArray(scenario.results) && scenario.results.length === ids.length
    && scenario.results.every((row, index) => row?.id === ids[index] && row.metrics && count(row.metrics.completed)
      && count(row.metrics.wins) && Number.isFinite(row.metrics.drawdown)
      && percent(row.netAfterApiPct) && Number.isFinite(row.metrics.liquidatedNet))
    && Array.isArray(scenario.paired) && scenario.paired.length === captured
    && scenario.paired.every(row => isDate(row?.day) && Number.isFinite(row.restingVsSignalKrw)
      && Number.isFinite(row.lunaVsRestingKrw) && ['OBSERVED', 'NO_EVENT', 'MISSING'].includes(row.macroStatus));
  if (value?.version !== 1 || value.mode !== 'swing-forward-paper' || !hex(value.planId, 64)
      || !hex(value.terminalId, 64) || !range(value.period)
      || ![planned, captured, observed, noEvent].every(count) || planned < 20 || planned > 60
      || captured > planned || !Array.isArray(macroMissing) || !macroMissing.every(isDate)
      || !Array.isArray(unexplainedGaps) || unexplainedGaps.length > captured || !unexplainedGaps.every(isDate)
      || captured !== observed + noEvent + macroMissing.length
      || (value.nextSession !== null && !isDate(value.nextSession))
      || (value.apiCostKrw !== null && (!Number.isFinite(value.apiCostKrw) || value.apiCostKrw < 0))
      || !Array.isArray(scenarios) || scenarios.length !== (captured ? 4 : 0) || !scenarios.every(validScenario)
      || !readiness?.checks || Array.isArray(readiness.checks) || Object.keys(readiness.checks).length !== expectedChecks.length
      || !expectedChecks.every(key => Object.hasOwn(readiness.checks, key) && statuses.includes(readiness.checks[key]))
      || readiness.status !== (Object.values(readiness.checks).every(state => state === 'PASS') ? 'READY_FOR_REVIEW' : 'HOLD')) {
    throw new Error('지원하는 전진 검증 결과 파일 형식이 아닙니다.');
  }
  return value;
}
