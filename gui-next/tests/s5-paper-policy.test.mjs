import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {
  buildTradeMarkers,
  prepareChartData,
} from '../chart/index.mjs';
import {
  createPaperPolicySelectionController,
  mountPaperPolicy,
} from '../screens/paper-policy/index.mjs';
import {FIXTURE_CASES, V1_FIXTURE, findEvent, fixtureRun} from './fixtures/synthetic-review.mjs';

const envelope = (resource, data, sourceState = 'synthetic') => ({
  contractVersion: 'prism-gui-v1', resource, data,
  meta: {sourceState, readOnly: true, asOf: null},
});

function fakeEvent(eventId, action) {
  return {
    target: {
      closest(selector) {
        assert.equal(selector, '[data-pp-action]');
        return {dataset: {ppAction: action, eventId}};
      },
    },
  };
}

class FakeNode {
  constructor(role, ownerDocument) {
    this.role = role;
    this.dataset = {ppRole: role};
    this.ownerDocument = ownerDocument;
    this.innerHTML = '';
    this.textContent = '';
    this.value = '';
    this.disabled = false;
    this.focusCalls = 0;
  }

  focus() {
    this.focusCalls += 1;
    this.ownerDocument.activeElement = this;
  }
}

class FakeRoot {
  constructor() {
    this.nodes = new Map();
    this.listeners = new Map();
    this.markup = '';
    this.ownerDocument = {activeElement: null};
  }

  set innerHTML(value) { this.markup = value; }
  get innerHTML() { return this.markup; }

  querySelector(selector) {
    const match = /^\[data-pp-role="([^"]+)"\]$/.exec(selector);
    if (!match) return null;
    const role = match[1];
    if (!this.nodes.has(role)) this.nodes.set(role, new FakeNode(role, this.ownerDocument));
    return this.nodes.get(role);
  }

  querySelectorAll(selector) {
    assert.equal(selector, '[data-pp-role], [data-pp-action]');
    return [...this.nodes.values()];
  }

  contains(node) { return [...this.nodes.values()].includes(node); }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }

  dispatch(type, event) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function fixtureApi() {
  const run = fixtureRun();
  const calls = [];
  return {
    calls,
    listRuns: async input => {
      calls.push(['listRuns', input]);
      return envelope('runs', {items: [{
        runId: run.runId, symbol: run.symbol, venue: run.venue,
        policyVersion: run.policyVersion, createdAt: run.createdAt, state: run.state,
      }], next: null});
    },
    getRun: async input => {
      calls.push(['getRun', input]);
      return envelope('run', run);
    },
    getCandles: async input => {
      calls.push(['getCandles', input]);
      return envelope('candles', V1_FIXTURE.candleSeries);
    },
  };
}

function fakeChartFactory() {
  const state = {series: null, events: null, selectedIds: [], destroyed: false, onEventSelection: null};
  const factory = ({onEventSelection}) => {
    state.onEventSelection = onEventSelection;
    return {
      setData(series, events) {
        state.series = series;
        state.events = events;
        return {markerCount: 2, unplacedEvents: []};
      },
      setTimeframe(series, events) {
        state.series = series;
        state.events = events;
        return {markerCount: 2, unplacedEvents: []};
      },
      selectEventFromList(eventId) { state.selectedIds.push(eventId); return {kind: 'event', eventId}; },
      destroy() { state.destroyed = true; },
    };
  };
  return {factory, state};
}

