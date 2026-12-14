import {validateApiEnvelope} from '../contracts/contract.mjs';
import {mountLiveStatus} from '../screens/live-status/index.mjs';
import {mountLivePolicy} from '../screens/live-policy/index.mjs';
import {S8_SYNTHETIC_FIXTURE} from '../screens/live-policy/fixtures.mjs';
import {mountPaperPolicy} from '../screens/paper-policy/index.mjs';
import {mountMarketIntelligence} from '../screens/market-intelligence/index.mjs';
import {mountAgenticDecision} from '../screens/agentic-decision/index.mjs';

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
  'symbol', 'policyVersion', 'runId', 'sessionDate', 'eventId', 'decisionId', 'planId',
  'timeframe', 'mode', 'subview',
]);
const VALID_TIMEFRAMES = new Set(['1m', '1d', '1w']);
const VALID_MODES = new Set(['auto', 'fixed']);
const VALID_SUBVIEWS = new Set(['policy', 'runs', 'research']);

function emptyRoute(tabId = 'live-status') {
  return {
    tabId, symbol: null, policyVersion: null, runId: null, sessionDate: null,
    eventId: null, decisionId: null, planId: null, timeframe: null, mode: null, subview: null,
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

function apiGet(path, {signal} = {}) {
  const url = new URL(path, window.location.href);
  if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/gui/v1/')) {
    throw new TypeError('Only same-origin prism-gui-v1 reads are available in staging.');
  }
  return fetch(url, {
    method: 'GET', cache: 'no-store', credentials: 'omit', mode: 'same-origin', redirect: 'error',
    signal,
  });
}

function responseIsReadOnlyEnvelope(body, resource) {
  return body?.contractVersion === 'prism-gui-v1'
    && body?.resource === resource
    && body?.meta?.readOnly === true
    && Object.hasOwn(EVIDENCE_STATE_LABELS, body?.meta?.sourceState)
    && validateApiEnvelope(body, resource).valid;
}

async function readGuiV1(path, resource, {signal} = {}) {
  const response = await apiGet(path, {signal});
  const body = await response.json();
  if (!response.ok || !responseIsReadOnlyEnvelope(body, resource)) {
    throw new Error(body?.error?.code ?? `GUI_V1_${resource.toUpperCase()}_UNAVAILABLE`);
  }
  return body;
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
  const researchNotice = document.querySelector('#paper-research-unavailable');
  const paperMount = document.querySelector('[data-s5-mount]');
  const isResearchSubview = allowedRoute.tabId === 'paper-policy' && allowedRoute.subview === 'research';
  if (researchNotice) researchNotice.hidden = !isResearchSubview;
  if (paperMount) paperMount.hidden = isResearchSubview;
  setText('#route-announcement', '화면: ' + tabLabel(allowedRoute.tabId));
  document.body.dataset.activeTab = allowedRoute.tabId;
  return allowedRoute;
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

let fixtureSelectionGeneration = 0;

export async function showFixture(fixtureId) {
  if (!/^F\d{2}$/.test(fixtureId)) return;
  const generation = ++fixtureSelectionGeneration;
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
    if (generation !== fixtureSelectionGeneration) return;
    const body = await response.json();
    if (generation !== fixtureSelectionGeneration) return;
    if (!response.ok || !responseIsReadOnlyEnvelope(body, 'fixture') || body.meta.sourceState !== 'synthetic') {
      throw new Error(body?.error?.code ?? 'fixture contract mismatch');
    }
    if (title) title.textContent = body.data.vector.id + ' · 합성 fixture';
    if (expected) expected.textContent = body.data.vector.expected;
    if (detail) detail.textContent = JSON.stringify(body.data.caseData, null, 2);
  } catch (error) {
    if (generation !== fixtureSelectionGeneration) return;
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

function setMountMessage(root, text, state = 'loading') {
  if (!root) return;
  const message = document.createElement('p');
  message.className = 'integration-state';
  message.dataset.state = state;
  message.setAttribute('role', 'status');
  message.textContent = text;
  root.replaceChildren(message);
}

function screenMountRoot(tabId) {
  const slots = {
    'live-status': '[data-s6-mount]',
    'live-policy': '[data-s8-mount]',
    'paper-policy': '[data-s5-mount]',
    'market-intelligence': '[data-s9-mount]',
    'agentic-decision': '[data-s7-mount]',
  };
  const selector = slots[tabId];
  return selector ? document.querySelector(`[data-screen="${tabId}"] ${selector}`) : null;
}

let appWrittenHash = null;

function updateHash(route, routeOptions) {
  const next = serializeRoute(route, routeOptions);
  if (window.location.hash !== next) {
    appWrittenHash = next;
    window.location.hash = next;
  }
}

export function shouldMountRouteForHashChange(previousTabId, nextTabId, {appInitiated = false} = {}) {
  return !appInitiated || previousTabId !== nextTabId;
}

export function routeFromDecisionNavigation(value) {
  return {
    ...value.route,
    decisionId: value.decisionId,
    planId: value.route?.planId ?? null,
    tabId: 'agentic-decision',
    subview: null,
  };
}

export function createCurrentHandleManager() {
  let current = null;
  const set = handle => {
    if (current && current !== handle) current.destroy?.();
    current = handle;
  };
  const clearIfCurrent = handle => {
    if (!handle || current !== handle) return false;
    current = null;
    handle.destroy?.();
    return true;
  };
  return {
    set,
    clear() { set(null); },
    clearIfCurrent,
    get current() { return current; },
  };
}

export function showManifestFailureForRoute(route, {manifestReady, manifestFailed, screenMountRoot, setMountMessage}) {
  if (manifestReady || !manifestFailed) return false;
  setMountMessage(screenMountRoot(route.tabId), '계약 API 연결 실패 · unavailable', 'error');
  return true;
}

function createFixtureQuoteSource() {
  return {
    async getQuote(symbol) {
      const query = new URLSearchParams({symbol});
      return (await readGuiV1(`/api/gui/v1/fixtures/live-status/quote?${query}`, 'quotes')).data;
    },
    subscribe({symbol, kind}, listener) {
      if (typeof symbol !== 'string' || !['quote', 'status'].includes(kind) || typeof listener !== 'function') {
        throw new TypeError('Synthetic snapshot subscriptions require a fixture symbol and quote/status kind.');
      }
      // The offline fixture is a static snapshot, so it intentionally emits no stream events.
      let active = true;
      return {unsubscribe() { active = false; }};
    },
  };
}

async function mountRoute(route, context) {
  const {routeOptions, setCurrentHandle, clearCurrentHandleIf, isCurrentGeneration} = context;
  const root = screenMountRoot(route.tabId);
  if (!root) return;
  const generation = context.nextGeneration();
  setCurrentHandle(null);
  if (route.tabId === 'paper-policy' && route.subview === 'research') {
    root.replaceChildren();
    return;
  }
  setMountMessage(root, '합성 fixture 불러오는 중 · loading');
  const notifyRoute = nextRoute => updateHash(nextRoute, routeOptions());

  try {
    let handle;
    if (route.tabId === 'live-status') {
      const body = await readGuiV1('/api/gui/v1/watchlist', 'watchlist');
      if (!isCurrentGeneration(generation)) return;
      const symbols = (body.data?.items ?? []).map(item => ({
        symbol: item.symbol, name: item.name, venue: item.venue, currency: 'KRW',
      }));
      const initialSymbol = route.symbol ?? symbols[0]?.symbol ?? null;
      handle = mountLiveStatus(root, {
        symbols,
        quoteSource: createFixtureQuoteSource(),
        loadCandles: async ({symbol, timeframe, signal}) => {
          const query = new URLSearchParams({symbol, venue: symbols.find(item => item.symbol === symbol)?.venue ?? '', timeframe});
          const response = await apiGet(`/api/gui/v1/fixtures/live-status/candles?${query}`, {signal});
          if (signal?.aborted) return null;
          const value = await response.json();
          if (response.status === 404 && value?.error?.code === 'FIXTURE_QUERY_NOT_FOUND') return null;
          if (!response.ok || !responseIsReadOnlyEnvelope(value, 'candles')) {
            throw new Error(value?.error?.code ?? 'LIVE_STATUS_CANDLES_UNAVAILABLE');
          }
          return value.data;
        },
        initialSelection: {
          symbol: initialSymbol,
          timeframe: route.timeframe ?? '1d',
          mode: route.mode ?? 'auto',
        },
        onSelectionChange: selection => notifyRoute({...route, ...selection}),
      });
    } else if (route.tabId === 'live-policy') {
      handle = mountLivePolicy({root, fixture: S8_SYNTHETIC_FIXTURE});
    } else if (route.tabId === 'paper-policy') {
      const initialRoute = {...route, symbol: route.symbol ?? 'SYNTH-KR-001'};
      handle = mountPaperPolicy({
        root,
        initialRoute,
        api: {
          listRuns: ({symbol, signal}) => readGuiV1(`/api/gui/v1/runs?${new URLSearchParams({symbol})}`, 'runs', {signal}),
          getRun: ({runId, signal}) => readGuiV1(`/api/gui/v1/runs/${encodeURIComponent(runId)}`, 'run', {signal}),
          getCandles: ({symbol, venue, timeframe, signal}) => {
            const query = new URLSearchParams({symbol, venue, timeframe});
            return readGuiV1(`/api/gui/v1/candles?${query}`, 'candles', {signal});
          },
        },
        onRouteChange: notifyRoute,
        onNavigateToDecision: value => notifyRoute(routeFromDecisionNavigation(value)),
      });
    } else if (route.tabId === 'market-intelligence') {
      const symbol = route.symbol ?? 'SYNTH-KR-001';
      const query = new URLSearchParams({symbol});
      const body = await readGuiV1(`/api/gui/v1/fixtures/market-intelligence?${query}`, 'market-intelligence');
      if (!isCurrentGeneration(generation)) return;
      handle = mountMarketIntelligence({
        root,
        record: body.data,
        asOf: body.data.asOf,
        selectedSymbol: symbol,
        onSelectionChange: selection => {
          if (selection.symbol) notifyRoute({...route, symbol: selection.symbol});
        },
      });
    } else if (route.tabId === 'agentic-decision') {
      const runId = route.runId ?? 'run-synthetic-001';
      const [runBody, evidenceBody] = await Promise.all([
        readGuiV1(`/api/gui/v1/runs/${encodeURIComponent(runId)}`, 'run'),
        readGuiV1(`/api/gui/v1/agent-evidence?${new URLSearchParams({runId})}`, 'agent-evidence'),
      ]);
      if (runBody.data?.runId !== runId) throw new Error('RUN_ID_MISMATCH');
      if (!isCurrentGeneration(generation)) return;
      handle = mountAgenticDecision({
        root,
        run: runBody.data,
        evidence: evidenceBody.data,
        selection: {decisionId: route.decisionId, eventId: route.eventId, planId: route.planId},
        onSelectionChange: selection => notifyRoute({...route, ...selection}),
      });
    }
    if (!isCurrentGeneration(generation)) {
      handle?.destroy?.();
      return;
    }
    setCurrentHandle(handle ?? null);
    if (handle?.ready && typeof handle.ready.then === 'function') {
      await handle.ready;
      if (!isCurrentGeneration(generation)) {
        clearCurrentHandleIf(handle);
      }
    }
  } catch (error) {
    if (!isCurrentGeneration(generation)) return;
    const message = document.createElement('p');
    message.className = 'integration-state';
    message.dataset.state = 'error';
    message.setAttribute('role', 'alert');
    message.textContent = `합성 자료 조회 실패 · unavailable (${error instanceof Error ? error.message : 'SOURCE_ERROR'})`;
    root.replaceChildren(message);
  }
}

async function startApp() {
  const tabIds = currentTabIds();
  let legacyHashAliases = {};
  const routeOptions = () => ({legacyHashAliases, tabIds});
  let manifestReady = false;
  let manifestFailed = false;
  let generation = 0;
  let mountedTabId = null;
  const handles = createCurrentHandleManager();
  const nextGeneration = () => ++generation;
  const isCurrentGeneration = value => value === generation;
  const applyCurrentRoute = () => {
    const route = renderRoute(parseHashRoute(window.location.hash, routeOptions()), routeOptions());
    const appInitiated = appWrittenHash !== null && appWrittenHash === window.location.hash;
    appWrittenHash = null;
    if (manifestReady && shouldMountRouteForHashChange(mountedTabId, route.tabId, {appInitiated})) {
      mountedTabId = route.tabId;
      void mountRoute(route, {
        routeOptions, nextGeneration, isCurrentGeneration,
        setCurrentHandle: handles.set, clearCurrentHandleIf: handles.clearIfCurrent,
      });
    } else if (manifestFailed) {
      showManifestFailureForRoute(route, {
        manifestReady, manifestFailed, screenMountRoot, setMountMessage,
      });
    }
    return route;
  };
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
    setText('#stage-status', '임의 loopback 포트 · 정적 합성 fixture · 실시간 시세·계좌·주문 연결 없음');
    document.body.dataset.contractVersion = body.contractVersion;
    manifestReady = true;
  } catch {
    manifestFailed = true;
    setText('#contract-version', '계약 API 확인 실패');
    setText('#stage-status', '합성 API를 확인할 수 없습니다 · 화면은 읽기 전용');
  }
  applyCurrentRoute();
  void loadFixtures();
}

if (typeof document !== 'undefined') void startApp();
