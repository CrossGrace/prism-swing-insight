const resources = [
  ['GET /api/gui/v1/manifest', '/api/gui/v1/manifest'],
  ['GET /api/gui/v1/watchlist', '/api/gui/v1/watchlist'],
  ['GET /api/gui/v1/candles', '/api/gui/v1/candles?symbol=SYNTH-KR-001&venue=SYNTHETIC-KRX&timeframe=1m'],
  ['GET /api/gui/v1/runs', '/api/gui/v1/runs?symbol=SYNTH-KR-001'],
  ['GET /api/gui/v1/runs/{runId}', '/api/gui/v1/runs/run-synthetic-001'],
  ['GET /api/gui/v1/agent-decisions', '/api/gui/v1/agent-decisions?runId=run-synthetic-001'],
  ['GET /api/gui/v1/agent-order-plans', '/api/gui/v1/agent-order-plans?runId=run-synthetic-001'],
  ['GET /api/gui/v1/point-b-replays/{resultId}', '/api/gui/v1/point-b-replays/result-synthetic-unverified'],
  ['GET /api/gui/v1/market-intelligence', '/api/gui/v1/market-intelligence?symbol=SYNTH-KR-001'],
  ['GET /api/gui/v1/quotes', '/api/gui/v1/quotes?symbol=SYNTH-KR-001'],
];

const versionNode = document.querySelector('#contract-version');
const statusNode = document.querySelector('#stage-status');
const resourceNode = document.querySelector('#resource-list');
const vectorList = document.querySelector('#vector-list');
const vectorDetail = document.querySelector('#vector-detail');
const countNode = document.querySelector('#vector-count');
let vectors = [];

function safeText(value) {
  const node = document.createElement('span');
  node.textContent = String(value);
  return node.innerHTML;
}

function showResources(items) {
  resourceNode.innerHTML = items.map(item => `<div class="resource-row"><code>${safeText(item.label)}</code><span class="${item.ok ? 'ok' : 'error'}">${item.ok ? '200 · valid' : safeText(item.status)}</span></div>`).join('');
}

async function checkResources() {
  resourceNode.replaceChildren(Object.assign(document.createElement('p'), {className: 'muted', textContent: '합성 API 확인 중'}));
  const results = await Promise.all(resources.map(async ([label, path]) => {
    try {
      const reply = await fetch(path, {method: 'GET', cache: 'no-store', credentials: 'omit'});
      const body = await reply.json();
      return {label, ok: reply.ok && body.contractVersion === 'prism-gui-v1' && body.meta?.readOnly === true,
        status: reply.status + ' · ' + (body.error?.code ?? 'contract mismatch')};
    } catch {
      return {label, ok: false, status: '연결 실패'};
    }
  }));
  showResources(results);
}

function renderVectorList() {
  vectorList.innerHTML = vectors.map(vector => `<button class="vector-button" type="button" data-id="${safeText(vector.id)}"><strong>${safeText(vector.id)}</strong><span>${safeText(vector.scenario)}</span></button>`).join('');
}

async function selectVector(id) {
  for (const button of vectorList.querySelectorAll('button')) button.setAttribute('aria-current', String(button.dataset.id === id));
  vectorDetail.innerHTML = '<p class="muted">합성 수락 자료를 불러오는 중</p>';
  try {
    const response = await fetch('/api/gui/v1/fixtures/' + encodeURIComponent(id), {method: 'GET', cache: 'no-store', credentials: 'omit'});
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.code ?? 'fixture unavailable');
    const {vector, caseData} = body.data;
    vectorDetail.innerHTML = `<h3>${safeText(vector.id)} · ${safeText(vector.scenario)}</h3><p>합성 fixture · ${safeText(vector.id)}</p><div class="expected"><strong>기대 결과</strong><br>${safeText(vector.expected)}</div><pre>${safeText(JSON.stringify(caseData, null, 2))}</pre>`;
  } catch (error) {
    vectorDetail.innerHTML = `<p class="error">fixture 조회 실패: ${safeText(error.message)}</p>`;
  }
}

async function start() {
  try {
    const [manifestResponse, fixturesResponse] = await Promise.all([
      fetch('/api/gui/v1/manifest', {method: 'GET', cache: 'no-store', credentials: 'omit'}),
      fetch('/api/gui/v1/fixtures', {method: 'GET', cache: 'no-store', credentials: 'omit'}),
    ]);
    const [manifest, fixtureEnvelope] = await Promise.all([manifestResponse.json(), fixturesResponse.json()]);
    if (!manifestResponse.ok || !fixturesResponse.ok || manifest.contractVersion !== 'prism-gui-v1'
        || fixtureEnvelope.meta?.sourceState !== 'synthetic') throw new Error('계약 응답 확인 실패');
    vectors = fixtureEnvelope.data.vectors;
    versionNode.textContent = manifest.contractVersion;
    statusNode.textContent = 'loopback · fixture-only · 외부 연결 없음';
    countNode.textContent = String(vectors.length);
    renderVectorList();
    await selectVector('F02');
    await checkResources();
  } catch {
    versionNode.textContent = '확인 실패';
    statusNode.textContent = '로컬 스테이징을 다시 시작해 주세요';
    resourceNode.textContent = 'fixture API에 연결할 수 없습니다.';
  }
}

vectorList.addEventListener('click', event => {
  const button = event.target.closest('button[data-id]');
  if (button) void selectVector(button.dataset.id);
});
document.querySelector('#refresh-resources').addEventListener('click', () => { void checkResources(); });
void start();
