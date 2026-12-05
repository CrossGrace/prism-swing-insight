import {createHash} from 'node:crypto';
import {requestTable} from '../supabase_minute_store.mjs';
import {marketTimeline, timestamp} from '../../dashboard/swing/policy-lab/runtime/v3-market.mjs';

const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function historicalSeries(rows) {
  if (!Array.isArray(rows)) throw new Error('Expected historical observations with publication timestamps.');
  const allowed = new Set(['SECTOR_DAILY', 'CHIPS_DAILY', 'FOREIGN_FLOW', 'INSTITUTION_FLOW',
    'RATE_DECISION', 'ECONOMIC_EVENT']);
  const normal = rows.map(({series, ticker, observedAt, releasedAt, value, source}) => {
    if (!allowed.has(series) || !(timestamp(observedAt) <= timestamp(releasedAt))) {
      throw new Error('Historical observations require a valid series and release timestamp.');
    }
    return {id: sha([series, ticker, observedAt, releasedAt, source]), ticker, series, observedAt,
      availableAt: releasedAt, value, source, historicalOnly: true};
  });
  marketTimeline(normal);
  return normal;
}

export function dedupeArchivedNews(rows) {
  const seen = new Map();
  const all = [];
  for (const row of [...rows].sort((a, b) => timestamp(a.availableAt) - timestamp(b.availableAt))) {
    if (row.provider !== 'TIME_MACHINE' || !row.url || !['NEWS', 'DART'].includes(row.series)) {
      all.push(row);
      continue;
    }
    const keys = [row.url, row.title ?? row.value.split(' — ')[0]].map(key => (row.ticker ?? '') + ':' + key);
    const latest = Math.max(...keys.map(key => seen.get(key) ?? -Infinity));
    const at = timestamp(row.availableAt);
    // Keep recurring archived citations available on later sessions without duplicating same-day inputs.
    if (at - latest < 12 * 3_600_000) continue;
    keys.forEach(key => seen.set(key, at));
    all.push(row);
  }
  return all;
}

export async function storeHistoricalRows(rows, {url, key}) {
  if (!url || !key) throw new Error('Supabase service URL and key are required.');
  marketTimeline(rows);
  for (let offset = 0; offset < rows.length; offset += 200) {
    const batch = rows.slice(offset, offset + 200).map(row => ({
      id: row.id, ticker: row.ticker ?? null, series: row.series, observed_at: row.observedAt,
      available_at: row.availableAt, source: row.source, payload: row,
    }));
    await requestTable(url, key, 'prism_v3_market_history', {on_conflict: 'id'},
      {method: 'POST', body: JSON.stringify(batch)});
  }
  return rows.length;
}
