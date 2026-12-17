import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {
  normalizeAgentDecisions,
  normalizeAgentOrderPlans,
  normalizeCloseOnlySeries,
  normalizeMarketIntelligence,
  normalizeMinuteDataset,
  normalizePointBReplay,
  normalizePointBReplayFill,
  normalizeSimulationRunDetail,
  normalizeSimulationRunEvents,
  normalizeSimulationRunList,
  prepareReadOperation,
  validateAdapterPayload,
} from '../adapters/index.mjs';
import {FIXTURE_CASES, V1_FIXTURE} from './fixtures/synthetic-review.mjs';

const legacyAgentic = JSON.parse(readFileSync(new URL('../../tests/fixtures/agentic-v1/legacy-compatibility.json', import.meta.url), 'utf8'));
const fixturePlan = V1_FIXTURE.orderPlans[0];
const timeRule = Object.freeze({
  timeZone: 'Asia/Seoul',
  semantics: 'interval_start',
  intervalSeconds: 60,
  sourceField: 'sessions[][1][][0]',
});

const event = ({id, kind = 'fill', time = '091100', ...fields}) => ({
  id,
  kind,
  date: '2026-12-14',
  time,
  side: 'buy',
  price: '99500',
  shares: '1',
  ...fields,
});

const simulationContext = {
  runId: 'run-synthetic-001',
  policyVersion: 'policy-synthetic-v1',
  datasetId: 'dataset-synthetic-v1',
  symbol: V1_FIXTURE.symbol,
  venue: V1_FIXTURE.venue,
  basis: 'point-a',
  evidenceState: 'synthetic',
  candleSeries: V1_FIXTURE.candleSeries,
};

test('F21/F24 adapter operations are compile-time GET IDs with bounded allowlisted query keys', () => {
  const allowed = prepareReadOperation('agent-decisions', 'GET', {
    ticker: '010060', start: '2026-01-01', end: '2026-01-02',
  });
  assert.equal(allowed.ok, true);
  assert.deepEqual(allowed.data, {
    sourceId: 'agent-decisions', path: '/api/agent-decisions', method: 'GET',
    query: {ticker: '010060', start: '2026-01-01', end: '2026-01-02'},
  });
  assert.equal(Object.hasOwn(allowed.data, 'url'), false);
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
    assert.equal(prepareReadOperation('agent-order-plans', method, {ticker: '010060'}).ok, false);
  }
  assert.equal(prepareReadOperation('arbitrary-url', 'GET', {}).ok, false);
  assert.equal(prepareReadOperation('agent-decisions', 'GET', {url: 'https://example.test'}).ok, false);
  assert.equal(prepareReadOperation('simulation-runs', 'GET', {
    start: '2025-01-01', end: '2026-02-05',
  }).ok, false);
  assert.equal(prepareReadOperation('agent-decisions', 'GET', {limit: 1201}).ok, false);
  assert.equal(prepareReadOperation('agent-decisions', 'GET', {ticker: '010060', mode: 'invented'}).ok, false);
  assert.equal(prepareReadOperation('agent-decisions', 'GET', {ticker: '010060', version: 'A1-v2'}).ok, false);
  assert.equal(prepareReadOperation('agent-decisions', 'GET', {ticker: '010060', version: 'A1-v2'}, {
    knownVersions: ['A1-v2'],
  }).ok, true);
  assert.equal(validateAdapterPayload('agent-decisions', Array.from({length: 1201}, () => ({}))).ok, false);
  assert.equal(validateAdapterPayload('agent-decisions', {body: 'x'.repeat(1_048_576)}).ok, false);
});

