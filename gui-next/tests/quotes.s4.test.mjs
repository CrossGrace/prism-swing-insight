import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startQuoteHttpServer} from '../quotes/http-server.mjs';
import {MockQuoteService, QuoteServiceError, reconnectDelayMs} from '../quotes/service.mjs';
import {SyntheticQuoteProvider} from '../quotes/synthetic-provider.mjs';
import {SYNTHETIC_QUOTE_LIMITS} from '../quotes/mock-limits.fixture.mjs';
import {validateFeedEvents, validateQuoteSnapshot} from '../contracts/contract.mjs';
import {FIXTURE_CASES, V1_FIXTURE} from './fixtures/synthetic-review.mjs';

const S4_LIMIT_FIXTURE = SYNTHETIC_QUOTE_LIMITS;

const clone = value => structuredClone(value);
const symbol = V1_FIXTURE.symbol;
const provenance = V1_FIXTURE.quote.provenance;

function makeQuote(sequence, last, second = 0) {
  return {
    ...clone(V1_FIXTURE.quote), last, sequence,
    exchangeAt: `2026-12-14T09:14:${String(second).padStart(2, '0')}+09:00`,
    receivedAt: `2026-12-14T09:14:${String(second).padStart(2, '0')}.100+09:00`,
  };
}

function makeEvent({id, sequence, kind = 'quote', state = 'synthetic', snapshot = null, correctionOf = null}) {
  return {
    feedEventId: id, symbol, venue: V1_FIXTURE.venue, sequence,
    exchangeAt: '2026-12-14T09:14:00+09:00', receivedAt: '2026-12-14T09:14:00.200+09:00',
    kind, state, provenance,
    ...(snapshot ? {snapshot} : {}),
    ...(correctionOf ? {correctionOf} : {}),
  };
}

function makeService({provider = new SyntheticQuoteProvider(), limits = S4_LIMIT_FIXTURE, now, schedule, cancel, random} = {}) {
  return new MockQuoteService({provider, limits: clone(limits), now, schedule, cancel, random});
}

function schedulerFixture() {
  const scheduled = [];
  return {
    scheduled,
    schedule(callback, delayMs) {
      const item = {callback, delayMs, cancelled: false};
      scheduled.push(item);
      return item;
    },
    cancel(item) { item.cancelled = true; },
    async runNext() {
      const item = scheduled.find(candidate => !candidate.cancelled);
      assert.ok(item, 'expected a pending retry');
      item.cancelled = true;
      item.callback();
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve));
}

test('S4 shares one provider connection and reference-counts symbol/data subscriptions', async () => {
  const provider = new SyntheticQuoteProvider();
  const service = makeService({provider});
  const listener = () => {};
  const first = service.subscribe({symbol, kind: 'quote'}, listener);
  const second = service.subscribe({symbol, kind: 'quote'}, listener);
  await flush();

  assert.equal(provider.connectCalls, 1);
  assert.equal(provider.subscribeCalls.length, 1);
  assert.deepEqual(service.getDiagnostics().subscriptions, [{symbol, kind: 'quote', refs: 2}]);

  await first.unsubscribe();
  assert.equal(provider.unsubscribeCalls.length, 0);
  await second.unsubscribe();
  assert.equal(provider.unsubscribeCalls.length, 1);
  assert.equal(provider.connected, false);
  assert.equal(service.getDiagnostics().connectionState, 'idle');
});

test('S4 counts distinct data subscriptions and rejects excess before provider dispatch', async () => {
  const provider = new SyntheticQuoteProvider();
  const service = makeService({provider, limits: {...S4_LIMIT_FIXTURE, maxActiveSubscriptions: 1}});
  const quote = service.subscribe({symbol, kind: 'quote'});
  const duplicate = service.subscribe({symbol, kind: 'quote'});
  assert.throws(() => service.subscribe({symbol, kind: 'trade'}), error => error.code === 'SUBSCRIPTION_LIMIT_REACHED');
  assert.equal(service.getDiagnostics().subscriptions[0].refs, 2);
  assert.equal(provider.subscribeCalls.length, 0);
  await flush();
  assert.equal(provider.subscribeCalls.length, 1);
  await quote.unsubscribe();
  await duplicate.unsubscribe();
});

test('S4 caches the synthetic quote and preserves its last value as disconnected after feed loss', async () => {
  const provider = new SyntheticQuoteProvider();
  const service = makeService({provider});
  const initial = await service.getQuote(symbol);
  assert.equal(validateQuoteSnapshot(initial, symbol).valid, true);
  assert.equal(initial.last, V1_FIXTURE.quote.last);
  assert.equal(provider.restCalls.length, 1);

  const subscription = service.subscribe({symbol, kind: 'quote'});
  await flush();
  await provider.disconnect();
  const disconnected = await service.getQuote(symbol);
  assert.equal(disconnected.last, initial.last);
  assert.equal(disconnected.state, 'disconnected');
  assert.equal(service.getDiagnostics().connectionState, 'retrying');
  await subscription.unsubscribe();
});

