import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {
  buildTradeMarkers,
  prepareChartData,
  resolveMarkerSelection,
} from '../chart/index.mjs';
import {
  createPaperPolicySelectionController,
  mountPaperPolicy,
  PAPER_POLICY_CHART_OPTIONS,
} from '../screens/paper-policy/index.mjs';
import {createLiveStatusCandleSeries} from '../screens/live-status/fixtures.mjs';
import {parseHashRoute, serializeRoute} from '../staging/app.mjs';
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
  const state = {series: null, events: null, selectedIds: [], selectedId: null, destroyed: false, onEventSelection: null,
    chartOptions: null, markerColors: null, eventLabelLayer: null, distinguishSignals: false, clearSelectionCalls: 0};
  const factory = ({onEventSelection, chartOptions, markerColors, eventLabelLayer, distinguishSignals}) => {
    state.onEventSelection = onEventSelection;
    state.chartOptions = chartOptions;
    state.markerColors = markerColors;
    state.eventLabelLayer = eventLabelLayer;
    state.distinguishSignals = distinguishSignals;
    return {
      setData(series, events) {
        state.series = series;
        state.events = events;
        state.selectedId = null;
        return {markerCount: 2, unplacedEvents: []};
      },
      setTimeframe(series, events) {
        state.series = series;
        state.events = events;
        state.selectedId = null;
        return {markerCount: 2, unplacedEvents: []};
      },
      selectEventFromList(eventId) {
        state.selectedId = eventId;
        state.selectedIds.push(eventId);
        return {kind: 'event', eventId};
      },
      clearSelection() {
        state.selectedId = null;
        state.clearSelectionCalls += 1;
      },
      destroy() { state.destroyed = true; },
    };
  };
  return {factory, state};
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return {promise, resolve, reject};
}

function dispatchTimeframe(root, value) {
  root.dispatch('change', {target: {
    value,
    matches(selector) { return selector === '[data-pp-role="timeframe"]'; },
  }});
}

function dispatchPolicyVersion(root, value) {
  root.dispatch('change', {target: {
    value,
    matches(selector) { return selector === '[data-pp-role="policy-version"]'; },
  }});
}

function nextTurn() {
  return new Promise(resolve => setImmediate(resolve));
}

function assertSelectionUrl(routeChanges, eventId, timeframe) {
  const route = routeChanges.at(-1);
  assert.equal(route.eventId, eventId);
  assert.equal(route.timeframe, timeframe);
  const parsed = parseHashRoute(serializeRoute(route));
  assert.equal(parsed.eventId, eventId);
  assert.equal(parsed.timeframe, timeframe);
}

test('S5 hands coincident S2 marker groups to explicit eventId choices', () => {
  const events = FIXTURE_CASES.F02.events.map(findEvent);
  const prepared = prepareChartData(V1_FIXTURE.candleSeries);
  const markers = buildTradeMarkers(events, prepared);
  const grouped = [...markers.markerIndex.values()].find(marker => marker.eventIds.length > 1);
  assert.deepEqual(grouped.eventIds, ['fill-a1', 'fill-a2']);

  const selections = [];
  const routes = [];
  const chartState = {
    selectedId: 'fill-b1',
    clearSelection() { this.selectedId = null; },
    selectEventFromList(eventId) { this.selectedId = eventId; },
  };
  const route = {runId: 'run-synthetic-001', eventId: 'fill-a1', timeframe: '1m', subview: 'policy'};
  const controller = createPaperPolicySelectionController({
    events,
    chart: chartState,
    route,
    onSelection: value => selections.push(value),
    onRouteChange: value => routes.push(value),
  });
  const chartGroup = resolveMarkerSelection({hoveredInfo: {objectId: grouped.markerId}}, markers.markerIndex);
  assert.deepEqual(controller.selectFromChart(chartGroup).eventIds, ['fill-a1', 'fill-a2']);
  assert.equal(controller.selectedEventId, null);
  assert.equal(chartState.selectedId, null, 'opening a marker group must clear a stale individual chart selection');
  assert.deepEqual(controller.groupEventIds, ['fill-a1', 'fill-a2']);
  assert.equal(route.eventId, 'fill-a1', 'pending group choice must retain the current route identity');
  assert.equal(routes.length, 0, 'opening a group must not navigate away from the pending choice');
  assert.equal(controller.selectGroupChoice('fill-a2').event.reason.text, '합성 체결 사유 B');
  assert.equal(controller.selectedEventId, 'fill-a2');
  assert.equal(chartState.selectedId, 'fill-a2', 'choosing a group event must select the same event on the chart');
  assert.equal(routes[0].eventId, 'fill-a2');
  assert.equal(routes[0].subview, 'policy');
  assert.equal(selections.at(-1).event.prices.fill, '99500');
});