test('simulation run list stays distinct from detail and retains recorded cursor and summary', () => {
  const normalized = normalizeSimulationRunList({
    items: [{id: 'run-a', created_at: '2026-12-14T00:00:00Z', summary: {fills: 2}, favorite_at: null}],
    next: 'cursor-source-a',
  });
  assert.equal(normalized.ok, true);
  assert.deepEqual(normalized.data.items[0], {
    runId: 'run-a', createdAt: '2026-12-14T00:00:00Z', summary: {fills: 2}, favoriteAt: null,
    state: 'unverified',
    provenance: {
      sourceId: 'simulation-runs', sourceRecordId: 'run-a', origin: 'unknown', evidenceState: 'unverified',
      publishedAt: null, capturedAt: null, availableAt: null, asOf: null, contentHash: null,
    },
    sourceRecord: {id: 'run-a', created_at: '2026-12-14T00:00:00Z', summary: {fills: 2}, favorite_at: null},
  });
  assert.equal(normalized.data.next, 'cursor-source-a');
  assert.equal(normalizeSimulationRunList({id: 'run-a', result: {}}).ok, false);
});

test('F01–F04/F11/F13 simulation events preserve same-minute identities, prices, completion and per-record reasons', () => {
  const rows = [
    event({id: 'signal-0910', kind: 'signal', time: '091100', price: '100100',
      signalCompletedAt: '091100', barRef: 'bar-0910', decisionId: 'decision-present',
      reason: '합성 신호 사유 A'}),
    event({id: 'fill-a1', kind: 'fill', time: '091100', price: '99500', fillPrice: '99000', shares: '4',
      remainingQuantity: '11', orderId: 'order-a', fillId: 'fill-a1', signalEventId: 'signal-0910',
      signalCompletedAt: '091100', barRef: 'bar-0911', barEligibility: 'eligible', reason: '합성 체결 사유 A'}),
    event({id: 'fill-a2', kind: 'fill', time: '091100', price: '99500', shares: '6',
      remainingQuantity: '5', orderId: 'order-a', fillId: 'fill-a2', signalEventId: 'signal-0910',
      signalCompletedAt: '091100', barRef: 'bar-0911', barEligibility: 'eligible', reason: '합성 체결 사유 B'}),
    event({id: 'fill-b1', kind: 'fill', time: '091100', price: '99000', shares: '3',
      remainingQuantity: '0', orderId: 'order-b', fillId: 'fill-b1', signalEventId: 'signal-0910',
      signalCompletedAt: '091100', barRef: 'bar-0911', barEligibility: 'eligible', reason: '합성 체결 사유 C'}),
  ];
  const normalized = normalizeSimulationRunEvents(rows, simulationContext);
  assert.equal(normalized.ok, true, JSON.stringify(normalized.issues));
  assert.deepEqual(normalized.data.map(row => row.eventId), ['signal-0910', 'fill-a1', 'fill-a2', 'fill-b1']);
  assert.deepEqual(normalized.data.slice(1).map(row => row.occurredAt), [
    '2026-12-14T09:11:00+09:00', '2026-12-14T09:11:00+09:00', '2026-12-14T09:11:00+09:00',
  ]);
  assert.deepEqual(normalized.data.slice(1).map(row => row.orderId), ['order-a', 'order-a', 'order-b']);
  assert.deepEqual(normalized.data.slice(1).map(row => row.prices.fill), ['99500', '99500', '99000']);
  assert.deepEqual(normalized.data.slice(1).map(row => row.reason.text), [
    '합성 체결 사유 A', '합성 체결 사유 B', '합성 체결 사유 C',
  ]);
  assert.deepEqual(normalized.data.slice(1).map(row => row.reason.sourceRecordId), ['fill-a1', 'fill-a2', 'fill-b1']);
  assert.equal(normalized.data[1].sourceFields.selectedPriceField, 'price');
  assert.equal(normalized.data[1].sourceFields.alternatePrice, '99000');
  assert.ok(normalized.issues.some(item => item.code === 'SOURCE_ALIAS_CONFLICT'));
  assert.equal(normalized.data[1].signalCompletedAt, '2026-12-14T09:11:00+09:00');
});

