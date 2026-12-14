import {EXCHANGE_TIME_ZONES, validateQuoteSnapshot} from '../../contracts/contract.mjs';
import {
  CHART_ATTRIBUTION, CHART_TIME_ZONE, createPrismChart,
} from '../../chart/index.mjs';
import {createLiveStatusZoomState} from './timeframe.mjs';

const TIMEFRAME_LABELS = Object.freeze({'1m': '1분', '1d': '일', '1w': '주'});
const QUOTE_KIND_LABELS = new Set(['quote', 'status']);
let mountSequence = 0;

function assertInputs(root, options) {
  if (!root || typeof root.replaceChildren !== 'function' || !root.ownerDocument) {
    throw new TypeError('mountLiveStatus requires a DOM root element.');
  }
  if (!Array.isArray(options?.symbols) || options.symbols.length === 0) {
    throw new TypeError('A non-empty synthetic watchlist is required.');
  }
  const seen = new Set();
  for (const item of options.symbols) {
    if (!item || typeof item.symbol !== 'string' || !item.symbol.trim()
      || typeof item.name !== 'string' || !item.name.trim()
      || typeof item.venue !== 'string' || !item.venue.startsWith('SYNTHETIC-')
      || !item.symbol.startsWith('SYNTH-')
      || !['KRW', 'USD', 'UNKNOWN'].includes(item.currency)) {
      throw new TypeError('Each watchlist item must be a synthetic symbol with name, synthetic venue, and currency.');
    }
    if (seen.has(item.symbol)) throw new TypeError('Watchlist symbols must be unique.');
    seen.add(item.symbol);
  }
  if (typeof options.quoteSource?.getQuote !== 'function'
    || typeof options.quoteSource?.subscribe !== 'function') {
    throw new TypeError('quoteSource must implement getQuote(symbol) and subscribe(topic, listener).');
  }
  if (options.loadCandles !== undefined && typeof options.loadCandles !== 'function') {
    throw new TypeError('loadCandles must be a function when provided.');
  }
  if (options.createChart !== undefined && typeof options.createChart !== 'function') {
    throw new TypeError('createChart must be a function when provided.');
  }
  if (options.onSelectionChange !== undefined && typeof options.onSelectionChange !== 'function') {
    throw new TypeError('onSelectionChange must be a function when provided.');
  }
}

function appendText(document, parent, tag, text, attributes = {}) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  element.textContent = text;
  parent.append(element);
  return element;
}

function makeButton(document, parent, label, attributes = {}) {
  const button = appendText(document, parent, 'button', label, {type: 'button', ...attributes});
  return button;
}

