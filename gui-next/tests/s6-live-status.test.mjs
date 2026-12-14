import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {MockQuoteService} from '../quotes/service.mjs';
import {SyntheticQuoteProvider} from '../quotes/synthetic-provider.mjs';
import {SYNTHETIC_QUOTE_LIMITS} from '../quotes/mock-limits.fixture.mjs';
import {mountLiveStatus} from '../screens/live-status/index.mjs';

const symbolA = 'SYNTH-KR-001';
const symbolB = 'SYNTH-KR-002';
const venue = 'SYNTHETIC-KRX';

function provenance(id, evidenceState = 'synthetic') {
  const missing = evidenceState === 'missing';
  return {
    sourceId: missing ? 'unknown' : 's6-fixture', sourceRecordId: missing ? null : `fixture:${id}`,
    origin: evidenceState === 'synthetic' ? 'synthetic_fixture' : 'unknown', evidenceState,
    publishedAt: null, capturedAt: null, availableAt: null, asOf: null, contentHash: null,
  };
}

function quote(symbol, overrides = {}) {
  const id = overrides.id ?? `${symbol}-quote`;
  return {
    symbol, venue, currency: 'KRW', last: '12345', change: '125',
    bids: [{price: '12300', quantity: '7'}], asks: [{price: '12400', quantity: '3'}],
    exchangeAt: '2026-12-14T09:14:00+09:00', receivedAt: '2026-12-14T09:14:00.100+09:00',
    sequence: 1, state: 'synthetic', provenance: provenance(id), ...overrides,
  };
}

function candleSeries(symbol, timeframe = '1d', {evidenceState = 'synthetic'} = {}) {
  const barProvenance = provenance(`${symbol}-${timeframe}-bar`, evidenceState);
  return {
    symbol, venue, timeframe, timeZone: 'Asia/Seoul',
    bars: [{
      barId: `${symbol}-${timeframe}-bar`, symbol, venue, timeframe,
      sessionDate: '2026-12-14', timeZone: 'Asia/Seoul',
      startAt: '2026-12-14T09:00:00+09:00', endAt: '2026-12-14T15:30:00+09:00',
      open: '12300', high: '12500', low: '12200', close: '12345',
      volume: '17', volumeState: 'known', volumeBasis: 'per_bar',
      completeness: 'complete', adjustment: 'raw',
      sourceTime: {raw: '09:00:00', semantics: 'interval_start', sourceTimeZone: 'Asia/Seoul', sourceField: 's6.fixture'},
      provenance: barProvenance,
    }],
    gaps: [], provenance: provenance(`${symbol}-${timeframe}-series`, evidenceState),
  };
}

const symbols = [
  {symbol: symbolA, name: '합성 종목 A', venue, currency: 'KRW'},
  {symbol: symbolB, name: '합성 종목 B', venue, currency: 'KRW'},
];

class FixtureElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.attributes = new Map();
    this.children = [];
    this.listeners = new Map();
    this.parentNode = null;
    this._textContent = '';
    this.value = '';
    this.hidden = false;
    this.className = '';
    this.type = '';
  }

  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  removeAttribute(name) { this.attributes.delete(name); }

  set textContent(value) {
    this.replaceChildren();
    this._textContent = String(value);
  }

  get textContent() { return this._textContent + this.children.map(child => child.textContent).join(''); }

  append(...nodes) {
    for (const child of nodes) {
      child.parentNode = this;
      this.children.push(child);
    }
  }

  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._textContent = '';
    if (nodes.length) this.append(...nodes);
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }

  dispatch(type) {
    const event = {type, target: this, currentTarget: null};
    let cursor = this;
    while (cursor) {
      event.currentTarget = cursor;
      for (const listener of cursor.listeners.get(type) ?? []) listener(event);
      cursor = cursor.parentNode;
    }
  }

  closest(selector) {
    let cursor = this;
    while (cursor) {
      if (cursor.matches(selector)) return cursor;
      cursor = cursor.parentNode;
    }
    return null;
  }

  matches(selector) {
    const idMatch = selector.match(/^#([\w-]+)$/);
    if (idMatch) return this.getAttribute('id') === idMatch[1];
    const attrMatch = selector.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
    if (!attrMatch) return false;
    const value = this.getAttribute(attrMatch[1]);
    return value !== null && (attrMatch[2] === undefined || value === attrMatch[2]);
  }

  querySelectorAll(selector) {
    const found = [];
    const visit = node => {
      for (const child of node.children) {
        if (child.matches(selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

function createRoot() {
  const document = {createElement: tagName => new FixtureElement(tagName, document)};
  return new FixtureElement('div', document);
}

function field(root, name) { return root.querySelector(`[data-live-field="${name}"]`); }
function button(root, selector) {
  const result = root.querySelector(selector);
  assert.ok(result, `expected button ${selector}`);
  return result;
}

function makeQuoteSource(quotes) {
  const listeners = new Map();
  const pending = new Map();
  const calls = [];
  return {
    calls,
    async getQuote(symbol) {
      calls.push(symbol);
      const deferred = pending.get(symbol);
      if (deferred) {
        pending.delete(symbol);
        return deferred.promise;
      }
      return structuredClone(quotes.get(symbol));
    },
    subscribe({symbol: subscribedSymbol, kind}, listener) {
      const key = `${subscribedSymbol}:${kind}`;
      const refs = listeners.get(key) ?? new Set();
      refs.add(listener);
      listeners.set(key, refs);
      return {unsubscribe() { refs.delete(listener); }};
    },
    defer(symbol) {
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      pending.set(symbol, {promise, resolve});
      return resolve;
    },
    publish(symbol, kind = 'quote') {
      for (const listener of listeners.get(`${symbol}:${kind}`) ?? []) {
        listener({symbol, kind, state: 'synthetic'});
      }
    },
    activeSubscriptions() { return [...listeners.values()].reduce((count, refs) => count + refs.size, 0); },
  };
}

function makeChartFactory(record = []) {
  return ({container}) => ({
    setData(series, events, options) { record.push({method: 'setData', series, events, options, container}); },
    setTimeframe(series, events) { record.push({method: 'setTimeframe', series, events, container}); },
    destroy() { record.push({method: 'destroy', container}); },
  });
}

function mountOptions(overrides = {}) {
  const quoteSource = makeQuoteSource(new Map([
    [symbolA, quote(symbolA)], [symbolB, quote(symbolB, {last: '54321'})],
  ]));
  const chartCalls = [];
  return {
    options: {
      symbols,
      quoteSource,
      loadCandles: async ({symbol, timeframe}) => candleSeries(symbol, timeframe),
      createChart: makeChartFactory(chartCalls),
      ...overrides,
    },
    quoteSource,
    chartCalls,
  };
}

async function flushMicrotasks() {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
}

test('S6 mounts synthetic quote, book, and daily chart with explicit zoom and fixed switches', async () => {
  const root = createRoot();
  const selectionChanges = [];
  const setup = mountOptions({onSelectionChange: selection => selectionChanges.push(selection)});
  const mounted = mountLiveStatus(root, setup.options);
  await mounted.ready;

  assert.equal(mounted.selection.symbol, symbolA);
  assert.deepEqual(mounted.selection, {symbol: symbolA, timeframe: '1d', mode: 'auto'});
  assert.equal(field(root, 'synthetic-notice').textContent.includes('실제 시장 자료가 아닙니다'), true);
  assert.equal(field(root, 'last').textContent, '12,345 KRW');
  assert.equal(field(root, 'change').textContent, '+125');
  assert.equal(field(root, 'asks').children[0].textContent, '12,4003');
  assert.equal(setup.chartCalls[0].series.timeframe, '1d');
  assert.equal(setup.chartCalls[0].method, 'setData');

  await mounted.setTimeframe('1m');
  assert.deepEqual(mounted.selection, {symbol: symbolA, timeframe: '1m', mode: 'fixed'});
  assert.equal(setup.chartCalls.at(-1).method, 'setTimeframe');
  await mounted.zoomOut();
  assert.deepEqual(mounted.selection, {symbol: symbolA, timeframe: '1d', mode: 'auto'});
  await mounted.zoomOut();
  assert.deepEqual(mounted.selection, {symbol: symbolA, timeframe: '1w', mode: 'auto'});
  await mounted.zoomIn();
  await mounted.zoomIn();
  assert.deepEqual(mounted.selection, {symbol: symbolA, timeframe: '1m', mode: 'auto'});
  assert.ok(selectionChanges.length >= 5);

  mounted.destroy();
  assert.equal(root.children.length, 0);
  assert.equal(setup.quoteSource.activeSubscriptions(), 0);
});

test('S6 search and symbol selection reset to daily; a late prior-symbol quote cannot replace it', async () => {
  const root = createRoot();
  const selectionChanges = [];
  const setup = mountOptions({onSelectionChange: selection => selectionChanges.push(selection)});
  const mounted = mountLiveStatus(root, setup.options);
  await mounted.ready;

  const search = field(root, 'search');
  search.value = '종목 B';
  search.dispatch('input');
  assert.equal(root.querySelector('[data-symbol="SYNTH-KR-001"]'), null);
  const chooseB = root.querySelector('[data-symbol="SYNTH-KR-002"]');
  assert.ok(chooseB);
  chooseB.dispatch('click');
  await flushMicrotasks();
  assert.equal(mounted.selection.symbol, symbolB);
  assert.equal(mounted.selection.timeframe, '1d');
  assert.equal(field(root, 'last').textContent, '54,321 KRW');
  assert.deepEqual(selectionChanges[0], {symbol: symbolB, timeframe: '1d', mode: 'auto'});

  await mounted.setTimeframe('1m');
  const resolveOld = setup.quoteSource.defer(symbolB);
  const oldRequest = mounted.refresh();
  await mounted.setSymbol(symbolA);
  resolveOld(quote(symbolB, {last: '1'}));
  await oldRequest;
  assert.equal(mounted.selection.symbol, symbolA);
  assert.equal(field(root, 'last').textContent, '12,345 KRW');
  assert.deepEqual(mounted.selection, {symbol: symbolA, timeframe: '1d', mode: 'auto'});
  mounted.destroy();
});

test('S6 separates closed, disconnected, missing, and empty-book synthetic states', async () => {
  const quoteStore = new Map([[symbolA, quote(symbolA)]]);
  const setup = mountOptions({quoteSource: makeQuoteSource(quoteStore)});
  const root = createRoot();
  const mounted = mountLiveStatus(root, setup.options);
  await mounted.ready;

  quoteStore.set(symbolA, quote(symbolA, {
    last: null, change: null, bids: [], asks: [], exchangeAt: null, receivedAt: null,
    sequence: null, state: 'market_closed', provenance: provenance('closed', 'missing'),
  }));
  await mounted.refresh();
  assert.equal(field(root, 'quote-state').getAttribute('data-state'), 'market_closed');
  assert.match(field(root, 'quote-state').textContent, /장 종료/);
  assert.equal(field(root, 'last').textContent, '—');
  assert.equal(field(root, 'bids').textContent, '호가 기록 없음');

  quoteStore.set(symbolA, quote(symbolA, {state: 'disconnected'}));
  await mounted.refresh();
  assert.equal(field(root, 'quote-state').getAttribute('data-state'), 'disconnected');

  quoteStore.set(symbolA, quote(symbolA, {
    last: null, bids: [], asks: [], state: 'missing', provenance: provenance('missing', 'missing'),
  }));
  await mounted.refresh();
  assert.equal(field(root, 'quote-state').getAttribute('data-state'), 'missing');
  mounted.destroy();
});

test('S6 rejects observed/live quotes and candle series instead of showing them as synthetic', async () => {
  const quoteStore = new Map([[symbolA, quote(symbolA, {
    state: 'live', provenance: provenance('live', 'observed'),
  })]]);
  const chartCalls = [];
  const root = createRoot();
  const mounted = mountLiveStatus(root, {
    symbols, quoteSource: makeQuoteSource(quoteStore),
    loadCandles: async ({symbol, timeframe}) => candleSeries(symbol, timeframe, {evidenceState: 'observed'}),
    createChart: makeChartFactory(chartCalls),
  });
  await mounted.ready;
  assert.equal(field(root, 'quote-state').getAttribute('data-state'), 'invalid');
  assert.match(field(root, 'quote-state').textContent, /합성 S4/);
  assert.equal(field(root, 'last').textContent, '—');
  assert.equal(root.querySelector('[data-live-field="chart"]').hidden, true);
  assert.equal(field(root, 'chart-message').textContent.includes('출처'), true);
  assert.equal(chartCalls.length, 0);
  mounted.destroy();
});

test('S6 refreshes through the S4 in-memory synthetic quote service and releases both topics', async () => {
  const base = quote(symbolA, {sequence: 1});
  const provider = new SyntheticQuoteProvider({
    quote: base, feedEvents: [], supportedSymbols: [symbolA],
  });
  const service = new MockQuoteService({provider, limits: SYNTHETIC_QUOTE_LIMITS});
  const root = createRoot();
  const mounted = mountLiveStatus(root, {
    symbols: [symbols[0]], quoteSource: service,
    loadCandles: async () => null,
    createChart: makeChartFactory(),
  });
  await mounted.ready;
  for (let index = 0; index < 12 && !provider.connected; index += 1) await Promise.resolve();
  assert.equal(provider.connected, true);
  assert.equal(provider.subscribeCalls.length, 2);

  await provider.publish({
    feedEventId: 's4-s6-update-2', symbol: symbolA, venue, sequence: 2,
    exchangeAt: '2026-12-14T09:15:00+09:00', receivedAt: '2026-12-14T09:15:00.100+09:00',
    kind: 'quote', state: 'synthetic', provenance: provenance('s4-s6-update-2'),
    snapshot: quote(symbolA, {
      last: '12399', change: '179', sequence: 2,
      exchangeAt: '2026-12-14T09:15:00+09:00', receivedAt: '2026-12-14T09:15:00.100+09:00',
      provenance: provenance('s4-s6-update-2-snapshot'),
    }),
  });
  await flushMicrotasks();
  assert.equal(field(root, 'last').textContent, '12,399 KRW');

  mounted.destroy();
  for (let index = 0; index < 12 && (service.getDiagnostics().subscriptions.length || provider.connected); index += 1) await Promise.resolve();
  assert.deepEqual(service.getDiagnostics().subscriptions, []);
  assert.equal(provider.connected, false);
  await service.close();
});

test('S6 rejects non-synthetic watchlists and invalid initial selection contracts', () => {
  const quoteSource = makeQuoteSource(new Map([[symbolA, quote(symbolA)]]));
  const root = createRoot();
  assert.throws(() => mountLiveStatus(root, {
    symbols: [{symbol: 'AAPL', name: 'Example', venue: 'NASDAQ', currency: 'USD'}], quoteSource,
  }), /synthetic symbol/);
  assert.throws(() => mountLiveStatus(createRoot(), {
    symbols, quoteSource, initialSelection: {symbol: 'SYNTH-KR-999'},
  }), /outside the supplied watchlist/);
});

test('S6 CSS stays inside the mount root and adds no remote asset dependency', async () => {
  const css = await readFile(new URL('../screens/live-status/live-status.css', import.meta.url), 'utf8');
  const selectors = css.split(/\r?\n/).map(line => line.trim())
    .filter(line => line.endsWith('{') && !line.startsWith('@'));
  assert.ok(selectors.length > 20);
  assert.ok(selectors.every(selector => selector.startsWith('[data-prism-live-status]')));
  assert.doesNotMatch(css, /:root|@import|url\s*\(/i);
});
