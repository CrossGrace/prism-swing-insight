import * as LightweightCharts from 'lightweight-charts';
import {
  CHART_TIMEFRAMES, CHART_TIME_ZONE, chartTimeKey, cursorSessionDateAtCenter, formatExchangeDate, formatExchangeTime,
  formatKstDate, formatKstTime, prepareChartData, resolveAutomaticTimeframe, restoreCursorSessionDate,
} from './data.mjs';
import {buildTradeMarkers, createTradeSelectionModel, resolveMarkerSelection} from './trades.mjs';

export const CHART_LIBRARY_VERSION = '5.4.0';
export const CHART_ATTRIBUTION = Object.freeze({
  label: 'TradingView Lightweight Charts™',
  href: 'https://www.tradingview.com/',
  notice: 'Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/',
});

export {
  CHART_TIMEFRAMES, CHART_TIME_ZONE, buildTradeMarkers, createTradeSelectionModel,
  cursorSessionDateAtCenter, formatExchangeDate, formatExchangeTime, formatKstDate, formatKstTime,
  prepareChartData, resolveAutomaticTimeframe, resolveMarkerSelection, restoreCursorSessionDate,
};

export function assertPinnedChartLibrary(library = LightweightCharts) {
  const actual = typeof library.version === 'function' ? library.version() : null;
  if (actual !== CHART_LIBRARY_VERSION) {
    throw new Error(`PRISM chart requires lightweight-charts ${CHART_LIBRARY_VERSION}; received ${actual ?? 'unknown'}.`);
  }
  for (const name of ['createChart', 'CandlestickSeries', 'HistogramSeries', 'createSeriesMarkers']) {
    if (typeof library[name] === 'undefined') throw new Error(`Pinned lightweight-charts export is missing: ${name}.`);
  }
  return actual;
}

function baseChartOptions(chartOptions = {}, activeTimeZone = () => CHART_TIME_ZONE) {
  const {layout = {}, grid = {}, rightPriceScale = {}, timeScale = {}, localization = {}, ...otherOptions} = chartOptions;
  return {
    ...otherOptions,
    autoSize: true,
    layout: {
      background: {type: 'solid', color: '#ffffff'},
      textColor: '#26352e',
      ...layout,
      attributionLogo: true,
    },
    grid: {
      vertLines: {color: '#edf1ee'},
      horzLines: {color: '#edf1ee'},
      ...grid,
    },
    rightPriceScale: {borderColor: '#dbe3de', ...rightPriceScale},
    timeScale: {
      borderColor: '#dbe3de',
      rightOffset: 3,
      timeVisible: true,
      secondsVisible: false,
      ...timeScale,
      tickMarkFormatter: time => formatExchangeTime(time, activeTimeZone()),
    },
    localization: {
      locale: 'ko-KR',
      timeFormatter: time => formatExchangeTime(time, activeTimeZone()),
      ...localization,
      timeFormatter: time => formatExchangeTime(time, activeTimeZone()),
    },
  };
}

