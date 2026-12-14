import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  CHART_ATTRIBUTION, CHART_LIBRARY_VERSION, assertPinnedChartLibrary, buildTradeMarkers,
  createPrismChart, createTradeSelectionModel, cursorSessionDateAtCenter,
  formatExchangeTime, formatKstDate, formatKstTime, prepareChartData, resolveAutomaticTimeframe,
  resolveMarkerSelection, restoreCursorSessionDate,
} from '../chart/index.mjs';
import {FIXTURE_CASES, V1_FIXTURE, findBar, findEvent} from './fixtures/synthetic-review.mjs';
import {exchangeDate} from '../contracts/contract.mjs';

const guiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fixtureEvents(ids) { return ids.map(findEvent); }

function makeFakeLibrary() {
  const state = {options: null, click: null, candleData: null, volumeData: null, markers: null, removed: false, fitCount: 0, range: null};
  const candleSeries = {setData(data) { state.candleData = data; }};
  const volumeSeries = {setData(data) { state.volumeData = data; }};
  const chart = {
    addSeries(definition) { return definition === library.CandlestickSeries ? candleSeries : volumeSeries; },
    applyOptions(options) { state.appliedOptions = options; },
    priceScale() { return {applyOptions(options) { state.volumeScale = options; }}; },
    subscribeClick(handler) { state.click = handler; },
    unsubscribeClick(handler) { if (state.click === handler) state.click = null; },
    timeScale() {
      return {
        fitContent() { state.fitCount += 1; },
        width() { return 400; },
        coordinateToTime() { return Math.floor(Date.parse('2026-12-14T09:11:00+09:00') / 1000); },
        setVisibleLogicalRange(range) { state.range = range; },
      };
    },
    remove() { state.removed = true; },
  };
  const library = {
    version: () => '5.4.0',
    CandlestickSeries: Symbol('candles'),
    HistogramSeries: Symbol('volume'),
    createChart(container, options) { state.container = container; state.options = options; return chart; },
    createSeriesMarkers(series, markers, options) {
      state.markerOptions = options;
      state.markers = markers;
      return {setMarkers(value) { state.markers = value; }, detach() { state.markerDetached = true; }};
    },
  };
  return {library, state};
}

test('S2 uses the exact pinned Lightweight Charts API and keeps license attribution available', () => {
  assert.equal(CHART_LIBRARY_VERSION, '5.4.0');
  assert.equal(assertPinnedChartLibrary(), '5.4.0');
  assert.equal(CHART_ATTRIBUTION.href, 'https://www.tradingview.com/');
  assert.match(CHART_ATTRIBUTION.notice, /TradingView, Inc\./);
});

test('F01 actual OHLC and known volume map to the exact bar start without changing source strings', () => {
  const prepared = prepareChartData(FIXTURE_CASES.F01.series);
  const source = findBar('bar-0911');
  const candle = prepared.candles.find(item => item.time === Date.parse(source.startAt) / 1000);
  assert.deepEqual(candle, {
    time: Date.parse(source.startAt) / 1000,
    open: 100100, high: 100200, low: 99000, close: 99500,
  });
  assert.equal(source.open, '100100');
  assert.equal(prepared.barsById.get('bar-0911'), source);
  assert.equal(prepared.gaps[0].renderState, 'expanded_as_whitespace');
  assert.equal(prepared.gaps[0].whitespaceCount, 8);
  const whitespace = prepared.candleData.filter(item => !Object.hasOwn(item, 'open'));
  assert.equal(whitespace.length, 8);
  assert.ok(whitespace.every(item => Object.keys(item).length === 1 && Object.hasOwn(item, 'time')));
  assert.equal(prepared.candles.length, V1_FIXTURE.candleSeries.bars.length);
});

