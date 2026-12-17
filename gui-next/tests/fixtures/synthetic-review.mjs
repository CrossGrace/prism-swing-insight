const fixtureSource = 'gui-next:s0-synthetic-fixture';
const fixtureAt = '2026-12-14T09:20:00+09:00';

export function provenance(id, evidenceState = 'synthetic') {
  const origins = {
    observed: 'direct_capture', restored: 'restored_archive', synthetic: 'synthetic_fixture',
    missing: 'unknown', unverified: 'unknown', invalid: 'unknown',
  };
  return {
    sourceId: evidenceState === 'missing' ? 'unknown' : fixtureSource,
    sourceRecordId: evidenceState === 'missing' ? null : 'fixture:' + id,
    origin: origins[evidenceState] ?? 'unknown', evidenceState,
    publishedAt: null, capturedAt: null, availableAt: null, asOf: null, contentHash: null,
  };
}

const p = id => provenance(id);
const prices = overrides => ({signal: null, order: null, acceptedOrder: null, reference: null,
  fill: null, slippage: null, fee: null, tax: null, ...overrides});
const reason = (id, text, evidenceRefs = []) => ({
  code: null, text, sourceField: 'fixture.reasonText', sourceRecordId: 'fixture:' + id,
  evidenceRefs, provenance: p('reason-' + id),
});