function buildScreen(root) {
  const document = root.ownerDocument;
  const instanceId = ++mountSequence;
  const screen = document.createElement('section');
  screen.className = 'prism-live-status';
  screen.setAttribute('aria-labelledby', `live-status-title-${instanceId}`);

  const header = document.createElement('header');
  header.className = 'prism-live-status__header';
  const title = appendText(document, header, 'h1', '실전투자현황', {id: `live-status-title-${instanceId}`});
  title.className = 'prism-live-status__title';
  appendText(document, header, 'p', '정적 합성 시세 fixture · 실제 시장 자료가 아닙니다 · 실시간 연결 없음', {
    'data-live-field': 'synthetic-notice',
    class: 'prism-live-status__synthetic-notice',
  });
  screen.append(header);

  const searchSection = document.createElement('section');
  searchSection.className = 'prism-live-status__search';
  const searchId = `live-status-search-${instanceId}`;
  appendText(document, searchSection, 'label', '종목 검색', {for: searchId});
  const search = document.createElement('input');
  search.id = searchId;
  search.type = 'search';
  search.autocomplete = 'off';
  search.setAttribute('aria-label', '종목명 또는 종목코드 검색');
  search.setAttribute('data-live-field', 'search');
  searchSection.append(search);
  const watchlist = document.createElement('div');
  watchlist.className = 'prism-live-status__watchlist';
  watchlist.setAttribute('role', 'group');
  watchlist.setAttribute('aria-label', '관심종목');
  watchlist.setAttribute('data-live-field', 'watchlist');
  searchSection.append(watchlist);
  screen.append(searchSection);

  const workspace = document.createElement('div');
  workspace.className = 'prism-live-status__workspace';

  const chartPanel = document.createElement('section');
  chartPanel.className = 'prism-live-status__chart-panel';
  chartPanel.setAttribute('aria-label', '합성 캔들 차트');
  const chartHeading = document.createElement('div');
  chartHeading.className = 'prism-live-status__panel-heading';
  appendText(document, chartHeading, 'h2', '가격 차트');
  appendText(document, chartHeading, 'p', '캔들·거래량은 합성 S4 fixture가 전달될 때만 표시합니다.', {
    class: 'prism-live-status__chart-source-note',
  });
  chartPanel.append(chartHeading);

  const chartControls = document.createElement('div');
  chartControls.className = 'prism-live-status__chart-controls';
  chartControls.setAttribute('role', 'group');
  chartControls.setAttribute('aria-label', '차트 해상도');
  makeButton(document, chartControls, '자동', {'data-mode': 'auto', 'aria-pressed': 'true'});
  for (const timeframe of ['1m', '1d', '1w']) {
    makeButton(document, chartControls, TIMEFRAME_LABELS[timeframe], {
      'data-timeframe': timeframe,
      'aria-pressed': timeframe === '1d' ? 'true' : 'false',
      'aria-label': `${TIMEFRAME_LABELS[timeframe]}봉으로 고정`,
    });
  }
  makeButton(document, chartControls, '확대', {'data-zoom': 'in', 'aria-label': '차트 해상도 확대'});
  makeButton(document, chartControls, '축소', {'data-zoom': 'out', 'aria-label': '차트 해상도 축소'});
  chartPanel.append(chartControls);

  const chartMessage = appendText(document, chartPanel, 'p', '합성 봉 자료를 기다리고 있습니다.', {
    'data-live-field': 'chart-message',
    class: 'prism-live-status__chart-message',
    'aria-live': 'polite',
  });
  const chartContainer = document.createElement('div');
  chartContainer.className = 'prism-live-status__chart';
  chartContainer.setAttribute('data-live-field', 'chart');
  chartContainer.setAttribute('aria-label', '가격 캔들 및 거래량');
  chartContainer.hidden = true;
  chartPanel.append(chartContainer);
  appendText(document, chartPanel, 'p', CHART_ATTRIBUTION.label, {
    class: 'prism-live-status__attribution',
  });
  workspace.append(chartPanel);

  const quotePanel = document.createElement('section');
  quotePanel.className = 'prism-live-status__quote-panel';
  quotePanel.setAttribute('aria-label', '현재가와 호가');
  const quoteHeading = document.createElement('div');
  quoteHeading.className = 'prism-live-status__panel-heading';
  appendText(document, quoteHeading, 'h2', '현재 시세');
  makeButton(document, quoteHeading, '새로고침', {'data-action': 'refresh'});
  quotePanel.append(quoteHeading);
  const quoteState = appendText(document, quotePanel, 'p', '합성 시세 연결 중', {
    'data-live-field': 'quote-state',
    class: 'prism-live-status__quote-state',
    'aria-live': 'polite',
  });
  const quoteGrid = document.createElement('dl');
  quoteGrid.className = 'prism-live-status__quote-grid';
  appendText(document, quoteGrid, 'dt', '현재가 · 합성', {'data-live-field': 'last-label'});
  appendText(document, quoteGrid, 'dd', '—', {'data-live-field': 'last'});
  appendText(document, quoteGrid, 'dt', '등락');
  appendText(document, quoteGrid, 'dd', '—', {'data-live-field': 'change'});
  appendText(document, quoteGrid, 'dt', '거래 시각');
  appendText(document, quoteGrid, 'dd', '—', {'data-live-field': 'exchange-at'});
  appendText(document, quoteGrid, 'dt', '수신 시각');
  appendText(document, quoteGrid, 'dd', '—', {'data-live-field': 'received-at'});
  quotePanel.append(quoteGrid);

  const book = document.createElement('div');
  book.className = 'prism-live-status__book';
  for (const side of ['asks', 'bids']) {
    const sidePanel = document.createElement('section');
    sidePanel.className = `prism-live-status__book-side prism-live-status__book-side--${side}`;
    appendText(document, sidePanel, 'h3', side === 'asks' ? '매도 호가' : '매수 호가');
    const list = document.createElement('ol');
    list.setAttribute('data-live-field', side);
    list.setAttribute('aria-label', side === 'asks' ? '매도 호가 목록' : '매수 호가 목록');
    sidePanel.append(list);
    book.append(sidePanel);
  }
  quotePanel.append(book);
  workspace.append(quotePanel);
  screen.append(workspace);

  root.setAttribute('data-prism-live-status', '');
  root.replaceChildren(screen);
  return {screen, search, watchlist, chartContainer, chartMessage, quoteState};
}

