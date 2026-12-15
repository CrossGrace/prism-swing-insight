import path from 'node:path';
import {validateStorageRoot} from '../local-service-fixture.mjs';
import {createPrismLocalStore, closePrismLocalStores} from '../../tools/prism_local_store.mjs';
import {MI_RUNS} from '../../tools/market_intelligence_tables.mjs';

export async function persistSyntheticSlot(root, fixture, schedule, clock) {
  const unchanged = {schedule, databaseWrites: 0, fixtureId: fixture.id};
  if (schedule.status === 'waiting' || schedule.status === 'already_run') return unchanged;
  const {sessionDate, scheduledAt, phase, status} = schedule;
  const id = 'synthetic_fixture:010060:' + scheduledAt;
  const inputTimes = (fixture.inputs ?? []).map(input => input?.availableAt);
  if (!fixture.id || inputTimes.some(time => !Number.isFinite(Date.parse(time)))) {
    throw new Error('fixture_ledger_input_invalid');
  }
  const availableAt = inputTimes.reduce((latest, time) =>
    Date.parse(time) > Date.parse(latest) ? time : latest, inputTimes[0] ?? clock);
  const row = {
    id, ticker: '010060', report_date: sessionDate, scheduled_slot_kst: 8,
    phase, status, started_at: clock, captured_at: clock,
    available_at: status === 'missed_slot' ? clock : availableAt,
    source: 'synthetic_fixture', source_class: 'synthetic_fixture',
    origin: 'test_fixture', observed: false, fixture_id: fixture.id,
  };

  validateStorageRoot(root);
  const store = createPrismLocalStore({root: path.join(root, 'storage')});
  try {
    // recordRun returns the proposed row even on conflict. Ask the same
    // transactional adapter for the inserted rows to distinguish a retry.
    const inserted = await store(MI_RUNS, {on_conflict: 'id'}, {
      method: 'POST', body: JSON.stringify([row]),
      prefer: 'resolution=ignore-duplicates,return=representation',
    });
    if (inserted.length) return {...unchanged, databaseWrites: 1};
    const [prior] = await store(MI_RUNS, {id: 'eq.' + id});
    if (prior?.source !== row.source || prior.source_class !== row.source_class
        || prior.origin !== row.origin || prior.observed !== false
        || prior.report_date !== sessionDate || prior.scheduled_slot_kst !== 8
        || prior.ticker !== row.ticker || !prior.fixture_id
        || !['fixture_ready', 'blocked_late_input', 'missed_slot'].includes(prior.status)
        || (prior.phase === 'preopen') !== (prior.status === 'fixture_ready')) {
      throw new Error('fixture_ledger_conflict');
    }
    return {databaseWrites: 0, fixtureId: prior.fixture_id,
      schedule: {status: 'already_run', sessionDate, scheduledAt, phase: prior.phase}};
  } finally {
    closePrismLocalStores();
  }
}