export const V1_FIXTURE = {
  contractVersion: 'prism-gui-v1',
  fixtureId: 's0-synthetic-review-v1',
  fixtureState: 'synthetic',
  note: 'Every value is synthetic acceptance data. Nothing here is a market observation, stored trade, or performance result.',
  symbol: 'SYNTH-KR-001',
  name: '가상 종목 A',
  venue: 'SYNTHETIC-KRX',
  currency: 'KRW',
  candleSeries: {
    symbol: 'SYNTH-KR-001', venue: 'SYNTHETIC-KRX', timeframe: '1m', timeZone: 'Asia/Seoul',
    bars: [
      ['bar-0901', '2026-12-14T09:01:00+09:00', '2026-12-14T09:02:00+09:00', '100000', '100300', '99900', '100200', '80', 'known', 'complete'],
      ['bar-0910', '2026-12-14T09:10:00+09:00', '2026-12-14T09:11:00+09:00', '100000', '100500', '99500', '100100', '100', 'known', 'complete'],
      ['bar-0911', '2026-12-14T09:11:00+09:00', '2026-12-14T09:12:00+09:00', '100100', '100200', '99000', '99500', '200', 'known', 'complete'],
      ['bar-0912-zero', '2026-12-14T09:12:00+09:00', '2026-12-14T09:13:00+09:00', '99500', '99600', '99400', '99550', '0', 'known', 'complete'],
      ['bar-0913-missing-volume', '2026-12-14T09:13:00+09:00', '2026-12-14T09:14:00+09:00', '99550', '99700', '99500', '99600', null, 'missing', 'complete'],
      ['bar-0914-partial', '2026-12-14T09:14:00+09:00', '2026-12-14T09:15:00+09:00', '99600', '99800', '99550', '99700', '40', 'known', 'partial'],
    ].map(([barId, startAt, endAt, open, high, low, close, volume, volumeState, completeness]) => ({
      barId, symbol: 'SYNTH-KR-001', venue: 'SYNTHETIC-KRX', sessionDate: '2026-12-14',
      timeframe: '1m', timeZone: 'Asia/Seoul', startAt, endAt, open, high, low, close,
      volume, volumeState, volumeBasis: 'per_bar', completeness, adjustment: 'raw',
      sourceTime: {raw: startAt.slice(11, 19), semantics: 'interval_start', sourceTimeZone: 'Asia/Seoul', sourceField: 'fixture.bars'},
      provenance: p('bar-' + barId),
    })),
    gaps: [{fromAt: '2026-12-14T09:02:00+09:00', toAt: '2026-12-14T09:10:00+09:00',
      reason: 'source_gap', provenance: p('gap-0902-0910')}],
    provenance: p('candle-series'),
  },
  events: [],
  orders: [{
    orderId: 'order-a', runId: 'run-synthetic-001', side: 'buy', submittedQuantity: '15',
    filledQuantity: '10', remainingQuantity: '5', status: 'partially_filled', executionMode: 'simulated',
    provenance: p('order-a'),
  }],
  orderPlans: [],
  decisions: [],
  evidence: [],
  coverage: {
    expectedSessions: 62, verifiedObservedSessions: null, missingSessions: null,
    state: 'unverified', onReturnPct: null, differencePctPoints: null, evidenceRefs: [],
  },
  watchlist: {
    watchlistId: 'watchlist-synthetic-v1',
    items: [{symbol: 'SYNTH-KR-001', name: '가상 종목 A', venue: 'SYNTHETIC-KRX', rank: 1,
      state: 'active', provenance: p('watchlist-item')}],
    provenance: p('watchlist'),
  },
  quote: {
    symbol: 'SYNTH-KR-001', venue: 'SYNTHETIC-KRX', currency: 'KRW', last: '99700', change: '-300',
    bids: [{price: '99600', quantity: '12'}], asks: [{price: '99800', quantity: '8'}],
    exchangeAt: '2026-12-14T09:14:00+09:00', receivedAt: '2026-12-14T09:14:00.100+09:00',
    sequence: 12, state: 'synthetic', provenance: p('quote'),
  },
  quoteForPreviousSymbol: {
    symbol: 'SYNTH-KR-002', venue: 'SYNTHETIC-KRX', currency: 'KRW', last: '1', change: null,
    bids: [], asks: [], exchangeAt: '2026-12-14T09:14:00+09:00', receivedAt: '2026-12-14T09:14:00.100+09:00',
    sequence: 12, state: 'synthetic', provenance: p('quote-old-symbol'),
  },
  staleQuote: {
    symbol: 'SYNTH-KR-001', venue: 'SYNTHETIC-KRX', currency: 'KRW', last: '99700', change: null,
    bids: [], asks: [], exchangeAt: '2026-12-14T09:10:00+09:00', receivedAt: '2026-12-14T09:20:00+09:00',
    sequence: 11, state: 'stale', provenance: p('stale-quote'),
  },
  closedQuote: {
    symbol: 'SYNTH-KR-001', venue: 'SYNTHETIC-KRX', currency: 'KRW', last: null, change: null,
    bids: [], asks: [], exchangeAt: null, receivedAt: null, sequence: null,
    state: 'market_closed', provenance: provenance('closed-quote', 'missing'),
  },
  feedEvents: [
    {feedEventId: 'feed-11', symbol: 'SYNTH-KR-001', venue: 'SYNTHETIC-KRX', sequence: 11,
      exchangeAt: '2026-12-14T09:11:00+09:00', receivedAt: '2026-12-14T09:11:00.100+09:00',
      kind: 'trade', state: 'synthetic', provenance: p('feed-11')},
    {feedEventId: 'feed-10-late', symbol: 'SYNTH-KR-001', venue: 'SYNTHETIC-KRX', sequence: 10,
      exchangeAt: '2026-12-14T09:10:59+09:00', receivedAt: '2026-12-14T09:11:00.200+09:00',
      kind: 'trade', state: 'synthetic', provenance: p('feed-10-late')},
    {feedEventId: 'feed-12-a', symbol: 'SYNTH-KR-001', venue: 'SYNTHETIC-KRX', sequence: 12,
      exchangeAt: '2026-12-14T09:12:00+09:00', receivedAt: '2026-12-14T09:12:00.100+09:00',
      kind: 'quote', state: 'synthetic', provenance: p('feed-12-a')},
    {feedEventId: 'feed-12-b', symbol: 'SYNTH-KR-001', venue: 'SYNTHETIC-KRX', sequence: 12,
      exchangeAt: '2026-12-14T09:12:00+09:00', receivedAt: '2026-12-14T09:12:00.200+09:00',
      kind: 'quote', state: 'synthetic', provenance: p('feed-12-b')},
  ],
  pointBReplay: {
    policyVersion: 'fixture-point-b-v1', ticker: 'SYNTH-KR-001', onEligibility: 'UNVERIFIED',
    coverage: {expected: 62, observed: null, simulated: null, missing: null, status: 'UNVERIFIED'},
    on: {netPct: null, orders: null, completed: null}, differencePctPoints: null,
    sourceProof: [{sessionDate: '2026-12-14', state: 'synthetic', reason: null}],
    provenance: p('point-b-result'),
  },
  marketIntelligence: {
    symbol: 'SYNTH-KR-001', asOf: '2026-12-14T08:45:00+09:00', report: null, archive: null,
    macro: null, availability: 'missing', evidence: [], provenance: provenance('market-intelligence', 'missing'),
  },
  closeOnlySeries: {
    symbol: 'SYNTH-KR-001', venue: 'SYNTHETIC-KRX', timeframe: '1d',
    points: [{pointId: 'close-only-20261214', sessionDate: '2026-12-14',
      occurredAt: '2026-12-14T15:30:00+09:00', close: '99700', provenance: p('close-only-point')}],
    provenance: p('close-only-series'),
  },
  boundaryInstants: [
    {occurredAt: '2026-12-13T14:59:00Z', sessionDate: '2026-12-13'},
    {occurredAt: '2026-12-13T15:00:00Z', sessionDate: '2026-12-14'},
  ],
  lateEvidence: {
    evidenceId: 'evidence-after-asof', kind: 'fixture', title: '합성 시점 초과 근거', text: '합성 테스트 자료', url: null,
    provenance: {...p('evidence-after-asof'), publishedAt: '2026-12-14T09:05:00+09:00',
      availableAt: '2026-12-14T09:05:00+09:00'},
  },
};

