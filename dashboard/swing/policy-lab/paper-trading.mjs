import {agentActionLabel, AGENT_VERSION} from './runtime/agentic-decisions.mjs';
import {kstDate} from './runtime/macro-context.mjs';
import {adjustedLadder, PLAN_VERSION} from './runtime/order-plans.mjs';
import {POINT_A} from './runtime/point-a.mjs';

const KEY = 'prism.paper-account.v1';
const PAPER_EXECUTION_MODE = 'mock';
const PAPER_INITIAL_CAPITAL = 10_000_000;
const TICKER = POINT_A.dataset.ticker;
const find = selector => document.querySelector(selector);
const currency = new Intl.NumberFormat('ko-KR', {maximumFractionDigits: 0});
const price = new Intl.NumberFormat('ko-KR', {maximumFractionDigits: 2});
const pct = value => Number.isFinite(value) ? (value > 0 ? '+' : '') + value.toFixed(2) + '%' : '—';
const won = value => Number.isFinite(value) ? currency.format(value) + '원' : '—';
const displayAction = action => agentActionLabel(action, AGENT_VERSION);
const kstTimestamp = new Intl.DateTimeFormat('ko-KR', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul',
});
const policy = {...POINT_A.policy, name: 'PointA 모의투자'};
let getResponse;
let initialized = false;
let busy = false;
let activeRunId = null;
let account = null;
let currentPlan = null;
let currentDecision = null;
let loadedData = null;
let currentRun = null;
let followUpTimer = null;
let lastDatasetUpdatedAt = null;
let followingUp = false;
let followUpEventsBound = false;

function responseJson(response) { return response.json(); }

function planAdjustment(row) {
  if (row?.adjustment) return row.adjustment;
  if (!row?.opinion) return null;
  try { return adjustedLadder(POINT_A.policy, row.opinion); }
  catch { return null; }
}

async function request(path, options) {
  return responseJson(await getResponse(path, options));
}

async function requestChecked(path, options) {
  const response = await getResponse(path, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.message ?? '요청을 완료하지 못했습니다.');
  return body;
}

async function submitMockSimulation(payload) {
  if (payload.executionMode !== PAPER_EXECUTION_MODE || payload.initialCapital !== PAPER_INITIAL_CAPITAL) {
    throw new Error('모의 실행은 mock 모드와 초기자금 1,000만원으로만 요청할 수 있습니다.');
  }
  const saved = await request('simulation-runs', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    signal: AbortSignal.timeout(55_000), body: JSON.stringify(payload),
  });
  if (saved?.id !== payload.id) {
    throw new Error(saved?.message ?? '모의 실행 함수에서 저장된 결과를 확인하지 못했습니다.');
  }
  return saved;
}

function saveAccount() {
  if (!account) return;
  try { localStorage.setItem(KEY, JSON.stringify(account)); }
  catch { setStatus('이 브라우저에서 계좌 설정을 저장할 수 없습니다. 현재 화면에서는 계속 사용할 수 있습니다.', 'warning'); }
}

function readAccount() {
  try {
    const value = JSON.parse(localStorage.getItem(KEY));
    if (value?.ticker === TICKER && /^\d{4}-\d\d-\d\d$/.test(value.startDate)
        && Number.isSafeInteger(value.initialCapital) && value.initialCapital > 0) {
      return {...value, initialCapital: PAPER_INITIAL_CAPITAL};
    }
  } catch {
    // A damaged local setting must not prevent access to saved simulation runs.
  }
  return null;
}

function setStatus(message, kind = '') {
  const status = find('#paper-status');
  status.textContent = message;
  status.dataset.kind = kind;
}

function setBusy(value) {
  busy = value;
  for (const id of ['#paper-record-today', '#paper-refresh-data', '#paper-refresh-view']) {
    find(id).disabled = value;
  }
  find('#paper-start-form button').disabled = value;
}

function insertMetric(label, value, note = '') {
  const card = document.createElement('div');
  const term = document.createElement('dt'); term.textContent = label;
  const detail = document.createElement('dd'); detail.textContent = value;
  card.append(term, detail);
  if (note) { const small = document.createElement('small'); small.textContent = note; card.append(small); }
  return card;
}

function renderMetrics(run) {
  const target = find('#paper-metrics');
  if (!run) {
    target.replaceChildren(
      insertMetric('초기자금', won(account?.initialCapital)),
      insertMetric('평가액', '분봉 대기'),
      insertMetric('누적 손익', '—'),
      insertMetric('최대 낙폭', '—'),
      insertMetric('보유 수량', '—'),
      insertMetric('가상 체결', '0건'),
    );
    return;
  }
  const metrics = run.result?.metrics ?? {};
  const comparison = run.result?.orderPlanComparison;
  const finalEquity = Number.isFinite(metrics.endingEquity) ? metrics.endingEquity
    : metrics.dailyEquity?.at(-1)?.equity;
  const pnl = Number.isFinite(finalEquity) ? finalEquity - metrics.initialCapital : null;
  target.replaceChildren(
    insertMetric('초기자금', won(metrics.initialCapital)),
    insertMetric('현재 평가액', won(finalEquity), run.summary?.end ? run.summary.end + ' 저장 분봉 기준' : ''),
    insertMetric('누적 손익', won(pnl), pct(metrics.net)),
    insertMetric('최대 낙폭', pct(metrics.drawdown)),
    insertMetric('보유 수량', Number.isFinite(metrics.shares) ? currency.format(metrics.shares) + '주' : '—',
      '현금 ' + won(metrics.cash)),
    insertMetric('가상 체결 이벤트', (run.result?.events?.length ?? 0) + '건',
      '실현 손익 ' + won(metrics.realizedPnl)),
  );
  const actions = comparison?.records?.length ?? 0;
  find('#paper-account-meta').textContent = '시작 ' + run.summary.start + ' · 반영 거래일 ' + actions + '일 · 최근 데이터 ' + run.summary.end;
}