test('F02 all three same-minute fills remain selectable with their own coordinates', () => {
  const prepared = prepareChartData(V1_FIXTURE.candleSeries);
  const result = buildTradeMarkers(fixtureEvents(FIXTURE_CASES.F02.events), prepared);
  assert.equal(result.eventsById.size, 3);
  assert.equal(result.markers.length, 2);
  const samePrice = [...result.markerIndex.values()].find(marker => marker.price === 99500);
  const otherPrice = [...result.markerIndex.values()].find(marker => marker.price === 99000);
  assert.deepEqual(samePrice.eventIds, ['fill-a1', 'fill-a2']);
  assert.deepEqual(otherPrice.eventIds, ['fill-b1']);
  assert.equal(otherPrice.priceText, '99000');
  assert.ok(result.markers.every(marker => marker.position === 'atPriceMiddle'));
  assert.ok(result.markers.every(marker => marker.time === prepared.chartTimeByBarId.get('bar-0911')));
});

test('F03 same-time, same-price orders form a chooser without merging the source records', () => {
  const prepared = prepareChartData(V1_FIXTURE.candleSeries);
  const result = buildTradeMarkers(fixtureEvents(FIXTURE_CASES.F03.events), prepared);
  const marker = result.markers[0];
  const selection = resolveMarkerSelection({hoveredInfo: {objectId: marker.id}}, result.markerIndex);
  assert.equal(result.markers.length, 1);
  assert.equal(selection.kind, 'group');
  assert.deepEqual(selection.eventIds, ['fill-a1', 'fill-same-price-other-order']);
  assert.deepEqual(selection.events.map(event => event.orderId), ['order-a', 'order-c']);
  assert.deepEqual(selection.events.map(event => event.reason.text), ['합성 체결 사유 A', '합성 동일 가격 별도 주문 사유']);
});

test('F04 each selected event returns only its own recorded price and reason', () => {
  const prepared = prepareChartData(V1_FIXTURE.candleSeries);
  const result = buildTradeMarkers(fixtureEvents(FIXTURE_CASES.F04.events), prepared);
  const marker = [...result.markerIndex.values()].find(item => item.eventIds.includes('fill-a2'));
  assert.deepEqual(marker.eventIds, ['fill-a1', 'fill-a2']);
  assert.equal(marker.events[1].prices.fill, '99500');
  assert.equal(marker.events[1].reason.text, '합성 체결 사유 B');
});

test('F05 a signal is marked at its exact signal price and never creates a fill', () => {
  const prepared = prepareChartData(V1_FIXTURE.candleSeries);
  const result = buildTradeMarkers(fixtureEvents(FIXTURE_CASES.F05.events), prepared);
  assert.equal(result.markers.length, 1);
  assert.equal(result.markers[0].price, 99500);
  assert.deepEqual(result.markers[0].time, prepared.chartTimeByBarId.get('bar-0911'));
  assert.equal(result.eventsById.has('signal-only'), true);
  assert.equal(result.eventsById.has('fill-signal-only'), false);
});

test('F06 expired order stays in the event list and is not drawn as a fill', () => {
  const result = buildTradeMarkers(fixtureEvents(FIXTURE_CASES.F06.events), prepareChartData(V1_FIXTURE.candleSeries));
  assert.equal(result.markers.length, 0);
  assert.equal(result.unplaced[0].reason, 'event_kind_has_no_price_marker');
  assert.equal(result.unplaced[0].event.eventId, 'order-expired');
});

test('F07 partial fills retain each source quantity and remainder inside the shared marker group', () => {
  const result = buildTradeMarkers(fixtureEvents(FIXTURE_CASES.F07.events), prepareChartData(V1_FIXTURE.candleSeries));
  const group = [...result.markerIndex.values()][0];
  assert.deepEqual(group.eventIds, ['fill-a1', 'fill-a2']);
  assert.deepEqual(group.events.map(event => [event.quantity, event.remainingQuantity]), [['4', '11'], ['6', '5']]);
});

