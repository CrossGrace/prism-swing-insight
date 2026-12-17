import * as LightweightCharts from 'lightweight-charts';
import {
  CHART_TIMEFRAMES, CHART_TIME_ZONE, chartTimeKey, cursorSessionDateAtCenter, formatExchangeDate, formatExchangeTime,
  formatKstDate, formatKstTime, prepareChartData, resolveAutomaticTimeframe, restoreCursorSessionDate,
} from './data.mjs';
import {
  buildTradeEventLabels, buildTradeMarkers, createTradeSelectionModel, layoutTradeEventLabels,
  resolveMarkerSelection,
} from './trades.mjs';

export const CHART_LIBRARY_VERSION = '5.4.0';
export const CHART_ATTRIBUTION = Object.freeze({
  label: 'TradingView Lightweight Charts™',
  href: 'https://www.tradingview.com/',
  notice: 'Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/',
});
export const PAPER_POLICY_MARKER_COLORS = Object.freeze({buy: '#62b5ff', sell: '#ff9b84', mixed: '#d2c8ec'});

export {
  CHART_TIMEFRAMES, CHART_TIME_ZONE, buildTradeEventLabels, buildTradeMarkers, createTradeSelectionModel,
  cursorSessionDateAtCenter, formatExchangeDate, formatExchangeTime, formatKstDate, formatKstTime,
  layoutTradeEventLabels, prepareChartData, resolveAutomaticTimeframe, resolveMarkerSelection, restoreCursorSessionDate,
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
  eventLabelLayer = null,
  chartOptions = {},
  markerColors,
  distinguishSignals = false,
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
  let labelFrame = null;
  let labelResizeObserver = null;

  function clearEventLabelLayer() {
    if (typeof eventLabelLayer?.replaceChildren === 'function') eventLabelLayer.replaceChildren();
  }

  function renderEventLabelLayer() {
    if (!eventLabelLayer) return;
    const document = eventLabelLayer.ownerDocument ?? container.ownerDocument;
    if (!document?.createElement || typeof eventLabelLayer.replaceChildren !== 'function') return;
    const width = Number(eventLabelLayer.clientWidth ?? container.clientWidth);
    const height = Number(eventLabelLayer.clientHeight ?? container.clientHeight);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || !markerData) {
      clearEventLabelLayer();
      return;
    }
    const activeElement = document.activeElement;
    const focusedEventId = eventLabelLayer.contains?.(activeElement)
      ? activeElement?.dataset?.chartEventId ?? null
      : null;

    const timeScale = chart.timeScale();
    const projected = buildTradeEventLabels(markerData).map(label => ({
      ...label,
      anchorX: timeScale.timeToCoordinate?.(label.time),
      anchorY: candles.priceToCoordinate?.(label.priceValue),
    }));
    const labels = layoutTradeEventLabels(projected, {width, height});
    const children = [];
    if (typeof document.createElementNS === 'function') {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'pp-chart-label-connectors');
      svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
      svg.setAttribute('aria-hidden', 'true');
      for (const label of labels) {
        const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        const targetX = Math.max(label.left, Math.min(label.anchorX, label.left + label.width));
        const targetY = Math.max(label.top, Math.min(label.anchorY, label.top + label.height));
        line.setAttribute('x1', String(label.anchorX));
        line.setAttribute('y1', String(label.anchorY));
        line.setAttribute('x2', String(targetX));
        line.setAttribute('y2', String(targetY));
        children.push(line);
        const point = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        point.setAttribute('cx', String(label.anchorX));
        point.setAttribute('cy', String(label.anchorY));
        point.setAttribute('r', '2.5');
        children.push(point);
      }
      svg.append(...children);
      children.splice(0, children.length, svg);
    }

    for (const label of labels) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pp-chart-event';
      button.dataset.chartEventId = label.eventId;
      button.dataset.kind = label.kind;
      button.dataset.side = label.side;
      button.dataset.evidenceState = label.evidenceState;
      button.style.left = `${label.left}px`;
      button.style.top = `${label.top}px`;
      button.setAttribute('aria-label', label.ariaLabel);
      button.setAttribute('aria-pressed', String(selectionModel?.selectedEventId === label.eventId));
      button.title = label.ariaLabel;

      const title = document.createElement('span');
      title.className = 'pp-chart-event-title';
      const glyph = document.createElement('span');
      glyph.className = 'pp-chart-event-glyph';
      glyph.setAttribute('aria-hidden', 'true');
      glyph.textContent = label.glyph;
      const name = document.createElement('strong');
      name.textContent = label.title;
      title.append(glyph, name);

      const meta = document.createElement('span');
      meta.className = 'pp-chart-event-meta';
      const id = document.createElement('span');
      id.className = 'pp-chart-event-id';
      id.textContent = label.reference;
      const evidence = document.createElement('span');
      evidence.className = 'pp-chart-event-evidence';
      evidence.textContent = label.evidence;
      meta.append(id, evidence);
      button.append(title, meta);
      children.push(button);
    }
    eventLabelLayer.replaceChildren(...children);
    if (focusedEventId) {
      children.find(child => child.dataset?.chartEventId === focusedEventId)
        ?.focus?.({preventScroll: true});
    }
  }

  function scheduleEventLabelLayout() {
    if (!eventLabelLayer || destroyed || labelFrame !== null) return;
    const view = eventLabelLayer.ownerDocument?.defaultView;
    const requestFrame = view?.requestAnimationFrame ?? globalThis.requestAnimationFrame;
    if (typeof requestFrame === 'function') {
      labelFrame = requestFrame(() => {
        labelFrame = null;
        renderEventLabelLayer();
      });
    } else {
      labelFrame = setTimeout(() => {
        labelFrame = null;
        renderEventLabelLayer();
      }, 0);
    }
  }

  function handleChartPointerMove(event) {
    if (event.buttons > 0 && !event.target?.closest?.('[data-chart-event-id]')) scheduleEventLabelLayout();
  }

  const labelTimeScale = chart.timeScale();
  labelTimeScale.subscribeVisibleLogicalRangeChange?.(scheduleEventLabelLayout);
  labelTimeScale.subscribeVisibleTimeRangeChange?.(scheduleEventLabelLayout);
  labelTimeScale.subscribeSizeChange?.(scheduleEventLabelLayout);
  chart.subscribeCrosshairMove?.(scheduleEventLabelLayout);
  const ResizeObserverImpl = eventLabelLayer?.ownerDocument?.defaultView?.ResizeObserver ?? globalThis.ResizeObserver;
  if (eventLabelLayer && typeof ResizeObserverImpl === 'function') {
    labelResizeObserver = new ResizeObserverImpl(scheduleEventLabelLayout);
    labelResizeObserver.observe(eventLabelLayer);
  }

  function handleEventLabelClick(event) {
    const button = event.target?.closest?.('[data-chart-event-id]');
    const eventId = button?.dataset?.chartEventId;
    if (!eventId || destroyed) return;
    const selection = selectionModel?.selectFromChart({kind: 'event', eventId});
    if (selection?.kind !== 'event') return;
    event.preventDefault?.();
    const marker = [...(markerData?.markerIndex.values() ?? [])]
      .find(item => item.eventIds.includes(eventId));
    if (marker) centerMarker(marker);
  }
  eventLabelLayer?.addEventListener?.('click', handleEventLabelClick);
  container.addEventListener?.('pointermove', handleChartPointerMove);
  container.addEventListener?.('pointerup', scheduleEventLabelLayout);
  container.addEventListener?.('wheel', scheduleEventLabelLayout, {passive: true});

  function setSelectedMarker(markerId) {
    if (!markerData) return;
    markerPlugin.setMarkers(markerData.markers.map(marker => ({
      ...marker,
      size: marker.id === markerId ? 2 : 1.4,
    })));
    renderEventLabelLayer();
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
    const nextMarkers = buildTradeMarkers(events, nextPrepared, {markerColors, distinguishSignals});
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
    renderEventLabelLayer();

    let cursorRestored = null;
    if (cursorSessionDate !== null) {
      cursorRestored = restoreCursorSessionDate(chart, prepared, cursorSessionDate, {visibleBars});
    } else if (shouldFit) {
      chart.timeScale().fitContent();
    }
    scheduleEventLabelLayout();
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

  function clearSelection() {
    selectionModel?.clearSelection?.();
    renderEventLabelLayer();
  }

  function getSelectionModel() { return selectionModel; }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    chart.unsubscribeClick(handleChartClick);
    labelTimeScale.unsubscribeVisibleLogicalRangeChange?.(scheduleEventLabelLayout);
    labelTimeScale.unsubscribeVisibleTimeRangeChange?.(scheduleEventLabelLayout);
    labelTimeScale.unsubscribeSizeChange?.(scheduleEventLabelLayout);
    chart.unsubscribeCrosshairMove?.(scheduleEventLabelLayout);
    eventLabelLayer?.removeEventListener?.('click', handleEventLabelClick);
    container.removeEventListener?.('pointermove', handleChartPointerMove);
    container.removeEventListener?.('pointerup', scheduleEventLabelLayout);
    container.removeEventListener?.('wheel', scheduleEventLabelLayout);
    labelResizeObserver?.disconnect?.();
    if (labelFrame !== null) {
      const cancelFrame = eventLabelLayer?.ownerDocument?.defaultView?.cancelAnimationFrame ?? globalThis.cancelAnimationFrame;
      if (typeof cancelFrame === 'function') cancelFrame(labelFrame);
      else clearTimeout(labelFrame);
      labelFrame = null;
    }
    clearEventLabelLayer();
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
    clearSelection,
    getSelectionModel,
    destroy,
    get timeframe() { return prepared?.timeframe ?? null; },
    get selectedEventId() { return selectionModel?.selectedEventId ?? null; },
  };
}
