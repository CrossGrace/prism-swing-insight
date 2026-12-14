import {validateCandleSeries, validateCloseSeries, EXCHANGE_TIME_ZONES, isTradeDate} from '../contracts/contract.mjs';
import {
  adapterResult,
  addValidation,
  exactDecimal,
  instantAt,
  issue,
  localTimeToInstant,
  provenance,
  validateAdapterPayload,
} from './common.mjs';

function validTimeRule(timeRule, venue) {
  return timeRule && typeof timeRule === 'object'
    && typeof timeRule.timeZone === 'string'
    && ['interval_start', 'interval_end'].includes(timeRule.semantics)
    && timeRule.intervalSeconds === 60
    && timeRule.sourceField === 'sessions[][1][][0]'
    && (!EXCHANGE_TIME_ZONES[venue] || EXCHANGE_TIME_ZONES[venue] === timeRule.timeZone);
}

function barInterval(date, rawTime, timeRule) {
  const sourceInstant = localTimeToInstant(date, rawTime, timeRule.timeZone);
  if (!sourceInstant) return null;
  const epoch = Date.parse(sourceInstant);
  if (timeRule.semantics === 'interval_start') {
    return {startAt: sourceInstant, endAt: instantAt(epoch + 60_000, timeRule.timeZone)};
  }
  return {startAt: instantAt(epoch - 60_000, timeRule.timeZone), endAt: sourceInstant};
}

export function normalizeMinuteDataset(dataset, {
  venue = 'KRX',
  timeframe = '1m',
  datasetId = null,
  evidenceState = 'unverified',
  timeRule = null,
  completeness = 'unknown',
  adjustment = 'unknown',
} = {}) {
  if (!dataset || typeof dataset !== 'object' || Array.isArray(dataset)) {
    return adapterResult(null, [issue('MINUTE_DATASET_INVALID', '$', 'Minute dataset must be an object.')]);
  }
  const issues = [];
  addValidation(issues, validateAdapterPayload('minute-dataset', dataset));
  if (!Array.isArray(dataset.sessions)) {
    return adapterResult(null, [issue('MINUTE_SESSIONS_REQUIRED', '$.sessions', 'Minute dataset sessions must be an array.')]);
  }
  if (!validTimeRule(timeRule, venue)) {
    return adapterResult(null, [issue('SOURCE_TIME_RULE_REQUIRED', '$.timeRule',
      'Canonical candles require the verified source time zone, time semantics, 60-second interval, and tuple field path.')]);
  }
  if (!['complete', 'partial', 'unknown'].includes(completeness)) {
    issues.push(issue('SOURCE_COMPLETENESS_INVALID', '$.completeness', 'Candle completeness must be explicit.'));
  }
  if (!['raw', 'adjusted', 'unknown'].includes(adjustment)) {
    issues.push(issue('SOURCE_ADJUSTMENT_INVALID', '$.adjustment', 'Adjustment basis must be explicit.'));
  }

  const bars = [];
  for (const [sessionIndex, session] of dataset.sessions.entries()) {
    if (!Array.isArray(session) || session.length !== 2 || !isTradeDate(session[0]) || !Array.isArray(session[1])) {
      issues.push(issue('MINUTE_SESSION_INVALID', `$.sessions[${sessionIndex}]`,
        'Each session must retain its explicit [date, bars] source shape.'));
      continue;
    }
    const [sessionDate, rows] = session;
    for (const [barIndex, row] of rows.entries()) {
      const path = `$.sessions[${sessionIndex}][1][${barIndex}]`;
      if (!Array.isArray(row) || row.length !== 6) {
        issues.push(issue('MINUTE_TUPLE_INVALID', path,
          'Minute source tuple must contain time, OHLC, and volume in their documented order.'));
        continue;
      }
      const [rawTime, rawOpen, rawHigh, rawLow, rawClose, rawVolume] = row;
      const interval = typeof rawTime === 'string' ? barInterval(sessionDate, rawTime, timeRule) : null;
      if (!interval?.startAt || !interval?.endAt) {
        issues.push(issue('MINUTE_TIME_UNVERIFIED', `${path}[0]`,
          'Minute time cannot be mapped to an unambiguous exchange interval.'));
      }
      const idSuffix = `${datasetId ?? 'dataset-unidentified'}:${sessionDate}:${sessionIndex}:${barIndex}`;
      const sourceRecordId = typeof datasetId === 'string' && datasetId ? datasetId : null;
      bars.push({
        barId: `derived-display-only:${idSuffix}`,
        identityState: 'derived-display-only',
        symbol: dataset.ticker ?? dataset.symbol ?? '',
        venue,
        sessionDate,
        timeframe,
        timeZone: timeRule.timeZone,
        startAt: interval?.startAt ?? '',
        endAt: interval?.endAt ?? '',
        open: exactDecimal(rawOpen, `${path}[1]`, issues),
        high: exactDecimal(rawHigh, `${path}[2]`, issues),
        low: exactDecimal(rawLow, `${path}[3]`, issues),
        close: exactDecimal(rawClose, `${path}[4]`, issues),
        volume: rawVolume === null ? null : exactDecimal(rawVolume, `${path}[5]`, issues),
        volumeState: rawVolume === null ? 'missing' : 'known',
        volumeBasis: 'per_bar',
        completeness: ['complete', 'partial', 'unknown'].includes(completeness) ? completeness : 'unknown',
        adjustment: ['raw', 'adjusted', 'unknown'].includes(adjustment) ? adjustment : 'unknown',
        sourceTime: {
          raw: String(rawTime),
          semantics: timeRule.semantics,
          sourceTimeZone: timeRule.timeZone,
          sourceField: timeRule.sourceField,
        },
        provenance: provenance('minute-dataset', {sourceRecordId, evidenceState}),
      });
    }
  }

  const symbol = typeof dataset.ticker === 'string' ? dataset.ticker
    : typeof dataset.symbol === 'string' ? dataset.symbol : '';
  if (!symbol) issues.push(issue('MINUTE_SYMBOL_MISSING', '$.ticker', 'Minute dataset has no explicit ticker or symbol.'));
  const series = {
    symbol,
    venue,
    timeframe,
    timeZone: timeRule.timeZone,
    bars,
    gaps: [],
    gapCoverage: 'unverified',
    provenance: provenance('minute-dataset', {sourceRecordId: datasetId, evidenceState}),
    datasetId,
    sourceVersion: dataset.version ?? null,
    validationStart: dataset.validationStart ?? null,
    sourceSessions: dataset.sessions.length,
    sourceRecord: structuredClone(dataset),
  };
  const validation = validateCandleSeries(series, {symbol, venue, timeframe});
  addValidation(issues, validation);
  return adapterResult(series, issues);
}

export function normalizeCloseOnlySeries(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return adapterResult(null, [issue('CLOSE_SERIES_SOURCE_INVALID', '$', 'Close-only source must be an object.')]);
  }
  if (Object.hasOwn(source, 'bars')) {
    return adapterResult(null, [issue('CLOSE_ONLY_HAS_CANDLES', '$.bars',
      'Close-only data is not promoted to OHLC candles.')]);
  }
  const series = structuredClone(source);
  const validation = validateCloseSeries(series);
  const issues = [];
  addValidation(issues, validation);
  return adapterResult(series, issues);
}
