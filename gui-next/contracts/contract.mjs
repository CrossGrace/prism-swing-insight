import {readFileSync} from 'node:fs';

export const CONTRACT_VERSION = 'prism-gui-v1';
export const EXCHANGE_TIME_ZONES = Object.freeze({
  KRX: 'Asia/Seoul', 'SYNTHETIC-KRX': 'Asia/Seoul',
  NASDAQ: 'America/New_York', NYSE: 'America/New_York', 'SYNTHETIC-US': 'America/New_York',
});
export const TAB_IDS = Object.freeze([
  'live-status', 'live-policy', 'paper-policy', 'market-intelligence', 'agentic-decision',
]);
export const LEGACY_HASH_ROUTES = Object.freeze({
  dashboard: {tabId: 'live-status', subview: null},
  applied: {tabId: 'live-policy', subview: null},
  editor: {tabId: 'paper-policy', subview: 'policy'},
  simulation: {tabId: 'paper-policy', subview: 'runs'},
  results: {tabId: 'paper-policy', subview: 'runs'},
  research: {tabId: 'paper-policy', subview: 'research'},
  'paper-trading': {tabId: 'paper-policy', subview: 'runs'},
  'market-intelligence': {tabId: 'market-intelligence', subview: null},
  'agentic-decision': {tabId: 'agentic-decision', subview: null},
});
export const EVIDENCE_STATES = Object.freeze([
  'observed', 'restored', 'synthetic', 'missing', 'unverified', 'invalid',
]);

const adapterPolicy = JSON.parse(readFileSync(new URL('./adapter-allowlist.v1.json', import.meta.url), 'utf8'));
const adapterById = new Map(adapterPolicy.sources.map(source => [source.id, source]));
const instantPattern = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const decimalPattern = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const venueValues = new Set(['KRX', 'NASDAQ', 'NYSE', 'SYNTHETIC-KRX', 'SYNTHETIC-US', 'UNKNOWN']);
const evidenceStateSet = new Set(EVIDENCE_STATES);
const barCompleteness = new Set(['complete', 'partial', 'unknown']);
const timeframes = new Set(['1m', '1d', '1w']);

function issue(issues, code, path, message, severity = 'error') {
  issues.push({code, path, message, severity});
}

function result(issues) {
  return {
    valid: !issues.some(item => item.severity === 'error'),
    issues,
    errors: issues.filter(item => item.severity === 'error'),
    warnings: issues.filter(item => item.severity === 'warning'),
  };
}

export function isTradeDate(value) {
  if (typeof value !== 'string' || !datePattern.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function isExplicitInstant(value) {
  if (typeof value !== 'string') return false;
  const match = instantPattern.exec(value);
  if (!match || !isTradeDate(match[1])) return false;
  const [, , hour, minute, second, offset] = match;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return false;
  if (offset !== 'Z') {
    const [offsetHour, offsetMinute] = offset.slice(1).split(':').map(Number);
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
}

export function isDecimalString(value) {
  return typeof value === 'string' && decimalPattern.test(value) && Number.isFinite(Number(value));
}

export function exchangeDate(instant, timeZone) {
  if (!isExplicitInstant(instant) || typeof timeZone !== 'string') return null;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(instant));
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  } catch {
    return null;
  }
}

function validateNullableInstant(value, path, issues) {
  if (value !== null && !isExplicitInstant(value)) issue(issues, 'INVALID_INSTANT', path, 'Timestamp must be RFC 3339 with an explicit offset or null.');
}

function validateProvenance(value, path, issues) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    issue(issues, 'PROVENANCE_REQUIRED', path, 'Provenance is required.');
    return;
  }
  if (typeof value.sourceId !== 'string' || !value.sourceId) issue(issues, 'SOURCE_ID_REQUIRED', `${path}.sourceId`, 'Source ID is required.');
  if (value.sourceRecordId !== null && typeof value.sourceRecordId !== 'string') issue(issues, 'SOURCE_RECORD_ID_INVALID', `${path}.sourceRecordId`, 'Source record ID must be a string or null.');
  if (!['direct_capture', 'restored_archive', 'synthetic_fixture', 'unknown'].includes(value.origin)) issue(issues, 'ORIGIN_INVALID', `${path}.origin`, 'Unknown provenance origin.');
  if (!evidenceStateSet.has(value.evidenceState)) issue(issues, 'EVIDENCE_STATE_INVALID', `${path}.evidenceState`, 'Unknown evidence state.');
  for (const field of ['publishedAt', 'capturedAt', 'availableAt', 'asOf']) validateNullableInstant(value[field], `${path}.${field}`, issues);
  if (value.contentHash !== null && !sha256Pattern.test(value.contentHash ?? '')) issue(issues, 'CONTENT_HASH_INVALID', `${path}.contentHash`, 'Content hash must be SHA-256 or null.');

  if (value.evidenceState === 'observed' && value.origin !== 'direct_capture') issue(issues, 'OBSERVED_ORIGIN_MISMATCH', path, 'Observed evidence requires direct capture provenance.');
  if (value.evidenceState === 'restored' && value.origin !== 'restored_archive') issue(issues, 'RESTORED_ORIGIN_MISMATCH', path, 'Restored evidence must retain archive provenance.');
  if (value.evidenceState === 'synthetic' && value.origin !== 'synthetic_fixture') issue(issues, 'SYNTHETIC_ORIGIN_MISMATCH', path, 'Synthetic evidence must retain fixture provenance.');
  if (value.evidenceState === 'missing') {
    if (value.sourceRecordId !== null || value.contentHash !== null
        || ['publishedAt', 'capturedAt', 'availableAt', 'asOf'].some(field => value[field] !== null)) {
      issue(issues, 'MISSING_PROVENANCE_HAS_VALUES', path, 'Missing evidence cannot carry invented record IDs, hashes, or source times.');
    }
  }
  const ordered = ['capturedAt', 'availableAt', 'asOf'].map(field => value[field]).filter(item => item !== null);
  if (ordered.some(item => !isExplicitInstant(item))) return;
  for (let index = 1; index < ordered.length; index += 1) {
    if (Date.parse(ordered[index - 1]) > Date.parse(ordered[index])) {
      issue(issues, 'PROVENANCE_TIME_REVERSAL', path, 'Provenance timestamps are out of order; do not sort them to make the record valid.');
      break;
    }
  }
}