test('F05/F06 simulation signal and expired order remain their source kinds without synthetic fills', () => {
  const normalized = normalizeSimulationRunEvents([
    event({id: 'signal-only', kind: 'signal', time: '091100', price: '99500', reason: '합성 신호'}),
    event({id: 'expired-order', kind: 'expired', time: '091200', price: '99000', orderId: 'expired-1'}),
  ], simulationContext);
  assert.equal(normalized.ok, true, JSON.stringify(normalized.issues));
  assert.deepEqual(normalized.data.map(row => row.kind), ['signal', 'expired']);
  assert.equal(normalized.data.some(row => row.kind === 'fill'), false);
});

test('F08 an unlinked fill remains in the event ledger and is not assigned to a nearby candle', () => {
  const normalized = normalizeSimulationRunEvents([
    event({id: 'fill-no-bar', time: '091600', barRef: null, fillId: 'fill-no-bar', orderId: 'order-gap'}),
  ], simulationContext);
  assert.equal(normalized.ok, true, JSON.stringify(normalized.issues));
  assert.equal(normalized.data[0].barRef, null);
  assert.ok(normalized.issues.some(item => item.code === 'FILL_BAR_UNLINKED'));
});

test('source events without IDs get display-only identity and cannot assert order, fill, or decision links', () => {
  const normalized = normalizeSimulationRunEvents([
    event({id: undefined, time: '091100', orderId: 'order-a', fillId: 'fill-a1', decisionId: 'decision-present',
      signalEventId: 'signal-0910', planId: 'plan-point-b-preopen', barRef: 'bar-0911', reason: '합성 미연결 사유'}),
  ], simulationContext);
  assert.equal(normalized.data[0].identityState, 'derived-display-only');
  assert.match(normalized.data[0].eventId, /^derived-display-only:/);
  assert.equal(normalized.data[0].orderId, null);
  assert.equal(normalized.data[0].fillId, null);
  assert.deepEqual(normalized.data[0].sourceLinks, {
    orderId: 'order-a', fillId: 'fill-a1', decisionId: 'decision-present',
    planId: 'plan-point-b-preopen', signalEventId: 'signal-0910',
  });
  assert.equal(normalized.data[0].reason, null);
  assert.equal(normalized.data[0].sourceFields.rawReason, '합성 미연결 사유');
  assert.ok(normalized.issues.some(item => item.code === 'REASON_SOURCE_UNVERIFIED'));
});

test('F12/F13 Point B fills use only fillPrice, qty, and minute and require their recorded plan', () => {
  const normalized = normalizePointBReplayFill({
    id: 'fill-point-b', date: '2026-12-14', minute: '090100', time: '090200',
    side: 'buy', fillPrice: '100200', price: '99000', qty: '2', shares: '8',
    orderId: 'order-point-b', fillId: 'fill-point-b', planId: fixturePlan.planId,
    decisionId: fixturePlan.decisionId, barRef: 'bar-0901',
  }, {
    ...simulationContext,
    orderPlans: [fixturePlan],
  });
  assert.equal(normalized.ok, true, JSON.stringify(normalized.issues));
  assert.equal(normalized.data.basis, 'point-b');
  assert.equal(normalized.data.occurredAt, '2026-12-14T09:01:00+09:00');
  assert.equal(normalized.data.prices.fill, '100200');
  assert.equal(normalized.data.quantity, '2');
  assert.equal(normalized.data.sourceFields.selectedPriceField, 'fillPrice');
  assert.ok(normalized.issues.some(item => item.code === 'SOURCE_ALIAS_CONFLICT'));

  const missingPlan = normalizePointBReplayFill({
    id: 'fill-point-b-no-plan', date: '2026-12-14', minute: '090100', fillPrice: '100200', qty: '2',
  }, simulationContext);
  assert.equal(missingPlan.ok, false);
  assert.equal(missingPlan.data.planId, null);
  assert.ok(missingPlan.issues.some(item => item.code === 'POINT_B_PLAN_REQUIRED'));
});