test('F19 retains feed arrival order and flags repeated and regressed sequences', async () => {
  const provider = new SyntheticQuoteProvider();
  const service = makeService({provider});
  const subscription = service.subscribe({symbol, kind: 'quote'});
  await flush();
  for (const event of FIXTURE_CASES.F19.feedEvents) await provider.publish(event);

  const events = service.getFeedEvents(symbol);
  const validation = validateFeedEvents(events);
  assert.equal(events.length, 4);
  assert.deepEqual(events.map(event => event.sourceFeedEventId), ['feed-11', 'feed-10-late', 'feed-12-a', 'feed-12-b']);
  assert.equal(validation.valid, true);
  assert.ok(validation.warnings.some(issue => issue.code === 'FEED_OUT_OF_ORDER'));
  assert.ok(validation.warnings.some(issue => issue.code === 'FEED_DUPLICATE_SEQUENCE'));
  assert.equal(events[1].integrity.outOfOrder, true);
  assert.equal(events[3].integrity.duplicateSequence, true);
  await subscription.unsubscribe();
});

test('S4 gap recovery uses a bounded mock REST response and keeps the newer stream quote', async () => {
  const provider = new SyntheticQuoteProvider();
  const service = makeService({provider});
  await service.getQuote(symbol);
  provider.restResponses.push({quote: clone(V1_FIXTURE.quote), feedEvents: [
    makeEvent({id: 'rest-13', sequence: 13}), makeEvent({id: 'rest-14', sequence: 14}),
  ]});
  const subscription = service.subscribe({symbol, kind: 'quote'});
  await flush();
  await provider.publish(makeEvent({id: 'stream-15', sequence: 15, snapshot: makeQuote(15, '100015', 3)}));

  assert.deepEqual(provider.restCalls.at(-1), {
    symbol, from: null, to: null, afterSequence: 12, throughSequence: 14, limit: 2,
  });
  assert.deepEqual(service.getDiagnostics().gaps[0], {
    symbol, fromSequence: 13, toSequence: 14, requestedThroughSequence: 14,
    state: 'recovered', recoveredSequences: [13, 14], missingSequences: [],
  });
  const current = await service.getQuote(symbol);
  assert.equal(current.sequence, 15);
  assert.equal(current.last, '100015');
  await subscription.unsubscribe();
});

test('S4 accepts an explicit correction only for the current cached source event', async () => {
  const provider = new SyntheticQuoteProvider();
  const service = makeService({provider});
  await service.getQuote(symbol);
  const subscription = service.subscribe({symbol, kind: 'quote'});
  await flush();
  await provider.publish(makeEvent({id: 'quote-13', sequence: 13, snapshot: makeQuote(13, '100013', 3)}));
  await provider.publish(makeEvent({id: 'correction-13', sequence: 13,
    correctionOf: 'quote-13', snapshot: makeQuote(13, '100012', 3)}));
  assert.equal((await service.getQuote(symbol)).last, '100012');

  await provider.publish(makeEvent({id: 'correction-12', sequence: 12,
    correctionOf: 'quote-12', snapshot: makeQuote(12, '1', 2)}));
  assert.equal((await service.getQuote(symbol)).last, '100012');
  assert.equal(service.getFeedEvents(symbol).length, 3);
  await subscription.unsubscribe();
});

test('F20 and F22 keep stale and market-closed quote states explicit; missing stays null', async () => {
  const staleService = makeService({provider: new SyntheticQuoteProvider({quote: FIXTURE_CASES.F20.quote})});
  const stale = await staleService.getQuote(symbol);
  assert.equal(validateQuoteSnapshot(stale, symbol).valid, true);
  assert.equal(stale.state, 'stale');
  assert.equal(stale.last, FIXTURE_CASES.F20.quote.last);

  const closedService = makeService({provider: new SyntheticQuoteProvider({quote: FIXTURE_CASES.F22.quote})});
  const closed = await closedService.getQuote(symbol);
  assert.equal(validateQuoteSnapshot(closed, symbol).valid, true);
  assert.equal(closed.state, 'market_closed');
  assert.equal(closed.last, null);
  const closedSubscription = closedService.subscribe({symbol, kind: 'quote'});
  await flush();
  await closedService.provider.disconnect();
  const closedWhileOffline = await closedService.getQuote(symbol);
  assert.equal(closedWhileOffline.state, 'market_closed');
  assert.equal(closedWhileOffline.feedConnectionState, 'retrying');
  await closedSubscription.unsubscribe();

  const noQuoteProvider = new SyntheticQuoteProvider({quote: null, supportedSymbols: [symbol], feedEvents: []});
  const missing = await makeService({provider: noQuoteProvider}).getQuote(symbol);
  assert.equal(validateQuoteSnapshot(missing, symbol).valid, true);
  assert.equal(missing.state, 'missing');
  assert.equal(missing.last, null);
  assert.equal(missing.provenance.evidenceState, 'missing');
});