test('S5 hands coincident S2 marker groups to explicit eventId choices', () => {
  const events = FIXTURE_CASES.F02.events.map(findEvent);
  const prepared = prepareChartData(V1_FIXTURE.candleSeries);
  const markers = buildTradeMarkers(events, prepared);
  const grouped = [...markers.markerIndex.values()].find(marker => marker.eventIds.length > 1);
  assert.deepEqual(grouped.eventIds, ['fill-a1', 'fill-a2']);

  const selections = [];
  const routes = [];
  const route = {runId: 'run-synthetic-001', eventId: 'fill-a1', timeframe: '1m', subview: 'policy'};
  const controller = createPaperPolicySelectionController({
    events,
    route,
    onSelection: value => selections.push(value),
    onRouteChange: value => routes.push(value),
  });
  assert.deepEqual(controller.selectFromChart({kind: 'group', ...grouped}).eventIds, ['fill-a1', 'fill-a2']);
  assert.equal(controller.selectedEventId, null);
  assert.deepEqual(controller.groupEventIds, ['fill-a1', 'fill-a2']);
  assert.equal(route.eventId, 'fill-a1', 'pending group choice must retain the current route identity');
  assert.equal(routes.length, 0, 'opening a group must not navigate away from the pending choice');
  assert.equal(controller.selectGroupChoice('fill-a2').event.reason.text, '합성 체결 사유 B');
  assert.equal(controller.selectedEventId, 'fill-a2');
  assert.equal(routes[0].eventId, 'fill-a2');
  assert.equal(routes[0].subview, 'policy');
  assert.equal(selections.at(-1).event.prices.fill, '99500');
});

test('S5 mounted fixture view keeps same-time fill price, quantity and reason bound to each event ID', async () => {
  const root = new FakeRoot();
  const api = fixtureApi();
  const {factory, state: chart} = fakeChartFactory();
  const routeChanges = [];
  const navigation = [];
  const mounted = mountPaperPolicy({
    root,
    api,
    initialRoute: {tabId: 'paper-policy', symbol: V1_FIXTURE.symbol, runId: 'run-synthetic-001',
      policyVersion: 'policy-synthetic-v1', sessionDate: '2026-12-14', eventId: 'fill-a2', timeframe: '1m', subview: 'policy'},
    chartFactory: factory,
    onRouteChange: value => routeChanges.push(value),
    onNavigateToDecision: value => navigation.push(value),
  });
  await mounted.ready;

  assert.equal(mounted.getState().selectedEventId, 'fill-a2');
  assert.deepEqual(chart.selectedIds, ['fill-a2']);
  assert.equal(chart.events.length, fixtureRun().events.length);
  assert.match(root.querySelector('[data-pp-role="trade-list"]').innerHTML, /fill-a1/);
  assert.match(root.querySelector('[data-pp-role="trade-list"]').innerHTML, /fill-a2/);
  assert.match(root.querySelector('[data-pp-role="trade-list"]').innerHTML, /fill-b1/);
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 B/);
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /fixture:fill-a2/);
  assert.doesNotMatch(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 A|합성 체결 사유 C/);
  const routeChangeCount = routeChanges.length;
  chart.onEventSelection({kind: 'group', origin: 'chart', eventIds: ['fill-a1', 'fill-a2']});
  assert.equal(mounted.getState().selectedEventId, null);
  assert.deepEqual(mounted.getState().selectionCandidates, ['fill-a1', 'fill-a2']);
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /같은 가격·시각의 기록 2건/);
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /fill-a1.*fill-a2/s);
  assert.equal(routeChanges.length, routeChangeCount, 'a pending marker group must not clear the route or remount the screen');
  root.dispatch('click', fakeEvent('fill-a2', 'group-choice'));
  assert.equal(routeChanges.at(-1).eventId, 'fill-a2');
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 B/);
  assert.match(root.querySelector('[data-pp-role="policy-definition"]').textContent, /unavailable/);
  const planList = root.querySelector('[data-pp-role="plans"]').innerHTML;
  assert.match(planList, /plan-point-b-preopen/);
  assert.match(planList, /decision-point-b/);
  assert.match(planList, /합성 장전 주문 계획 사유/);
  assert.doesNotMatch(planList, /fill-point-b/);

  root.dispatch('click', fakeEvent('fill-b1', 'select-event'));
  const selectedDetail = root.querySelector('[data-pp-role="detail"]').innerHTML;
  assert.match(selectedDetail, /합성 체결 사유 C/);
  assert.match(selectedDetail, /99000/);
  assert.match(selectedDetail, />3</);
  assert.match(selectedDetail, /fixture:fill-b1/);
  assert.doesNotMatch(selectedDetail, /합성 체결 사유 B/);
  assert.deepEqual(chart.selectedIds, ['fill-a2', 'fill-b1']);
  assert.equal(routeChanges.at(-1).eventId, 'fill-b1');
  assert.equal(routeChanges.at(-1).subview, 'policy');

  root.dispatch('click', fakeEvent('fill-no-reason', 'select-event'));
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /기록된 판단 이유 없음 · missing/);
  assert.doesNotMatch(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유/);

  root.dispatch('click', fakeEvent('signal-0910', 'select-event'));
  root.dispatch('click', fakeEvent('signal-0910', 'navigate-agentic'));
  assert.equal(navigation.at(-1).decisionId, 'decision-present');
  assert.equal(navigation.at(-1).eventId, 'signal-0910');
  assert.equal(navigation.at(-1).route.runId, 'run-synthetic-001');
  root.dispatch('click', fakeEvent('fill-point-b', 'select-event'));
  root.dispatch('click', fakeEvent('fill-point-b', 'navigate-agentic'));
  assert.equal(navigation.at(-1).route.decisionId, 'decision-point-b');
  assert.equal(navigation.at(-1).route.planId, 'plan-point-b-preopen');

  assert.equal(api.calls.some(([name]) => name === 'listRuns'), true);
  assert.equal(api.calls.some(([name]) => name === 'getRun'), true);
  assert.equal(api.calls.some(([name]) => name === 'getCandles'), true);
  assert.deepEqual(api.calls.map(([name]) => name).filter(name => !['listRuns', 'getRun', 'getCandles'].includes(name)), []);

  const timeframe = root.querySelector('[data-pp-role="timeframe"]');
  root.ownerDocument.activeElement = timeframe;
  root.dispatch('change', {target: {
    value: '1d',
    matches(selector) { return selector === '[data-pp-role="timeframe"]'; },
  }});
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(timeframe.focusCalls > 0, 'screen updates must restore keyboard focus to the active control');

  mounted.destroy();
  assert.equal(chart.destroyed, true);
  assert.equal(root.listeners.get('click').size, 0);
  assert.equal(root.listeners.get('change').size, 0);
  assert.equal(root.innerHTML, '');
});

