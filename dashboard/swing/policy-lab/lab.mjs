import {mountAgenticDecision, renderAgentComparison} from './agentic-decision-view.mjs';
import {mountMarketIntelligence} from './market-intelligence-view.mjs';
import {SOURCE_ARMS} from './v3-provider-study.mjs';
import {HISTORY_ARMS} from './runtime/v3-history-study.mjs';
import {marketTimeline, openTime} from './runtime/v3-market.mjs';
import {POINT_A} from './runtime/point-a.mjs';
import {readAgentTrace, readForwardPaper, readWalkForward} from './research.mjs';
import {LADDER_DEFAULTS, RESTING_DEFAULTS, DEFAULT_WEIGHTS, isLadderMode} from './capital-ladder.mjs';
import {BASELINE, ENTRY_MODES, FIELDS, MAX_DATASET_BYTES, STRATEGIES, TICKERS, prepareReplay, validatePolicy} from './replay.mjs';
import {MIXED_PRESET, rankSizing, sizingCandidates, sizingMetrics} from './sizing.mjs';
import {showChart} from './chart.mjs';
import {lineageForRun, renderLineage} from './lineage.mjs';
import {MAX_MACRO_BYTES} from './runtime/macro-overlay.mjs';
import {ratioLabel} from './formatters.mjs';
import {loadRecordedProviderRuns, providerStatuses, OCI_STUDY_DATASET} from './v3-runs.mjs';

const key = 'prism-oci-policies-v1';
const find = selector => document.querySelector(selector);
const form = find('#policy-form');
const select = find('#policy-select');
const coverage = find('#coverage');
const ticker = find('#dataset-ticker');
const remoteButton = find('#load-supabase');
const refreshButton = find('#refresh-kis');
const evidenceInput = find('#policy-evidence');
const marketButton = find('#load-market-history');
const marketStatus = find('#market-history-status');
const macroInput = find('#macro-file');
const scope = find('#scope');
const startDay = find('#start-day');
const endDay = find('#end-day');
const saveStatus = find('#save-status');
const runButton = find('#run-simulation');
const initialCapital = find('#initial-capital');
const runStatus = find('#run-status');
const sizingForm = find('#sizing-form');
const sizingButton = find('#search-sizing');
const sizingStatus = find('#sizing-status');
const entryMode = form.elements.namedItem('entryMode');
entryMode.replaceChildren(...Object.entries(ENTRY_MODES).map(([id, label]) => new Option(label, id)));
form.elements.evidenceArm.append(...[...SOURCE_ARMS.slice(1), ...HISTORY_ARMS]
  .map(([id, label]) => new Option(label, id)));
const historyStatus = find('#history-status');
const resultStatus = find('#result-status');
const historyList = find('#history-list');
const favoritesList = find('#favorites-list');
const favoriteStatus = find('#favorite-status');
const moreFavorites = find('#more-favorites');
const retryFavorites = find('#retry-favorites');
const more = find('#more-history');
const retry = find('#retry-history');
const details = find('#result-detail');
const empty = find('#result-empty');
const price = new Intl.NumberFormat('ko-KR', {maximumFractionDigits: 2});
const timestamp = new Intl.DateTimeFormat('ko-KR', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul',
});
const percentage = value => !Number.isFinite(value) ? '—' : value.toFixed(2) + '%';
const moneyLabel = value => Number.isFinite(value) ? price.format(value) + '원' : '—';
const formatTime = value => value.slice(0, 2) + ':' + value.slice(2, 4);
const names = {all: '전체', search: '탐색', validation: '후반 검증'};
const reasons = {
  CONNORS_SMA5_EXIT: '5봉 평균 회복', DONCHIAN_LOW_EXIT: '10봉 저가 이탈', NR7_LOW_EXIT: 'NR7 저가 이탈',
  MINUTE_TIME_EXIT: '최대 보유 시간', STOP_GAP: '갭 하락 손절', TAKE_GAP_CAPPED: '갭 상승 익절',
  STOP_FIRST_OR_COLLISION: '손절 우선', STOP: '손절', TAKE: '익절', TAKE_STAGE: '분할 익절',
  SESSION_END_EXIT: '장 종료', TIME_EXIT: '최대 보유일', POLICY_SIGNAL: '정책 신호', PYRAMID_ADD: '추세 증액',
};
let dataset;
let editedPolicy;
let historySeed;
let datasetGeneration = 0;
let refreshJob;
let loadingMarket = false;
let selectedMarket;
let loadingData = false;
let running = false;
let sizing = false;
let retryRun;
let historyLoaded = false;
let historyRows = [];
let recordedRuns = [];
let recordedRequest;
let historyRequest;
let favoritesRequest;
let favoritesBefore;
let favoritesLoaded = false;
const favoriteUpdates = new Set();
let moreBefore;
let currentRun;
let detailRequest;

for (const [field, label, min, max, step] of FIELDS) {
  const wrapper = document.createElement('label');
  wrapper.textContent = label;
  const input = document.createElement('input');
  Object.assign(input, {name: field, type: 'number', min, max, step, required: true});
  wrapper.append(input);
  form.querySelector('.fields').append(wrapper);
}

const weights = DEFAULT_WEIGHTS.map((value, index) => {
  const label = document.createElement('label');
  label.textContent = (index + 1) + '차 자본 비중 (%)';
  const input = document.createElement('input');
  Object.assign(input, {type: 'number', min: index === 6 ? 0 : 0.01, max: 100, step: 0.01, value, required: true});
  label.append(input);
  find('#ladder-weights').append(label);
  return input;
});
const restingMode = () => entryMode.value === 'restingLadder';
const ladderMode = () => isLadderMode(entryMode.value);
const ladderCommon = ['addStepPct', 'stop', 'fee', 'tax', 'slip'];
const restingFields = ['maxHoldDays', 'maxExposurePct', 'maxAddShares', 'maxPositionShares'];
const ladderFieldVisible = (mode, field) =>
  ladderCommon.includes(field) || (mode === 'restingLadder' && restingFields.includes(field));
for (const strategy of STRATEGIES) {
  const label = document.createElement('label');
  label.className = 'strategy-option';
  const checkbox = document.createElement('input');
  Object.assign(checkbox, {type: 'checkbox', name: 'strategies', value: strategy.id});
  const copy = document.createElement('span');
  const name = document.createElement('strong');
  const detail = document.createElement('small');
  name.textContent = strategy.name;
  detail.textContent = strategy.detail;
  copy.append(name, detail);
  label.append(checkbox, copy);
  find('#strategy-options').append(label);
}

function storedPolicies() {
  try {
    const stored = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(stored) && stored.length > 0 && stored.length <= 24
        && stored.every(entry => typeof entry?.id === 'string')
        && new Set(stored.map(entry => entry.id)).size === stored.length) {
      return stored.map(validatePolicy);
    }
  } catch {
    // A stale or unavailable local store can start with the verified baseline.
  }
  return [{...BASELINE}];
}

let policies = storedPolicies();

function save(message) {
  try {
    localStorage.setItem(key, JSON.stringify(policies));
    saveStatus.textContent = message;
  } catch {
    saveStatus.textContent = '현재 탭에 저장했습니다. 브라우저 저장 공간을 사용할 수 없습니다.';
  }
}

function showPolicies(id) {
  select.replaceChildren(...policies.map(policy => new Option(policy.name, policy.id)));
  select.value = id;
  const policy = policies.find(item => item.id === id);
  loadPolicyFields(policy);
  saveStatus.textContent = '정책 편집본은 이 브라우저에 저장됩니다.';
}