function svgNode(name, attrs = {}, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderChart(run) {
  const svg = find('#paper-equity-chart');
  svg.replaceChildren();
  if (!run) {
    svg.append(svgNode('text', {x: 480, y: 150, class: 'paper-chart-empty', 'text-anchor': 'middle'},
      '첫 1분봉 실행 결과가 아직 없습니다.'));
    return;
  }
  const metrics = run.result?.metrics ?? {};
  const initial = metrics.initialCapital ?? account?.initialCapital ?? 10_000_000;
  const daily = metrics.dailyEquity ?? run.result?.orderPlanComparison?.equity?.agentic ?? [];
  const points = [{date: run.summary.start, equity: initial}, ...daily.map(row => ({date: row.date, equity: row.equity}))]
    .filter(row => Number.isFinite(row.equity));
  if (points.length < 2) {
    svg.append(svgNode('text', {x: 480, y: 150, class: 'paper-chart-empty', 'text-anchor': 'middle'},
      '평가액을 표시할 거래일 데이터가 없습니다.'));
    return;
  }
  const width = 960, left = 76, right = 900, top = 28, bottom = 238;
  const values = points.map(item => item.equity).concat(initial);
  let low = Math.min(...values), high = Math.max(...values);
  const padding = Math.max((high - low) * .22, initial * .003);
  low -= padding; high += padding;
  const x = index => left + (right - left) * index / Math.max(1, points.length - 1);
  const y = value => bottom - (bottom - top) * (value - low) / (high - low);
  for (let i = 0; i <= 4; i++) {
    const amount = low + (high - low) * i / 4;
    svg.append(svgNode('line', {x1: left, x2: right, y1: y(amount), y2: y(amount), class: 'paper-grid'}));
    svg.append(svgNode('text', {x: left - 10, y: y(amount) + 4, class: 'paper-axis', 'text-anchor': 'end'},
      (amount / 1_000_000).toFixed(2) + 'M'));
  }
  svg.append(svgNode('line', {x1: left, x2: right, y1: y(initial), y2: y(initial), class: 'paper-baseline'}));
  const coords = points.map((item, index) => x(index) + ',' + y(item.equity)).join(' ');
  svg.append(svgNode('polyline', {points: coords, class: 'paper-equity-line'}));
  points.forEach((item, index) => {
    svg.append(svgNode('circle', {cx: x(index), cy: y(item.equity), r: index === points.length - 1 ? 5 : 3, class: 'paper-equity-point'}));
  });
  for (const index of [...new Set([0, points.length - 1])]) {
    svg.append(svgNode('text', {x: x(index), y: bottom + 28, class: 'paper-axis', 'text-anchor': index === 0 ? 'start' : 'end'},
      points[index].date));
  }
  const final = points.at(-1);
  svg.append(svgNode('text', {x: right, y: 17, class: 'paper-chart-label', 'text-anchor': 'end'}, won(final.equity)));
}

function renderTradeChart(run) {
  const svg = find('#paper-trade-chart');
  const caption = find('#paper-trade-chart-caption');
  svg.replaceChildren();
  const bars = [];
  for (const session of Array.isArray(run?.result?.series) ? run.result.series : []) {
    if (!Array.isArray(session) || session.length !== 2 || !Array.isArray(session[1])) continue;
    const [date, rows] = session;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 5) continue;
      const [time, , high, low, close] = row;
      if (typeof time !== 'string' || ![high, low, close].every(Number.isFinite)) continue;
      bars.push({date, time, high, low, close});
    }
  }
  if (!bars.length) {
    caption.textContent = '가격 분봉이 저장된 모의 실행을 선택하면 매수·매도 위치를 표시합니다.';
    svg.append(svgNode('text', {x: 480, y: 160, class: 'paper-chart-empty', 'text-anchor': 'middle'},
      '가격 분봉을 표시할 모의 실행 결과가 없습니다.'));
    return;
  }

  const events = (run.result?.events ?? []).filter(event =>
    (event.side === 'buy' || event.side === 'sell') && Number.isFinite(event.price));
  let low = Infinity, high = -Infinity;
  for (const bar of bars) {
    low = Math.min(low, bar.low);
    high = Math.max(high, bar.high);
  }
  for (const event of events) {
    low = Math.min(low, event.price);
    high = Math.max(high, event.price);
  }
  const padding = Math.max((high - low) * .08, Math.max(Math.abs(high), 1) * .001);
  low -= padding;
  high += padding;

  const left = 84, right = 928, top = 28, bottom = 270;
  const x = index => left + (right - left) * index / Math.max(1, bars.length - 1);
  const y = value => bottom - (bottom - top) * (value - low) / (high - low);
  for (let tick = 0; tick <= 4; tick++) {
    const amount = low + (high - low) * tick / 4;
    svg.append(svgNode('line', {x1: left, x2: right, y1: y(amount), y2: y(amount), class: 'paper-grid'}));
    svg.append(svgNode('text', {x: left - 10, y: y(amount) + 4, class: 'paper-axis', 'text-anchor': 'end'},
      price.format(amount)));
  }

  const indexByTime = new Map();
  const firstIndexByDate = new Map();
  const lastIndexByDate = new Map();
  bars.forEach((bar, index) => {
    indexByTime.set(bar.date + ':' + bar.time.replace(/[^0-9]/g, '').slice(0, 6), index);
    if (!firstIndexByDate.has(bar.date)) firstIndexByDate.set(bar.date, index);
    lastIndexByDate.set(bar.date, index);
  });
  const markerEvents = [];
  const eventIndexes = new Set();
  for (const event of events) {
    const key = event.date + ':' + String(event.time ?? '').replace(/[^0-9]/g, '').slice(0, 6);
    const index = indexByTime.get(key);
    if (index !== undefined) {
      markerEvents.push({event, index});
      eventIndexes.add(index);
    }
  }
  const sampleStep = Math.max(1, Math.ceil(bars.length / 1200));
  const sampled = new Set([0, bars.length - 1, ...eventIndexes]);
  for (let index = 0; index < bars.length; index += sampleStep) sampled.add(index);
  for (const index of firstIndexByDate.values()) sampled.add(index);
  for (const index of lastIndexByDate.values()) sampled.add(index);

  const byDate = new Map();
  for (const index of [...sampled].sort((a, b) => a - b)) {
    const bar = bars[index];
    if (!byDate.has(bar.date)) byDate.set(bar.date, []);
    byDate.get(bar.date).push(index);
  }
  for (const indexes of byDate.values()) {
    if (indexes.length < 2) continue;
    const points = indexes.map(index => x(index) + ',' + y(bars[index].close)).join(' ');
    svg.append(svgNode('polyline', {points, class: 'paper-price-line'}));
  }

  const collisionCounts = new Map();
  for (const {event, index} of markerEvents) {
    const collision = collisionCounts.get(index) ?? 0;
    collisionCounts.set(index, collision + 1);
    const offset = collision ? (collision % 2 ? 1 : -1) * Math.ceil(collision / 2) * 7 : 0;
    const cx = Math.min(right - 1, Math.max(left + 1, x(index) + offset));
    const cy = y(event.price);
    const marker = event.side === 'buy'
      ? svgNode('path', {d: `M ${cx} ${cy - 8} L ${cx - 6} ${cy + 4} L ${cx + 6} ${cy + 4} Z`, class: 'paper-buy-marker'})
      : svgNode('path', {d: `M ${cx} ${cy + 8} L ${cx - 6} ${cy - 4} L ${cx + 6} ${cy - 4} Z`, class: 'paper-sell-marker'});
    const side = event.side === 'buy' ? '매수' : '매도';
    marker.append(svgNode('title', {}, `${event.date} ${event.time} · ${side} ${price.format(event.price)}원 · ${currency.format(event.shares)}주 · ${event.reason ?? ''}`));
    svg.append(marker);
  }

  svg.append(svgNode('line', {x1: left, x2: right, y1: bottom, y2: bottom, class: 'paper-axis-line'}));
  const dateIndexes = [...firstIndexByDate.entries()];
  const labelIndexes = [...new Set([0, Math.floor((dateIndexes.length - 1) / 2), dateIndexes.length - 1])]
    .map(index => dateIndexes[index]).filter(Boolean);
  for (const [date, index] of labelIndexes) {
    const anchor = date === dateIndexes[0]?.[0] ? 'start'
      : date === dateIndexes.at(-1)?.[0] ? 'end' : 'middle';
    svg.append(svgNode('text', {x: x(index), y: bottom + 24, class: 'paper-axis', 'text-anchor': anchor}, date));
  }
  const buys = markerEvents.filter(({event}) => event.side === 'buy').length;
  const sells = markerEvents.filter(({event}) => event.side === 'sell').length;
  caption.textContent = `${bars[0].date} ~ ${bars.at(-1).date} · 매수 ${buys}건 · 매도 ${sells}건 · 저장 1분봉 기준`;
  svg.append(svgNode('text', {x: right, y: 17, class: 'paper-chart-label', 'text-anchor': 'end'},
    '최근가 ' + price.format(bars.at(-1).close) + '원'));
}