const makeEvent = ({eventId, kind, side = null, occurredAt = '2026-12-14T09:11:00+09:00',
  barRef = null, basis = 'point-a', orderId = null, fillId = null, signalEventId = null,
  signalCompletedAt = null, planId = null, decisionId = null, quantity = null, remainingQuantity = null,
  eventPrices = {}, reasonRecord = null, barEligibility = 'unknown', status = 'recorded',
  evidenceState = 'synthetic'}) => ({
  eventId, identityState: 'source', runId: 'run-synthetic-001', policyVersion: 'policy-synthetic-v1',
  datasetId: 'dataset-synthetic-v1', symbol: 'SYNTH-KR-001', venue: 'SYNTHETIC-KRX',
  sessionDate: '2026-12-14', basis, kind, side, executionMode: 'simulated', occurredAt,
  timePrecision: 'minute', signalCompletedAt, barRef, signalEventId, orderId, fillId, decisionId, planId,
  status, quantity, remainingQuantity, prices: prices(eventPrices), barEligibility, reason: reasonRecord,
  provenance: provenance('event-' + eventId, evidenceState),
});

const pointBFill = makeEvent({eventId: 'fill-point-b', kind: 'fill', side: 'buy', basis: 'point-b',
  occurredAt: '2026-12-14T09:01:00+09:00', barRef: 'bar-0901', orderId: 'order-point-b',
  fillId: 'fill-point-b', planId: 'plan-point-b-preopen', decisionId: 'decision-point-b',
  quantity: '2', eventPrices: {order: '99000', reference: '100000', fill: '100200', slippage: '200', fee: '2.00', tax: '0'},
  barEligibility: 'eligible', reasonRecord: null});