function loadPolicyFields(policy) {
  editedPolicy = policy;
  evidenceInput.value = '';
  macroInput.value = '';
  find('#policy-source').hidden = !policy.sourceRunId;
  find('#policy-source-link').href = '#results/' + (policy.sourceRunId ?? '');
  form.elements.agentMode.value = policy.agentMode ?? '';
  form.elements.evidenceArm.value = policy.evidenceArm ?? '';
  for (const field of ['lunaEnabled', 'marketEnabled', 'adaptivePricing']) form.elements[field].checked = policy[field] === true;
  for (const field of ['name', 'entryMode', ...FIELDS.map(([field]) => field)]) {
    form.elements.namedItem(field).value = policy[field];
  }
  weights.forEach((input, i) => {input.value = (policy.weights ?? DEFAULT_WEIGHTS)[i];});
  form.elements.stopAnchor.value = policy.stopAnchor ?? 'average';
  form.elements.restingDepth.value = policy.restingDepth ?? 1;
  form.elements.signalHoldDays.value = policy.signalHoldDays ?? 0;
  form.elements.addMode.value = policy.addMode ?? 'close';
  form.elements.entryDip.value = policy.entryDip ?? LADDER_DEFAULTS.entryDip;
  form.elements.targets.value = (policy.targets ?? LADDER_DEFAULTS.targets).join(', ');
  for (const checkbox of form.querySelectorAll('input[name="strategies"]')) {
    checkbox.checked = policy.strategies.includes(checkbox.value);
  }
  updatePolicyFields();
}

function updatePolicyFields() {
  form.elements.namedItem('hold').disabled = form.elements.namedItem('maxHoldDays').valueAsNumber > 1;
  find('#ladder-inputs').hidden = find('#ladder-inputs').disabled = !ladderMode();
  for (const [field] of FIELDS) {
    form.elements[field].parentElement.hidden = ladderMode() && !ladderFieldVisible(entryMode.value, field);
  }
  for (const field of ['signalHoldDays', 'addMode']) {
    form.elements[field].parentElement.hidden = entryMode.value !== 'capitalLadder';
  }
  const luna = form.elements.lunaEnabled.checked;
  const market = form.elements.marketEnabled.checked;
  find('#policy-supervision').disabled = !ladderMode();
  find('#resting-depth').hidden = !restingMode();
  find('#adaptive-pricing').hidden = !restingMode();
  find('#evidence-arm-field').hidden = !ladderMode() || !luna && !market;
  form.elements.stopAnchor.disabled = restingMode();
  find('#policy-evidence-field').hidden = !ladderMode() || !luna && !market;
  marketButton.hidden = !ladderMode() || !market;
  updateMarketButton();
  find('#macro-file-field').hidden = !restingMode() || ticker.value !== '010060' || !luna || !market;
  find('#supervision-hint').textContent = !ladderMode() ? '분할매수 정책에서 판단 옵션을 사용할 수 있습니다.'
    : luna ? 'Luna 판단에는 해당 기간의 원래 판단 기록이 필요합니다.'
      : market ? '시황 판단만 사용하면 선택 기간의 Supabase 관측을 자동으로 불러옵니다.' : '';
  for (const id of ['#legacy-hold','#legacy-sizing']) find(id).hidden = ladderMode();
  sizingForm.closest('section').hidden = ladderMode();
  find('#signal-options').hidden = entryMode.value !== 'standard';
}

function draftPolicy() {
  const values = new FormData(form);
  return validatePolicy({
    ...editedPolicy, id: editedPolicy.id, name: values.get('name').trim(),
    agentMode: ladderMode() ? form.elements.agentMode.value || null : null,
    lunaEnabled: ladderMode() && form.elements.lunaEnabled.checked,
    marketEnabled: ladderMode() && form.elements.marketEnabled.checked,
    adaptivePricing: restingMode() && form.elements.adaptivePricing.checked,
    evidenceArm: ladderMode() ? form.elements.evidenceArm.value || null : null,
    ...Object.fromEntries(FIELDS.map(([field]) => [field, form.elements.namedItem(field).valueAsNumber])),
    ...(ladderMode() ? {weights: weights.map(e=>e.valueAsNumber), targets: form.elements.targets.value.split(',').map(Number),
      entryDip: form.elements.entryDip.valueAsNumber,
      stopAnchor: restingMode() ? 'average' : form.elements.stopAnchor.value,
      restingDepth: restingMode() ? form.elements.restingDepth.valueAsNumber : 1, addMode: restingMode() ? 'close' : form.elements.addMode.value,
      ...(restingMode() ? {} : {signalHoldDays: Number(form.elements.signalHoldDays.value)})} : {}),
    entryMode: entryMode.value, strategies: values.getAll('strategies'),
  });
}

form.addEventListener('submit', event => {
  event.preventDefault();
  try {
    if (policies.length >= 24) throw new Error('정책은 최대 24개까지 저장할 수 있습니다.');
    const policy = {...draftPolicy(), id: crypto.randomUUID()};
    policies.push(policy);
    editedPolicy = policy;
    select.replaceChildren(...policies.map(entry => new Option(entry.name, entry.id)));
    select.value = policy.id;
    save('신규 정책으로 저장했습니다.');
  } catch (error) {
    saveStatus.textContent = error.message;
  }
});
entryMode.addEventListener('change', () => {
  if (ladderMode()) {
    for (const field of ladderCommon) form.elements[field].value = LADDER_DEFAULTS[field];
    if (restingMode()) {
      form.elements.maxHoldDays.value = RESTING_DEFAULTS.maxHoldDays;
      form.elements.stopAnchor.value = 'average';
      form.elements.entryDip.value = RESTING_DEFAULTS.entryDip;
      form.elements.targets.value = RESTING_DEFAULTS.targets.join(', ');
    }
  }
  updatePolicyFields();
});
form.addEventListener('input', () => {
  updatePolicyFields();
  saveStatus.textContent = '현재 입력값으로 실행할 수 있습니다. 보관하려면 정책을 저장하세요.';
});
select.addEventListener('change', () => showPolicies(select.value));
function loadPreset(id, preset) {
  if (!policies.some(policy => policy.id === id)) {
    if (policies.length >= 24) {
      saveStatus.textContent = '정책은 최대 24개까지 저장할 수 있습니다.';
      return;
    }
    policies.push({...preset, id});
    save('정책을 추가했습니다.');
  }
  showPolicies(id);
}
find('#load-mixed-policy').addEventListener('click', () => loadPreset('oci-mixed-sizing', MIXED_PRESET));
find('#load-ladder').addEventListener('click', () => loadPreset('oci-capital-ladder', {
  ...BASELINE, ...LADDER_DEFAULTS, name: 'OCI 자본금 분할매수', entryMode: 'capitalLadder',
}));
find('#load-resting').addEventListener('click', () => loadPreset('oci-resting-ladder', {
  ...BASELINE, ...LADDER_DEFAULTS, ...RESTING_DEFAULTS,
  name: 'OCI 일일 지정가 분할매수', entryMode: 'restingLadder',
}));

initialCapital.addEventListener('input', updateRunButton);

function updateRunButton() {
  const unavailable = !dataset || loadingData || running || sizing || dataset.ticker !== ticker.value
    || !Number.isSafeInteger(Number(initialCapital.value)) || Number(initialCapital.value) <= 0;
  runButton.disabled = unavailable;
  sizingButton.disabled = unavailable;
}

function marketKey() {
  return [dataset?.id, ticker.value, startDay.value, endDay.value].join('/');
}

function updateMarketButton() {
  marketButton.disabled = !dataset || ticker.value !== dataset.ticker || loadingData || loadingMarket
    || !startDay.value || !endDay.value;
  if (selectedMarket?.key !== marketKey()) marketStatus.textContent = '';
}

function updateDates(preferredStart) {
  if (!dataset) return;
  const {search, validation} = dataset.data;
  const sessions = scope.value === 'search' ? search : scope.value === 'validation' ? validation : [...search, ...validation];
  const dates = sessions.map(({date}) => date);
  startDay.replaceChildren(...dates.map(date => new Option(date, date)));
  endDay.replaceChildren(...dates.map(date => new Option(date, date)));
  if (dates.includes(preferredStart)) startDay.value = preferredStart;
  endDay.value = dates.at(-1);
  updateMarketButton();
}

