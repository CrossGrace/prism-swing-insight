import {
  validateTradeEvents,
  validateOrderPlan,
} from '../contracts/contract.mjs';
import {
  adapterResult,
  addValidation,
  exactDecimal,
  exactSourceId,
  eventInstant,
  issue,
  provenance,
  validateAdapterPayload,
  venueTimeZone,
} from './common.mjs';

const kinds = new Set(['signal', 'submitted', 'accepted', 'fill', 'cancelled', 'expired', 'rejected']);
const sides = new Set(['buy', 'sell']);
const eventStatuses = new Set(['recorded', 'missing', 'unknown', 'invalid']);
const eligibilityStates = new Set(['eligible', 'ineligible', 'unknown']);
const precisionValues = new Set(['minute', 'second', 'millisecond', 'unknown']);

function eventKind(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.toLowerCase();
  if (normalized === 'cancel') return 'cancelled';
  if (normalized === 'filled') return 'fill';
  return kinds.has(normalized) ? normalized : null;
}

function recordedReason(value, sourceId, sourceRecordId, evidenceState, path, issues) {
  if (typeof value === 'string') {
    if (!value.trim()) return null;
    if (!sourceRecordId) {
      issues.push(issue('REASON_SOURCE_UNVERIFIED', path,
        'Recorded reason text is retained in the source fields but cannot be attributed without a source record ID.', 'warning'));
      return null;
    }
    return {
      code: null,
      text: value,
      sourceField: 'reason',
      sourceRecordId,
      evidenceRefs: [],
      provenance: provenance(sourceId, {sourceRecordId, evidenceState}),
    };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const text = typeof value.text === 'string' && value.text.trim() ? value.text : null;
  const reasonSourceId = exactSourceId(value.sourceRecordId);
  if (text && (!reasonSourceId || typeof value.sourceField !== 'string' || !value.sourceField)) {
    issues.push(issue('REASON_SOURCE_UNVERIFIED', path,
      'Reason text has no explicit source field and source record ID; the canonical reason remains missing.', 'warning'));
    return null;
  }
  return {
    code: typeof value.code === 'string' ? value.code : null,
    text,
    sourceField: typeof value.sourceField === 'string' ? value.sourceField : null,
    sourceRecordId: reasonSourceId,
    evidenceRefs: Array.isArray(value.evidenceRefs) ? value.evidenceRefs.filter(item => typeof item === 'string') : [],
    provenance: provenance(sourceId, {sourceRecordId: reasonSourceId, evidenceState}),
  };
}

function hasConflictingAliases(raw, left, right, path, issues) {
  if (raw[left] !== undefined && raw[right] !== undefined
      && raw[left] !== null && raw[right] !== null && String(raw[left]) !== String(raw[right])) {
    issues.push(issue('SOURCE_ALIAS_CONFLICT', path,
      `Both ${left} and ${right} are present with different values; the source-specific field is retained.` , 'warning'));
  }
}

function normalizeEvent(raw, context, profile) {
  const issues = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return adapterResult(null, [issue('SOURCE_EVENT_INVALID', '$', 'Source event must be an object.')]);
  }
  const sourceId = profile.sourceId;
  const runId = exactSourceId(context?.runId);
  const policyVersion = exactSourceId(context?.policyVersion);
  const symbol = exactSourceId(context?.symbol);
  const venue = exactSourceId(context?.venue);
  const basis = profile.basis ?? (context?.basis === 'point-a' || context?.basis === 'point-b' ? context.basis : 'unknown');
  const identity = exactSourceId(raw.eventId) ?? exactSourceId(raw.id);
  const sessionDate = raw.sessionDate ?? raw.date ?? null;
  const timeZone = context?.timeZone ?? venueTimeZone(venue);
  const localTimeKey = profile.timeKey;
  const sourceTime = raw[localTimeKey];
  const occurredAt = eventInstant({date: sessionDate, time: sourceTime, occurredAt: raw.occurredAt}, timeZone);
  const kind = profile.kind ?? eventKind(raw.kind ?? raw.eventKind);
  const sideValue = typeof raw.side === 'string' ? raw.side.toLowerCase() : null;
  const side = sides.has(sideValue) ? sideValue : null;
  const evidenceState = context?.evidenceState ?? 'unverified';
  const sourceRecordId = identity;
  const eventId = identity ?? `derived-display-only:${runId ?? 'unlinked'}:${profile.sourceId}:${profile.index}`;

  if (!runId) issues.push(issue('RUN_ID_MISSING', '$.runId', 'Event has no explicit simulation run ID.'));
  if (!policyVersion) issues.push(issue('POLICY_VERSION_MISSING', '$.policyVersion', 'Event has no explicit policy version.'));
  if (!symbol) issues.push(issue('SYMBOL_MISSING', '$.symbol', 'Event has no explicit symbol.'));
  if (!venue) issues.push(issue('VENUE_MISSING', '$.venue', 'Event has no explicit venue.'));
  if (!['point-a', 'point-b', 'unknown'].includes(basis)) issues.push(issue('EVENT_BASIS_INVALID', '$.basis', 'Event basis is unknown.'));
  if (!kinds.has(kind)) issues.push(issue('SOURCE_EVENT_KIND_UNVERIFIED', '$.kind',
    'Source event kind is absent or unknown; the adapter will not infer a signal, order, or fill.'));
  if (!occurredAt) issues.push(issue('SOURCE_EVENT_TIME_UNVERIFIED', `$.${localTimeKey}`,
    'Source event time is missing, ambiguous, or has no verified exchange-time conversion.', 'warning'));
  if (!identity) issues.push(issue('EVENT_ID_DERIVED_DISPLAY_ONLY', '$.eventId',
    'Event identity is display-only; cross-record links are not asserted.', 'warning'));

  const prices = {signal: null, order: null, acceptedOrder: null, reference: null, fill: null, slippage: null, fee: null, tax: null};
  const selectedPriceField = profile.priceField;
  const priceSlot = kind === 'signal' ? 'signal'
    : kind === 'submitted' ? 'order'
      : kind === 'accepted' ? 'acceptedOrder'
        : kind === 'fill' ? 'fill' : null;
  if (priceSlot) prices[priceSlot] = exactDecimal(raw[selectedPriceField], `$.${selectedPriceField}`, issues);
  if (profile.id === 'simulation-runs') {
    hasConflictingAliases(raw, 'price', 'fillPrice', '$.prices', issues);
    hasConflictingAliases(raw, 'shares', 'qty', '$.quantity', issues);
    hasConflictingAliases(raw, 'time', 'minute', '$.occurredAt', issues);
  } else {
    hasConflictingAliases(raw, 'fillPrice', 'price', '$.prices', issues);
    hasConflictingAliases(raw, 'qty', 'shares', '$.quantity', issues);
    hasConflictingAliases(raw, 'minute', 'time', '$.occurredAt', issues);
  }

  const quantity = exactDecimal(raw[profile.quantityField], `$.${profile.quantityField}`, issues);
  const remainingQuantity = exactDecimal(raw.remainingQuantity, '$.remainingQuantity', issues);
  const signalCompletedAt = eventInstant({date: sessionDate, time: raw.signalCompletedAt, occurredAt: raw.signalCompletedAt}, timeZone);
  const event = {
    eventId,
    identityState: identity ? 'source' : 'derived-display-only',
    runId,
    policyVersion,
    datasetId: exactSourceId(context?.datasetId),
    symbol,
    venue,
    sessionDate,
    basis,
    kind: kinds.has(kind) ? kind : 'unknown',
    side,
    executionMode: 'simulated',
    occurredAt,
    timePrecision: precisionValues.has(raw.timePrecision) ? raw.timePrecision : (occurredAt ? 'minute' : 'unknown'),
    signalCompletedAt: signalCompletedAt ?? null,
    barRef: identity ? exactSourceId(raw.barRef) : null,
    signalEventId: identity ? exactSourceId(raw.signalEventId) : null,
    orderId: identity ? exactSourceId(raw.orderId) : null,
    fillId: identity ? exactSourceId(raw.fillId) : null,
    decisionId: identity ? exactSourceId(raw.decisionId) : null,
    planId: identity ? exactSourceId(raw.planId) : null,
    status: eventStatuses.has(raw.recordState) ? raw.recordState : 'recorded',
    quantity,
    remainingQuantity,
    prices,
    barEligibility: eligibilityStates.has(raw.barEligibility) ? raw.barEligibility : 'unknown',
    reason: recordedReason(raw.reason, sourceId, sourceRecordId, evidenceState, '$.reason', issues),
    provenance: provenance(sourceId, {sourceRecordId, evidenceState}),
    sourceFields: {
      selectedPriceField,
      selectedQuantityField: profile.quantityField,
      selectedTimeField: localTimeKey,
      rawPrice: raw[selectedPriceField] ?? null,
      alternatePrice: raw[profile.alternatePriceField] ?? null,
      rawQuantity: raw[profile.quantityField] ?? null,
      alternateQuantity: raw[profile.alternateQuantityField] ?? null,
      rawTime: raw[localTimeKey] ?? null,
      alternateTime: raw[profile.alternateTimeField] ?? null,
      rawReason: raw.reason ?? null,
      campaignId: exactSourceId(raw.campaignId),
      priceDecisionId: exactSourceId(raw.priceDecisionId),
      sourceRecord: structuredClone(raw),
    },
  };
  if (!identity) {
    event.sourceLinks = {
      orderId: exactSourceId(raw.orderId),
      fillId: exactSourceId(raw.fillId),
      decisionId: exactSourceId(raw.decisionId),
      planId: exactSourceId(raw.planId),
      signalEventId: exactSourceId(raw.signalEventId),
    };
  }
  return adapterResult(event, issues);
}