V1_FIXTURE.events = [
  pointBFill,
  makeEvent({eventId: 'signal-0910', kind: 'signal', side: 'buy', occurredAt: '2026-12-14T09:11:00+09:00',
    signalCompletedAt: '2026-12-14T09:11:00+09:00', barRef: 'bar-0910', decisionId: 'decision-present',
    eventPrices: {signal: '100100'}, reasonRecord: reason('signal-0910', '합성 신호 사유 A', ['evidence-fixture-a'])}),
  makeEvent({eventId: 'order-a-submitted', kind: 'submitted', side: 'buy', occurredAt: '2026-12-14T09:11:00+09:00',
    orderId: 'order-a', signalEventId: 'signal-0910', eventPrices: {order: '100000'},
    reasonRecord: reason('order-a', '합성 주문 계획 A')}),
  makeEvent({eventId: 'fill-a1', kind: 'fill', side: 'buy', orderId: 'order-a', fillId: 'fill-a1',
    signalEventId: 'signal-0910', signalCompletedAt: '2026-12-14T09:11:00+09:00', barRef: 'bar-0911',
    quantity: '4', remainingQuantity: '11', barEligibility: 'eligible',
    eventPrices: {signal: '100100', order: '100000', acceptedOrder: '99950', reference: '99500',
      fill: '99500', slippage: '0', fee: '3.98', tax: '0'},
    reasonRecord: reason('fill-a1', '합성 체결 사유 A', ['evidence-fixture-a'])}),
  makeEvent({eventId: 'fill-a2', kind: 'fill', side: 'buy', orderId: 'order-a', fillId: 'fill-a2',
    signalEventId: 'signal-0910', signalCompletedAt: '2026-12-14T09:11:00+09:00', barRef: 'bar-0911',
    quantity: '6', remainingQuantity: '5', barEligibility: 'eligible',
    eventPrices: {signal: '100100', order: '100000', acceptedOrder: '99950', reference: '99500',
      fill: '99500', slippage: '0', fee: '5.97', tax: '0'},
    reasonRecord: reason('fill-a2', '합성 체결 사유 B', ['evidence-fixture-b'])}),
  makeEvent({eventId: 'fill-b1', kind: 'fill', side: 'buy', orderId: 'order-b', fillId: 'fill-b1',
    signalEventId: 'signal-0910', signalCompletedAt: '2026-12-14T09:11:00+09:00', barRef: 'bar-0911',
    quantity: '3', remainingQuantity: '0', barEligibility: 'eligible',
    eventPrices: {signal: '100100', order: '100000', acceptedOrder: '99000', reference: '99000',
      fill: '99000', slippage: '0', fee: '2.97', tax: '0'},
    reasonRecord: reason('fill-b1', '합성 체결 사유 C', ['evidence-fixture-c'])}),
  makeEvent({eventId: 'fill-same-price-other-order', kind: 'fill', side: 'buy', orderId: 'order-c',
    fillId: 'fill-c1', signalEventId: 'signal-0910', signalCompletedAt: '2026-12-14T09:11:00+09:00',
    barRef: 'bar-0911', quantity: '1', remainingQuantity: '0', barEligibility: 'eligible',
    eventPrices: {order: '99500', reference: '99500', fill: '99500'},
    reasonRecord: reason('fill-c1', '합성 동일 가격 별도 주문 사유', ['evidence-fixture-c'])}),
  makeEvent({eventId: 'signal-only', kind: 'signal', side: 'sell', occurredAt: '2026-12-14T09:12:00+09:00',
    signalCompletedAt: '2026-12-14T09:12:00+09:00', barRef: 'bar-0911', eventPrices: {signal: '99500'},
    reasonRecord: reason('signal-only', '합성 체결 없는 신호')}),
  makeEvent({eventId: 'order-expired', kind: 'expired', side: 'buy', occurredAt: '2026-12-14T09:12:00+09:00',
    orderId: 'order-expired-1', eventPrices: {order: '99000'}, reasonRecord: reason('order-expired', '합성 주문 만료')}),
  makeEvent({eventId: 'fill-zero-volume', kind: 'fill', side: 'buy', occurredAt: '2026-12-14T09:12:00+09:00',
    orderId: 'order-zero', fillId: 'fill-zero', quantity: '1', barRef: 'bar-0912-zero', barEligibility: 'unknown',
    eventPrices: {fill: '99550'}, reasonRecord: null}),
  makeEvent({eventId: 'fill-missing-volume', kind: 'fill', side: 'buy', occurredAt: '2026-12-14T09:13:00+09:00',
    orderId: 'order-volume-unknown', fillId: 'fill-volume-unknown', quantity: '1',
    barRef: 'bar-0913-missing-volume', barEligibility: 'unknown', eventPrices: {fill: '99600'}, reasonRecord: null}),
  makeEvent({eventId: 'fill-no-reason', kind: 'fill', side: 'sell', occurredAt: '2026-12-14T09:14:00+09:00',
    orderId: 'order-no-reason', fillId: 'fill-no-reason', quantity: '1', barRef: 'bar-0914-partial',
    barEligibility: 'unknown', eventPrices: {fill: '99700'}, reasonRecord: null}),
  makeEvent({eventId: 'fill-no-bar', kind: 'fill', side: 'buy', occurredAt: '2026-12-14T09:16:00+09:00',
    orderId: 'order-gap', fillId: 'fill-no-bar', quantity: '1', barRef: null, barEligibility: 'unknown',
    eventPrices: {fill: '99700'}, reasonRecord: null}),
];