function formatDecimal(value, {signed = false} = {}) {
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value)) return '—';
  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const [whole, fraction] = unsigned.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const sign = negative ? '−' : signed && /[1-9]/.test(unsigned) ? '+' : '';
  return sign + grouped + (fraction === undefined ? '' : `.${fraction}`);
}

function formatTimestamp(value, venue) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return '기록 없음';
  return new Intl.DateTimeFormat('ko-KR', {
    timeZone: EXCHANGE_TIME_ZONES[venue] ?? CHART_TIME_ZONE,
    month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short',
  }).format(new Date(value));
}

function quoteState(quote) {
  if (!quote) return {key: 'missing', label: '시세 자료 없음'};
  if (quote.state === 'market_closed') return {key: 'market_closed', label: '장 종료 · 합성 fixture 상태'};
  if (quote.state === 'disconnected') return {key: 'disconnected', label: '연결 끊김 · 마지막 합성 값 보존'};
  if (quote.state === 'stale' || quote.state === 'delayed') return {key: quote.state, label: '시세 지연 · 합성 자료'};
  if (quote.state === 'missing') return {key: 'missing', label: '시세 자료 없음'};
  if (quote.last === null) return {key: 'no-trade', label: '거래 자료 없음 · 현재가 미수신'};
  return {key: 'synthetic', label: '합성 시세 · 실제 시장 자료 아님'};
}

function isSyntheticQuote(quote) {
  return ['synthetic', 'stale', 'disconnected', 'market_closed', 'missing'].includes(quote?.state)
    && ['synthetic', 'missing'].includes(quote?.provenance?.evidenceState);
}

function isSyntheticSeries(series) {
  return series?.provenance?.evidenceState === 'synthetic'
    && Array.isArray(series.bars)
    && series.bars.every(bar => bar?.provenance?.evidenceState === 'synthetic');
}

function field(root, name) {
  return root.querySelector(`[data-live-field="${name}"]`);
}

function renderBook(root, name, levels) {
  const list = field(root, name);
  if (!list) return;
  const document = root.ownerDocument;
  list.replaceChildren();
  if (!Array.isArray(levels) || levels.length === 0) {
    appendText(document, list, 'li', '호가 기록 없음', {'data-empty': 'true'});
    return;
  }
  for (const level of levels.slice(0, 5)) {
    const row = document.createElement('li');
    appendText(document, row, 'span', formatDecimal(level.price));
    appendText(document, row, 'span', formatDecimal(level.quantity));
    list.append(row);
  }
}

function renderQuote(root, quote) {
  const state = quoteState(quote);
  const lastLabel = field(root, 'last-label');
  const stateElement = field(root, 'quote-state');
  stateElement.textContent = state.label;
  stateElement.setAttribute('data-state', state.key);
  lastLabel.textContent = ['market_closed', 'disconnected', 'stale', 'delayed'].includes(state.key)
    ? '마지막 값 · 합성' : '현재가 · 합성';
  field(root, 'last').textContent = quote?.last === null || quote?.last === undefined
    ? '—' : `${formatDecimal(quote.last)} ${quote.currency}`;
  const changeElement = field(root, 'change');
  changeElement.textContent = quote?.change === null || quote?.change === undefined
    ? '—' : formatDecimal(quote.change, {signed: true});
  const unsignedChange = typeof quote?.change === 'string' ? quote.change.replace(/^-/, '') : '';
  changeElement.setAttribute('data-direction', !/[1-9]/.test(unsignedChange)
    ? 'flat' : quote.change.startsWith('-') ? 'down' : 'up');
  field(root, 'exchange-at').textContent = formatTimestamp(quote?.exchangeAt, quote?.venue);
  field(root, 'received-at').textContent = formatTimestamp(quote?.receivedAt, quote?.venue);
  renderBook(root, 'asks', quote?.asks);
  renderBook(root, 'bids', quote?.bids);
}

