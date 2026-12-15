import {
  API_USAGE_SOURCES_BY_PROVIDER,
  assertApiUsageSnapshot,
  createUnobservedApiUsageSnapshot,
  getApiUsageKstWindow,
  getApiUsageKstDate,
  isApiUsageAttempt,
} from './contract.mjs';
import {createApiUsageLedger, createApiUsageReadOnlyLedger} from './ledger.mjs';
import {flushApiUsageWrites} from './recorder.mjs';
import {readApiUsageTelemetryGaps} from './reliability.mjs';

let defaultLedger;

function kstMidnight(date) {
  return Date.parse(date + 'T00:00:00.000+09:00');
}

function canonicalInstant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}

function calendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const milliseconds = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString().slice(0, 10) === value;
}

function nextDate(date) {
  return new Date(Date.parse(date + 'T00:00:00.000Z') + 86_400_000).toISOString().slice(0, 10);
}

function completeSourceCoverage(coverage, provider, source, start, end) {
  if (start === end) {
    return coverage.some(interval => interval.provider === provider && interval.source === source
      && Date.parse(interval.from) <= start && Date.parse(interval.through) >= end);
  }
  const ranges = coverage
    .filter(interval => interval.provider === provider && interval.source === source)
    .map(interval => [Math.max(start, Date.parse(interval.from)), Math.min(end, Date.parse(interval.through))])
    .filter(([from, through]) => from < through)
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  let coveredThrough = start;
  for (const [from, through] of ranges) {
    if (from > coveredThrough) return false;
    if (through > coveredThrough) coveredThrough = through;
    if (coveredThrough >= end) return true;
  }
  return false;
}

function hasCoverageEvidence(coverage, attempts, provider, start, end) {
  return attempts.some(attempt => attempt.provider === provider)
    || coverage.some(interval => interval.provider === provider && (start === end
      ? Date.parse(interval.from) <= start && Date.parse(interval.through) >= end
      : Date.parse(interval.from) < end && Date.parse(interval.through) > start));
}

function deduplicateAttempts(attempts) {
  const unique = new Map();
  for (const attempt of attempts) {
    const previous = unique.get(attempt.attemptId);
    if (!previous) {
      unique.set(attempt.attemptId, attempt);
      continue;
    }
    if (previous.provider !== attempt.provider || previous.startedAt !== attempt.startedAt
        || previous.source !== attempt.source) {
      throw new TypeError('Conflicting API usage attempt ledger.');
    }
    if (previous.outcome === attempt.outcome || attempt.outcome === 'unresolved') continue;
    if (previous.outcome === 'unresolved') {
      unique.set(attempt.attemptId, attempt);
      continue;
    }
    throw new TypeError('Conflicting API usage attempt ledger.');
  }
  return [...unique.values()];
}

function metricFor(provider, date, endDate, asOfMs, attempts, coverage, gaps) {
  const start = kstMidnight(date);
  const end = date === endDate ? asOfMs : kstMidnight(nextDate(date));
  const selected = attempts.filter(attempt => attempt.provider === provider
    && Date.parse(attempt.startedAt) <= asOfMs
    && getApiUsageKstDate(attempt.startedAt) === date);
  const sources = API_USAGE_SOURCES_BY_PROVIDER[provider];
  const complete = sources.every(source => !gaps.some(gap => gap.provider === provider && gap.source === source
      && gap.from <= date && gap.through >= date)
    && completeSourceCoverage(coverage, provider, source, start, end));
  const hasEvidence = hasCoverageEvidence(coverage, selected, provider, start, end);
  if (!complete && !hasEvidence) {
    return {attempts: null, succeeded: null, failed: null, unresolved: null, coverage: 'missing'};
  }
  const succeeded = selected.filter(attempt => attempt.outcome === 'success').length;
  const failed = selected.filter(attempt => attempt.outcome === 'http_failure'
    || attempt.outcome === 'transport_failure').length;
  const unresolved = selected.filter(attempt => attempt.outcome === 'unresolved').length;
  return {attempts: selected.length, succeeded, failed, unresolved, coverage: complete ? 'complete' : 'partial'};
}