function loadData(raw, id) {
  if (new Blob([raw]).size > MAX_DATASET_BYTES) throw new Error('최대 4 MB의 분봉 데이터를 사용할 수 있습니다.');
  const source = JSON.parse(raw);
  const data = prepareReplay(source);
  dataset = {id, data, ticker: source.ticker};
  ticker.value = source.ticker;
  updatePolicyFields();
  const preferredStart = historySeed?.ticker === source.ticker ? historySeed.start : undefined;
  updateDates(preferredStart);
  find('#date-controls').hidden = false;
  dataset.coverage = TICKERS.get(source.ticker) + ' · Supabase · '
    + data.barCount.toLocaleString('ko-KR') + '봉 · ' + data.search[0].date + ' ~ ' + data.validation.at(-1).date;
  coverage.textContent = dataset.coverage;
  updateRunButton();
}

function showSizingRows(rows) {
  const table = find('#sizing-candidates');
  table.replaceChildren();
  for (const {policy, metrics} of rows.slice(0, 15)) {
    const row = table.insertRow();
    const values = [
      policy.firstEntryKrw ? moneyLabel(policy.firstEntryKrw) : '균등 분할',
      policy.buyTranches === 1 ? '—' : policy.maxAddShares || '제한 없음',
      policy.buyTranches, policy.buyTranches === 1 ? '—' : percentage(policy.addStepPct), percentage(metrics.net), percentage(metrics.drawdown),
      metrics.count, metrics.adds,
    ];
    for (const value of values) row.insertCell().textContent = value;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '설정에 적용';
    button.addEventListener('click', () => {
      loadPolicyFields(policy);
      saveStatus.textContent = '후보를 편집기에 적용했습니다. 설정을 보관하려면 정책을 저장하세요.';
      form.elements.namedItem('firstEntryKrw').focus();
    });
    row.insertCell().append(button);
  }
  find('#sizing-results').hidden = rows.length === 0;
}

sizingForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (sizingButton.disabled || !form.reportValidity()) return;
  const range = sessions => sessions.filter(({date}) => date >= startDay.value && date <= endDay.value);
  const search = range(dataset.data.search);
  const validation = range(dataset.data.validation);
  showSizingRows([]);
  if (!search.length || !validation.length) {
    sizingStatus.textContent = '전체 구간을 선택하고 탐색·후반 거래일이 모두 포함되도록 기간을 지정하세요.';
    return;
  }

  sizing = true;
  updateRunButton();
  try {
    const policy = draftPolicy();
    const capital = Number(initialCapital.value);
    const candidates = sizingCandidates(policy, Object.fromEntries(new FormData(sizingForm)));
    const rows = [];
    for (const [index, candidate] of candidates.entries()) {
      if (index % 4 === 0) {
        sizingStatus.textContent = '탐색 구간을 비교하는 중입니다. ' + index + '/' + candidates.length;
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      rows.push({policy: candidate, metrics: sizingMetrics(search, candidate, capital)});
    }
    const ranked = rankSizing(rows);
    showSizingRows(ranked);
    if (!ranked.length) {
      sizingStatus.textContent = '탐색 구간에서 완료 거래가 2건 이상인 후보가 없습니다.';
      return;
    }
    const winner = sizingMetrics(validation, ranked[0].policy, capital);
    const baseline = sizingMetrics(validation, policy, capital);
    sizingStatus.textContent = candidates.length + '개 비교 · 완료 거래 2건 이상 ' + ranked.length
      + '개 · 상위 최대 15개 표시. ' + search[0].date + ' ~ ' + search.at(-1).date
      + ' 탐색 1위의 후반 수익률 ' + percentage(winner.net)
      + ', 낙폭 ' + percentage(winner.drawdown) + ', 거래 ' + winner.count + '건'
      + ' · 현재 설정의 후반 수익률 ' + percentage(baseline.net) + ' (' + validation[0].date
      + ' ~ ' + validation.at(-1).date + ').';
  } catch (error) {
    sizingStatus.textContent = error.message;
  } finally {
    sizing = false;
    updateRunButton();
  }
});

async function loadDataset(read) {
  loadingData = true;
  updateRunButton();
  updateMarketButton();
  for (const input of [ticker, remoteButton, refreshButton]) input.disabled = true;
  const generation = datasetGeneration;
  coverage.textContent = '분봉을 불러오는 중입니다.';
  try {
    await read(() => generation === datasetGeneration);
  } catch (error) {
    const message = error instanceof SyntaxError ? '분봉 데이터 형식을 확인하세요.' : error.message;
    if (generation !== datasetGeneration) return;
    coverage.textContent = dataset && dataset.ticker === ticker.value
      ? dataset.coverage + ' · 새 데이터 불러오기 실패. ' + message : message;
  } finally {
    for (const input of [ticker, remoteButton, refreshButton]) input.disabled = false;
    loadingData = false;
    updateRunButton();
    updateMarketButton();
  }
}