function renderWatchlist(root, symbols, activeSymbol, query = '') {
  const list = field(root, 'watchlist');
  const document = root.ownerDocument;
  const normalizedQuery = query.trim().toLocaleLowerCase();
  list.replaceChildren();
  const visible = symbols.filter(item => !normalizedQuery
    || item.name.toLocaleLowerCase().includes(normalizedQuery)
    || item.symbol.toLocaleLowerCase().includes(normalizedQuery));
  if (visible.length === 0) {
    appendText(document, list, 'p', '검색 결과가 없습니다.', {'data-empty': 'true'});
    return;
  }
  for (const item of visible) {
    const button = makeButton(document, list, '', {
      'data-symbol': item.symbol,
      'aria-pressed': String(item.symbol === activeSymbol),
    });
    button.className = 'prism-live-status__watchlist-item';
    appendText(document, button, 'strong', item.name);
    appendText(document, button, 'span', item.symbol);
  }
}

function readInitialSelection(options) {
  const initial = options.initialSelection ?? {};
  const symbols = new Set(options.symbols.map(item => item.symbol));
  const symbol = initial.symbol ?? options.symbols[0].symbol;
  if (!symbols.has(symbol)) throw new RangeError('initialSelection.symbol is outside the supplied watchlist.');
  const timeframe = initial.timeframe ?? '1d';
  const mode = initial.mode ?? 'auto';
  if (!['1m', '1d', '1w'].includes(timeframe)) throw new RangeError('initialSelection.timeframe must be 1m, 1d, or 1w.');
  if (!['auto', 'fixed'].includes(mode)) throw new RangeError('initialSelection.mode must be auto or fixed.');
  return {symbol, timeframe, mode};
}

