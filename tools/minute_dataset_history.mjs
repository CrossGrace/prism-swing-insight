import {requestDatasets} from './supabase_minute_store.mjs';

const firstDate = 'dataset->sessions->0->>0';
const lastDate = 'dataset->sessions->-1->>0';
const date = /^\d{4}-\d{2}-\d{2}$/;

export async function minuteDatasetRanges(url, key, ticker) {
  const response = await requestDatasets(url, key, {
    ticker: 'eq.' + ticker,
    select: 'id,created_at,start:' + firstDate + ',end:' + lastDate + ',full:dataset->sessions->149->>0',
    order: lastDate + '.desc,' + firstDate + '.asc,created_at.desc,id.desc',
  });
  const rows = await response.json();
  return rows.filter(row => /^[0-9a-f]{64}$/.test(row.id) && date.test(row.start) && date.test(row.end)
    && row.start <= row.end);
}

export function historySources(ranges) {
  if (!ranges.length) return [];
  // Metadata is ordered by end, then by the earliest start for that end.
  // A contained snapshot cannot widen the history.
  const selected = [ranges[0]];
  for (const range of ranges.slice(1)) {
    const previous = selected.at(-1);
    if (previous.full) break;
    if (range.start < previous.start) selected.push(range);
  }
  return selected;
}

export function storedHistory(ranges) {
  const sources = historySources(ranges);
  if (!sources.length) return null;
  // Prefer a wider existing snapshot when a short, overlapping import sits
  // at its end. Recent disconnected imports can still be read immediately.
  let selected = sources[0];
  for (const range of sources.slice(1)) {
    if (range.end < selected.start) break;
    selected = range;
  }
  return selected;
}