test('F08 a fill without an exact bar reference stays unplaced', () => {
  const result = buildTradeMarkers(fixtureEvents(FIXTURE_CASES.F08.events), prepareChartData(V1_FIXTURE.candleSeries));
  assert.equal(result.markers.length, 0);
  assert.equal(result.unplaced[0].event.barRef, null);
  assert.equal(result.unplaced[0].reason, 'exact_bar_reference_missing');
});

test('F09 known zero and missing volume differ while both recorded fills remain visible', () => {
  const prepared = prepareChartData(V1_FIXTURE.candleSeries);
  assert.deepEqual(prepared.volumeStateByBarId.get('bar-0912-zero'), {state: 'known', basis: 'per_bar', value: '0'});
  assert.deepEqual(prepared.volumeStateByBarId.get('bar-0913-missing-volume'), {state: 'missing', basis: 'per_bar', value: null});
  assert.equal(prepared.volume.find(item => item.barId === 'bar-0912-zero').value, 0);
  assert.equal(prepared.volume.some(item => item.barId === 'bar-0913-missing-volume'), false);
  const result = buildTradeMarkers(fixtureEvents(FIXTURE_CASES.F09.events), prepared);
  assert.equal(result.markers.length, 2);
  assert.ok(result.markers.every(marker => result.markerIndex.get(marker.id).eventIds.length === 1));
  assert.ok(result.markers.every(marker => result.markerIndex.get(marker.id).events[0].barEligibility === 'unknown'));
});

test('F10 intraday labels and session dates use KST across the UTC midnight boundary', () => {
  const before = Date.parse('2026-12-13T14:59:00Z') / 1000;
  const after = Date.parse('2026-12-13T15:00:00Z') / 1000;
  assert.equal(formatKstTime(before), '12/13 23:59');
  assert.equal(formatKstTime(after), '12/14 00:00');
  assert.equal(formatExchangeTime(before, 'America/New_York'), '12/13 09:59');
  assert.equal(formatKstDate(before), '2026-12-13');
  assert.equal(formatKstDate(after), '2026-12-14');
  assert.equal(cursorSessionDateAtCenter({timeScale: () => ({width: () => 10, coordinateToTime: () => after})}), '2026-12-14');
});

test('exchange time zone comes from the frozen bar contract when series metadata is absent', () => {
  const series = structuredClone(V1_FIXTURE.candleSeries);
  series.venue = 'SYNTHETIC-US';
  delete series.timeZone;
  series.bars = series.bars.map(bar => ({
    ...bar,
    venue: 'SYNTHETIC-US',
    timeZone: 'America/New_York',
    sessionDate: exchangeDate(bar.startAt, 'America/New_York'),
    sourceTime: {...bar.sourceTime, sourceTimeZone: 'America/New_York'},
  }));
  const prepared = prepareChartData(series);
  assert.equal(prepared.timeZone, 'America/New_York');

  const {library, state} = makeFakeLibrary();
  const chart = createPrismChart({container: {id: 'synthetic-us-chart'}, library});
  chart.setData(series);
  const firstTime = prepared.chartTimeByBarId.get('bar-0901');
  assert.equal(state.options.timeScale.tickMarkFormatter(firstTime), '12/13 19:01');
  chart.destroy();
});

test('F11 Point A signal and later fill stay on their distinct referenced candles', () => {
  const prepared = prepareChartData(V1_FIXTURE.candleSeries);
  const result = buildTradeMarkers(fixtureEvents([FIXTURE_CASES.F11.signal, FIXTURE_CASES.F11.fill]), prepared);
  assert.equal(result.markers.length, 2);
  const signal = [...result.markerIndex.values()].find(item => item.eventIds[0] === 'signal-0910');
  const fill = [...result.markerIndex.values()].find(item => item.eventIds[0] === 'fill-a1');
  assert.equal(signal.time, prepared.chartTimeByBarId.get('bar-0910'));
  assert.equal(signal.priceText, '100100');
  assert.equal(fill.time, prepared.chartTimeByBarId.get('bar-0911'));
  assert.equal(fill.priceText, '99500');
  assert.ok(fill.time > signal.time);
});

