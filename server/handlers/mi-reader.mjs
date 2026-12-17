import http from 'node:http';
import {TICKERS} from '../../dashboard/swing/policy-lab/runtime/contracts.mjs';
import {archiveOnly, periods, seriesOptions} from '../../dashboard/swing/gui/mi-options.mjs';

const invalid = {status: 400, body: {state: 'invalid'}};
const unavailable = {status: 503, body: {state: 'unavailable'}};
const day = value => new Date(new Date(value).getTime() + 9 * 3600000).toISOString().slice(0, 10);
// WS0012 emits UTC with six fractional digits. Retain them for availability comparisons.
const utc = value => value.replace(/(?:\.(\d+))?(?:Z|\+00:00)$/, (_, fraction = '') => '.' + fraction.padEnd(6, '0'));
const instant = value => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value) && new Date(value).toJSON()?.slice(0, 19) === value.slice(0, 19);
const validDay = value => /^\d{4}-\d\d-\d\d$/.test(value) && new Date(value).toJSON()?.startsWith(value);
let active = 0;

// Never inherit browser headers, proxy settings or redirects.
async function read(port, route, params) {
  const response = await new Promise((resolve, reject) => {
    const req = http.get({hostname: '127.0.0.1', port, headers: {Host: '127.0.0.1:' + port},
      path: '/v1/' + route + '?' + new URLSearchParams(params),
      agent: false, signal: AbortSignal.timeout(3000)}, resolve);
    req.on('error', reject);
  });
  if (response.statusCode !== 200 || !response.headers['content-type']?.startsWith('application/json')) {
    response.destroy();
    throw Error('upstream');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    if ((size += chunk.length) > 2 * 1024 * 1024) throw Error('size');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks), (key, value) => {
    // Keep source attribution, never pass source URL paths or query strings to the browser.
    if (key !== 'url') return value;
    try { return new URL(value).hostname; } catch { return undefined; }
  });
  if (data.api !== 1 || data.schema !== 1 || !archiveOnly(data) ||
      !instant(data.asOf) || day(data.asOf) !== data.date || Date.parse(data.asOf) > Date.now() ||
      (params.asOf && utc(data.asOf) !== utc(params.asOf))) throw Error('contract');
  return data;
}

function rows(items, max, data, matches) {
  if (!Array.isArray(items) || items.length > max || !items.every(r =>
    validDay(r.day) && r.day <= data.date && instant(r.captured) && instant(r.available) &&
    (r.inserted === undefined || instant(r.inserted)) &&
    utc(r.captured) <= utc(r.available) && utc(r.available) <= utc(data.asOf) &&
    ['observed','late','reconstructed'].includes(r.origin) &&
    ['complete','partial','error','missing'].includes(r.quality) && r.source && r.vintage && r.payload && matches(r)))
    throw Error('rows');
  return items;
}

// One response supplies both the candle and its four averages. Never join by position.
async function kisChart(port, series, asOf, offset) {
  const stock = series === 'KIS.010060';
  const identity = {entity:stock ? 'KR.010060' : series, source:'ohlcv', provider:'KIS',
    origin:'late', priceBasis:stock ? 'unadjusted' : 'index_reported'};
  const data = await read(port, 'indicators', {...identity, maPeriods:periods.join(','), asOf, offset, limit:100});
  const matches = r => r.source === identity.source && r.provider === identity.provider &&
    r.origin === identity.origin && r.priceBasis === identity.priceBasis &&
    r.config?.ma_method === 'simple_moving_average' && JSON.stringify(r.config.ma_periods) === JSON.stringify(periods);
  if (!matches(data) || !data.configHash || data.entity !== identity.entity || data.version !== 'mi-daily-indicators-read-v1' ||
      data.settingsStatus !== 'explicit_request' || !Array.isArray(data.items) || data.items.length > 100 ||
      (data.itemsNext !== null && data.itemsNext !== Number(offset)+100)) throw Error('series');
  let before = data.date;
  const items = data.items.map(r => {
    const p = r.raw;
    if (!matches(r) || r.version !== data.version || r.config_hash !== data.configHash ||
        !validDay(r.d) || r.d >= before || r.bar_quality !== 'complete' ||
        ![p.open,p.high,p.low,p.close].every(Number.isFinite) || p.low <= 0 ||
        p.low > Math.min(p.open,p.close) || p.high < Math.max(p.open,p.close) ||
        !(p.volume === null || (Number.isFinite(p.volume) && p.volume >= 0))) throw Error('bar');
    before = r.d;
    const s = r.session;
    const verified = s?.calendar_quality === 'complete' && Number.isSafeInteger(s.sequence) &&
      s.calendar_source && s.calendar_revision;
    const averages = periods.map((_, i) => {
      const point = r.points['ma'+(i+1)];
      if (!verified || point?.ready !== true || point.readiness !== 'ready' ||
          point.source_quality !== 'complete') return null;
      if (!Number.isFinite(point.value) || point.value <= 0 || point.plot_date !== r.d || point.plot_source_date !== r.d ||
          point.plot_status !== 'same_day' || !instant(point.captured_at) || !instant(point.available_at) ||
          utc(point.captured_at) < utc(r.captured) || utc(point.available_at) < utc(r.available) ||
          utc(point.captured_at) > utc(point.available_at) || utc(point.available_at) > utc(asOf))
        throw Error('point');
      return point.value;
    });
    return {...identity, day:r.d, slot:'1d', kind:'series', quality:r.bar_quality, vintage:r.vintage,
      captured:r.captured, available:r.available, averages, sequence:verified ? s.sequence : null,
      calendar:verified ? JSON.stringify([s.calendar_source,s.calendar_revision]) : null,
      payload:{open:p.open, high:p.high, low:p.low, close:p.close, volume:p.volume, provider:'KIS'}};
  });
  return {chart:rows(items,100,data,()=>true), chartNext:data.itemsNext};
}

