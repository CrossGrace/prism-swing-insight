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
