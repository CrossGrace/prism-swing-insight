import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {requestDatasets} from './supabase_minute_store.mjs';
import {naverDaily} from './swing-v3-market/providers.mjs';
import {historicalSeries} from './swing-v3-market/history.mjs';
import {sectorDaily} from './swing-v3-market/sector.mjs';

const frozen = 'a3ec982832b865d4ac48355320530cdd41da38debbfa9f397964d31659c28ff2';
const dir = process.argv[2];
const {SUPABASE_URL: url, SUPABASE_SECRET_KEY: key} = process.env;
if (!dir || !url || !key) throw new Error('Output directory and Supabase credentials are required.');
const fetchMinutes = async () => {
  const response = await requestDatasets(url, key, {id: 'eq.' + frozen, select: 'id,dataset', limit: 1});
  const [entry] = await response.json();
  if (entry?.id !== frozen || entry.dataset?.ticker !== '010060') throw new Error('Frozen OCI dataset unavailable.');
  return entry.dataset;
};
const [dataset, {rows, receipt}, sector] = await Promise.all([fetchMinutes(), naverDaily(), sectorDaily()]);
const releases = historicalSeries(JSON.parse(readFileSync(new URL('../docs/swing-v3/data/fomc-2026-fall.json', import.meta.url))));
console.log(JSON.stringify({sectorRows: sector.rows.length, missingSectorSymbols: sector.missing, eventRows: releases.length}));
writeFileSync(join(dir, 'minutes.json'), JSON.stringify(dataset), {flag: 'wx', mode: 0o600});
writeFileSync(join(dir, 'context.json'), JSON.stringify({market: [...rows, ...sector.rows, ...releases], marketProviderReceipts: [receipt]}),
  {flag: 'wx', mode: 0o600});