export function normalizeSimulationRunEvent(raw, context = {}) {
  return normalizeEvent(raw, context, {
    id: 'simulation-runs', sourceId: 'simulation-runs',
    priceField: 'price', alternatePriceField: 'fillPrice',
    quantityField: 'shares', alternateQuantityField: 'qty',
    timeKey: 'time', alternateTimeField: 'minute',
    basis: context.basis, index: context.index ?? 0,
  });
}

export function normalizeSimulationRunEvents(rows, context = {}) {
  if (!Array.isArray(rows)) return adapterResult(null, [issue('RUN_EVENTS_REQUIRED', '$.events', 'Simulation run events must be an array.')]);
  const issues = [];
  const events = rows.map((row, index) => {
    const result = normalizeSimulationRunEvent(row, {...context, index});
    issues.push(...result.issues.map(item => ({...item, path: `$.events[${index}]${item.path === '$' ? '' : item.path.slice(1)}`})));
    return result.data;
  });
  const check = validateTradeEvents(events, context.candleSeries ?? {bars: []}, context.orderPlans ?? []);
  addValidation(issues, check);
  return adapterResult(events, issues);
}

function normalizePointBEvent(raw, context = {}) {
  return normalizeEvent(raw, context, {
    id: 'point-b-replay', sourceId: 'point-b-replay',
    priceField: 'fillPrice', alternatePriceField: 'price',
    quantityField: 'qty', alternateQuantityField: 'shares',
    timeKey: 'minute', alternateTimeField: 'time',
    kind: 'fill', basis: 'point-b', index: context.index ?? 0,
  });
}

