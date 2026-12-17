import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {
  CONTRACT_VERSION, LEGACY_HASH_ROUTES, TAB_IDS, canLinkRecords, exchangeDate, isCurrentSymbolResponse,
  recordedReason, usableEvidenceForDecision, validateAgentDecision,
  validateAgenticCoverage, validateBoundedRange, validateCandleSeries, validateCloseSeries,
  validateFeedEvents, validateMarketIntelligence, validateOrderPlan, validateQuoteSnapshot,
  resolveLegacyHash, validateRouteState, validateTradeEvents, validateWatchlist,
} from '../contracts/contract.mjs';
import {validateAdapterRequest} from '../contracts/adapter-request.mjs';
import vectors from './fixtures/acceptance-v1.json' with {type: 'json'};
import {FIXTURE_CASES, V1_FIXTURE, findBar, findEvent} from './fixtures/synthetic-review.mjs';

const byId = id => vectors.vectors.find(vector => vector.id === id);
const event = id => findEvent(id);

test('S0 freezes one v1 contract and all five future tabs without adding screen implementation', () => {
  assert.equal(CONTRACT_VERSION, 'prism-gui-v1');
  assert.deepEqual(TAB_IDS, ['live-status', 'live-policy', 'paper-policy', 'market-intelligence', 'agentic-decision']);
  assert.equal(vectors.contractVersion, CONTRACT_VERSION);
  assert.equal(vectors.fixtureState, 'synthetic');
  assert.equal(vectors.vectors.length, 26);
  assert.deepEqual(vectors.vectors.map(item => item.id), Array.from({length: 26}, (_, index) => `F${String(index + 1).padStart(2, '0')}`));
  const schema = JSON.parse(readFileSync(new URL('../contracts/schema.v1.json', import.meta.url), 'utf8'));
  assert.equal(schema.$id, 'https://prism.local/contracts/gui/v1/schema.json');
  assert.ok(schema.$defs.TradeEvent);
  assert.ok(schema.$defs.AgentDecision);
  assert.ok(schema.$defs.RunDetail.required.includes('eventsState'));
  assert.deepEqual(schema.$defs.EventLedgerState.enum, ['recorded', 'missing', 'unknown']);
  assert.equal(Object.keys(LEGACY_HASH_ROUTES).length, 9);
  assert.deepEqual(resolveLegacyHash('#paper-trading'), {tabId: 'paper-policy', subview: 'runs'});
  assert.deepEqual(resolveLegacyHash('#market-intelligence'), {tabId: 'market-intelligence', subview: null});
});

test('F01 normal candle and buy/sell events retain exact references', () => {
  const vector = byId('F01');
  assert.match(vector.expected, /exact candle/);
  assert.equal(validateCandleSeries(FIXTURE_CASES.F01.series).valid, true);
  const selected = FIXTURE_CASES.F01.events.map(event);
  assert.deepEqual(selected.map(item => item.side), ['buy', 'sell']);
  assert.deepEqual(selected.map(item => item.barRef), ['bar-0911', 'bar-0914-partial']);
  assert.equal(validateTradeEvents(V1_FIXTURE.events, V1_FIXTURE.candleSeries, V1_FIXTURE.orderPlans).valid, true);
});

test('F02 retains three same-minute fills as three distinct selectable events', () => {
  assert.match(byId('F02').expected, /All three/);
  const fills = FIXTURE_CASES.F02.events.map(event);
  assert.equal(fills.length, 3);
  assert.equal(new Set(fills.map(item => item.eventId)).size, 3);
  assert.equal(new Set(fills.map(item => item.occurredAt)).size, 1);
});

test('F03 does not collapse same-time same-price fills from separate orders', () => {
  const [first, second] = FIXTURE_CASES.F03.events.map(event);
  assert.equal(first.occurredAt, second.occurredAt);
  assert.equal(first.prices.fill, second.prices.fill);
  assert.notEqual(first.orderId, second.orderId);
  assert.notEqual(first.fillId, second.fillId);
});