function validateSourceTime(value, path, issues) {
  if (!value || typeof value !== 'object') {
    issue(issues, 'SOURCE_TIME_REQUIRED', path, 'Source time metadata is required.');
    return;
  }
  if (!['interval_start', 'interval_end', 'instant', 'unknown'].includes(value.semantics)) issue(issues, 'SOURCE_TIME_SEMANTICS_INVALID', `${path}.semantics`, 'Unknown source timestamp semantics.');
  if (value.raw !== null && typeof value.raw !== 'string') issue(issues, 'SOURCE_TIME_RAW_INVALID', `${path}.raw`, 'Raw source timestamp must be a string or null.');
  if (value.sourceTimeZone !== null && typeof value.sourceTimeZone !== 'string') issue(issues, 'SOURCE_TIME_ZONE_INVALID', `${path}.sourceTimeZone`, 'Source time zone must be a string or null.');
  if (value.sourceField !== null && typeof value.sourceField !== 'string') issue(issues, 'SOURCE_TIME_FIELD_INVALID', `${path}.sourceField`, 'Source field must be a string or null.');
}

function validateCandle(bar, path, issues) {
  if (!bar || typeof bar !== 'object' || Array.isArray(bar)) {
    issue(issues, 'CANDLE_INVALID', path, 'Candle must be an object.');
    return;
  }
  for (const field of ['barId', 'symbol', 'sessionDate', 'timeZone', 'startAt', 'endAt']) {
    if (typeof bar[field] !== 'string' || !bar[field]) issue(issues, 'CANDLE_FIELD_REQUIRED', `${path}.${field}`, `Candle ${field} is required.`);
  }
  if (!venueValues.has(bar.venue)) issue(issues, 'VENUE_INVALID', `${path}.venue`, 'Unknown venue.');
  if (!timeframes.has(bar.timeframe)) issue(issues, 'TIMEFRAME_INVALID', `${path}.timeframe`, 'Unknown candle timeframe.');
  if (!isTradeDate(bar.sessionDate)) issue(issues, 'SESSION_DATE_INVALID', `${path}.sessionDate`, 'Session date must be a valid date.');
  if (!isExplicitInstant(bar.startAt)) issue(issues, 'INVALID_INSTANT', `${path}.startAt`, 'Candle start must include an explicit offset.');
  if (!isExplicitInstant(bar.endAt)) issue(issues, 'INVALID_INSTANT', `${path}.endAt`, 'Candle end must include an explicit offset.');
  const startMs = Date.parse(bar.startAt);
  const endMs = Date.parse(bar.endAt);
  if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
    if (endMs <= startMs) issue(issues, 'CANDLE_INTERVAL_INVALID', path, 'Candle end must be later than candle start.');
    if (bar.timeframe === '1m' && endMs - startMs !== 60_000) issue(issues, 'MINUTE_INTERVAL_INVALID', path, 'A 1m candle must describe exactly one 60-second interval.');
  }
  const expectedZone = EXCHANGE_TIME_ZONES[bar.venue];
  if (expectedZone && bar.timeZone !== expectedZone) issue(issues, 'VENUE_TIME_ZONE_MISMATCH', `${path}.timeZone`, `Venue requires ${expectedZone}.`);
  if (bar.timeZone && isExplicitInstant(bar.startAt) && isTradeDate(bar.sessionDate)
      && exchangeDate(bar.startAt, bar.timeZone) !== bar.sessionDate) {
    issue(issues, 'SESSION_DATE_TIME_ZONE_MISMATCH', `${path}.sessionDate`, 'Session date must follow the exchange time zone.');
  }
  const numeric = ['open', 'high', 'low', 'close'];
  for (const field of numeric) if (!isDecimalString(bar[field])) issue(issues, 'PRICE_INVALID', `${path}.${field}`, 'Price must be an exact decimal string.');
  if (numeric.every(field => isDecimalString(bar[field]))) {
    const open = Number(bar.open), high = Number(bar.high), low = Number(bar.low), close = Number(bar.close);
    if (low <= 0 || low > Math.min(open, close) || high < Math.max(open, close)) issue(issues, 'OHLC_CONFLICT', path, 'OHLC values conflict.');
  }
  if (bar.volumeState === 'known') {
    if (!isDecimalString(bar.volume) || Number(bar.volume) < 0) issue(issues, 'VOLUME_KNOWN_VALUE_INVALID', `${path}.volume`, 'Known volume must be a non-negative decimal string; zero is valid.');
  } else if (bar.volumeState === 'missing') {
    if (bar.volume !== null) issue(issues, 'VOLUME_MISSING_HAS_VALUE', `${path}.volume`, 'Missing volume must remain null.');
  } else issue(issues, 'VOLUME_STATE_INVALID', `${path}.volumeState`, 'Volume state must distinguish known from missing.');
  if (!['per_bar', 'cumulative', 'unknown'].includes(bar.volumeBasis)) issue(issues, 'VOLUME_BASIS_INVALID', `${path}.volumeBasis`, 'Unknown volume basis.');
  if (!barCompleteness.has(bar.completeness)) issue(issues, 'CANDLE_COMPLETENESS_INVALID', `${path}.completeness`, 'Unknown candle completeness.');
  if (!['raw', 'adjusted', 'unknown'].includes(bar.adjustment)) issue(issues, 'ADJUSTMENT_INVALID', `${path}.adjustment`, 'Unknown adjustment basis.');
  validateSourceTime(bar.sourceTime, `${path}.sourceTime`, issues);
  validateProvenance(bar.provenance, `${path}.provenance`, issues);
}

