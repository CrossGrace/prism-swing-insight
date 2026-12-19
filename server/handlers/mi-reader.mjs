import http from 'node:http';
import {TICKERS} from '../../dashboard/swing/policy-lab/runtime/contracts.mjs';
import {archiveOnly, isDomesticIndex, seriesOptions} from '../../dashboard/swing/gui/mi-options.mjs';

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
export function openArchive(port, route, params) {
  return new Promise((resolve, reject) => {
    const req = http.get({hostname: '127.0.0.1', port, headers: {Host: '127.0.0.1:' + port},
      path: '/v1/' + route + '?' + new URLSearchParams(params),
      agent: false, signal: AbortSignal.timeout(3000)}, resolve);
    req.on('error', reject);
  });
}

async function read(port, route, params) {
  const response = await openArchive(port, route, params);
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

export function archivePort(env) {
  const port = env.PRISM_MI_PORT;
  return typeof port === 'string' && /^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535 &&
    port !== env.PRISM_LOCAL_PORT && env.PRISM_MI_LANE === 'archive' ? port : null;
}

export async function miSnapshot(query, env = process.env) {
  if (!('PRISM_MI_PORT' in env || 'PRISM_MI_LANE' in env)) return unavailable;
  const port = archivePort(env), lane = env.PRISM_MI_LANE;
  if (!port) return {status: 503, body: {state:'unavailable', reason:'mi_archive_config'}};
  const {view, ticker, date, series = '1d', offset = '0', currentOffset = '0', chartOffset = '0', asOf} = Object.fromEntries(query);
  if (query.size > 8 || [...query.keys()].some(k => query.getAll(k).length !== 1 ||
      !['view','ticker','date','series','offset','currentOffset','chartOffset','asOf'].includes(k)) ||
      view !== 'market-intelligence' || !TICKERS.has(ticker) || !Object.hasOwn(seriesOptions, series) ||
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
    const krIndex = isDomesticIndex(series);
    const target = macro || krIndex ? series : entity;
    const interval = macro || krIndex ? '1d' : series;
    let chart = null, chartNext = null;
    try {
      const result = await read(port, 'chart', {entity: target, interval, asOf: data.asOf, offset: chartOffset, limit: 100});
      chart = rows(result.items, 100, result, r => r.entity === target && r.kind === 'series' &&
        (!krIndex || r.inserted === undefined || utc(r.inserted) <= utc(result.asOf)) &&
        ['complete','partial'].includes(r.quality) && (interval === '1d' ? r.slot === '1d' : /^1m:(?:[01]\d|2[0-3])[0-5]\d00$/.test(r.slot)) &&
        Number.isFinite(macro ? r.payload.value : r.payload.close));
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
