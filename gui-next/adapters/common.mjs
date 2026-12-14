import {readFileSync} from 'node:fs';
import {
  EXCHANGE_TIME_ZONES,
  isDecimalString,
  isExplicitInstant,
  isTradeDate,
  validateAdapterRequest,
} from '../contracts/contract.mjs';

const adapterPolicy = JSON.parse(readFileSync(new URL('../contracts/adapter-allowlist.v1.json', import.meta.url), 'utf8'));
const sourceById = new Map(adapterPolicy.sources.map(source => [source.id, source]));

const evidenceOrigins = Object.freeze({
  observed: 'direct_capture',
  restored: 'restored_archive',
  synthetic: 'synthetic_fixture',
  missing: 'unknown',
  unverified: 'unknown',
  invalid: 'unknown',
});

export function adapterResult(data, issues = []) {
  const normalizedIssues = Array.isArray(issues) ? issues : [];
  return {
    ok: !normalizedIssues.some(item => item.severity === 'error'),
    data,
    issues: normalizedIssues,
  };
}

export function issue(code, path, message, severity = 'error') {
  return {code, path, message, severity};
}

export function addValidation(issues, check, prefix = '') {
  for (const item of check?.issues ?? []) {
    issues.push({...item, path: prefix ? `${prefix}${item.path === '$' ? '' : item.path.slice(1)}` : item.path});
  }
}

export function provenance(sourceId, {
  sourceRecordId = null,
  evidenceState = 'unverified',
  publishedAt = null,
  capturedAt = null,
  availableAt = null,
  asOf = null,
  contentHash = null,
} = {}) {
  const missing = evidenceState === 'missing';
  return {
    sourceId,
    sourceRecordId: missing ? null : sourceRecordId,
    origin: evidenceOrigins[evidenceState] ?? 'unknown',
    evidenceState: evidenceOrigins[evidenceState] ? evidenceState : 'unverified',
    publishedAt: missing ? null : nullableInstant(publishedAt),
    capturedAt: missing ? null : nullableInstant(capturedAt),
    availableAt: missing ? null : nullableInstant(availableAt),
    asOf: missing ? null : nullableInstant(asOf),
    contentHash: missing ? null : (typeof contentHash === 'string' && /^[a-f0-9]{64}$/.test(contentHash) ? contentHash : null),
  };
}

export function nullableInstant(value) {
  return isExplicitInstant(value) ? value : null;
}