async function getResponse(path, options) {
  const response = await fetch('/.netlify/functions/' + path, {
    cache: 'no-store', signal: AbortSignal.timeout(20000), ...options,
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    const error = new Error(problem?.message ?? '요청을 처리하지 못했습니다.');
    error.status = response.status;
    throw error;
  }
  return response;
}

async function loadStoredMinutes(symbol, current, datasetId) {
  const response = await getResponse('minute-dataset?' + new URLSearchParams({
    ticker: symbol, ...(datasetId ? {id: datasetId} : {}),
  }));
  const id = response.headers.get('X-Dataset-Id');
  if (!id || !/^[0-9a-f]{64}$/.test(id)) throw new Error('Supabase 분봉 데이터 번호를 확인할 수 없습니다.');
  const raw = await response.text();
  if (current()) loadData(raw, id);
}

remoteButton.addEventListener('click', () => loadDataset(current => loadStoredMinutes(ticker.value, current)));
refreshButton.addEventListener('click', () => loadDataset(async current => {
  const symbol = ticker.value;
  const path = 'minute-refresh?' + new URLSearchParams({ticker: symbol});
  coverage.textContent = '한투에 마감 분봉 갱신을 요청하는 중입니다.';
  if (refreshJob?.ticker !== symbol) {
    const start = getResponse(path, {method: 'POST'});
    const existing = dataset?.ticker === symbol ? null : loadStoredMinutes(symbol, current).catch(() => {});
    const [response] = await Promise.allSettled([start, existing]);
    if (response.status === 'rejected') throw response.reason;
    refreshJob = {ticker: symbol, id: (await response.value.json()).id};
  }
  const deadline = Date.now() + 40 * 60_000;
  let consecutiveErrors = 0;
  while (current() && Date.now() < deadline) {
    let state;
    try {
      const response = await getResponse(path + '&id=' + refreshJob.id);
      state = await response.json();
      consecutiveErrors = 0;
    } catch (error) {
      if (![undefined, 429, 502, 503, 504].includes(error.status) || ++consecutiveErrors >= 3) throw error;
      await new Promise(resolve => setTimeout(resolve, 5000));
      continue;
    }
    const {status, datasetId} = state;
    if (status === 'completed') {
      refreshJob = null;
      await loadStoredMinutes(symbol, current, datasetId);
      return;
    }
    if (status === 'failed') {
      refreshJob = null;
      throw new Error('한투 분봉 갱신에 실패했습니다. 잠시 후 다시 시도하세요.');
    }
    const stored = dataset?.ticker === symbol ? dataset.coverage + ' · ' : '';
    coverage.textContent = stored + '한투 마감 분봉을 수집하고 Supabase에 저장하는 중입니다.';
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  if (current()) throw new Error('처리 시간이 길어지고 있습니다. 같은 버튼을 눌러 진행 상태를 확인하세요.');
}));

marketButton.addEventListener('click', async () => {
  const key = marketKey();
  const symbol = ticker.value;
  const start = startDay.value;
  const end = endDay.value;
  const sessions = [...dataset.data.search, ...dataset.data.validation].filter(({date}) => date >= start && date <= end);
  loadingMarket = true;
  updateMarketButton();
  marketStatus.textContent = 'Supabase 시황을 불러오는 중입니다.';
  try {
    const response = await getResponse('simulation-runs?' + new URLSearchParams({market: '1', ticker: symbol, start, end}));
    const {market} = await response.json();
    if (key !== marketKey()) return;
    const sample = marketTimeline(market);
    const count = sessions.filter(({date, bars}) => bars.some(({minute}) =>
      sample(openTime(date, minute), symbol).regime !== 'MISSING')).length;
    selectedMarket = {key, market};
    marketStatus.textContent = start + ' ~ ' + end + ' · 시황 ' + count + '/' + sessions.length + '거래일 · '
      + (count !== sessions.length ? '일부 거래일의 지수 자료가 없습니다.'
        : form.elements.lunaEnabled.checked ? 'Luna 판단 기록은 별도로 필요합니다.' : '시뮬레이션에 사용합니다.');
  } catch (error) {
    if (key === marketKey()) {
      selectedMarket = {key};
      marketStatus.textContent = error.message;
    }
  } finally {
    loadingMarket = false;
    updateMarketButton();
  }
});

ticker.addEventListener('change', () => {
  updatePolicyFields();
  const loaded = dataset?.ticker === ticker.value;
  find('#date-controls').hidden = !loaded;
  coverage.textContent = loaded
    ? dataset.coverage
    : '이 종목의 분봉 데이터를 불러오세요.';
  updateRunButton();
  updateMarketButton();
});
scope.addEventListener('change', () => updateDates());
startDay.addEventListener('change', () => {
  if (endDay.value < startDay.value) endDay.value = startDay.value;
  updateMarketButton();
});
endDay.addEventListener('change', () => {
  if (endDay.value < startDay.value) startDay.value = endDay.value;
  updateMarketButton();
});

function describeList(list, entries) {
  list.replaceChildren(...entries.map(([label, value]) => {
    const group = document.createElement('div');
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    group.append(term, description);
    return group;
  }));
}

const v4Audit = find('#v4-audit');
let v4Loaded = false;
function renderV4Audit(report) {
  const arms = {SIGNAL_OFF: '신호 후 주문', SIGNAL_ON: '신호 후 주문',
    PREORDER_OFF: '지정가 선주문', PREORDER_ON: '지정가 선주문'};
  const states = {OFF: 'OFF', ON_FAILED: '응답 미확보', ON_PARTIAL: '일부 응답',
    ON_MOCK: '모의 응답', ON_REPLAY: '과거 판단 재생'};
  if (report?.schema !== 'prism-swing-v4-study' || !Array.isArray(report.rows)
      || report.rows.length !== 4 || new Set(report.rows.map(row => row?.id)).size !== 4
      || !report.rows.every(row => Object.hasOwn(arms, row?.id) && Object.hasOwn(states, row.state))) {
    throw new Error('V4 비교 결과 JSON을 선택하세요.');
  }
  const pair = (value, total) => value == null || total == null ? '—' : value + ' / ' + total;
  const rows = report.rows.map(({id, state, responses, applied, coverage, expected, metrics}) => {
    const row = document.createElement('tr');
    const values = [arms[id], states[state], pair(responses, applied), pair(coverage, expected),
      percentage(metrics?.afterApiNet), percentage(metrics?.drawdown), pair(metrics?.filled, metrics?.submitted)];
    for (const value of values) row.insertCell().textContent = value;
    return row;
  });
  find('#v4-audit-rows').replaceChildren(...rows);
  find('#v4-audit-table').hidden = false;
  find('#v4-audit-status').textContent = (report.period ?? []).join(' ~ ') + ' · 후보 판정 보류';
  v4Loaded = true;
}
v4Audit.addEventListener('toggle', async () => {
  if (!v4Audit.open || v4Loaded) return;
  try {
    const response = await fetch(new URL('./v4-reference.json', import.meta.url));
    if (!response.ok) throw new Error();
    const report = await response.json();
    if (!v4Loaded) renderV4Audit(report);
  } catch {
    if (!v4Loaded) find('#v4-audit-status').textContent = '저장된 기록을 불러오지 못했습니다.';
  }
});
find('#v4-report-file').addEventListener('change', async event => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    if (file.size > MAX_DATASET_BYTES) throw new Error('결과 파일은 최대 4 MB입니다.');
    renderV4Audit(JSON.parse(await file.text()));
  } catch (error) {
    find('#v4-audit-status').textContent = error instanceof SyntaxError
      ? 'JSON 파일 형식을 확인하세요.' : error.message;
  } finally {
    event.target.value = '';
  }
});

function renderProviderDetails(provider) {
  find('#provider-detail').hidden = !provider;
  if (!provider) return;
  const {id, status, observations, coverage, apiCostKrw, net, decisions, macroCoverage} = provider;
  describeList(find('#provider-parameters'), [
    ['비교 정책', id === 'S00' ? 'S00 · M11 눌림 반등' : id],
    ['검증 상태', providerStatuses[status]], ['시황 확보 거래일', coverage ?? '—'],
    ['Luna 관측', (provider.lunaEnabled === false || ['S00', 'B01', 'B02'].includes(id)) ? '규칙만 사용' : observations ?? '—'],
    ...(macroCoverage ? [['장전 거시경제', macroCoverage.filter(day => day.snapshotAt).length
      + '/' + macroCoverage.length + '거래일']] : []),
    ['Luna 비용', moneyLabel(apiCostKrw)], ['비교 수익률', percentage(net)],
  ]);
  find('#provider-evidence-status').textContent = decisions.length ? ''
    : (provider.lunaEnabled === false || ['S00', 'B01', 'B02'].includes(id)) ? 'Luna 판단을 사용하지 않은 기준 정책입니다.'
      : '이 실행에 연결된 Luna 판단 원장이 없습니다.';
  find('#provider-decisions').hidden = !decisions.length;
  const actions = {KEEP:'유지', PAUSE:'매수 일시 중지', WIDEN:'매수 간격 확대', REDUCE:'매수 3% 감액',
    TIGHTEN:'익절·추적 조건 강화'};
  const roles = {market:'시장', buy:'매수', sell:'매도'};
  find('#provider-decision-rows').replaceChildren(...decisions.map(decision => {
    const row = document.createElement('tr');
    const completed = new Date(decision.completedAt);
    const evidence = decision.evidence.map(item => [item.source, item.series, item.id,
      Number.isFinite(item.value) ? price.format(item.value) : item.value, item.availableAt].filter(Boolean).join(' · '));
    for (const value of [Number.isFinite(completed.getTime()) ? timestamp.format(completed) : '—',
      [roles[decision.role], decision.model].filter(Boolean).join(' · '),
      actions[decision.action] ?? decision.status, decision.applied ? '반영' : '변경 없음',
      evidence.join(' · ') || '—', decision.id]) row.insertCell().textContent = value;
    return row;
  }));
}

