// Local research only. Capture is explicit and separate from offline replay.
import { readFile, writeFile, mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareReplay } from '../dashboard/swing/policy-lab/runtime/market.mjs';
import { kstDate } from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import { capturePreopen, compare } from './point_b_agentic.mjs';

const read = async (file) => JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
const destination = (folder, date) => join(folder, 'point-b-' + date + '.json');

export async function captureFile(input, folder, options) {
  const date = kstDate((options.clock ?? Date.now)());
  const file = destination(folder, date);
  await mkdir(folder, { recursive: true });
  const lock = await open(file + '.lock', 'wx', 0o600);
  try {
    try {
      await readFile(file);
      return { date, status: 'ALREADY_RECORDED' };
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const result = await capturePreopen(input, options);
    if (result.date !== date) throw Error('DATE_CHANGED');
    if (result.packet) await writeFile(file, JSON.stringify(result.packet), { flag: 'wx', mode: 0o600 });
    return { date, status: result.status, saved: Boolean(result.packet) };
  } finally {
    await lock.close();
    await unlink(file + '.lock');
  }
}

export async function replayFiles(source, folder, { stress = false, scope = 'all' } = {}) {
  if (source.ticker !== '010060' || !['all', 'validation'].includes(scope)) throw Error('INVALID_INPUT');
  const { search, validation } = prepareReplay(source);
  const days = scope === 'validation' ? validation : [...search, ...validation];
  const packets = {};
  const errors = new Set();
  for (const { date } of days) {
    try {
      packets[date] = await read(destination(folder, date));
    } catch (e) {
      if (e instanceof SyntaxError) errors.add(date);
      else if (e.code !== 'ENOENT') throw e;
    }
  }
  const { audit, coverage, off, on, difference } = await compare(days, packets, { stress });
  const summary = (ledger) => ({
    netPct: ledger.net,
    orders: ledger.orders.length,
    completed: ledger.completed,
  });
  return {
    scope,
    stress,
    coverage,
    off: summary(off),
    on: summary(on),
    differencePctPoints: difference,
    daily: audit.map(({ date, status, synthetic }, i) => ({
      date,
      status: errors.has(date) ? 'INVALID_JSON' : status,
      synthetic: Boolean(synthetic),
      hasPriorClose: days[i].priorCompleteClose > 0,
      submitted: on.orders.filter((o) => o.date === date).length,
      fills: on.events.filter((e) => e.date === date && e.side === 'buy').length,
    })),
  };
}

async function main([command, file, folder, ...flags]) {
  if (!file || !folder) throw Error('USAGE');
  const input = await read(file);
  if (command === 'capture' && flags.length === 1 && flags[0] === '--live-preopen') {
    if (input.source !== 'observed') throw Error('OBSERVED_INPUT_REQUIRED');
    const result = await captureFile(input, folder, { key: process.env.OPENAI_API_KEY });
    if (!result.saved && result.status !== 'ALREADY_RECORDED') process.exitCode = 2;
    return result;
  }
  if (command === 'replay' && flags.every((f) => ['--stress', '--validation'].includes(f))) {
    return replayFiles(input, folder, {
      stress: flags.includes('--stress'),
      scope: flags.includes('--validation') ? 'validation' : 'all',
    });
  }
  throw Error('USAGE');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(
      ['OBSERVED_INPUT_REQUIRED', 'INVALID_INPUT', 'USAGE'].includes(error.message)
        ? error.message
        : error.code === 'EEXIST'
          ? 'CAPTURE_LOCKED'
          : 'INPUT_OR_STORAGE_ERROR',
    );
    process.exitCode = 1;
  }
}
