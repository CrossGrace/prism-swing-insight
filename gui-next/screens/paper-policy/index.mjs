import {createPrismChart, formatExchangeTime, PAPER_POLICY_MARKER_COLORS} from '../../chart/index.mjs';
import {validateCandleSeries, validateTradeEvents} from '../../contracts/contract.mjs';

export const PAPER_POLICY_STYLESHEET = new URL('./styles.css', import.meta.url).href;

const EVIDENCE_LABELS = Object.freeze({
  observed: '관측 · observed',
  restored: '복원 · restored',
  synthetic: '합성 · synthetic',
  missing: '누락 · missing',
  unverified: '미검증 · unverified',
  invalid: '오류 · invalid',
});

const EVENT_LABELS = Object.freeze({
  signal: '신호',
  submitted: '주문 제출',
  accepted: '주문 접수',
  fill: '모의 체결',
  cancelled: '취소',
  expired: '만료',
  rejected: '거절',
});

const ORDER_STATUS_LABELS = Object.freeze({
  submitted: '제출', accepted: '접수', partially_filled: '부분 체결', filled: '체결',
  cancelled: '취소', expired: '만료', rejected: '거절',
});

const TIMEFRAMES = new Set(['1m', '1d', '1w']);

export const PAPER_POLICY_CHART_OPTIONS = Object.freeze({
  layout: {background: {type: 'solid', color: '#111820'}, textColor: '#c3ced8'},
  grid: {vertLines: {color: '#27333e'}, horzLines: {color: '#27333e'}},
  rightPriceScale: {borderColor: '#33414c'},
  timeScale: {borderColor: '#33414c'},
  crosshair: {
    vertLine: {color: '#607485', labelBackgroundColor: '#273948'},
    horzLine: {color: '#607485', labelBackgroundColor: '#273948'},
  },
});

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function display(value) {
  return typeof value === 'string' && value.length > 0 ? escapeHtml(value) : '기록 없음';
}

function evidenceLabel(value) {
  return EVIDENCE_LABELS[value] ?? '확인 불가 · unavailable';
}

function envelopeData(envelope, resource) {
  if (envelope?.error) throw new Error(envelope.error.code ?? 'SOURCE_ERROR');
  if (envelope?.contractVersion !== 'prism-gui-v1' || envelope?.resource !== resource
      || envelope?.meta?.readOnly !== true || !EVIDENCE_LABELS[envelope?.meta?.sourceState]) {
    throw new Error('READ_MODEL_CONTRACT_MISMATCH');
  }
  return {data: envelope.data, sourceState: envelope.meta.sourceState};
}

function validSummary(row) {
  return row && typeof row === 'object' && typeof row.runId === 'string' && row.runId.length > 0;
}

function runSummaryVersion(row) {
  if (typeof row.policyVersion === 'string' && row.policyVersion.length > 0) return row.policyVersion;
  return null;
}

function priceFor(event, field) {
  return event?.prices?.[field] ?? null;
}

function eventPriceField(event) {
  if (event.kind === 'signal') return 'signal';
  if (event.kind === 'submitted') return 'order';
  if (event.kind === 'accepted') return 'acceptedOrder';
  if (event.kind === 'fill') return 'fill';
  return null;
}

function eventState(event) {
  if (event?.status && event.status !== 'recorded') return event.status + ' · ' + evidenceLabel(event.provenance?.evidenceState);
  return evidenceLabel(event?.provenance?.evidenceState);
}

function routeState(route, run, event, timeframe) {
  const routedEvent = event?.identityState === 'source' ? event : null;
  return {
    tabId: 'paper-policy',
    symbol: run?.symbol ?? route.symbol ?? null,
    policyVersion: run?.policyVersion ?? route.policyVersion ?? null,
    runId: run?.runId ?? route.runId ?? null,
    sessionDate: routedEvent?.sessionDate ?? (event ? null : route.sessionDate ?? null),
    eventId: routedEvent?.eventId ?? (event ? null : route.eventId ?? null),
    decisionId: event ? routedEvent?.decisionId ?? null : route.decisionId ?? null,
    planId: event ? routedEvent?.planId ?? null : route.planId ?? null,
    timeframe,
    mode: route.mode ?? null,
    subview: route.subview ?? 'runs',
  };
}

/**
 * Keep chart/list identity on the exact source event ID. Timestamp and price are
 * never used to choose an event. A coincident chart marker remains a group until
 * the user chooses one of its event IDs.
 */
export function createPaperPolicySelectionController({
  events,
  chart = null,
  run = null,
  route = {},
  onSelection = () => {},
  onRouteChange = () => {},
} = {}) {
  if (!Array.isArray(events) || typeof onSelection !== 'function' || typeof onRouteChange !== 'function') {
    throw new TypeError('A canonical event list and selection callbacks are required.');
  }
  const eventsById = new Map();
  for (const event of events) {
    if (!event || typeof event.eventId !== 'string' || !event.eventId || eventsById.has(event.eventId)) {
      throw new TypeError('Paper review requires unique source event IDs.');
    }
    eventsById.set(event.eventId, event);
  }

  let selectedEventId = null;
  let groupEventIds = [];
  let groupChartBucket = null;

  function selectEvent(eventId, origin, {emitRoute = true, moveChart = false} = {}) {
    const event = eventsById.get(eventId);
    if (!event) return false;
    selectedEventId = eventId;
    groupEventIds = [];
    groupChartBucket = null;
    if (moveChart) chart?.selectEventFromList?.(eventId);
    const selection = {kind: 'event', eventId, event, origin};
    onSelection(selection);
    if (emitRoute) {
      const linkedEvent = event.identityState === 'source' ? event : null;
      if (!linkedEvent) {
        route.eventId = null;
        route.sessionDate = null;
        route.decisionId = null;
        route.planId = null;
      }
      onRouteChange(routeState(route, run, linkedEvent, route.timeframe ?? '1m'));
    }
    return selection;
  }

  return {
    get selectedEventId() { return selectedEventId; },
    get selectedEvent() { return selectedEventId === null ? null : eventsById.get(selectedEventId); },
    get groupEventIds() { return [...groupEventIds]; },
    get groupChartBucket() { return groupChartBucket; },
    selectFromList(eventId, options = {}) { return selectEvent(eventId, 'list', {...options, moveChart: true}); },
    selectGroupChoice(eventId, options = {}) {
      if (!groupEventIds.includes(eventId)) return false;
      return selectEvent(eventId, 'chart-group', {...options, moveChart: true});
    },
    selectFromChart(selection) {
      if (selection?.kind === 'group') {
        const knownIds = [...new Set(selection.eventIds ?? [])].filter(eventId => eventsById.has(eventId));
        selectedEventId = null;
        groupEventIds = knownIds;
        groupChartBucket = selection.chartBucket ? {...selection.chartBucket} : null;
        chart?.clearSelection?.();
        onSelection({
          kind: 'group',
          eventIds: [...knownIds],
          events: knownIds.map(id => eventsById.get(id)),
          chartBucket: groupChartBucket,
        });
        return {kind: 'group', eventIds: [...knownIds], chartBucket: groupChartBucket};
      }
      if (selection?.kind === 'event') return selectEvent(selection.eventId, 'chart');
      return false;
    },
    selectInitial(eventId) { return selectEvent(eventId, 'route', {emitRoute: false, moveChart: true}); },
    clear() {
      const hadSelection = selectedEventId !== null || groupEventIds.length > 0;
      selectedEventId = null;
      groupEventIds = [];
      groupChartBucket = null;
      chart?.clearSelection?.();
      return hadSelection;
    },
  };
}