test('F09/F10 minute adapter needs an explicit source time rule and preserves KST boundaries and volume states', () => {
  const dataset = {
    version: 1,
    ticker: V1_FIXTURE.symbol,
    validationStart: '2026-12-14',
    sessions: [
      ['2026-12-13', [['235900', 100, 101, 99, 100, 0]]],
      ['2026-12-14', [['090000', 100, 101, 99, 100, null]]],
    ],
  };
  assert.equal(normalizeMinuteDataset(dataset, {evidenceState: 'synthetic'}).ok, false);
  const normalized = normalizeMinuteDataset(dataset, {
    venue: 'SYNTHETIC-KRX', datasetId: 'dataset-synthetic-v1', evidenceState: 'synthetic', timeRule,
  });
  assert.equal(normalized.ok, true, JSON.stringify(normalized.issues));
  const [beforeMidnight, afterMidnight] = normalized.data.bars;
  assert.equal(beforeMidnight.startAt, '2026-12-13T23:59:00+09:00');
  assert.equal(beforeMidnight.endAt, '2026-12-14T00:00:00+09:00');
  assert.deepEqual([beforeMidnight.volume, beforeMidnight.volumeState], ['0', 'known']);
  assert.deepEqual([afterMidnight.volume, afterMidnight.volumeState], [null, 'missing']);
  assert.deepEqual([beforeMidnight.completeness, beforeMidnight.identityState], ['unknown', 'derived-display-only']);
  assert.equal(normalized.data.gaps.length, 0);
  assert.equal(normalized.data.gapCoverage, 'unverified');
});

test('minute input order is preserved and an out-of-order tuple is reported instead of sorted', () => {
  const normalized = normalizeMinuteDataset({
    version: 1, ticker: V1_FIXTURE.symbol, validationStart: '2026-12-14',
    sessions: [['2026-12-14', [
      ['090100', 100, 101, 99, 100, 1],
      ['090000', 100, 101, 99, 100, 1],
    ]]],
  }, {venue: 'SYNTHETIC-KRX', datasetId: 'dataset-synthetic-v1', evidenceState: 'synthetic', timeRule});
  assert.equal(normalized.ok, false);
  assert.deepEqual(normalized.data.bars.map(row => row.sourceTime.raw), ['090100', '090000']);
  assert.ok(normalized.issues.some(item => item.code === 'BAR_OUT_OF_ORDER'));
});

test('F26 close-only points remain close series and OHLC candle conversion is rejected', () => {
  const closeOnly = normalizeCloseOnlySeries(FIXTURE_CASES.F26.closeOnlySeries);
  assert.equal(closeOnly.ok, true, JSON.stringify(closeOnly.issues));
  assert.deepEqual(closeOnly.data.points.map(point => point.close), ['99700']);
  assert.equal(normalizeCloseOnlySeries({...FIXTURE_CASES.F26.closeOnlySeries, bars: []}).ok, false);
});

test('A1 decision rows without source-ID run links stay source-only; ticker and date do not join them', () => {
  const normalized = normalizeAgentDecisions([legacyAgentic.a1], {evidenceState: 'synthetic'});
  assert.equal(normalized.ok, true);
  assert.equal(normalized.data.records.length, 0);
  assert.equal(normalized.data.unlinked.length, 1);
  assert.equal(normalized.data.unlinked[0].sourceRecord.opinion.rationale, 'fixture');
  assert.equal(normalized.data.unlinked[0].sourceRecord.target_date, '2026-12-11');
  assert.equal(normalized.data.unlinked[0].linkState, 'identity_missing');
  assert.ok(normalized.issues.some(item => item.code === 'DECISION_IDENTITY_MISSING'));
});

