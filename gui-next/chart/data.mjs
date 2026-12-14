import {EXCHANGE_TIME_ZONES, exchangeDate, validateCandleSeries} from '../contracts/contract.mjs';

export const CHART_TIMEFRAMES = Object.freeze(['1m', '1d', '1w']);
export const CHART_TIME_ZONE = 'Asia/Seoul';
export const MAX_INTRADAY_GAP_POINTS = 1440;

const dateFormatters = new Map();
const dateTimeFormatters = new Map();

function getDateFormatter(timeZone) {
  if (!dateFormatters.has(timeZone)) dateFormatters.set(timeZone, new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }));
  return dateFormatters.get(timeZone);
}

function getDateTimeFormatter(timeZone) {
  if (!dateTimeFormatters.has(timeZone)) dateTimeFormatters.set(timeZone, new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }));
  return dateTimeFormatters.get(timeZone);
}

function asBusinessDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '');
  if (!match) throw new TypeError(`Invalid exchange session date: ${value}`);
  const [, year, month, day] = match.map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new TypeError(`Invalid exchange session date: ${value}`);
  }
  return {year, month, day};
}

function dateKey(value) {
  return `${String(value.year).padStart(4, '0')}-${String(value.month).padStart(2, '0')}-${String(value.day).padStart(2, '0')}`;
}

export function chartTimeForBar(bar, timeframe = bar?.timeframe) {
  if (!bar || !CHART_TIMEFRAMES.includes(timeframe)) throw new TypeError('A supported timeframe and candle are required.');
  if (timeframe === '1m') {
    const milliseconds = Date.parse(bar.startAt);
    if (!Number.isSafeInteger(milliseconds) || milliseconds % 1000 !== 0) {
      throw new TypeError(`Candle ${bar.barId ?? ''} has no exact whole-second start time.`);
    }
    return Math.floor(milliseconds / 1000);
  }
  return asBusinessDay(bar.sessionDate);
}

export function chartTimeKey(time) {
  if (typeof time === 'number') return `t:${time}`;
  if (typeof time === 'string') return `d:${time}`;
  if (time && typeof time === 'object') return `d:${dateKey(time)}`;
  throw new TypeError('Unsupported chart time value.');
}

export function formatExchangeDate(time, timeZone = CHART_TIME_ZONE) {
  if (typeof time === 'number') {
    const instant = new Date(time * 1000);
    const parts = Object.fromEntries(getDateFormatter(timeZone).formatToParts(instant).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  }
  if (typeof time === 'string') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(time)) return dateKey(asBusinessDay(time));
    const instant = new Date(time);
    if (!Number.isFinite(instant.getTime())) throw new TypeError('Invalid chart time.');
    return formatExchangeDate(Math.floor(instant.getTime() / 1000), timeZone);
  }
  if (time && typeof time === 'object') return dateKey(asBusinessDay(dateKey(time)));
  throw new TypeError('Unsupported chart time value.');
}