test('S5 valid chart selections clear a stale missing-event deep-link error before group choices render', async () => {
  const root = new FakeRoot();
  const {factory, state: chart} = fakeChartFactory();
  const routeChanges = [];
  const mounted = mountPaperPolicy({
    root,
    api: fixtureApi(),
    initialRoute: parseHashRoute('#/paper-policy?symbol=SYNTH-KR-001&runId=run-synthetic-001'
      + '&policyVersion=policy-synthetic-v1&eventId=gone&timeframe=1m&subview=runs'),
    chartFactory: factory,
    onRouteChange: value => routeChanges.push(value),
    onNavigateToDecision() {},
  });
  await mounted.ready;

  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /요청 eventId gone/);
  const markerData = buildTradeMarkers(chart.events, prepareChartData(V1_FIXTURE.candleSeries));
  const groupedMarker = [...markerData.markerIndex.values()].find(marker => marker.eventIds.includes('signal-only'));
  assert.deepEqual(groupedMarker.eventIds, ['fill-a1', 'fill-a2', 'fill-same-price-other-order', 'signal-only']);

  chart.onEventSelection(resolveMarkerSelection(
    {hoveredInfo: {objectId: groupedMarker.markerId}}, markerData.markerIndex));
  let detail = root.querySelector('[data-pp-role="detail"]').innerHTML;
  assert.match(detail, /같은 차트 위치의 이벤트 선택/);
  assert.match(detail, /기록 4건입니다/);
  assert.match(detail, /99500/);
  for (const eventId of groupedMarker.eventIds) assert.ok(detail.includes(eventId), `missing group choice ${eventId}`);
  assert.doesNotMatch(detail, /요청 eventId gone/);

  chart.onEventSelection({kind: 'event', origin: 'chart', eventId: 'fill-b1'});
  assert.equal(mounted.getState().selectedEventId, 'fill-b1');
  detail = root.querySelector('[data-pp-role="detail"]').innerHTML;
  assert.match(detail, /합성 체결 사유 C/);
  assert.match(detail, /체결가<\/dt><dd>99000/);
  assert.doesNotMatch(detail, /요청 eventId gone/);
  const chartEventRoute = parseHashRoute(serializeRoute(routeChanges.at(-1)));
  assert.equal(chartEventRoute.eventId, 'fill-b1');
  assert.equal(chartEventRoute.subview, 'runs');

  chart.onEventSelection(resolveMarkerSelection(
    {hoveredInfo: {objectId: groupedMarker.markerId}}, markerData.markerIndex));
  detail = root.querySelector('[data-pp-role="detail"]').innerHTML;
  assert.match(detail, /같은 차트 위치의 이벤트 선택/);
  assert.ok(detail.includes('fill-a1') && detail.includes('fill-a2'));
  assert.doesNotMatch(detail, /요청 eventId gone/);
  root.dispatch('click', fakeEvent('fill-a2', 'group-choice'));
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 B/);
  assert.equal(mounted.getState().selectedEventId, 'fill-a2');
  mounted.destroy();
});

test('S5 mounted fixture view keeps same-time fill price, quantity and reason bound to each event ID', async () => {
  const root = new FakeRoot();
  const api = fixtureApi();
  const run = fixtureRun();
  run.decisions = [...run.decisions, {...run.decisions[0], runId: 'run-other', action: 'DENY'}];
  api.getRun = async input => {
    api.calls.push(['getRun', input]);
    return envelope('run', run);
  };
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

  assert.equal(chart.chartOptions, PAPER_POLICY_CHART_OPTIONS);
  assert.equal(chart.chartOptions.layout.background.color, '#111820');
  assert.equal(chart.eventLabelLayer, root.querySelector('[data-pp-role="chart-labels"]'));
  assert.equal(chart.distinguishSignals, true);
  assert.match(chart.eventLabelLayer.attributes?.['aria-label'] ?? root.markup, /캔들에 기록된 신호와 모의 체결 선택/);
  assert.match(root.markup, /매수 체결/);
  assert.match(root.markup, /매도 체결/);
  assert.match(root.markup, /주문 단계는 아래 원장/);
  assert.equal(mounted.getState().selectedEventId, 'fill-a2');
  assert.deepEqual(chart.selectedIds, ['fill-a2']);
  assert.equal(chart.events.length, fixtureRun().events.length);
  assert.match(root.querySelector('[data-pp-role="trade-list"]').innerHTML, /fill-a1/);
  assert.match(root.querySelector('[data-pp-role="trade-list"]').innerHTML, /fill-a2/);
  assert.match(root.querySelector('[data-pp-role="trade-list"]').innerHTML, /fill-b1/);
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 B/);
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /fixture:fill-a2/);
  const initialDetail = root.querySelector('[data-pp-role="detail"]').innerHTML;
  assert.match(initialDetail, /2026-12-14T09:11:00\+09:00/);
  assert.match(initialDetail, /체결가<\/dt><dd>99500/);
  assert.match(initialDetail, /수량<\/dt><dd>6/);
  assert.match(initialDetail, /합성 체결 사유 B/);
  assert.match(initialDetail, /기록된 Agentic 효과/);
  assert.match(initialDetail, /ALLOW/);
  assert.doesNotMatch(initialDetail, /DENY/);
  assert.match(initialDetail, /entryFactor/);
  assert.match(initialDetail, /1 → 1/);
  assert.doesNotMatch(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 A|합성 체결 사유 C/);
  root.dispatch('click', fakeEvent('fill-b1', 'select-event'));
  assert.equal(chart.selectedId, 'fill-b1');
  const markerData = buildTradeMarkers(chart.events, prepareChartData(V1_FIXTURE.candleSeries));
  const groupedMarker = [...markerData.markerIndex.values()].find(marker => marker.eventIds.includes('signal-only'));
  assert.deepEqual(groupedMarker.eventIds, ['fill-a1', 'fill-a2', 'fill-same-price-other-order', 'signal-only']);
  const routeChangeCount = routeChanges.length;
  chart.onEventSelection(resolveMarkerSelection(
    {hoveredInfo: {objectId: groupedMarker.markerId}}, markerData.markerIndex));
  assert.equal(mounted.getState().selectedEventId, null);
  assert.deepEqual(mounted.getState().selectionCandidates,
    ['fill-a1', 'fill-a2', 'fill-same-price-other-order', 'signal-only']);
  assert.equal(chart.selectedId, null, 'expanding a group must not leave the previous fill selected on the chart');
  const groupDetail = root.querySelector('[data-pp-role="detail"]').innerHTML;
  assert.match(groupDetail, /차트 봉 12\/14 09:11 · 표시 가격 99500/);
  assert.match(groupDetail, /표식 위치와 원본 발생 시각은 별도 기준/);
  assert.ok(groupDetail.includes('fill-a1') && groupDetail.includes('fill-same-price-other-order')
    && groupDetail.includes('signal-only'));
  assert.ok(groupDetail.includes('원본 발생 시각 · 2026-12-14T09:11:00+09:00'));
  assert.ok(groupDetail.includes('원본 발생 시각 · 2026-12-14T09:12:00+09:00'));
  assert.equal(routeChanges.length, routeChangeCount, 'a pending marker group must not clear the route or remount the screen');
  root.dispatch('click', fakeEvent('fill-a2', 'group-choice'));
  assert.equal(mounted.getState().selectedEventId, 'fill-a2');
  assert.equal(chart.selectedId, 'fill-a2', 'the chosen group event and chart selection must remain identical');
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
  assert.deepEqual(chart.selectedIds, ['fill-a2', 'fill-b1', 'fill-a2', 'fill-b1']);
  assert.equal(chart.selectedId, 'fill-b1');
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

