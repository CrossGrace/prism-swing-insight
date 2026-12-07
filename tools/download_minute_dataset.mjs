import {writeFile} from 'node:fs/promises';
import {MAX_DATASET_BYTES, prepareReplay, TICKERS} from '../dashboard/swing/policy-lab/replay.mjs';
import {requestDatasets} from './supabase_minute_store.mjs';

const [ticker, path] = process.argv.slice(2);
const {SUPABASE_URL: url, SUPABASE_SECRET_KEY: key} = process.env;
if (!path || !TICKERS.has(ticker) || !url || !key) throw new Error('Minute dataset download needs a ticker, path and Supabase configuration.');
const response = await requestDatasets(url, key, {
  ticker: 'eq.' + ticker, select: 'dataset', order: 'created_at.desc,id.desc', limit: 1,
});
const [entry] = await response.json();
if (entry) {
  const {dataset} = entry;
  const raw = JSON.stringify(dataset);
  if (dataset?.ticker !== ticker || Buffer.byteLength(raw) > MAX_DATASET_BYTES) throw new Error('Invalid stored dataset.');
  prepareReplay(dataset);
  await writeFile(path, raw, {flag: 'wx', mode: 0o600});
}
