import {BASELINE, FIELDS, MAX_DATASET_BYTES, TICKERS, prepareReplay, replay, validatePolicy} from './replay.mjs';

const key = 'prism-oci-policies-v1';
const dataKey = 'prism-oci-minute-bars-v1';
const find = (selector) => document.querySelector(selector);
const form = find('#policy-form');
const select = find('#policy-select');
const searchButton = find('#run-search');
const validationButton = find('#run-validation');
const coverage = find('#coverage');
const ticker = find('#dataset-ticker');
const remoteButton = find('#load-supabase');
const fileInput = find('#replay-file');
const saveStatus = find('#save-status');
const status = find('#run-status');
const results = find('#results');
const detail = find('#trade-detail');
const price = new Intl.NumberFormat('ko-KR', {maximumFractionDigits: 2});
let data;
let dataSummary;

for (const [field, label, min, max, step] of FIELDS) {
  const wrapper = document.createElement('label');
  wrapper.textContent = label;
  const input = document.createElement('input');
  Object.assign(input, {name: field, type: 'number', min, max, step, required: true});
  wrapper.append(input);
  form.querySelector('.fields').append(wrapper);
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
  for (const field of ['name', ...FIELDS.map(([field]) => field)]) {
    form.elements.namedItem(field).value = policy[field];
  }
  saveStatus.textContent = '정책은 이 브라우저에 저장됩니다.';
}

function draftPolicy() {
  const values = new FormData(form);
  return validatePolicy({
    id: select.value, name: values.get('name').trim(),
    ...Object.fromEntries(FIELDS.map(([field]) => [field, form.elements.namedItem(field).valueAsNumber])),
  });
}

function clearResults() {
  results.hidden = true;
  detail.hidden = true;
  status.textContent = '';
}

function selectPolicy() {
  showPolicies(select.value);
  clearResults();
}

form.addEventListener('submit', event => {
  event.preventDefault();
  try {
    const policy = draftPolicy();
    policies = policies.map(entry => entry.id === policy.id ? policy : entry);
    showPolicies(policy.id);
    save('정책을 저장했습니다.');
    clearResults();
  } catch (error) {
    saveStatus.textContent = error.message;
  }
});
form.addEventListener('input', () => {
  clearResults();
  saveStatus.textContent = '현재 입력값으로 실행할 수 있습니다. 보관하려면 정책을 저장하세요.';
});
select.addEventListener('change', selectPolicy);
find('#add-policy').addEventListener('click', () => {
  if (!form.reportValidity()) return;
  try {
    if (policies.length >= 24) throw new Error('정책은 최대 24개까지 저장할 수 있습니다.');
    const current = draftPolicy();
    const policy = {...current, id: crypto.randomUUID(), name: current.name.slice(0, 46) + ' 복사본'};
    policies.push(policy);
    showPolicies(policy.id);
    save('현재 입력값을 새 정책으로 추가했습니다.');
    clearResults();
    form.elements.namedItem('name').focus();
  } catch (error) {
    saveStatus.textContent = error.message;
  }
});

const period = sessions => sessions[0].date + ' ~ ' + sessions.at(-1).date;
function loadData(raw, label) {
  if (raw.length > MAX_DATASET_BYTES) throw new Error('최대 4 MB의 분봉 데이터를 사용할 수 있습니다.');
  const source = JSON.parse(raw);
  data = prepareReplay(source);
  ticker.value = source.ticker;
  clearResults();
  searchButton.disabled = false;
  validationButton.disabled = false;
  dataSummary = TICKERS.get(source.ticker) + ' · ' + label + ' · '
    + data.barCount.toLocaleString('ko-KR') + '봉 · 탐색 ' + period(data.search) + ' · 후반 ' + period(data.validation);
  coverage.textContent = dataSummary;
}

async function loadDataset(read) {
  for (const input of [ticker, remoteButton, fileInput]) input.disabled = true;
  coverage.textContent = '분봉을 불러오는 중입니다.';
  try {
    await read();
  } catch (error) {
    const message = error instanceof SyntaxError ? '분봉 데이터 형식을 확인하세요.' : error.message;
    coverage.textContent = dataSummary ? dataSummary + ' · 불러오기 실패. ' + message : message;
  } finally {
    for (const input of [ticker, remoteButton, fileInput]) input.disabled = false;
  }
}

remoteButton.addEventListener('click', () => loadDataset(async () => {
  const response = await fetch('/.netlify/functions/minute-dataset?' + new URLSearchParams({ticker: ticker.value}),
    {cache: 'no-store', signal: AbortSignal.timeout(15000)});
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    throw new Error(problem?.message ?? 'Supabase 분봉을 불러오지 못했습니다.');
  }
  const id = response.headers.get('X-Dataset-Id');
  loadData(await response.text(), id ? 'Supabase ' + id.slice(0, 12) : 'Supabase');
}));

fileInput.addEventListener('change', () => {
  const file = fileInput.files[0];
  if (!file) return;
  fileInput.value = '';
  void loadDataset(async () => {
    if (file.size > MAX_DATASET_BYTES) throw new Error('최대 4 MB의 분봉 파일을 사용할 수 있습니다.');
    const raw = await file.text();
    loadData(raw, '로컬 파일');
    try {
      localStorage.setItem(dataKey, raw);
    } catch {
      coverage.textContent = dataSummary + ' · 현재 탭에서 사용 중';
    }
  });
});

const percentage = number => number === null ? '—' : number.toFixed(2) + '%';
const time = stamp => stamp.slice(0, 2) + ':' + stamp.slice(2, 4);
function row(values) {
  const tr = document.createElement('tr');
  for (const value of values) tr.insertCell().textContent = value;
  return tr;
}

function execute(validation) {
  if (!data || !form.reportValidity()) return;
  try {
    const selected = draftPolicy();
    const sessions = validation ? data.validation : data.search;
    const comparisons = validation ? [selected] : policies.map(item => item.id === selected.id ? selected : item);
    const started = performance.now();
    const records = comparisons.map(policy => [policy, replay(sessions, policy)]);
    const elapsed = (performance.now() - started).toFixed(1);
    results.querySelector('tbody').replaceChildren(...records.map(([policy, result]) => row([
      policy.name, result.trades.length, result.sessions, percentage(result.win),
      percentage(result.net), percentage(result.drawdown),
    ])));
    const selectedResult = records.find(([policy]) => policy.id === selected.id)[1];
    detail.querySelector('summary').textContent = selected.name+' 매매 내역 · '+selectedResult.trades.length+'건';
    detail.querySelector('tbody').replaceChildren(...selectedResult.trades.map(trade => row([
      trade.date, time(trade.entry), price.format(trade.buy), time(trade.exit), price.format(trade.sell), percentage(trade.net),
    ])));
    results.hidden = false;
    detail.hidden = false;
    status.textContent = (validation ? '후반 검증' : '탐색 비교')+' · '+period(sessions)+' · '+records.length+'개 정책 · '+elapsed+' ms';
  } catch (error) {
    status.textContent = error.message;
  }
}

searchButton.addEventListener('click', () => execute(false));
validationButton.addEventListener('click', () => execute(true));
showPolicies(policies[0].id);
try {
  const cached = localStorage.getItem(dataKey);
  if (cached) loadData(cached, '로컬 파일');
} catch {
  coverage.textContent = '1분봉 데이터 파일을 다시 선택하세요.';
}
