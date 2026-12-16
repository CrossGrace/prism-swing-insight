import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {marketIntelligenceStore} from './local_market_intelligence_store.mjs';

const DAY = 86_400_000;
const FRED = 'https://fred.stlouisfed.org/series/NASDAQCOM';
const TAN = 'https://stockanalysis.com/etf/tan/history/';
const feeds = {
  NASDAQ: {source: 'Nasdaq Composite · FRED NASDAQCOM', url: FRED},
  SOLAR_DAILY: {source: 'Invesco Solar ETF (TAN) · Stock Analysis', url: TAN, ticker: '010060'},
};

export function nasdaqCloses(csv) {
  const [header, ...rows] = csv.trim().split(/\r?\n/);
  if (header !== 'observation_date,NASDAQCOM') throw new Error('NASDAQCOM CSV header invalid.');
  return rows.map(row => row.split(',')).filter(([, close]) => close !== '' && close !== '.')
    .map(([date, close]) => [date, Number(close)]);
}

export function solarCloses(html) {
  // Read the embedded daily history series (the visible table only shows its first page).
  const bars = html.matchAll(/\{(?:t:"\d{4}-\d{2}-\d{2}"|a:[\d.]+),[^{}]+\}/g);
  return [...bars].flatMap(([bar]) => {
    const date = /[{,]t:"(\d{4}-\d{2}-\d{2})"/.exec(bar)?.[1];
    const close = /[, ]c:([\d.]+)(?=[,}])/.exec(bar)?.[1];
    return date && close && /,v:\d+/.test(bar) && /,h:[\d.]+/.test(bar) ? [[date, Number(close)]] : [];
  });
}

export function closeObservations(series, closes, capturedAt, firstDay) {
  const feed = feeds[series];
  const sorted = [...closes].sort(([left], [right]) => left.localeCompare(right));
  if (sorted.length < 2 || sorted.some(([date, close], index) => !/^\d{4}-\d{2}-\d{2}$/.test(date)
    || new Date(date + 'T00:00:00Z').toJSON()?.slice(0, 10) !== date
    || !Number.isFinite(close) || close <= 0 || sorted[index - 1]?.[0] === date)) {
    throw new Error('Invalid or incomplete close series.');
  }
  return sorted.slice(1).flatMap(([date, close], index) => {
    if (date < firstDay) return [];
    // 16:00 US Eastern is at or before 21:00 UTC, including early closes.
    const observedAt = date + 'T21:00:00Z';
    // The early-morning threshold is an estimate of quote availability for backfilled data.
    // An actual network capture always uses its receipt timestamp.
    const availableAt = capturedAt ?? date + 'T22:30:00Z';
    if (Date.parse(observedAt) > Date.parse(availableAt)) return [];
    return [{series, ...(feed.ticker ? {ticker: feed.ticker} : {}), id: 'MI-close:' + series + ':' + date,
      observedAt, availableAt, marketDate: date, close, value: (close / sorted[index][1] - 1) * 100,
      source: feed.source, url: feed.url, historicalOnly: !capturedAt,
      availabilityBasis: capturedAt ? 'captured' : 'estimated_public_close'}];
  });
}

async function fetchCloses(series, since, fetcher = fetch) {
  const url = series === 'NASDAQ'
    ? 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=NASDAQCOM&cosd=' + since
    : TAN;
  const response = await fetcher(url, {redirect: 'error', signal: AbortSignal.timeout(20_000)});
  if (!response.ok) throw new Error('Close provider HTTP ' + response.status);
  const body = await response.text();
  return (series === 'NASDAQ' ? nasdaqCloses : solarCloses)(body);
}

export function validLocalClose(record, series, marketDate, cutoff) {
  const row = record?.payload;
  return row?.id === 'MI-close:' + series + ':' + marketDate && record.id === row.id
    && row.marketDate === marketDate && row.series === series && record.series === series
    && row.source === feeds[series].source && row.url === feeds[series].url && record.source === row.source
    && row.historicalOnly === false && row.availabilityBasis === 'captured'
    && !row.reconstructed && !row.synthetic && !row.partial && !row.backfilled
    && Number.isFinite(row.close) && row.close > 0 && Number.isFinite(row.value)
    && row.availableAt === record.available_at && row.observedAt === record.observed_at
    && row.observedAt === marketDate + 'T21:00:00Z'
    && Date.parse(row.availableAt) >= Date.parse(row.observedAt) && Date.parse(row.availableAt) <= cutoff;
}

export async function collectCloses({store = marketIntelligenceStore(), session, fetcher = fetch, clock = () => new Date(), log = console.log} = {}) {
  const dayAgo = days => new Date(+clock() - days * DAY).toISOString().slice(0, 10);
  const entries = await Promise.allSettled(Object.keys(feeds).map(async series => {
    if (session) {
      const id = 'MI-close:' + series + ':' + session.usSession;
      const [prior] = await store('prism_v3_market_history', {id: 'eq.' + id});
      if (prior) {
        if (validLocalClose(prior, series, session.usSession, +clock())) return;
        throw new Error('close_conflict');
      }
    }
    const closes = await fetchCloses(series, dayAgo(14), fetcher);
    const rows = closeObservations(series, closes, clock().toISOString(), dayAgo(7));
    if (session && !rows.some(row => row.marketDate === session.usSession)) throw new Error('missing_close');
    if (!rows.length) throw new Error('No recent completed sessions for ' + series);
    const records = rows.map(row => ({id: row.id, ticker: row.ticker ?? null, series: row.series,
      observed_at: row.observedAt, available_at: row.availableAt, source: row.source, payload: row}));
    await store('prism_v3_market_history', {on_conflict: 'id'}, {
      method: 'POST', body: JSON.stringify(records), prefer: 'resolution=ignore-duplicates',
    });
    log(series + ': ' + rows.length + ' completed observations checked');
  }));
  const failed = Object.keys(feeds).flatMap((series, index) => {
    const entry = entries[index];
    if (entry.status !== 'rejected') return [];
    const reason = entry.reason instanceof Error ? entry.reason.message : 'Unknown provider error';
    return [series + ' (' + reason.slice(0, 180) + ')'];
  });
  if (failed.length) {
    throw new Error('Unavailable close series: ' + failed.join('; '));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const paths = process.argv.slice(2);
    const [first, second] = paths;
    if (paths.length && paths.length !== 2) throw new Error('Pass both archive files, or no files for live collection.');
    if (first && second) {
      const closes = [nasdaqCloses(readFileSync(first, 'utf8')), solarCloses(readFileSync(second, 'utf8'))];
      console.log(JSON.stringify(Object.keys(feeds).flatMap((series, index) =>
        closeObservations(series, closes[index], null, '2026-09-09').filter(row => row.marketDate <= '2026-12-04'))));
    } else {
      await collectCloses();
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