export function formatExchangeTime(time, timeZone = CHART_TIME_ZONE) {
  let instant;
  if (typeof time === 'number') instant = new Date(time * 1000);
  else if (typeof time === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(time)) return formatExchangeDate(time, timeZone);
  else if (typeof time === 'string') instant = new Date(time);
  else if (time && typeof time === 'object') return formatExchangeDate(time, timeZone);
  else throw new TypeError('Unsupported chart time value.');
  if (!Number.isFinite(instant.getTime())) throw new TypeError('Invalid chart time.');
  const parts = Object.fromEntries(getDateTimeFormatter(timeZone).formatToParts(instant).map(part => [part.type, part.value]));
  return `${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}

export function formatKstDate(time) { return formatExchangeDate(time, CHART_TIME_ZONE); }
export function formatKstTime(time) { return formatExchangeTime(time, CHART_TIME_ZONE); }

export function sessionDateForChartTime(time, timeZone = CHART_TIME_ZONE) {
  if (typeof time === 'number') {
    const instant = new Date(time * 1000);
    if (!Number.isFinite(instant.getTime())) return null;
    return exchangeDate(instant.toISOString(), timeZone);
  }
  if (typeof time === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(time)) {
    try { return dateKey(asBusinessDay(time)); } catch { return null; }
  }
  if (time && typeof time === 'object') {
    try { return dateKey(asBusinessDay(dateKey(time))); } catch { return null; }
  }
  return null;
}

function validationError(validation) {
  const issue = validation.errors[0];
  const error = new TypeError(`${issue.code} at ${issue.path}: ${issue.message}`);
  error.code = issue.code;
  error.validation = validation;
  return error;
}

function decimalValue(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new TypeError(`Candle ${field} is not a finite chart value.`);
  return number;
}

function gapWhitespace(series, gap, index, maxGapPoints, timeZone) {
  if (series.timeframe !== '1m' || gap.reason !== 'source_gap') return {times: [], status: 'metadata_only'};
  const start = Date.parse(gap.fromAt);
  const end = Date.parse(gap.toAt);
  const span = end - start;
  if (exchangeDate(gap.fromAt, timeZone) !== exchangeDate(gap.toAt, timeZone)) {
    return {times: [], status: 'cross_session_metadata_only'};
  }
  if (span <= 0 || span % 60_000 !== 0) return {times: [], status: 'unaligned_metadata_only'};
  const count = span / 60_000;
  if (count > maxGapPoints) return {times: [], status: 'gap_limit_metadata_only'};
  const times = [];
  for (let milliseconds = start; milliseconds < end; milliseconds += 60_000) {
    times.push({time: Math.floor(milliseconds / 1000), gapIndex: index});
  }
  return {times, status: 'expanded_as_whitespace'};
}

export function prepareChartData(series, {maxGapPoints = MAX_INTRADAY_GAP_POINTS} = {}) {
  const validation = validateCandleSeries(series);
  if (!validation.valid) throw validationError(validation);
  if (!CHART_TIMEFRAMES.includes(series.timeframe)) throw new TypeError('Unsupported candle timeframe.');
  if (!Number.isInteger(maxGapPoints) || maxGapPoints < 0) throw new TypeError('maxGapPoints must be a non-negative integer.');
  const timeZone = series.timeZone ?? series.bars[0]?.timeZone ?? EXCHANGE_TIME_ZONES[series.venue];
  if (typeof timeZone !== 'string' || !timeZone) throw new TypeError('CANDLE_TIME_ZONE_REQUIRED');
  try { new Intl.DateTimeFormat('en-US', {timeZone}); }
  catch { throw new TypeError(`CANDLE_TIME_ZONE_INVALID: ${timeZone}`); }
  if (series.bars.some(bar => bar.timeZone !== timeZone)) throw new TypeError('CANDLE_SERIES_TIME_ZONE_MISMATCH');

  const barsById = new Map();
  const chartTimeByBarId = new Map();
  const chartTimeline = new Map();
  const candleBars = [];
  const candleByTimeKey = new Map();
  const volume = [];
  const volumeStateByBarId = new Map();
  const timeOwner = new Map();

  for (const bar of series.bars) {
    const time = chartTimeForBar(bar, series.timeframe);
    const key = chartTimeKey(time);
    if (timeOwner.has(key)) {
      const error = new TypeError(`Multiple source candles map to one chart time: ${timeOwner.get(key)} and ${bar.barId}.`);
      error.code = 'DUPLICATE_CHART_TIME';
      throw error;
    }
    timeOwner.set(key, bar.barId);
    const candle = {
      time,
      open: decimalValue(bar.open, 'open'),
      high: decimalValue(bar.high, 'high'),
      low: decimalValue(bar.low, 'low'),
      close: decimalValue(bar.close, 'close'),
    };
    barsById.set(bar.barId, bar);
    chartTimeByBarId.set(bar.barId, time);
    candleBars.push({bar, candle, time, key});
    candleByTimeKey.set(key, candle);
    chartTimeline.set(key, {time, kind: 'bar', barId: bar.barId});
    volumeStateByBarId.set(bar.barId, {state: bar.volumeState, basis: bar.volumeBasis, value: bar.volume});
    if (bar.volumeState === 'known') {
      volume.push({
        time,
        value: decimalValue(bar.volume, 'volume'),
        color: Number(bar.close) >= Number(bar.open) ? '#d4514c' : '#3977bd',
        barId: bar.barId,
      });
    }
  }

  const gaps = series.gaps.map((gap, index) => {
    const expanded = gapWhitespace(series, gap, index, maxGapPoints, timeZone);
    for (const point of expanded.times) {
      const key = chartTimeKey(point.time);
      if (!chartTimeline.has(key)) chartTimeline.set(key, {time: point.time, kind: 'whitespace', gapIndex: index});
    }
    return {...gap, gapIndex: index, whitespaceCount: expanded.times.length, renderState: expanded.status};
  });

  const orderedTimeline = [...chartTimeline.values()].sort((left, right) => {
    const leftValue = typeof left.time === 'number' ? left.time : dateKey(left.time);
    const rightValue = typeof right.time === 'number' ? right.time : dateKey(right.time);
    return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
  });
  const candleData = orderedTimeline.map(point => {
    if (point.kind === 'whitespace') return {time: point.time};
    return candleByTimeKey.get(chartTimeKey(point.time));
  });

  return {
    symbol: series.symbol,
    venue: series.venue,
    timeframe: series.timeframe,
    timeZone,
    evidenceState: series.provenance.evidenceState,
    candles: candleBars.map(item => item.candle),
    candleData,
    volume,
    barsById,
    chartTimeByBarId,
    volumeStateByBarId,
    gaps,
    chartTimeline: orderedTimeline,
    sessionDateByTime: new Map(candleBars.map(item => [item.key, item.bar.sessionDate])),
  };
}

export function resolveAutomaticTimeframe({mode = 'auto', currentTimeframe, visibleSessionCount}) {
  if (!CHART_TIMEFRAMES.includes(currentTimeframe)) throw new TypeError('currentTimeframe must be 1m, 1d, or 1w.');
  if (mode !== 'auto' && mode !== 'manual') throw new TypeError('mode must be auto or manual.');
  if (mode === 'manual' || !Number.isFinite(visibleSessionCount) || visibleSessionCount < 0) return currentTimeframe;
  if (currentTimeframe === '1d' && visibleSessionCount <= 5) return '1m';
  if (currentTimeframe === '1d' && visibleSessionCount >= 180) return '1w';
  if (currentTimeframe === '1m' && visibleSessionCount >= 10) return '1d';
  if (currentTimeframe === '1w' && visibleSessionCount <= 120) return '1d';
  return currentTimeframe;
}

export function cursorSessionDateAtCenter(chart, timeZone = CHART_TIME_ZONE) {
  const timeScale = chart?.timeScale?.();
  if (!timeScale || typeof timeScale.coordinateToTime !== 'function' || typeof timeScale.width !== 'function') return null;
  const time = timeScale.coordinateToTime(timeScale.width() / 2);
  return time === null || time === undefined ? null : sessionDateForChartTime(time, timeZone);
}

export function restoreCursorSessionDate(chart, prepared, sessionDate, {visibleBars = 80} = {}) {
  if (typeof sessionDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) return false;
  const anchor = prepared.chartTimeline.find(point => point.kind === 'bar'
    && prepared.barsById.get(point.barId)?.sessionDate === sessionDate);
  if (!anchor) return false;
  const index = prepared.chartTimeline.findIndex(point => chartTimeKey(point.time) === chartTimeKey(anchor.time));
  const span = Math.max(2, Math.min(500, Math.floor(visibleBars)));
  const from = Math.max(0, index - Math.floor(span / 2));
  chart.timeScale().setVisibleLogicalRange({from, to: from + span});
  return true;
}
