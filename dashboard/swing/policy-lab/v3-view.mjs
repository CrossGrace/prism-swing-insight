import {SOURCE_ARMS} from './v3-provider-study.mjs';
import {MARKET_SERIES} from './runtime/v3-market.mjs';
import {SCENARIOS} from './runtime/v3-terms.mjs';
import {providerRuns, providerStatuses} from './v3-runs.mjs';

const element = id => document.getElementById('v3-' + id);
const format = new Intl.NumberFormat('ko-KR', {maximumFractionDigits: 2});
const number = value => Number.isFinite(value) ? format.format(value) : '—';
const percent = value => Number.isFinite(value) ? number(value) + '%' : '—';
const labels = {
  KOSPI_MINUTE: '코스피 장중', KOSDAQ_MINUTE: '코스닥 장중', KOSPI_DAILY: '코스피 이전 종가',
  KOSDAQ_DAILY: '코스닥 이전 종가', SP500: 'S&P 500', NASDAQ: '나스닥', US10Y: '미국 10년물 금리',
  KRWUSD: '원/달러', STOCK_SECTOR: '해당 업종', SEMICONDUCTORS: '반도체', FOREIGN_FLOW: '외국인 수급',
  INSTITUTION_FLOW: '기관 수급', RATE_DECISION: '금리 결정', ECONOMIC_EVENT: '경제 일정', NEWS: '뉴스', DART: '전자공시',
};
const regimes = {STRONG_BULL: '강한 상승장', BULL_PULLBACK: '상승장 조정', SIDEWAYS: '횡보',
  SECTOR_ROTATION: '업종 순환매', BEAR: '하락장', CRISIS: '급락장', MISSING: '자료 미수신'};
const lineColors = {'M11': '#007672', FIXED: '#bb6331', 'V3-E00': '#3a5dad', 'V3-E07': '#956daa'};

let report;
let reference;
let referenceRequest;
const policies = SOURCE_ARMS.filter(([id]) => id !== 'S00');
const policySelect = element('policy');
for (const [id, label] of policies) {
  policySelect.add(new Option(id + ' · ' + label, id));
  const item = document.createElement('li');
  const link = document.createElement('a');
  link.href = '#research/v3/' + id;
  link.textContent = id + ' · ' + label;
  item.append(link);
  element('policy-list').append(item);
}
for (const [index, scenario] of SCENARIOS.entries()) element('case').add(new Option(scenario.id, index));

function addRow(table, values) {
  const row = table.insertRow();
  for (const value of values) row.insertCell().textContent = value;
}

function draw(window, scenario) {
  const canvas = element('equity');
  const series = window.rows.filter(({id, scenarios}) => lineColors[id] && scenarios[scenario]?.dailyEquity?.length);
  const legend = element('legend');
  legend.replaceChildren();
  canvas.hidden = !series.length;
  const width = canvas.clientWidth;
  if (!series.length || width < 1) return;
  const height = 206;
  const ratio = windowDeviceRatio();
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  const context = canvas.getContext('2d');
  context.scale(ratio, ratio);
  const yValues = series.flatMap(row => row.scenarios[scenario].dailyEquity.map(day => day.equity / 1_000_000));
  const min = Math.floor(Math.min(10, ...yValues) * 2) / 2;
  const max = Math.ceil(Math.max(10.5, ...yValues) * 2) / 2;
  const x = index => 44 + index / Math.max(1, window.sessions - 1) * (width - 58);
  const y = value => 8 + (max - value) / (max - min) * (height - 37);
  context.font = '11px system-ui';
  context.fillStyle = '#43555f';
  context.strokeStyle = '#dde5e7';
  for (const tick of [min, (min + max) / 2, max]) {
    context.beginPath();
    context.moveTo(x(0), y(tick));
    context.lineTo(x(window.sessions - 1), y(tick));
    context.stroke();
    context.fillText(number(tick) + '백만', 0, y(tick) + 4);
  }
  context.fillText(window.period[0].slice(5), x(0), height - 6);
  context.textAlign = 'right';
  context.fillText(window.period[1].slice(5), x(window.sessions - 1), height - 6);
  for (const row of series) {
    context.strokeStyle = lineColors[row.id];
    context.lineWidth = 2;
    context.beginPath();
    row.scenarios[scenario].dailyEquity.forEach((day, index) => {
      context[index ? 'lineTo' : 'moveTo'](x(index), y(day.equity / 1_000_000));
    });
    context.stroke();
    const key = document.createElement('span');
    key.style.setProperty('--line-color', lineColors[row.id]);
    key.textContent = row.label;
    legend.append(key);
  }
}

const windowDeviceRatio = () => Math.min(devicePixelRatio || 1, 2);