test('S5 keeps an exact fill with a missing price in the ledger and details without borrowing a nearby price', async () => {
  const root = new FakeRoot();
  const api = fixtureApi();
  const run = fixtureRun();
  run.events = run.events.map(event => event.eventId === 'fill-a1'
    ? {...event, prices: {...event.prices, fill: null}}
    : event);
  api.getRun = async () => envelope('run', run);
  const {factory, state} = fakeChartFactory();
  const mounted = mountPaperPolicy({root, api,
    initialRoute: {symbol: V1_FIXTURE.symbol, runId: run.runId, policyVersion: run.policyVersion, eventId: 'fill-a1'},
    chartFactory: factory});
  await mounted.ready;

  assert.equal(mounted.getState().selectedEventId, 'fill-a1');
  const detail = root.querySelector('[data-pp-role="detail"]').innerHTML;
  assert.match(detail, /eventId<\/dt><dd>fill-a1/);
  assert.match(detail, /체결가<\/dt><dd>기록 없음/);
  assert.match(detail, /수량<\/dt><dd>4/);
  assert.match(detail, /합성 체결 사유 A/);
  assert.match(root.querySelector('[data-pp-role="chart-state"]').textContent, /표식 미배치/);
  assert.ok(!state.events.some(event => event.eventId === 'fill-a1' && event.prices.fill !== null));
  mounted.destroy();
});

test('S5 restores the exact fill and reason in a recreated chart manager after a no-data timeframe', async () => {
  for (const {eventId, expectedReason, unexpectedReason} of [
    {eventId: 'fill-point-b', expectedReason: '기록된 판단 이유 없음 · missing', unexpectedReason: '합성 체결 사유'},
    {eventId: 'fill-a2', expectedReason: '합성 체결 사유 B', unexpectedReason: '합성 체결 사유 A'},
  ]) {
    const root = new FakeRoot();
    const api = fixtureApi();
    api.getCandles = async ({timeframe}) => {
      if (timeframe === '1d') throw new Error('CANDLES_MISSING');
      return envelope('candles', V1_FIXTURE.candleSeries);
    };
    const chartManagers = [];
    const chartFactory = ({onEventSelection}) => {
      const manager = {events: [], selectedIds: [], destroyed: false, onEventSelection};
      chartManagers.push(manager);
      return {
        setData(_series, events) {
          manager.events = events;
          return {markerCount: 2, unplacedEvents: []};
        },
        setTimeframe(_series, events) {
          manager.events = events;
          return {markerCount: 2, unplacedEvents: []};
        },
        selectEventFromList(id) {
          const event = manager.events.find(item => item.eventId === id);
          if (!event) return false;
          manager.selectedIds.push(id);
          return {kind: 'event', eventId: id, event};
        },
        destroy() { manager.destroyed = true; },
      };
    };
    const mounted = mountPaperPolicy({
      root, api, initialRoute: {symbol: V1_FIXTURE.symbol}, chartFactory,
    });
    await mounted.ready;
    if (eventId === 'fill-a2') {
      chartManagers[0].onEventSelection({kind: 'group', origin: 'chart', eventIds: ['fill-a1', 'fill-a2']});
      assert.deepEqual(mounted.getState().selectionCandidates, ['fill-a1', 'fill-a2']);
      root.dispatch('click', fakeEvent(eventId, 'group-choice'));
    } else {
      root.dispatch('click', fakeEvent(eventId, 'select-event'));
    }
    assert.equal(mounted.getState().selectedEventId, eventId);
    assert.deepEqual(chartManagers[0].selectedIds, [eventId],
      'the selected group member must also be selected in its chart manager');

    const timeframe = root.querySelector('[data-pp-role="timeframe"]');
    const changeTimeframe = async value => {
      root.ownerDocument.activeElement = timeframe;
      root.dispatch('change', {target: {
        value,
        matches(selector) { return selector === '[data-pp-role="timeframe"]'; },
      }});
      await new Promise(resolve => setImmediate(resolve));
    };
    await changeTimeframe('1d');
    assert.equal(chartManagers[0].destroyed, true);
    assert.equal(mounted.getState().selectedEventId, eventId);
    assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, new RegExp(eventId));
    assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, new RegExp(expectedReason));
    if (unexpectedReason) assert.doesNotMatch(root.querySelector('[data-pp-role="detail"]').innerHTML, new RegExp(unexpectedReason));

    await changeTimeframe('1m');
    assert.equal(chartManagers.length, 2);
    assert.deepEqual(chartManagers[1].selectedIds, [eventId], 'the recreated chart manager must select only the exact source event ID');
    assert.equal(mounted.getState().selectedEventId, eventId);
    assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, new RegExp(eventId));
    assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, new RegExp(expectedReason));
    if (eventId === 'fill-a2') assert.doesNotMatch(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 A|합성 체결 사유 C/);
    mounted.destroy();
  }
});

