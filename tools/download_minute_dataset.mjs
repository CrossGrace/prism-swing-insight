import {writeFile} from 'node:fs/promises';
import {MAX_DATASET_BYTES, prepareReplay, TICKERS} from '../dashboard/swing/policy-lab/replay.mjs';
import {historySources, minuteDatasetRanges} from './minute_dataset_history.mjs';
import {requestDatasets} from './supabase_minute_store.mjs';

const [ticker, path] = process.argv.slice(2);
const {SUPABASE_URL: url, SUPABASE_SECRET_KEY: key} = process.env;
if (!path || !TICKERS.has(ticker) || !url || !key) throw new Error('Minute dataset download needs a ticker, path and Supabase configuration.');
const sources = historySources(await minuteDatasetRanges(url, key, ticker));
if (sources.length) {
  const byDate = new Map();
  let validationStart;
  for (const source of sources.reverse()) {
    const response = await requestDatasets(url, key, {ticker: 'eq.' + ticker, id: 'eq.' + source.id, select: 'dataset'});
    const [entry] = await response.json();
    const dataset = entry?.dataset;
    if (dataset?.ticker !== ticker || Buffer.byteLength(JSON.stringify(dataset)) > MAX_DATASET_BYTES) {
      throw new Error('Invalid stored dataset.');
    }
    const {search, validation} = prepareReplay(dataset);
    const complete = new Set([...search, ...validation].filter(session => session.complete).map(session => session.date));
    validationStart ??= dataset.validationStart;
    for (const session of dataset.sessions) {
      if (complete.has(session[0])) byDate.set(session[0], session);
    }
  }
  const sessions = [...byDate.values()].sort(([a], [b]) => a.localeCompare(b)).slice(-150);
  await writeFile(path, JSON.stringify({version: 1, ticker, validationStart, sessions}), {flag: 'wx', mode: 0o600});
}