function renderDecision(decision, planRow, updateCurrent = true) {
  if (updateCurrent) {
    currentDecision = decision;
    currentPlan = planRow;
  }
  const action = decision?.opinion?.action ?? planRow?.opinion?.a1Action;
  const l4 = planRow?.opinion?.action;
  find('#paper-a1-action').textContent = action ? displayAction(action) : '—';
  find('#paper-l4-action').textContent = l4 ? displayAction(l4) : '—';
  find('#paper-a1-rationale').textContent = decision?.opinion?.rationale ?? '저장된 A1 설명이 없습니다.';
  find('#paper-l4-rationale').textContent = planRow?.opinion?.rationale ?? '저장된 Agentic 주문 계획이 없습니다.';
  const asOf = planRow?.as_of ?? decision?.as_of;
  const completed = planRow?.completed_at ?? decision?.completed_at;
  const date = planRow?.target_date ?? decision?.target_date ?? kstDate(Date.now());
  find('#paper-decision-meta').textContent = [date, AGENT_VERSION + ' · ' + PLAN_VERSION,
    asOf ? '자료 기준 ' + kstTimestamp.format(new Date(asOf)) : null,
    completed ? '판단 완료 ' + kstTimestamp.format(new Date(completed)) : null].filter(Boolean).join(' · ');
  const badge = find('#paper-decision-badge');
  badge.textContent = planRow ? displayAction(l4) : '기록 대기';
  badge.dataset.action = l4 ?? '';
  const evidence = planRow?.evidence ?? [];
  find('#paper-evidence').replaceChildren(...evidence.map(item => {
    const li = document.createElement('li');
    li.textContent = [item.label ?? item.kind, item.text ?? [item.value, item.unit].filter(Boolean).join(' '),
      item.availableAt ? kstTimestamp.format(new Date(item.availableAt)) : null].filter(Boolean).join(' · ');
    for (const source of item.sources ?? [{url: item.url, title: item.source}]) {
      if (!source?.url?.startsWith('https://')) continue;
      const link = document.createElement('a'); link.href = source.url; link.target = '_blank';
      link.rel = 'noopener noreferrer'; link.textContent = source.title ?? '출처';
      li.append(' · ', link);
    }
    return li;
  }));
  find('#paper-evidence-details').hidden = !evidence.length;
  renderPolicy(planAdjustment(planRow));
}

function renderPolicy(adjustment) {
  const baseWeights = POINT_A.policy.weights;
  const finalWeights = adjustment?.weights ?? baseWeights;
  const baseTargets = POINT_A.policy.targets;
  const finalTargets = adjustment?.targets ?? baseTargets;
  const rows = [
    ['첫 진입 하락폭', POINT_A.policy.entryDip, adjustment?.entryDip],
    ['추가매수 간격', POINT_A.policy.addStepPct, adjustment?.spacing],
    ...baseWeights.map((value, index) => ['매수 ' + (index + 1) + '차 비중', value, finalWeights[index]]),
    ...baseTargets.map((value, index) => ['분할익절 ' + (index + 1) + '차', value, finalTargets[index]]),
    ['손절 (6차 체결 이후)', '−' + POINT_A.policy.stop + '%', '기준 유지'],
  ];
  find('#paper-policy-rows').replaceChildren(...rows.map(([label, base, adjusted]) => {
    const row = document.createElement('tr');
    row.insertCell().textContent = label;
    const value = item => typeof item === 'number' ? item.toFixed(2).replace(/\.00$/, '') + '%' : String(item ?? '—');
    row.insertCell().textContent = value(base);
    row.insertCell().textContent = value(adjusted ?? base);
    return row;
  }));
}