test('S5 loads a valid daily fixture, reports a 404, then loads a later timeframe successfully', async () => {
  const root = new FakeRoot();
  const api = fixtureApi();
  api.getRun = async ({runId}) => {
    api.calls.push(['getRun', {runId}]);
    return envelope('run', fixtureRun({events: []}));
  };
  const dailySeries = createLiveStatusCandleSeries(V1_FIXTURE.symbol, '1d');
  const managers = [];
  const chartFactory = ({onEventSelection}) => {
    const manager = {series: null, events: null, destroyed: false, onEventSelection};
    managers.push(manager);
    return {
      setData(series, events) {
        manager.series = series;
        manager.events = events;
        return {markerCount: 0, unplacedEvents: []};
      },
      setTimeframe(series, events) {
        manager.series = series;
        manager.events = events;
        return {markerCount: 0, unplacedEvents: []};
      },
      destroy() { manager.destroyed = true; },
    };
  };
  api.getCandles = input => {
    api.calls.push(['getCandles', input]);
    if (input.timeframe === '1d') return Promise.resolve(envelope('candles', dailySeries));
    if (input.timeframe === '1w') {
      const error = new Error('FIXTURE_QUERY_NOT_FOUND');
      error.status = 404;
      return Promise.reject(error);
    }
    return Promise.resolve(envelope('candles', V1_FIXTURE.candleSeries));
  };
  const mounted = mountPaperPolicy({root, api, initialRoute: {symbol: V1_FIXTURE.symbol}, chartFactory});
  await mounted.ready;

  dispatchTimeframe(root, '1d');
  await nextTurn();
  assert.equal(mounted.getState().candleSeries, dailySeries);
  assert.equal(mounted.getState().candleSourceState, 'synthetic');
  assert.equal(managers[0].series, dailySeries, 'the valid daily fixture must reach the chart');
  assert.equal(managers[0].series.timeframe, '1d');
  assert.match(root.querySelector('[data-pp-role="chart-state"]').textContent, /0개 가격 표식 · 0개 표식 미배치/);
  assert.doesNotMatch(root.querySelector('[data-pp-role="chart-state"]').textContent, /자료 연결 불가|FILL_ELIGIBILITY_UNSUPPORTED/);

  dispatchTimeframe(root, '1w');
  await nextTurn();
  assert.equal(managers[0].destroyed, true);
  assert.equal(mounted.getState().candleSeries, null);
  assert.match(root.querySelector('[data-pp-role="chart-state"]').textContent, /FIXTURE_QUERY_NOT_FOUND/);

  dispatchTimeframe(root, '1m');
  await nextTurn();
  assert.equal(mounted.getState().candleSeries, V1_FIXTURE.candleSeries);
  assert.equal(managers.length, 2);
  assert.equal(managers[1].series, V1_FIXTURE.candleSeries);
  assert.equal(managers[1].series.timeframe, '1m');
  assert.doesNotMatch(root.querySelector('[data-pp-role="chart-state"]').textContent, /자료 연결 불가/);
  mounted.destroy();
});

test('S5 drops an event intent without a routed run and ignores callbacks from destroyed charts', async () => {
  const root = new FakeRoot();
  const api = fixtureApi();
  const routeChanges = [];
  const managers = [];
  const chartFactory = ({onEventSelection}) => {
    const manager = {destroyed: false, onEventSelection};
    managers.push(manager);
    return {
      setData() { return {markerCount: 2, unplacedEvents: []}; },
      setTimeframe() { return {markerCount: 2, unplacedEvents: []}; },
      destroy() { manager.destroyed = true; },
    };
  };
  let initialCandles = true;
  api.getCandles = input => {
    api.calls.push(['getCandles', input]);
    if (initialCandles) {
      initialCandles = false;
      return Promise.resolve(envelope('candles', V1_FIXTURE.candleSeries));
    }
    if (input.timeframe === '1d') return Promise.reject(new Error('FIXTURE_QUERY_NOT_FOUND'));
    return Promise.resolve(envelope('candles', V1_FIXTURE.candleSeries));
  };
  const mounted = mountPaperPolicy({
    root,
    api,
    initialRoute: {symbol: V1_FIXTURE.symbol, eventId: 'fill-a2'},
    chartFactory,
    onRouteChange: route => routeChanges.push(route),
  });
  await mounted.ready;

  assert.equal(mounted.getState().selectedEventId, null);
  assert.equal(routeChanges.at(-1).runId, 'run-synthetic-001');
  assert.equal(routeChanges.at(-1).eventId, null);
  assert.doesNotMatch(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 B/);

  dispatchTimeframe(root, '1d');
  await nextTurn();
  assert.equal(managers[0].destroyed, true);
  assert.equal(mounted.getState().selectedEventId, null);
  assert.equal(routeChanges.at(-1).eventId, null);
  const routeCountAfter404 = routeChanges.length;
  managers[0].onEventSelection({kind: 'event', eventId: 'fill-a2', origin: 'chart'});
  assert.equal(routeChanges.length, routeCountAfter404, 'a replaced chart callback cannot change the route');
  assert.equal(mounted.getState().selectedEventId, null);

  dispatchTimeframe(root, '1m');
  await nextTurn();
  assert.equal(managers.length, 2);
  assert.equal(mounted.getState().selectedEventId, null, 'the discarded route event must not return on a later timeframe');
  assert.equal(routeChanges.at(-1).eventId, null);
  const routeCountBeforeDestroy = routeChanges.length;
  mounted.destroy();
  managers[1].onEventSelection({kind: 'event', eventId: 'fill-a2', origin: 'chart'});
  assert.equal(routeChanges.length, routeCountBeforeDestroy, 'a destroyed screen cannot publish a retained chart callback');
  assert.equal(mounted.getState().selectedEventId, null);
});