function shellMarkup() {
  return `
    <section class="pp-screen" data-paper-policy-root aria-labelledby="pp-title">
      <header class="pp-heading">
        <div><p class="pp-eyebrow">PAPER POLICY / RUN REVIEW</p><h2 id="pp-title">정책 버전과 모의 실행 복기</h2>
          <p>저장된 정책 버전과 실행 기록을 분리해 보고, 원본 eventId로 거래 근거를 확인합니다.</p></div>
        <span class="pp-state" data-pp-role="source-state">자료 대기 · unavailable</span>
      </header>

      <div class="pp-selection-grid">
        <section class="pp-card" aria-labelledby="pp-policy-heading">
          <div class="pp-card-heading"><div><p class="pp-eyebrow">POLICY REFERENCE</p><h3 id="pp-policy-heading">정책 버전</h3></div></div>
          <label class="pp-field">실행 기록의 정책 버전
            <select data-pp-role="policy-version" aria-label="정책 버전 선택" disabled></select>
          </label>
          <p class="pp-unavailable" data-pp-role="policy-definition">정책 정의 자료 · unavailable</p>
        </section>
        <section class="pp-card" aria-labelledby="pp-run-heading">
          <div class="pp-card-heading"><div><p class="pp-eyebrow">SAVED SIMULATION</p><h3 id="pp-run-heading">모의 실행</h3></div>
            <span class="pp-state" data-pp-role="run-state">실행 대기 · unavailable</span></div>
          <label class="pp-field">저장된 실행 선택
            <select data-pp-role="run-select" aria-label="저장된 모의 실행 선택" disabled></select>
          </label>
          <p class="pp-muted" data-pp-role="run-summary">실행 기록을 조회하지 않았습니다.</p>
        </section>
      </div>

      <div class="pp-review-grid">
        <div class="pp-review-main">
          <section class="pp-card pp-chart-card" aria-labelledby="pp-chart-heading">
            <div class="pp-card-heading"><div><p class="pp-eyebrow">CANDLE REVIEW</p><h3 id="pp-chart-heading">캔들과 기록된 신호·체결</h3></div>
              <label class="pp-field pp-timeframe">봉 간격
                <select data-pp-role="timeframe" aria-label="차트 봉 간격" disabled>
                  <option value="1m">1분</option><option value="1d">일봉</option><option value="1w">주봉</option>
                </select>
              </label></div>
            <div class="pp-chart-frame">
              <div class="pp-chart-host" data-pp-role="chart" aria-label="선택한 모의 실행의 캔들 차트"></div>
              <div class="pp-chart-label-layer" data-pp-role="chart-labels" role="group"
                aria-label="캔들에 기록된 신호와 모의 체결 선택"></div>
            </div>
            <ul class="pp-chart-legend" aria-label="차트 기호 안내">
              <li><span class="pp-chart-legend-icon pp-buy-icon" aria-hidden="true">↑</span><span>매수 체결</span></li>
              <li><span class="pp-chart-legend-icon pp-sell-icon" aria-hidden="true">↓</span><span>매도 체결</span></li>
              <li><span class="pp-chart-legend-icon pp-signal-icon" aria-hidden="true">○</span><span>매수·매도 신호</span></li>
              <li><span class="pp-chart-legend-icon pp-order-icon" aria-hidden="true">◇</span><span>주문 단계는 아래 원장</span></li>
              <li><span class="pp-chart-legend-evidence">합성·복원 상태는 라벨에 표시</span></li>
            </ul>
            <p class="pp-chart-state" data-pp-role="chart-state">캔들 자료 · unavailable</p>
          </section>

          <div class="pp-ledger-grid">
            <section class="pp-card" aria-labelledby="pp-trades-heading">
              <div class="pp-card-heading"><div><p class="pp-eyebrow">TRADE EVENTS</p><h3 id="pp-trades-heading">신호와 체결</h3></div>
                <span class="pp-count" data-pp-role="trade-count">0건</span></div>
              <div class="pp-event-list" data-pp-role="trade-list" aria-live="polite"></div>
            </section>
            <section class="pp-card" aria-labelledby="pp-orders-heading">
              <div class="pp-card-heading"><div><p class="pp-eyebrow">ORDER EVENTS</p><h3 id="pp-orders-heading">주문 단계</h3></div>
                <span class="pp-count" data-pp-role="order-event-count">0건</span></div>
              <div class="pp-event-list" data-pp-role="order-event-list" aria-live="polite"></div>
            </section>
          </div>

        <section class="pp-card pp-plan-card" aria-labelledby="pp-plan-heading">
          <div class="pp-card-heading"><div><p class="pp-eyebrow">RECORDED ORDER PLANS</p><h3 id="pp-plan-heading">기록된 주문 계획</h3></div></div>
          <div class="pp-plan-list" data-pp-role="plans"></div>
        </section>

          <section class="pp-card pp-order-table-card" aria-labelledby="pp-order-table-heading">
            <div class="pp-card-heading"><div><p class="pp-eyebrow">ORDER SUMMARY</p><h3 id="pp-order-table-heading">주문별 수량과 상태</h3></div></div>
            <div class="pp-table-wrap"><table><thead><tr><th scope="col">주문 ID</th><th scope="col">상태</th>
              <th scope="col">제출 수량</th><th scope="col">체결 수량</th><th scope="col">잔여 수량</th></tr></thead>
              <tbody data-pp-role="orders"></tbody></table></div>
          </section>
        </div>

        <aside class="pp-card pp-detail-card" aria-labelledby="pp-detail-heading" aria-live="polite">
          <div class="pp-card-heading"><div><p class="pp-eyebrow">SELECTED SOURCE RECORD</p><h3 id="pp-detail-heading">선택 거래 상세</h3></div></div>
          <div data-pp-role="detail"><p class="pp-muted">거래를 선택하지 않았습니다.</p></div>
        </aside>
      </div>
    </section>`;
}