function renderOrders(run) {
  const orders = run?.result?.orders ?? [];
  const labels = {FILLED: '가상 체결', EXPIRED: '현재 데이터까지 미체결', CANCELLED_EXIT: '청산으로 취소'};
  find('#paper-order-summary').textContent = orders.length ? orders.length + '건 · 저장 분봉 기준' : '기록 없음';
  find('#paper-order-rows').replaceChildren(...(orders.length ? orders.map(order => {
    const row = document.createElement('tr');
    for (const value of [order.date, order.stage + '차', order.weight + '%', won(order.limit),
      labels[order.status] ?? order.status, order.fillTime ?? '—']) row.insertCell().textContent = value;
    return row;
  }) : [emptyRow(6, '실행된 가상 주문이 없습니다.') ]));
}

function renderPlanLog(records, decisions = []) {
  const byDate = new Map(decisions.map(row => [row.target_date, row]));
  const rows = [...records];
  const today = currentPlan;
  if (today && !rows.some(row => row.target_date === today.target_date)) rows.push(today);
  rows.sort((a, b) => a.target_date.localeCompare(b.target_date));
  find('#paper-log-rows').replaceChildren(...(rows.length ? rows.map(row => {
    const a1 = byDate.get(row.target_date)?.opinion ?? {};
    const opinion = row.opinion ?? {};
    const adjustment = planAdjustment(row);
    const values = [row.target_date, displayAction(a1.action ?? opinion.a1Action), displayAction(opinion.action),
      '−' + (adjustment?.entryDip ?? POINT_A.policy.entryDip) + '%',
      (adjustment?.weights ?? POINT_A.policy.weights).map(value => value + '%').join(' / '),
      (adjustment?.targets ?? POINT_A.policy.targets).map(value => '+' + value + '%').join(' / '),
      opinion.rationale ?? a1.rationale ?? '—'];
    const tr = document.createElement('tr');
    values.forEach((value, index) => {
      const cell = tr.insertCell(); cell.textContent = value;
      if (index === 6) cell.className = 'paper-rationale';
    });
    return tr;
  }) : [emptyRow(7, '모의투자를 시작하면 거래일별 판단 로그가 표시됩니다.') ]));
}


function historicalPolicySummary(planRow) {
  if (!planRow) return 'L4 기록 없음';
  const adjustment = planRow.adjustment;
  if (!adjustment) return '정책 조정 상세 미저장';
  const parts = [];
  if (Number.isFinite(adjustment.entryDip)) parts.push('첫 진입 −' + adjustment.entryDip + '%');
  if (Number.isFinite(adjustment.spacing)) parts.push('간격 ' + adjustment.spacing + '%');
  if (Array.isArray(adjustment.weights)) parts.push('매수 ' + adjustment.weights.map(value => value + '%').join(' / '));
  if (Array.isArray(adjustment.targets)) parts.push('익절 ' + adjustment.targets.map(value => '+' + value + '%').join(' / '));
  return parts.length ? parts.join(' · ') : 'Point A 기준 유지';
}

function renderHistoricalLog(decisions, plans, start, end) {
  const planByDate = new Map();
  for (const row of plans) {
    if (!planByDate.has(row.target_date)) planByDate.set(row.target_date, row);
  }
  const rows = [...decisions].sort((a, b) => a.target_date.localeCompare(b.target_date));
  const latestDate = rows.at(-1)?.target_date;
  find('#paper-history-summary').textContent = rows.length
    ? 'A1 과거 복원 ' + rows.length + '건 · 조회 범위 ' + start + ' ~ ' + end
      + (latestDate ? ' · 최근 기록 ' + latestDate : '') + ' · Agentic L4 저장 ' + plans.length + '건'
    : '조회 범위 ' + start + ' ~ ' + end + ' · 어제까지 저장된 A1 과거 판단 기록이 없습니다.';
  find('#paper-history-rows').replaceChildren(...(rows.length ? rows.map(decision => {
    const planRow = planByDate.get(decision.target_date);
    const opinion = decision.opinion ?? {};
    const tr = document.createElement('tr');
    const dateCell = tr.insertCell();
    dateCell.textContent = decision.target_date;
    const detail = document.createElement('small');
    detail.textContent = [decision.version ?? AGENT_VERSION, '과거 복원',
      decision.as_of ? '자료 기준 ' + kstTimestamp.format(new Date(decision.as_of)) : null,
      decision.completed_at ? '완료 ' + kstTimestamp.format(new Date(decision.completed_at)) : null]
      .filter(Boolean).join(' · ');
    dateCell.append(document.createElement('br'), detail);
    tr.insertCell().textContent = opinion.action ? displayAction(opinion.action) : 'A1 판단 없음';
    tr.insertCell().textContent = planRow?.opinion?.action
      ? displayAction(planRow.opinion.action) : 'L4 기록 없음';
    tr.insertCell().textContent = historicalPolicySummary(planRow);
    tr.insertCell().textContent = opinion.rationale
      || [opinion.market, opinion.sector, opinion.company].filter(Boolean).join(' · ')
      || 'A1 판단 근거가 저장되지 않았습니다.';
    return tr;
  }) : [emptyRow(5, '어제까지 조회된 과거 판단 기록이 없습니다.')]));
}

async function loadHistoricalDecisionLog() {
  const start = '2026-09-11';
  const end = kstDate(Date.now() - 86_400_000);
  find('#paper-history-summary').textContent = '어제까지 저장된 과거 판단을 불러오는 중입니다.';
  try {
    const [decisionResult, planResult] = await Promise.allSettled([
      request('agent-decisions?' + new URLSearchParams({ticker: TICKER, start, end,
        mode: 'retrospective', version: AGENT_VERSION})),
      request('agent-order-plans?' + new URLSearchParams({ticker: TICKER, start, end,
        mode: 'retrospective', detail: '1'})),
    ]);
    if (decisionResult.status === 'rejected') throw decisionResult.reason;
    const decisions = Array.isArray(decisionResult.value) ? decisionResult.value : [];
    const plans = planResult.status === 'fulfilled' && Array.isArray(planResult.value) ? planResult.value : [];
    renderHistoricalLog(decisions, plans, start, end);
    if (planResult.status === 'rejected') {
      find('#paper-history-summary').textContent += ' · L4 주문 기록 조회 실패';
    }
  } catch (error) {
    find('#paper-history-summary').textContent = '과거 판단 기록을 불러오지 못했습니다.';
    find('#paper-history-rows').replaceChildren(emptyRow(5,
      '기록 조회 오류: ' + (error?.message ?? String(error))));
  }
}