export function normalizePointBReplayFill(raw, context = {}) {
  const normalized = normalizePointBEvent(raw, context);
  if (!normalized.data) return normalized;
  const issues = [...normalized.issues];
  addValidation(issues, validateTradeEvents([normalized.data], context.candleSeries ?? {bars: []}, context.orderPlans ?? []));
  return adapterResult(normalized.data, issues);
}

export function normalizePointBReplayFills(rows, context = {}) {
  if (!Array.isArray(rows)) return adapterResult(null, [issue('POINT_B_FILLS_REQUIRED', '$.fills',
    'Only an explicit fills array can be normalized as Point B events.')]);
  const issues = [];
  const events = rows.map((row, index) => {
    const result = normalizePointBEvent(row, {...context, index});
    issues.push(...result.issues.map(item => ({...item, path: `$.fills[${index}]${item.path === '$' ? '' : item.path.slice(1)}`})));
    return result.data;
  });
  const check = validateTradeEvents(events, context.candleSeries ?? {bars: []}, context.orderPlans ?? []);
  addValidation(issues, check);
  return adapterResult(events, issues);
}

export function normalizeSimulationRunList(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) {
    return adapterResult(null, [issue('RUN_LIST_SHAPE_INVALID', '$',
      'Simulation run list must retain its distinct {items, next} source shape.')]);
  }
  const issues = [];
  addValidation(issues, validateAdapterPayload('simulation-runs', payload));
  const items = payload.items.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      issues.push(issue('RUN_SUMMARY_INVALID', `$.items[${index}]`, 'Run summary must be an object.'));
      return null;
    }
    return {
      runId: exactSourceId(row.id),
      createdAt: typeof row.created_at === 'string' ? row.created_at : null,
      summary: row.summary ?? null,
      favoriteAt: typeof row.favorite_at === 'string' ? row.favorite_at : null,
      state: 'unverified',
      provenance: provenance('simulation-runs', {sourceRecordId: exactSourceId(row.id), evidenceState: 'unverified'}),
      sourceRecord: structuredClone(row),
    };
  });
  if (items.some(item => !item?.runId)) issues.push(issue('RUN_SUMMARY_ID_MISSING', '$.items',
    'A list item without its source ID cannot be selected as a saved run.'));
  return adapterResult({items, next: payload.next ?? null, sourceState: 'unverified'}, issues);
}