function eventButton(event, selectedEventId, label) {
  const eventId = escapeHtml(event.eventId);
  const eventType = escapeHtml(EVENT_LABELS[event.kind] ?? '확인 불가 · unavailable');
  const price = priceFor(event, eventPriceField(event));
  const time = event.occurredAt ?? '시각 기록 없음';
  const detail = [event.side === 'buy' ? '매수' : event.side === 'sell' ? '매도' : '방향 기록 없음',
    price === null ? '가격 기록 없음' : price,
    typeof event.quantity === 'string' ? event.quantity : '수량 기록 없음'].join(' · ');
  return `<button class="pp-event" type="button" data-pp-action="select-event" data-event-id="${eventId}"
      aria-pressed="${String(event.eventId === selectedEventId)}">
      <span class="pp-event-top"><strong>${eventType}</strong><span>${escapeHtml(eventState(event))}</span></span>
      <span class="pp-event-id">${eventId}</span><span class="pp-event-meta">${escapeHtml(time)} · ${escapeHtml(detail)}</span>
      ${label ? `<span class="pp-event-meta">${escapeHtml(label)}</span>` : ''}
    </button>`;
}

function renderGroupChoices(eventIds, events = [], chartBucket = null) {
  if (!eventIds.length) return '';
  const eventsById = new Map(events.map(event => [event.eventId, event]));
  let bucketTime = null;
  if (chartBucket?.time !== undefined) {
    try {
      bucketTime = formatExchangeTime(chartBucket.time, chartBucket.timeZone);
    } catch {
      bucketTime = null;
    }
  }
  const location = bucketTime && typeof chartBucket?.priceText === 'string'
    ? `차트 봉 ${bucketTime} · 표시 가격 ${chartBucket.priceText}`
    : '같은 차트 봉·표시 가격 위치';
  return `<section class="pp-group-choice" aria-label="같은 차트 위치의 이벤트 선택">
    <p>${escapeHtml(location)}에 놓인 기록 ${eventIds.length}건입니다. 표식 위치와 원본 발생 시각은 별도 기준입니다.</p>
    <div>${eventIds.map(id => `<button type="button" data-pp-action="group-choice" data-event-id="${escapeHtml(id)}">
      <span>${escapeHtml(id)}</span><small>원본 발생 시각 · ${display(eventsById.get(id)?.occurredAt ?? null)}</small>
    </button>`).join('')}</div>
  </section>`;
}

function agenticEffectMarkup(event, run) {
  if (event.identityState !== 'source') return '<p class="pp-unavailable">display-only ID · Agentic 효과 연결 불가 · unavailable</p>';
  if (event.runId !== run?.runId) return '<p class="pp-unavailable">같은 실행의 Agentic 효과 연결 · unavailable</p>';
  if (!Array.isArray(run?.decisions)) return '<p class="pp-unavailable">Agentic 판단 기록 · unavailable</p>';
  const decisions = run.decisions.filter(row => row?.runId === run.runId
    && ((typeof event.decisionId === 'string' && row.decisionId === event.decisionId)
      || (typeof event.fillId === 'string' && Array.isArray(row.fillIds) && row.fillIds.includes(event.fillId))));
  if (!decisions.length) return '<p class="pp-unavailable">연결된 Agentic 효과 원본 없음 · unavailable</p>';
  return decisions.map(decision => {
    if (decision.recordState === 'missing') return `<div class="pp-agentic-effect"><strong>${escapeHtml(decision.decisionId)}</strong><p class="pp-unavailable">Agentic 판단 원본 누락 · missing</p></div>`;
    if (decision.recordState !== 'present') {
      return `<div class="pp-agentic-effect"><strong>${escapeHtml(decision.decisionId)}</strong><p class="pp-unavailable">Agentic 판단 상태 · ${escapeHtml(decision.recordState ?? 'unavailable')}</p></div>`;
    }
    const reason = typeof decision.reason?.text === 'string' && decision.reason.text.length > 0
      ? `<p class="pp-reason-text">${escapeHtml(decision.reason.text)}</p>`
      : decision.reason === null
        ? '<p class="pp-unavailable">Agentic 판단 이유 없음 · missing</p>'
        : '<p class="pp-unavailable">Agentic 판단 이유 · unavailable</p>';
    const differences = decision.differencesState === 'missing'
      ? '<p class="pp-unavailable">정책 변경 기록 · missing</p>'
      : Array.isArray(decision.differences)
        ? decision.differences.length
          ? `<ul class="pp-agentic-differences">${decision.differences.map(item => `<li>
              <strong>${escapeHtml(item.field ?? '항목 unavailable')}</strong>
              <span>${escapeHtml(item.before ?? '기록 없음')} → ${escapeHtml(item.after ?? '기록 없음')}</span>
              <small>${escapeHtml(item.status ?? '상태 unavailable')}</small>
            </li>`).join('')}</ul>`
          : '<p class="pp-muted">기록된 정책 차이 없음 · 확인된 0건</p>'
        : '<p class="pp-unavailable">정책 변경 기록 · unavailable</p>';
    return `<div class="pp-agentic-effect">
      <strong>${escapeHtml(decision.decisionId)}</strong>
      <p class="pp-agentic-action">기록 동작 · <strong>${display(decision.action)}</strong> · ${escapeHtml(evidenceLabel(decision.provenance?.evidenceState))}</p>
      ${reason}${differences}
    </div>`;
  }).join('');
}

