import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export function naverIndexDaily(raw, symbol) {
  if (!['KOSPI', 'KOSDAQ'].includes(symbol) || raw?.code !== symbol
      || raw.periodType !== 'dayCandle' || !Array.isArray(raw.priceInfos)) {
    throw new Error('Provide a matching Naver KOSPI/KOSDAQ daily candle response.');
  }
  let previous = null, lastDay = '';
  return raw.priceInfos.flatMap(({localDate, closePrice}) => {
    if (!/^\d{8}$/.test(localDate) || localDate <= lastDay || !Number.isFinite(closePrice) || closePrice <= 0) {
      throw new Error('Invalid or unordered index candles.');
    }
    const day = localDate.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
    const observedAt = day + 'T15:40:00+09:00';
    const close = Date.parse(observedAt);
    if (!Number.isFinite(close)) throw new Error('Invalid date.');
    // Publication receipt is unavailable in an archive. Use the next KST date
    // only, so the same session's final index never affects earlier orders.
    const availableAt = new Date(Date.parse(day + 'T00:00:00+09:00') + 86400000).toISOString();
    const row = previous === null ? [] : [{
      id: symbol + ':' + day, series: symbol + '_DAILY', observedAt, availableAt,
      value: (closePrice / previous - 1) * 100, source: 'Naver Finance archived index daily closes',
    }];
    previous = closePrice;
    lastDay = localDate;
    return row;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , kospi, kosdaq, extra] = process.argv;
  if (!kospi || !kosdaq || extra) throw new Error('Usage: node tools/normalize_swing_v3_indexes.mjs <kospi.json> <kosdaq.json>');
  const read = file => JSON.parse(readFileSync(file, 'utf8'));
  console.log(JSON.stringify({market: [...naverIndexDaily(read(kospi), 'KOSPI'), ...naverIndexDaily(read(kosdaq), 'KOSDAQ')]}));
}