V1_FIXTURE.orderPlans = [{
  planId: 'plan-point-b-preopen', runId: 'run-synthetic-001', policyVersion: 'policy-synthetic-v1',
  symbol: 'SYNTH-KR-001', venue: 'SYNTHETIC-KRX', sessionDate: '2026-12-14', basis: 'point-b',
  decisionId: 'decision-point-b', createdAt: '2026-12-14T08:45:00+09:00',
  activeAt: '2026-12-14T09:00:00+09:00', validUntil: '2026-12-14T09:30:00+09:00',
  side: 'buy', action: 'ALLOW', orderPrice: '99000', quantity: '2',
  reason: reason('plan-point-b-preopen', '합성 장전 주문 계획 사유', ['evidence-plan-fixture']),
  evidenceRefs: ['evidence-plan-fixture'], provenance: p('plan-point-b-preopen'),
}];
V1_FIXTURE.orders.push({orderId: 'order-c', runId: 'run-synthetic-001', side: 'buy', submittedQuantity: '1',
  filledQuantity: '1', remainingQuantity: '0', status: 'filled', executionMode: 'simulated', provenance: p('order-c')});

const decisionProvenance = p('decision-present');
V1_FIXTURE.decisions = [
  {
    decisionId: 'decision-present', runId: 'run-synthetic-001', policyHash: 'a'.repeat(64), mode: 'on',
    recordState: 'present', action: 'ALLOW', asOf: '2026-12-14T08:40:00+09:00',
    reason: reason('decision-present', '합성 판단 근거', ['evidence-fixture-a']),
    differences: [{field: 'entryFactor', unit: 'ratio', before: '1', after: '1', status: 'unchanged',
      evidenceRefs: ['evidence-fixture-a'], sourceRecordIds: ['fixture:decision-present']}],
    evidenceRefs: ['evidence-fixture-a'], sentAt: '2026-12-14T08:40:01+09:00',
    completedAt: '2026-12-14T08:40:02+09:00', planIds: [], fillIds: ['fill-a1', 'fill-a2', 'fill-b1'],
    provenance: decisionProvenance,
  },
  {
    decisionId: 'decision-missing', runId: 'run-synthetic-001', policyHash: null, mode: null,
    recordState: 'missing', action: null, asOf: null, reason: null, differences: [], evidenceRefs: [],
    sentAt: null, completedAt: null, planIds: [], fillIds: [], provenance: provenance('decision-missing', 'missing'),
  },
  {
    decisionId: 'decision-after-asof', runId: 'run-synthetic-001', policyHash: null, mode: 'on',
    recordState: 'present', action: null, asOf: '2026-12-14T09:00:00+09:00', reason: null, differences: [],
    evidenceRefs: ['evidence-after-asof'], sentAt: '2026-12-14T09:00:01+09:00',
    completedAt: '2026-12-14T09:00:02+09:00', planIds: [], fillIds: [], provenance: p('decision-after-asof'),
  },
];