test('F04 each same-minute fill preserves only its own recorded reason', () => {
  const fills = FIXTURE_CASES.F04.events.map(event);
  assert.deepEqual(fills.map(item => item.reason?.text), ['합성 체결 사유 A', '합성 체결 사유 B', '합성 체결 사유 C']);
  assert.deepEqual(fills.map(item => item.reason?.sourceRecordId), ['fixture:fill-a1', 'fixture:fill-a2', 'fixture:fill-b1']);
  assert.ok(fills.every(item => item.reason.sourceField && item.reason.sourceRecordId));
});

test('F05 a signal without a linked fill does not synthesize a fill', () => {
  const signalId = FIXTURE_CASES.F05.events[0];
  const related = V1_FIXTURE.events.filter(item => item.signalEventId === signalId);
  assert.equal(event(signalId).kind, 'signal');
  assert.equal(related.filter(item => item.kind === 'fill').length, 0);
});

test('F06 an expired order is never rendered as a fill', () => {
  const expired = event(FIXTURE_CASES.F06.events[0]);
  assert.equal(expired.kind, 'expired');
  assert.equal(V1_FIXTURE.events.some(item => item.orderId === expired.orderId && item.kind === 'fill'), false);
});

test('F07 partial fills retain each fill quantity and recorded remainder', () => {
  const order = V1_FIXTURE.orders.find(item => item.orderId === FIXTURE_CASES.F07.orderId);
  const fills = FIXTURE_CASES.F07.events.map(event);
  assert.deepEqual(fills.map(item => item.quantity), ['4', '6']);
  assert.deepEqual(fills.map(item => item.remainingQuantity), ['11', '5']);
  assert.equal(order.filledQuantity, '10');
  assert.equal(order.remainingQuantity, '5');
});

test('F08 a fill with no exact bar stays in the ledger and is never moved to a nearby bar', () => {
  const fill = event(FIXTURE_CASES.F08.events[0]);
  assert.equal(fill.kind, 'fill');
  assert.equal(fill.barRef, null);
  const check = validateTradeEvents([fill], V1_FIXTURE.candleSeries, []);
  assert.equal(check.valid, true);
  assert.ok(check.warnings.some(item => item.code === 'FILL_BAR_UNLINKED'));
});

test('F09 known zero volume differs from missing volume and neither implies eligibility', () => {
  const [zero, missing] = FIXTURE_CASES.F09.bars.map(id => findBar(id));
  assert.deepEqual([zero.volume, zero.volumeState], ['0', 'known']);
  assert.deepEqual([missing.volume, missing.volumeState], [null, 'missing']);
  for (const id of FIXTURE_CASES.F09.events) assert.equal(event(id).barEligibility, 'unknown');
  assert.equal(validateCandleSeries(V1_FIXTURE.candleSeries).valid, true);
});

test('F10 session date follows Asia/Seoul through the UTC/KST midnight boundary', () => {
  assert.deepEqual(FIXTURE_CASES.F10.instants.map(item => exchangeDate(item.occurredAt, 'Asia/Seoul')),
    ['2026-12-13', '2026-12-14']);
  assert.deepEqual(FIXTURE_CASES.F10.instants.map(item => item.sessionDate), ['2026-12-13', '2026-12-14']);
});

test('F11 Point A signal closes before the fill is placed on the subsequent candle', () => {
  const signal = event(FIXTURE_CASES.F11.signal);
  const fill = event(FIXTURE_CASES.F11.fill);
  const signalBar = findBar(signal.barRef);
  const fillBar = findBar(fill.barRef);
  assert.equal(signal.signalCompletedAt, signalBar.endAt);
  assert.ok(Date.parse(fillBar.startAt) >= Date.parse(signalBar.endAt));
  assert.equal(validateTradeEvents([signal, ...V1_FIXTURE.events.filter(item => item.signalEventId === signal.eventId)],
    V1_FIXTURE.candleSeries, V1_FIXTURE.orderPlans).valid, true);
});

