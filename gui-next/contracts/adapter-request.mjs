import {readFileSync} from 'node:fs';
import {isTradeDate, validateBoundedRange} from './contract.mjs';

const adapterPolicy = JSON.parse(readFileSync(new URL('./adapter-allowlist.v1.json', import.meta.url), 'utf8'));
const adapterById = new Map(adapterPolicy.sources.map(source => [source.id, source]));

export function getAdapterSource(adapterId) {
  return adapterById.get(adapterId) ?? null;
}

function result(issues) {
  return {
    valid: !issues.some(item => item.severity === 'error'),
    issues,
    errors: issues.filter(item => item.severity === 'error'),
    warnings: issues.filter(item => item.severity === 'warning'),
  };
}

function issue(issues, code, path, message, severity = 'error') {
  issues.push({code, path, message, severity});
}

export function validateAdapterRequest(adapterId, method, params = {}) {
  const issues = [];
  const source = getAdapterSource(adapterId);
  if (!source) return result([{code: 'ADAPTER_NOT_ALLOWLISTED', path: '$.adapterId', message: 'Adapter is not allowlisted.', severity: 'error'}]);
  if (method !== source.method || method !== 'GET') issue(issues, 'METHOD_NOT_ALLOWED', '$.method', 'Only the exact allowlisted GET operation is available.');
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return result([{code: 'QUERY_INVALID', path: '$.params', message: 'Query parameters must be a plain object.', severity: 'error'}]);
  }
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