function emptyRow(columns, message) {
  const row = document.createElement('tr');
  const cell = row.insertCell(); cell.colSpan = columns; cell.textContent = message;
  return row;
}

function renderTrades(run) {
  const events = run?.result?.events ?? [];
  const orders = run?.result?.orders ?? [];
  find('#paper-trade-summary').textContent = events.length ? events.length + '건' : '체결 없음';
  const orderStage = new Map(orders.map(order => [order.date + ':' + order.fillTime, order.stage]));
  find('#paper-trade-rows').replaceChildren(...(events.length ? [...events].reverse().map(event => {
    const row = document.createElement('tr');
    const side = event.side === 'buy' ? '매수' : '매도';
    const stage = event.reason?.match(/(\d+)차/)?.[1] ?? orderStage.get(event.date + ':' + event.time) ?? '—';
    for (const value of [event.date, event.time, side, stage === '—' ? stage : stage + '차',
      won(event.price), currency.format(event.shares) + '주', event.side === 'sell' ? won(event.realizedPnl) : '—', event.reason ?? '—']) {
      row.insertCell().textContent = value;
    }
    return row;
  }) : [emptyRow(8, '선택된 1분봉 구간에 가상 체결이 없습니다.') ]));
}

function renderRun(run) {
  currentRun = run;
  activeRunId = run.id;
  find('#paper-setup').hidden = true;
  find('#paper-workspace').hidden = false;
  find('#paper-account-title').textContent = (run.summary?.ticker === TICKER ? 'OCI홀딩스' : run.summary?.ticker) + ' 모의 계좌';
  find('#paper-account-meta').textContent = '시작 ' + run.summary.start + ' · 최근 데이터 ' + run.summary.end;
  renderMetrics(run);
  renderChart(run);
  renderTradeChart(run);
  const calls = run.result?.execution?.apiCalls ?? [];
  const buys = calls.filter(call => call.functionName === 'buy').length;
  const sells = calls.filter(call => call.functionName === 'sell').length;
  find('#paper-execution-mode').textContent = run.result?.execution?.mode === PAPER_EXECUTION_MODE
    ? 'mock 매수 ' + buys + '회 · 매도 ' + sells + '회 · 실주문 0건' : '저장된 모의 재생 · 실주문 0건';
  renderOrders(run);
  renderTrades(run);
  renderPlanLog(run.result?.orderPlanComparison?.records ?? []);
  const records = run.result?.orderPlanComparison?.records ?? [];
  const latestFromRun = records.at(-1);
  const latest = currentPlan?.target_date > latestFromRun?.target_date ? currentPlan : latestFromRun;
  const a1 = currentDecision?.target_date === latest?.target_date ? currentDecision : null;
  if (latest) renderDecision(a1, latest, false);
  if (account && run.result?.execution?.persisted !== false) {
    account.runId = run.id;
    account.runDatasetId = run.result?.datasetId ?? account.runDatasetId;
    account.runDatasetUpdatedAt = run.result?.datasetUpdatedAt ?? account.runDatasetUpdatedAt;
    account.lastRunEnd = run.summary.end;
    account.initialCapital = PAPER_INITIAL_CAPITAL;
    lastDatasetUpdatedAt = account.runDatasetUpdatedAt;
    saveAccount();
  }
}

async function loadRun(id) {
  const run = await request('simulation-runs?' + new URLSearchParams({id}));
  if (!run?.id || !run.result?.orderPlanComparison) throw new Error('Agentic 모의투자 기록을 확인할 수 없습니다.');
  renderRun(run);
  const records = run.result.orderPlanComparison.records ?? [];
  if (records.length) {
    try {
      const decisions = await request('agent-decisions?' + new URLSearchParams({ticker: TICKER,
        start: run.summary.start, end: run.summary.end, mode: 'observed'}));
      renderPlanLog(records, decisions);
      const latest = records.at(-1);
      const displayPlan = currentPlan?.target_date > latest.target_date ? currentPlan : latest;
      renderDecision(decisions.find(row => row.target_date === displayPlan.target_date)
        ?? (currentDecision?.target_date === displayPlan.target_date ? currentDecision : null), displayPlan, false);
    } catch {
      // The saved order plan still contains its applied A1 action and L4 rationale.
    }
  }
  return run;
}

async function getOrCreateTodayPlan(date) {
  const params = new URLSearchParams({ticker: TICKER, date, mode: 'observed'});
  const decisions = await requestChecked('agent-decisions?' + params);
  let decision = decisions.find(row => row.version === AGENT_VERSION && row.target_date === date);
  if (!decision) {
    if (Date.now() >= Date.parse(date + 'T09:00:00+09:00')) {
      throw new Error('오늘 09:00 전에 저장된 A1 판단이 없습니다. 사후 판단으로 모의 거래를 만들지 않았습니다.');
    }
    decision = await requestChecked('agent-decisions?' + params, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      signal: AbortSignal.timeout(60_000), body: '{}',
    });
  }
  if (!decision?.opinion?.action) throw new Error('오늘의 A1 장전 판단을 확인할 수 없습니다.');
  const planRow = await requestChecked('agent-order-plans', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({ticker: TICKER, date, mode: 'observed', policy}),
  });
  if (!planRow?.opinion?.action || !planRow?.adjustment) throw new Error('오늘의 Agentic L4 주문 계획을 확인할 수 없습니다.');
  currentDecision = decision;
  currentPlan = planRow;
  renderDecision(decision, planRow);
  renderPlanLog([], [decision]);
  return {decision, planRow};
}

