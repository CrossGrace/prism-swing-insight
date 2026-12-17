import {validateBoundedRange, validateFeedEvents, validateQuoteSnapshot} from '../contracts/contract.mjs';

const feedKinds = new Set(['quote', 'trade', 'status']);
const clone = value => value === undefined ? undefined : structuredClone(value);

export class QuoteServiceError extends Error {
  constructor(code, message, status = 400, retryable = false, details = null) {
    super(message);
    this.name = 'QuoteServiceError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.details = details;
  }
}

function requireInteger(value, name, minimum = 1) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${name} must be a safe integer of at least ${minimum}.`);
  }
}

function validateLimits(limits) {
  if (!limits || typeof limits !== 'object') throw new TypeError('Injected synthetic limits are required.');
  for (const key of ['maxActiveSubscriptions', 'maxRows', 'maxDateRangeDays', 'maxRestRequests', 'restWindowMs', 'maxBufferedEvents']) {
    requireInteger(limits[key], key);
  }
  const retry = limits.reconnect;
  if (!retry || typeof retry !== 'object') throw new TypeError('Injected reconnect limits are required.');
  for (const key of ['maxAttempts', 'baseDelayMs', 'maxDelayMs']) requireInteger(retry[key], `reconnect.${key}`);
  if (typeof retry.jitterRatio !== 'number' || retry.jitterRatio < 0 || retry.jitterRatio > 1) {
    throw new TypeError('reconnect.jitterRatio must be between zero and one.');
  }
  if (retry.maxDelayMs < retry.baseDelayMs) throw new TypeError('reconnect.maxDelayMs must be at least baseDelayMs.');
}

export function reconnectDelayMs(attempt, policy, random = Math.random) {
  requireInteger(attempt, 'attempt');
  if (!policy || typeof policy !== 'object') throw new TypeError('Reconnect policy is required.');
  const baseDelayMs = policy.baseDelayMs;
  const maxDelayMs = policy.maxDelayMs;
  const jitterRatio = policy.jitterRatio;
  requireInteger(baseDelayMs, 'baseDelayMs');
  requireInteger(maxDelayMs, 'maxDelayMs');
  if (maxDelayMs < baseDelayMs || typeof jitterRatio !== 'number' || jitterRatio < 0 || jitterRatio > 1) {
    throw new TypeError('Reconnect policy is invalid.');
  }
  const exponential = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.min(attempt - 1, 52)));
  const unit = Math.min(1, Math.max(0, Number(random())));
  const factor = 1 - jitterRatio + (2 * jitterRatio * unit);
  return Math.min(maxDelayMs, Math.round(exponential * factor));
}

function sequenceOf(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isNewer(candidate, current) {
  if (!current) return true;
  const candidateSequence = sequenceOf(candidate.sequence);
  const currentSequence = sequenceOf(current.sequence);
  if (candidateSequence !== null && currentSequence !== null) return candidateSequence > currentSequence;
  if (candidate.exchangeAt && current.exchangeAt) return Date.parse(candidate.exchangeAt) > Date.parse(current.exchangeAt);
  return false;
}

function missingQuote(symbol) {
  return {
    symbol, venue: 'UNKNOWN', currency: 'UNKNOWN', last: null, change: null,
    bids: [], asks: [], exchangeAt: null, receivedAt: null, sequence: null, state: 'missing',
    provenance: {
      sourceId: 'unknown', sourceRecordId: null, origin: 'unknown', evidenceState: 'missing',
      publishedAt: null, capturedAt: null, availableAt: null, asOf: null, contentHash: null,
    },
  };
}

/** Shared in-memory quote connection and bounded mock REST recovery service. */
export class MockQuoteService {
  constructor({provider, limits, now = Date.now, schedule = setTimeout, cancel = clearTimeout, random = Math.random}) {
    validateLimits(limits);
    for (const method of ['supportsSymbol', 'connect', 'subscribe', 'unsubscribe', 'close', 'requestRest']) {
      if (typeof provider?.[method] !== 'function') throw new TypeError(`Synthetic quote provider requires ${method}().`);
    }
    this.provider = provider;
    this.limits = clone(limits);
    this.now = now;
    this.schedule = schedule;
    this.cancel = cancel;
    this.random = random;
    this.topics = new Map();
    this.quoteCache = new Map();
    this.cacheSourceEvent = new Map();
    this.feedStates = new Map();
    this.marketStates = new Map();
    this.highestSequence = new Map();
    this.seenSequences = new Map();
    this.feed = [];
    this.gaps = [];
    this.restRequestTimes = [];
    this.eventCounter = 0;
    this.connectionState = 'idle';
    this.connection = null;
    this.connecting = null;
    this.connectionGeneration = 0;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.closed = false;
    this.wasDisconnected = false;
  }

  #assertSymbol(symbol) {
    if (typeof symbol !== 'string' || !symbol.trim()) throw new QuoteServiceError('SYMBOL_REQUIRED', 'A symbol is required.');
    if (!this.provider.supportsSymbol(symbol)) throw new QuoteServiceError('SYMBOL_NOT_ALLOWLISTED', 'Only bundled synthetic symbols are available.', 404);
  }

  subscribe({symbol, kind = 'quote'}, listener = () => {}) {
    if (this.closed) throw new QuoteServiceError('SERVICE_CLOSED', 'Synthetic quote service is closed.', 503);
    this.#assertSymbol(symbol);
    if (!feedKinds.has(kind)) throw new QuoteServiceError('SUBSCRIPTION_KIND_INVALID', 'Subscription data kind is not supported.');
    if (typeof listener !== 'function') throw new TypeError('Subscription listener must be a function.');
    const key = `${symbol}\u0000${kind}`;
    let topic = this.topics.get(key);
    if (!topic && this.topics.size >= this.limits.maxActiveSubscriptions) {
      throw new QuoteServiceError('SUBSCRIPTION_LIMIT_REACHED', 'Synthetic quote subscription is waiting for capacity.', 429, true);
    }
    if (!topic) {
      topic = {symbol, kind, refs: 0, listeners: new Map(), upstream: false};
      this.topics.set(key, topic);
      if (this.connection) void this.#subscribeUpstream(key, topic);
    }
    topic.refs += 1;
    topic.listeners.set(listener, (topic.listeners.get(listener) ?? 0) + 1);
    void this.#ensureConnection();
    let active = true;
    return Object.freeze({
      symbol, kind,
      unsubscribe: async () => {
        if (!active) return;
        active = false;
        const listenerRefs = topic.listeners.get(listener) ?? 0;
        if (listenerRefs <= 1) topic.listeners.delete(listener);
        else topic.listeners.set(listener, listenerRefs - 1);
        topic.refs -= 1;
        if (topic.refs > 0) return;
        this.topics.delete(key);
        if (topic.upstream && this.connection) await this.provider.unsubscribe({symbol, kind});
        if (this.topics.size === 0) await this.#stopConnection();
      },
    });
  }

  async getQuote(symbol) {
    this.#assertSymbol(symbol);
    if (!this.quoteCache.has(symbol)) await this.requery({symbol});
    return this.#quoteForRead(symbol);
  }

  async requery({symbol, from = null, to = null, afterSequence = null, throughSequence = null, limit = this.limits.maxRows} = {}) {
    this.#assertSymbol(symbol);
    const bounds = validateBoundedRange({from, to, limit}, {
      maxDateRangeDays: this.limits.maxDateRangeDays, maxRows: this.limits.maxRows,
    });
    if (!bounds.valid) {
      const issue = bounds.errors[0];
      throw new QuoteServiceError(issue.code, issue.message, 400, false, bounds.errors);
    }
    if (afterSequence !== null && sequenceOf(afterSequence) === null) throw new QuoteServiceError('SEQUENCE_INVALID', 'afterSequence must be a non-negative integer.');
    if (throughSequence !== null && (sequenceOf(throughSequence) === null
      || (afterSequence !== null && throughSequence <= afterSequence))) {
      throw new QuoteServiceError('SEQUENCE_RANGE_INVALID', 'Sequence range must be increasing.');
    }
    this.#reserveRestRequest();
    const response = await this.provider.requestRest({symbol, from, to, afterSequence, throughSequence, limit});
    if (!response || !Array.isArray(response.feedEvents)) throw new QuoteServiceError('MOCK_REST_RESPONSE_INVALID', 'Synthetic REST response is invalid.', 502);
    if (response.feedEvents.length > limit) throw new QuoteServiceError('MOCK_REST_ROW_LIMIT_EXCEEDED', 'Synthetic REST response exceeded the requested row limit.', 502);
    for (const event of response.feedEvents) {
      const sequence = sequenceOf(event?.sequence);
      if (event?.symbol !== symbol
        || (sequence !== null && afterSequence !== null && sequence <= afterSequence)
        || (sequence !== null && throughSequence !== null && sequence > throughSequence)) {
        throw new QuoteServiceError('MOCK_REST_RESPONSE_OUT_OF_BOUNDS', 'Synthetic REST response was outside the requested bounds.', 502);
      }
    }
    if (response.quote && response.quote.symbol !== symbol) {
      throw new QuoteServiceError('QUOTE_SYMBOL_MISMATCH', 'Synthetic REST quote belongs to another symbol.', 502);
    }
    const addedEvents = [];
    for (const event of response.feedEvents) {
      const accepted = await this.#acceptFeedEvent(event, {source: 'rest', allowGapRequery: false});
      if (accepted) addedEvents.push(accepted);
    }
    if (response.quote !== null && response.quote !== undefined) this.#applySnapshot(response.quote, {source: 'rest'});
    else if (!this.quoteCache.has(symbol)) this.quoteCache.set(symbol, missingQuote(symbol));
    return {quote: this.#quoteForRead(symbol), feedEvents: addedEvents};
  }

  #reserveRestRequest() {
    const now = this.now();
    const cutoff = now - this.limits.restWindowMs;
    this.restRequestTimes = this.restRequestTimes.filter(at => at > cutoff);
    if (this.restRequestTimes.length >= this.limits.maxRestRequests) {
      const retryAfterMs = Math.max(0, this.restRequestTimes[0] + this.limits.restWindowMs - now);
      throw new QuoteServiceError('QUOTE_REST_LIMIT_REACHED', 'Synthetic quote REST limit reached; request is waiting.', 429, true, {retryAfterMs});
    }
    this.restRequestTimes.push(now);
  }

  #quoteForRead(symbol) {
    this.#assertSymbol(symbol);
    const quote = clone(this.quoteCache.get(symbol) ?? missingQuote(symbol));
    const feedState = this.feedStates.get(symbol);
    if (quote.state !== 'missing') {
      if (quote.state === 'market_closed' || this.marketStates.get(symbol) === 'market_closed') quote.state = 'market_closed';
      else if (feedState === 'disconnected' || feedState === 'retrying' || feedState === 'retry-limit-reached') quote.state = 'disconnected';
      else if (feedState === 'stale-after-reconnect') quote.state = 'stale';
    }
    quote.feedConnectionState = this.connectionState;
    return quote;
  }

  getFeedEvents(symbol = null) {
    if (symbol !== null) this.#assertSymbol(symbol);
    return clone(this.feed.filter(event => symbol === null || event.symbol === symbol));
  }

  getDiagnostics() {
    return {
      connectionState: this.connectionState,
      reconnectAttempt: this.reconnectAttempt,
      subscriptions: [...this.topics.values()].map(({symbol, kind, refs}) => ({symbol, kind, refs})),
      feedEvents: clone(this.feed),
      gaps: clone(this.gaps),
      restRequestsInWindow: this.restRequestTimes.length,
      lastDisconnect: clone(this.lastDisconnect ?? null),
    };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const topic of this.topics.values()) {
      if (topic.upstream && this.connection) await this.provider.unsubscribe({symbol: topic.symbol, kind: topic.kind});
    }
    this.topics.clear();
    await this.#stopConnection();
  }

  async #ensureConnection() {
    if (this.closed || this.topics.size === 0 || this.connection || this.connecting) return this.connecting;
    if (this.reconnectTimer !== null) {
      this.cancel(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connectionState = this.wasDisconnected ? 'retrying' : 'connecting';
    const generation = ++this.connectionGeneration;
    const attempt = (async () => {
      try {
        const connection = await this.provider.connect({
          onEvent: event => this.#acceptFeedEvent(event, {source: 'stream', allowGapRequery: true}),
          onDisconnect: reason => this.#handleDisconnect(reason),
        });
        if (generation !== this.connectionGeneration || this.topics.size === 0 || this.closed) {
          await this.provider.close();
          return;
        }
        this.connection = connection ?? true;
        const reconnected = this.wasDisconnected;
        this.connectionState = 'connected';
        this.reconnectAttempt = 0;
        for (const [key, topic] of this.topics) {
          await this.#subscribeUpstream(key, topic);
          if (!this.connection) break;
        }
        if (reconnected) {
          for (const symbol of this.quoteCache.keys()) this.feedStates.set(symbol, 'stale-after-reconnect');
          this.#recoverCachedSymbols();
        }
      } catch {
        if (generation === this.connectionGeneration) {
          this.connection = null;
          await this.#handleDisconnect('synthetic-connect-failure');
        }
      } finally {
        if (generation === this.connectionGeneration) this.connecting = null;
      }
    })();
    this.connecting = attempt;
    return attempt;
  }

  async #subscribeUpstream(key, topic) {
    if (!this.connection || topic.upstream || !this.topics.has(key)) return;
    try {
      await this.provider.subscribe({symbol: topic.symbol, kind: topic.kind});
      if (!this.connection || this.topics.get(key) !== topic) await this.provider.unsubscribe({symbol: topic.symbol, kind: topic.kind});
      else topic.upstream = true;
    } catch {
      await this.#handleDisconnect('synthetic-subscription-failure');
    }
  }

  async #stopConnection() {
    if (this.reconnectTimer !== null) this.cancel(this.reconnectTimer);
    this.reconnectTimer = null;
    this.wasDisconnected = false;
    this.connectionState = 'idle';
    this.reconnectAttempt = 0;
    if (this.connecting && !this.connection) return;
    this.connectionGeneration += 1;
    this.connecting = null;
    if (this.connection) {
      this.connection = null;
      await this.provider.close();
    }
  }

  async #handleDisconnect(reason) {
    this.connection = null;
    this.wasDisconnected = true;
    this.connectionState = 'disconnected';
    for (const symbol of this.quoteCache.keys()) this.feedStates.set(symbol, 'disconnected');
    for (const topic of this.topics.values()) topic.upstream = false;
    if (this.topics.size === 0 || this.closed || this.reconnectTimer !== null) return;
    if (this.reconnectAttempt >= this.limits.reconnect.maxAttempts) {
      this.connectionState = 'retry-limit-reached';
      for (const symbol of this.quoteCache.keys()) this.feedStates.set(symbol, 'retry-limit-reached');
      return;
    }
    this.reconnectAttempt += 1;
    const delayMs = reconnectDelayMs(this.reconnectAttempt, this.limits.reconnect, this.random);
    this.connectionState = 'retrying';
    this.reconnectTimer = this.schedule(() => {
      this.reconnectTimer = null;
      void this.#ensureConnection();
    }, delayMs);
    this.lastDisconnect = {reason: String(reason), delayMs};
  }

  #recoverCachedSymbols() {
    for (const [symbol, quote] of this.quoteCache) {
      const sequence = sequenceOf(quote.sequence);
      void this.requery({symbol, afterSequence: sequence, limit: this.limits.maxRows})
        .catch(() => { this.feedStates.set(symbol, 'stale-after-reconnect'); });
    }
  }

  async #acceptFeedEvent(raw, {source, allowGapRequery}) {
    if (!raw || typeof raw !== 'object' || typeof raw.symbol !== 'string') return;
    if (!this.provider.supportsSymbol(raw.symbol)) return;
    const active = [...this.topics.values()].some(topic => topic.symbol === raw.symbol);
    if (!active) return;
    const before = this.highestSequence.get(raw.symbol) ?? null;
    const sequence = sequenceOf(raw.sequence);
    const seen = this.seenSequences.get(raw.symbol) ?? new Set();
    const duplicateSequence = sequence !== null && seen.has(sequence);
    const outOfOrder = sequence !== null && before !== null && sequence < before;
    const gapFrom = sequence !== null && before !== null && sequence > before + 1 ? before + 1 : null;
    const gapTo = gapFrom === null ? null : sequence - 1;
    if (sequence !== null && (before === null || sequence > before)) this.highestSequence.set(raw.symbol, sequence);
    if (sequence !== null) {
      seen.add(sequence);
      while (seen.size > this.limits.maxBufferedEvents) seen.delete(seen.values().next().value);
      this.seenSequences.set(raw.symbol, seen);
    }
    const feedEvent = {
      ...clone(raw),
      feedEventId: `s4-${++this.eventCounter}`,
      sourceFeedEventId: raw.feedEventId ?? null,
      delivery: source === 'rest' ? 'rest-query' : 'stream',
      sourceState: raw.state,
      state: outOfOrder ? 'out_of_order' : raw.state,
      integrity: {duplicateSequence, outOfOrder, missingSequenceFrom: gapFrom, missingSequenceTo: gapTo},
    };
    if (!validateFeedEvents([...this.feed, feedEvent]).valid) return null;
    this.feed.push(feedEvent);
    if (this.feed.length > this.limits.maxBufferedEvents) this.feed.splice(0, this.feed.length - this.limits.maxBufferedEvents);
    if (raw.snapshot && raw.snapshot.symbol === raw.symbol) {
      this.#applySnapshot(raw.snapshot, {source: source === 'rest' ? 'rest' : 'stream', sourceEventId: raw.feedEventId, correctionOf: raw.correctionOf});
    }
    if (raw.kind === 'status' && raw.state === 'market_closed') this.marketStates.set(raw.symbol, 'market_closed');
    this.#notify(raw.symbol, raw.kind, feedEvent);
    if (allowGapRequery && gapFrom !== null) await this.#recoverGap(raw.symbol, before, sequence, feedEvent);
    return feedEvent;
  }

  async #recoverGap(symbol, afterSequence, eventSequence, feedEvent) {
    const desiredCount = eventSequence - afterSequence - 1;
    const boundedCount = Math.min(desiredCount, this.limits.maxRows);
    const throughSequence = afterSequence + boundedCount;
    const gap = {
      symbol, fromSequence: afterSequence + 1, toSequence: eventSequence - 1,
      requestedThroughSequence: throughSequence, state: 'recovering', recoveredSequences: [], missingSequences: [],
    };
    this.gaps.push(gap);
    if (this.gaps.length > this.limits.maxBufferedEvents) this.gaps.splice(0, this.gaps.length - this.limits.maxBufferedEvents);
    feedEvent.integrity.recoveryState = 'recovering';
    try {
      const restoredResponse = await this.requery({symbol, afterSequence, throughSequence, limit: boundedCount});
      const restored = restoredResponse.feedEvents.filter(item => item.delivery === 'rest-query' && sequenceOf(item.sequence) !== null);
      const restoredSequences = new Set(restored.map(item => item.sequence));
      for (let sequence = gap.fromSequence; sequence <= throughSequence; sequence += 1) {
        if (restoredSequences.has(sequence)) gap.recoveredSequences.push(sequence);
        else gap.missingSequences.push(sequence);
      }
      if (throughSequence < gap.toSequence) gap.missingRanges = [{fromSequence: throughSequence + 1, toSequence: gap.toSequence}];
      if (gap.missingSequences.length || gap.missingRanges?.length) {
        gap.state = gap.recoveredSequences.length ? 'partial' : 'missing';
      } else gap.state = 'recovered';
      feedEvent.integrity.recoveryState = gap.state;
    } catch (error) {
      gap.state = 'missing';
      gap.errorCode = error.code ?? 'REST_RECOVERY_FAILED';
      gap.missingSequences = Array.from({length: boundedCount}, (_, index) => gap.fromSequence + index);
      if (throughSequence < gap.toSequence) gap.missingRanges = [{fromSequence: throughSequence + 1, toSequence: gap.toSequence}];
      feedEvent.integrity.recoveryState = 'missing';
    }
  }

  #applySnapshot(snapshot, {source, sourceEventId = null, correctionOf = null}) {
    const checked = validateQuoteSnapshot(snapshot, snapshot?.symbol);
    if (!checked.valid) return false;
    const symbol = snapshot.symbol;
    if (!this.provider.supportsSymbol(symbol)) return false;
    const current = this.quoteCache.get(symbol);
    const isCorrectionOfCurrent = correctionOf !== null && this.cacheSourceEvent.get(symbol) === correctionOf;
    if (isCorrectionOfCurrent || isNewer(snapshot, current)) {
      this.quoteCache.set(symbol, clone(snapshot));
      this.cacheSourceEvent.set(symbol, sourceEventId);
      const sequence = sequenceOf(snapshot.sequence);
      const highest = this.highestSequence.get(symbol);
      if (sequence !== null && (highest === undefined || sequence > highest)) this.highestSequence.set(symbol, sequence);
      if (snapshot.state === 'market_closed') this.marketStates.set(symbol, 'market_closed');
      else if (source === 'stream') {
        this.feedStates.set(symbol, 'connected');
        this.marketStates.delete(symbol);
      }
      return true;
    }
    return false;
  }

  #notify(symbol, kind, event) {
    for (const topic of this.topics.values()) {
      if (topic.symbol !== symbol || topic.kind !== kind) continue;
      for (const listener of topic.listeners.keys()) {
        try { listener(clone(event)); } catch { /* A subscriber cannot interrupt shared feed processing. */ }
      }
    }
  }
}