export function normalizeSimulationRunDetail(payload, context = {}) {
  if (!payload || typeof payload !== 'object' || !payload.result || typeof payload.result !== 'object') {
    return adapterResult(null, [issue('RUN_DETAIL_SHAPE_INVALID', '$',
      'Simulation run detail must retain its distinct {id, created_at, summary, result} source shape.')]);
  }
  const sourceRunId = exactSourceId(payload.id) ?? exactSourceId(payload.runId);
  const result = payload.result;
  const payloadCheck = validateAdapterPayload('simulation-runs', payload);
  const runId = sourceRunId;
  const symbol = exactSourceId(result.symbol) ?? exactSourceId(result.ticker) ?? exactSourceId(payload.symbol);
  const venue = exactSourceId(context.venue);
  const policyVersion = exactSourceId(context.policyVersion) ?? exactSourceId(result.policyVersion);
  const issues = [];
  addValidation(issues, payloadCheck);
  if (!runId) issues.push(issue('RUN_ID_MISSING', '$.id', 'Run detail has no source run ID.'));
  if (!symbol) issues.push(issue('RUN_SYMBOL_MISSING', '$.result.symbol', 'Run detail has no explicit symbol.'));
  if (!venue) issues.push(issue('RUN_VENUE_UNVERIFIED', '$.venue', 'Venue cannot be inferred from a ticker; provide its recorded value.'));
  if (!policyVersion) issues.push(issue('RUN_POLICY_VERSION_UNVERIFIED', '$.result.policyVersion',
    'Schema version is not a policy version; provide the recorded policy version.'));

  const eventsResult = normalizeSimulationRunEvents(Array.isArray(result.events) ? result.events : [], {
    runId,
    symbol,
    venue,
    policyVersion,
    datasetId: exactSourceId(result.datasetId),
    basis: context.basis ?? result.basis,
    evidenceState: context.evidenceState ?? 'unverified',
    timeZone: context.timeZone ?? venueTimeZone(venue),
    candleSeries: context.candleSeries,
    orderPlans: context.orderPlans,
  });
  addValidation(issues, eventsResult);

  const data = {
    runId,
    symbol,
    venue,
    policyVersion,
    datasetId: exactSourceId(result.datasetId),
    createdAt: typeof payload.created_at === 'string' ? payload.created_at : null,
    state: context.evidenceState === 'synthetic' ? 'synthetic'
      : ['complete', 'partial', 'missing', 'unverified'].includes(result.state) ? result.state : 'unverified',
    events: eventsResult.data ?? [],
    eventsState: Array.isArray(result.events) ? 'recorded'
      : Object.hasOwn(result, 'events') ? 'unknown' : 'missing',
    orders: Array.isArray(result.orders) ? result.orders.map(row => ({...row})) : [],
    decisions: [],
    orderPlans: [],
    coverage: {
      expectedSessions: null,
      verifiedObservedSessions: null,
      missingSessions: null,
      state: 'unverified',
      onReturnPct: null,
      differencePctPoints: null,
      evidenceRefs: [],
    },
    provenance: provenance('simulation-runs', {sourceRecordId: runId, evidenceState: context.evidenceState ?? 'unverified'}),
    ordersState: Array.isArray(result.orders) ? 'recorded' : 'missing',
    decisionsState: 'unverified',
    orderPlansState: 'unverified',
    coverageSource: result.coverage ?? null,
    sourceSummary: payload.summary ?? null,
    sourceResultVersion: result.version ?? null,
    sourceTrades: Array.isArray(result.trades) ? result.trades.map(row => structuredClone(row)) : null,
    sourcePolicy: result.policy ?? null,
    sourceMetrics: result.metrics ?? null,
    sourceSeries: result.series ?? null,
    sourceAgentComparison: result.agentComparison ?? null,
    sourceOrderPlanComparison: result.orderPlanComparison ?? null,
    sourceEvidence: result.evidence ?? null,
    sourceExecutionAudit: result.execution ?? null,
  };

  if (!Array.isArray(result.events)) {
    const supplied = Object.hasOwn(result, 'events');
    issues.push(issue(supplied ? 'RUN_EVENTS_UNKNOWN' : 'RUN_EVENTS_MISSING', '$.result.events',
      supplied
        ? 'Run detail supplied an event-ledger value that is not an array; its event count remains unknown.'
        : 'Run detail has no event ledger; trades are not converted into events by position or timestamp.', 'warning'));
  }
  if (!Array.isArray(result.orders)) issues.push(issue('RUN_ORDERS_MISSING', '$.result.orders',
    'Order records are missing; an empty array does not assert that no orders existed.', 'warning'));
  if (Array.isArray(result.trades)) issues.push(issue('RUN_TRADES_UNMAPPED', '$.result.trades',
    'Trade summary rows are preserved separately until their entry/exit source schema is verified.', 'warning'));
  return adapterResult(data, issues);
}

export function validateNormalizedOrderPlans(plans) {
  if (!Array.isArray(plans)) return adapterResult(null, [issue('ORDER_PLANS_REQUIRED', '$', 'Order plans must be an array.')]);
  const issues = [];
  plans.forEach((plan, index) => addValidation(issues, validateOrderPlan(plan), `$.plans[${index}]`));
  return adapterResult(plans, issues);
}
