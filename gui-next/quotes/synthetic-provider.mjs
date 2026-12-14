import {V1_FIXTURE} from '../tests/fixtures/synthetic-review.mjs';

const clone = value => value === undefined ? undefined : structuredClone(value);

/** In-memory quote source used by S4 only. It has no network or credential path. */
export class SyntheticQuoteProvider {
  constructor({
    quote = V1_FIXTURE.quote,
    feedEvents = V1_FIXTURE.feedEvents,
    supportedSymbols = [quote?.symbol ?? V1_FIXTURE.symbol],
    restResponses = [],
    failConnectAttempts = 0,
  } = {}) {
    this.quotes = new Map(quote ? [[quote.symbol, clone(quote)]] : []);
    this.feedEvents = clone(feedEvents);
    this.supportedSymbols = new Set(supportedSymbols);
    this.restResponses = restResponses.map(clone);
    this.failConnectAttempts = failConnectAttempts;
    this.connectCalls = 0;
    this.subscribeCalls = [];
    this.unsubscribeCalls = [];
    this.restCalls = [];
    this.subscriptions = new Set();
    this.connected = false;
    this.handlers = null;
  }

  supportsSymbol(symbol) {
    return this.supportedSymbols.has(symbol);
  }

  async connect(handlers) {
    this.connectCalls += 1;
    if (this.failConnectAttempts > 0) {
      this.failConnectAttempts -= 1;
      throw new Error('SYNTHETIC_CONNECT_FAILURE');
    }
    this.connected = true;
    this.handlers = handlers;
  }

  async subscribe(topic) {
    if (!this.connected) throw new Error('SYNTHETIC_PROVIDER_DISCONNECTED');
    const key = `${topic.symbol}:${topic.kind}`;
    if (!this.subscriptions.has(key)) this.subscribeCalls.push(clone(topic));
    this.subscriptions.add(key);
  }

  async unsubscribe(topic) {
    const key = `${topic.symbol}:${topic.kind}`;
    if (this.subscriptions.delete(key)) this.unsubscribeCalls.push(clone(topic));
  }

  async close() {
    this.connected = false;
    this.subscriptions.clear();
    this.handlers = null;
  }

  async requestRest(request) {
    this.restCalls.push(clone(request));
    if (this.restResponses.length) return clone(this.restResponses.shift());
    if (!this.supportsSymbol(request.symbol)) return {quote: null, feedEvents: []};
    const feedEvents = this.feedEvents.filter(event => event.symbol === request.symbol
      && Number.isInteger(event.sequence)
      && (request.afterSequence === null || event.sequence > request.afterSequence)
      && (request.throughSequence === null || event.sequence <= request.throughSequence))
      .slice(0, request.limit);
    return {quote: clone(this.quotes.get(request.symbol) ?? null), feedEvents: clone(feedEvents)};
  }

  async publish(event) {
    if (!this.connected || !this.handlers) throw new Error('SYNTHETIC_PROVIDER_DISCONNECTED');
    if (![...this.subscriptions].some(key => key.startsWith(`${event.symbol}:`))) return false;
    await this.handlers.onEvent(clone(event));
    return true;
  }

  async disconnect(reason = 'synthetic-disconnect') {
    if (!this.connected) return;
    this.connected = false;
    this.subscriptions.clear();
    await this.handlers?.onDisconnect(reason);
  }
}