async function loadSource() {
  const response = await getResponse('minute-dataset?' + new URLSearchParams({ticker: TICKER}));
  const datasetId = response.headers.get('X-Dataset-Id');
  const datasetUpdatedAt = response.headers.get('X-Dataset-Updated-At');
  if (!datasetId) throw new Error('저장된 1분봉 데이터 번호를 확인할 수 없습니다.');
  const source = await response.json();
  if (source?.ticker !== TICKER || !Array.isArray(source.sessions)) throw new Error('저장된 OCI홀딩스 1분봉 형식이 올바르지 않습니다.');
  loadedData = {source, datasetId, datasetUpdatedAt};
  return loadedData;
}

function batches(values, size) {
  const result = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

function datesQuery(start, end, mode, detail = false) {
  return 'agent-order-plans?' + new URLSearchParams({ticker: TICKER, start, end, mode, ...(detail ? {detail: '1'} : {})});
}

async function loadAgentDecisions(start, end, mode) {
  return requestChecked('agent-decisions?' + new URLSearchParams({ticker: TICKER, start, end, mode}), {
    signal: AbortSignal.timeout(25_000),
  });
}

async function loadOrderPlans(start, end, mode) {
  return requestChecked(datesQuery(start, end, mode, true), {signal: AbortSignal.timeout(25_000)});
}

async function waitForDates(days, loadRows, label) {
  const wanted = new Set(days);
  const deadline = Date.now() + 14 * 60_000;
  let lastCount = -1, lastProgress = Date.now();
  while (Date.now() < deadline) {
    const rows = await loadRows();
    const found = new Set(rows.map(row => row.target_date).filter(day => wanted.has(day)));
    setStatus(label + ' 생성 확인 중 · ' + found.size + '/' + wanted.size + '일');
    if (found.size === wanted.size) return rows;
    const now = Date.now();
    if (found.size > lastCount) { lastCount = found.size; lastProgress = now; }
    else if (now - lastProgress > 5 * 60_000) {
      throw new Error(label + ' 생성이 5분 동안 진행되지 않았습니다. 누락: '
        + [...wanted].filter(day => !found.has(day)).join(', '));
    }
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  throw new Error(label + ' 생성 확인 시간이 지났습니다. 다음 조회에서 이어서 실행할 수 있습니다.');
}

async function prepareHistoricalPlans(days) {
  if (!days.length) return {decisions: [], plans: []};
  const start = days[0], end = days.at(-1);
  let decisions = await loadAgentDecisions(start, end, 'retrospective');
  for (const window of batches(days, 35)) {
    const missing = window.filter(day => !decisions.some(row => row.target_date === day));
    if (!missing.length) continue;
    const response = await getResponse('agent-market-journal', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      signal: AbortSignal.timeout(55_000),
      body: JSON.stringify({ticker: TICKER, start: missing[0], end: missing.at(-1)}),
    });
    const result = await response.json();
    if (!response.ok && response.status !== 409) throw new Error(result.message ?? 'A1 과거 판단 생성을 시작하지 못했습니다.');
    await waitForDates(missing, () => loadAgentDecisions(start, end, 'retrospective'), 'A1-v2 과거 판단');
  }

  let plans = await loadOrderPlans(start, end, 'retrospective');
  for (const window of batches(days, 6)) {
    const missing = window.filter(day => !plans.some(row => row.target_date === day));
    if (!missing.length) continue;
    const response = await getResponse('agent-order-plan-journal', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      signal: AbortSignal.timeout(55_000),
      body: JSON.stringify({ticker: TICKER, dates: missing, policy: POINT_A.policy}),
    });
    const result = await response.json();
    if (!response.ok && response.status !== 409) {
      throw new Error(result.message ?? 'PointA 과거 주문 계획 생성을 시작하지 못했습니다.');
    }
    await waitForDates(missing, () => loadOrderPlans(start, end, 'retrospective'), 'PointA Agentic 주문 계획');
  }
  decisions = await loadAgentDecisions(start, end, 'retrospective');
  plans = await loadOrderPlans(start, end, 'retrospective');
  return {decisions, plans};
}