export function createPrismChart({
  container,
  chartOptions = {},
  library = LightweightCharts,
  onEventSelection = () => {},
} = {}) {
  if (!container) throw new TypeError('A chart container is required.');
  if (typeof onEventSelection !== 'function') throw new TypeError('onEventSelection must be a function.');
  assertPinnedChartLibrary(library);

  let activeTimeZone = CHART_TIME_ZONE;
  const chart = library.createChart(container, baseChartOptions(chartOptions, () => activeTimeZone));
  const candles = chart.addSeries(library.CandlestickSeries, {
    upColor: '#cc4d49',
    downColor: '#3975b5',
    borderVisible: false,
    wickUpColor: '#cc4d49',
    wickDownColor: '#3975b5',
    priceLineVisible: true,
  });
  const volume = chart.addSeries(library.HistogramSeries, {
    priceScaleId: 'volume',
    priceFormat: {type: 'volume'},
    lastValueVisible: false,
    priceLineVisible: false,
  });
  chart.priceScale('volume').applyOptions({scaleMargins: {top: 0.78, bottom: 0}, visible: false});
  const markerPlugin = library.createSeriesMarkers(candles, [], {autoScale: true});

  let prepared = null;
  let markerData = null;
  let selectionModel = null;
  let destroyed = false;

  function setSelectedMarker(markerId) {
    if (!markerData) return;
    markerPlugin.setMarkers(markerData.markers.map(marker => ({
      ...marker,
      size: marker.id === markerId ? 2 : 1.4,
    })));
  }

  function centerMarker(marker) {
    if (!prepared || !marker) return false;
    const markerKey = chartTimeKey(marker.time);
    const index = prepared.chartTimeline.findIndex(point => chartTimeKey(point.time) === markerKey);
    if (index < 0) return false;
    const timeScale = chart.timeScale();
    const range = timeScale.getVisibleLogicalRange?.();
    const visibleBars = Number.isFinite(range?.from) && Number.isFinite(range?.to)
      ? Math.max(2, Math.min(500, Math.ceil(range.to - range.from)))
      : 80;
    const from = Math.max(0, index - Math.floor(visibleBars / 2));
    timeScale.setVisibleLogicalRange({from, to: from + visibleBars});
    return true;
  }

  const handleChartClick = parameters => {
    if (destroyed) return;
    const selection = resolveMarkerSelection(parameters, markerData?.markerIndex);
    if (!selection) return;
    const result = selectionModel?.selectFromChart(selection);
    if (result?.kind === 'group') {
      setSelectedMarker(result.markerId);
      onEventSelection(result);
    }
  };
  chart.subscribeClick(handleChartClick);

  function assertLive() {
    if (destroyed) throw new Error('The PRISM chart has been destroyed.');
  }

  function setData(series, events = [], {cursorSessionDate = null, visibleBars = 80, fitContent = false} = {}) {
    assertLive();
    const nextPrepared = prepareChartData(series);
    const nextMarkers = buildTradeMarkers(events, nextPrepared);
    const shouldFit = prepared === null || fitContent;
    activeTimeZone = nextPrepared.timeZone || CHART_TIME_ZONE;

    candles.setData(nextPrepared.candleData);
    volume.setData(nextPrepared.volume.map(({barId, ...point}) => point));
    markerPlugin.setMarkers(nextMarkers.markers);
    chart.applyOptions({
      timeScale: {
        timeVisible: series.timeframe === '1m',
        secondsVisible: false,
        tickMarkFormatter: time => formatExchangeTime(time, activeTimeZone),
      },
      localization: {locale: 'ko-KR', timeFormatter: time => formatExchangeTime(time, activeTimeZone)},
    });

    prepared = nextPrepared;
    markerData = nextMarkers;
    selectionModel = createTradeSelectionModel(events, selection => {
      if (destroyed) return;
      const marker = [...(markerData?.markerIndex.values() ?? [])]
        .find(item => item.eventIds.includes(selection.eventId));
      setSelectedMarker(marker?.markerId ?? null);
      onEventSelection(selection);
    });

    let cursorRestored = null;
    if (cursorSessionDate !== null) {
      cursorRestored = restoreCursorSessionDate(chart, prepared, cursorSessionDate, {visibleBars});
    } else if (shouldFit) {
      chart.timeScale().fitContent();
    }
    return {
      timeframe: prepared.timeframe,
      candleCount: prepared.candles.length,
      volumeCount: prepared.volume.length,
      markerCount: markerData.markers.length,
      cursorSessionDate,
      cursorRestored,
      unplacedEvents: markerData.unplaced,
      prepared,
      markerData,
      selectionModel,
    };
  }

  function setTimeframe(series, events = [], options = {}) {
    assertLive();
    const cursorSessionDate = options.cursorSessionDate
      ?? (prepared ? cursorSessionDateAtCenter(chart, prepared.timeZone) : null);
    return setData(series, events, {...options, cursorSessionDate});
  }

  function selectEventFromList(eventId) {
    assertLive();
    const selection = selectionModel?.selectFromList(eventId) ?? false;
    if (selection?.kind === 'event') {
      const marker = [...(markerData?.markerIndex.values() ?? [])]
        .find(item => item.eventIds.includes(selection.eventId));
      if (marker) centerMarker(marker);
    }
    return selection;
  }

  function getSelectionModel() { return selectionModel; }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    chart.unsubscribeClick(handleChartClick);
    markerPlugin.detach?.();
    chart.remove();
  }

  return {
    chart,
    candleSeries: candles,
    volumeSeries: volume,
    setData,
    setTimeframe,
    selectEventFromList,
    getSelectionModel,
    destroy,
    get timeframe() { return prepared?.timeframe ?? null; },
    get selectedEventId() { return selectionModel?.selectedEventId ?? null; },
  };
}
