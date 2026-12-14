import {validateMarketIntelligence} from '../../contracts/contract.mjs';

export const MARKET_INTELLIGENCE_STYLESHEET = new URL('./styles.css', import.meta.url).href;

const EVIDENCE_LABELS = Object.freeze({
  observed: '관측 · observed',
  restored: '복원 · restored',
  synthetic: '합성 · synthetic',
  missing: '누락 · missing',
  unverified: '미검증 · unverified',
  invalid: '오류 · invalid',
});

const AVAILABILITY_LABELS = Object.freeze({
  available: '자료 있음 · available',
  partial: '일부 자료 · partial',
  missing: '자료 없음 · missing',
  unverified: '가용 상태 미검증 · unverified',
});

const FIELD_LABELS = Object.freeze({
  publishedAt: '발표 publishedAt',
  availableAt: '사용 가능 availableAt',
  asOf: '자료 기준 asOf',
  capturedAt: '수집 capturedAt',
});

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function hasOwn(object, field) {
  return isRecord(object) && Object.hasOwn(object, field);
}

function displayText(value, missing = '기록 없음 · missing') {
  return typeof value === 'string' && value.length > 0 ? escapeHtml(value) : missing;
}

function evidenceStateLabel(value) {
  return EVIDENCE_LABELS[value] ?? EVIDENCE_LABELS.unverified;
}

export function marketEvidenceStateLabel(value) {
  return evidenceStateLabel(value);
}

function availabilityLabel(value) {
  return AVAILABILITY_LABELS[value] ?? AVAILABILITY_LABELS.unverified;
}

