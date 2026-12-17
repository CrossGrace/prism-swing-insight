import {validateAgenticCoverage, usableEvidenceForDecision} from '../../contracts/contract.mjs';

const EVIDENCE_LABELS = Object.freeze({
  observed: '관측 · observed',
  restored: '복원 · restored',
  synthetic: '합성 · synthetic',
  missing: '누락 · missing',
  unverified: '미검증 · unverified',
  invalid: '오류 · invalid',
});

const DECISION_STATE_LABELS = Object.freeze({
  present: '판단 기록 있음',
  missing: '판단 기록 없음',
  invalid: '판단 기록 오류',
  unverified: '판단 기록 미검증',
});

const DIFFERENCE_LABELS = Object.freeze({
  changed: '조정 기록 있음',
  unchanged: '변경 없음',
  missing_before: '기본값 기록 없음',
  missing_after: '적용값 기록 없음',
  missing_both: '기본값·적용값 기록 없음',
});

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function text(value, fallback = '기록 없음') {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function countText(value) {
  return Number.isInteger(value) && value >= 0 ? String(value) : '기록 없음';
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function evidenceLabel(value) {
  return EVIDENCE_LABELS[value] ?? EVIDENCE_LABELS.unverified;
}

function decisionStateLabel(decision) {
  if (decision?.referenceOnly) return '판단 원본 누락 · 참조 ID 있음';
  if (decision?.recordState === 'present' && decision.action === 'WAIT') return 'WAIT · 판단 기록 있음';
  return DECISION_STATE_LABELS[decision?.recordState] ?? DECISION_STATE_LABELS.unverified;
}

function readRun(run) {
  if (!isRecord(run) || typeof run.runId !== 'string' || !run.runId) {
    return {runId: null, decisions: [], plans: [], events: [], orders: []};
  }
  const sameRun = row => isRecord(row) && row.runId === run.runId;
  const decisions = (Array.isArray(run.decisions) ? run.decisions : []).filter(row => sameRun(row)
    && typeof row.decisionId === 'string' && row.decisionId);
  const plans = (Array.isArray(run.orderPlans) ? run.orderPlans : []).filter(row => sameRun(row)
    && typeof row.planId === 'string' && row.planId);
  const events = (Array.isArray(run.events) ? run.events : []).filter(row => sameRun(row)
    && row.executionMode === 'simulated' && typeof row.eventId === 'string' && row.eventId);
  const knownDecisionIds = new Set(decisions.map(row => row.decisionId));
  const referencedDecisionIds = new Set([...plans.map(row => row.decisionId), ...events.map(row => row.decisionId)]
    .filter(value => typeof value === 'string' && value));
  for (const decisionId of referencedDecisionIds) {
    if (knownDecisionIds.has(decisionId)) continue;
    decisions.push({
      decisionId, runId: run.runId, recordState: 'missing', action: null, mode: null,
      reason: null, differences: [], differencesState: 'missing', evidenceRefs: [],
      asOf: null, sentAt: null, completedAt: null, planIds: [], fillIds: [],
      provenance: {sourceId: 'unknown', sourceRecordId: null, evidenceState: 'missing'},
      referenceOnly: true,
    });
  }
  return {
    runId: run.runId,
    decisions,
    plans,
    events,
    orders: (Array.isArray(run.orders) ? run.orders : []).filter(row => sameRun(row)
      && row.executionMode === 'simulated' && typeof row.orderId === 'string' && row.orderId),
  };
}

function linkedRecords(run, decision) {
  const rows = readRun(run);
  if (!decision || decision.runId !== rows.runId) return {plans: [], events: [], orders: []};

  const declaredPlanIds = new Set(Array.isArray(decision.planIds) ? decision.planIds : []);
  const plans = rows.plans.filter(plan => plan.decisionId === decision.decisionId || declaredPlanIds.has(plan.planId));
  for (const plan of plans) declaredPlanIds.add(plan.planId);

  const declaredFillIds = new Set(Array.isArray(decision.fillIds) ? decision.fillIds : []);
  const seedEvents = rows.events.filter(event => event.decisionId === decision.decisionId
    || declaredFillIds.has(event.fillId) || declaredPlanIds.has(event.planId));
  const seedEventIds = new Set(seedEvents.map(event => event.eventId));
  const orderIds = new Set(seedEvents.map(event => event.orderId).filter(Boolean));
  const events = rows.events.filter(event => seedEventIds.has(event.eventId)
    || (event.signalEventId && seedEventIds.has(event.signalEventId))
    || (event.orderId && orderIds.has(event.orderId)));
  for (const event of events) if (event.orderId) orderIds.add(event.orderId);

  return {
    plans,
    events,
    orders: rows.orders.filter(order => orderIds.has(order.orderId)),
  };
}

function normalizeSelection(run, selection = {}) {
  const rows = readRun(run);
  const wanted = isRecord(selection) ? selection : {};
  const selectedEvent = rows.events.find(row => row.eventId === wanted.eventId) ?? null;
  const selectedPlan = rows.plans.find(row => row.planId === wanted.planId) ?? null;
  let decisionId = rows.decisions.some(row => row.decisionId === wanted.decisionId) ? wanted.decisionId : null;
  if (!decisionId) {
    const referencedId = selectedEvent?.decisionId ?? selectedPlan?.decisionId;
    if (rows.decisions.some(row => row.decisionId === referencedId)) decisionId = referencedId;
    else {
      const linked = rows.decisions.filter(row => selectedEvent
        && linkedRecords(run, row).events.some(event => event.eventId === selectedEvent.eventId));
      if (linked.length === 1) decisionId = linked[0].decisionId;
    }
  }
  const selectedDecisionRow = rows.decisions.find(row => row.decisionId === decisionId) ?? null;
  const relation = selectedDecisionRow ? linkedRecords(run, selectedDecisionRow) : null;
  let planId = selectedPlan?.planId ?? null;
  let eventId = selectedEvent?.eventId ?? null;
  if (selectedDecisionRow && !relation.plans.some(row => row.planId === planId)) planId = null;
  if (selectedDecisionRow && !relation.events.some(row => row.eventId === eventId)) eventId = null;
  if (planId && eventId && selectedEvent?.planId !== planId) planId = null;
  return {
    decisionId,
    planId,
    eventId,
  };
}

function selectedDecision(run, selection) {
  return readRun(run).decisions.find(row => row.decisionId === selection.decisionId) ?? null;
}

function safeAttribute(value) {
  return escapeHtml(value);
}

function recordTime(label, value) {
  if (typeof value !== 'string' || !value) return `<div><dt>${escapeHtml(label)}</dt><dd>기록 없음</dd></div>`;
  return `<div><dt>${escapeHtml(label)}</dt><dd><time datetime="${safeAttribute(value)}">${escapeHtml(value)}</time></dd></div>`;
}

function differenceValue(value) {
  if (value === null) return '기록 없음';
  if (typeof value === 'string') return value;
  return '값 형식 확인 필요';
}

function renderDifference(difference) {
  const label = DIFFERENCE_LABELS[difference.status] ?? '차이 상태 미확인';
  const before = differenceValue(difference.before);
  const after = differenceValue(difference.after);
  const sources = Array.isArray(difference.sourceRecordIds) ? difference.sourceRecordIds : [];
  return `<article class="s7-difference">
    <div class="s7-difference-heading"><strong>${escapeHtml(text(difference.field, '항목 미기록'))}</strong><span>${escapeHtml(label)}</span></div>
    <dl><div><dt>기본값</dt><dd>${escapeHtml(before)}${difference.unit ? ` <small>${escapeHtml(difference.unit)}</small>` : ''}</dd></div>
      <div><dt>적용값</dt><dd>${escapeHtml(after)}${difference.unit ? ` <small>${escapeHtml(difference.unit)}</small>` : ''}</dd></div></dl>
    ${sources.length ? `<p class="s7-source-ids">원본 ID · ${sources.map(escapeHtml).join(' · ')}</p>` : ''}
  </article>`;
}

function renderEvidence(decision, evidence) {
  const evidenceRefs = Array.isArray(decision?.evidenceRefs) ? decision.evidenceRefs : [];
  const evidenceRows = Array.isArray(evidence) ? evidence.filter(isRecord) : [];
  const check = usableEvidenceForDecision({...decision, evidenceRefs}, evidenceRows);
  const lateExcluded = check.issues.some(item => item.code === 'EVIDENCE_AFTER_ASOF');
  const missingAsOf = check.issues.some(item => item.code === 'DECISION_ASOF_MISSING');
  const items = check.items.map(item => {
    const title = text(item.title, item.evidenceId);
    const body = text(item.text, '근거 내용 기록 없음');
    return `<li><strong>${escapeHtml(title)}</strong><p>${escapeHtml(body)}</p>
      <small>${escapeHtml(item.evidenceId)} · ${escapeHtml(evidenceLabel(item.provenance?.evidenceState))}</small></li>`;
  }).join('');
  let note = '';
  if (lateExcluded) note = '<p class="s7-notice" role="status">판단 기준 시각 이후 사용 가능해진 근거는 제외했습니다.</p>';
  else if (missingAsOf) note = '<p class="s7-notice" role="status">판단 기준 시각이 없어 근거 사용 가능 여부를 확인할 수 없습니다.</p>';
  else if (!items) note = '<p class="s7-empty-copy">기준 시각 전에 사용 가능한 연결 근거가 없습니다.</p>';
  return `<ul class="s7-evidence-list">${items}</ul>${note}`;
}

function renderDecisionDetails(run, decision, evidence, selection) {
  if (!decision) return '<div class="s7-empty-state"><strong>판단 기록을 선택해 주세요.</strong><p>기록된 decision ID를 선택하면 해당 run에 속한 근거와 차이를 표시합니다.</p></div>';

  const isMissing = decision.recordState === 'missing';
  const isInvalid = decision.recordState === 'invalid';
  const canShowDecisionClaims = !isMissing && !isInvalid;
  const relation = linkedRecords(run, decision);
  const selectedEvent = readRun(run).events.find(event => event.eventId === selection.eventId) ?? null;
  const selectedPlan = relation.plans.find(plan => plan.planId === selection.planId) ?? null;
  const differences = canShowDecisionClaims && Array.isArray(decision.differences) ? decision.differences : [];
  const differencesState = decision.differencesState;
  const differenceContent = differences.length
    ? differences.map(renderDifference).join('')
    : differencesState === 'recorded'
      ? '<p class="s7-empty-copy">기록된 조정 차이가 없습니다.</p>'
      : '<p class="s7-empty-copy">조정 차이 기록 없음 · 변경 없음으로 해석하지 않습니다.</p>';
  const reasonRecord = canShowDecisionClaims && isRecord(decision.reason) ? decision.reason : null;
  const reason = reasonRecord ? text(reasonRecord.text) : null;
  const evidenceContent = canShowDecisionClaims ? renderEvidence(decision, evidence) : '';
  const provenance = isRecord(decision.provenance) ? decision.provenance : {};
  const sourceId = text(provenance.sourceRecordId, '원본 ID 미기록');
  const sourceName = text(provenance.sourceId, '출처 미기록');
  const coverage = isRecord(run?.coverage) ? run.coverage : null;
  const coverageCheck = coverage ? validateAgenticCoverage(coverage) : {valid: false};
  const canShowPerformance = coverageCheck.valid && coverage.state === 'eligible'
    && decision.recordState === 'present' && decision.provenance?.evidenceState === 'observed'
    && run?.provenance?.evidenceState === 'observed';
  const performance = canShowPerformance
    ? `<div class="s7-performance-values"><span>ON 수익률 · ${escapeHtml(text(coverage.onReturnPct))}</span><span>차이 · ${escapeHtml(text(coverage.differencePctPoints))}</span></div>`
    : '<p class="s7-empty-copy">ON 수익률과 차이는 미검증 상태로 유지합니다.</p>';
  const coverageCounts = coverage
    ? `<p class="s7-coverage-counts">기대 ${escapeHtml(countText(coverage.expectedSessions))} · 관측 ${escapeHtml(countText(coverage.verifiedObservedSessions))} · 누락 ${escapeHtml(countText(coverage.missingSessions))}</p>`
    : '<p class="s7-coverage-counts">세션 범위 기록 없음</p>';

  return `<div class="s7-detail-stack">
    <section class="s7-panel s7-source-panel" aria-labelledby="s7-source-heading">
      <div class="s7-panel-heading"><div><p class="s7-eyebrow">DECISION SOURCE</p><h3 id="s7-source-heading">판단 출처와 기준 시각</h3></div>
        <span class="s7-state" data-state="${safeAttribute(provenance.evidenceState ?? 'unverified')}">${escapeHtml(evidenceLabel(provenance.evidenceState))}</span></div>
      <dl class="s7-meta-grid"><div><dt>출처</dt><dd>${escapeHtml(sourceName)}</dd></div><div><dt>원본 레코드</dt><dd>${escapeHtml(sourceId)}</dd></div>
        <div><dt>기록된 모드</dt><dd>${escapeHtml(decision.mode === 'on' ? 'ON' : decision.mode === 'off' ? 'OFF' : '기록 없음')}</dd></div>
        ${recordTime('기준 시각', decision.asOf)}${recordTime('요청 시각', decision.sentAt)}${recordTime('완료 시각', decision.completedAt)}
        <div><dt>정책 해시</dt><dd class="s7-mono">${escapeHtml(text(decision.policyHash))}</dd></div>
      </dl>
    </section>
    <section class="s7-panel" aria-labelledby="s7-policy-heading">
      <div class="s7-panel-heading"><div><p class="s7-eyebrow">BASE POLICY → RECORDED CHANGE</p><h3 id="s7-policy-heading">기본 정책과 조정 차이</h3></div></div>
      <p class="s7-policy-version">기본 정책 버전 · <strong>${escapeHtml(text(run?.policyVersion))}</strong></p>
      <p class="s7-contract-gap">공통 RunDetail에는 기본 정책 입력 원문이 없습니다. 기록된 정책 버전과 판단 차이만 표시합니다.</p>
      ${isMissing ? `<p class="s7-empty-copy">${decision.referenceOnly ? '기록된 레코드 없이 다른 자료가 이 decision ID를 참조합니다. 판단 내용은 표시하지 않습니다.' : '판단 기록이 없어 조정 값을 표시하지 않습니다.'}</p>`
        : isInvalid ? '<p class="s7-empty-copy">오류가 표시된 판단의 조정 값은 표시하지 않습니다.</p>'
          : `<div class="s7-differences">${differenceContent}</div>`}
    </section>
    <section class="s7-panel" aria-labelledby="s7-evidence-heading">
      <div class="s7-panel-heading"><div><p class="s7-eyebrow">DECISION EVIDENCE</p><h3 id="s7-evidence-heading">기록된 판단과 근거</h3></div>
        <span class="s7-state" data-state="${safeAttribute(provenance.evidenceState ?? 'unverified')}">${escapeHtml(decisionStateLabel(decision))}</span></div>
      <p class="s7-action">행동 · <strong>${escapeHtml(canShowDecisionClaims ? text(decision.action) : '기록 없음')}</strong></p>
      ${reason ? `<blockquote>${escapeHtml(reason)}</blockquote><p class="s7-source-ids">사유 원본 필드 · ${escapeHtml(text(reasonRecord.sourceField))} · 원본 ID · ${escapeHtml(text(reasonRecord.sourceRecordId))}</p>`
        : '<p class="s7-empty-copy">판단 사유 기록 없음</p>'}
      ${canShowDecisionClaims ? evidenceContent : ''}
    </section>
    <section class="s7-panel" aria-labelledby="s7-plan-heading">
      <div class="s7-panel-heading"><div><p class="s7-eyebrow">RECORDED ORDER PLANS</p><h3 id="s7-plan-heading">기록된 모의 주문 계획</h3></div>
        <span class="s7-count">${relation.plans.length}건</span></div>
      ${relation.plans.length ? `<div class="s7-plan-list">${relation.plans.map(plan => renderPlan(plan, selection.planId === plan.planId)).join('')}</div>`
        : '<p class="s7-empty-copy">이 decision ID에 연결된 주문 계획 기록이 없습니다.</p>'}
      ${selectedPlan ? `<p class="s7-selected-note">선택한 plan ID · <span class="s7-mono">${escapeHtml(selectedPlan.planId)}</span></p>` : ''}
    </section>
    <section class="s7-panel" aria-labelledby="s7-execution-heading">
      <div class="s7-panel-heading"><div><p class="s7-eyebrow">SIMULATED ORDERS &amp; FILLS</p><h3 id="s7-execution-heading">모의 주문과 체결</h3></div>
        <span class="s7-count">${relation.orders.length}개 주문 · ${relation.events.filter(event => event.kind === 'fill').length}개 체결</span></div>
      ${renderExecution(relation.orders, relation.events, selection.eventId)}
      ${selectedEvent ? `<p class="s7-selected-note">선택한 event ID · <span class="s7-mono">${escapeHtml(selectedEvent.eventId)}</span></p>` : ''}
    </section>
    <section class="s7-panel s7-coverage-panel" aria-labelledby="s7-coverage-heading">
      <div class="s7-panel-heading"><div><p class="s7-eyebrow">${coverage?.expectedSessions === 62 ? '62-SESSION COVERAGE' : 'SESSION COVERAGE'}</p><h3 id="s7-coverage-heading">과거 성과 검증 상태</h3></div>
        <span class="s7-state" data-state="${safeAttribute(coverage?.state ?? 'unverified')}">${escapeHtml(coverage?.state === 'eligible' && canShowPerformance ? '검증 범위 있음' : '미검증')}</span></div>
      ${coverageCounts}
      ${performance}
    </section>
  </div>`;
}

function renderPlan(plan, selected) {
  const label = `${text(plan.action, '행동 기록 없음')} · ${text(plan.side, '방향 기록 없음')}`;
  return `<button class="s7-plan-row" type="button" data-s7-action="select-plan" data-plan-id="${safeAttribute(plan.planId)}" aria-pressed="${selected}">
    <span><strong>${escapeHtml(label)}</strong><small class="s7-mono">plan ${escapeHtml(plan.planId)} · decision ${escapeHtml(text(plan.decisionId))}</small></span>
    <span class="s7-plan-values"><span>가격 ${escapeHtml(text(plan.orderPrice))}</span><span>수량 ${escapeHtml(text(plan.quantity))}</span><span>${escapeHtml(plan.basis ?? '기준 미기록')}</span></span>
  </button>`;
}

function eventLabel(event) {
  const kind = {signal: '신호', submitted: '제출', accepted: '접수', fill: '체결', cancelled: '취소', expired: '만료', rejected: '거절'};
  const side = {buy: '매수', sell: '매도'};
  return `${side[event.side] ?? '방향 미기록'} ${kind[event.kind] ?? text(event.kind, '이벤트')}`;
}

function eventPrice(event) {
  const fields = {
    signal: ['signal', '신호가'],
    submitted: ['order', '주문가'],
    accepted: ['acceptedOrder', '접수 가격'],
    fill: ['fill', '체결가'],
  };
  const [field, label] = fields[event.kind] ?? [null, '가격'];
  return {label, value: field ? event.prices?.[field] : null};
}

function renderExecution(orders, events, selectedEventId) {
  if (!orders.length && !events.length) return '<p class="s7-empty-copy">이 decision ID에 연결된 모의 주문·체결 이벤트가 없습니다. WAIT와 판단 기록 누락은 별도로 표시합니다.</p>';
  const orderRows = orders.map(order => `<div class="s7-order-row"><span><strong>주문 ${escapeHtml(order.orderId)}</strong><small>${escapeHtml(text(order.side, '방향 미기록'))} · ${escapeHtml(text(order.status, '상태 미기록'))}</small></span>
    <span>제출 ${escapeHtml(text(order.submittedQuantity))} · 체결 ${escapeHtml(text(order.filledQuantity))} · 잔량 ${escapeHtml(text(order.remainingQuantity))}</span>
    <span class="s7-state" data-state="${safeAttribute(order.executionMode)}">모의</span></div>`).join('');
  const eventRows = events.map(event => {
    const price = eventPrice(event);
    return `<button class="s7-event-row" type="button" data-s7-action="select-event" data-event-id="${safeAttribute(event.eventId)}" aria-pressed="${selectedEventId === event.eventId}">
    <span><strong>${escapeHtml(eventLabel(event))}</strong><small class="s7-mono">event ${escapeHtml(event.eventId)} · fill ${escapeHtml(text(event.fillId))} · order ${escapeHtml(text(event.orderId))}</small><small>${escapeHtml(evidenceLabel(event.provenance?.evidenceState))} · ${escapeHtml(text(event.provenance?.sourceRecordId, event.eventId))}</small></span>
    <span>${escapeHtml(text(event.occurredAt))}</span><span>${escapeHtml(price.label)} ${escapeHtml(text(price.value))} · 수량 ${escapeHtml(text(event.quantity))}</span>
    <span>${escapeHtml(isRecord(event.reason) ? text(event.reason.text) : '사유 기록 없음')}</span>
  </button>`;
  }).join('');
  const orderRecordsMissing = events.some(event => event.orderId && !orders.some(order => order.orderId === event.orderId));
  const orderNotice = orderRecordsMissing
    ? '<p class="s7-notice" role="status">체결 이벤트가 가리키는 order ID의 모의 주문 레코드가 없습니다. 주문 값을 만들지 않았습니다.</p>' : '';
  return `<div class="s7-execution-list">${orderRows ? `<div class="s7-order-list" aria-label="기록된 모의 주문">${orderRows}</div>` : ''}
    ${orderNotice}
    ${eventRows ? `<div class="s7-event-list" aria-label="연결된 모의 실행 이벤트">${eventRows}</div>` : ''}</div>`;
}

function renderScreen(run, evidence, selection) {
  const rows = readRun(run);
  const runState = text(run?.state, 'unverified');
  const decisions = rows.decisions.map(decision => {
    const selected = selection.decisionId === decision.decisionId;
    const label = decision.action === 'WAIT' && decision.recordState === 'present'
      ? 'WAIT · 판단 기록 있음' : decisionStateLabel(decision);
    return `<button class="s7-decision-button" type="button" data-s7-action="select-decision" data-decision-id="${safeAttribute(decision.decisionId)}" aria-pressed="${selected}">
      <span class="s7-decision-main"><strong>${escapeHtml(label)}</strong><small class="s7-mono">decision ${escapeHtml(decision.decisionId)}</small></span>
      <span class="s7-decision-meta">${escapeHtml(text(decision.action, '행동 기록 없음'))} · ${escapeHtml(evidenceLabel(decision.provenance?.evidenceState))}</span>
    </button>`;
  }).join('');
  const decision = selectedDecision(run, selection);
  const stateLabel = runState === 'synthetic' ? '합성 fixture' : `run · ${runState}`;

  return `<section class="s7-agentic" aria-labelledby="s7-title" data-screen="agentic-decision">
    <header class="s7-header"><div><p class="s7-eyebrow">05 / AGENTIC DECISION</p><h2 id="s7-title">Agentic Decision</h2>
      <p>기록된 정책 버전, 판단 근거와 모의 실행을 ID로 연결합니다.</p></div>
      <span class="s7-state" data-state="${safeAttribute(runState)}">${escapeHtml(stateLabel)}</span></header>
    ${!rows.runId ? '<div class="s7-panel s7-empty-state"><strong>연결된 run이 없습니다.</strong><p>화면은 run 데이터를 입력받아 표시합니다. API 호출이나 판단 생성을 수행하지 않습니다.</p></div>' : `
      <dl class="s7-run-meta"><div><dt>run ID</dt><dd class="s7-mono">${escapeHtml(rows.runId)}</dd></div>
        <div><dt>종목 · 시장</dt><dd>${escapeHtml(text(run.symbol))} · ${escapeHtml(text(run.venue))}</dd></div>
        <div><dt>기본 정책 버전</dt><dd>${escapeHtml(text(run.policyVersion))}</dd></div>
        <div><dt>기록 시각</dt><dd>${escapeHtml(text(run.createdAt))}</dd></div></dl>
      <div class="s7-flow" aria-label="정책에서 모의 체결까지">
        <span>기본 정책</span><span aria-hidden="true">→</span><span>Agentic 판단</span><span aria-hidden="true">→</span><span>기록 차이</span><span aria-hidden="true">→</span><span>모의 주문·체결</span>
      </div>
      <div class="s7-layout">
        <aside class="s7-panel s7-decision-list-panel" aria-labelledby="s7-decision-list-heading">
          <div class="s7-panel-heading"><div><p class="s7-eyebrow">RECORDED DECISIONS</p><h3 id="s7-decision-list-heading">판단 기록</h3></div><span class="s7-count">${rows.decisions.length}건</span></div>
          ${decisions ? `<div class="s7-decision-list">${decisions}</div>` : '<p class="s7-empty-copy">이 run에 연결된 판단 기록이 없습니다.</p>'}
        </aside>
        <main class="s7-detail" aria-live="polite">${renderDecisionDetails(run, decision, evidence, selection)}</main>
      </div>
      <p class="s7-footer-note">동일 날짜나 종목으로 레코드를 합치지 않습니다. 모의 이벤트는 recorded ID 관계가 있을 때만 연결합니다.</p>`}
  </section>`;
}

/** Mount the read-only S7 screen into a host-owned element. */
export function mountAgenticDecision({
  root,
  run = null,
  evidence = [],
  selection = {},
  onSelectionChange = () => {},
} = {}) {
  if (!root || typeof root.addEventListener !== 'function' || typeof root.removeEventListener !== 'function') {
    throw new TypeError('mountAgenticDecision requires a DOM root element.');
  }

  const state = {run, evidence: Array.isArray(evidence) ? evidence : [], selection: normalizeSelection(run, selection), onSelectionChange};
  let destroyed = false;
  const render = () => { if (!destroyed) root.innerHTML = renderScreen(state.run, state.evidence, state.selection); };
  const restoreFocus = (action, key, value) => {
    if (typeof root.querySelectorAll !== 'function') return;
    const target = [...root.querySelectorAll('[data-s7-action]')]
      .find(item => item.dataset?.s7Action === action && item.dataset?.[key] === value);
    target?.focus?.();
  };
  const publishSelection = (next, clickedButton) => {
    const shouldRestoreFocus = root.ownerDocument?.activeElement === clickedButton;
    const action = clickedButton.dataset?.s7Action;
    const key = action === 'select-decision' ? 'decisionId' : action === 'select-plan' ? 'planId' : 'eventId';
    const value = clickedButton.dataset?.[key];
    state.selection = normalizeSelection(state.run, next);
    render();
    if (shouldRestoreFocus) restoreFocus(action, key, value);
    if (typeof state.onSelectionChange === 'function') state.onSelectionChange({...state.selection});
  };
  const onClick = event => {
    if (destroyed) return;
    const button = event.target?.closest?.('[data-s7-action]');
    if (!button || (typeof root.contains === 'function' && !root.contains(button))) return;
    const action = button.dataset?.s7Action;
    const rows = readRun(state.run);
    if (action === 'select-decision') {
      const decision = rows.decisions.find(row => row.decisionId === button.dataset.decisionId);
      if (decision) publishSelection({decisionId: decision.decisionId, planId: null, eventId: null}, button);
    } else if (action === 'select-plan') {
      const plan = rows.plans.find(row => row.planId === button.dataset.planId);
      if (!plan) return;
      const linkedDecision = rows.decisions.filter(row => row.decisionId === plan.decisionId);
      publishSelection({decisionId: linkedDecision.length === 1 ? linkedDecision[0].decisionId : null,
        planId: plan.planId, eventId: null}, button);
    } else if (action === 'select-event') {
      const selectedEvent = rows.events.find(row => row.eventId === button.dataset.eventId);
      if (!selectedEvent) return;
      const candidates = rows.decisions.filter(row => linkedRecords(state.run, row).events.some(item => item.eventId === selectedEvent.eventId));
      const decisionId = candidates.length === 1 ? candidates[0].decisionId : null;
      publishSelection({decisionId, planId: selectedEvent.planId, eventId: selectedEvent.eventId}, button);
    }
  };

  root.addEventListener('click', onClick);
  render();
  return Object.freeze({
    update(next = {}) {
      if (destroyed || !isRecord(next)) return;
      if (Object.hasOwn(next, 'run')) state.run = next.run;
      if (Object.hasOwn(next, 'evidence')) state.evidence = Array.isArray(next.evidence) ? next.evidence : [];
      if (Object.hasOwn(next, 'onSelectionChange')) state.onSelectionChange = next.onSelectionChange;
      state.selection = normalizeSelection(state.run, Object.hasOwn(next, 'selection') ? next.selection : state.selection);
      render();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      root.removeEventListener('click', onClick);
      root.innerHTML = '';
    },
  });
}

export {linkedRecords as getDecisionLinkedRecords};