function renderResult({id, summary, result, created_at}) {
  const revision = lineageForRun(id, result);
  const lineageLink = find('#result-lineage-link');
  lineageLink.hidden = !revision;
  find('#result-lineage-missing').hidden = Boolean(revision);
  if (revision) lineageLink.href = '#editor/' + revision;
  else lineageLink.removeAttribute('href');
  const {metrics, policy: savedPolicy = {}, trades = [], events = [], orders, macroDecisions = [], series = [], provider} = result;
  const policy = id === POINT_A.runId ? POINT_A.policy : savedPolicy;
  renderProviderDetails(provider);
  find('#order-panel').hidden = !orders;
  if (orders) {
    const status = {FILLED: '체결', EXPIRED: '당일 만료', CANCELLED_EXIT: '청산으로 취소'};
    find('#order-summary').textContent = '지정가 주문 ' + orders.length + '건 · 매크로 의견 ' + macroDecisions.length + '건';
    const decisionsById = new Map(macroDecisions.map(decision => [decision.request_id, decision]));
    find('#order-rows').replaceChildren(...orders.map(order => {
      const row = document.createElement('tr');
      const labels = [
        order.pausedBy && '일시 중지' + (order.pausedTouches ? ' ' + order.pausedTouches + '회' : ''),
        order.decisionId && '감액' + (Number.isFinite(order.reductionPct) ? ' ' + order.reductionPct + '%' : ''),
      ].filter(Boolean);
      const decisionIds = [...(order.pauseDecisionIds ?? [order.pausedBy]), order.decisionId, order.priceDecisionId].filter(Boolean);
      const sources = [...new Set(decisionIds.flatMap(id => {
        const decision = decisionsById.get(id);
        const cited = decision?.opinion?.evidence_ids;
        return Array.isArray(cited) && Array.isArray(decision.macro_evidence)
          ? decision.macro_evidence.filter(source => cited.includes(source.id)).map(source => source.source).filter(Boolean)
          : [];
      }))];
      const macro = [...labels, ...sources, ...(provider ? [...new Set(decisionIds)] : [])].join(' · ');
      for (const value of [order.date, order.time ? formatTime(order.time) : '장 시작 전',
        order.stage, moneyLabel(order.limit), status[order.status], order.fillTime ? formatTime(order.fillTime) : '—', macro || '—']) {
        row.insertCell().textContent = value;
      }
      return row;
    }));
  }
  const imported = result.historySource?.kind === 'import';
  const importedSummary = imported && !trades.length && !events.length && result.historySource.count > 0;
  const count = provider ? summary.count : imported ? result.historySource.count : trades.length;
  const history = events.length ? events : trades.flatMap((trade, index) => [
    {id: `${index}-buy`, campaignId: trade.id ?? String(index + 1), date: trade.date, time: trade.entry,
      side: 'buy', reason: 'POLICY_SIGNAL', price: trade.buy, shares: trade.shares ?? null},
    {id: `${index}-sell`, campaignId: trade.id ?? String(index + 1), date: trade.exitDate ?? trade.date,
      time: trade.exit, side: 'sell', reason: trade.reason, price: trade.sell, shares: trade.shares ?? null, realizedPnl: trade.realizedPnl},
  ]);
  find('#result-title').textContent = summary.name;
  find('#result-meta').textContent = TICKERS.get(summary.ticker) + ' · ' + summary.start + ' ~ ' + summary.end
    + ' · ' + names[summary.scope] + ' · ' + (summary.origin ?? '대시보드 실행')
    + ' · ' + timestamp.format(new Date(created_at));
  renderAgentComparison(result.agentComparison, percentage, ratioLabel);
  describeList(find('#metrics'), [
    ...(Number.isFinite(metrics.net) || !Number.isFinite(metrics.liquidatedNet)
      ? [['종가 평가 수익', percentage(metrics.net)]] : []),
    ...(Number.isFinite(metrics.netPnl) ? [['비용 후 손익', moneyLabel(metrics.netPnl)]] : []),
    ...(Number.isFinite(metrics.liquidatedNet) ? [['청산 비용 포함 수익', percentage(metrics.liquidatedNet)]] : []), ['최대 낙폭', percentage(metrics.drawdown)],
    ['완료 거래', count == null ? '—' : count + '건'],
    ['열린 포지션', Number.isFinite(metrics.shares) ? (metrics.shares ? price.format(metrics.shares) + '주' : '없음') : '—'],
    ['현금 잔액', moneyLabel(metrics.cash)], ['보유 주식 평가액', moneyLabel(metrics.stockValue)],
    ['최종 평가액', moneyLabel(metrics.endingEquity)], ['실현 손익', moneyLabel(metrics.realizedPnl)],
    ['미실현 손익', moneyLabel(metrics.unrealizedPnl)], ['승률', percentage(metrics.win)],
    ...(result.stress ?? []).map(row => [
      '슬리피지 ' + row.slip + 'bp · 추가 지연 ' + row.delay + '분', percentage(row.net)]),
    ['이긴 거래 평균', percentage(metrics.averageWin)], ['진 거래 평균', percentage(metrics.averageLoss)],
    ['손익비', ratioLabel(metrics.payoffRatio)],
  ]);
  describeList(find('#parameters'), [
    ...(isLadderMode(policy.entryMode) ? [
      ['단계별 자본 비중 (%)', policy.weights?.join(' · ') ?? '—'], ['3단계 익절 (%)', policy.targets?.join(' · ') ?? '—'],
      ['첫 진입 하락폭 (%)', policy.entryDip], ['손절 활성 시점', '6차 체결 후'],
      ...(policy.entryMode === 'capitalLadder' ? [['최대 보유 거래일', policy.signalHoldDays || '제한 없음'],
        ['추가매수 조건', policy.addMode === 'up' ? '반등 확인' : '종가 하락폭']] : []),
      ['손절 기준', policy.stopAnchor === 'sixth' ? '6차 체결가' : '잔량 가중평단'],
    ] : []),
    ...FIELDS.filter(([field]) => !isLadderMode(policy.entryMode) || ladderFieldVisible(policy.entryMode, field))
      .map(([field, label]) => [label, policy[field] ?? '—']),
    ['진입 방식', ENTRY_MODES[policy.entryMode] ?? '기존 실행 기록'],
    ['적용 매수 신호', policy.entryMode && policy.entryMode !== 'standard' ? ENTRY_MODES[policy.entryMode] : policy.strategies
      ? policy.strategies.map(id => STRATEGIES.find(item => item.id === id)?.name ?? id).join(', ') || '없음'
      : '기존 실행 기록'],
    ...(result.historySource?.notes ? [['실행 조건', result.historySource.notes]] : []),
    ...(['lunaEnabled', 'marketEnabled'].filter(field => policy[field] !== undefined)
      .map(field => [field === 'lunaEnabled' ? 'Luna 판단' : '시황 판단', policy[field] ? '켜짐' : '꺼짐'])),
    ['시뮬레이션 초기 현금', moneyLabel(metrics.initialCapital)],
  ]);
  find('#copy-policy-status').textContent = '';
  find('#copy-audit-policy').onclick = () => {
    try {
      if (!policy || !Object.keys(policy).some(key => key !== 'name' && key !== 'id')) {
        throw new Error('이 실행 기록에는 편집할 정책 설정이 없습니다.');
      }
      const archivedArm = provider && /^(?:S0[1-6]|B0[1-5])$/.test(provider.id) ? provider.id : null;
      const macroDecisions = result.macroDecisions?.length ? result.macroDecisions : undefined;
      const draft = validatePolicy({...policy, id: crypto.randomUUID(), sourceRunId: id,
        ...(archivedArm ? {adaptivePricing: true, evidenceArm: archivedArm} : {}),
        lunaEnabled: policy.lunaEnabled ?? Boolean(macroDecisions || archivedArm && !['B01', 'B02'].includes(archivedArm)),
        marketEnabled: policy.marketEnabled ?? Boolean(macroDecisions || archivedArm && !['B01', 'B03'].includes(archivedArm)),
      });
      historySeed = {id, ticker: summary.ticker, start: summary.start, macroDecisions, evidence: result.evidence};
      datasetGeneration++;
      ticker.value = summary.ticker;
      scope.value = 'all';
      const hasCapital = Number.isSafeInteger(metrics.initialCapital) && metrics.initialCapital > 0;
      initialCapital.value = hasCapital ? metrics.initialCapital : initialCapital.defaultValue;
      if (dataset?.ticker === ticker.value) updateDates(summary.start);
      else {
        startDay.replaceChildren();
        endDay.replaceChildren();
        ticker.dispatchEvent(new Event('change'));
      }
      select.querySelector('option[data-draft]')?.remove();
      const option = new Option(draft.name + ' (편집 중)', draft.id);
      option.dataset.draft = '';
      select.add(option);
      select.value = draft.id;
      loadPolicyFields(draft);
      saveStatus.textContent = '실행 당시 설정을 열었습니다. 수정한 설정은 신규 정책으로 저장할 수 있습니다.'
        + (hasCapital ? '' : ' 원본 초기 현금 기록이 없어 기본값을 표시합니다.');
      updateRunButton();
      location.hash = 'editor';
      find('#edit-title').scrollIntoView({block: 'start'});
      find('#policy-name').focus({preventScroll: true});
    } catch (error) {
      find('#copy-policy-status').textContent = error.message;
    }
  };
  details.querySelector('details').open = Boolean(provider || result.stress);
  find('#trade-count').textContent = provider && !provider.hasLedger ? '체결 원장 미확보'
    : imported && !events.length && trades.length
    ? trades.length + '건 · 평균 매수·매도 · 한국시간' : history.length + '회 체결 · 한국시간';
  find('#trade-table').hidden = !history.length;
  find('#trade-empty').hidden = Boolean(history.length);
  find('#trade-empty').textContent = provider && !provider.hasLedger
    ? '이 정책의 매수·매도 체결 원장을 확보하지 못했습니다.'
    : importedSummary ? '파일에 거래별 체결 내역이 없습니다.'
    : '선택한 기간에 체결된 거래가 없습니다.';
  const rows = history.map(event => {
    const row = document.createElement('tr');
    const strategyName = ENTRY_MODES[event.lane] ?? STRATEGIES.find(item => item.id === event.strategy)?.name;
    const actionName = reasons[event.reason] ?? event.reason ?? '—';
    const signalName = [event.side === 'buy' ? strategyName : null, actionName, provider && event.decisionId]
      .filter(Boolean).join(' · ');
    const values = [event.date, formatTime(event.time), event.side === 'buy' ? '매수' : '매도',
      signalName, price.format(event.price),
      event.shares === null || event.shares === undefined ? '—' : price.format(event.shares) + '주',
      event.cash === undefined ? '—' : price.format(event.cash) + '원',
      event.sharesHeld === undefined ? '—' : price.format(event.sharesHeld) + '주',
      event.stockValue === undefined ? '—' : price.format(event.stockValue) + '원',
      event.equity === undefined ? '—' : price.format(event.equity) + '원',
      event.realizedPnl === undefined ? '—' : price.format(event.realizedPnl) + '원'];
    for (const value of values) row.insertCell().textContent = value;
    return row;
  });
  find('#trades').replaceChildren(...rows);
  find('#chart-selection').textContent = series.length ? '매수·매도 표시를 선택하면 체결 당시 잔고가 표시됩니다.'
    : '이 기록에 연결된 분봉 데이터가 없습니다.';
  let selectedRow;
  showChart(series, history, ({index, side, event, time, fill}) => {
    selectedRow?.classList.remove('selected');
    selectedRow = rows[index];
    selectedRow?.classList.add('selected');
    if (!selectedRow) return;
    const journal = find('#trade-table');
    const top = selectedRow.offsetTop - journal.querySelector('thead').offsetHeight;
    if (top < journal.scrollTop || top + selectedRow.offsetHeight > journal.scrollTop + journal.clientHeight) {
      journal.scrollTop = top;
    }
    find('#chart-selection').textContent = event.date + ' ' + formatTime(time) + ' · '
      + (side === 'buy' ? '매수' : '매도') + ' ' + price.format(fill) + '원 · 현금 '
      + (event.cash === undefined ? '미기록' : price.format(event.cash) + '원') + ' · 보유 '
      + (event.sharesHeld === undefined ? '미기록' : price.format(event.sharesHeld) + '주');
  });
  empty.hidden = true;
  details.hidden = false;
}

