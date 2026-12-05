import {historicalSeries} from './history.mjs';

const proxies = [
  ['091160', 'CHIPS_DAILY', null, 'KODEX 반도체'],
  ['117460', 'SECTOR_DAILY', '010060', 'KODEX 에너지화학'],
  ['102960', 'SECTOR_DAILY', '010120', 'KODEX 기계장비'],
];

export function sectorCloses(raw, [symbol, series, ticker, name]) {
  if (!raw.includes('<chartdata symbol="' + symbol + '"') || !raw.includes('timeframe="day"')) {
    throw new Error('Unexpected ETF daily chart.');
  }
  let previous = null;
  let lastDay = '';
  const rows = [];
  for (const [, key, close] of raw.matchAll(/<item data="(\d{8})\|[^|"<>]+\|[^|"<>]+\|[^|"<>]+\|(\d+(?:\.\d+)?)\|\d+" *\/>/g)) {
    const day = key.slice(0, 4) + '-' + key.slice(4, 6) + '-' + key.slice(6);
    if (day <= lastDay || !(Number(close) > 0)) throw new Error('Invalid ETF close order or price.');
    const observedAt = day + 'T15:40:00+09:00';
    const releasedAt = new Date(Date.parse(day + 'T00:00:00+09:00') + 86_400_000).toISOString();
    if (previous !== null) rows.push({series, ...(ticker && {ticker}), observedAt, releasedAt,
      source: '네이버 금융 · ' + name + ' (' + symbol + ') 종가', value: (Number(close) / previous - 1) * 100});
    previous = Number(close);
    lastDay = day;
  }
  if (!rows.length) throw new Error('Missing ETF daily bars.');
  return historicalSeries(rows);
}

export async function sectorDaily({fetcher = fetch, now = Date.now()} = {}) {
  const results = await Promise.allSettled(proxies.map(async proxy => {
    const endpoint = new URL('https://fchart.stock.naver.com/sise.nhn');
    endpoint.search = new URLSearchParams({symbol: proxy[0], timeframe: 'day', count: '100', requestType: '0'});
    const response = await fetcher(endpoint, {signal: AbortSignal.timeout(10_000), redirect: 'error'});
    if (!response.ok) throw new Error('ETF data HTTP ' + response.status);
    return sectorCloses(await response.text(), proxy).filter(row => Date.parse(row.availableAt) <= now);
  }));
  return {rows: results.flatMap(result => result.status === 'fulfilled' ? result.value : []),
    missing: results.flatMap((result, i) => result.status === 'rejected' ? [proxies[i][0]] : [])};
}