test('S5 never routes or restores a display-only event after timeframe changes', async () => {
  const root = new FakeRoot();
  const api = fixtureApi();
  const displayOnly = {
    ...findEvent('fill-no-reason'),
    eventId: 'derived-display-only:run-synthetic-001:review-0',
    identityState: 'derived-display-only',
    occurredAt: '2026-12-14T09:17:00+09:00',
    barRef: null,
    signalEventId: null,
    signalCompletedAt: null,
    orderId: null,
    fillId: null,
    decisionId: null,
    planId: null,
  };
  api.getRun = async ({runId}) => {
    api.calls.push(['getRun', {runId}]);
    return envelope('run', fixtureRun({events: [displayOnly]}));
  };
  const dailySeries = createLiveStatusCandleSeries(V1_FIXTURE.symbol, '1d');
  api.getCandles = input => {
    api.calls.push(['getCandles', input]);
    return Promise.resolve(envelope('candles', input.timeframe === '1d' ? dailySeries : V1_FIXTURE.candleSeries));
  };
  const routeChanges = [];
  const {factory, state: chart} = fakeChartFactory();
  const mounted = mountPaperPolicy({
    root, api, initialRoute: {symbol: V1_FIXTURE.symbol}, chartFactory: factory,
    onRouteChange: route => routeChanges.push(route),
  });
  await mounted.ready;
  root.dispatch('click', fakeEvent(displayOnly.eventId, 'select-event'));
  assert.equal(mounted.getState().selectedEventId, displayOnly.eventId);
  assert.equal(routeChanges.at(-1).eventId, null);
  assert.doesNotMatch(serializeRoute(routeChanges.at(-1)), /derived-display-only/);

  dispatchTimeframe(root, '1d');
  await nextTurn();
  assert.equal(mounted.getState().candleSeries, dailySeries);
  assert.equal(chart.series, dailySeries);
  assert.equal(mounted.getState().selectedEventId, null);
  assert.equal(routeChanges.at(-1).eventId, null);
  assert.doesNotMatch(serializeRoute(routeChanges.at(-1)), /derived-display-only/);
  assert.doesNotMatch(root.querySelector('[data-pp-role="detail"]').innerHTML, /derived-display-only/);

  dispatchTimeframe(root, '1m');
  await nextTurn();
  assert.equal(mounted.getState().selectedEventId, null);
  assert.equal(routeChanges.at(-1).eventId, null);
  assert.doesNotMatch(serializeRoute(routeChanges.at(-1)), /derived-display-only/);
  mounted.destroy();
});

test('S5 rejects display-only direct route IDs before a successful or failed first candle fetch', async () => {
  for (const candleResult of ['success', 'error']) {
    const root = new FakeRoot();
    const api = fixtureApi();
    const displayOnly = {
      ...findEvent('fill-a2'),
      eventId: 'derived-display-only:run-synthetic-001:direct-route',
      identityState: 'derived-display-only',
      barRef: null,
      signalEventId: null,
      signalCompletedAt: null,
      orderId: null,
      fillId: null,
      decisionId: null,
      planId: null,
      barEligibility: 'unknown',
    };
    api.getRun = async ({runId}) => {
      api.calls.push(['getRun', {runId}]);
      return envelope('run', fixtureRun({events: [displayOnly]}));
    };
    api.getCandles = async input => {
      api.calls.push(['getCandles', input]);
      if (candleResult === 'error') throw new Error('INITIAL_CANDLES_MISSING');
      return envelope('candles', V1_FIXTURE.candleSeries);
    };
    const routeChanges = [];
    const mounted = mountPaperPolicy({
      root,
      api,
      initialRoute: {
        symbol: V1_FIXTURE.symbol,
        policyVersion: 'policy-synthetic-v1',
        runId: 'run-synthetic-001',
        eventId: displayOnly.eventId,
        sessionDate: '2026-12-14',
        decisionId: 'decision-present',
        planId: 'plan-point-b-preopen',
      },
      chartFactory: fakeChartFactory().factory,
      onRouteChange: route => routeChanges.push(route),
    });
    await mounted.ready;

    assert.equal(mounted.getState().selectedEventId, null, `${candleResult}: display-only IDs are not selections`);
    assert.equal(routeChanges.at(-1).eventId, null, `${candleResult}: display-only IDs are removed from the route`);
    assert.equal(routeChanges.at(-1).sessionDate, null);
    assert.equal(routeChanges.at(-1).decisionId, null);
    assert.equal(routeChanges.at(-1).planId, null);
    assert.doesNotMatch(serializeRoute(routeChanges.at(-1)), /derived-display-only/);
    assert.doesNotMatch(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 B/);
    if (candleResult === 'error') {
      assert.match(root.querySelector('[data-pp-role="chart-state"]').textContent, /INITIAL_CANDLES_MISSING/);
    } else {
      assert.equal(mounted.getState().candleSeries, V1_FIXTURE.candleSeries);
    }
    mounted.destroy();
  }
});