async function simulateCoveredRange(dataset, datasetId, {datasetUpdatedAt, persist = true} = {}) {
  const today = kstDate(Date.now());
  const sessionDays = dataset.sessions.map(session => session[0]).filter(day =>
    day >= account.startDate && day <= today);
  if (!sessionDays.length) {
    setStatus('시작일 ' + account.startDate + ' 이후의 1분봉 거래일이 없습니다. 장중 자동 수집이 시작되면 결과를 계산합니다.');
    return null;
  }

  const historicalDays = sessionDays.filter(day => day < today);
  const historical = await prepareHistoricalPlans(historicalDays);
  const plans = [...historical.plans];
  const decisions = [...historical.decisions];
  const currentData = sessionDays.includes(today);
  let currentPlan = null;
  let currentDecision = null;
  if (currentData) {
    const [todayPlans, todayDecisions] = await Promise.all([
      loadOrderPlans(today, today, 'observed'), loadAgentDecisions(today, today, 'observed'),
    ]);
    currentPlan = todayPlans.find(row => row.target_date === today) ?? null;
    currentDecision = todayDecisions.find(row => row.target_date === today && row.version === AGENT_VERSION) ?? null;
    if (currentPlan) plans.push(currentPlan);
    if (currentDecision) decisions.push(currentDecision);
  }
  const days = [...historicalDays, ...(currentPlan ? [today] : [])];
  if (!days.length) {
    throw new Error(currentData
      ? '오늘 09:00 전에 저장된 Agentic 주문 계획이 없습니다. 장전 계획 없이 오늘 자료를 사후 판단으로 채우지 않았습니다.'
      : '선택 시작일 이후의 Agentic 주문 계획이 없습니다.');
  }
  const start = days[0], effectiveEnd = days.at(-1);
  const coveredPlans = plans.filter(row => days.includes(row.target_date));
  const missingPlans = days.filter(day => !coveredPlans.some(row => row.target_date === day));
  if (missingPlans.length) throw new Error('Agentic 주문 계획 누락: ' + missingPlans.join(', '));
  const modesByDate = Object.fromEntries(days.map(day => [day, day === today ? 'observed' : 'retrospective']));
  const accountRange = JSON.stringify([start, effectiveEnd, datasetId, datasetUpdatedAt, account.initialCapital]);
  if (persist && account.runId && account.runDatasetId === datasetId
      && account.runDatasetUpdatedAt === datasetUpdatedAt && account.lastRunEnd === effectiveEnd) {
    try { return await loadRun(account.runId); } catch { account.runId = null; }
  }

  const id = crypto.randomUUID();
  const payload = {
    id, ticker: TICKER, datasetId, datasetUpdatedAt, start, end: effectiveEnd, scope: 'all',
    policy, orderPlanMode: historicalDays.length ? 'retrospective' : 'observed',
    ...(currentPlan && historicalDays.length ? {orderPlanModesByDate: modesByDate} : {}),
    strictOrderPlans: true, initialCapital: account.initialCapital,
    executionMode: PAPER_EXECUTION_MODE, persistResult: persist,
  };
  setStatus('PointA + 과거 장전 Agentic 계획을 분봉에 적용하고 있습니다.');
  const response = await submitMockSimulation(payload);
  let run;
  if (persist) {
    account.lastInput = accountRange;
    account.runId = id;
    account.runDatasetId = datasetId;
    account.runDatasetUpdatedAt = datasetUpdatedAt;
    account.lastRunEnd = effectiveEnd;
    saveAccount();
    run = await loadRun(id);
  } else {
    run = response;
    renderRun(run);
  }
  if (run.result?.execution?.mode !== PAPER_EXECUTION_MODE || run.result.execution.brokerOrdersSent !== 0
      || run.result.execution.apiCalls?.some(call => call.status !== 'accepted')) {
    throw new Error('매수·매도 mock 함수의 응답 또는 실주문 0건을 확인하지 못했습니다.');
  }
  renderPlanLog(coveredPlans, decisions);
  const barCount = dataset.sessions.filter(([day]) => day >= start && day <= effectiveEnd)
    .reduce((sum, [, bars]) => sum + (Array.isArray(bars) ? bars.length : 0), 0);
  const waitingToday = currentData && !currentPlan;
  setStatus((persist ? '모의 결과를 저장했습니다. ' : '장중 mock 결과를 갱신했습니다. ')
    + start + ' ~ ' + effectiveEnd + ' · 1분봉 ' + barCount + '개 · 매수·매도 함수 호출 '
    + run.result.execution.apiCalls.length + '건 · 실주문 0건.'
    + (waitingToday ? ' 오늘 장전 계획이 없어 오늘 분봉은 계산에서 제외했습니다.' : ''), waitingToday ? 'warning' : 'success');
  if (persist) window.location.hash = 'paper-trading/' + id;
  return run;
}

async function updateResults({persist = true} = {}) {
  if (!account) throw new Error('모의 계좌를 먼저 시작하세요.');
  const {source, datasetId, datasetUpdatedAt} = await loadSource();
  lastDatasetUpdatedAt = datasetUpdatedAt;
  return simulateCoveredRange(source, datasetId, {datasetUpdatedAt, persist});
}