function parseInstant(value) {
  if (typeof value !== 'string' || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function exactInstant(value) {
  return typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) && parseInstant(value) !== null;
}

function formatAge(milliseconds) {
  if (milliseconds === 0) return '기준 시각과 같음';
  const minutes = Math.floor(milliseconds / 60_000);
  if (minutes < 1) return '1분 미만';
  if (minutes < 60) return `${minutes}분`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  if (hours < 24) return remainingMinutes ? `${hours}시간 ${remainingMinutes}분` : `${hours}시간`;
  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;
  return remainingHours ? `${days}일 ${remainingHours}시간` : `${days}일`;
}

function timeField(label, value) {
  if (!exactInstant(value)) {
    const state = value === null ? 'missing' : 'unverified';
    return `<div><dt>${escapeHtml(label)}</dt><dd data-state="${state}">${value === null ? '기록 없음 · missing' : '시간 미검증 · unverified'}</dd></div>`;
  }
  return `<div><dt>${escapeHtml(label)}</dt><dd><time datetime="${escapeHtml(value)}">${escapeHtml(value)}</time></dd></div>`;
}

function sourceTimes(provenance = {}) {
  return `<dl class="s9-times">${['publishedAt', 'availableAt', 'asOf', 'capturedAt']
    .map(field => timeField(FIELD_LABELS[field], provenance[field] ?? null)).join('')}</dl>`;
}

function recencyBadge(availableAt, cutoff) {
  const available = parseInstant(availableAt);
  const baseline = parseInstant(cutoff);
  if (available === null || baseline === null) {
    return '<span class="s9-recency" data-state="unverified">최신성 확인 불가</span>';
  }
  if (available > baseline) {
    return '<span class="s9-recency" data-state="future">기준 시각 이후 · 제외</span>';
  }
  return `<span class="s9-recency" data-state="known">사용 가능 후 ${escapeHtml(formatAge(baseline - available))} 경과</span>`;
}

function timeEligibility(value, cutoff, {requireAvailable = false} = {}) {
  const baseline = parseInstant(cutoff);
  if (baseline === null) return {eligible: false, reason: '기준 시각 기록 없음'};
  if (!isRecord(value)) return {eligible: false, reason: '시간 기록 없음'};
  const provenance = isRecord(value.provenance) ? value.provenance : {};
  const availableAt = value.availableAt ?? provenance.availableAt ?? null;
  if (requireAvailable && !exactInstant(availableAt)) {
    return {eligible: false, reason: '사용 가능 시각 기록 없음'};
  }
  for (const field of ['publishedAt', 'availableAt', 'asOf']) {
    const timestamp = value[field] ?? provenance[field] ?? null;
    if (timestamp === null) continue;
    const parsed = parseInstant(timestamp);
    if (parsed === null) return {eligible: false, reason: `${FIELD_LABELS[field]} 형식 미확인`};
    if (parsed > baseline) return {eligible: false, reason: `${FIELD_LABELS[field]}이 기준 시각 이후`};
  }
  return {eligible: true, reason: null};
}

function resolveEvidence(record, evidenceId, cutoff) {
  const rows = Array.isArray(record?.evidence) ? record.evidence : [];
  const matches = rows.filter(row => row?.evidenceId === evidenceId);
  if (matches.length !== 1) {
    return {eligible: false, evidence: null, reason: matches.length ? '출처 ID 중복 · ambiguous' : '출처 원문 없음 · missing'};
  }
  const evidence = matches[0];
  const timing = timeEligibility(evidence, cutoff, {requireAvailable: true});
  if (!timing.eligible) return {eligible: false, evidence, reason: timing.reason};
  if (!Object.hasOwn(EVIDENCE_LABELS, evidence?.provenance?.evidenceState)) {
    return {eligible: false, evidence, reason: '출처 상태 미검증'};
  }
  return {eligible: true, evidence, reason: null};
}

function resolveReferences(record, item, cutoff) {
  const evidenceIds = Array.isArray(item?.evidenceIds) ? item.evidenceIds : null;
  if (!evidenceIds?.length) return {eligible: false, evidence: [], gaps: ['출처 ID 연결 없음']};
  const resolved = evidenceIds.map(evidenceId => typeof evidenceId === 'string'
    ? resolveEvidence(record, evidenceId, cutoff)
    : {eligible: false, evidence: null, reason: '출처 ID 형식 미확인'});
  const gaps = resolved.filter(row => !row.eligible).map(row => row.reason);
  return {
    eligible: gaps.length === 0,
    evidence: resolved.filter(row => row.eligible).map(row => row.evidence),
    gaps,
    unresolvedIds: resolved.flatMap((row, index) => !row.eligible
      && (row.reason.includes('missing') || row.reason.includes('ambiguous'))
      && typeof evidenceIds[index] === 'string' ? [evidenceIds[index]] : []),
  };
}

function reportIsEligible(report, cutoff) {
  if (!isRecord(report)) return {eligible: false, reason: '요약 자료 없음 · missing'};
  if (!exactInstant(report.asOf)) return {eligible: false, reason: '요약 기준 시각 누락 · asOf missing'};
  if (!exactInstant(report.availableAt)) return {eligible: false, reason: '요약 사용 가능 시각 누락 · availableAt missing'};
  const timing = timeEligibility(report, cutoff, {requireAvailable: true});
  return timing.eligible ? timing : {eligible: false, reason: timing.reason};
}

function referenceButtons(record, evidence, selectedEvidence) {
  return evidence.map(row => {
    const sourceRecordId = row.provenance?.sourceRecordId;
    const evidenceId = row.evidenceId;
    const canSelect = typeof sourceRecordId === 'string' && sourceRecordId.length > 0;
    const selected = selectedEvidence?.sourceRecordId === sourceRecordId && selectedEvidence?.evidenceId === evidenceId;
    return `<button type="button" class="s9-reference" data-s9-action="select-evidence"
      data-source-record-id="${escapeHtml(sourceRecordId ?? '')}" data-evidence-id="${escapeHtml(evidenceId)}"
      aria-pressed="${selected}" ${canSelect ? '' : 'disabled'}>
      ${escapeHtml(evidenceId)}${canSelect ? '' : ' · 원본 레코드 ID 없음'}
    </button>`;
  }).join('');
}

function referenceGapMarkup(referenceResult) {
  if (referenceResult.eligible) return '';
  const reasons = [...new Set(referenceResult.gaps)];
  const unresolved = referenceResult.unresolvedIds?.length
    ? `<span>원문 참조 ID · ${referenceResult.unresolvedIds.map(escapeHtml).join(' · ')}</span>` : '';
  return `<p class="s9-gap" role="note">근거 연결에서 제외했습니다: ${reasons.map(escapeHtml).join(' · ')}${unresolved ? `<br>${unresolved}` : ''}</p>`;
}

function safeSummary(item, referenceResult, reportGate, cutoff) {
  const itemTiming = timeEligibility(item, cutoff);
  return reportGate.eligible && itemTiming.eligible && referenceResult.eligible && isRecord(item);
}

function renderKeyChange(item, index, record, cutoff, reportGate, selectedEvidence) {
  if (!isRecord(item)) return '';
  const refs = resolveReferences(record, item, cutoff);
  if (!safeSummary(item, refs, reportGate, cutoff)) {
    return `<article class="s9-card s9-blocked"><p class="s9-eyebrow">핵심 변화 ${index + 1}</p>
      <h4>요약 본문을 표시하지 않았습니다</h4><p class="s9-gap" role="note">${escapeHtml(reportGate.reason ?? refs.gaps.join(' · '))}</p>
      ${referenceGapMarkup(refs)}</article>`;
  }
  const action = !hasOwn(item, 'action')
    ? '후속 조치 필드 미기록 · unverified'
    : item.action === null ? '후속 조치 기록 없음 · missing' : displayText(item.action);
  return `<article class="s9-card">
    <div class="s9-card-heading"><span class="s9-eyebrow">핵심 변화 ${index + 1} · 기록 요약</span>${recencyBadge(record.report.availableAt, cutoff)}</div>
    <h4>${displayText(item.title, '제목 필드 미기록 · unverified')}</h4>
    <p class="s9-summary">${displayText(item.summary, '요약 필드 미기록 · unverified')}</p>
    <p class="s9-action"><strong>기록된 후속 확인</strong><span>${action}</span></p>
    <div class="s9-reference-list" aria-label="연결된 원문 출처">${referenceButtons(record, refs.evidence, selectedEvidence)}</div>
  </article>`;
}

function displayValue(item, field) {
  if (!hasOwn(item, field)) return '필드 미기록 · unverified';
  if (item[field] === null) return '기록 없음 · missing';
  return displayText(item[field], '기록 없음 · missing');
}

function renderMacroImpact(item, index, record, cutoff, reportGate, selectedEvidence) {
  if (!isRecord(item)) return '';
  const refs = resolveReferences(record, item, cutoff);
  if (!safeSummary(item, refs, reportGate, cutoff)) {
    return `<article class="s9-impact s9-blocked"><h4>거시 영향 요약을 표시하지 않았습니다</h4>
      <p class="s9-gap" role="note">${escapeHtml(reportGate.reason ?? refs.gaps.join(' · '))}</p>${referenceGapMarkup(refs)}</article>`;
  }
  return `<article class="s9-impact">
    <div class="s9-card-heading"><h4>${displayValue(item, 'indicator')}</h4>${recencyBadge(record.report.availableAt, cutoff)}</div>
    <dl class="s9-values"><div><dt>이전 값</dt><dd>${displayValue(item, 'previousValue')}${item.unit ? ` <small>${displayText(item.unit)}</small>` : ''}</dd></div>
      <div><dt>기록 값</dt><dd>${displayValue(item, 'currentValue')}${item.unit ? ` <small>${displayText(item.unit)}</small>` : ''}</dd></div></dl>
    <p class="s9-interpretation"><strong>기록된 거시 영향</strong>${displayValue(item, 'impact')}</p>
    <div class="s9-reference-list" aria-label="거시 영향 출처">${referenceButtons(record, refs.evidence, selectedEvidence)}</div>
  </article>`;
}

function renderSymbolImpact(item, index, record, cutoff, reportGate, selectedEvidence) {
  if (!isRecord(item)) return '';
  const refs = resolveReferences(record, item, cutoff);
  if (!safeSummary(item, refs, reportGate, cutoff)) {
    return `<article class="s9-impact s9-blocked"><h4>종목 영향 요약을 표시하지 않았습니다</h4>
      <p class="s9-gap" role="note">${escapeHtml(reportGate.reason ?? refs.gaps.join(' · '))}</p>${referenceGapMarkup(refs)}</article>`;
  }
  const facts = Array.isArray(item.facts) ? item.facts.filter(value => typeof value === 'string') : null;
  const gaps = Array.isArray(item.gaps) ? item.gaps.filter(value => typeof value === 'string') : null;
  const factsMarkup = facts === null
    ? '<p class="s9-gap">확인된 사실 필드 미기록 · unverified</p>'
    : facts.length ? `<ul class="s9-facts">${facts.map(value => `<li>${escapeHtml(value)}</li>`).join('')}</ul>` : '<p class="s9-gap">확인된 사실 없음 · missing</p>';
  const gapsMarkup = gaps === null
    ? '<p class="s9-gap">불확실성 필드 미기록 · unverified</p>'
    : gaps.length ? `<p class="s9-gap"><strong>불확실한 사항</strong>${gaps.map(escapeHtml).join(' · ')}</p>` : '<p class="s9-gap">기록된 공백 없음 · 미검증 여부는 출처 상태 참조</p>';
  return `<article class="s9-impact">
    <div class="s9-card-heading"><h4>${displayValue(item, 'symbol')}${item.name ? ` · ${displayText(item.name)}` : ''}</h4>${recencyBadge(record.report.availableAt, cutoff)}</div>
    <p class="s9-impact-line"><strong>기록된 영향</strong>${displayValue(item, 'impact')}</p>
    <div class="s9-subsection"><strong>확인된 사실</strong>${factsMarkup}</div>
    <p class="s9-interpretation"><strong>기록된 해석</strong>${displayValue(item, 'interpretation')}</p>
    ${gapsMarkup}
    <div class="s9-reference-list" aria-label="종목 영향 출처">${referenceButtons(record, refs.evidence, selectedEvidence)}</div>
  </article>`;
}

function evidenceKindGroup(evidence) {
  const kind = String(evidence?.kind ?? '').toLowerCase();
  if (['macro', 'macro_observation', 'economic', 'economic_observation'].includes(kind)) return 'macro';
  if (['news', 'headline', 'article'].includes(kind)) return 'news';
  return 'other';
}

function renderEvidenceSource(record, evidence, cutoff, selectedEvidence) {
  const provenance = isRecord(evidence?.provenance) ? evidence.provenance : {};
  const sourceRecordId = provenance.sourceRecordId;
  const selected = selectedEvidence?.sourceRecordId === sourceRecordId && selectedEvidence?.evidenceId === evidence.evidenceId;
  const canSelect = typeof sourceRecordId === 'string' && sourceRecordId.length > 0;
  return `<article class="s9-source" data-selected="${selected}">
    <div class="s9-source-heading"><div><span class="s9-kind">${displayText(evidence.kind, '종류 미기록 · unverified')}</span>
      <h4>${displayText(evidence.title, '제목 기록 없음 · missing')}</h4></div>
      <span class="s9-state" data-state="${escapeHtml(provenance.evidenceState ?? 'unverified')}">${escapeHtml(evidenceStateLabel(provenance.evidenceState))}</span></div>
    <p class="s9-source-text">${displayText(evidence.text, '원문 관측 내용 없음 · missing')}</p>
    <dl class="s9-source-ids"><div><dt>sourceRecordId</dt><dd>${displayText(sourceRecordId, '기록 없음 · missing')}</dd></div>
      <div><dt>evidenceId</dt><dd>${displayText(evidence.evidenceId)}</dd></div>
      <div><dt>원문 참조</dt><dd>${displayText(evidence.url, '참조 URL 없음 · missing')}</dd></div></dl>
    ${sourceTimes(provenance)}
    <div class="s9-source-footer">${recencyBadge(provenance.availableAt, cutoff)}
      <button type="button" class="s9-reference" data-s9-action="select-evidence"
        data-source-record-id="${escapeHtml(sourceRecordId ?? '')}" data-evidence-id="${escapeHtml(evidence.evidenceId)}"
        aria-pressed="${selected}" ${canSelect ? '' : 'disabled'}>원문 참조 선택</button></div>
  </article>`;
}

function reportTimes(report) {
  return sourceTimes({publishedAt: report?.publishedAt ?? null, availableAt: report?.availableAt ?? null,
    asOf: report?.asOf ?? null, capturedAt: report?.capturedAt ?? null});
}

function countedGaps(record, cutoff) {
  const evidence = Array.isArray(record?.evidence) ? record.evidence : [];
  const evidenceCounts = new Map();
  for (const row of evidence) evidenceCounts.set(row?.evidenceId, (evidenceCounts.get(row?.evidenceId) ?? 0) + 1);
  let afterCutoff = 0;
  let unknownTiming = 0;
  let ambiguous = 0;
  const unknownRows = [];
  const ambiguousIds = [];
  let missingCutoff = 0;
  for (const row of evidence) {
    if (evidenceCounts.get(row?.evidenceId) > 1) {
      ambiguous += 1;
      ambiguousIds.push(row?.evidenceId);
      continue;
    }
    const result = timeEligibility(row, cutoff, {requireAvailable: true});
    if (result.eligible) continue;
    if (result.reason?.includes('기준 시각 이후')) afterCutoff += 1;
    else {
      if (result.reason === '기준 시각 기록 없음') missingCutoff += 1;
      else unknownTiming += 1;
      unknownRows.push({evidence: row, reason: result.reason});
    }
  }
  return {afterCutoff, unknownTiming, ambiguous, missingCutoff, unknownRows, ambiguousIds};
}

function renderExcludedEvidence(evidence, reason) {
  const provenance = isRecord(evidence?.provenance) ? evidence.provenance : {};
  return `<article class="s9-source s9-source-excluded">
    <div class="s9-source-heading"><div><span class="s9-kind">원문 본문 미노출 · ${escapeHtml(reason)}</span>
      <h4>원문 본문을 표시하지 않았습니다</h4></div>
      <span class="s9-state" data-state="${escapeHtml(provenance.evidenceState ?? 'unverified')}">${escapeHtml(evidenceStateLabel(provenance.evidenceState))}</span></div>
    <dl class="s9-source-ids"><div><dt>sourceRecordId</dt><dd>${displayText(provenance.sourceRecordId, '기록 없음 · missing')}</dd></div>
      <div><dt>evidenceId</dt><dd>${displayText(evidence.evidenceId)}</dd></div></dl>
    ${sourceTimes(provenance)}
    <p class="s9-gap">시간 적격성을 확인할 수 없어 원문 제목·내용·참조 URL을 숨겼습니다.</p>
  </article>`;
}

function currentState(state) {
  const record = state.record;
  if (!isRecord(record)) return {record: null, report: null, cutoff: null, cutoffLabel: '기준 시각 미확인', errors: ['MarketIntelligence 레코드 없음']};
  const validation = validateMarketIntelligence(record);
  const errors = validation.issues.filter(item => item.severity === 'error').map(item => item.code);
  const requestedAsOf = state.hasAsOf ? state.asOf : record.asOf;
  const cutoff = exactInstant(requestedAsOf) ? requestedAsOf : null;
  return {
    record,
    report: isRecord(record.report) ? record.report : null,
    cutoff,
    cutoffLabel: cutoff ?? (state.hasAsOf ? '요청 기준 시각 오류 · invalid' : '기준 시각 미기록 · missing'),
    errors,
  };
}

function renderAvailability(record) {
  const evidenceState = record.provenance?.evidenceState;
  return `<div class="s9-status-row"><span class="s9-state" data-state="${escapeHtml(evidenceState ?? 'unverified')}">${escapeHtml(evidenceStateLabel(evidenceState))}</span>
    <span class="s9-state" data-state="${escapeHtml(record.availability ?? 'unverified')}">${escapeHtml(availabilityLabel(record.availability))}</span>
    <span class="s9-record-ref">sourceRecordId · ${displayText(record.provenance?.sourceRecordId, '기록 없음 · missing')}</span></div>`;
}

function renderScreen(state) {
  const {record, report, cutoff, cutoffLabel, errors} = currentState(state);
  if (!record) {
    return `<section class="s9-market-intelligence" data-screen="market-intelligence" aria-labelledby="s9-title">
      <header class="s9-header"><p class="s9-eyebrow">09 / MARKET INTELLIGENCE</p><h2 id="s9-title">Market Intelligence</h2></header>
      <div class="s9-empty"><strong>자료가 주입되지 않았습니다.</strong><p>화면은 S3 정규화 레코드를 입력받습니다. 직접 조회하거나 수집하지 않습니다.</p></div></section>`;
  }

  const recordGate = timeEligibility(record, cutoff);
  const reportGate = errors.length
    ? {eligible: false, reason: 'S3 계약 검증 오류'}
    : !recordGate.eligible ? recordGate : reportIsEligible(report, cutoff);
  const gaps = countedGaps(record, cutoff);
  const changes = Array.isArray(report?.keyChanges) ? report.keyChanges : null;
  const macroImpacts = Array.isArray(report?.macroImpacts) ? report.macroImpacts : null;
  const symbolImpacts = Array.isArray(report?.symbolImpacts) ? report.symbolImpacts : null;
  const safeSymbolImpacts = (symbolImpacts ?? []).filter(isRecord).filter(item => safeSummary(
    item, resolveReferences(record, item, cutoff), reportGate, cutoff));
  const allSymbols = [...new Set(safeSymbolImpacts.map(item => item.symbol)
    .filter(value => typeof value === 'string' && value.length > 0))];
  const selectedSymbol = allSymbols.includes(state.selectedSymbol) ? state.selectedSymbol : null;
  const visibleImpacts = selectedSymbol ? safeSymbolImpacts.filter(item => item.symbol === selectedSymbol) : safeSymbolImpacts;
  const evidenceCounts = new Map();
  for (const row of Array.isArray(record.evidence) ? record.evidence : []) {
    evidenceCounts.set(row?.evidenceId, (evidenceCounts.get(row?.evidenceId) ?? 0) + 1);
  }
  const evidence = (errors.length ? [] : (Array.isArray(record.evidence) ? record.evidence : []))
    .filter(row => evidenceCounts.get(row?.evidenceId) === 1)
    .filter(row => timeEligibility(row, cutoff, {requireAvailable: true}).eligible);
  const macroSources = evidence.filter(row => evidenceKindGroup(row) === 'macro');
  const regularSources = evidence.filter(row => evidenceKindGroup(row) !== 'macro');
  const blockedReportMessage = reportGate.eligible ? '' : `<p class="s9-gap s9-report-gap" role="note">요약 본문과 영향은 표시하지 않았습니다: ${escapeHtml(reportGate.reason)}. 미래 정보 차단을 위해 report.asOf, report.availableAt 및 정확한 원문 ID 연결이 필요합니다.</p>`;
  const additionalChanges = changes?.slice(3) ?? [];
  const changeMarkup = changes === null
    ? '<p class="s9-empty-copy">핵심 변화 항목 미기록 · unverified</p>'
    : changes.length === 0 ? '<p class="s9-empty-copy">기록된 핵심 변화가 없습니다.</p>'
      : `<div class="s9-card-list">${changes.slice(0, 3).map((item, index) => renderKeyChange(item, index, record, cutoff, reportGate, state.selectedEvidence)).join('')}</div>
        ${additionalChanges.length ? `<details class="s9-more"><summary>추가 변화 기록 ${additionalChanges.length}건</summary><div class="s9-card-list">${additionalChanges.map((item, index) => renderKeyChange(item, index + 3, record, cutoff, reportGate, state.selectedEvidence)).join('')}</div></details>` : ''}`;
  const macroMarkup = macroImpacts === null
    ? '<p class="s9-empty-copy">거시 영향 자료 미기록 · unverified</p>'
    : macroImpacts.length ? `<div class="s9-impact-list">${macroImpacts.map((item, index) => renderMacroImpact(item, index, record, cutoff, reportGate, state.selectedEvidence)).join('')}</div>`
      : '<p class="s9-empty-copy">기록된 거시 영향이 없습니다.</p>';
  const symbolMarkup = symbolImpacts === null
    ? '<p class="s9-empty-copy">종목별 영향 자료 미기록 · unverified</p>'
    : visibleImpacts.length ? `<div class="s9-impact-list">${visibleImpacts.map((item, index) => renderSymbolImpact(item, index, record, cutoff, reportGate, state.selectedEvidence)).join('')}</div>`
      : '<p class="s9-empty-copy">선택 조건에 맞는 종목 영향 기록이 없습니다.</p>';
  const sourceMarkup = rows => rows.length
    ? rows.map(row => renderEvidenceSource(record, row, cutoff, state.selectedEvidence)).join('')
    : '<p class="s9-empty-copy">현재 기준 시각 이전에 사용 가능했다고 확인된 원문 자료가 없습니다.</p>';

  return `<section class="s9-market-intelligence" data-screen="market-intelligence" aria-labelledby="s9-title">
    <header class="s9-header">
      <div><p class="s9-eyebrow">09 / MARKET INTELLIGENCE</p><h2 id="s9-title">Market Intelligence</h2>
        <p>변화와 기록된 영향, 출처 원문을 분리해 확인합니다. 매매 신호나 새 판단은 만들지 않습니다.</p></div>
      <div class="s9-header-meta"><span class="s9-state" data-state="${escapeHtml(record.availability ?? 'unverified')}">${escapeHtml(availabilityLabel(record.availability))}</span>
        <span class="s9-asof">화면 기준 시각 · <time>${escapeHtml(cutoffLabel)}</time></span></div>
    </header>
    ${renderAvailability(record)}
    ${errors.length ? `<p class="s9-gap" role="alert">S3 계약 오류 · ${errors.map(escapeHtml).join(' · ')}. 원문과 요약은 검증 전 표시하지 않습니다.</p>` : ''}
    <section class="s9-section s9-priority" aria-labelledby="s9-changes-heading">
      <div class="s9-section-heading"><div><p class="s9-eyebrow">WHAT CHANGED</p><h3 id="s9-changes-heading">기준 시각의 핵심 변화와 후속 확인</h3></div>
        <span class="s9-count">최대 3건 우선</span></div>
      ${!reportGate.eligible ? blockedReportMessage : ''}
      ${changeMarkup}
      ${report ? `<div class="s9-report-meta"><strong>요약 자료 시각</strong>${reportTimes(report)}${recencyBadge(report.availableAt, cutoff)}</div>` : ''}
    </section>
    <div class="s9-two-column">
      <section class="s9-section" aria-labelledby="s9-macro-heading">
        <div class="s9-section-heading"><div><p class="s9-eyebrow">MACRO</p><h3 id="s9-macro-heading">거시 환경</h3></div></div>
        ${!reportGate.eligible ? '' : macroMarkup}
        <div class="s9-observations"><h4>거시 원문 관측</h4><p>관측 사실은 보고서 요약과 별도로 표시합니다.</p><div class="s9-source-list">${sourceMarkup(macroSources)}</div></div>
      </section>
      <section class="s9-section" aria-labelledby="s9-symbol-heading">
        <div class="s9-section-heading"><div><p class="s9-eyebrow">SYMBOL IMPACT</p><h3 id="s9-symbol-heading">종목별 영향</h3></div></div>
        ${allSymbols.length > 1 ? `<div class="s9-symbol-filter" aria-label="종목 영향 필터">
          <button type="button" data-s9-action="select-symbol" data-symbol="" aria-pressed="${selectedSymbol === null}">전체</button>
          ${allSymbols.map(symbol => `<button type="button" data-s9-action="select-symbol" data-symbol="${escapeHtml(symbol)}" aria-pressed="${selectedSymbol === symbol}">${escapeHtml(symbol)}</button>`).join('')}
        </div>` : ''}
        ${!reportGate.eligible ? '' : symbolMarkup}
      </section>
    </div>
    <section class="s9-section" aria-labelledby="s9-sources-heading">
      <div class="s9-section-heading"><div><p class="s9-eyebrow">SOURCE REGISTER</p><h3 id="s9-sources-heading">원문 관측과 출처</h3>
        <p>요약은 연결된 원문 ID를 보존하며, 아래 원문은 요약과 분리해 표시합니다.</p></div>
        <span class="s9-count">확인 가능 ${evidence.length}건</span></div>
      ${gaps.afterCutoff ? `<p class="s9-gap" role="note">기준 시각 이후 발표·사용 가능·자료 기준 시간이 있는 원문 ${gaps.afterCutoff}건의 본문을 숨겼습니다.</p>` : ''}
      ${gaps.unknownTiming ? `<p class="s9-gap" role="note">사용 가능 시각을 확인할 수 없는 원문 ${gaps.unknownTiming}건은 근거와 본문에서 제외했습니다.</p>` : ''}
      ${gaps.missingCutoff ? `<p class="s9-gap" role="note">기준 시각이 없어 원문 ${gaps.missingCutoff}건을 당시 근거에 연결하지 않았습니다.</p>` : ''}
      ${gaps.ambiguous ? `<p class="s9-gap" role="note">중복 evidenceId가 있는 원문 ${gaps.ambiguous}건은 출처를 구분할 수 없어 본문과 연결에서 제외했습니다. ID · ${gaps.ambiguousIds.map(escapeHtml).join(' · ')}</p>` : ''}
      ${gaps.unknownRows.length ? `<div class="s9-source-list s9-excluded-list" aria-label="시간 확인이 필요한 출처">${gaps.unknownRows.map(row => renderExcludedEvidence(row.evidence, row.reason)).join('')}</div>` : ''}
      <div class="s9-source-groups">
        <section class="s9-source-group" aria-labelledby="s9-macro-source-heading"><h4 id="s9-macro-source-heading">거시 관측</h4><div class="s9-source-list">${sourceMarkup(macroSources)}</div></section>
        <section class="s9-source-group" aria-labelledby="s9-other-source-heading"><h4 id="s9-other-source-heading">뉴스·기타 원문</h4><div class="s9-source-list">${sourceMarkup(regularSources)}</div></section>
      </div>
    </section>
    ${record.provenance?.evidenceState === 'synthetic' ? '<p class="s9-warning">합성 픽스처입니다. 실제 시장 관측·투자 조언·매매 신호가 아닙니다.</p>' : ''}
    <p class="s9-footer">출처는 원본 ID와 기록된 시각으로만 연결합니다. 같은 날짜·종목으로 보완하거나 누락 값을 계산하지 않습니다.</p>
  </section>`;
}

/** Mount a read-only Market Intelligence screen into a host-owned element. */
export function mountMarketIntelligence(options = {}) {
  const {root, record = null, asOf, selectedSymbol = null, selectedEvidence = null,
    onSelectionChange = () => {}} = options;
  if (!root || typeof root.addEventListener !== 'function' || typeof root.removeEventListener !== 'function') {
    throw new TypeError('mountMarketIntelligence requires a DOM root element.');
  }
  const state = {record, asOf, hasAsOf: Object.hasOwn(options, 'asOf'), selectedSymbol,
    selectedEvidence: isRecord(selectedEvidence) ? {...selectedEvidence} : null,
    onSelectionChange: typeof onSelectionChange === 'function' ? onSelectionChange : () => {}};
  let destroyed = false;

  const render = () => {
    if (!destroyed) root.innerHTML = renderScreen(state);
  };
  const restoreFocus = (action, identity) => {
    if (typeof root.querySelectorAll !== 'function') return;
    const target = [...root.querySelectorAll('[data-s9-action]')]
      .find(item => item.dataset?.s9Action === action
        && Object.entries(identity).every(([key, value]) => item.dataset?.[key] === value));
    target?.focus?.();
  };
  const onClick = event => {
    if (destroyed) return;
    const button = event.target?.closest?.('[data-s9-action]');
    if (!button || button.disabled || (typeof root.contains === 'function' && !root.contains(button))) return;
    const wasFocused = root.ownerDocument?.activeElement === button;
    const action = button.dataset?.s9Action;
    if (action === 'select-symbol') {
      const symbol = button.dataset.symbol || null;
      state.selectedSymbol = state.selectedSymbol === symbol ? null : symbol;
      render();
      if (wasFocused) restoreFocus(action, {symbol: button.dataset.symbol ?? ''});
      state.onSelectionChange?.({symbol: state.selectedSymbol, evidence: state.selectedEvidence});
    } else if (action === 'select-evidence') {
      const selection = {sourceRecordId: button.dataset.sourceRecordId, evidenceId: button.dataset.evidenceId};
      if (!selection.sourceRecordId || !selection.evidenceId) return;
      state.selectedEvidence = selection;
      render();
      if (wasFocused) restoreFocus(action, {sourceRecordId: selection.sourceRecordId, evidenceId: selection.evidenceId});
      state.onSelectionChange?.({symbol: state.selectedSymbol, evidence: {...selection}});
    }
  };

  root.addEventListener('click', onClick);
  render();
  return Object.freeze({
    update(next = {}) {
      if (destroyed || !isRecord(next)) return;
      if (hasOwn(next, 'record')) state.record = next.record;
      if (hasOwn(next, 'asOf')) {
        state.asOf = next.asOf;
        state.hasAsOf = true;
      }
      if (hasOwn(next, 'selectedSymbol')) state.selectedSymbol = next.selectedSymbol;
      if (hasOwn(next, 'selectedEvidence')) state.selectedEvidence = isRecord(next.selectedEvidence) ? {...next.selectedEvidence} : null;
      if (hasOwn(next, 'onSelectionChange')) state.onSelectionChange = typeof next.onSelectionChange === 'function' ? next.onSelectionChange : () => {};
      render();
    },
    getState() {
      return {selectedSymbol: state.selectedSymbol, selectedEvidence: state.selectedEvidence ? {...state.selectedEvidence} : null,
        asOf: state.hasAsOf ? state.asOf : state.record?.asOf ?? null};
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      root.removeEventListener('click', onClick);
      root.innerHTML = '';
    },
  });
}