export function validateCandleSeries(series, {symbol, venue, timeframe} = {}) {
  const issues = [];
  if (!series || typeof series !== 'object' || Array.isArray(series)) return result([{code: 'CANDLE_SERIES_INVALID', path: '$', message: 'Candle series must be an object.', severity: 'error'}]);
  if (typeof series.symbol !== 'string' || !series.symbol) issue(issues, 'SYMBOL_REQUIRED', '$.symbol', 'Symbol is required.');
  if (!venueValues.has(series.venue)) issue(issues, 'VENUE_INVALID', '$.venue', 'Unknown venue.');
  if (!timeframes.has(series.timeframe)) issue(issues, 'TIMEFRAME_INVALID', '$.timeframe', 'Unknown candle timeframe.');
  if (symbol && series.symbol !== symbol) issue(issues, 'SYMBOL_MISMATCH', '$.symbol', 'Series does not belong to the selected symbol.');
  if (venue && series.venue !== venue) issue(issues, 'VENUE_MISMATCH', '$.venue', 'Series does not belong to the selected venue.');
  if (timeframe && series.timeframe !== timeframe) issue(issues, 'TIMEFRAME_MISMATCH', '$.timeframe', 'Series does not match the selected timeframe.');
  if (!Array.isArray(series.bars)) issue(issues, 'CANDLES_REQUIRED', '$.bars', 'Candle series requires a bars array; close-only data belongs in CloseSeries.');
  const bars = Array.isArray(series.bars) ? series.bars : [];
  const seenIds = new Set();
  let previousStart = -Infinity;
  bars.forEach((bar, index) => {
    const path = `$.bars[${index}]`;
    validateCandle(bar, path, issues);
    if (bar?.barId && seenIds.has(bar.barId)) issue(issues, 'DUPLICATE_BAR_ID', `${path}.barId`, 'Bar IDs must be unique.');
    if (bar?.barId) seenIds.add(bar.barId);
    const start = Date.parse(bar?.startAt ?? '');
    if (Number.isFinite(start) && start < previousStart) issue(issues, 'BAR_OUT_OF_ORDER', path, 'Input bars are out of order; the validator will not sort them.');
    if (Number.isFinite(start)) previousStart = start;
    if (bar?.symbol !== series.symbol || bar?.venue !== series.venue || bar?.timeframe !== series.timeframe) {
      issue(issues, 'CANDLE_SERIES_MISMATCH', path, 'Candle identity must match its series.');
    }
  });
  if (!Array.isArray(series.gaps)) issue(issues, 'GAPS_REQUIRED', '$.gaps', 'Gaps must be an explicit array; do not synthesize missing bars.');
  for (const [index, gap] of (Array.isArray(series.gaps) ? series.gaps : []).entries()) {
    if (!isExplicitInstant(gap?.fromAt) || !isExplicitInstant(gap?.toAt) || Date.parse(gap.toAt) <= Date.parse(gap.fromAt)) {
      issue(issues, 'GAP_INTERVAL_INVALID', `$.gaps[${index}]`, 'Gap must have an ordered explicit time range.');
    }
    if (!['source_gap', 'session_break', 'unknown'].includes(gap?.reason)) issue(issues, 'GAP_REASON_INVALID', `$.gaps[${index}].reason`, 'Unknown gap state.');
    validateProvenance(gap?.provenance, `$.gaps[${index}].provenance`, issues);
  }
  validateProvenance(series.provenance, '$.provenance', issues);
  return result(issues);
}

export function validateCloseSeries(series) {
  const issues = [];
  if (!series || typeof series !== 'object' || Array.isArray(series)) return result([{code: 'CLOSE_SERIES_INVALID', path: '$', message: 'Close series must be an object.', severity: 'error'}]);
  if (Object.hasOwn(series, 'bars')) issue(issues, 'CLOSE_SERIES_HAS_CANDLES', '$.bars', 'Close-only data must not be promoted to OHLC candles.');
  if (!venueValues.has(series.venue)) issue(issues, 'VENUE_INVALID', '$.venue', 'Unknown venue.');
  if (!['1d', '1w'].includes(series.timeframe)) issue(issues, 'CLOSE_TIMEFRAME_INVALID', '$.timeframe', 'Close-only series supports daily or weekly intervals.');
  if (!Array.isArray(series.points)) issue(issues, 'CLOSE_POINTS_REQUIRED', '$.points', 'Close-only series requires points.');
  let previous = -Infinity;
  for (const [index, point] of (Array.isArray(series.points) ? series.points : []).entries()) {
    if (!isTradeDate(point?.sessionDate) || !isExplicitInstant(point?.occurredAt) || !isDecimalString(point?.close)) {
      issue(issues, 'CLOSE_POINT_INVALID', `$.points[${index}]`, 'Close point must preserve date, time, and exact close value.');
    }
    const time = Date.parse(point?.occurredAt ?? '');
    if (Number.isFinite(time) && time < previous) issue(issues, 'POINT_OUT_OF_ORDER', `$.points[${index}]`, 'Close points are out of order; the validator will not sort them.');
    if (Number.isFinite(time)) previous = time;
    validateProvenance(point?.provenance, `$.points[${index}].provenance`, issues);
  }
  validateProvenance(series.provenance, '$.provenance', issues);
  return result(issues);
}

function validateReason(value, path, issues) {
  if (value === null) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    issue(issues, 'REASON_INVALID', path, 'Reason must be a recorded object or null.');
    return;
  }
  for (const field of ['code', 'text', 'sourceField', 'sourceRecordId']) {
    if (value[field] !== null && typeof value[field] !== 'string') issue(issues, 'REASON_FIELD_INVALID', `${path}.${field}`, 'Reason fields must be recorded strings or null.');
  }
  if (value.text !== null && (!value.sourceField || !value.sourceRecordId)) issue(issues, 'REASON_SOURCE_MISSING', path, 'Reason text requires its source field and source record ID.');
  if (!Array.isArray(value.evidenceRefs)) issue(issues, 'REASON_EVIDENCE_INVALID', `${path}.evidenceRefs`, 'Reason evidence refs must be an array.');
  validateProvenance(value.provenance, `${path}.provenance`, issues);
}

