export const MARKET_SERIES = Object.freeze({
  KOSPI_MINUTE: '%', KOSDAQ_MINUTE: '%', KOSPI_DAILY: '%', KOSDAQ_DAILY: '%',
  SP500: '%', NASDAQ: '%', SOLAR_DAILY: '%', US10Y: 'bp', KRWUSD: '%',
  STOCK_SECTOR: '%', SEMICONDUCTORS: '%', SECTOR_DAILY: '%', CHIPS_DAILY: '%', FOREIGN_FLOW: 'KRW', INSTITUTION_FLOW: 'KRW',
  STOCK_RETURN_5M: '%', RATE_DECISION: 'bp', ECONOMIC_EVENT: 'text', NEWS: 'text', DART: 'text',
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAX_AGE = {
  KOSPI_MINUTE: 15 * MINUTE, KOSDAQ_MINUTE: 15 * MINUTE,
  SECTOR_DAILY: 4 * 24 * HOUR, CHIPS_DAILY: 4 * 24 * HOUR, STOCK_RETURN_5M: 5 * MINUTE,
  STOCK_SECTOR: 30 * MINUTE, SEMICONDUCTORS: 30 * MINUTE,
  FOREIGN_FLOW: 30 * MINUTE, INSTITUTION_FLOW: 30 * MINUTE, NEWS: 12 * HOUR, DART: 24 * HOUR,
};

export function timestamp(value) {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && new Date(value.slice(0, 10) + 'T00:00:00Z').toJSON()?.slice(0, 10) === value.slice(0, 10)
    ? Date.parse(value) : NaN;
}

export function openTime(date, minute) {
  return Date.parse(date + 'T00:00:00+09:00') + minute * MINUTE;
}

function marketRegime(kospi, kosdaq, priorKospi, priorKosdaq, sector, chips) {
  if (![kospi, kosdaq].every(Number.isFinite)) return 'MISSING';
  if (Math.min(kospi, kosdaq) <= -3 && Math.max(kospi, kosdaq) <= -1) return 'CRISIS';
  if (kospi <= -1 && kosdaq <= -1) return 'BEAR';
  if (sector != null && chips != null && chips - sector >= 2 && chips >= 1 && sector <= 0) return 'SECTOR_ROTATION';
  if (kospi >= 1 && kosdaq >= 1) return 'STRONG_BULL';
  if (Number.isFinite(priorKospi) && Number.isFinite(priorKosdaq)
      && priorKospi >= 1 && priorKosdaq >= 1 && (kospi + kosdaq) / 2 < 0) return 'BULL_PULLBACK';
  return 'SIDEWAYS';
}

export function marketTimeline(rows = []) {
  if (!Array.isArray(rows) || rows.length > 160_000) throw new Error('시장 관측 배열을 확인하세요.');
  const indexes = new Map(Object.keys(MARKET_SERIES).map(series => [series, []]));
  const ids = new Set();
  for (const row of rows) {
    const {id, series, observedAt, availableAt, value, source, ticker} = row ?? {};
    const observed = timestamp(observedAt);
    const available = timestamp(availableAt);
    const unit = MARKET_SERIES[series];
    if (!indexes.has(series) || typeof id !== 'string' || !id.trim() || id.length > 128 || ids.has(id)
        || !(observed <= available)
        || typeof source !== 'string' || !source.trim() || source.length > 200
        || (ticker !== undefined && !['010060', '010120'].includes(ticker))
        || (unit === 'text' ? typeof value !== 'string' || !value.trim() || value.length > 500 : !Number.isFinite(value))) {
      throw new Error('시장 관측의 출처·시각·데이터 형식 또는 중복 ID를 확인하세요.');
    }
    indexes.get(series).push({id, series, observedAt, availableAt, value, source, ticker, observed, available});
    ids.add(id);
  }
  for (const samples of indexes.values()) samples.sort((a, b) => a.available - b.available || a.observed - b.observed || a.id.localeCompare(b.id));
  return (asOf, ticker) => {
    const evidence = {};
    for (const [series, samples] of indexes) {
      let first = 0, last = samples.length;
      while (first < last) {
        const middle = (first + last) >>> 1;
        if (samples[middle].available <= asOf) first = middle + 1;
        else last = middle;
      }
      const cutoff = asOf - (MAX_AGE[series] ?? 4 * 24 * HOUR);
      let latest;
      for (let index = first - 1; index >= 0 && samples[index].available >= cutoff; index--) {
        const row = samples[index];
        if (row.observed < cutoff || (row.ticker !== undefined && row.ticker !== ticker)) continue;
        if (!latest || row.observed > latest.observed) latest = row;
        if (row.observed === row.available && row === latest) break;
      }
      if (latest) {
        const {observed, available, ...item} = latest;
        evidence[series] = item;
      }
    }
    const get = series => evidence[series]?.value ?? null;
    const intraday = ['KOSPI_MINUTE', 'KOSDAQ_MINUTE'].every(series => get(series) !== null);
    const marketBasis = intraday ? 'INTRADAY' :
      ['KOSPI_DAILY', 'KOSDAQ_DAILY'].every(series => get(series) !== null) ? 'PRIOR_CLOSE' : 'MISSING';
    const regime = marketRegime(get(intraday ? 'KOSPI_MINUTE' : 'KOSPI_DAILY'),
      get(intraday ? 'KOSDAQ_MINUTE' : 'KOSDAQ_DAILY'), intraday ? get('KOSPI_DAILY') : null,
      intraday ? get('KOSDAQ_DAILY') : null, intraday ? get('STOCK_SECTOR') : get('SECTOR_DAILY'),
      intraday ? get('SEMICONDUCTORS') : get('CHIPS_DAILY'));
    const cause = regime === 'CRISIS' || regime === 'BEAR' ? 'MARKET_SELL_OFF'
      : regime === 'SECTOR_ROTATION' ? 'SECTOR_ROTATION'
      : get('RATE_DECISION') >= 25 ? 'RATE_INCREASE' : regime === 'MISSING' ? 'MISSING' : 'NO_CONFIRMED_SHOCK';
    return {asOf: new Date(asOf).toISOString(), ticker, regime, marketBasis, cause, evidence,
      missing: Object.keys(MARKET_SERIES).filter(series => !Object.hasOwn(evidence, series))};
  };
}

export function priorVolatility(sessions) {
  const history = [];
  let precedingClose = null;
  return new Map(sessions.map(({date, complete, high, low, close}) => {
    const atr = history.length === 14 ? history.reduce((sum, range) => sum + range, 0) / history.length : null;
    const priorPct = atr !== null && precedingClose ? atr / precedingClose * 100 : null;
    if (complete) {
      history.push(precedingClose ? Math.max(high - low, Math.abs(high - precedingClose), Math.abs(low - precedingClose)) : high - low);
      if (history.length > 14) history.shift();
      precedingClose = close;
    } else {
      history.length = 0;
      precedingClose = null;
    }
    return [date, priorPct];
  }));
}