test('F21 rejects oversized ranges, row counts, and REST bursts before provider dispatch', async () => {
  let now = 1_000;
  const provider = new SyntheticQuoteProvider();
  const service = makeService({provider, now: () => now});
  await assert.rejects(service.requery({symbol, from: '2025-01-01', to: '2025-01-12', limit: 1}),
    error => error instanceof QuoteServiceError && error.code === 'RANGE_TOO_LARGE');
  await assert.rejects(service.requery({symbol, limit: S4_LIMIT_FIXTURE.maxRows + 1}),
    error => error instanceof QuoteServiceError && error.code === 'ROW_LIMIT_EXCEEDED');
  assert.equal(provider.restCalls.length, 0);

  await service.requery({symbol, limit: 1});
  await service.requery({symbol, limit: 1});
  await assert.rejects(service.requery({symbol, limit: 1}), error => {
    assert.equal(error.code, 'QUOTE_REST_LIMIT_REACHED');
    assert.equal(error.retryable, true);
    return true;
  });
  assert.equal(provider.restCalls.length, 2);
  now += S4_LIMIT_FIXTURE.restWindowMs + 1;
  await service.requery({symbol, limit: 1});
  assert.equal(provider.restCalls.length, 3);
});

test('S4 bounds exponential reconnect jitter and stops after the injected retry count', async () => {
  assert.equal(reconnectDelayMs(1, S4_LIMIT_FIXTURE.reconnect, () => 0), 75);
  assert.equal(reconnectDelayMs(2, S4_LIMIT_FIXTURE.reconnect, () => 0.5), 200);
  assert.equal(reconnectDelayMs(8, S4_LIMIT_FIXTURE.reconnect, () => 1), 400);

  const scheduler = schedulerFixture();
  const provider = new SyntheticQuoteProvider({failConnectAttempts: 3});
  const service = makeService({provider, schedule: scheduler.schedule, cancel: scheduler.cancel, random: () => 0.5});
  await service.getQuote(symbol);
  const subscription = service.subscribe({symbol, kind: 'quote'});
  await flush();
  assert.equal(scheduler.scheduled[0].delayMs, 100);
  await scheduler.runNext();
  assert.equal(scheduler.scheduled[1].delayMs, 200);
  await scheduler.runNext();
  assert.equal(provider.connectCalls, 3);
  assert.equal(service.getDiagnostics().connectionState, 'retry-limit-reached');
  assert.equal((await service.getQuote(symbol)).state, 'disconnected');
  await subscription.unsubscribe();
});

test('S4 ignores an older REST snapshot after a newer stream quote has arrived', async () => {
  const provider = new SyntheticQuoteProvider();
  const service = makeService({provider});
  await service.getQuote(symbol);
  const subscription = service.subscribe({symbol, kind: 'quote'});
  await flush();
  await provider.publish(makeEvent({id: 'stream-13', sequence: 13, snapshot: makeQuote(13, '100013', 3)}));
  provider.restResponses.push({quote: clone(V1_FIXTURE.quote), feedEvents: []});
  await service.requery({symbol, limit: 1});
  assert.equal((await service.getQuote(symbol)).sequence, 13);
  assert.equal((await service.getQuote(symbol)).last, '100013');
  await subscription.unsubscribe();
});

const servers = [];
after(async () => {
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
});

test('S4 loopback HTTP entrypoint serves only the bounded read-only quote contract', async () => {
  const service = makeService();
  const server = await startQuoteHttpServer({service, port: 0});
  servers.push(server);
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const quoteResponse = await fetch(new URL(`/api/gui/v1/quotes?symbol=${encodeURIComponent(symbol)}`, baseUrl));
  const body = await quoteResponse.json();
  assert.equal(quoteResponse.status, 200);
  assert.equal(body.contractVersion, 'prism-gui-v1');
  assert.equal(body.resource, 'quotes');
  assert.equal(body.meta.readOnly, true);
  assert.equal(body.meta.sourceState, 'synthetic');
  assert.equal(body.data.symbol, symbol);
  assert.equal(body.data.state, 'synthetic');
  assert.match(quoteResponse.headers.get('content-security-policy'), /connect-src 'self'/);

  const unknownQuery = await fetch(new URL(`/api/gui/v1/quotes?symbol=${encodeURIComponent(symbol)}&url=https%3A%2F%2Fexample.com`, baseUrl));
  assert.equal(unknownQuery.status, 400);
  assert.equal((await unknownQuery.json()).error.code, 'QUERY_KEY_NOT_ALLOWLISTED');

  const write = await fetch(new URL(`/api/gui/v1/quotes?symbol=${encodeURIComponent(symbol)}`, baseUrl), {method: 'POST', body: '{}'});
  assert.equal(write.status, 405);
  assert.equal(write.headers.get('allow'), 'GET');
  assert.equal((await write.json()).error.code, 'METHOD_NOT_ALLOWED');
});