function validateTradeEvent(event, path, issues, {barsById, plansById, eventsById}) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    issue(issues, 'TRADE_EVENT_INVALID', path, 'Trade event must be an object.');
    return;
  }
  for (const field of ['eventId', 'runId', 'policyVersion', 'symbol', 'sessionDate']) {
    if (typeof event[field] !== 'string' || !event[field]) issue(issues, 'TRADE_EVENT_FIELD_REQUIRED', `${path}.${field}`, `Event ${field} is required.`);
  }
  if (!['source', 'derived-display-only'].includes(event.identityState)) issue(issues, 'EVENT_IDENTITY_STATE_INVALID', `${path}.identityState`, 'Unknown event identity state.');
  if (event.identityState === 'derived-display-only'
      && [event.orderId, event.fillId, event.decisionId, event.planId].some(value => value !== null)) {
    issue(issues, 'DISPLAY_ID_USED_AS_LINK', path, 'Display-only identity cannot be used to assert a cross-record link.');
  }
  if (!venueValues.has(event.venue)) issue(issues, 'VENUE_INVALID', `${path}.venue`, 'Unknown venue.');
  if (!isTradeDate(event.sessionDate)) issue(issues, 'SESSION_DATE_INVALID', `${path}.sessionDate`, 'Session date must be valid.');
  if (!['point-a', 'point-b', 'unknown'].includes(event.basis)) issue(issues, 'EVENT_BASIS_INVALID', `${path}.basis`, 'Unknown event basis.');
  if (!['signal', 'submitted', 'accepted', 'fill', 'cancelled', 'expired', 'rejected'].includes(event.kind)) issue(issues, 'EVENT_KIND_INVALID', `${path}.kind`, 'Unknown event kind.');
  if (![null, 'buy', 'sell'].includes(event.side)) issue(issues, 'EVENT_SIDE_INVALID', `${path}.side`, 'Side must be buy, sell, or null.');
  if (event.executionMode !== 'simulated') issue(issues, 'EXECUTION_MODE_FORBIDDEN', `${path}.executionMode`, 'GUI v1 accepts simulated events only.');
  if (event.occurredAt !== null && !isExplicitInstant(event.occurredAt)) issue(issues, 'INVALID_INSTANT', `${path}.occurredAt`, 'Event time must include an explicit offset or be null.');
  if (!['minute', 'second', 'millisecond', 'unknown'].includes(event.timePrecision)) issue(issues, 'TIME_PRECISION_INVALID', `${path}.timePrecision`, 'Unknown timestamp precision.');
  validateNullableInstant(event.signalCompletedAt, `${path}.signalCompletedAt`, issues);
  if (event.occurredAt && isTradeDate(event.sessionDate)) {
    const zone = EXCHANGE_TIME_ZONES[event.venue];
    if (zone && exchangeDate(event.occurredAt, zone) !== event.sessionDate) issue(issues, 'EVENT_SESSION_DATE_MISMATCH', path, 'Event session date must follow its venue time zone.');
  }
  if (!['recorded', 'missing', 'unknown', 'invalid'].includes(event.status)) issue(issues, 'EVENT_STATUS_INVALID', `${path}.status`, 'Unknown event status.');
  if (event.kind === 'fill' && (!isDecimalString(event.quantity) || Number(event.quantity) <= 0)) issue(issues, 'FILL_QUANTITY_INVALID', `${path}.quantity`, 'A recorded fill requires a positive exact quantity.');
  for (const field of ['quantity', 'remainingQuantity']) {
    if (event[field] !== null && (!isDecimalString(event[field]) || Number(event[field]) < 0)) issue(issues, 'EVENT_QUANTITY_INVALID', `${path}.${field}`, 'Quantity must be a non-negative exact decimal or null.');
  }
  if (!event.prices || typeof event.prices !== 'object') issue(issues, 'EVENT_PRICES_REQUIRED', `${path}.prices`, 'Price fields must remain a separate object.');
  else for (const [field, value] of Object.entries(event.prices)) if (value !== null && !isDecimalString(value)) issue(issues, 'EVENT_PRICE_INVALID', `${path}.prices.${field}`, 'Recorded price/cost must be an exact decimal string or null.');
  validateReason(event.reason, `${path}.reason`, issues);
  validateProvenance(event.provenance, `${path}.provenance`, issues);

  const bar = event.barRef ? barsById.get(event.barRef) : null;
  if (event.barRef && !bar) issue(issues, 'BAR_REF_MISSING', `${path}.barRef`, 'Referenced bar is absent; event remains unlinked.', 'warning');
  if (!event.barRef && event.kind === 'fill') issue(issues, 'FILL_BAR_UNLINKED', `${path}.barRef`, 'Fill has no exact bar reference; do not select an adjacent candle.', 'warning');
  if (bar && event.occurredAt && isExplicitInstant(event.occurredAt)) {
    const occurred = Date.parse(event.occurredAt);
    const inside = occurred >= Date.parse(bar.startAt) && occurred < Date.parse(bar.endAt);
    const atSignalClose = event.kind === 'signal' && occurred === Date.parse(bar.endAt);
    if (!inside && !atSignalClose) issue(issues, 'EVENT_BAR_TIME_MISMATCH', `${path}.barRef`, 'Event does not fall in its referenced interval.');
  }
  if (event.kind === 'signal' && event.signalCompletedAt && bar
      && Date.parse(event.signalCompletedAt) !== Date.parse(bar.endAt)) {
    issue(issues, 'SIGNAL_BAR_NOT_COMPLETED', `${path}.signalCompletedAt`, 'Signal completion must match the referenced bar end.');
  }
  if (event.barEligibility === 'eligible') {
    if (!bar) issue(issues, 'FILL_ELIGIBILITY_UNSUPPORTED', `${path}.barEligibility`, 'Eligibility cannot be asserted without the exact bar.');
    else if (bar.volumeState !== 'known' || Number(bar.volume) <= 0 || bar.completeness !== 'complete') {
      issue(issues, 'FILL_ELIGIBILITY_CONFLICT', `${path}.barEligibility`, 'Missing/zero volume or a partial candle cannot be declared eligible by this contract.');
    }
  } else if (!['unknown', 'ineligible'].includes(event.barEligibility)) {
    issue(issues, 'BAR_ELIGIBILITY_INVALID', `${path}.barEligibility`, 'Eligibility must remain explicit.');
  }
  if (event.kind === 'fill' && event.basis === 'point-a' && event.signalEventId) {
    const signal = eventsById.get(event.signalEventId);
    if (!signal || signal.kind !== 'signal') issue(issues, 'SIGNAL_LINK_INVALID', `${path}.signalEventId`, 'Point A fill must link to its recorded signal event.');
    else {
      if (!signal.barRef || !signal.signalCompletedAt) issue(issues, 'SIGNAL_COMPLETION_UNKNOWN', `${path}.signalEventId`, 'Point A signal bar completion is not recorded.');
      else if (event.occurredAt && Date.parse(event.occurredAt) < Date.parse(signal.signalCompletedAt)) issue(issues, 'POINT_A_TIME_REVERSAL', path, 'Point A fill precedes its completed signal bar.');
      const signalBar = barsById.get(signal.barRef);
      if (bar && signalBar && Date.parse(bar.startAt) < Date.parse(signalBar.endAt)) issue(issues, 'POINT_A_FILL_NOT_SUBSEQUENT_BAR', `${path}.barRef`, 'Point A fill must be on a later bar than the completed signal bar.');
    }
  }
  if (event.kind === 'fill' && event.basis === 'point-b') {
    if (!event.planId) issue(issues, 'POINT_B_PLAN_REQUIRED', `${path}.planId`, 'Point B fill must retain its pre-existing plan reference.');
    else if (!plansById.has(event.planId)) issue(issues, 'POINT_B_PLAN_MISSING', `${path}.planId`, 'Point B plan reference is absent.');
  }
}