V1_FIXTURE.evidence = [
  {evidenceId: 'evidence-fixture-a', kind: 'fixture', title: '합성 근거 A', text: '합성 테스트 근거 A', url: null, provenance: p('evidence-fixture-a')},
  {evidenceId: 'evidence-fixture-b', kind: 'fixture', title: '합성 근거 B', text: '합성 테스트 근거 B', url: null, provenance: p('evidence-fixture-b')},
  {evidenceId: 'evidence-fixture-c', kind: 'fixture', title: '합성 근거 C', text: '합성 테스트 근거 C', url: null, provenance: p('evidence-fixture-c')},
  V1_FIXTURE.lateEvidence,
];

export const FIXTURE_CASES = {
  F01: {series: V1_FIXTURE.candleSeries, events: ['fill-a1', 'fill-no-reason']},
  F02: {events: ['fill-a1', 'fill-a2', 'fill-b1']},
  F03: {events: ['fill-a1', 'fill-same-price-other-order']},
  F04: {events: ['fill-a1', 'fill-a2', 'fill-b1']},
  F05: {events: ['signal-only']},
  F06: {events: ['order-expired']},
  F07: {orderId: 'order-a', events: ['fill-a1', 'fill-a2']},
  F08: {events: ['fill-no-bar']},
  F09: {bars: ['bar-0912-zero', 'bar-0913-missing-volume'], events: ['fill-zero-volume', 'fill-missing-volume']},
  F10: {instants: V1_FIXTURE.boundaryInstants},
  F11: {signal: 'signal-0910', fill: 'fill-a1'},
  F12: {plan: 'plan-point-b-preopen', fill: 'fill-point-b'},
  F13: {event: 'fill-a1'},
  F14: {decision: 'decision-present'},
  F15: {decision: 'decision-missing', event: 'fill-no-reason'},
  F16: {provenance: [provenance('restored-scenario', 'restored'), p('synthetic-scenario')],
    coverage: {expectedSessions: 2, verifiedObservedSessions: 0, missingSessions: 0, state: 'ineligible',
      onReturnPct: null, differencePctPoints: null, evidenceRefs: []}},
  F17: {coverage: V1_FIXTURE.coverage},
  F18: {decision: 'decision-after-asof', evidence: 'evidence-after-asof'},
  F19: {feedEvents: V1_FIXTURE.feedEvents},
  F20: {quote: V1_FIXTURE.staleQuote},
  F21: {dateRangeDays: 400, rowLimit: 1201},
  F22: {quote: V1_FIXTURE.closedQuote, bar: 'bar-0914-partial'},
  F23: {requestedSymbol: V1_FIXTURE.symbol, quote: V1_FIXTURE.quoteForPreviousSymbol},
  F24: {methodAttempts: ['POST', 'PATCH', 'PUT', 'DELETE']},
  F25: {externalFetch: 'blocked-by-csp', writeRoute: 'blocked-by-method-policy'},
  F26: {closeOnlySeries: V1_FIXTURE.closeOnlySeries},
};

export function findEvent(eventId) {
  return V1_FIXTURE.events.find(item => item.eventId === eventId) ?? null;
}

export function findBar(barId) {
  return V1_FIXTURE.candleSeries.bars.find(item => item.barId === barId) ?? null;
}

export function withPerformanceRecord(overrides = {}) {
  return {...V1_FIXTURE.coverage, ...overrides};
}

export function fixtureRun({eventsState = 'recorded', events = V1_FIXTURE.events} = {}) {
  return {
    runId: 'run-synthetic-001', symbol: V1_FIXTURE.symbol, venue: V1_FIXTURE.venue,
    policyVersion: 'policy-synthetic-v1', datasetId: 'dataset-synthetic-v1',
    createdAt: fixtureAt, state: 'synthetic', events, eventsState,
    orders: V1_FIXTURE.orders,
    decisions: V1_FIXTURE.decisions, orderPlans: V1_FIXTURE.orderPlans, coverage: V1_FIXTURE.coverage,
    provenance: p('run-synthetic-001'),
  };
}