test('F12 Point B keeps its preopen plan separate from a later simulated fill', () => {
  const plan = V1_FIXTURE.orderPlans.find(item => item.planId === FIXTURE_CASES.F12.plan);
  const fill = event(FIXTURE_CASES.F12.fill);
  assert.equal(validateOrderPlan(plan).valid, true);
  assert.ok(Date.parse(plan.createdAt) < Date.parse(plan.activeAt));
  assert.ok(Date.parse(plan.activeAt) < Date.parse(fill.occurredAt));
  assert.equal(fill.planId, plan.planId);
  assert.equal(fill.kind, 'fill');
  assert.equal(fill.signalEventId, null);
  assert.equal(validateTradeEvents([fill], V1_FIXTURE.candleSeries, [plan]).valid, true);
});

test('F13 signal, order, accepted, reference, fill and cost values remain separate', () => {
  const fill = event(FIXTURE_CASES.F13.event);
  assert.deepEqual(fill.prices, {
    signal: '100100', order: '100000', acceptedOrder: '99950', reference: '99500',
    fill: '99500', slippage: '0', fee: '3.98', tax: '0',
  });
  assert.notEqual(fill.prices.order, fill.prices.fill);
});

test('F14 Agentic unchanged value is displayed only from a recorded diff', () => {
  const decision = V1_FIXTURE.decisions.find(item => item.decisionId === FIXTURE_CASES.F14.decision);
  assert.equal(validateAgentDecision(decision).valid, true);
  assert.deepEqual(decision.differences[0], {
    field: 'entryFactor', unit: 'ratio', before: '1', after: '1', status: 'unchanged',
    evidenceRefs: ['evidence-fixture-a'], sourceRecordIds: ['fixture:decision-present'],
  });
});

test('F15 a missing decision and missing reason remain null without borrowing nearby text', () => {
  const decision = V1_FIXTURE.decisions.find(item => item.decisionId === FIXTURE_CASES.F15.decision);
  const fill = event(FIXTURE_CASES.F15.event);
  assert.equal(validateAgentDecision(decision).valid, true);
  assert.equal(decision.recordState, 'missing');
  assert.equal(decision.reason, null);
  assert.equal(recordedReason(fill), null);
  assert.notEqual(V1_FIXTURE.decisions[0].reason.text, null);
});

test('F16 restored and synthetic inputs stay separate and cannot claim measured ON performance', () => {
  const [restored, synthetic] = FIXTURE_CASES.F16.provenance;
  assert.equal(restored.evidenceState, 'restored');
  assert.equal(restored.origin, 'restored_archive');
  assert.equal(synthetic.evidenceState, 'synthetic');
  assert.equal(synthetic.origin, 'synthetic_fixture');
  assert.equal(validateAgenticCoverage(FIXTURE_CASES.F16.coverage).valid, true);
  assert.equal(FIXTURE_CASES.F16.coverage.onReturnPct, null);
});

test('F17 the 62-session case stays explicitly unverified with null ON return and delta', () => {
  const coverage = FIXTURE_CASES.F17.coverage;
  assert.equal(coverage.expectedSessions, 62);
  assert.equal(coverage.state, 'unverified');
  assert.equal(coverage.onReturnPct, null);
  assert.equal(coverage.differencePctPoints, null);
  assert.equal(validateAgenticCoverage(coverage).valid, true);
  assert.equal(Object.hasOwn(V1_FIXTURE, 'verified62DayOnReturn'), false);
});

test('F18 evidence published after the decision as-of time is not usable for that decision', () => {
  const decision = V1_FIXTURE.decisions.find(item => item.decisionId === FIXTURE_CASES.F18.decision);
  const evidence = V1_FIXTURE.evidence.find(item => item.evidenceId === FIXTURE_CASES.F18.evidence);
  const usable = usableEvidenceForDecision(decision, [evidence]);
  assert.equal(usable.items.length, 0);
  assert.ok(usable.issues.some(item => item.code === 'EVIDENCE_AFTER_ASOF'));
});

test('F19 feed arrival order is preserved while regressed and repeated sequences are flagged', () => {
  const before = V1_FIXTURE.feedEvents.map(item => item.feedEventId);
  const check = validateFeedEvents(V1_FIXTURE.feedEvents);
  assert.equal(check.valid, true);
  assert.ok(check.warnings.some(item => item.code === 'FEED_OUT_OF_ORDER'));
  assert.ok(check.warnings.some(item => item.code === 'FEED_DUPLICATE_SEQUENCE'));
  assert.deepEqual(V1_FIXTURE.feedEvents.map(item => item.feedEventId), before);
});