export function validateTradeEvents(events, candleSeries, orderPlans = []) {
  const issues = [];
  if (!Array.isArray(events)) return result([{code: 'EVENTS_REQUIRED', path: '$', message: 'Events must be an array.', severity: 'error'}]);
  const barsById = new Map((candleSeries?.bars ?? []).map(bar => [bar.barId, bar]));
  const plansById = new Map((Array.isArray(orderPlans) ? orderPlans : []).map(plan => [plan.planId, plan]));
  const eventsById = new Map();
  events.forEach((event, index) => {
    if (event?.eventId && eventsById.has(event.eventId)) issue(issues, 'DUPLICATE_EVENT_ID', `$.${index}.eventId`, 'Event IDs must be unique.');
    if (event?.eventId) eventsById.set(event.eventId, event);
  });
  let previousAt = -Infinity;
  events.forEach((event, index) => {
    const occurred = event?.occurredAt === null ? null : Date.parse(event?.occurredAt ?? '');
    if (Number.isFinite(occurred) && occurred < previousAt) issue(issues, 'EVENT_OUT_OF_ORDER', `$.events[${index}]`, 'Input event times are out of order; the validator will not sort them.');
    if (Number.isFinite(occurred)) previousAt = occurred;
    validateTradeEvent(event, `$.events[${index}]`, issues, {barsById, plansById, eventsById});
  });
  return result(issues);
}

export function validateOrderPlan(plan) {
  const issues = [];
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return result([{code: 'ORDER_PLAN_INVALID', path: '$', message: 'Order plan must be an object.', severity: 'error'}]);
  for (const field of ['planId', 'runId', 'policyVersion', 'symbol']) if (typeof plan[field] !== 'string' || !plan[field]) issue(issues, 'ORDER_PLAN_FIELD_REQUIRED', `$.${field}`, `${field} is required.`);
  if (!['point-a', 'point-b', 'unknown'].includes(plan.basis)) issue(issues, 'ORDER_PLAN_BASIS_INVALID', '$.basis', 'Unknown order-plan basis.');
  for (const field of ['createdAt', 'activeAt', 'validUntil']) validateNullableInstant(plan[field], `$.${field}`, issues);
  if (plan.createdAt && plan.activeAt && Date.parse(plan.activeAt) < Date.parse(plan.createdAt)) issue(issues, 'PLAN_TIME_REVERSAL', '$', 'Order activation cannot precede plan creation.');
  if (plan.activeAt && plan.validUntil && Date.parse(plan.validUntil) < Date.parse(plan.activeAt)) issue(issues, 'PLAN_VALIDITY_INVALID', '$.validUntil', 'Order plan expiry cannot precede activation.');
  if (plan.orderPrice !== null && !isDecimalString(plan.orderPrice)) issue(issues, 'PLAN_PRICE_INVALID', '$.orderPrice', 'Order price must be an exact decimal string or null.');
  if (plan.quantity !== null && (!isDecimalString(plan.quantity) || Number(plan.quantity) <= 0)) issue(issues, 'PLAN_QUANTITY_INVALID', '$.quantity', 'Plan quantity must be positive or null.');
  validateReason(plan.reason, '$.reason', issues);
  validateProvenance(plan.provenance, '$.provenance', issues);
  return result(issues);
}

function validateDifference(difference, path, issues) {
  if (!difference || typeof difference.field !== 'string' || !difference.field) issue(issues, 'DIFFERENCE_FIELD_REQUIRED', `${path}.field`, 'Difference field is required.');
  if (!['changed', 'unchanged', 'missing_before', 'missing_after', 'missing_both'].includes(difference?.status)) issue(issues, 'DIFFERENCE_STATUS_INVALID', `${path}.status`, 'Unknown difference state.');
  if (difference?.status === 'unchanged' && (difference.before === null || difference.after === null || difference.before !== difference.after)) issue(issues, 'UNCHANGED_VALUE_CONFLICT', path, 'Unchanged values must be recorded and equal.');
  if (difference?.status === 'changed' && (difference.before === null || difference.after === null || difference.before === difference.after)) issue(issues, 'CHANGED_VALUE_CONFLICT', path, 'Changed values must both be recorded and differ.');
  if (difference?.status === 'missing_before' && (difference.before !== null || difference.after === null)) issue(issues, 'MISSING_BEFORE_CONFLICT', path, 'Missing-before requires a recorded after value.');
  if (difference?.status === 'missing_after' && (difference.after !== null || difference.before === null)) issue(issues, 'MISSING_AFTER_CONFLICT', path, 'Missing-after requires a recorded before value.');
  if (difference?.status === 'missing_both' && (difference.before !== null || difference.after !== null)) issue(issues, 'MISSING_BOTH_CONFLICT', path, 'Missing-both requires null values.');
  if (!Array.isArray(difference?.evidenceRefs) || !Array.isArray(difference?.sourceRecordIds)) issue(issues, 'DIFFERENCE_EVIDENCE_INVALID', path, 'Differences require explicit evidence and source references.');
}

export function validateAgentDecision(decision) {
  const issues = [];
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return result([{code: 'DECISION_INVALID', path: '$', message: 'Decision must be an object.', severity: 'error'}]);
  for (const field of ['decisionId', 'runId']) if (typeof decision[field] !== 'string' || !decision[field]) issue(issues, 'DECISION_FIELD_REQUIRED', `$.${field}`, `${field} is required.`);
  if (![null, 'on', 'off'].includes(decision.mode)) issue(issues, 'DECISION_MODE_INVALID', '$.mode', 'Decision mode must remain on, off, or null.');
  if (!['present', 'missing', 'invalid', 'unverified'].includes(decision.recordState)) issue(issues, 'DECISION_RECORD_STATE_INVALID', '$.recordState', 'Unknown decision record state.');
  for (const field of ['asOf', 'sentAt', 'completedAt']) validateNullableInstant(decision[field], `$.${field}`, issues);
  if (decision.recordState === 'present') {
    if (!decision.asOf || !decision.sentAt || !decision.completedAt) issue(issues, 'DECISION_TIME_MISSING', '$', 'Present decision requires as-of, sent, and completed times.');
    else if (Date.parse(decision.asOf) > Date.parse(decision.sentAt) || Date.parse(decision.sentAt) > Date.parse(decision.completedAt)) issue(issues, 'DECISION_TIME_REVERSAL', '$', 'Decision chronology must remain as-of ≤ sent ≤ completed.');
  }
  if (decision.recordState === 'missing' && (decision.reason !== null || (decision.differences ?? []).length !== 0)) issue(issues, 'MISSING_DECISION_HAS_CLAIMS', '$', 'A missing decision cannot carry a reason or differences.');
  if (!Array.isArray(decision.differences)) issue(issues, 'DIFFERENCES_REQUIRED', '$.differences', 'Differences must be an array.');
  (Array.isArray(decision.differences) ? decision.differences : []).forEach((difference, index) => validateDifference(difference, `$.differences[${index}]`, issues));
  if (!Array.isArray(decision.evidenceRefs) || !Array.isArray(decision.planIds) || !Array.isArray(decision.fillIds)) issue(issues, 'DECISION_LINKS_INVALID', '$', 'Evidence, plan, and fill references must be arrays.');
  validateReason(decision.reason, '$.reason', issues);
  validateProvenance(decision.provenance, '$.provenance', issues);
  return result(issues);
}