test('F12 Point B marker displays the recorded fill and leaves the preopen plan separate', () => {
  const prepared = prepareChartData(V1_FIXTURE.candleSeries);
  const result = buildTradeMarkers([findEvent(FIXTURE_CASES.F12.fill)], prepared);
  const marker = [...result.markerIndex.values()][0];
  assert.deepEqual(marker.eventIds, ['fill-point-b']);
  assert.equal(marker.events[0].kind, 'fill');
  assert.equal(marker.events[0].planId, FIXTURE_CASES.F12.plan);
  assert.equal(marker.priceText, '100200');
  assert.equal(V1_FIXTURE.orderPlans[0].orderPrice, '99000');
});

test('F13 fill markers use fill price, not order, accepted, or reference prices', () => {
  const event = findEvent(FIXTURE_CASES.F13.event);
  const marker = [...buildTradeMarkers([event], prepareChartData(V1_FIXTURE.candleSeries)).markerIndex.values()][0];
  assert.equal(marker.priceText, event.prices.fill);
  assert.equal(marker.price, Number(event.prices.fill));
  assert.notEqual(marker.priceText, event.prices.order);
});

test('F16 evidence provenance and a null reason remain on the original marker event', () => {
  const source = findEvent('fill-no-reason');
  const restored = {...source, provenance: {...source.provenance, evidenceState: 'restored', origin: 'restored_archive'}};
  const result = buildTradeMarkers([restored], prepareChartData(V1_FIXTURE.candleSeries));
  const marker = [...result.markerIndex.values()][0];
  assert.equal(marker.events[0], restored);
  assert.equal(marker.events[0].provenance.evidenceState, 'restored');
  assert.equal(marker.events[0].reason, null);
});

test('observed, restored, and missing evidence states stay distinct at the chart boundary', () => {
  const source = findEvent('fill-no-reason');
  const observed = {...source, provenance: {...source.provenance, evidenceState: 'observed', origin: 'direct_capture'}};
  const restored = {...source, eventId: 'fill-restored-copy', provenance: {...source.provenance,
    sourceRecordId: 'fixture:fill-restored-copy', evidenceState: 'restored', origin: 'restored_archive'}};
  const missing = {...source, eventId: 'fill-missing-copy', status: 'missing', reason: null,
    provenance: {...source.provenance, sourceId: 'unknown', sourceRecordId: null, origin: 'unknown', evidenceState: 'missing'}};
  const result = buildTradeMarkers([observed, restored, missing], prepareChartData(V1_FIXTURE.candleSeries));
  const group = [...result.markerIndex.values()][0];
  assert.deepEqual(group.events.map(event => event.provenance.evidenceState), ['observed', 'restored']);
  assert.equal(result.unplaced[0].event.provenance.evidenceState, 'missing');
  assert.equal(result.unplaced[0].reason, 'event_not_recorded');
});

test('a symbol mismatch or regressed marker input is never silently reattached or sorted', () => {
  const prepared = prepareChartData(V1_FIXTURE.candleSeries);
  const wrongSymbol = {...findEvent('fill-a1'), symbol: 'SYNTH-KR-002'};
  const mismatched = buildTradeMarkers([wrongSymbol], prepared);
  assert.equal(mismatched.markers.length, 0);
  assert.equal(mismatched.unplaced[0].reason, 'symbol_or_venue_mismatch');
  assert.throws(() => buildTradeMarkers(fixtureEvents([FIXTURE_CASES.F11.fill, FIXTURE_CASES.F11.signal]), prepared),
    error => error.code === 'TRADE_EVENT_OUT_OF_ORDER');
});

test('F22 partial candle completeness is preserved and does not produce a synthetic OHLC point', () => {
  const prepared = prepareChartData(V1_FIXTURE.candleSeries);
  const partial = prepared.barsById.get(FIXTURE_CASES.F22.bar);
  assert.equal(partial.completeness, 'partial');
  const data = prepared.candles.find(item => item.time === prepared.chartTimeByBarId.get(partial.barId));
  assert.deepEqual([data.open, data.high, data.low, data.close], [99600, 99800, 99550, 99700]);
});