export async function miSnapshot(query, env = process.env) {
  const port = env.PRISM_MI_PORT, lane = env.PRISM_MI_LANE;
  if (!('PRISM_MI_PORT' in env || 'PRISM_MI_LANE' in env)) return unavailable;
  if (typeof port !== 'string' || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535 ||
      port === env.PRISM_LOCAL_PORT || lane !== 'archive')
    return {status: 503, body: {state:'unavailable', reason:'mi_archive_config'}};
  const {view, ticker, date, series = '1d', offset = '0', currentOffset = '0', chartOffset = '0', asOf} = Object.fromEntries(query);
  if (query.size > 8 || [...query.keys()].some(k => query.getAll(k).length !== 1 ||
      !['view','ticker','date','series','offset','currentOffset','chartOffset','asOf'].includes(k)) ||
      view !== 'market-intelligence' || !TICKERS.has(ticker) || !Object.hasOwn(seriesOptions, series) ||
      (series === 'KIS.010060' && ticker !== '010060') ||
      Number(chartOffset) % 100 !== 0 ||
      ![offset,currentOffset,chartOffset].every(n => /^(0|[1-9]\d{0,5}|1000000)$/.test(n)) ||
      (date !== undefined && (!validDay(date) || date > day(Date.now()))) ||
      (asOf !== undefined && (!instant(asOf) || Date.parse(asOf) > Date.now() || date && day(asOf) !== date))) return invalid;
  if (active >= 3) return unavailable;
  active++;
  try {
    const entity = 'KR.' + ticker;
    const cutoff = asOf ?? (date && date < day(Date.now()) ? date + 'T14:59:59.999999+00:00' : null);
    const data = await read(port, 'today', {entity, limit: 20, offset, currentOffset, ...(cutoff && {asOf: cutoff})});
    const related = r => [entity, 'GLOBAL'].includes(r.entity);
    rows(data.current, 100, data, r => r.day === data.date && (['sector','market'].includes(r.kind) ||
      (r.kind === 'stock' && r.entity === entity) || (r.kind === 'summary' && related(r))));
    rows(data.previous, 20, data, r => r.day < data.date && r.kind === 'summary' && related(r));
    if (!Array.isArray(data.issues) || data.issues.length > 30 ||
        !data.issues.every(issue => issue && typeof issue.status === 'string')) return unavailable;
    const macro = series.startsWith('FRED.');
    const target = macro ? series : entity, interval = macro ? '1d' : series;
    let chart = null, chartNext = null;
    if (series === 'KIS.010060' || series.startsWith('INDEX.')) {
      try { ({chart, chartNext} = await kisChart(port, series, data.asOf, chartOffset)); }
      catch { /* Keep today's reports, never substitute a different series. */ }
    } else try {
      const result = await read(port, 'chart', {entity: target, interval, asOf: data.asOf, offset: chartOffset, limit: 100});
      chart = rows(result.items, 100, result, r => r.entity === target &&
        !(series === '1d' && r.payload.provider === 'KIS' && (r.day >= data.date || r.quality !== 'complete')) && r.kind === 'series' &&
        ['complete','partial'].includes(r.quality) && (interval === '1d' ? r.slot === '1d' : /^1m:(?:[01]\d|2[0-3])[0-5]\d00$/.test(r.slot)) &&
        Number.isFinite(macro ? r.payload.value : r.payload.close));
      // Never present a mixed legacy/minute aggregate and KIS archive as one daily series.
      if (series === '1d' && chart.some(r => r.payload.provider === 'KIS') &&
          new Set(chart.map(r => JSON.stringify([r.source,r.payload.provider,r.payload.price_basis,r.origin]))).size > 1)
        chart = null;
      if (result.itemsNext === Number(chartOffset) + 100 && result.itemsNext <= 1000000)
        chartNext = result.itemsNext;
    } catch { /* Keep valid reports visible on an independent chart failure. */ }
    return {status: 200, body: {view, ticker, mi: {date: data.date, asOf: data.asOf, lane, pit: false,
      current: data.current, previous: data.previous, issues: data.issues, previousNext: data.previousNext,
      currentNext: data.currentNext, series, chart, chartNext}}};
  } catch {
    return unavailable;
  } finally {
    active--;
  }
}
