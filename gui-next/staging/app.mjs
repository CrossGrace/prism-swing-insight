const ROUTE_TAB_IDS = Object.freeze([
  'live-status', 'live-policy', 'paper-policy', 'market-intelligence', 'agentic-decision',
]);

export const EVIDENCE_STATE_LABELS = Object.freeze({
  observed: '관측 · observed',
  restored: '복원 · restored',
  synthetic: '합성 · synthetic',
  missing: '누락 · missing',
  unverified: '미검증 · unverified',
  invalid: '오류 · invalid',
});

const ROUTE_KEYS = Object.freeze([
  'symbol', 'policyVersion', 'runId', 'sessionDate', 'eventId', 'timeframe', 'mode', 'subview',
]);
const VALID_TIMEFRAMES = new Set(['1m', '1d', '1w']);
const VALID_MODES = new Set(['auto', 'fixed']);
const VALID_SUBVIEWS = new Set(['policy', 'runs', 'research']);

function emptyRoute(tabId = 'live-status') {
  return {
    tabId, symbol: null, policyVersion: null, runId: null, sessionDate: null,
    eventId: null, timeframe: null, mode: null, subview: null,
  };
}

function decodeRouteKey(value) {
  try { return decodeURIComponent(value); } catch { return null; }
}

function safeQueryValue(params, key) {
  const values = params.getAll(key);
  if (values.length !== 1 || values[0].length > 200) return null;
  return values[0] || null;
}

function validTradeDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return false;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Parse canonical and S0-frozen legacy hashes without losing route context. */
export function parseHashRoute(hash, {legacyHashAliases = {}, tabIds = ROUTE_TAB_IDS} = {}) {
  if (typeof hash !== 'string') return emptyRoute();
  let fragment = hash.trim().replace(/^#/, '');
  if (fragment.startsWith('/')) fragment = fragment.slice(1);
  const queryIndex = fragment.indexOf('?');
  const rawPath = queryIndex < 0 ? fragment : fragment.slice(0, queryIndex);
  const decodedPath = decodeRouteKey(rawPath);
  if (!decodedPath) return emptyRoute();

  const legacy = legacyHashAliases[decodedPath] ?? null;
  const tabId = legacy?.tabId ?? decodedPath;
  if (!tabIds.includes(tabId)) return emptyRoute();

  const query = queryIndex < 0 ? '' : fragment.slice(queryIndex + 1);
  const params = new URLSearchParams(query);
  const route = emptyRoute(tabId);
  for (const key of ROUTE_KEYS) {
    const value = safeQueryValue(params, key);
    if (value !== null) route[key] = value;
  }
  if (route.sessionDate !== null && !validTradeDate(route.sessionDate)) route.sessionDate = null;
  if (route.timeframe !== null && !VALID_TIMEFRAMES.has(route.timeframe)) route.timeframe = null;
  if (route.mode !== null && !VALID_MODES.has(route.mode)) route.mode = null;
  if (route.subview !== null && !VALID_SUBVIEWS.has(route.subview)) route.subview = null;
  if (!params.has('subview') && legacy?.subview) route.subview = legacy.subview;
  if (tabId !== 'paper-policy') route.subview = null;
  return route;
}

/** Serialize only the stable v1 route fields; no route can request a source or action. */
export function serializeRoute(route, {tabIds = ROUTE_TAB_IDS} = {}) {
  const tabId = tabIds.includes(route?.tabId) ? route.tabId : 'live-status';
  const params = new URLSearchParams();
  for (const key of ROUTE_KEYS) {
    const value = route?.[key];
    if (typeof value !== 'string' || value.length === 0 || value.length > 200) continue;
    if (key === 'sessionDate' && !validTradeDate(value)) continue;
    if (key === 'timeframe' && !VALID_TIMEFRAMES.has(value)) continue;
    if (key === 'mode' && !VALID_MODES.has(value)) continue;
    if (key === 'subview' && (!VALID_SUBVIEWS.has(value) || tabId !== 'paper-policy')) continue;
    params.set(key, value);
  }
  const query = params.toString();
  return '#/' + tabId + (query ? '?' + query : '');
}

export function evidenceStateLabel(state) {
  return EVIDENCE_STATE_LABELS[state] ?? EVIDENCE_STATE_LABELS.unverified;
}

function apiGet(path) {
  return fetch(path, {method: 'GET', cache: 'no-store', credentials: 'omit'});
}

function responseIsReadOnlyEnvelope(body, resource) {
  return body?.contractVersion === 'prism-gui-v1'
    && body?.resource === resource
    && body?.meta?.readOnly === true
    && Object.hasOwn(EVIDENCE_STATE_LABELS, body?.meta?.sourceState);
}

function setText(selector, value) {
  const node = document.querySelector(selector);
  if (node) node.textContent = value;
}

function currentTabIds() {
  return [...document.querySelectorAll('[data-tab-id]')].map(link => link.dataset.tabId);
}

function tabLabel(tabId) {
  return document.querySelector(`[data-tab-id="${CSS.escape(tabId)}"]`)?.textContent.trim() ?? tabId;
}

function routeWithTab(route, tabId) {
  return {...route, tabId, subview: tabId === 'paper-policy' ? route.subview : null};
}

function renderRoute(route, {tabIds}) {
  const allowedRoute = tabIds.includes(route.tabId) ? route : emptyRoute();
  for (const screen of document.querySelectorAll('[data-screen]')) {
    const active = screen.dataset.screen === allowedRoute.tabId;
    screen.hidden = !active;
    screen.setAttribute('aria-hidden', String(!active));
  }
  for (const link of document.querySelectorAll('[data-tab-id]')) {
    const active = link.dataset.tabId === allowedRoute.tabId;
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
    link.href = serializeRoute(routeWithTab(allowedRoute, link.dataset.tabId), {tabIds});
  }
  for (const link of document.querySelectorAll('[data-subview]')) {
    const active = allowedRoute.tabId === 'paper-policy' && link.dataset.subview === (allowedRoute.subview ?? 'runs');
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
    link.href = serializeRoute({...allowedRoute, tabId: 'paper-policy', subview: link.dataset.subview}, {tabIds});
  }
  setText('#live-symbol', allowedRoute.symbol ?? '종목 미선택');
  setText('#route-event-id', allowedRoute.eventId ?? '선택된 이벤트 없음');
  setText('#route-event-reason', allowedRoute.eventId
    ? '이벤트 상세 원본 기록을 아직 연결하지 않았습니다.'
    : '원본 기록을 불러오지 않았습니다.');
  setText('#route-announcement', '화면: ' + tabLabel(allowedRoute.tabId));
  document.body.dataset.activeTab = allowedRoute.tabId;
}

function renderFixtureList(vectors) {
  const list = document.querySelector('#fixture-list');
  if (!list) return;
  const fragment = document.createDocumentFragment();
  for (const vector of vectors) {
    const button = document.createElement('button');
    button.className = 'fixture-button';
    button.type = 'button';
    button.dataset.fixtureId = vector.id;
    button.setAttribute('aria-pressed', 'false');
    const id = document.createElement('strong');
    id.textContent = vector.id;
    const scenario = document.createElement('span');
    scenario.textContent = vector.scenario;
    button.append(id, scenario);
    fragment.append(button);
  }
  list.replaceChildren(fragment);
}

async function showFixture(fixtureId) {
  if (!/^F\d{2}$/.test(fixtureId)) return;
  const title = document.querySelector('#fixture-title');
  const expected = document.querySelector('#fixture-expected');
  const detail = document.querySelector('#fixture-json');
  if (title) title.textContent = fixtureId + ' · 합성 fixture 불러오는 중';
  if (expected) expected.textContent = '합성 fixture에서 기대 결과를 확인합니다.';
  if (detail) detail.textContent = '합성 사례 조회 중';
  for (const button of document.querySelectorAll('[data-fixture-id]')) {
    button.setAttribute('aria-pressed', String(button.dataset.fixtureId === fixtureId));
  }
  try {
    const response = await apiGet('/api/gui/v1/fixtures/' + encodeURIComponent(fixtureId));
    const body = await response.json();
    if (!response.ok || !responseIsReadOnlyEnvelope(body, 'fixture') || body.meta.sourceState !== 'synthetic') {
      throw new Error(body?.error?.code ?? 'fixture contract mismatch');
    }
    if (title) title.textContent = body.data.vector.id + ' · 합성 fixture';
    if (expected) expected.textContent = body.data.vector.expected;
    if (detail) detail.textContent = JSON.stringify(body.data.caseData, null, 2);
  } catch (error) {
    if (title) title.textContent = fixtureId + ' · fixture 조회 실패';
    if (expected) expected.textContent = '합성 수락 자료를 확인할 수 없습니다.';
    if (detail) detail.textContent = error instanceof Error ? error.message : 'fixture unavailable';
  }
}

async function loadFixtures() {
  const count = document.querySelector('#fixture-count');
  const list = document.querySelector('#fixture-list');
  try {
    const response = await apiGet('/api/gui/v1/fixtures');
    const body = await response.json();
    const vectors = body?.data?.vectors;
    if (!response.ok || !responseIsReadOnlyEnvelope(body, 'fixtures') || body.meta.sourceState !== 'synthetic'
        || !Array.isArray(vectors)) throw new Error(body?.error?.code ?? 'fixture contract mismatch');
    renderFixtureList(vectors);
    if (count) count.textContent = vectors.length + '개 · 합성';
    await showFixture('F04');
  } catch {
    if (count) count.textContent = '연결 실패';
    if (list) list.textContent = '합성 fixture API에 연결할 수 없습니다.';
    const detail = document.querySelector('#fixture-json');
    if (detail) detail.textContent = '수락 자료를 확인할 수 없습니다.';
  }
}

function installFixtureNavigation() {
  document.querySelector('#fixture-list')?.addEventListener('click', event => {
    const button = event.target.closest('button[data-fixture-id]');
    if (button) void showFixture(button.dataset.fixtureId);
  });
}

async function startApp() {
  const tabIds = currentTabIds();
  let legacyHashAliases = {};
  const routeOptions = () => ({legacyHashAliases, tabIds});
  const applyCurrentRoute = () => renderRoute(parseHashRoute(window.location.hash, routeOptions()), routeOptions());
  window.addEventListener('hashchange', applyCurrentRoute);
  applyCurrentRoute();
  installFixtureNavigation();

  try {
    const response = await apiGet('/api/gui/v1/manifest');
    const body = await response.json();
    if (!response.ok || !responseIsReadOnlyEnvelope(body, 'manifest')) throw new Error('manifest unavailable');
    const manifest = body.data;
    const manifestTabIds = manifest.screens?.map(screen => screen.id) ?? [];
    if (manifestTabIds.length !== tabIds.length || tabIds.some(id => !manifestTabIds.includes(id))) {
      throw new Error('manifest tabs do not match the shell');
    }
    legacyHashAliases = manifest.legacyHashAliases ?? {};
    setText('#contract-version', body.contractVersion);
    setText('#stage-status', '로컬 loopback · 합성 fixture · 실제 계좌와 주문 연결 없음');
    document.body.dataset.contractVersion = body.contractVersion;
  } catch {
    setText('#contract-version', '계약 API 확인 실패');
    setText('#stage-status', '합성 API를 확인할 수 없습니다 · 화면은 읽기 전용');
  }
  applyCurrentRoute();
  void loadFixtures();
}

if (typeof document !== 'undefined') void startApp();