export function exactDecimal(value, path, issues) {
  if (value === null || value === undefined) return null;
  if (isDecimalString(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  issues.push(issue('SOURCE_DECIMAL_NOT_EXACT', path,
    'Source numeric value cannot be represented as an exact decimal string; it remains unavailable.'));
  return null;
}

export function exactSourceId(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function zonedParts(epochMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(epochMs));
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

function desiredLocalParts(sessionDate, time) {
  if (!isTradeDate(sessionDate) || typeof time !== 'string') return null;
  let match = /^(\d{2})(\d{2})(\d{2})$/.exec(time);
  if (!match) match = /^(\d{2}):(\d{2}):(\d{2})$/.exec(time);
  if (!match) return null;
  const [, hourText, minuteText, secondText] = match;
  const hour = Number(hourText), minute = Number(minuteText), second = Number(secondText);
  if (hour > 23 || minute > 59 || second > 59) return null;
  return {year: sessionDate.slice(0, 4), month: sessionDate.slice(5, 7), day: sessionDate.slice(8, 10),
    hour: hourText, minute: minuteText, second: secondText};
}

function sameLocalTime(left, right) {
  return ['year', 'month', 'day', 'hour', 'minute', 'second'].every(field => left[field] === right[field]);
}

function offsetMinutesAt(epochMs, timeZone) {
  const parts = zonedParts(epochMs, timeZone);
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second));
  return (asUtc - Math.floor(epochMs / 1000) * 1000) / 60_000;
}

export function localTimeToInstant(sessionDate, time, timeZone) {
  if (isExplicitInstant(time)) return time;
  const target = desiredLocalParts(sessionDate, time);
  if (!target || typeof timeZone !== 'string') return null;

  try {
    new Intl.DateTimeFormat('en-CA', {timeZone});
  } catch {
    return null;
  }

  const localAsUtc = Date.UTC(Number(target.year), Number(target.month) - 1, Number(target.day),
    Number(target.hour), Number(target.minute), Number(target.second));
  const candidateEpochs = new Set();
  for (const delta of [-36, -24, -12, 0, 12, 24, 36]) {
    const sample = localAsUtc + delta * 60 * 60 * 1000;
    const offset = offsetMinutesAt(sample, timeZone);
    if (!Number.isFinite(offset)) continue;
    const candidate = localAsUtc - offset * 60_000;
    if (sameLocalTime(zonedParts(candidate, timeZone), target)) candidateEpochs.add(candidate);
  }
  if (candidateEpochs.size !== 1) return null;
  const epoch = [...candidateEpochs][0];
  const offset = offsetMinutesAt(epoch, timeZone);
  if (!Number.isInteger(offset)) return null;
  const sign = offset >= 0 ? '+' : '-';
  const absolute = Math.abs(offset);
  const zoneOffset = `${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`;
  const instant = `${sessionDate}T${target.hour}:${target.minute}:${target.second}${zoneOffset}`;
  return isExplicitInstant(instant) ? instant : null;
}

export function instantAt(epochMs, timeZone) {
  if (!Number.isFinite(epochMs) || typeof timeZone !== 'string') return null;
  const parts = zonedParts(epochMs, timeZone);
  const offset = offsetMinutesAt(epochMs, timeZone);
  if (!Number.isInteger(offset)) return null;
  const sign = offset >= 0 ? '+' : '-';
  const absolute = Math.abs(offset);
  const zoneOffset = `${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`;
  const instant = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${zoneOffset}`;
  return isExplicitInstant(instant) ? instant : null;
}

export function eventInstant({date, time, occurredAt}, timeZone) {
  if (isExplicitInstant(occurredAt)) return occurredAt;
  if (isExplicitInstant(time)) return time;
  return localTimeToInstant(date, time, timeZone);
}

export function venueTimeZone(venue) {
  return EXCHANGE_TIME_ZONES[venue] ?? null;
}

export function prepareReadOperation(adapterId, method, params = {}, {knownVersions = null} = {}) {
  const validation = validateAdapterRequest(adapterId, method, params);
  const issues = [...validation.issues];
  const source = sourceById.get(adapterId);
  if (!source) return adapterResult(null, issues);
  for (const [key, value] of Object.entries(params ?? {})) {
    const rule = source.queryBounds[key];
    if (rule === undefined || value === null || value === undefined || typeof value !== 'string') continue;
    let valid = true;
    if (Array.isArray(rule)) valid = rule.includes(value);
    else if (rule === 'uuid') valid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
    else if (rule === 'rfc3339|uuid') valid = isExplicitInstant(value)
      || /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
    else if (rule === 'date') valid = isTradeDate(value);
    else if (rule === 'sha256') valid = /^[a-f0-9]{64}$/.test(value);
    else if (rule === 'symbol-allowlist') valid = /^(?:\d{6}|[A-Z][A-Z0-9.-]{0,14})$/.test(value);
    else if (rule === 'opaque-id') valid = /^[A-Za-z0-9._:-]{1,128}$/.test(value);
    else if (rule === 'known-version') valid = Array.isArray(knownVersions) && knownVersions.includes(value);
    else if (rule === 'rfc3339-not-future') valid = isExplicitInstant(value) && Date.parse(value) <= Date.now();
    if (!valid) issues.push(issue('SOURCE_QUERY_BOUND_INVALID', `$.params.${key}`,
      `Query value does not satisfy the frozen ${rule} bound.`));
  }
  if (issues.some(item => item.severity === 'error')) return adapterResult(null, issues);
  return adapterResult(Object.freeze({
    sourceId: adapterId,
    path: source.path,
    method: 'GET',
    query: Object.freeze({...params}),
  }), issues);
}

export function validateAdapterPayload(adapterId, payload) {
  const source = sourceById.get(adapterId);
  if (!source) return adapterResult(null, [issue('ADAPTER_NOT_ALLOWLISTED', '$.sourceId', 'Adapter is not allowlisted.')]);
  const issues = [];
  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    return adapterResult(null, [issue('SOURCE_PAYLOAD_NOT_SERIALIZABLE', '$', 'Source payload is not JSON serializable.')]);
  }
  if (typeof serialized !== 'string') {
    return adapterResult(null, [issue('SOURCE_PAYLOAD_NOT_SERIALIZABLE', '$', 'Source payload is not JSON serializable.')]);
  }
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength > source.maxResponseBytes) issues.push(issue('SOURCE_RESPONSE_TOO_LARGE', '$',
    `Source payload is ${byteLength} bytes; the allowlisted limit is ${source.maxResponseBytes}.`));
  const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.items) ? payload.items : null;
  if (rows && rows.length > source.maxRows) issues.push(issue('SOURCE_ROW_LIMIT_EXCEEDED', '$',
    `Source payload has ${rows.length} rows; the allowlisted limit is ${source.maxRows}.`));
  return adapterResult({byteLength, rowCount: rows?.length ?? null}, issues);
}