function renderSelectedEvent(event, groupEventIds, run, chartBucket = null) {
  if (!event) {
    const group = renderGroupChoices(groupEventIds, run?.events ?? [], chartBucket);
    return group || '<p class="pp-muted">거래를 선택하지 않았습니다.</p>';
  }
  const reason = event.reason;
  const hasRecordedReason = typeof reason?.text === 'string' && reason.text.length > 0
    && typeof reason.sourceRecordId === 'string' && reason.sourceRecordId.length > 0
    && typeof reason.sourceField === 'string' && reason.sourceField.length > 0;
  const reasonMarkup = hasRecordedReason
    ? `<p class="pp-reason-text">${escapeHtml(reason.text)}</p><p class="pp-source-id">사유 원본 · ${escapeHtml(reason.sourceRecordId)} · ${escapeHtml(reason.sourceField)}</p>`
    : reason === null
      ? '<p class="pp-unavailable">기록된 판단 이유 없음 · missing</p>'
      : '<p class="pp-unavailable">판단 이유의 원본 연결 · unavailable</p>';
  const priceRows = [
    ['신호가', event.prices?.signal], ['주문가', event.prices?.order], ['접수 가격', event.prices?.acceptedOrder],
    ['기준가', event.prices?.reference], ['체결가', event.prices?.fill], ['슬리피지', event.prices?.slippage],
    ['수수료', event.prices?.fee], ['세금', event.prices?.tax],
  ].map(([label, value]) => `<div><dt>${label}</dt><dd>${display(value)}</dd></div>`).join('');
  const decisionMarkup = event.identityState !== 'source'
    ? '<p class="pp-unavailable">display-only ID · Agentic 판단 연결 불가 · unavailable</p>'
    : typeof event.decisionId === 'string' && event.decisionId.length > 0
      ? `<button class="pp-decision-link" type="button" data-pp-action="navigate-agentic"
          data-event-id="${escapeHtml(event.eventId)}">같은 판단 보기 · ${escapeHtml(event.decisionId)}</button>`
      : '<p class="pp-unavailable">판단 연결 ID 없음 · unavailable</p>';
  const fillId = typeof event.fillId === 'string' ? event.fillId : null;
  const orderId = typeof event.orderId === 'string' ? event.orderId : null;
  return `<div class="pp-selected-record">
    <span class="pp-state">${escapeHtml(EVENT_LABELS[event.kind] ?? '확인 불가 · unavailable')} · ${escapeHtml(eventState(event))}</span>
    <dl class="pp-detail-list">
      <div><dt>eventId</dt><dd>${display(event.eventId)}</dd></div>
      <div><dt>ID 상태</dt><dd>${event.identityState === 'source' ? '원본 ID' : 'display-only · 연결 불가'}</dd></div>
      <div><dt>원본 시각</dt><dd>${display(event.occurredAt)}</dd></div>
      <div><dt>기준</dt><dd>${display(event.basis)}</dd></div>
      <div><dt>체결 ID</dt><dd>${display(fillId)}</dd></div>
      <div><dt>주문 ID</dt><dd>${display(orderId)}</dd></div>
      <div><dt>수량</dt><dd>${display(event.quantity)}</dd></div>
      <div><dt>잔여 수량</dt><dd>${display(event.remainingQuantity)}</dd></div>
      <div><dt>정확한 봉 연결</dt><dd>${display(event.barRef)}</dd></div>
    </dl>
    <h4>기록 가격</h4><dl class="pp-detail-list pp-price-list">${priceRows}</dl>
    <h4>기록된 판단 이유</h4>${reasonMarkup}
    <h4>기록된 Agentic 효과</h4>${agenticEffectMarkup(event, run)}
    <h4>Agentic 판단 연결</h4>${decisionMarkup}
    ${renderGroupChoices(groupEventIds, run?.events ?? [], chartBucket)}
  </div>`;
}

function orderEventMarkup(events, selectedEventId) {
  if (!events.length) return '<p class="pp-muted">주문 단계 이벤트 없음 · 원본 목록 기준</p>';
  return events.map(event => eventButton(event, selectedEventId,
    `orderId ${event.orderId ?? '기록 없음'} · eventId 유지`)).join('');
}

function orderRowsMarkup(orders, state) {
  if (!Array.isArray(orders)) return '<tr><td colspan="5">주문 기록 · unavailable</td></tr>';
  if (!orders.length && state === 'missing') return '<tr><td colspan="5">주문 자료 누락 · missing (0건으로 해석하지 않음)</td></tr>';
  if (!orders.length && state === 'unverified') return '<tr><td colspan="5">주문 자료 미검증 · unverified (0건으로 단정하지 않음)</td></tr>';
  if (!orders.length && state === 'recorded') return '<tr><td colspan="5">기록된 주문 없음 · 확인된 0건</td></tr>';
  if (!orders.length) return '<tr><td colspan="5">주문 자료 상태 미확인 · unverified (0건으로 단정하지 않음)</td></tr>';
  const stateNote = state === 'missing'
    ? '<tr><td colspan="5">일부 주문 자료 누락 · missing</td></tr>'
    : state === 'unverified' ? '<tr><td colspan="5">주문 자료 미검증 · unverified</td></tr>' : '';
  return stateNote + orders.map(order => `<tr><td>${display(order.orderId)}</td>
    <td>${escapeHtml(ORDER_STATUS_LABELS[order.status] ?? order.status ?? '상태 기록 없음 · unavailable')}</td>
    <td>${display(order.submittedQuantity)}</td><td>${display(order.filledQuantity)}</td>
    <td>${display(order.remainingQuantity)}</td></tr>`).join('');
}

function orderPlansMarkup(plans, state) {
  if (!Array.isArray(plans)) return '<p class="pp-muted">주문 계획 · unavailable</p>';
  if (!plans.length && state === 'missing') return '<p class="pp-muted">주문 계획 자료 누락 · missing (0건으로 해석하지 않음)</p>';
  if (!plans.length && state === 'unverified') return '<p class="pp-muted">주문 계획 자료 미검증 · unverified (0건으로 단정하지 않음)</p>';
  if (!plans.length && state === 'recorded') return '<p class="pp-muted">기록된 주문 계획 없음 · 확인된 0건</p>';
  if (!plans.length) return '<p class="pp-muted">주문 계획 자료 상태 미확인 · unverified (0건으로 단정하지 않음)</p>';
  return plans.map(plan => {
    const reason = plan.reason;
    const hasRecordedReason = typeof reason?.text === 'string' && reason.text.length > 0
      && typeof reason.sourceRecordId === 'string' && reason.sourceRecordId.length > 0
      && typeof reason.sourceField === 'string' && reason.sourceField.length > 0;
    const reasonText = hasRecordedReason
      ? `<p class="pp-plan-reason">${escapeHtml(reason.text)}</p><p class="pp-source-id">사유 원본 · ${escapeHtml(reason.sourceRecordId)} · ${escapeHtml(reason.sourceField)}</p>`
      : reason === null
        ? '<p class="pp-muted">기록된 계획 사유 없음 · missing</p>'
        : '<p class="pp-muted">계획 사유 원본 연결 · unavailable</p>';
    return `<article class="pp-plan">
      <div class="pp-plan-title"><strong>${display(plan.planId)}</strong><span>${escapeHtml(evidenceLabel(plan.provenance?.evidenceState))}</span></div>
      <dl class="pp-detail-list pp-plan-details">
        <div><dt>판단 ID</dt><dd>${display(plan.decisionId)}</dd></div>
        <div><dt>기준 / 방향</dt><dd>${display(plan.basis)} · ${display(plan.side)}</dd></div>
        <div><dt>기록 동작</dt><dd>${display(plan.action)}</dd></div>
        <div><dt>주문가 / 수량</dt><dd>${display(plan.orderPrice)} · ${display(plan.quantity)}</dd></div>
        <div><dt>작성 시각</dt><dd>${display(plan.createdAt)}</dd></div>
        <div><dt>활성 시각</dt><dd>${display(plan.activeAt)}</dd></div>
        <div><dt>유효 종료</dt><dd>${display(plan.validUntil)}</dd></div>
      </dl>
      ${reasonText}
    </article>`;
  }).join('');
}