test('F14 linked Agentic decision preserves exact unchanged differences and does not turn observed mode into ON', () => {
  const row = {
    id: 'decision-source-1',
    decisionId: 'decision-source-1',
    runId: 'run-synthetic-001',
    policyHash: 'a'.repeat(64),
    mode: 'observed',
    as_of: '2026-12-11T08:30:00+09:00',
    sent_at: '2026-12-11T08:30:01+09:00',
    completed_at: '2026-12-11T08:30:02+09:00',
    opinion: {action: 'WAIT', rationale: '기록된 합성 사유', evidence_ids: ['macro:fixture']},
    evidence: [{id: 'macro:fixture'}],
    differences: [{field: 'entryFactor', unit: 'ratio', before: '1', after: '1', status: 'unchanged',
      evidenceRefs: ['macro:fixture'], sourceRecordIds: ['decision-source-1']}],
  };
  const normalized = normalizeAgentDecisions([row], {evidenceState: 'synthetic'});
  assert.equal(normalized.ok, true, JSON.stringify(normalized.issues));
  const [decision] = normalized.data.records;
  assert.equal(decision.mode, null);
  assert.equal(decision.sourceMode, 'observed');
  assert.equal(decision.action, 'WAIT');
  assert.equal(decision.reason.text, '기록된 합성 사유');
  assert.equal(decision.reason.sourceRecordId, 'decision-source-1');
  assert.deepEqual(decision.differences[0], {
    field: 'entryFactor', unit: 'ratio', before: '1', after: '1', status: 'unchanged',
    evidenceRefs: ['macro:fixture'], sourceRecordIds: ['decision-source-1'], sourceId: 'agent-decisions',
  });
});

test('F15 a recorded missing Agentic decision and rationale remain null', () => {
  const normalized = normalizeAgentDecisions([{
    id: 'decision-missing-source', decisionId: 'decision-missing', runId: 'run-synthetic-001',
    recordState: 'missing', mode: null, as_of: null, sent_at: null, completed_at: null,
    opinion: null, evidence: [],
  }], {evidenceState: 'missing'});
  assert.equal(normalized.ok, true, JSON.stringify(normalized.issues));
  const [decision] = normalized.data.records;
  assert.equal(decision.recordState, 'missing');
  assert.equal(decision.reason, null);
  assert.deepEqual(decision.differences, []);
  assert.equal(decision.provenance.sourceRecordId, null);
});

