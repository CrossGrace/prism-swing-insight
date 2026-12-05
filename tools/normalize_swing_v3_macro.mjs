import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const SERIES = {SP500: 'SP500', NASDAQCOM: 'NASDAQ', DGS10: 'US10Y', DEXKOUS: 'KRWUSD'};

export function fredChanges(raw, symbol) {
  const [header, ...lines] = raw.trim().split(/\r?\n/);
  if (header !== 'observation_date,' + symbol || !Object.hasOwn(SERIES, symbol)) {
    throw new Error('Provide a matching FRED daily CSV.');
  }
  let previous = null, lastDay = '';
  return lines.flatMap(line => {
    const [day, rawValue, extra] = line.split(',');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day <= lastDay || extra !== undefined) throw new Error('Invalid FRED date.');
    lastDay = day;
    if (rawValue === '' || rawValue === '.') return [];
    const value = Number(rawValue);
    if (!(value > 0) || !Number.isFinite(value)) throw new Error('Invalid FRED value.');
    const observedAt = day + 'T21:00:00Z';
    // A fixed archival lag is deliberately conservative for research only.
    // These are revised downloads, so live publication needs independent receipts.
    const availableAt = new Date(Date.parse(day + 'T00:00:00Z') + 3 * 86400000).toISOString();
    const row = previous === null ? [] : [{
      id: 'FRED:' + symbol + ':' + day, series: SERIES[symbol], observedAt, availableAt,
      value: symbol === 'DGS10' ? (value - previous) * 100 : (value / previous - 1) * 100,
      source: 'FRED daily archive ' + symbol + ' (three-calendar-day research lag)',
    }];
    previous = value;
    return row;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , basePath, ...paths] = process.argv;
  if (!basePath || paths.length !== 4) {
    throw new Error('Usage: node tools/normalize_swing_v3_macro.mjs <market.json> <SP500.csv> <NASDAQCOM.csv> <DGS10.csv> <DEXKOUS.csv>');
  }
  const base = JSON.parse(readFileSync(basePath, 'utf8'));
  const macro = Object.keys(SERIES).flatMap((symbol, index) => fredChanges(readFileSync(paths[index], 'utf8'), symbol));
  console.log(JSON.stringify({...base, market: [...base.market, ...macro]}));
}