export function usableEvidenceForDecision(decision, evidenceRecords) {
  const issues = [];
  if (!decision || !isExplicitInstant(decision.asOf)) return {items: [], issues: [{code: 'DECISION_ASOF_MISSING', path: '$.asOf', message: 'Decision as-of time is missing.', severity: 'warning'}]};
  const wanted = new Set(decision.evidenceRefs ?? []);
  const items = [];
  for (const evidence of evidenceRecords ?? []) {
    if (!wanted.has(evidence.evidenceId)) continue;
    const availableAt = evidence.provenance?.availableAt;
    const publishedAt = evidence.provenance?.publishedAt;
    if ((availableAt && Date.parse(availableAt) > Date.parse(decision.asOf))
        || (publishedAt && Date.parse(publishedAt) > Date.parse(decision.asOf))) {
      issue(issues, 'EVIDENCE_AFTER_ASOF', `$.evidence.${evidence.evidenceId}`, 'Evidence published or available after the decision as-of time is excluded.');
      continue;
    }
    items.push(evidence);
  }
  return {items, issues};
}

export function validateAgenticCoverage(coverage) {
  const issues = [];
  if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)) return result([{code: 'COVERAGE_INVALID', path: '$', message: 'Coverage must be an object.', severity: 'error'}]);
  if (!['eligible', 'ineligible', 'missing', 'unverified'].includes(coverage.state)) issue(issues, 'COVERAGE_STATE_INVALID', '$.state', 'Unknown coverage state.');
  for (const field of ['expectedSessions', 'verifiedObservedSessions', 'missingSessions']) {
    if (coverage[field] !== null && (!Number.isInteger(coverage[field]) || coverage[field] < 0)) issue(issues, 'COVERAGE_COUNT_INVALID', `$.${field}`, 'Coverage count must be a non-negative integer or null.');
  }
  if (!Array.isArray(coverage.evidenceRefs)) issue(issues, 'COVERAGE_EVIDENCE_INVALID', '$.evidenceRefs', 'Coverage evidence must be an array.');
  if (coverage.state !== 'eligible' && (coverage.onReturnPct !== null || coverage.differencePctPoints !== null)) {
    issue(issues, 'INELIGIBLE_PERFORMANCE_EXPOSED', '$', 'ON return and delta must remain null unless coverage is eligible.');
  }
  if (coverage.state === 'eligible') {
    if (coverage.expectedSessions === null || coverage.verifiedObservedSessions !== coverage.expectedSessions
        || coverage.missingSessions !== 0 || !coverage.evidenceRefs?.length
        || coverage.onReturnPct === null || coverage.differencePctPoints === null) {
      issue(issues, 'ELIGIBILITY_NOT_PROVEN', '$', 'Eligible ON performance requires complete verified observed coverage and linked evidence.');
    }
  }
  for (const field of ['onReturnPct', 'differencePctPoints']) if (coverage[field] !== null && !isDecimalString(coverage[field])) issue(issues, 'PERFORMANCE_VALUE_INVALID', `$.${field}`, 'Performance values must be exact decimal strings or null.');
  return result(issues);
}

export function validateWatchlist(watchlist) {
  const issues = [];
  if (!watchlist || typeof watchlist !== 'object' || !Array.isArray(watchlist.items)) return result([{code: 'WATCHLIST_INVALID', path: '$', message: 'Watchlist with an items array is required.', severity: 'error'}]);
  const symbols = new Set();
  watchlist.items.forEach((item, index) => {
    if (typeof item.symbol !== 'string' || !item.symbol) issue(issues, 'WATCHLIST_SYMBOL_REQUIRED', `$.items[${index}].symbol`, 'Watchlist symbol is required.');
    if (symbols.has(item.symbol)) issue(issues, 'WATCHLIST_DUPLICATE_SYMBOL', `$.items[${index}].symbol`, 'Watchlist symbols must be unique.');
    symbols.add(item.symbol);
    if (!venueValues.has(item.venue)) issue(issues, 'VENUE_INVALID', `$.items[${index}].venue`, 'Unknown venue.');
    if (item.rank !== null && (!Number.isInteger(item.rank) || item.rank < 1)) issue(issues, 'WATCHLIST_RANK_INVALID', `$.items[${index}].rank`, 'Rank must be a positive integer or null.');
    if (!['active', 'missing', 'unverified'].includes(item.state)) issue(issues, 'WATCHLIST_STATE_INVALID', `$.items[${index}].state`, 'Unknown watchlist state.');
    validateProvenance(item.provenance, `$.items[${index}].provenance`, issues);
  });
  validateProvenance(watchlist.provenance, '$.provenance', issues);
  return result(issues);
}