test('S5 deferred timeframe successes keep the latest fill, reason, and URL from 1m to day and back', async () => {
  const root = new FakeRoot();
  const api = fixtureApi();
  const dailyRunEvents = ['fill-a1', 'fill-a2', 'fill-b1'].map(eventId => ({
    ...findEvent(eventId),
    barRef: null,
    signalEventId: null,
    signalCompletedAt: null,
    barEligibility: 'unknown',
  }));
  api.getRun = async ({runId}) => {
    api.calls.push(['getRun', {runId}]);
    return envelope('run', fixtureRun({events: dailyRunEvents}));
  };
  const requests = [];
  let initialCandles = true;
  const dailySeries = createLiveStatusCandleSeries(V1_FIXTURE.symbol, '1d');
  api.getCandles = input => {
    api.calls.push(['getCandles', input]);
    if (initialCandles) {
      initialCandles = false;
      return Promise.resolve(envelope('candles', V1_FIXTURE.candleSeries));
    }
    const response = deferred();
    requests.push({timeframe: input.timeframe, response});
    return response.promise;
  };
  const routeChanges = [];
  const {factory, state: chart} = fakeChartFactory();
  const mounted = mountPaperPolicy({
    root, api, initialRoute: {symbol: V1_FIXTURE.symbol}, chartFactory: factory,
    onRouteChange: route => routeChanges.push(route),
  });
  await mounted.ready;

  root.dispatch('click', fakeEvent('fill-a1', 'select-event'));
  dispatchTimeframe(root, '1d');
  assert.equal(requests[0].timeframe, '1d');
  const delegatedClickHandler = [...root.listeners.get('click')][0];
  root.dispatch('click', fakeEvent('fill-a2', 'select-event'));
  assert.equal([...root.listeners.get('click')][0], delegatedClickHandler,
    'the mount-root click handler must stay attached while async renders replace list/detail contents');
  requests[0].response.resolve(envelope('candles', dailySeries));
  await nextTurn();

  assert.equal(mounted.getState().timeframe, '1d');
  assert.equal(mounted.getState().candleSeries, dailySeries);
  assert.equal(chart.series, dailySeries, 'the successful daily response must reach the chart');
  assert.equal(chart.series.timeframe, '1d');
  assert.equal(chart.events.filter(event => event.kind === 'fill').length, 3);
  assert.doesNotMatch(root.querySelector('[data-pp-role="chart-state"]').textContent,
    /자료 연결 불가|FILL_ELIGIBILITY_UNSUPPORTED/);
  assert.equal(mounted.getState().selectedEventId, 'fill-a2');
  assert.equal(chart.selectedId, 'fill-a2');
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /fill-a2/);
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 B/);
  assert.doesNotMatch(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 A|합성 체결 사유 C/);
  assertSelectionUrl(routeChanges, 'fill-a2', '1d');

  dispatchTimeframe(root, '1m');
  assert.equal(requests[1].timeframe, '1m');
  root.dispatch('click', fakeEvent('fill-b1', 'select-event'));
  requests[1].response.resolve(envelope('candles', V1_FIXTURE.candleSeries));
  await nextTurn();

  assert.equal(mounted.getState().timeframe, '1m');
  assert.equal(mounted.getState().selectedEventId, 'fill-b1');
  assert.equal(chart.selectedId, 'fill-b1');
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /fill-b1/);
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 C/);
  assert.doesNotMatch(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 A|합성 체결 사유 B/);
  assertSelectionUrl(routeChanges, 'fill-b1', '1m');
  mounted.destroy();
});