function highlightHistory() {
  for (const link of document.querySelectorAll('.history a[data-id]')) {
    if (link.dataset.id === currentRun) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  }
}

function setStar(button, name, favorite) {
  button.textContent = favorite ? '★' : '☆';
  button.setAttribute('aria-pressed', String(favorite));
  button.setAttribute('aria-label', name + (favorite ? ' 즐겨찾기 해제' : ' 즐겨찾기 추가'));
}

function historyItem({id, created_at, summary, favorite_at, reference}) {
  const item = document.createElement('li');
  const link = document.createElement('a');
  link.href = '#results/' + id;
  link.dataset.id = id;
  const name = document.createElement('strong');
  const period = document.createElement('small');
  const outcome = document.createElement('small');
  name.textContent = summary.name;
  period.textContent = TICKERS.get(summary.ticker) + ' · ' + summary.start + ' ~ ' + summary.end;
  outcome.textContent = [summary.origin, timestamp.format(new Date(created_at)), percentage(summary.net)].filter(Boolean).join(' · ');
  link.append(name, period, outcome);
  if (reference) {
    item.append(link);
    return item;
  }
  const star = document.createElement('button');
  star.className = 'history-star';
  star.type = 'button';
  star.dataset.favoriteId = id;
  star.disabled = favoriteUpdates.has(id);
  setStar(star, summary.name, Boolean(favorite_at));
  star.addEventListener('click', () => toggleFavorite(id, summary.name, star.getAttribute('aria-pressed') !== 'true'));
  item.append(link, star);
  return item;
}

async function loadFavorites(before) {
  if (before && favoritesRequest) return;
  favoritesRequest?.abort();
  const request = new AbortController();
  favoritesRequest = request;
  retryFavorites.hidden = true;
  moreFavorites.disabled = true;
  try {
    const query = new URLSearchParams({favorites: '1'});
    if (before) query.set('before', before);
    const response = await getResponse('simulation-runs?' + query, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(20000)]),
    });
    const {items, next} = await response.json();
    if (request.signal.aborted) return;
    if (!before) favoritesList.replaceChildren();
    favoritesList.append(...items.map(historyItem));
    favoritesLoaded = true;
    favoritesBefore = next;
    moreFavorites.hidden = !next;
    favoriteStatus.textContent = favoritesList.children.length ? '' : '별을 눌러 실행 기록을 추가하세요.';
    highlightHistory();
  } catch (error) {
    if (!request.signal.aborted) {
      favoriteStatus.textContent = error.message;
      retryFavorites.hidden = false;
    }
  } finally {
    if (favoritesRequest === request) {
      favoritesRequest = null;
      moreFavorites.disabled = false;
    }
  }
}

async function toggleFavorite(id, name, favorite) {
  if (favoriteUpdates.has(id)) return;
  favoriteUpdates.add(id);
  const buttons = () => document.querySelectorAll('.history-star[data-favorite-id="' + id + '"]');
  for (const button of buttons()) button.disabled = true;
  try {
    const response = await getResponse('simulation-runs?' + new URLSearchParams({id}), {
      method: 'PATCH', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({favorite}), signal: AbortSignal.timeout(20000),
    });
    const updated = await response.json();
    for (const button of buttons()) setStar(button, name, Boolean(updated.favorite_at));
    await loadFavorites();
  } catch (error) {
    favoriteStatus.textContent = error.message;
  } finally {
    favoriteUpdates.delete(id);
    for (const button of buttons()) button.disabled = false;
  }
}

function refreshHistory() {
  historyRequest?.abort();
  historyLoaded = false;
  void loadHistory();
}

function renderHistoryList() {
  const rows = [...historyRows, ...recordedRuns].sort((a, b) =>
    Date.parse(b.created_at) - Date.parse(a.created_at)
    || (a.reference && b.reference ? a.id.localeCompare(b.id) : b.id.localeCompare(a.id)));
  historyList.replaceChildren(...rows.map(historyItem));
  if (rows.length && historyStatus.textContent === '저장된 실행 기록이 없습니다.') historyStatus.textContent = '';
  highlightHistory();
}