test('F26 close-only points are rejected instead of being promoted to candles', () => {
  assert.throws(() => prepareChartData(FIXTURE_CASES.F26.closeOnlySeries), error => error.code === 'CANDLES_REQUIRED');
});

test('automatic timeframe thresholds are reversible and manual selections stay fixed', () => {
  assert.equal(resolveAutomaticTimeframe({currentTimeframe: '1d', visibleSessionCount: 5}), '1m');
  assert.equal(resolveAutomaticTimeframe({currentTimeframe: '1m', visibleSessionCount: 10}), '1d');
  assert.equal(resolveAutomaticTimeframe({currentTimeframe: '1d', visibleSessionCount: 180}), '1w');
  assert.equal(resolveAutomaticTimeframe({currentTimeframe: '1w', visibleSessionCount: 120}), '1d');
  assert.equal(resolveAutomaticTimeframe({mode: 'manual', currentTimeframe: '1d', visibleSessionCount: 1}), '1d');
});

test('cursor date restores only to the exact represented KST session', () => {
  const prepared = prepareChartData(V1_FIXTURE.candleSeries);
  const ranges = [];
  const chart = {timeScale: () => ({setVisibleLogicalRange: range => ranges.push(range)})};
  assert.equal(restoreCursorSessionDate(chart, prepared, '2026-12-14', {visibleBars: 20}), true);
  assert.deepEqual(ranges[0], {from: 0, to: 20});
  assert.equal(restoreCursorSessionDate(chart, prepared, '2026-12-15'), false);
  assert.equal(ranges.length, 1);
});

test('chart and event-list selection return the exact same source event and reason', () => {
  const events = fixtureEvents(FIXTURE_CASES.F02.events);
  const changes = [];
  const model = createTradeSelectionModel(events, selection => changes.push(selection));
  const fromChart = model.selectFromChart({kind: 'event', eventId: 'fill-b1'});
  const fromList = model.selectFromList('fill-a2');
  assert.equal(fromChart.event, findEvent('fill-b1'));
  assert.equal(fromChart.origin, 'chart');
  assert.equal(fromList.event, findEvent('fill-a2'));
  assert.equal(fromList.event.reason.text, '합성 체결 사유 B');
  assert.equal(fromList.origin, 'list');
  assert.equal(model.selectedEventId, 'fill-a2');
  assert.equal(model.selectFromList('unknown-event'), false);
  assert.deepEqual(changes.map(change => change.eventId), ['fill-b1', 'fill-a2']);
});

