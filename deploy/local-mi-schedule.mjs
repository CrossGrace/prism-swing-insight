import {fstatSync, statSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {kstDate} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {calendar, runWorker, waitUntil} from './local-market-intelligence-worker.mjs';
import {validSession, MAX_SLOT_DELAY_MS, slotStart} from '../tools/market_intelligence_preopen.mjs';
import {createPrismLocalStore} from '../tools/prism_local_store.mjs';
import {existingRows} from '../tools/local_market_intelligence_verification.mjs';
import {WATCHLIST, MI_INTAKE} from '../tools/market_intelligence_tables.mjs';
import {daily} from '../tools/local_mi_daily.mjs';
import {hourly} from '../tools/local_mi_hourly.mjs';

const minute = 60000;
const slots = [480, 530, 540, 550, 600, 660, 720, 780, 840, 900, 960, 1020];
const emit = record => console.log(JSON.stringify(record));

export async function scheduleDay({env, sessions = calendar, clock = () => new Date(), fetcher = fetch,
  wait = waitUntil, report = emit}) {
  const date = kstDate(+clock());
  const rows = sessions(date, env);
  if (!Array.isArray(rows) || rows.length > 1) throw new Error('invalid_calendar');
  if (!rows.length) return report({date, status: 'holiday'});
  const [session] = rows;
  if (!validSession(session) || session.date !== date || Date.parse(session.marketOpen) <= slotStart(date))
    throw new Error('invalid_calendar');
  const store = createPrismLocalStore({root: env.PRISM_STORAGE_ROOT});
  const args = {env, store, session, clock};
  for (const slot of slots) {
    const target = slotStart(date) + (slot - 480) * minute;
    const primary = slot === 530;
    const retry = slot === 550;
    const deadline = primary ? Math.min(Date.parse(session.marketOpen), target + 10 * minute) - 1
      : target + MAX_SLOT_DELAY_MS;
    try {
      if (slot === 480) {
        // Don't reserve and thereby hide a legacy date when starting after dispatch.
        const [prior] = await store(MI_INTAKE, {date: 'eq.' + date});
        if (!prior && +clock() > target + Number(env.PRISM_MI_DISPATCH_TOLERANCE_MS ?? 0)) {
          report({date, slot, status: 'missed_slot'});
          continue;
        }
        if (!prior && await store.localRead(read => existingRows(read, date).length)) {
          report({date, slot, status: 'existing_conflict'});
          continue;
        }
        await runWorker({env: {...env, PRISM_LOCAL_MI_ENABLED: '1'}, sessions: () => rows, clock,
          wait, fetcher, once: true, report: record => report({...record, slot})});
        continue;
      }
      if (+clock() < target) await wait(target, clock);
      if (!(+clock() >= target && +clock() <= deadline)) {
        report({date, slot, status: 'missed_slot'});
        continue;
      }
      const bounded = (url, options) => {
        if (!(+clock() >= target && +clock() <= deadline)) throw new Error('outside_window');
        return fetcher(url, options);
      };
      if (primary || retry) {
        report({date, slot, ...await daily({...args, allowLate: retry, fetcher: bounded})});
      } else if (!(await store(WATCHLIST, {ticker: 'eq.010060', enabled: 'eq.true'})).length) {
        report({date, slot, status: 'unsubscribed'});
      } else if (![env.FRED_API_KEY, env.DART_API_KEY, env.PERPLEXITY_API_KEY, env.OPENAI_API_KEY]
        .every(value => value?.trim()) || !/^\d{8}$/.test(env.DART_CORP_CODE_010060 ?? '')) {
        report({date, slot, status: 'missing_config'});
      } else {
        report({date, slot, status: await hourly({...args, slotHour: slot / 60, fetcher: bounded})});
      }
    } catch {
      report({date, slot, status: 'unconfirmed'});
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = process.env;
    const lock = fstatSync(Number(env.PRISM_MI_LOCK_FD));
    const dir = statSync(path.join(env.PRISM_STORAGE_ROOT, '4_local_database'));
    if (!lock.isDirectory() || lock.dev !== dir.dev || lock.ino !== dir.ino
        || env.PRISM_LOCAL_PORT !== '8283' || !['0', '1000'].includes(env.PRISM_MI_DISPATCH_TOLERANCE_MS ?? '0'))
      throw new Error('invalid_service');
    for (;;) {
      const date = kstDate(Date.now());
      await scheduleDay({env});
      await waitUntil(slotStart(date) + 16 * 3600000, () => new Date());
    }
  } catch {
    emit({status: 'service_failed'});
    process.exitCode = 1;
  }
}