test('S5 deferred timeframe response keeps an expanded group choice aligned with chart and detail', async () => {
  const root = new FakeRoot();
  const api = fixtureApi();
  const groupedEventIds = ['fill-a1', 'fill-a2', 'fill-same-price-other-order', 'signal-only'];
  const eventsWithoutMinuteBars = groupedEventIds.map(eventId => ({
    ...findEvent(eventId),
    barRef: null,
    signalEventId: null,
    signalCompletedAt: null,
    barEligibility: 'unknown',
  }));
  api.getRun = async () => envelope('run', fixtureRun({events: eventsWithoutMinuteBars}));
  const deferredCandles = deferred();
  let initialCandles = true;
  const dailySeries = createLiveStatusCandleSeries(V1_FIXTURE.symbol, '1d');
  api.getCandles = input => {
    api.calls.push(['getCandles', input]);
    if (initialCandles) {
      initialCandles = false;
      return Promise.resolve(envelope('candles', V1_FIXTURE.candleSeries));
    }
    return deferredCandles.promise;
  };
  const {factory, state: chart} = fakeChartFactory();
  const mounted = mountPaperPolicy({root, api, initialRoute: {symbol: V1_FIXTURE.symbol}, chartFactory: factory});
  await mounted.ready;

  root.dispatch('click', fakeEvent('fill-b1', 'select-event'));
  dispatchTimeframe(root, '1d');
  const markerData = buildTradeMarkers(groupedEventIds.map(findEvent), prepareChartData(V1_FIXTURE.candleSeries));
  const groupedMarker = [...markerData.markerIndex.values()].find(marker => marker.eventIds.includes('signal-only'));
  chart.onEventSelection(resolveMarkerSelection(
    {hoveredInfo: {objectId: groupedMarker.markerId}}, markerData.markerIndex));
  assert.equal(mounted.getState().selectedEventId, null);
  assert.equal(chart.selectedId, null);
  root.dispatch('click', fakeEvent('fill-a2', 'group-choice'));
  assert.equal(mounted.getState().selectedEventId, 'fill-a2');
  assert.equal(chart.selectedId, 'fill-a2');
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 B/);

  deferredCandles.resolve(envelope('candles', dailySeries));
  await nextTurn();
  assert.equal(mounted.getState().timeframe, '1d');
  assert.equal(chart.series, dailySeries);
  assert.equal(mounted.getState().selectedEventId, 'fill-a2');
  assert.equal(chart.selectedId, 'fill-a2', 'the async chart reset must restore the latest group choice');
  const detail = root.querySelector('[data-pp-role="detail"]').innerHTML;
  assert.match(detail, /eventId<\/dt><dd>fill-a2/);
  assert.match(detail, /합성 체결 사유 B/);
  assert.doesNotMatch(detail, /합성 체결 사유 A|합성 체결 사유 C/);
  mounted.destroy();
});

test('S5 deferred candle errors preserve the latest fill and a faster second timeframe request wins', async () => {
  const root = new FakeRoot();
  const api = fixtureApi();
  const requests = [];
  let initialCandles = true;
  api.getCandles = input => {
    api.calls.push(['getCandles', input]);
    if (initialCandles) {
      initialCandles = false;
      return Promise.resolve(envelope('candles', V1_FIXTURE.candleSeries));
    }
    const response = deferred();
    requests.push({timeframe: input.timeframe, response});
    return response.promise;
  };
  const routeChanges = [];
  const {factory, state: chart} = fakeChartFactory();
  const mounted = mountPaperPolicy({
    root, api, initialRoute: {symbol: V1_FIXTURE.symbol}, chartFactory: factory,
    onRouteChange: route => routeChanges.push(route),
  });
  await mounted.ready;

  root.dispatch('click', fakeEvent('fill-a1', 'select-event'));
  dispatchTimeframe(root, '1d');
  root.dispatch('click', fakeEvent('fill-a2', 'select-event'));
  requests[0].response.reject(new Error('CANDLES_MISSING'));
  await nextTurn();

  assert.equal(mounted.getState().timeframe, '1d');
  assert.equal(mounted.getState().selectedEventId, 'fill-a2');
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /fill-a2/);
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 B/);
  assert.doesNotMatch(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 A/);
  assertSelectionUrl(routeChanges, 'fill-a2', '1d');

  dispatchTimeframe(root, '1d');
  root.dispatch('click', fakeEvent('fill-b1', 'select-event'));
  dispatchTimeframe(root, '1m');
  assert.deepEqual(requests.slice(1).map(item => item.timeframe), ['1d', '1m']);
  requests[2].response.resolve(envelope('candles', V1_FIXTURE.candleSeries));
  await nextTurn();

  assert.equal(mounted.getState().timeframe, '1m');
  assert.equal(mounted.getState().selectedEventId, 'fill-b1');
  assert.equal(chart.selectedId, 'fill-b1');
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 C/);
  assertSelectionUrl(routeChanges, 'fill-b1', '1m');

  requests[1].response.reject(new Error('late CANDLES_MISSING'));
  await nextTurn();
  assert.equal(mounted.getState().timeframe, '1m');
  assert.equal(mounted.getState().selectedEventId, 'fill-b1');
  assert.equal(chart.selectedId, 'fill-b1');
  assert.match(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 C/);
  assert.doesNotMatch(root.querySelector('[data-pp-role="detail"]').innerHTML, /합성 체결 사유 A|합성 체결 사유 B/);
  assertSelectionUrl(routeChanges, 'fill-b1', '1m');
  mounted.destroy();
});

test('S5 policy changes abort and invalidate an in-flight run candle response', async () => {
  const root = new FakeRoot();
  const api = fixtureApi();
  const candleResponse = deferred();
  const candleStarted = deferred();
  let candleRequest;
  api.getCandles = input => {
    candleRequest = input;
    candleStarted.resolve();
    return candleResponse.promise;
  };
  let chartCreations = 0;
  const {factory} = fakeChartFactory();
  const mounted = mountPaperPolicy({
    root,
    api,
    initialRoute: {symbol: V1_FIXTURE.symbol, policyVersion: 'policy-synthetic-v1'},
    chartFactory: options => { chartCreations += 1; return factory(options); },
  });
  await candleStarted.promise;
  assert.equal(candleRequest.signal.aborted, false);

  dispatchPolicyVersion(root, 'policy-without-runs');
  assert.equal(candleRequest.signal.aborted, true, 'changing policy must cancel the pending candle read');
  assert.equal(mounted.getState().selectedPolicyVersion, 'policy-without-runs');
  assert.equal(mounted.getState().run, null);
  assert.equal(mounted.getState().candleSeries, null);

  candleResponse.resolve(envelope('candles', V1_FIXTURE.candleSeries));
  await mounted.ready;
  assert.equal(chartCreations, 0, 'a late response for the old policy must not recreate its chart or markers');
  assert.equal(mounted.getState().run, null);
  assert.equal(mounted.getState().candleSeries, null);
  assert.equal(root.querySelector('[data-pp-role="chart-state"]').textContent,
    '실행·캔들 자료 대기 · unavailable');
  mounted.destroy();
});