test('F16/F18 decision evidence keeps restored and synthetic provenance and excludes post-as-of evidence', () => {
  const row = {
    id: 'decision-evidence-source', decisionId: 'decision-evidence', runId: 'run-synthetic-001',
    mode: 'on', as_of: '2026-12-14T09:00:00+09:00', sent_at: '2026-12-14T09:00:01+09:00',
    completed_at: '2026-12-14T09:00:02+09:00',
    opinion: {action: 'ALLOW', rationale: '합성', evidence_ids: ['restored-ref', 'synthetic-ref', 'late-ref']},
    evidence: [
      {id: 'restored-ref', reconstructed: true, availableAt: '2026-12-14T08:30:00+09:00'},
      {id: 'synthetic-ref', evidenceState: 'synthetic', availableAt: '2026-12-14T08:40:00+09:00'},
      {id: 'late-ref', availableAt: '2026-12-14T09:05:00+09:00'},
    ],
  };
  const normalized = normalizeAgentDecisions([row], {evidenceState: 'synthetic'});
  assert.equal(normalized.ok, true, JSON.stringify(normalized.issues));
  const [decision] = normalized.data.records;
  assert.deepEqual(decision.usableEvidence, ['restored-ref', 'synthetic-ref']);
  assert.deepEqual(decision.sourceEvidence.map(item => item.id), ['restored-ref', 'synthetic-ref', 'late-ref']);
  assert.deepEqual(normalized.issues.map(item => item.code), ['EVIDENCE_AFTER_ASOF']);

  const replay = normalizePointBReplay(V1_FIXTURE.pointBReplay, {
    resultId: 'result-synthetic-unverified', evidenceState: 'synthetic',
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.data.onEligibility, 'UNVERIFIED');
  assert.equal(replay.data.on.netPct, null);
  assert.equal(replay.data.differencePctPoints, null);
  assert.equal(replay.data.provenance.evidenceState, 'synthetic');
});

test('F17 Point B replay retains 62-session unverified coverage and nullable ON values verbatim', () => {
  const normalized = normalizePointBReplay({
    resultId: 'result-62-unverified', ticker: V1_FIXTURE.symbol,
    onEligibility: 'UNVERIFIED',
    coverage: {expected: 62, observed: null, simulated: null, missing: null, status: 'UNVERIFIED'},
    off: {netPct: '8.2', orders: 12, completed: 8},
    on: {netPct: null, orders: null, completed: null},
    differencePctPoints: null,
    daily: [],
  }, {evidenceState: 'synthetic'});
  assert.equal(normalized.ok, true);
  assert.equal(normalized.data.coverage.expected, 62);
  assert.equal(normalized.data.on.netPct, null);
  assert.equal(normalized.data.differencePctPoints, null);
  assert.deepEqual(normalized.data.displayPerformance, {
    state: 'unverified', onReturnPct: null, differencePctPoints: null,
  });
  assert.equal(normalized.issues.some(item => item.code === 'POINT_B_ON_RETURN_NOT_OBSERVED'), false);
  const syntheticValue = normalizePointBReplay({
    onEligibility: 'UNVERIFIED', coverage: {}, off: {}, on: {netPct: '0'},
  }, {evidenceState: 'synthetic'});
  assert.equal(syntheticValue.data.on.netPct, '0');
  assert.equal(syntheticValue.data.displayPerformance.onReturnPct, null);
  assert.ok(syntheticValue.issues.some(item => item.code === 'POINT_B_ON_RETURN_NOT_OBSERVED'));
});

test('F12 agent order-plan summaries remain unlinked without a recorded plan/run identity', () => {
  const normalized = normalizeAgentOrderPlans([{
    ticker: '010060', target_date: '2026-12-11', mode: 'observed',
    version: 'point-a-l4:fixture', action: 'ALLOW', completed_at: '2026-12-11T09:00:00+09:00',
  }], {evidenceState: 'synthetic'});
  assert.equal(normalized.ok, true);
  assert.equal(normalized.data.plans.length, 0);
  assert.equal(normalized.data.unlinked.length, 1);
  assert.equal(normalized.data.unlinked[0].sourceRecord.target_date, '2026-12-11');
  assert.ok(normalized.issues.some(item => item.code === 'ORDER_PLAN_IDENTITY_MISSING'));
});

test('a detail plan maps only recorded order fields and links through its exact source ID', () => {
  const normalized = normalizeAgentOrderPlans([{
    id: 'plan-source-1', ticker: 'SYNTH-KR-001', target_date: '2026-12-14',
    basis: 'point-b', side: 'buy', action: 'ALLOW', orderPrice: '99000', quantity: '2',
    opinion: {rationale: '합성 장전 계획', evidence_ids: ['evidence-plan-fixture']},
  }], {
    evidenceState: 'synthetic',
    links: [{sourceRecordId: 'plan-source-1', planId: fixturePlan.planId, runId: fixturePlan.runId,
      decisionId: fixturePlan.decisionId, policyVersion: fixturePlan.policyVersion,
      venue: fixturePlan.venue, basis: fixturePlan.basis}],
  });
  assert.equal(normalized.ok, true, JSON.stringify(normalized.issues));
  const [plan] = normalized.data.plans;
  assert.equal(plan.planId, fixturePlan.planId);
  assert.equal(plan.runId, fixturePlan.runId);
  assert.equal(plan.basis, 'point-b');
  assert.equal(plan.orderPrice, '99000');
  assert.equal(plan.quantity, '2');
  assert.equal(plan.reason.sourceField, 'opinion.rationale');
  assert.equal(plan.reason.sourceRecordId, 'plan-source-1');
});

test('F22 Market Intelligence missing report and archive remain missing, not false or zero', () => {
  const normalized = normalizeMarketIntelligence(V1_FIXTURE.marketIntelligence, {
    symbol: V1_FIXTURE.symbol, evidenceState: 'missing',
  });
  assert.equal(normalized.ok, true, JSON.stringify(normalized.issues));
  assert.equal(normalized.data.availability, 'missing');
  assert.equal(normalized.data.report, null);
  assert.equal(normalized.data.archive, null);
  assert.equal(normalized.data.fieldStates.report, 'missing');
  assert.equal(normalized.data.fieldStates.macro, 'missing');
  assert.equal(normalized.data.provenance.evidenceState, 'missing');
});

test('F26 rejects close-only source records that carry a candle property', () => {
  const normalized = normalizeCloseOnlySeries({...FIXTURE_CASES.F26.closeOnlySeries, bars: []});
  assert.equal(normalized.ok, false);
  assert.equal(normalized.data, null);
  assert.ok(normalized.issues.some(item => item.code === 'CLOSE_ONLY_HAS_CANDLES'));
});

test('simulation run detail keeps trades opaque and does not turn them into a price/time-linked event', () => {
  const detail = {
    id: 'run-synthetic-001', created_at: '2026-12-14T09:20:00+09:00',
    summary: {fills: 0}, result: {version: 2, ticker: V1_FIXTURE.symbol, datasetId: 'dataset-synthetic-v1',
      events: [], trades: [{entryPrice: '100', exitPrice: null, date: '2026-12-14'}], orders: []},
  };
  const normalized = normalizeSimulationRunDetail(detail, {
    venue: V1_FIXTURE.venue, policyVersion: 'policy-synthetic-v1', basis: 'point-a', evidenceState: 'synthetic',
  });
  assert.equal(normalized.ok, true, JSON.stringify(normalized.issues));
  assert.deepEqual(normalized.data.events, []);
  assert.deepEqual(normalized.data.sourceTrades, detail.result.trades);
  assert.equal(normalized.data.coverage.state, 'unverified');
  assert.ok(normalized.issues.some(item => item.code === 'RUN_TRADES_UNMAPPED'));
});

test('simulation run detail preserves a missing event ledger separately from an explicit empty ledger', () => {
  const base = {
    id: 'run-synthetic-001', created_at: '2026-12-14T09:20:00+09:00',
    summary: {}, result: {version: 2, ticker: V1_FIXTURE.symbol, datasetId: 'dataset-synthetic-v1', orders: []},
  };
  const context = {
    venue: V1_FIXTURE.venue, policyVersion: 'policy-synthetic-v1', basis: 'point-a', evidenceState: 'synthetic',
  };
  const missing = normalizeSimulationRunDetail(base, context);
  const empty = normalizeSimulationRunDetail({...base, result: {...base.result, events: []}}, context);
  const unknown = normalizeSimulationRunDetail({...base, result: {...base.result, events: null}}, context);

  assert.equal(missing.ok, true, JSON.stringify(missing.issues));
  assert.deepEqual(missing.data.events, []);
  assert.equal(missing.data.eventsState, 'missing');
  assert.ok(missing.issues.some(item => item.code === 'RUN_EVENTS_MISSING'));
  assert.equal(empty.ok, true, JSON.stringify(empty.issues));
  assert.deepEqual(empty.data.events, []);
  assert.equal(empty.data.eventsState, 'recorded');
  assert.equal(empty.issues.some(item => item.code === 'RUN_EVENTS_MISSING'), false);
  assert.equal(unknown.ok, true, JSON.stringify(unknown.issues));
  assert.deepEqual(unknown.data.events, []);
  assert.equal(unknown.data.eventsState, 'unknown');
  assert.ok(unknown.issues.some(item => item.code === 'RUN_EVENTS_UNKNOWN'));
  assert.equal(unknown.issues.some(item => item.code === 'RUN_EVENTS_MISSING'), false);
});