function isKrxFollowUpWindow() {
  const today = kstDate(Date.now());
  const weekday = new Date(today + 'T00:00:00Z').getUTCDay();
  const time = new Intl.DateTimeFormat('en-GB', {timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'})
    .format(new Date());
  return weekday >= 1 && weekday <= 5 && time >= '08:45' && time <= '16:00';
}

function isObservedPlanFallbackWindow() {
  const time = new Intl.DateTimeFormat('en-GB', {timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'})
    .format(new Date());
  return time >= '08:57' && time < '09:00';
}

async function ensureTodayObservedPlan() {
  const today = kstDate(Date.now());
  if (!account || today < account.startDate || !isObservedPlanFallbackWindow()) return;
  const [decisions, plans] = await Promise.all([
    loadAgentDecisions(today, today, 'observed'), loadOrderPlans(today, today, 'observed'),
  ]);
  const decision = decisions.find(row => row.target_date === today && row.version === AGENT_VERSION);
  const plan = plans.find(row => row.target_date === today);
  if (plan) {
    currentPlan = plan;
    currentDecision = decision ?? null;
    renderDecision(currentDecision, currentPlan);
    return;
  }
  // Only repair L4 when the scheduled market-intelligence task already recorded
  // today's observed A1. A weekday alone does not prove KRX is open.
  if (!decision) return;
  const result = await requestChecked('agent-order-plans', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({ticker: TICKER, date: today, mode: 'observed', policy}),
  });
  if (!result?.opinion?.action || !result?.adjustment) throw new Error('오늘의 장전 L4 주문 계획을 확인하지 못했습니다.');
  currentDecision = decision;
  currentPlan = result;
  renderDecision(decision, result);
  renderPlanLog([], [decision]);
  setStatus('예약 수집에서 빠진 오늘 L4 계획을 장 시작 전에 보완했습니다.', 'success');
}

async function followUpLatest() {
  if (!account || busy || followingUp || document.hidden || find('#paper-trading').hidden || !isKrxFollowUpWindow()) return;
  followingUp = true;
  try {
    await ensureTodayObservedPlan();
    const status = await requestChecked('minute-dataset?' + new URLSearchParams({ticker: TICKER, status: '1'}), {
      signal: AbortSignal.timeout(15_000),
    });
    if (!status.datasetUpdatedAt || status.datasetUpdatedAt === lastDatasetUpdatedAt) return;
    setBusy(true);
    setStatus('저장된 최신 1분봉 변경을 확인했습니다. PointA + Agentic 결과를 다시 계산합니다.');
    const {source, datasetId, datasetUpdatedAt} = await loadSource();
    lastDatasetUpdatedAt = datasetUpdatedAt;
    await simulateCoveredRange(source, datasetId, {datasetUpdatedAt, persist: false});
  } catch (error) {
    setStatus('장중 자동 확인 오류 · ' + error.message, 'warning');
  } finally {
    setBusy(false);
    followingUp = false;
  }
}

function startFollowUp() {
  if (followUpTimer) clearInterval(followUpTimer);
  followUpTimer = setInterval(() => { void followUpLatest(); }, 60_000);
  if (!followUpEventsBound) {
    followUpEventsBound = true;
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void followUpLatest(); });
    window.addEventListener('focus', () => { void followUpLatest(); });
  }
  void followUpLatest();
}

async function refreshLatestMinutes() {
  const {id} = await request('minute-refresh?' + new URLSearchParams({ticker: TICKER}), {method: 'POST'});
  if (!Number.isSafeInteger(id)) throw new Error('분봉 갱신 작업 번호를 확인할 수 없습니다.');
  setStatus('최신 1분봉 갱신 작업을 시작했습니다. 끝날 때까지 이 화면을 열어 두세요.');
  const started = Date.now();
  while (Date.now() - started < 240_000) {
    await new Promise(resolve => setTimeout(resolve, 5000));
    const job = await request('minute-refresh?' + new URLSearchParams({ticker: TICKER, id: String(id)}));
    if (job.status === 'failed') throw new Error('분봉 갱신 작업이 실패했습니다. 잠시 후 다시 시도하세요.');
    if (job.status === 'completed') {
      setStatus('분봉 갱신이 끝났습니다. Agentic 계획과 새 데이터로 결과를 계산합니다.');
      return updateResults({persist: true});
    }
  }
  throw new Error('분봉 갱신이 아직 진행 중입니다. 잠시 후 결과 다시 계산을 눌러 확인하세요.');
}

function showAccount() {
  find('#paper-setup').hidden = Boolean(account);
  find('#paper-workspace').hidden = !account;
  if (!account) return;
  find('#paper-account-title').textContent = 'OCI홀딩스 · 모의 계좌';
  find('#paper-account-meta').textContent = '시작 ' + account.startDate + ' · 초기자금 ' + won(account.initialCapital);
  if (currentRun) { renderRun(currentRun); return; }
  renderMetrics(null);
  renderChart(null);
  renderTradeChart(null);
  find('#paper-execution-mode').textContent = '모의 주문 함수 · 실주문 0건';
  renderOrders(null);
  renderTrades(null);
  renderPlanLog([]);
}

async function loadSavedTodayPlan() {
  const date = kstDate(Date.now());
  try {
    const [plans, decisions] = await Promise.all([
      request('agent-order-plans?' + new URLSearchParams({ticker: TICKER, start: date, end: date, mode: 'observed', detail: '1'})),
      request('agent-decisions?' + new URLSearchParams({ticker: TICKER, date, mode: 'observed'})),
    ]);
    const planRow = plans.find(row => row.target_date === date);
    const decision = decisions.find(row => row.version === AGENT_VERSION && row.target_date === date);
    if (planRow || decision) {
      currentPlan = planRow ?? null;
      currentDecision = decision ?? null;
      renderDecision(currentDecision, planRow);
      renderPlanLog([], decisions);
      setStatus(planRow ? '오늘 저장된 장전 판단과 주문 계획을 불러왔습니다.'
        : '오늘 A1 장전 판단을 불러왔습니다. Agentic L4 주문 계획은 아직 저장되지 않았습니다.');
    }
  } catch {
    // Keep the setup panel usable when no observed record exists yet.
  }
}

function bind() {
  const date = kstDate(Date.now());
  const dateInput = find('#paper-start-date');
  dateInput.value = '2026-09-11';
  dateInput.min = '2026-09-11';
  dateInput.max = date;
  find('#paper-start-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || !event.currentTarget.reportValidity()) return;
    account = {ticker: TICKER, startDate: dateInput.value,
      initialCapital: PAPER_INITIAL_CAPITAL, createdAt: new Date().toISOString()};
    currentRun = null; activeRunId = null; currentPlan = null; currentDecision = null;
    saveAccount(); showAccount(); setBusy(true);
    try {
      setStatus('선택한 시작일부터 저장 분봉의 최근 거래일까지 과거 Agentic 계획을 확인하고 있습니다.');
      await updateResults();
    } catch (error) { setStatus(error.message, 'error'); }
    finally { setBusy(false); }
  });
  find('#paper-record-today').addEventListener('click', async () => {
    if (!account || busy) return;
    setBusy(true);
    try {
      await getOrCreateTodayPlan(kstDate(Date.now()));
      setStatus('오늘의 A1 판단과 Agentic L4 계획을 저장했습니다. 1분봉이 준비되면 결과 다시 계산을 누르세요.', 'success');
      const source = await loadSource();
      await simulateCoveredRange(source.source, source.datasetId, {datasetUpdatedAt: source.datasetUpdatedAt});
    } catch (error) { setStatus(error.message, 'error'); }
    finally { setBusy(false); }
  });
  find('#paper-refresh-view').addEventListener('click', async () => {
    if (!account || busy) return;
    setBusy(true);
    try { await updateResults(); }
    catch (error) { setStatus(error.message, 'error'); }
    finally { setBusy(false); }
  });
  find('#paper-refresh-data').addEventListener('click', async () => {
    if (!account || busy) return;
    setBusy(true);
    try { await refreshLatestMinutes(); }
    catch (error) { setStatus(error.message, 'error'); }
    finally { setBusy(false); }
  });
  startFollowUp();
}

export function mountPaperTrading(requestFunction, runId = '') {
  getResponse = requestFunction;
  if (!initialized) { initialized = true; bind(); }
  account = readAccount();
  if (runId && account?.runId !== runId) {
    account = null; currentPlan = null; currentDecision = null; currentRun = null; activeRunId = null;
  }
  showAccount();
  void loadHistoricalDecisionLog();
  const requestedRun = runId || account?.runId;
  if (requestedRun && requestedRun !== activeRunId) {
    setBusy(true);
    void loadRun(requestedRun).then(run => {
      if (!account) {
        account = {ticker: TICKER, startDate: run.result?.policy?.accountStartDate ?? run.summary.start,
          initialCapital: run.result.metrics.initialCapital, runId: run.id,
          runDatasetId: run.result.datasetId, runDatasetUpdatedAt: run.result.datasetUpdatedAt, lastRunEnd: run.summary.end};
        saveAccount();
      }
      if (requestedRun === runId) find('#paper-setup').hidden = true;
      setStatus('저장된 모의투자 실행을 불러왔습니다.', 'success');
    }).catch(error => setStatus(error.message, 'error')).finally(() => setBusy(false));
  } else if (account?.runId) {
    setStatus('저장된 최근 모의투자 결과를 불러왔습니다.');
  } else if (account) {
    void loadSavedTodayPlan();
  }
}