test('S5 keeps lifecycle events distinct and styles cannot escape the mount root', async () => {
  const root = new FakeRoot();
  const {factory} = fakeChartFactory();
  const mounted = mountPaperPolicy({
    root,
    api: fixtureApi(),
    initialRoute: {symbol: V1_FIXTURE.symbol},
    chartFactory: factory,
  });
  await mounted.ready;

  const orderEvents = root.querySelector('[data-pp-role="order-event-list"]').innerHTML;
  assert.match(orderEvents, /order-a-submitted/);
  assert.match(orderEvents, /order-expired/);
  assert.doesNotMatch(orderEvents, /주문 접수/);
  assert.match(root.querySelector('[data-pp-role="orders"]').innerHTML, /order-a/);

  mounted.destroy();
  const css = await readFile(new URL('../screens/paper-policy/styles.css', import.meta.url), 'utf8');
  assert.match(css, /^\.pp-screen\s*\{/);
  assert.doesNotMatch(css, /(^|\n)\s*(?:html|body|:root|\*)\s*\{/);
  assert.match(css, /@media \(max-width: 640px\)/);
});

test('S5 marks a policy version unavailable when the run list does not expose its canonical field', async () => {
  const root = new FakeRoot();
  const api = fixtureApi();
  api.listRuns = async () => envelope('runs', {items: [{
    runId: 'run-synthetic-001', createdAt: '2026-12-14T09:20:00+09:00', state: 'synthetic',
  }], next: null});
  const {factory} = fakeChartFactory();
  const mounted = mountPaperPolicy({root, api, initialRoute: {symbol: V1_FIXTURE.symbol}, chartFactory: factory});
  await mounted.ready;

  assert.equal(mounted.getState().selectedPolicyVersion, 'policy-synthetic-v1');
  assert.match(root.querySelector('[data-pp-role="policy-version"]').innerHTML,
    /policy-synthetic-v1 · 목록 확인 불가 · unavailable/);
  assert.match(root.querySelector('[data-pp-role="policy-definition"]').textContent, /unavailable/);
  mounted.destroy();
});

test('S5 keeps the exact requested run ID and rejects a different run response', async () => {
  const root = new FakeRoot();
  const api = fixtureApi();
  api.getRun = async ({runId}) => {
    api.calls.push(['getRun', {runId}]);
    return envelope('run', fixtureRun());
  };
  const requestedRunId = 'run-requested-but-missing';
  const {factory} = fakeChartFactory();
  const mounted = mountPaperPolicy({
    root,
    api,
    initialRoute: {symbol: V1_FIXTURE.symbol, policyVersion: 'policy-synthetic-v1', runId: requestedRunId},
    chartFactory: factory,
  });
  await mounted.ready;

  assert.equal(mounted.getState().selectedRunId, requestedRunId);
  assert.deepEqual(api.calls.filter(([name]) => name === 'getRun').map(([, input]) => input.runId), [requestedRunId]);
  assert.match(root.querySelector('[data-pp-role="run-summary"]').textContent, new RegExp(requestedRunId));
  assert.match(root.querySelector('[data-pp-role="run-select"]').innerHTML, /목록 확인 불가 · unavailable/);
  assert.doesNotMatch(root.querySelector('[data-pp-role="run-summary"]').textContent, /run-synthetic-001/);
  assert.match(root.querySelector('[data-pp-role="chart-state"]').textContent, /RUN_ID_MISMATCH/);
  mounted.destroy();
});

test('S5 distinguishes missing and unverified order data from a recorded zero count', async () => {
  const missingRun = {...fixtureRun(), events: [], orders: [], orderPlans: [], ordersState: 'missing', orderPlansState: 'unverified'};
  const missingApi = fixtureApi();
  missingApi.getRun = async () => envelope('run', missingRun);
  const missingRoot = new FakeRoot();
  const {factory: missingFactory} = fakeChartFactory();
  const missingView = mountPaperPolicy({root: missingRoot, api: missingApi, initialRoute: {symbol: V1_FIXTURE.symbol}, chartFactory: missingFactory});
  await missingView.ready;
  assert.match(missingRoot.querySelector('[data-pp-role="orders"]').innerHTML, /주문 자료 누락 · missing/);
  assert.match(missingRoot.querySelector('[data-pp-role="orders"]').innerHTML, /0건으로 해석하지 않음/);
  assert.match(missingRoot.querySelector('[data-pp-role="plans"]').innerHTML, /주문 계획 자료 미검증 · unverified/);
  assert.doesNotMatch(missingRoot.querySelector('[data-pp-role="orders"]').innerHTML, /확인된 0건/);
  missingView.destroy();

  const zeroRun = {...missingRun, ordersState: 'recorded', orderPlansState: 'recorded'};
  const zeroApi = fixtureApi();
  zeroApi.getRun = async () => envelope('run', zeroRun);
  const zeroRoot = new FakeRoot();
  const {factory: zeroFactory} = fakeChartFactory();
  const zeroView = mountPaperPolicy({root: zeroRoot, api: zeroApi, initialRoute: {symbol: V1_FIXTURE.symbol}, chartFactory: zeroFactory});
  await zeroView.ready;
  assert.match(zeroRoot.querySelector('[data-pp-role="orders"]').innerHTML, /기록된 주문 없음 · 확인된 0건/);
  assert.match(zeroRoot.querySelector('[data-pp-role="plans"]').innerHTML, /기록된 주문 계획 없음 · 확인된 0건/);
  zeroView.destroy();
});

test('S5 reports missing route events and rejects duplicate event identities without substitution', () => {
  const events = FIXTURE_CASES.F04.events.map(findEvent);
  const selected = createPaperPolicySelectionController({events});
  assert.equal(selected.selectFromList('fill-not-in-fixture'), false);
  assert.equal(selected.selectedEvent, null);
  assert.throws(() => createPaperPolicySelectionController({events: [events[0], {...events[1], eventId: events[0].eventId}]}),
    /unique source event IDs/);

  const routes = [];
  const displayOnly = {...events[0], eventId: 'derived-display-only:run:0', identityState: 'derived-display-only', decisionId: null};
  const displayOnlySelection = createPaperPolicySelectionController({
    events: [displayOnly], run: fixtureRun(), route: {eventId: 'old-source-id'},
    onRouteChange: route => routes.push(route),
  });
  assert.equal(displayOnlySelection.selectFromList(displayOnly.eventId).event.eventId, displayOnly.eventId);
  assert.equal(displayOnlySelection.selectedEvent.identityState, 'derived-display-only');
  assert.equal(routes[0].eventId, null);
});