export function validateQuoteSnapshot(quote, expectedSymbol = null) {
  const issues = [];
  if (!quote || typeof quote !== 'object' || Array.isArray(quote)) return result([{code: 'QUOTE_INVALID', path: '$', message: 'Quote must be an object.', severity: 'error'}]);
  if (typeof quote.symbol !== 'string' || !quote.symbol) issue(issues, 'QUOTE_SYMBOL_REQUIRED', '$.symbol', 'Quote symbol is required.');
  if (expectedSymbol && quote.symbol !== expectedSymbol) issue(issues, 'QUOTE_SYMBOL_MISMATCH', '$.symbol', 'Quote belongs to a previous or different symbol selection.');
  if (!venueValues.has(quote.venue)) issue(issues, 'VENUE_INVALID', '$.venue', 'Unknown venue.');
  if (!['KRW', 'USD', 'UNKNOWN'].includes(quote.currency)) issue(issues, 'QUOTE_CURRENCY_INVALID', '$.currency', 'Unknown currency.');
  for (const field of ['last', 'change']) if (quote[field] !== null && !isDecimalString(quote[field])) issue(issues, 'QUOTE_VALUE_INVALID', `$.${field}`, 'Quote values must be exact decimals or null.');
  for (const field of ['exchangeAt', 'receivedAt']) validateNullableInstant(quote[field], `$.${field}`, issues);
  if (!['live', 'delayed', 'stale', 'disconnected', 'market_closed', 'synthetic', 'missing', 'unverified'].includes(quote.state)) issue(issues, 'QUOTE_STATE_INVALID', '$.state', 'Unknown quote/feed state.');
  if (!Array.isArray(quote.bids) || !Array.isArray(quote.asks)) issue(issues, 'QUOTE_BOOK_INVALID', '$', 'Bid and ask levels must be arrays, even when unavailable.');
  for (const [side, levels] of [['bids', quote.bids], ['asks', quote.asks]]) {
    for (const [index, level] of (Array.isArray(levels) ? levels : []).entries()) {
      if (!isDecimalString(level.price) || !isDecimalString(level.quantity)) issue(issues, 'QUOTE_LEVEL_INVALID', `$.${side}[${index}]`, 'Quote level values must be exact decimals.');
    }
  }
  validateProvenance(quote.provenance, '$.provenance', issues);
  return result(issues);
}

export function validateFeedEvents(events) {
  const issues = [];
  if (!Array.isArray(events)) return result([{code: 'FEED_EVENTS_REQUIRED', path: '$', message: 'Feed events must be an array.', severity: 'error'}]);
  const seenIds = new Set();
  const sequenceBySymbol = new Map();
  const exchangeTimeBySymbol = new Map();
  events.forEach((event, index) => {
    const path = `$.feedEvents[${index}]`;
    if (typeof event.feedEventId !== 'string' || !event.feedEventId) issue(issues, 'FEED_EVENT_ID_REQUIRED', `${path}.feedEventId`, 'Feed event ID is required.');
    if (seenIds.has(event.feedEventId)) issue(issues, 'DUPLICATE_FEED_EVENT_ID', `${path}.feedEventId`, 'Feed event IDs must be unique.');
    seenIds.add(event.feedEventId);
    if (!['trade', 'quote', 'status'].includes(event.kind)) issue(issues, 'FEED_KIND_INVALID', `${path}.kind`, 'Unknown feed event kind.');
    if (event.exchangeAt !== null && !isExplicitInstant(event.exchangeAt)) issue(issues, 'INVALID_INSTANT', `${path}.exchangeAt`, 'Exchange time must include an explicit offset or be null.');
    if (event.receivedAt !== null && !isExplicitInstant(event.receivedAt)) issue(issues, 'INVALID_INSTANT', `${path}.receivedAt`, 'Receive time must include an explicit offset or be null.');
    const key = event.symbol;
    const previousSequence = sequenceBySymbol.get(key);
    if (Number.isInteger(event.sequence) && previousSequence !== undefined) {
      if (event.sequence < previousSequence) issue(issues, 'FEED_OUT_OF_ORDER', path, 'Sequence regressed; arrival order is preserved and not repaired.', 'warning');
      if (event.sequence === previousSequence) issue(issues, 'FEED_DUPLICATE_SEQUENCE', path, 'Repeated sequence is retained for review, not deduplicated.', 'warning');
    }
    if (Number.isInteger(event.sequence)) sequenceBySymbol.set(key, event.sequence);
    const at = event.exchangeAt ? Date.parse(event.exchangeAt) : NaN;
    const previousAt = exchangeTimeBySymbol.get(key);
    if (Number.isFinite(at) && previousAt !== undefined && at < previousAt) issue(issues, 'FEED_TIME_OUT_OF_ORDER', path, 'Exchange time regressed; event order is preserved.', 'warning');
    if (Number.isFinite(at)) exchangeTimeBySymbol.set(key, at);
    validateProvenance(event.provenance, `${path}.provenance`, issues);
  });
  return result(issues);
}

export function validateMarketIntelligence(record) {
  const issues = [];
  if (!record || typeof record !== 'object' || Array.isArray(record)) return result([{code: 'MARKET_INTELLIGENCE_INVALID', path: '$', message: 'Market-intelligence record must be an object.', severity: 'error'}]);
  if (record.asOf !== null && !isExplicitInstant(record.asOf)) issue(issues, 'INVALID_INSTANT', '$.asOf', 'As-of timestamp must include an explicit offset or be null.');
  if (!['available', 'partial', 'missing', 'unverified'].includes(record.availability)) issue(issues, 'MARKET_AVAILABILITY_INVALID', '$.availability', 'Unknown availability state.');
  if (!Array.isArray(record.evidence)) issue(issues, 'MARKET_EVIDENCE_REQUIRED', '$.evidence', 'Evidence must be an array.');
  for (const [index, evidence] of (Array.isArray(record.evidence) ? record.evidence : []).entries()) {
    if (typeof evidence.evidenceId !== 'string' || !evidence.evidenceId) issue(issues, 'EVIDENCE_ID_REQUIRED', `$.evidence[${index}].evidenceId`, 'Evidence ID is required.');
    validateProvenance(evidence.provenance, `$.evidence[${index}].provenance`, issues);
  }
  for (const field of ['report', 'archive', 'macro']) if (record[field] !== null && (!record[field] || typeof record[field] !== 'object')) issue(issues, 'MARKET_FIELD_INVALID', `$.${field}`, `${field} must be a recorded object or null.`);
  validateProvenance(record.provenance, '$.provenance', issues);
  return result(issues);
}