function renderProviders() {
  const rows = element('provider-rows');
  const api = element('provider-api');
  rows.replaceChildren();
  api.replaceChildren();
  const baseline = report.windows.validation.rows.find(row => row.id === 'M11')?.scenarios[0];
  const comparison = report.providers?.rows ?? SOURCE_ARMS.map(([id, label]) =>
    id === 'S00' && baseline ? {id, label, status: 'REPLAYED', net: baseline.liquidatedNet} : {id, label});
  renderProviderRows(rows, comparison);
  for (const sample of report.providers?.api ?? []) {
    addRow(api, [sample.id, sample.calls, sample.failures + ' / ' + sample.missing, number(sample.p95Ms),
      Number.isFinite(sample.costUsd) ? sample.costUsd.toFixed(4) + ' USD' : '미확인']);
  }
  element('provider-note').textContent = report.providers?.api?.length
    ? '후반 구간 공급자별 비교입니다. 사후 모델 재생의 수익률에는 API 비용이 포함되지 않습니다.'
    : '실제 시황 API 호출 및 비용 원장 미수신';
}

function render() {
  if (!report) return;
  const window = report.windows[element('window').value];
  const index = Number(element('case').value);
  const rows = element('rows');
  rows.replaceChildren();
  element('verdict').textContent = '전진 승격 보류';
  element('sample').textContent = report.ticker + ' · ' + window.period.join(' ~ ') + ' · '
    + window.sessions + '거래일 · 과거 자료 재생';
  for (const arm of window.rows) {
    const row = arm.scenarios[index];
    const missing = row.status === 'INSUFFICIENT_INPUT';
    const pnl = missing ? '자료 부족'
      : row.status === 'FAILOVER' ? percent(row.liquidatedNet) + ' (규칙 복귀)'
        : row.afterApiNet === null ? percent(row.liquidatedNet) + ' (API 비용 미확인)' : percent(row.afterApiNet);
    addRow(rows, [arm.id + ' · ' + arm.label, pnl, missing ? '—' : percent(row.drawdown),
      missing ? '—' : row.wins + ' / ' + row.completed,
      missing ? '—' : percent(row.averageWin) + ' / ' + percent(row.averageLoss),
      missing ? '—' : number(row.profitFactor),
      row.observed + '건' + (row.failed ? ' · 실패/거절 ' + row.failed : ''),
      Number.isFinite(row.apiCostKrw) ? number(row.apiCostKrw) + '원' : '미확인']);
  }
  const latest = window.latest;
  element('market-status').textContent = (regimes[latest.regime] ?? '미확인') + ' · '
    + (latest.marketBasis === 'PRIOR_CLOSE' ? '이전 확정 종가 기준' : latest.marketBasis === 'INTRADAY' ? '장중 기준' : '지수 자료 부족')
    + ' · 지수 확인 ' + window.daysWithIndex + '/' + window.sessions + '일 (장중 ' + window.daysWithIntradayIndex + '일)';
  const details = element('snapshot');
  details.replaceChildren();
  for (const [series, unit] of Object.entries(MARKET_SERIES)) {
    const row = latest.evidence[series];
    const name = document.createElement('dt');
    const value = document.createElement('dd');
    name.textContent = labels[series];
    value.textContent = !row ? '미수신' : unit === 'text' ? row.value : number(row.value) + (unit === 'KRW' ? '원' : unit);
    if (row) value.title = row.source + ' · 이용 가능 ' + row.availableAt;
    details.append(name, value);
  }
  element('review-status').textContent = '독립 전진 표본 미확인 · 연구용 위험한도 검사 위반 '
    + report.readiness.review.testedRiskViolations + '건';
  const walk = element('walk');
  walk.replaceChildren();
  for (const fold of report.walk?.folds ?? []) {
    addRow(walk, [fold.testing.join(' ~ '), fold.selectedId ?? '미선정', percent(fold.validation?.liquidatedNet)]);
  }
  const byId = new Map(window.attribution.map(row => [row.id, row.marginalKrw]));
  const audit = element('audit');
  audit.replaceChildren();
  for (const row of report.audit.slice(0, 100)) {
    addRow(audit, [row.id ?? '—', row.failure ? row.status + ' · ' + row.failure : row.status, row.action ?? '—', number(byId.get(row.id))]);
  }
  element('audit-status').textContent = report.audit.length
    ? '판단 기록 ' + report.audit.length + '건 · 기여도 계산 ' + window.attribution.length + '건'
    : '이 기간의 Luna 판단 원장이 없습니다.';
  element('export').disabled = false;
  renderProviders();
  renderHistory();
  draw(window, index);
}