test('S5 policy change selects and loads the sole run after an unavailable policy route', async () => {
  const root = new FakeRoot();
  const api = fixtureApi();
  const routeChanges = [];
  const {factory, state: chart} = fakeChartFactory();
  const mounted = mountPaperPolicy({
    root,
    api,
    initialRoute: {
      symbol: V1_FIXTURE.symbol,
      policyVersion: 'policy-no-longer-listed',
    },
    chartFactory: factory,
    onRouteChange: route => routeChanges.push(route),
  });
  await mounted.ready;
  assert.equal(mounted.getState().selectedRunId, null);

  dispatchPolicyVersion(root, 'policy-synthetic-v1');
  await nextTurn();

  assert.equal(mounted.getState().selectedRunId, 'run-synthetic-001');
  assert.equal(mounted.getState().run?.runId, 'run-synthetic-001');
  assert.equal(api.calls.filter(([name]) => name === 'getRun').length, 1);
  assert.equal(chart.series, V1_FIXTURE.candleSeries);
  assert.equal(mounted.getState().selectedEventId, null, 'a policy transition must not carry an old fill selection');
  assert.equal(routeChanges.at(-1).policyVersion, 'policy-synthetic-v1');
  assert.equal(routeChanges.at(-1).runId, 'run-synthetic-001');
  assert.equal(routeChanges.at(-1).eventId, null);
  mounted.destroy();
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
  const missingRun = {...fixtureRun(), events: [], eventsState: 'recorded', orders: [], orderPlans: [], ordersState: 'missing', orderPlansState: 'unverified'};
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

  const zeroRun = {...missingRun, eventsState: 'recorded', ordersState: 'recorded', orderPlansState: 'recorded'};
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

test('S5 keeps a missing event ledger distinct from an explicitly empty ledger in counts and lists', async () => {
  async function mountRun(run) {
    const root = new FakeRoot();
    const api = fixtureApi();
    api.getRun = async () => envelope('run', run);
    const {factory} = fakeChartFactory();
    const mounted = mountPaperPolicy({root, api, initialRoute: {symbol: V1_FIXTURE.symbol}, chartFactory: factory});
    await mounted.ready;
    return {root, mounted};
  }

  const missingRun = {...fixtureRun(), events: [], eventsState: 'missing'};
  const missing = await mountRun(missingRun);
  assert.equal(missing.root.querySelector('[data-pp-role="trade-count"]').textContent, '누락 · missing');
  assert.equal(missing.root.querySelector('[data-pp-role="order-event-count"]').textContent, '누락 · missing');
  assert.match(missing.root.querySelector('[data-pp-role="trade-list"]').innerHTML, /신호·체결 원장 누락 · missing · 건수 확인 불가/);
  assert.match(missing.root.querySelector('[data-pp-role="order-event-list"]').innerHTML, /주문 단계 원장 누락 · missing · 건수 확인 불가/);
  assert.doesNotMatch(missing.root.querySelector('[data-pp-role="trade-list"]').innerHTML, /0건/);
  missing.mounted.destroy();

  const emptyRun = {...fixtureRun(), events: [], eventsState: 'recorded'};
  const empty = await mountRun(emptyRun);
  assert.equal(empty.root.querySelector('[data-pp-role="trade-count"]').textContent, '0건');
  assert.equal(empty.root.querySelector('[data-pp-role="order-event-count"]').textContent, '0건');
  assert.match(empty.root.querySelector('[data-pp-role="trade-list"]').innerHTML, /신호·체결 이벤트 없음 · 원본 목록 기준/);
  assert.match(empty.root.querySelector('[data-pp-role="order-event-list"]').innerHTML, /주문 단계 이벤트 없음 · 원본 목록 기준/);
  assert.doesNotMatch(empty.root.querySelector('[data-pp-role="trade-list"]').innerHTML, /원장 누락 · missing/);
  empty.mounted.destroy();

  const unknownRun = fixtureRun({eventsState: 'unknown', events: []});
  const unknown = await mountRun(unknownRun);
  assert.equal(unknown.root.querySelector('[data-pp-role="trade-count"]').textContent, '확인 불가 · unknown');
  assert.equal(unknown.root.querySelector('[data-pp-role="order-event-count"]').textContent, '확인 불가 · unknown');
  assert.match(unknown.root.querySelector('[data-pp-role="trade-list"]').innerHTML, /원장 상태 확인 불가 · unknown · 건수 확인 불가/);
  assert.match(unknown.root.querySelector('[data-pp-role="order-event-list"]').innerHTML, /원장 상태 확인 불가 · unknown · 건수 확인 불가/);
  assert.doesNotMatch(unknown.root.querySelector('[data-pp-role="trade-list"]').innerHTML, /0건|이벤트 없음/);
  unknown.mounted.destroy();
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