export function validateRouteState(route) {
  const issues = [];
  if (!route || typeof route !== 'object' || !TAB_IDS.includes(route.tabId)) issue(issues, 'TAB_ID_INVALID', '$.tabId', 'Route must select one of the five contracted tabs.');
  if (route.sessionDate !== null && !isTradeDate(route.sessionDate)) issue(issues, 'ROUTE_SESSION_DATE_INVALID', '$.sessionDate', 'Route session date must be valid or null.');
  if (route.timeframe !== null && !timeframes.has(route.timeframe)) issue(issues, 'ROUTE_TIMEFRAME_INVALID', '$.timeframe', 'Route timeframe must be known or null.');
  if (route.mode !== null && !['auto', 'fixed'].includes(route.mode)) issue(issues, 'ROUTE_MODE_INVALID', '$.mode', 'Route chart mode must be auto, fixed, or null.');
  if (route.subview !== null && !['policy', 'runs', 'research'].includes(route.subview)) issue(issues, 'ROUTE_SUBVIEW_INVALID', '$.subview', 'Route subview must be policy, runs, research, or null.');
  for (const field of ['symbol', 'policyVersion', 'runId', 'eventId']) if (route[field] !== null && typeof route[field] !== 'string') issue(issues, 'ROUTE_FIELD_INVALID', `$.${field}`, 'Route context must be a string or null.');
  return result(issues);
}

export function resolveLegacyHash(hash) {
  if (typeof hash !== 'string') return null;
  let routeKey;
  try { routeKey = decodeURIComponent(hash.replace(/^#\/?/, '').split(/[?&]/, 1)[0]); }
  catch { return null; }
  const route = LEGACY_HASH_ROUTES[routeKey];
  return route ? {...route} : null;
}

export function validateBoundedRange({from = null, to = null, limit = null} = {}, {maxDateRangeDays = 370, maxRows = 1200} = {}) {
  const issues = [];
  if ((from === null) !== (to === null)) issue(issues, 'RANGE_BOUNDARY_REQUIRED', '$', 'Both range boundaries must be supplied together.');
  if (from !== null && (!isTradeDate(from) || !isTradeDate(to) || from > to)) issue(issues, 'RANGE_INVALID', '$', 'Date range is invalid.');
  else if (from !== null && Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z') > maxDateRangeDays * 86_400_000) issue(issues, 'RANGE_TOO_LARGE', '$', 'Date range exceeds the adapter limit.');
  if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > maxRows)) issue(issues, 'ROW_LIMIT_EXCEEDED', '$.limit', 'Requested row count exceeds the adapter limit.');
  return result(issues);
}

export function validateAdapterRequest(adapterId, method, params = {}) {
  const issues = [];
  const source = adapterById.get(adapterId);
  if (!source) return result([{code: 'ADAPTER_NOT_ALLOWLISTED', path: '$.adapterId', message: 'Adapter is not allowlisted.', severity: 'error'}]);
  if (method !== source.method || method !== 'GET') issue(issues, 'METHOD_NOT_ALLOWED', '$.method', 'Only the exact allowlisted GET operation is available.');
  if (!params || typeof params !== 'object' || Array.isArray(params)) return result([{code: 'QUERY_INVALID', path: '$.params', message: 'Query parameters must be a plain object.', severity: 'error'}]);
  for (const key of Object.keys(params)) if (!source.queryKeys.includes(key)) issue(issues, 'QUERY_KEY_NOT_ALLOWLISTED', `$.params.${key}`, 'Query key is not allowlisted for this adapter.');
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) issue(issues, 'DUPLICATE_QUERY_VALUE', `$.params.${key}`, 'Query values must not be repeated.');
    if (typeof value === 'string' && value.length > 2048) issue(issues, 'QUERY_VALUE_TOO_LARGE', `$.params.${key}`, 'Query value is too large.');
  }
  if (params.start !== undefined || params.end !== undefined) {
    const range = validateBoundedRange({from: params.start ?? null, to: params.end ?? params.start ?? null}, {maxDateRangeDays: source.maxRangeDays, maxRows: source.maxRows});
    issues.push(...range.issues);
  }
  if (params.date !== undefined && !isTradeDate(params.date)) issue(issues, 'DATE_INVALID', '$.params.date', 'Date must be valid.');
  if (params.ticker !== undefined && !/^(?:\d{6}|[A-Z][A-Z0-9.-]{0,14})$/.test(params.ticker)) issue(issues, 'SYMBOL_INVALID', '$.params.ticker', 'Symbol is outside the supported format.');
  if (params.limit !== undefined && (!Number.isInteger(Number(params.limit)) || Number(params.limit) < 1 || Number(params.limit) > source.maxRows)) issue(issues, 'ROW_LIMIT_EXCEEDED', '$.params.limit', 'Requested row count exceeds the adapter limit.');
  return result(issues);
}

export function recordedReason(event) {
  return event?.reason ?? null;
}

export function canLinkRecords(record) {
  return record?.identityState === 'source';
}

export function isCurrentSymbolResponse(selectedSymbol, responseSymbol) {
  return typeof selectedSymbol === 'string' && selectedSymbol === responseSymbol;
}

export function validateApiEnvelope(envelope, resource = null) {
  const issues = [];
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return result([{code: 'API_ENVELOPE_INVALID', path: '$', message: 'Response envelope must be an object.', severity: 'error'}]);
  if (envelope.contractVersion !== CONTRACT_VERSION) issue(issues, 'API_VERSION_MISMATCH', '$.contractVersion', 'Response contract version is not prism-gui-v1.');
  if (resource && envelope.resource !== resource) issue(issues, 'API_RESOURCE_MISMATCH', '$.resource', 'Response resource does not match the request.');
  if (envelope.meta?.readOnly !== true) issue(issues, 'READ_ONLY_ASSERTION_REQUIRED', '$.meta.readOnly', 'All GUI API envelopes must assert readOnly=true.');
  if (!evidenceStateSet.has(envelope.meta?.sourceState)) issue(issues, 'SOURCE_STATE_REQUIRED', '$.meta.sourceState', 'Response source state must remain explicit.');
  if (envelope.meta?.asOf !== null && !isExplicitInstant(envelope.meta?.asOf)) issue(issues, 'API_ASOF_INVALID', '$.meta.asOf', 'Response as-of time must include an explicit offset or be null.');
  return result(issues);
}

export function envelope(resource, data, {sourceState = 'synthetic', asOf = null, limit = null} = {}) {
  if (!evidenceStateSet.has(sourceState)) throw new TypeError('sourceState must be explicit');
  if (asOf !== null && !isExplicitInstant(asOf)) throw new TypeError('asOf must be an explicit timestamp or null');
  return {contractVersion: CONTRACT_VERSION, resource, data,
    meta: {sourceState, readOnly: true, asOf, requestId: null, limit}};
}

export function errorEnvelope(code, message, retryable = false) {
  return {contractVersion: CONTRACT_VERSION, error: {code, message, retryable}};
}