/** Mount the read-only, synthetic-only live-status screen into an isolated root. */
export function mountLiveStatus(root, options = {}) {
  assertInputs(root, options);
  const selection = readInitialSelection(options);
  const {screen, search, watchlist, chartContainer, chartMessage} = buildScreen(root);
  const quoteSource = options.quoteSource;
  const loadCandles = options.loadCandles;
  const createChart = options.createChart ?? createPrismChart;
  const onSelectionChange = options.onSelectionChange ?? (() => {});
  const zoom = createLiveStatusZoomState(selection);
  const bySymbol = new Map(options.symbols.map(item => [item.symbol, item]));
  let activeSymbol = selection.symbol;
  let chart = null;
  let activeSeriesSymbol = null;
  let activeSeriesTimeframe = null;
  let quoteSubscriptions = [];
  let quoteGeneration = 0;
  let quoteRequest = 0;
  let candleRequest = 0;
  let candleAbortController = null;
  let destroyed = false;
  let searchQuery = '';

  function currentSelection() {
    return Object.freeze({symbol: activeSymbol, ...zoom.selection});
  }

  function publishSelection() {
    onSelectionChange(currentSelection());
  }

  function renderControls() {
    const selected = currentSelection();
    for (const button of screen.querySelectorAll('[data-timeframe]')) {
      const active = button.getAttribute('data-timeframe') === selected.timeframe;
      button.setAttribute('aria-pressed', String(active && selected.mode === 'fixed'));
    }
    const auto = screen.querySelector('[data-mode="auto"]');
    auto.setAttribute('aria-pressed', String(selected.mode === 'auto'));
    auto.textContent = selected.mode === 'auto' ? `자동 · ${TIMEFRAME_LABELS[selected.timeframe]}봉` : '자동';
    renderWatchlist(screen, options.symbols, activeSymbol, searchQuery);
  }

  async function unsubscribeQuotes() {
    const previous = quoteSubscriptions;
    quoteSubscriptions = [];
    await Promise.allSettled(previous.map(subscription => subscription?.unsubscribe?.()));
  }

  async function refreshQuote(symbol, generation = quoteGeneration) {
    const requestId = ++quoteRequest;
    try {
      const quote = await quoteSource.getQuote(symbol);
      if (destroyed || generation !== quoteGeneration || symbol !== activeSymbol || requestId !== quoteRequest) return null;
      const checked = validateQuoteSnapshot(quote, symbol);
      const selected = bySymbol.get(symbol);
      const missingSnapshot = quote?.state === 'missing' && quote?.last === null
        && quote?.venue === 'UNKNOWN' && quote?.currency === 'UNKNOWN';
      const matchesSelectedInstrument = quote?.venue === selected.venue && quote?.currency === selected.currency;
      if (!checked.valid || !isSyntheticQuote(quote) || (!matchesSelectedInstrument && !missingSnapshot)) {
        renderQuote(screen, null);
        const stateElement = field(screen, 'quote-state');
        stateElement.textContent = '합성 S4 시세 자료가 아니거나 형식 확인에 실패했습니다.';
        stateElement.setAttribute('data-state', 'invalid');
        return null;
      }
      renderQuote(screen, quote);
      return quote;
    } catch {
      if (!destroyed && generation === quoteGeneration && symbol === activeSymbol) {
        const stateElement = field(screen, 'quote-state');
        stateElement.textContent = '합성 시세 연결을 확인할 수 없습니다.';
        stateElement.setAttribute('data-state', 'disconnected');
      }
      return null;
    }
  }

  async function loadCurrentCandles({preserveSession = true} = {}) {
    const requestId = ++candleRequest;
    const symbol = activeSymbol;
    const timeframe = zoom.timeframe;
    candleAbortController?.abort();
    candleAbortController = typeof AbortController === 'function' ? new AbortController() : null;
    const signal = candleAbortController?.signal;
    const message = chartMessage;
    chartContainer.hidden = true;
    message.hidden = false;
    if (!loadCandles) {
      message.textContent = 'S4 봉 fixture 제공 대기 · 봉이나 거래량을 만들지 않았습니다.';
      return null;
    }
    message.textContent = `${TIMEFRAME_LABELS[timeframe]}봉 합성 fixture를 불러오는 중입니다.`;
    let series;
    try {
      series = await loadCandles({symbol, timeframe, signal});
    } catch {
      if (destroyed || requestId !== candleRequest) return null;
      clearChart();
      message.textContent = '합성 봉 fixture를 읽지 못했습니다.';
      return null;
    }
    if (destroyed || requestId !== candleRequest || signal?.aborted) return null;
    if (series === null || series === undefined) {
      clearChart();
      message.textContent = '이 종목과 해상도에 사용할 합성 봉 자료가 없습니다.';
      return null;
    }
    if (series.symbol !== symbol || series.venue !== bySymbol.get(symbol).venue
      || series.timeframe !== timeframe || !isSyntheticSeries(series)) {
      clearChart();
      message.textContent = '합성 S4 봉 fixture의 종목·해상도·출처가 요청과 일치하지 않습니다.';
      return null;
    }
    try {
      if (!chart) chart = createChart({container: chartContainer});
      if (activeSeriesSymbol !== symbol) {
        chart.setData(series, [], {fitContent: true});
      } else if (activeSeriesTimeframe !== timeframe && preserveSession) {
        chart.setTimeframe(series, []);
      } else {
        chart.setData(series, [], {fitContent: true});
      }
      activeSeriesSymbol = symbol;
      activeSeriesTimeframe = timeframe;
      chartContainer.hidden = false;
      message.hidden = true;
      return series;
    } catch {
      clearChart();
      message.textContent = '합성 봉 fixture가 차트 계약을 통과하지 못했습니다.';
      return null;
    }
  }

  function clearChart() {
    chart?.destroy?.();
    chart = null;
    activeSeriesSymbol = null;
    activeSeriesTimeframe = null;
    chartContainer.replaceChildren();
    chartContainer.hidden = true;
  }

  async function activateSymbol(symbol, {resetResolution = true, force = false} = {}) {
    if (!bySymbol.has(symbol)) throw new RangeError('The selected symbol is outside the supplied watchlist.');
    if (destroyed) return null;
    const changed = symbol !== activeSymbol;
    if (!changed && !force) return currentSelection();
    if (changed || force) {
      quoteGeneration += 1;
      quoteRequest += 1;
      activeSymbol = symbol;
      if (resetResolution) zoom.resetAuto();
      renderControls();
      if (changed) publishSelection();
      renderQuote(screen, null);
      void unsubscribeQuotes();
      const generation = quoteGeneration;
      const listener = event => {
        if (event?.symbol === symbol && QUOTE_KIND_LABELS.has(event?.kind)) void refreshQuote(symbol, generation);
      };
      const subscriptions = [];
      for (const kind of ['quote', 'status']) {
        try {
          const subscription = await quoteSource.subscribe({symbol, kind}, listener);
          if (generation !== quoteGeneration || destroyed) {
            await subscription?.unsubscribe?.();
          } else if (subscription && typeof subscription.unsubscribe === 'function') {
            subscriptions.push(subscription);
          }
        } catch {
          const stateElement = field(screen, 'quote-state');
          stateElement.textContent = '합성 시세 구독을 시작하지 못했습니다.';
          stateElement.setAttribute('data-state', 'disconnected');
        }
      }
      if (generation === quoteGeneration && !destroyed) quoteSubscriptions = subscriptions;
      const quoteTask = refreshQuote(symbol, generation);
      const candleTask = loadCurrentCandles({preserveSession: false});
      await Promise.all([quoteTask, candleTask]);
      return currentSelection();
    }
    return currentSelection();
  }

  function setFixedTimeframe(timeframe) {
    const next = zoom.setFixed(timeframe);
    if (!next) return Promise.resolve(null);
    renderControls();
    publishSelection();
    return loadCurrentCandles({preserveSession: true});
  }

  function setAuto() {
    const next = zoom.setAuto();
    if (!next) return Promise.resolve(null);
    renderControls();
    publishSelection();
    return Promise.resolve(next);
  }

  function stepZoom(direction) {
    const next = direction === 'in' ? zoom.zoomIn() : zoom.zoomOut();
    if (!next) return Promise.resolve(null);
    renderControls();
    publishSelection();
    return loadCurrentCandles({preserveSession: true});
  }

  function handleSearch() {
    searchQuery = search.value ?? '';
    renderWatchlist(screen, options.symbols, activeSymbol, searchQuery);
  }

  function handleWatchlistClick(event) {
    const button = event.target?.closest?.('[data-symbol]') ?? event.target;
    const symbol = button?.getAttribute?.('data-symbol');
    if (symbol) void activateSymbol(symbol);
  }

  function handleTimeframeClick(event) {
    const button = event.target?.closest?.('[data-timeframe]') ?? event.target;
    const timeframe = button?.getAttribute?.('data-timeframe');
    if (timeframe) void setFixedTimeframe(timeframe);
  }

  function handleZoomClick(event) {
    const button = event.target?.closest?.('[data-zoom]') ?? event.target;
    const direction = button?.getAttribute?.('data-zoom');
    if (direction === 'in' || direction === 'out') void stepZoom(direction);
  }

  function handleModeClick() { void setAuto(); }
  function handleRefreshClick() { void refreshQuote(activeSymbol); }

  search.addEventListener('input', handleSearch);
  watchlist.addEventListener('click', handleWatchlistClick);
  screen.querySelector('[data-mode="auto"]').addEventListener('click', handleModeClick);
  for (const button of screen.querySelectorAll('[data-timeframe]')) button.addEventListener('click', handleTimeframeClick);
  for (const button of screen.querySelectorAll('[data-zoom]')) button.addEventListener('click', handleZoomClick);
  screen.querySelector('[data-action="refresh"]').addEventListener('click', handleRefreshClick);

  const ready = activateSymbol(activeSymbol, {resetResolution: false, force: true});

  return {
    ready,
    get selection() { return currentSelection(); },
    get chart() { return chart; },
    setSymbol(symbol) { return activateSymbol(symbol); },
    setTimeframe(timeframe) { return setFixedTimeframe(timeframe); },
    setAuto,
    zoomIn() { return stepZoom('in'); },
    zoomOut() { return stepZoom('out'); },
    refresh() { return refreshQuote(activeSymbol); },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      quoteGeneration += 1;
      quoteRequest += 1;
      candleRequest += 1;
      candleAbortController?.abort();
      search.removeEventListener('input', handleSearch);
      watchlist.removeEventListener('click', handleWatchlistClick);
      screen.querySelector('[data-mode="auto"]')?.removeEventListener('click', handleModeClick);
      for (const button of screen.querySelectorAll('[data-timeframe]')) button.removeEventListener('click', handleTimeframeClick);
      for (const button of screen.querySelectorAll('[data-zoom]')) button.removeEventListener('click', handleZoomClick);
      screen.querySelector('[data-action="refresh"]')?.removeEventListener('click', handleRefreshClick);
      void unsubscribeQuotes();
      clearChart();
      root.removeAttribute('data-prism-live-status');
      root.replaceChildren();
    },
  };
}