test('chart engine wires real Lightweight Charts series, exact marker IDs, and list selection', () => {
  const {library, state} = makeFakeLibrary();
  const selections = [];
  const chart = createPrismChart({container: {id: 'synthetic-chart'}, library, onEventSelection: selection => selections.push(selection)});
  const setResult = chart.setData(V1_FIXTURE.candleSeries, fixtureEvents(FIXTURE_CASES.F02.events));
  assert.equal(setResult.candleCount, 6);
  assert.equal(setResult.volumeCount, 5);
  assert.equal(state.options.layout.attributionLogo, true);
  assert.equal(state.options.timeScale.tickMarkFormatter(0), '01/01 09:00');
  assert.equal(state.markerOptions.autoScale, true);
  const singleMarker = state.markers.find(marker => marker.id === 'fill-b1');
  state.click({hoveredInfo: {objectId: singleMarker.id}});
  assert.deepEqual([selections[0].kind, selections[0].eventId, selections[0].origin], ['event', 'fill-b1', 'chart']);
  const duplicateMarker = state.markers.find(marker => marker.text === '2건');
  state.click({hoveredObjectId: duplicateMarker.id});
  assert.deepEqual(selections[1].eventIds, ['fill-a1', 'fill-a2']);
  assert.equal(chart.selectEventFromList('fill-a2').eventId, 'fill-a2');
  assert.equal(selections[2].event.reason.text, '합성 체결 사유 B');
  assert.deepEqual(state.range, {from: 0, to: 80});
  assert.equal(state.markers.find(marker => marker.id === duplicateMarker.id).size, 2);
  assert.equal(state.markers.find(marker => marker.id === singleMarker.id).size, 1.4);
  assert.equal(state.fitCount, 1);
  const switched = chart.setTimeframe(V1_FIXTURE.candleSeries, fixtureEvents(FIXTURE_CASES.F02.events), {visibleBars: 20});
  assert.equal(switched.cursorSessionDate, '2026-12-14');
  assert.equal(switched.cursorRestored, true);
  assert.deepEqual(state.range, {from: 0, to: 20});
  const retiredClickHandler = state.click;
  const retiredSelectionModel = chart.getSelectionModel();
  chart.destroy();
  assert.equal(state.click, null);
  assert.equal(state.removed, true);
  assert.equal(state.markerDetached, true);
  retiredClickHandler({hoveredInfo: {objectId: singleMarker.id}});
  retiredSelectionModel.selectFromChart({kind: 'event', eventId: 'fill-b1'});
  assert.equal(selections.length, 3, 'a retained click callback must not publish a selection after destroy');
  assert.throws(() => chart.setData(V1_FIXTURE.candleSeries), /destroyed/);
});

test('the user-facing S0 staging entrypoint serves only local synthetic fixtures on a random loopback port', async () => {
  const staging = spawn('npm', ['run', 'staging', '--', '--port=0'], {
    cwd: guiRoot,
    env: {PATH: process.env.PATH},
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let baseUrl = null;
  let stderr = '';
  staging.stderr.on('data', chunk => { stderr += String(chunk); });
  const ready = new Promise((resolveReady, rejectReady) => {
    const output = createInterface({input: staging.stdout});
    const timeout = setTimeout(() => rejectReady(new Error(`Staging did not start within 8 seconds. ${stderr}`)), 8000);
    output.on('line', line => {
      const match = /^PRISM_GUI_STAGING_URL=(http:\/\/127\.0\.0\.1:\d+)$/.exec(line.trim());
      if (!match) return;
      baseUrl = match[1];
      clearTimeout(timeout);
      output.close();
      resolveReady();
    });
    staging.once('exit', code => {
      clearTimeout(timeout);
      rejectReady(new Error(`S0 staging exited before readiness (${code}): ${stderr}`));
    });
  });

  try {
    await ready;
    const [pageResponse, candleResponse] = await Promise.all([
      fetch(baseUrl),
      fetch(new URL('/api/gui/v1/candles?symbol=SYNTH-KR-001&venue=SYNTHETIC-KRX&timeframe=1m', baseUrl)),
    ]);
    const [page, candles] = await Promise.all([pageResponse.text(), candleResponse.json()]);
    assert.equal(pageResponse.status, 200);
    assert.match(page, /PRISM GUI Next/);
    assert.equal(candleResponse.status, 200);
    assert.equal(candles.meta.sourceState, 'synthetic');
    assert.equal(candles.meta.readOnly, true);
    assert.equal(candles.data.bars.length, V1_FIXTURE.candleSeries.bars.length);
    assert.doesNotMatch(page, /<script[^>]+https?:\/\//i);
  } finally {
    if (staging.exitCode === null) {
      if (process.platform !== 'win32') {
        try { process.kill(-staging.pid, 'SIGTERM'); } catch { staging.kill('SIGTERM'); }
      } else staging.kill('SIGTERM');
      await new Promise(resolveExit => {
        const timeout = setTimeout(() => {
          if (staging.exitCode === null && process.platform !== 'win32') {
            try { process.kill(-staging.pid, 'SIGKILL'); } catch { /* process already exited */ }
          }
          resolveExit();
        }, 1000);
        staging.once('exit', () => { clearTimeout(timeout); resolveExit(); });
      });
    }
  }
});