function loadRecordedHistory() {
  recordedRequest ??= loadRecordedProviderRuns().then(runs => {
    recordedRuns = runs;
    renderHistoryList();
  }).catch(() => {
    recordedRequest = undefined;
  });
  return recordedRequest;
}

async function loadHistory(before) {
  if (before && historyRequest) return;
  const request = new AbortController();
  historyRequest = request;
  retry.hidden = true;
  more.disabled = true;
  historyStatus.textContent = '히스토리를 불러오는 중입니다.';
  try {
    const query = before ? '?' + new URLSearchParams({before}) : '';
    const response = await getResponse('simulation-runs' + query, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(20000)]),
    });
    const {items, next} = await response.json();
    if (request.signal.aborted) return;
    historyRows = before ? [...historyRows, ...items] : items;
    renderHistoryList();
    historyLoaded = true;
    moreBefore = next;
    more.hidden = !next;
    historyStatus.textContent = historyList.children.length ? '' : '저장된 실행 기록이 없습니다.';
  } catch (error) {
    if (!request.signal.aborted) {
      historyStatus.textContent = error.message;
      retry.hidden = false;
    }
  } finally {
    if (historyRequest === request) {
      historyRequest = null;
      more.disabled = false;
    }
  }
}

async function openRun(id) {
  if (currentRun === id) return;
  detailRequest?.abort();
  currentRun = id;
  highlightHistory();
  details.hidden = true;
  empty.hidden = Boolean(id);
  resultStatus.textContent = id ? '시뮬레이션 기록을 불러오는 중입니다.' : '';
  if (!id) return;
  if (id.startsWith('v3-')) {
    await loadRecordedHistory();
    if (currentRun !== id) return;
    const run = recordedRuns.find(item => item.id === id);
    if (run) renderResult(run);
    resultStatus.textContent = run ? '' : 'V3 실행 기록을 찾을 수 없습니다.';
    return;
  }
  const request = new AbortController();
  detailRequest = request;
  try {
    const response = await getResponse('simulation-runs?' + new URLSearchParams({id}), {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(20000)]),
    });
    const run = await response.json();
    if (request.signal.aborted) return;
    renderResult(run);
    resultStatus.textContent = '';
  } catch (error) {
    if (!request.signal.aborted) {
      currentRun = undefined;
      resultStatus.replaceChildren(document.createTextNode(error.message + ' '));
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '다시 불러오기';
      button.addEventListener('click', () => openRun(id));
      resultStatus.append(button);
    }
  }
}

function bindResearchFile(selector, status, parse, render) {
  let selected = 0;
  find(selector).addEventListener('change', async event => {
    const selection = ++selected;
    const [file] = event.target.files;
    if (!file) {
      render(null);
      find(status).textContent = '';
      return;
    }
    try {
      if (!file.size || file.size > MAX_DATASET_BYTES) throw new Error('결과 파일 크기를 확인하세요.');
      const value = parse(JSON.parse(await file.text()));
      if (selection === selected) render(value);
    } catch {
      if (selection !== selected) return;
      render(null);
      find(status).textContent = '결과 JSON의 종류와 파일 크기를 확인하세요.';
    }
  });
}

const profitButton = find('#run-profit-study');
const profitStatus = find('#profit-status');
const profitEdit = find('#edit-profit-policy');
let profitPolicy;

profitButton.addEventListener('click', async () => {
  profitButton.disabled = true;
  profitEdit.hidden = true;
  profitPolicy = null;
  find('#profit-details').hidden = true;
  profitStatus.textContent = 'OCI 분봉을 불러와 정책 조합을 비교하고 있습니다.';
  let worker;
  try {
    const response = await getResponse('minute-dataset?ticker=010060&id=' + OCI_STUDY_DATASET);
    const raw = await response.text();
    if (new Blob([raw]).size > MAX_DATASET_BYTES) throw new Error('분봉 데이터 크기를 확인하세요.');
    const source = JSON.parse(raw);
    worker = new Worker(new URL('./profit-worker.mjs', import.meta.url), {type: 'module'});
    const report = await new Promise((resolve, reject) => {
      worker.onmessage = ({data}) => data.error ? reject(new Error(data.error)) : resolve(data.report);
      worker.onerror = () => reject(new Error('수익 튜닝을 실행하지 못했습니다.'));
      worker.postMessage(source);
    });
    const rows = find('#profit-rows');
    rows.replaceChildren();
    for (const [name, results] of [['기존', report.baseline], ['선정', report.candidate ?? []]]) {
      for (const item of results) {
        const row = rows.insertRow();
        for (const value of [name, item.slip + 'bp', item.delay + '분', percentage(item.liquidatedNet),
          percentage(item.drawdown), item.wins + ' / ' + item.completed]) row.insertCell().textContent = value;
      }
    }
    profitPolicy = report.selected;
    const choice = profitPolicy
      ? '선정 조건은 진입 하락폭 ' + percentage(profitPolicy.entryDip) + ', 추가매수 간격 '
        + percentage(profitPolicy.addStepPct) + ', 익절 ' + profitPolicy.targets.join(' / ') + '%입니다.'
      : '앞 구간에서 수익·낙폭·거래 수 기준을 통과한 후보가 없습니다.';
    profitStatus.textContent = '선정 ' + report.training.join(' ~ ') + ' · 후반 재생 '
      + report.testing.join(' ~ ') + '. ' + choice;
    profitEdit.hidden = !profitPolicy;
    find('#profit-details').hidden = false;
  } catch (error) {
    profitStatus.textContent = error.message;
  } finally {
    worker?.terminate();
    profitButton.disabled = false;
  }
});

profitEdit.addEventListener('click', () => {
  if (!profitPolicy) return;
  if (policies.length >= 24) {
    profitStatus.textContent = '정책 편집본을 최대 24개까지 저장할 수 있습니다.';
    return;
  }
  const draft = validatePolicy({...profitPolicy, id: crypto.randomUUID()});
  policies.push(draft);
  showPolicies(draft.id);
  save('수익 튜닝 후보를 새 편집본에 복사했습니다.');
  location.hash = 'editor';
});

bindResearchFile('#walk-forward-file', '#walk-forward-status', readWalkForward, study => {
  const rows = find('#walk-forward-rows');
  rows.replaceChildren();
  find('#walk-forward-details').hidden = !study;
  if (!study) return;
  for (const fold of study.folds) {
    const stats = fold.validation;
    const row = rows.insertRow();
    for (const value of [fold.training.join(' ~ '), fold.testing.join(' ~ '), fold.selectedId ?? '—',
      stats?.completed ?? '—', stats ? percentage(stats.liquidatedNet) : '—',
      stats ? percentage(stats.drawdown) : '—', ratioLabel(stats?.profitFactor)]) {
      row.insertCell().textContent = value;
    }
  }
  find('#walk-forward-status').textContent =
    study.holdoutStart + '부터 검증에서 제외 · 엔진 ' + study.manifest.commit.slice(0, 8);
});

