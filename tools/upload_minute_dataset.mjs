import {createHash} from 'node:crypto';
import {readFile, stat} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {MAX_DATASET_BYTES, prepareReplay} from '../dashboard/swing/policy-lab/replay.mjs';
import {continuousSessionBounds} from '../dashboard/swing/policy-lab/runtime/market.mjs';
import {requestDatasets} from './supabase_minute_store.mjs';

export function liveDatasetId(ticker) {
  return createHash('sha256').update('prism-live-minute-dataset:' + ticker).digest('hex');
}

export async function upload(path, url, key, {completedToday = false, allowPartialToday = false, now = new Date()} = {}) {
  if (!path || !url || !key) {
    throw new Error('Usage: SUPABASE_URL and SUPABASE_SECRET_KEY with node tools/upload_minute_dataset.mjs <file.json>');
  }
  if ((await stat(path)).size > MAX_DATASET_BYTES) throw new Error('Dataset exceeds 4 MB.');
  const raw = await readFile(path);
  if (raw.length > MAX_DATASET_BYTES) throw new Error('Dataset exceeds 4 MB.');
  const {version, ticker, validationStart, sessions} = JSON.parse(raw);
  const dataset = {version, ticker, validationStart, sessions};
  const {barCount} = prepareReplay(dataset);
  const local = new Date(now.getTime() + 9 * 3_600_000).toISOString();
  const todayKst = local.slice(0, 10);
  const [lastDay, rows] = sessions.at(-1);
  if (lastDay > todayKst || (lastDay === todayKst && !completedToday && !allowPartialToday)) {
    throw new Error('Dataset must end before today in Korea unless completed-today or partial-today is enabled.');
  }
  if (lastDay === todayKst && allowPartialToday) {
    const nowTime = local.slice(11, 16).replace(':', '');
    if (rows[0]?.[0] > '090100' || rows.at(-1)?.[0] >= '153000'
        || rows.at(-1)?.[0].slice(0, 4) > nowTime) {
      throw new Error("Today's partial tape must contain current regular-session minutes only.");
    }
  } else if (lastDay === todayKst) {
    if (!completedToday) throw new Error('Enable completed-today to upload a closed session today.');
    const bounds = continuousSessionBounds(rows);
    const close = bounds && String(Math.floor(bounds.last / 60)).padStart(2, '0');
    if (!bounds || rows.at(-1)[0] !== close + '1900' || local.slice(11, 19) < close + ':30:00') {
      throw new Error("Today's tape must cover the completed continuous session and be uploaded after the close.");
    }
  }
  const serialized = JSON.stringify(dataset);
  if (Buffer.byteLength(serialized) > MAX_DATASET_BYTES) throw new Error('Dataset exceeds 4 MB.');
  const liveSnapshot = lastDay === todayKst && allowPartialToday;
  const id = liveSnapshot ? liveDatasetId(ticker) : createHash('sha256').update(serialized).digest('hex');
  await requestDatasets(url, key, {on_conflict: 'id'}, {
    method: 'POST', body: JSON.stringify({id, ticker, dataset, ...(liveSnapshot ? {created_at: now.toISOString()} : {})}),
    ...(liveSnapshot ? {prefer: 'resolution=merge-duplicates,return=minimal'} : {}),
  });
  return {id, ticker, sessions: sessions.length, bars: barCount};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const option = process.argv[3];
    if (process.argv.length > 4 || (option !== undefined
        && !['--completed-today', '--allow-partial-today'].includes(option))) {
      throw new Error('Usage: node tools/upload_minute_dataset.mjs <file.json> [--completed-today|--allow-partial-today]');
    }
    console.log(JSON.stringify(await upload(process.argv[2], process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY,
      {completedToday: option === '--completed-today', allowPartialToday: option === '--allow-partial-today'})));
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Invalid dataset JSON.' : error.message);
    process.exitCode = 1;
  }
}