/** Build the exact aggregate-only S0 snapshot from attempt and coverage rows. */
export function buildApiUsageSnapshot({attempts = [], coverage = [], gaps = [], asOf = new Date()} = {}) {
  const window = getApiUsageKstWindow(asOf);
  if (!Array.isArray(attempts) || !attempts.every(isApiUsageAttempt)) {
    throw new TypeError('Invalid API usage attempt ledger.');
  }
  if (!Array.isArray(coverage) || !coverage.every(interval => interval &&
      Object.hasOwn(API_USAGE_SOURCES_BY_PROVIDER, interval.provider)
      && API_USAGE_SOURCES_BY_PROVIDER[interval.provider].includes(interval.source)
      && canonicalInstant(interval.from) && canonicalInstant(interval.through)
      && interval.from <= interval.through)) {
    throw new TypeError('Invalid API usage coverage ledger.');
  }
  if (!Array.isArray(gaps) || !gaps.every(gap => gap &&
      Object.keys(gap).sort().join(',') === 'from,provider,source,through'
      && Object.hasOwn(API_USAGE_SOURCES_BY_PROVIDER, gap.provider)
      && API_USAGE_SOURCES_BY_PROVIDER[gap.provider].includes(gap.source)
      && calendarDate(gap.from) && calendarDate(gap.through)
      && gap.from <= gap.through)) {
    throw new TypeError('Invalid API usage telemetry gap ledger.');
  }
  attempts = deduplicateAttempts(attempts);
  const endMs = Date.parse(window.asOf);
  const daily = window.dates.map(date => ({
    date,
    openai: metricFor('openai', date, window.endDate, endMs, attempts, coverage, gaps),
    perplexity: metricFor('perplexity', date, window.endDate, endMs, attempts, coverage, gaps),
  }));
  return assertApiUsageSnapshot({
    contract: 'api-usage-s0',
    timezone: window.timezone,
    days: window.days,
    asOf: window.asOf,
    daily,
  });
}

export function getDefaultApiUsageLedger() {
  defaultLedger ??= createApiUsageLedger();
  return defaultLedger;
}

/** Read a local snapshot only; this function never dispatches provider calls. */
export async function readApiUsageSnapshot({asOf = new Date(), ledger} = {}) {
  const window = getApiUsageKstWindow(asOf);
  const from = kstMidnight(window.startDate);
  const baseline = createUnobservedApiUsageSnapshot(window.asOf);
  let ownedLedger;
  try {
    await flushApiUsageWrites();
    const activeLedger = ledger ?? (ownedLedger = createApiUsageReadOnlyLedger());
    if (activeLedger.readOnly !== true) return baseline;
    const gaps = readApiUsageTelemetryGaps({databasePath: activeLedger.databasePath,
      from: window.startDate, through: window.endDate});
    const rows = activeLedger.readWindow({from: new Date(from).toISOString(), through: window.asOf});
    return buildApiUsageSnapshot({attempts: rows.attempts, coverage: rows.coverage, gaps, asOf: window.asOf});
  } catch {
    return baseline;
  } finally {
    ownedLedger?.close();
  }
}

/** Return uncovered intervals for one source; only verified intervals close a gap. */
export function getApiUsageCoverageGaps({coverage, provider, source, from, through}) {
  if (!API_USAGE_SOURCES_BY_PROVIDER[provider]?.includes(source)
      || !Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(through)) || from > through) {
    throw new TypeError('Invalid API usage coverage query.');
  }
  let cursor = Date.parse(from);
  const end = Date.parse(through);
  const ranges = coverage.filter(interval => interval.provider === provider && interval.source === source)
    .map(interval => [Date.parse(interval.from), Date.parse(interval.through)])
    .filter(([start, finish]) => start <= end && finish >= cursor)
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const gaps = [];
  for (const [start, finish] of ranges) {
    if (start > cursor) gaps.push({from: new Date(cursor).toISOString(), through: new Date(start).toISOString()});
    if (finish > cursor) cursor = finish;
    if (cursor >= end) break;
  }
  if (cursor < end) gaps.push({from: new Date(cursor).toISOString(), through: new Date(end).toISOString()});
  return gaps;
}
