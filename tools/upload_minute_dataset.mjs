import {createHash} from 'node:crypto';
import {readFile, stat} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {MAX_DATASET_BYTES, prepareReplay} from '../dashboard/swing/policy-lab/replay.mjs';
import {requestDatasets} from './supabase_minute_store.mjs';

export async function upload(path, url, key) {
  if (!path || !url || !key) {
    throw new Error('Usage: SUPABASE_URL and SUPABASE_SECRET_KEY with node tools/upload_minute_dataset.mjs <file.json>');
  }
  if ((await stat(path)).size > MAX_DATASET_BYTES) throw new Error('Dataset exceeds 4 MB.');
  const raw = await readFile(path);
  if (raw.length > MAX_DATASET_BYTES) throw new Error('Dataset exceeds 4 MB.');
  const {version, ticker, validationStart, sessions} = JSON.parse(raw);
  const dataset = {version, ticker, validationStart, sessions};
  const {barCount} = prepareReplay(dataset);
  const todayKst = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  if (sessions.at(-1)[0] >= todayKst) throw new Error('Dataset must end before today in Korea.');
  const serialized = JSON.stringify(dataset);
  if (Buffer.byteLength(serialized) > MAX_DATASET_BYTES) throw new Error('Dataset exceeds 4 MB.');
  const id = createHash('sha256').update(serialized).digest('hex');
  await requestDatasets(url, key, {on_conflict: 'id'}, {
    method: 'POST', body: JSON.stringify({id, ticker, dataset}),
  });
  return {id, ticker, sessions: sessions.length, bars: barCount};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await upload(process.argv[2], process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY)));
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Invalid dataset JSON.' : error.message);
    process.exitCode = 1;
  }
}