bindResearchFile('#forward-paper-file', '#forward-paper-status', readForwardPaper, study => {
  find('#forward-paper-details').hidden = !study;
  if (!study) return;
  const policyNames = {m11: 'M11 · 3거래일', resting: '일일 지정가', luna: '일일 지정가 + Luna'};
  const macroStatus = {OBSERVED: '응답 기록', NO_EVENT: '이벤트 없음', MISSING: '근거 누락'};
  const labels = {
    independentValidation: '별도 독립 구간', netAfterTradingAndApiCosts: '검증 거래·API 비용',
    positiveValidationReturn: '독립 검증 순수익', profitFactor: '독립 검증 손익계수',
    maxDrawdown: '독립 검증 낙폭', positiveExpectancy: '독립 검증 거래 기대손익',
    positiveAt30BpsSlippage: '독립 검증 30bp 순수익', fiveFreshRepeats: 'Luna 독립 재실행 5회',
    worstRepeatWithinLimit: '최악 반복 성과 한도', forwardPaperSessions: '전진 표본 20거래일',
    forwardEvidenceReviewed: '원장 검토', futureData: '미래 정보 사용 검사',
    duplicateOrders: '중복 주문', riskViolations: '위험 한도 위반', orderErrors: '회계·주문 오류',
    completeFrozenCalendar: '등록 일정 수집 완료', completeMinuteEvidence: '분봉 누락 근거', macroCoverage: '매크로 관측 이력',
    forwardApiCostsRecorded: '전진 Luna 비용', forwardPositiveAfterApi: '전진 비용 차감 순수익',
    forwardPositiveAt30Bp: '전진 30bp 순수익', forwardMaxDrawdown: '전진 낙폭 10% 이내',
  };
  find('#forward-paper-status').textContent = study.period.join(' ~ ') + ' · '
    + (study.readiness.status === 'HOLD' ? '검토 보류' : '운영자 검토 가능');
  find('#forward-coverage').textContent = '수집 ' + study.captured + '/' + study.planned + '거래일'
    + ' · 응답 ' + study.observed + '일 · 이벤트 없음 ' + study.noEvent
    + '일 · 근거 누락 ' + study.macroMissing.length + '일 · 미설명 분봉 누락 ' + study.unexplainedGaps.length + '일 · Luna 비용 ' + moneyLabel(study.apiCostKrw)
    + (study.nextSession ? ' · 다음 수집일 ' + study.nextSession : '');
  const results = find('#forward-paper-rows');
  results.replaceChildren();
  for (const {slip, delay, results: policies} of study.scenarios) {
    for (const row of policies) {
      const line = results.insertRow();
      for (const value of [policyNames[row.id], slip + 'bp · ' + delay + '분', percentage(row.metrics.liquidatedNet),
        percentage(row.netAfterApiPct), percentage(row.metrics.drawdown), row.metrics.wins + ' / ' + row.metrics.completed]) {
        line.insertCell().textContent = value;
      }
    }
  }
  const paired = find('#forward-paired-rows');
  paired.replaceChildren();
  for (const item of study.scenarios.find(row => row.slip === 20 && row.delay === 0)?.paired ?? []) {
    const row = paired.insertRow();
    for (const value of [item.day, macroStatus[item.macroStatus], moneyLabel(item.restingVsSignalKrw), moneyLabel(item.lunaVsRestingKrw)]) {
      row.insertCell().textContent = value;
    }
  }
  find('#forward-checks').replaceChildren(...Object.entries(study.readiness.checks)
    .filter(([, state]) => state !== 'PASS').map(([name, state]) => {
      const item = document.createElement('li');
      item.textContent = (Object.hasOwn(labels, name) ? labels[name] : name) + ' · ' + (state === 'FAIL' ? '미충족' : '미검증');
      return item;
    }));
});

bindResearchFile('#agent-trace-file', '#agent-trace-status', readAgentTrace, trace => {
  find('#agent-trace-summary').textContent = trace?.opinion?.summary ?? '';
  if (!trace) return;
  const state = trace.opinion?.decision ?? trace.status;
  find('#agent-trace-status').textContent = trace.model + ' · ' + state + ' · ' + trace.latency_ms + 'ms';
});

function route() {
  const [part, id] = location.hash.slice(1).split('/');
  const tab = ['applied', 'editor', 'results', 'research', 'market-intelligence', 'agentic-decision'].includes(part) ? part
    : part === 'intelligence' ? 'research' : 'dashboard';
  const version = part === 'intelligence' || id === 'v3' ? 'v3' : 'v2';
  const main = ['editor', 'results'].includes(tab) ? 'simulation' : tab;
  for (const page of ['dashboard', 'applied', 'simulation', 'research', 'market-intelligence', 'agentic-decision']) find('#' + page).hidden = page !== main;
  for (const page of ['editor', 'results']) find('#' + page).hidden = page !== tab;
  for (const panel of ['v2', 'v3']) find('#research-' + panel).hidden = tab !== 'research' || panel !== version;
  const currentHash = tab === 'research' ? '#research/' + version : '#' + tab;
  for (const link of document.querySelectorAll('.nav a')) {
    if (link.dataset.main === main || (!link.dataset.main && link.hash === currentHash)) {
      link.setAttribute('aria-current', 'page');
    } else link.removeAttribute('aria-current');
  }
  if (tab === 'market-intelligence') mountMarketIntelligence();
  if (tab === 'agentic-decision') mountAgenticDecision(getResponse);
  if (tab === 'editor') {
    renderLineage(find('#policy-lineage-tree'), id);
    if (id) find('#policy-lineage').scrollIntoView({block: 'start'});
  }
  if (tab === 'results') {
    if (!historyLoaded && !historyRequest) void loadHistory();
    void loadRecordedHistory();
    if (!favoritesLoaded && !favoritesRequest) void loadFavorites();
    const archivedId = id === 'v3' ? 'v3-S00' : id;
    void openRun(archivedId && /^(?:[0-9a-f-]{36}|v3-(?:(?:\d{13}-)?S0[0-6]|m70-B0[1-5]))$/i.test(archivedId) ? archivedId : null);
  }
}

runButton.addEventListener('click', async () => {
  if (runButton.disabled || !form.reportValidity()) return;
  running = true;
  updateRunButton();
  runStatus.textContent = '시뮬레이션을 실행하고 결과를 저장하는 중입니다.';
  try {
    const payload = {
      ticker: dataset.ticker, datasetId: dataset.id,
      start: startDay.value, end: endDay.value, scope: scope.value, policy: draftPolicy(),
      initialCapital: Number(initialCapital.value),
    };
    const retained = payload.policy.sourceRunId === historySeed?.id ? historySeed : null;
    if (payload.policy.lunaEnabled || payload.policy.marketEnabled || payload.policy.adaptivePricing) {
      const [evidenceFile] = evidenceInput.files;
      const [macroFile] = macroInput.files;
      if (evidenceFile && macroFile) throw new Error('시황·Luna 기록 또는 OCI 매크로 의견 중 한 파일을 선택하세요.');
      if (evidenceFile) {
        if (evidenceFile.size > 1_000_000) throw new Error('시황·Luna 기록은 최대 1 MB입니다.');
        payload.evidence = JSON.parse(await evidenceFile.text());
      } else if (macroFile && !find('#macro-file-field').hidden) {
        if (macroFile.size > MAX_MACRO_BYTES) throw new Error('매크로 의견 JSON은 최대 64 KB입니다.');
        payload.macroDecisions = JSON.parse(await macroFile.text());
      } else if (payload.policy.marketEnabled && !payload.policy.lunaEnabled
          && selectedMarket?.key === marketKey() && selectedMarket.market) {
        payload.evidence = {market: selectedMarket.market};
      } else if (retained?.evidence) {
        payload.evidence = retained.evidence;
      } else if (retained?.macroDecisions && !find('#macro-file-field').hidden) {
        payload.macroDecisions = retained.macroDecisions;
      }
    }
    const serialized = JSON.stringify(payload);
    if (retryRun?.serialized !== serialized) retryRun = {serialized, id: crypto.randomUUID()};
    const response = await getResponse('simulation-runs', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({id: retryRun.id, ...payload}),
    });
    const {id} = await response.json();
    retryRun = null;
    runStatus.textContent = '시뮬레이션 결과를 저장했습니다.';
    location.hash = 'results/' + id;
    refreshHistory();
  } catch (error) {
    runStatus.textContent = error instanceof SyntaxError ? '판단 기록의 JSON 형식을 확인하세요.' : error.message;
  } finally {
    running = false;
    updateRunButton();
  }
});

more.addEventListener('click', () => loadHistory(moreBefore));
moreFavorites.addEventListener('click', () => loadFavorites(favoritesBefore));
retryFavorites.addEventListener('click', () => loadFavorites());
retry.addEventListener('click', refreshHistory);
window.addEventListener('hashchange', route);
window.addEventListener('simulation-history-updated', refreshHistory);

showPolicies(policies[0].id);
route();