function summarySourceText(state, count) {
  if (state === 'unavailable') return '연결 불가 · unavailable';
  return `${count}건 · ${evidenceLabel(state)}`;
}

/**
 * Mount the S5 screen in a dedicated host element. The injected read functions
 * return prism-gui-v1 envelopes and never trigger a simulation or write.
 */
export function mountPaperPolicy({
  root,
  api,
  initialRoute = {},
  chartFactory = createPrismChart,
  onRouteChange = () => {},
  onNavigateToDecision = () => {},
} = {}) {
  if (!root || typeof root.addEventListener !== 'function' || typeof root.querySelector !== 'function') {
    throw new TypeError('A dedicated DOM mount root is required.');
  }
  if (!api || typeof api.listRuns !== 'function' || typeof api.getRun !== 'function'
      || typeof api.getCandles !== 'function') {
    throw new TypeError('Read-only listRuns, getRun and getCandles functions are required.');
  }
  if (typeof chartFactory !== 'function' || typeof onRouteChange !== 'function'
      || typeof onNavigateToDecision !== 'function') {
    throw new TypeError('Chart and navigation callbacks must be functions.');
  }

  const route = {...initialRoute};
  let destroyed = false;
  let listController = null;
  let dataController = null;
  let dataGeneration = 0;
  let runs = [];
  let listSourceState = 'unavailable';
  let selectedPolicyVersion = typeof route.policyVersion === 'string' ? route.policyVersion : null;
  let selectedRunId = typeof route.runId === 'string' ? route.runId : null;
  let selectedEventId = null;
  let missingRouteEventId = typeof route.eventId === 'string' ? route.eventId : null;
  let run = null;
  let runSourceState = 'unavailable';
  let candleSeries = null;
  let candleSourceState = 'unavailable';
  let chartState = '캔들 자료 · unavailable';
  let chart = null;
  let chartCallbackGeneration = 0;
  let selection = null;
  let timeframe = TIMEFRAMES.has(route.timeframe) ? route.timeframe : '1m';
  const latestIntent = {
    eventId: typeof route.eventId === 'string' ? route.eventId : null,
    timeframe,
  };

  root.innerHTML = shellMarkup();

  const node = role => root.querySelector(`[data-pp-role="${role}"]`);
  const setHtml = (role, html) => { const target = node(role); if (target) target.innerHTML = html; };
  const setText = (role, value) => { const target = node(role); if (target) target.textContent = value; };
  const setDisabled = (role, disabled) => { const target = node(role); if (target) target.disabled = disabled; };

  function clearEventIntent() {
    latestIntent.eventId = null;
    missingRouteEventId = null;
    selectedEventId = null;
    route.eventId = null;
    route.sessionDate = null;
    route.decisionId = null;
    route.planId = null;
    selection?.clear();
  }

  function rejectDisplayOnlyRouteIntent(nextRun) {
    if (!missingRouteEventId) return false;
    const routedEvent = nextRun.events.find(event => event.eventId === missingRouteEventId);
    if (routedEvent?.identityState !== 'derived-display-only') return false;
    clearEventIntent();
    return true;
  }

  function visibleRuns() {
    return runs.filter(item => selectedPolicyVersion === null || runSummaryVersion(item) === selectedPolicyVersion);
  }

  function policyVersions() {
    const found = [];
    for (const item of runs) {
      const version = runSummaryVersion(item);
      if (version && !found.includes(version)) found.push(version);
    }
    if (selectedPolicyVersion && !found.includes(selectedPolicyVersion)) found.unshift(selectedPolicyVersion);
    return found;
  }

  function renderSelectors() {
    const versions = policyVersions();
    const knownVersions = new Set(runs.map(runSummaryVersion).filter(Boolean));
    const policySelect = node('policy-version');
    if (policySelect) {
      policySelect.innerHTML = versions.length
        ? versions.map(version => `<option value="${escapeHtml(version)}" ${version === selectedPolicyVersion ? 'selected' : ''}>${escapeHtml(version)}${knownVersions.has(version) ? '' : ' · 목록 확인 불가 · unavailable'}</option>`).join('')
        : '<option value="">정책 버전 · unavailable</option>';
      policySelect.disabled = versions.length === 0;
      if (selectedPolicyVersion) policySelect.value = selectedPolicyVersion;
    }
    const visible = visibleRuns();
    const runSelect = node('run-select');
    if (runSelect) {
      const selectedMissing = selectedRunId && !visible.some(item => item.runId === selectedRunId);
      const missingOption = selectedMissing
        ? `<option value="${escapeHtml(selectedRunId)}" selected>${escapeHtml(selectedRunId)} · 목록 확인 불가 · unavailable</option>` : '';
      runSelect.innerHTML = visible.length || selectedMissing
        ? missingOption + visible.map(item => `<option value="${escapeHtml(item.runId)}" ${item.runId === selectedRunId ? 'selected' : ''}>${escapeHtml(item.runId)} · ${escapeHtml(item.createdAt ?? '시각 unavailable')}</option>`).join('')
        : '<option value="">실행 기록 · unavailable</option>';
      runSelect.disabled = visible.length === 0 && !selectedMissing;
      if (selectedRunId && visible.some(item => item.runId === selectedRunId)) runSelect.value = selectedRunId;
    }
    const timeframeSelect = node('timeframe');
    if (timeframeSelect) {
      timeframeSelect.disabled = !run;
      timeframeSelect.value = timeframe;
    }
    setText('source-state', summarySourceText(listSourceState, runs.length));
    setText('run-state', run ? evidenceLabel(runSourceState) : '실행 선택 · unavailable');
    setText('run-summary', run
      ? `${run.runId} · ${run.policyVersion ?? '정책 버전 unavailable'} · 실행 결과 ${run.state ?? '상태 unavailable'}`
      : selectedRunId ? `요청한 실행 ${selectedRunId} · 자료 unavailable` : '실행 기록을 조회하지 않았습니다.');
    setText('policy-definition', '정책 정의 · unavailable — S0/S1에는 정책 목록·정의 읽기 인터페이스가 없습니다.');
  }

  function renderLedgers() {
    const ledgerMissing = run?.eventsState === 'missing';
    const ledgerUnknown = run?.eventsState === 'unknown';
    const events = run?.eventsState === 'recorded' && Array.isArray(run.events) ? run.events : null;
    const tradeEvents = events?.filter(event => event.kind === 'signal' || event.kind === 'fill') ?? [];
    const orderEvents = events?.filter(event => ['submitted', 'accepted', 'cancelled', 'expired', 'rejected'].includes(event.kind)) ?? [];
    const unavailableCount = ledgerMissing ? '누락 · missing' : ledgerUnknown ? '확인 불가 · unknown' : 'unavailable';
    setText('trade-count', events === null ? unavailableCount : `${tradeEvents.length}건`);
    setText('order-event-count', events === null ? unavailableCount : `${orderEvents.length}건`);
    setHtml('trade-list', events === null
      ? ledgerMissing
        ? '<p class="pp-muted">신호·체결 원장 누락 · missing · 건수 확인 불가</p>'
        : ledgerUnknown
          ? '<p class="pp-muted">신호·체결 원장 상태 확인 불가 · unknown · 건수 확인 불가</p>'
          : '<p class="pp-muted">신호·체결 목록 · unavailable</p>'
      : tradeEvents.length
        ? tradeEvents.map(event => eventButton(event, selectedEventId, `decisionId ${event.decisionId ?? '기록 없음'}`)).join('')
        : '<p class="pp-muted">신호·체결 이벤트 없음 · 원본 목록 기준</p>');
    setHtml('order-event-list', events === null
      ? ledgerMissing
        ? '<p class="pp-muted">주문 단계 원장 누락 · missing · 건수 확인 불가</p>'
        : ledgerUnknown
          ? '<p class="pp-muted">주문 단계 원장 상태 확인 불가 · unknown · 건수 확인 불가</p>'
          : '<p class="pp-muted">주문 단계 목록 · unavailable</p>'
      : orderEventMarkup(orderEvents, selectedEventId));
    setHtml('plans', Array.isArray(run?.orderPlans)
      ? orderPlansMarkup(run.orderPlans, run.orderPlansState) : orderPlansMarkup(null));
    setHtml('orders', orderRowsMarkup(Array.isArray(run?.orders) ? run.orders : null, run?.ordersState));
  }

  function renderDetail(event = selection?.selectedEvent ?? null) {
    if (!event && missingRouteEventId) {
      setHtml('detail', `<p class="pp-unavailable">요청 eventId ${escapeHtml(missingRouteEventId)} · 실행 기록에서 찾을 수 없음 · unavailable</p>`);
      return;
    }
    setHtml('detail', renderSelectedEvent(event, selection?.groupEventIds ?? [], run, selection?.groupChartBucket ?? null));
  }

  function renderAll() {
    const active = root.ownerDocument?.activeElement;
    const insideRoot = active && typeof root.contains === 'function' && root.contains(active);
    const focusIdentity = insideRoot
      ? active.dataset?.ppRole ? {role: active.dataset.ppRole}
        : active.dataset?.ppAction ? {action: active.dataset.ppAction, eventId: active.dataset.eventId ?? null}
          : null
      : null;
    renderSelectors();
    renderLedgers();
    renderDetail();
    setText('chart-state', chartState);
    if (focusIdentity) {
      const controls = [...root.querySelectorAll('[data-pp-role], [data-pp-action]')];
      let target = controls.find(control => focusIdentity.role
        ? control.dataset?.ppRole === focusIdentity.role
        : control.dataset?.ppAction === focusIdentity.action && control.dataset?.eventId === focusIdentity.eventId);
      if (!target && focusIdentity.action === 'group-choice') {
        target = controls.find(control => control.dataset?.ppAction === 'select-event'
          && control.dataset?.eventId === focusIdentity.eventId);
      }
      if (target && !target.disabled) target.focus?.({preventScroll: true});
    }
  }

  function clearChart() {
    chartCallbackGeneration += 1;
    if (chart) chart.destroy?.();
    chart = null;
    candleSeries = null;
  }

  function createScreenChart() {
    const callbackGeneration = ++chartCallbackGeneration;
    return chartFactory({
      container: node('chart'),
      eventLabelLayer: node('chart-labels'),
      chartOptions: PAPER_POLICY_CHART_OPTIONS,
      markerColors: PAPER_POLICY_MARKER_COLORS,
      distinguishSignals: true,
      onEventSelection: chartSelection => {
        if (destroyed || callbackGeneration !== chartCallbackGeneration) return;
        if (chartSelection?.origin === 'chart') selection?.selectFromChart(chartSelection);
      },
    });
  }

  function notifyRoute(event = selection?.selectedEvent ?? null) {
    onRouteChange(routeState(route, run, event, timeframe));
  }

  function selectEvent(eventId, origin, options = {}) {
    if (!selection) return false;
    const result = origin === 'group'
      ? selection.selectGroupChoice(eventId, options)
      : selection.selectFromList(eventId, options);
    if (result) {
      selectedEventId = result.eventId;
      missingRouteEventId = null;
      renderAll();
    }
    return result;
  }

  function setSelectionController(nextRun, nextChart) {
    selection = createPaperPolicySelectionController({
      events: nextRun.events,
      chart: nextChart,
      run: nextRun,
      route: {...route, timeframe},
      onSelection: selected => {
        if (selected?.kind === 'event' || (selected?.kind === 'group' && selected.eventIds?.length)) {
          missingRouteEventId = null;
        }
        latestIntent.eventId = selected.kind === 'event' && selected.event?.identityState === 'source'
          ? selected.eventId : null;
        selectedEventId = selected.kind === 'event' ? selected.eventId : null;
        renderAll();
      },
      onRouteChange: nextRoute => {
        route.eventId = nextRoute.eventId;
        route.sessionDate = nextRoute.sessionDate;
        route.runId = nextRoute.runId;
        route.policyVersion = nextRoute.policyVersion;
        route.symbol = nextRoute.symbol;
        // The selection controller holds its initial route snapshot; timeframe intent stays live here.
        route.timeframe = latestIntent.timeframe;
        onRouteChange({...nextRoute, timeframe: latestIntent.timeframe});
      },
    });
  }

  function restoreLatestEventIntent() {
    // Read after the candle await so a newer fill click always wins.
    if (latestIntent.eventId) selection?.selectInitial(latestIntent.eventId);
  }

  function validateRunData(value) {
    if (!value || typeof value.runId !== 'string' || typeof value.symbol !== 'string'
        || typeof value.venue !== 'string' || typeof value.policyVersion !== 'string'
        || !Array.isArray(value.events) || !['recorded', 'missing', 'unknown'].includes(value.eventsState)
        || !Array.isArray(value.orders) || !Array.isArray(value.orderPlans)) {
      throw new Error('NORMALIZED_RUN_SHAPE_UNAVAILABLE');
    }
    const ids = value.events.map(event => event?.eventId);
    if (ids.some(id => typeof id !== 'string' || id.length === 0) || new Set(ids).size !== ids.length) {
      throw new Error('SOURCE_EVENT_ID_INVALID');
    }
  }

  async function loadCandlesForRun(nextRun, generation) {
    const response = await api.getCandles({
      symbol: nextRun.symbol,
      venue: nextRun.venue,
      timeframe,
      sessionDate: route.sessionDate ?? null,
      signal: dataController?.signal,
    });
    if (destroyed || generation !== dataGeneration) return false;
    const result = envelopeData(response, 'candles');
    const checked = validateCandleSeries(result.data, {
      symbol: nextRun.symbol, venue: nextRun.venue, timeframe,
    });
    if (!checked.valid) throw new Error('NORMALIZED_CANDLE_SERIES_INVALID');
    const tradeCheck = validateTradeEvents(nextRun.events, result.data, nextRun.orderPlans ?? []);
    if (!tradeCheck.valid) throw new Error('NORMALIZED_TRADE_EVENTS_INVALID');
    candleSeries = result.data;
    candleSourceState = result.sourceState;
    return true;
  }

  async function loadRun(runId, {emitRoute = false} = {}) {
    if (destroyed) return;
    dataController?.abort();
    clearChart();
    selection = null;
    selectedEventId = null;
    run = null;
    runSourceState = 'unavailable';
    candleSourceState = 'unavailable';
    chartState = '실행·캔들 자료 대기 · unavailable';
    selectedRunId = runId;
    const generation = ++dataGeneration;
    dataController = new AbortController();
    renderAll();

    try {
      const response = await api.getRun({runId, signal: dataController.signal});
      const result = envelopeData(response, 'run');
      const nextRun = result.data;
      validateRunData(nextRun);
      if (nextRun.runId !== runId) throw new Error('RUN_ID_MISMATCH');
      if (destroyed || generation !== dataGeneration) return;
      run = nextRun;
      runSourceState = result.sourceState;
      if (!selectedPolicyVersion) selectedPolicyVersion = nextRun.policyVersion;
      if (nextRun.policyVersion !== selectedPolicyVersion) {
        run = null;
        throw new Error('RUN_POLICY_VERSION_MISMATCH');
      }
      const rejectedDisplayOnlyRoute = rejectDisplayOnlyRouteIntent(nextRun);
      if (emitRoute) {
        const sameRoutedRun = route.runId === nextRun.runId;
        if (!sameRoutedRun) clearEventIntent();
        route.runId = nextRun.runId;
        route.policyVersion = nextRun.policyVersion;
        route.symbol = nextRun.symbol;
        onRouteChange(routeState(route, nextRun, null, timeframe));
      } else if (rejectedDisplayOnlyRoute) {
        onRouteChange(routeState(route, nextRun, null, timeframe));
      }
      const candlesLoaded = await loadCandlesForRun(nextRun, generation);
      if (!candlesLoaded || destroyed || generation !== dataGeneration) return;
      const checked = validateTradeEvents(nextRun.events, candleSeries, nextRun.orderPlans ?? []);
      if (!checked.valid) throw new Error('NORMALIZED_TRADE_EVENTS_INVALID');
      chart = createScreenChart();
      const plotted = chart.setData(candleSeries, nextRun.events, {
        cursorSessionDate: route.sessionDate ?? null,
        fitContent: true,
      });
      chartState = `${evidenceLabel(candleSourceState)} · ${plotted.markerCount}개 가격 표식 · ${plotted.unplacedEvents?.length ?? 0}개 표식 미배치`;
      setSelectionController(nextRun, chart);
      if (missingRouteEventId) {
        const exact = selection.selectInitial(missingRouteEventId);
        if (exact) {
          selectedEventId = exact.eventId;
          missingRouteEventId = null;
          if (exact.event.identityState !== 'source') {
            route.eventId = null;
            route.sessionDate = null;
            route.decisionId = null;
            route.planId = null;
            onRouteChange(routeState(route, run, null, timeframe));
          }
        }
      }
    } catch (error) {
      if (destroyed || generation !== dataGeneration || error?.name === 'AbortError') return;
      chartState = `자료 연결 불가 · unavailable (${error instanceof Error ? error.message : 'SOURCE_ERROR'})`;
      clearChart();
      if (run) {
        setSelectionController(run, null);
        if (missingRouteEventId) {
          const exact = selection.selectInitial(missingRouteEventId);
          if (exact) {
            selectedEventId = exact.eventId;
            missingRouteEventId = null;
          }
        }
      }
    }
    renderAll();
  }

  async function selectTimeframe(value) {
    if (!TIMEFRAMES.has(value) || !run || destroyed) return;
    const selectedEvent = selection?.selectedEvent ?? null;
    if (selectedEvent && selectedEvent.identityState !== 'source') clearEventIntent();
    timeframe = value;
    latestIntent.timeframe = value;
    route.timeframe = value;
    onRouteChange(routeState(route, run, selection?.selectedEvent ?? null, timeframe));
    dataController?.abort();
    dataController = new AbortController();
    const generation = ++dataGeneration;
    chartState = `${value} 봉 자료 불러오는 중 · unavailable`;
    renderAll();
    try {
      const nextSeriesResponse = await api.getCandles({
        symbol: run.symbol, venue: run.venue, timeframe: latestIntent.timeframe,
        sessionDate: route.sessionDate ?? null, signal: dataController.signal,
      });
      const result = envelopeData(nextSeriesResponse, 'candles');
      const checked = validateCandleSeries(result.data, {symbol: run.symbol, venue: run.venue, timeframe: value});
      if (!checked.valid) throw new Error('NORMALIZED_CANDLE_SERIES_INVALID');
      const tradeCheck = validateTradeEvents(run.events, result.data, run.orderPlans ?? []);
      if (!tradeCheck.valid) throw new Error('NORMALIZED_TRADE_EVENTS_INVALID');
      if (destroyed || generation !== dataGeneration) return;
      candleSeries = result.data;
      candleSourceState = result.sourceState;
      let plotted;
      if (!chart) {
        chart = createScreenChart();
        plotted = chart.setData(candleSeries, run.events, {cursorSessionDate: route.sessionDate ?? null, fitContent: true});
        setSelectionController(run, chart);
      } else {
        plotted = chart.setTimeframe(candleSeries, run.events, {cursorSessionDate: route.sessionDate ?? null});
      }
      restoreLatestEventIntent();
      chartState = `${evidenceLabel(candleSourceState)} · ${plotted?.markerCount ?? 0}개 가격 표식 · ${plotted?.unplacedEvents?.length ?? 0}개 표식 미배치`;
    } catch (error) {
      if (destroyed || generation !== dataGeneration || error?.name === 'AbortError') return;
      clearChart();
      candleSeries = null;
      candleSourceState = 'unavailable';
      chartState = `요청한 ${value} 봉 자료 · unavailable (${error instanceof Error ? error.message : 'SOURCE_ERROR'})`;
      if (run) {
        setSelectionController(run, null);
        restoreLatestEventIntent();
      }
    }
    renderAll();
  }

  function handleClick(event) {
    const action = event.target?.closest?.('[data-pp-action]');
    if (!action) return;
    const eventId = action.dataset?.eventId;
    if (action.dataset?.ppAction === 'select-event') selectEvent(eventId, 'list');
    if (action.dataset?.ppAction === 'group-choice') selectEvent(eventId, 'group');
    if (action.dataset?.ppAction === 'navigate-agentic') {
      const selected = selection?.selectedEvent;
      if (!selected || selected.eventId !== eventId || selected.identityState !== 'source'
          || typeof selected.decisionId !== 'string') return;
      onNavigateToDecision({
        route: {
          tabId: 'agentic-decision', symbol: selected.symbol, policyVersion: selected.policyVersion,
          runId: selected.runId, eventId: selected.eventId, decisionId: selected.decisionId,
          planId: selected.planId, sessionDate: selected.sessionDate,
        },
        decisionId: selected.decisionId,
        eventId: selected.eventId,
      });
    }
  }

  function handleChange(event) {
    const target = event.target;
    if (target?.matches?.('[data-pp-role="policy-version"]')) {
      selectedPolicyVersion = target.value || null;
      clearEventIntent();
      route.policyVersion = selectedPolicyVersion;
      route.runId = null;
      dataController?.abort();
      dataGeneration += 1;
      clearChart();
      selection = null;
      run = null;
      selectedRunId = visibleRuns()[0]?.runId ?? null;
      runSourceState = 'unavailable';
      candleSourceState = 'unavailable';
      chartState = '실행·캔들 자료 대기 · unavailable';
      renderAll();
      onRouteChange(routeState(route, null, null, timeframe));
      if (selectedRunId) void loadRun(selectedRunId, {emitRoute: true});
    }
    if (target?.matches?.('[data-pp-role="run-select"]') && target.value) {
      clearEventIntent();
      void loadRun(target.value, {emitRoute: true});
    }
    if (target?.matches?.('[data-pp-role="timeframe"]')) void selectTimeframe(target.value);
  }

  root.addEventListener('click', handleClick);
  root.addEventListener('change', handleChange);

  async function loadRuns() {
    if (typeof route.symbol !== 'string' || !route.symbol) {
      setText('source-state', '종목 선택 필요 · unavailable');
      setText('run-summary', '종목 코드가 없어 실행 목록을 조회하지 않았습니다.');
      renderAll();
      return;
    }
    listController = new AbortController();
    try {
      const response = await api.listRuns({symbol: route.symbol, signal: listController.signal});
      const result = envelopeData(response, 'runs');
      if (!Array.isArray(result.data?.items) || result.data.items.some(item => !validSummary(item))) {
        throw new Error('RUN_LIST_SHAPE_UNAVAILABLE');
      }
      if (destroyed) return;
      runs = result.data.items;
      listSourceState = result.sourceState;
      if (!selectedPolicyVersion) selectedPolicyVersion = runs.map(runSummaryVersion).find(Boolean) ?? null;
      const visible = visibleRuns();
      if (!selectedRunId || !visible.some(item => item.runId === selectedRunId)) {
        selectedRunId = route.runId ?? visible[0]?.runId ?? null;
      }
      if (selectedRunId !== route.runId) {
        clearEventIntent();
      }
      const routeNeedsUpdate = selectedRunId !== route.runId || selectedPolicyVersion !== route.policyVersion;
      renderAll();
      if (selectedRunId) await loadRun(selectedRunId, {emitRoute: routeNeedsUpdate});
    } catch (error) {
      if (destroyed || error?.name === 'AbortError') return;
      listSourceState = 'unavailable';
      runs = [];
      setText('run-summary', `실행 목록 · unavailable (${error instanceof Error ? error.message : 'SOURCE_ERROR'})`);
      renderAll();
    }
  }

  renderAll();
  const ready = loadRuns();

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    dataGeneration += 1;
    listController?.abort();
    dataController?.abort();
    clearChart();
    root.removeEventListener('click', handleClick);
    root.removeEventListener('change', handleChange);
    root.innerHTML = '';
  }

  return {
    ready,
    destroy,
    getState() {
      return {
        symbol: route.symbol ?? null,
        selectedPolicyVersion,
        selectedRunId,
        selectedEventId,
        selectionCandidates: selection?.groupEventIds ?? [],
        timeframe,
        sourceState: listSourceState,
        runSourceState,
        candleSourceState,
        run,
        candleSeries,
      };
    },
  };
}