function renderHistory() {
  const source = report.history;
  const rows = element('history-rows');
  const timeline = element('timeline');
  rows.replaceChildren();
  timeline.replaceChildren();
  const smoke = source?.authenticatedSmoke;
  const verified = smoke ? ' · 실제 Luna 응답 ' + smoke.observations + '건 · Time Machine ' + smoke.newsSessions + '일' : '';
  element('history-status').textContent = source
    ? source.period.join(' ~ ') + ' · ' + source.cadence + '분 간격 · 과거 뉴스 확인 ' + source.newsSessions + '일' + verified
    : '과거 시점 비교 자료를 제공하지 않은 실행입니다.';
  for (const row of source?.rows ?? []) {
    const tr = rows.insertRow();
    const link = document.createElement('a');
    link.textContent = row.id + ' · ' + row.label;
    link.href = '#results/v3-m70-' + row.id;
    const name = tr.insertCell();
    if (report === reference) name.append(link);
    else name.textContent = link.textContent;
    for (const value of [providerStatuses[row.status] ?? row.status,
      row.scheduled === null ? '—' : row.observations + ' / ' + row.scheduled,
      number(row.applied), percent(row.net), percent(row.drawdown)]) tr.insertCell().textContent = value;
  }
  element('history-attribution').textContent = (source?.attribution ?? []).map(({target, control, deltaPct}) =>
    target + '−' + control + ' ' + (Number.isFinite(deltaPct) ? number(deltaPct) + '%p' : '자료 부족')).join(' · ');
  for (const day of source?.timeline ?? report.windows[element('window').value].timeline ?? []) {
    const evidence = day.evidence.map(row => (labels[row.series] ?? row.series) + ' ' +
      new Date(row.availableAt).toLocaleString('ko-KR', {timeZone: 'Asia/Seoul'})).join(' · ');
    addRow(timeline, [day.date, regimes[day.opening], regimes[day.closing], evidence || '미수신']);
  }
}

function renderProviderRows(body, rows) {
  for (const row of rows) {
    addRow(body, [row.id + ' · ' + row.label, providerStatuses[row.status] ?? '미수신',
      number(row.coverage), number(row.observations),
      row.net == null && Number.isFinite(row.beforeApiNet)
        ? percent(row.beforeApiNet) + ' (API 비용 미확인)' : percent(row.net)]);
  }
}

function loadReference() {
  referenceRequest ??= Promise.all(['v3-reference.json', 'v3-provider-reference.json'].map(async file => {
    const response = await fetch(new URL(file, import.meta.url));
    if (!response.ok) throw new Error();
    return response.json();
  })).then(async ([study, providers]) => {
    const history = await fetch(new URL('./v3-history-reference.json', import.meta.url))
      .then(response => response.ok ? response.json() : null).catch(() => null);
    reference = {...study, providers, history};
    report ??= reference;
  }).catch(() => {
    referenceRequest = undefined;
  });
  return referenceRequest;
}

function currentRoute() {
  const [page, version, policyId] = location.hash.slice(1).split('/');
  return {v3: page === 'intelligence' || (page === 'research' && version === 'v3'), policyId};
}

async function show() {
  const {v3, policyId} = currentRoute();
  if (!v3) return;
  if (v3 && policies.some(([id]) => id === policyId)) {
    policySelect.value = policyId;
    element('form').scrollIntoView();
  }
  await loadReference();
  if (currentRoute().v3) {
    if (report) render();
    else element('sample').textContent = '분봉 JSON을 불러와 정책 비교를 실행할 수 있습니다.';
  }
}

window.addEventListener('hashchange', show);
window.addEventListener('resize', () => {
  if (report && currentRoute().v3) render();
});
element('window').addEventListener('change', render);
element('case').addEventListener('change', render);
element('export').addEventListener('click', () => {
  if (!report) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], {type: 'application/json'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'prism-swing-v3-' + report.ticker + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

async function readInput(file, max) {
  if (file.size > max) throw new Error('입력 파일의 크기를 확인하세요.');
  return JSON.parse(await file.text());
}

element('form').addEventListener('submit', async event => {
  event.preventDefault();
  let worker;
  const policyId = policySelect.value;
  element('run').disabled = true;
  element('run-status').textContent = '시점과 비용 조건을 적용해 비교 중입니다.';
  try {
    const source = await readInput(element('dataset').files[0], 4_000_000);
    const file = element('evidence').files[0];
    const evidence = file ? await readInput(file, 20_000_000) : {};
    evidence.disable = [...element('form').querySelectorAll('fieldset input:not(:checked)')].map(input => input.value);
    worker = new Worker(new URL('./v3-worker.mjs', import.meta.url), {type: 'module'});
    report = await new Promise((resolve, reject) => {
      worker.onmessage = ({data}) => data.error ? reject(new Error(data.error)) : resolve(data.report);
      worker.onerror = () => reject(new Error('비교 실행을 시작할 수 없습니다.'));
      worker.postMessage({source, evidence, policyId});
    });
    render();
    const runs = providerRuns(report.ticker, report.windows.validation.period, report.providers.rows);
    if (policyId) runs.reverse();
    const content = JSON.stringify({schema: 'prism-provider-runs-v1', runs});
    const response = await fetch('/.netlify/functions/simulation-runs?import=1', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({file: 'PRISM-V3.json', content}),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      const problem = await response.json().catch(() => null);
      throw new Error('비교 완료 · 기록 저장 실패. ' + (problem?.message ?? '잠시 후 다시 시도하세요.'));
    }
    const {id} = await response.json();
    element('run-status').textContent = '실행 히스토리에 저장했습니다.';
    window.dispatchEvent(new Event('simulation-history-updated'));
    location.hash = 'results/' + id;
  } catch (error) {
    element('run-status').textContent = error.message;
  } finally {
    worker?.terminate();
    element('run').disabled = false;
  }
});

void show();
