import {storageHome} from '../tools/local_storage_paths.mjs';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {setImmediate, setTimeout} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {kstDate} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {collectMarketIntelligenceSlot} from '../tools/collect_market_intelligence_slot.mjs';
import {claimIntake, publishIntake, PREPARE_MS} from '../tools/local_market_intelligence_intake.mjs';
import {dispatchWindow, fixtureTiming} from '../tools/local_market_intelligence_verification.mjs';
import {captureConstants} from '../tools/market_intelligence_capture.mjs';
import {MI_INTAKE} from '../tools/market_intelligence_tables.mjs';
import {MAX_SLOT_DELAY_MS, slotStart, validSession} from '../tools/market_intelligence_preopen.mjs';
import {createPrismLocalStore} from '../tools/prism_local_store.mjs';

const day = 86_400_000;
const nextDate = date => new Date(Date.parse(date) + day).toISOString().slice(0, 10);

export function calendar(date, env) {
  const python = env.PRISM_MI_PYTHON;
  if (!python || !path.isAbsolute(python)) throw new Error('calendar_python_required');
  const result = spawnSync(python, ['-B', 'tools/market_intelligence_calendar.py',
    '--start', date, '--end', date], {
    encoding: 'utf8', timeout: 60_000, windowsHide: true, maxBuffer: 65536,
    env: Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE']
      .filter(key => env[key]).map(key => [key, env[key]])),
  });
  if (result.status !== 0) throw new Error('calendar_failed');
  return JSON.parse(result.stdout);
}

export async function waitUntil(target, clock) {
  // Wake just ahead of the slot. Never substitute the scheduled time for a late wakeup.
  for (;;) {
    const remaining = target - +clock();
    if (remaining <= 0) return;
    if (remaining > 20) await setTimeout(Math.min(remaining - 20, 3_600_000));
    else await setImmediate();
  }
}

// Only the first call to each provider is subject to the dispatch window.
// Record it after URL checks, immediately before handing control to fetch.
function localDispatch(target, windowMs, clock, fetcher, locks, intakeId) {
  const first = new Map();
  const requested = new Set();
  return {
    locks, intakeId, missed: false,
    fetch(url, options) {
      const endpoint = new URL(url);
      const method = options.method ?? 'GET';
      const path = endpoint.origin + endpoint.pathname;
      const group = method === 'POST' && endpoint.href === captureConstants.perplexitySearchUrl ? 'search'
        : method === 'GET' && path === captureConstants.openDartListUrl ? 'dart'
        : method === 'GET' && path === 'https://api.stlouisfed.org/fred/series/observations' ? 'fred' : null;
      const id = group === 'fred' ? endpoint.searchParams.get('series_id') : group;
      if (!id || requested.has(id) || options.redirect !== 'error') throw new Error('request_blocked');
      requested.add(id);
      const now = +clock();
      const limit = first.has(group) ? MAX_SLOT_DELAY_MS : windowMs;
      if (this.missed || !(now >= target && now <= target + limit)) {
        this.missed = true;
        throw new Error('request_blocked');
      }
      if (!first.has(group)) first.set(group, now);
      return fetcher(url, options);
    },
    start(group) { return first.get(group); },
  };
}

async function runDay({date, env, clock, fetcher, sessions, wait, report, timing}) {
  const windowMs = dispatchWindow(timing);
  let root;
  try { root = storageHome(env.PRISM_STORAGE_ROOT, env.PRISM_LOCAL_RELEASE_HOME); }
  catch { return 'invalid_storage'; }
  const rows = sessions(date, env);
  if (!Array.isArray(rows) || rows.length > 1) return 'invalid_calendar';
  if (!rows.length) return 'holiday';
  const [session] = rows;
  const target = slotStart(date);
  if (!validSession(session) || session.date !== date || Date.parse(session.marketOpen) <= target) return 'invalid_calendar';
  const ready = [env.FRED_API_KEY, env.DART_API_KEY, env.PERPLEXITY_API_KEY].every(key => key?.trim())
    && /^\d{8}$/.test(env.DART_CORP_CODE_010060 ?? '');
  if (+clock() < target) {
    report({date, status: ready ? 'waiting' : 'missing_config', scheduledAt: new Date(target).toISOString()});
    if (+clock() < target - PREPARE_MS) await wait(target - PREPARE_MS, clock);
  }
  const prepared = +clock();
  if (prepared < target - PREPARE_MS) return 'early';
  const {claim, locks, acquired} = await claimIntake(root, date, prepared, ready, timing);
  if (acquired) {
    const store = createPrismLocalStore({root});
    const dispatch = localDispatch(target, windowMs, clock, fetcher, locks, claim.id);
    if (+clock() < target) await wait(target, clock);
    const start = +clock();
    if (!(start >= target && start <= target + windowMs)) {
      await store(MI_INTAKE, {id: 'eq.' + claim.id, status: 'eq.claimed'},
        {method: 'PATCH', body: {status: 'missed_slot'}});
      return 'missed_slot';
    }
    const result = await collectMarketIntelligenceSlot({
      store, session, slotHour: 8, dispatch, summarize: false, runIds: claim.runIds,
      dartBeginDate: new Date(Date.parse(date) - 7 * day).toISOString().slice(0, 10),
      fredKey: env.FRED_API_KEY, dartKey: env.DART_API_KEY, dartCorpCode: env.DART_CORP_CODE_010060,
      searchKey: env.PERPLEXITY_API_KEY, clock,
      fetcher: dispatch.fetch.bind(dispatch),
    });
    if (result.preopen.status !== 'created') {
      const status = dispatch.missed || [result.official, result.search].some(run => run.status === 'missed_slot')
        ? 'missed_slot' : 'failed';
      await store(MI_INTAKE, {id: 'eq.' + claim.id, status: 'eq.claimed'},
        {method: 'PATCH', body: {status, reason: result.preopen.reason ?? 'conflict'}});
      return status;
    }
  }
  return publishIntake(root, date, clock, timing);
}

export async function runWorker({
  env = process.env, clock = () => new Date(), fetcher = fetch, sessions = calendar, wait = waitUntil,
  report = record => console.log(JSON.stringify(record)), once = false, testTiming,
} = {}) {
  if (env.PRISM_LOCAL_MI_ENABLED !== '1') return 'disabled';
  const configured = env.PRISM_MI_DISPATCH_TOLERANCE_MS ?? '0';
  if (!['0', '1000'].includes(configured)) return 'invalid_timing';
  for (;;) {
    const date = kstDate(+clock());
    let status;
    try {
      // The supervisor has no switch to activate the fixture tolerance.
      const timing = once && testTiming === fixtureTiming && fetcher !== fetch ? fixtureTiming : Number(configured);
      status = await runDay({date, env, clock, fetcher, sessions, wait, report, timing});
    } catch {
      status = 'unconfirmed';
    }
    report({date, status});
    if (once) return status;
    await wait(Date.parse(nextDate(date) + 'T00:00:00+09:00'), clock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
    && process.env.PRISM_LOCAL_MI_ENABLED === '1') {
  if (!process.connected) throw new Error('local_supervisor_required');
  process.once('disconnect', () => process.exit(0));
  await runWorker();
}