test('F20 stale quote keeps stale state instead of being treated as current', () => {
  const quote = FIXTURE_CASES.F20.quote;
  assert.equal(validateQuoteSnapshot(quote, V1_FIXTURE.symbol).valid, true);
  assert.equal(quote.state, 'stale');
  assert.ok(Date.parse(quote.receivedAt) > Date.parse(quote.exchangeAt));
});

test('F21 oversized date ranges and row counts fail before adapter dispatch', () => {
  const tooWide = validateBoundedRange({from: '2025-01-01', to: '2026-02-05'}, {maxDateRangeDays: 370});
  const tooMany = validateBoundedRange({limit: 1201}, {maxRows: 1200});
  assert.ok(tooWide.errors.some(item => item.code === 'RANGE_TOO_LARGE'));
  assert.ok(tooMany.errors.some(item => item.code === 'ROW_LIMIT_EXCEEDED'));
});

test('F22 market-closed and partial-candle state remain explicit', () => {
  assert.equal(validateQuoteSnapshot(FIXTURE_CASES.F22.quote, V1_FIXTURE.symbol).valid, true);
  assert.equal(FIXTURE_CASES.F22.quote.state, 'market_closed');
  assert.equal(findBar(FIXTURE_CASES.F22.bar).completeness, 'partial');
});

test('F23 a delayed response for an old symbol cannot replace the current selection', () => {
  const {requestedSymbol, quote} = FIXTURE_CASES.F23;
  assert.equal(isCurrentSymbolResponse(requestedSymbol, quote.symbol), false);
  assert.ok(validateQuoteSnapshot(quote, requestedSymbol).errors.some(item => item.code === 'QUOTE_SYMBOL_MISMATCH'));
});

test('F24 only exact allowlisted GET adapter operations pass', () => {
  for (const method of FIXTURE_CASES.F24.methodAttempts) assert.equal(validateAdapterRequest('agent-order-plans', method, {ticker: '010060'}).valid, false);
  assert.equal(validateAdapterRequest('agent-decisions', 'GET', {ticker: '010060', start: '2026-01-01', end: '2026-01-02'}).valid, true);
  assert.equal(validateAdapterRequest('arbitrary-url', 'GET', {}).valid, false);
});

test('F25 staging routes and runtime policy reject writes and outside-origin requests', () => {
  assert.equal(FIXTURE_CASES.F25.writeRoute, 'blocked-by-method-policy');
  assert.equal(FIXTURE_CASES.F25.externalFetch, 'blocked-by-csp');
  const html = readFileSync(new URL('../staging/index.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../staging/app.mjs', import.meta.url), 'utf8');
  assert.match(html, /src="\/app\.mjs"/);
  assert.doesNotMatch(html, /<script[^>]+https?:\/\//i);
  assert.doesNotMatch(app, /fetch\(\s*['"]https?:\/\//i);
});

test('F26 close-only data remains a close series and cannot be converted into candles', () => {
  const series = FIXTURE_CASES.F26.closeOnlySeries;
  assert.equal(validateCloseSeries(series).valid, true);
  assert.equal(validateCandleSeries(series).valid, false);
  assert.ok(validateCloseSeries({...series, bars: []}).errors.some(item => item.code === 'CLOSE_SERIES_HAS_CANDLES'));
});

test('fixture-only normalized resources keep explicit missing states', () => {
  assert.equal(validateWatchlist(V1_FIXTURE.watchlist).valid, true);
  assert.equal(validateMarketIntelligence(V1_FIXTURE.marketIntelligence).valid, true);
  assert.equal(V1_FIXTURE.marketIntelligence.availability, 'missing');
  assert.equal(V1_FIXTURE.marketIntelligence.report, null);
  assert.equal(canLinkRecords({identityState: 'derived-display-only'}), false);
  assert.equal(canLinkRecords({identityState: 'source'}), true);
  assert.equal(validateRouteState({tabId: 'paper-policy', symbol: null, policyVersion: null, runId: null,
    sessionDate: null, eventId: null, timeframe: null, mode: null, subview: 'runs'}).valid, true);
});
