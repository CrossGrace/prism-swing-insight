import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Worker} from 'node:worker_threads';
import test from 'node:test';
import {evaluateSyntheticCollectionSlot} from '../deploy/local-service-fixture/schedule.mjs';
import {createPrismLocalStore, closePrismLocalStores} from '../tools/prism_local_store.mjs';
import {recordRun} from '../tools/market_intelligence_capture.mjs';
import {exportObservedPreopen} from '../tools/market_intelligence_preopen.mjs';
import {MI_RUNS, MI_SNAPSHOTS} from '../tools/market_intelligence_tables.mjs';

const FIXTURE = new URL('./fixtures/local-service-fixture/on-time.json', import.meta.url);
const SESSION_CLOCK = '2026-12-15T08:00:00+09:00';
const CUTOFF = '2026-12-15T08:00:00+09:00';
const STORE_MODULE = new URL('../tools/prism_local_store.mjs', import.meta.url).href;
const CAPTURE_MODULE = new URL('../tools/market_intelligence_capture.mjs', import.meta.url).href;

function fixtureRun(fixture, input, schedule, id = fixture.id) {
  return {
    id,
    source: 'synthetic_fixture',
    ticker: '010060',
    report_date: fixture.sessionDate,
    scheduled_slot_kst: 8,
    phase: schedule.phase,
    started_at: '2026-12-15T07:54:00+09:00',
    captured_at: input.availableAt,
    available_at: input.availableAt,
    status: schedule.status,
    source_class: 'synthetic_fixture',
    origin: 'test_fixture',
    observed: false,
    fixture_id: fixture.id,
  };
}

function evaluateFixture(fixture, inputs = fixture.inputs) {
  return evaluateSyntheticCollectionSlot({
    mode: 'synthetic-fixture',
    nowKst: SESSION_CLOCK,
    sessionDate: fixture.sessionDate,
    prerequisites: fixture.prerequisites,
    alreadyRun: fixture.alreadyRun === true,
    alreadyRunPhase: fixture.alreadyRunPhase,
    inputs,
  });
}

function workerSource() {
  return `
    import {parentPort, workerData} from 'node:worker_threads';
    import {DatabaseSync} from 'node:sqlite';
    import {createPrismLocalStore, closePrismLocalStores} from ${JSON.stringify(STORE_MODULE)};
    import {recordRun} from ${JSON.stringify(CAPTURE_MODULE)};

    if (workerData.kind === 'deliver') {
      const store = createPrismLocalStore({root: workerData.root});
      await recordRun(store, workerData.row);
      closePrismLocalStores();
      parentPort.postMessage({kind: 'delivered'});
    } else if (workerData.kind === 'hold-uncommitted') {
      const db = new DatabaseSync(workerData.databasePath);
      db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
      // The production adapter has no pre-COMMIT injection seam. Hold the same
      // table/key/value in SQLite, then terminate this worker before COMMIT.
      db.prepare('INSERT INTO prism_records(table_name, record_key, value_json) VALUES(?, ?, ?)')
        .run(workerData.table, JSON.stringify([workerData.row.id]), JSON.stringify(workerData.row));
      parentPort.postMessage({kind: 'uncommitted'});
      await new Promise(() => {});
    } else if (workerData.kind === 'commit-without-ack') {
      const store = createPrismLocalStore({root: workerData.root});
      await recordRun(store, workerData.row);
      closePrismLocalStores();
      // The parent observes this test-only marker, then kills the worker before
      // any result is returned to the simulated caller as an acknowledgement.
      parentPort.postMessage({kind: 'committed'});
      await new Promise(() => {});
    } else {
      throw new Error('worker_mode_invalid');
    }
  `;
}

function startWorker(workers, workerData) {
  const worker = new Worker(workerSource(), {eval: true, execArgv: ['--input-type=module'], workerData});
  workers.add(worker);
  worker.once('exit', () => workers.delete(worker));
  return worker;
}

function waitForMessage(worker, expectedKind, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('worker_message_timeout')), timeoutMs);
    const finish = (error, message) => {
      clearTimeout(timer);
      worker.removeListener('message', onMessage);
      worker.removeListener('error', onError);
      worker.removeListener('exit', onExit);
      if (error) reject(error);
      else resolve(message);
    };
    const onMessage = message => message?.kind === expectedKind
      ? finish(null, message) : finish(new Error('worker_message_unexpected'));
    const onError = error => finish(error);
    const onExit = code => finish(new Error('worker_exited_before_message:' + code));
    worker.once('message', onMessage);
    worker.once('error', onError);
    worker.once('exit', onExit);
  });
}

function waitForExit(worker, timeoutMs = 10000) {
  if (worker.threadId === -1) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('worker_exit_timeout')), timeoutMs);
    const finish = error => {
      clearTimeout(timer);
      worker.removeListener('exit', onExit);
      worker.removeListener('error', onError);
      if (error) reject(error);
      else resolve();
    };
    const onExit = code => code === 0 ? finish() : finish(new Error('worker_exit:' + code));
    const onError = error => finish(error);
    worker.once('exit', onExit);
    worker.once('error', onError);
  });
}

async function withStore(t, callback) {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'prism-local-persistence-recovery-'));
  const storageRoot = path.join(tempRoot, 'storage');
  const workers = new Set();
  t.after(async () => {
    await Promise.all([...workers].map(worker => worker.terminate().catch(() => {})));
    closePrismLocalStores();
    const resolved = path.resolve(tempRoot);
    const prefix = path.resolve(os.tmpdir()) + path.sep;
    if (!resolved.startsWith(prefix)) throw new Error('test_database_escaped_temporary_directory');
    rmSync(resolved, {recursive: true, force: true});
  });

  const store = createPrismLocalStore({root: storageRoot});
  await store(MI_RUNS, {});
  const databasePath = path.join(storageRoot, '4_local_database', 'prism.sqlite');
  assert.ok(path.resolve(databasePath).startsWith(path.resolve(tempRoot) + path.sep));
  return callback({store, storageRoot, databasePath, tempRoot, workers});
}

test('synthetic pre-open arrival uses the local SQLite run-ledger path with duplicate and cutoff guards', async t =>
  withStore(t, async ({store, storageRoot, workers}) => {
    const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8'));
    const schedule = evaluateFixture(fixture);
    assert.equal(schedule.status, 'fixture_ready');
    assert.equal(schedule.phase, 'preopen');
    assert.equal(Date.parse(fixture.inputs[0].availableAt), Date.parse(schedule.scheduledAt) - 5 * 60_000);

    const onTime = fixtureRun(fixture, fixture.inputs[0], schedule);
    await recordRun(store, onTime);
    await recordRun(store, onTime);
    assert.deepEqual(await store(MI_RUNS, {id: 'eq.' + onTime.id}), [onTime]);

    const lateInput = {...fixture.inputs[0], availableAt: '2026-12-15T08:00:01+09:00', phase: 'late'};
    const lateSchedule = evaluateFixture(fixture, [lateInput]);
    assert.equal(lateSchedule.status, 'blocked_late_input');
    assert.equal(lateSchedule.phase, 'late');
    assert.notEqual(lateSchedule.phase, 'preopen');
    const late = fixtureRun(fixture, lateInput, lateSchedule, fixture.id + ':late');
    await recordRun(store, late);

    const concurrent = Array.from({length: 4}, () => startWorker(workers, {
      kind: 'deliver', root: storageRoot, row: onTime,
    }));
    await Promise.all(concurrent.map(async worker => {
      assert.equal((await waitForMessage(worker, 'delivered')).kind, 'delivered');
      await waitForExit(worker);
    }));

    const visibleAtCutoff = await store(MI_RUNS, {
      available_at: 'lte.' + CUTOFF, select: 'id,phase,status,available_at,source_class,observed',
    });
    assert.deepEqual(visibleAtCutoff.map(row => row.id), [onTime.id]);
    assert.equal(visibleAtCutoff[0].phase, 'preopen');
    assert.equal(visibleAtCutoff[0].source_class, 'synthetic_fixture');
    assert.equal(visibleAtCutoff[0].observed, false);

    const snapshotId = 'preopen:010060:' + fixture.sessionDate;
    const fixtureSnapshot = {
      id: snapshotId,
      snapshot: {
        snapshotId, tradeDate: fixture.sessionDate, source: 'synthetic_fixture',
        origin: 'test_fixture', asOf: CUTOFF, capturedAt: onTime.available_at,
        availableAt: onTime.available_at, evidence: [], contentSha256: 'fixture-only',
      },
      packet: {packetId: 'packet:' + snapshotId, sourceClass: 'synthetic_fixture'},
      source_run_ids: [onTime.id], references: [], created_at: CUTOFF,
    };
    await store(MI_SNAPSHOTS, {on_conflict: 'id'}, {
      method: 'POST', body: JSON.stringify([fixtureSnapshot]),
      prefer: 'resolution=ignore-duplicates,return=minimal',
    });

    const fixtureAsObservation = await exportObservedPreopen(store, {
      date: fixture.sessionDate, asOf: CUTOFF,
    });
    assert.equal(fixtureAsObservation.status, 'unavailable');
    assert.equal(fixtureAsObservation.reason, 'observed_snapshot_missing_or_invalid');

    closePrismLocalStores();
    const reopened = createPrismLocalStore({root: storageRoot});
    const restored = await reopened(MI_RUNS, {available_at: 'lte.' + CUTOFF,
      select: 'id,phase,status,available_at,source_class,observed'});
    assert.deepEqual(restored.map(row => row.id), [onTime.id]);
    assert.deepEqual(await reopened(MI_RUNS, {id: 'eq.' + late.id}), [late]);
    assert.equal((await reopened(MI_SNAPSHOTS, {id: 'eq.' + snapshotId}))[0].snapshot.origin, 'test_fixture');
    const restoredFixtureAsObservation = await exportObservedPreopen(reopened, {
      date: fixture.sessionDate, asOf: CUTOFF,
    });
    assert.equal(restoredFixtureAsObservation.status, 'unavailable');
    assert.equal(restoredFixtureAsObservation.reason, 'observed_snapshot_missing_or_invalid');

    const rowCount = await reopened(MI_RUNS, {id: 'eq.' + onTime.id});
    assert.equal(rowCount.length, 1);
  }));
test('an interruption with an uncommitted SQLite write rolls back on reopen and replay restores one row', async t =>
  withStore(t, async ({store, databasePath, workers}) => {
    const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8'));
    const schedule = evaluateFixture(fixture);
    const row = fixtureRun(fixture, fixture.inputs[0], schedule, fixture.id + ':before-commit');
    const worker = startWorker(workers, {kind: 'hold-uncommitted', databasePath,
      table: MI_RUNS, row});

    assert.equal((await waitForMessage(worker, 'uncommitted')).kind, 'uncommitted');
    await worker.terminate();
    closePrismLocalStores();

    const reopened = createPrismLocalStore({root: path.dirname(path.dirname(databasePath))});
    assert.deepEqual(await reopened(MI_RUNS, {id: 'eq.' + row.id}), []);
    await recordRun(reopened, row);
    assert.deepEqual(await reopened(MI_RUNS, {id: 'eq.' + row.id}), [row]);
  }));

test('a committed delivery with a lost acknowledgement survives reopen and replay stays idempotent', async t =>
  withStore(t, async ({store, storageRoot, databasePath, workers}) => {
    const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8'));
    const schedule = evaluateFixture(fixture);
    const row = fixtureRun(fixture, fixture.inputs[0], schedule, fixture.id + ':after-commit');
    const worker = startWorker(workers, {kind: 'commit-without-ack', root: storageRoot, row});

    assert.equal((await waitForMessage(worker, 'committed')).kind, 'committed');
    await worker.terminate();
    closePrismLocalStores();

    const reopened = createPrismLocalStore({root: path.dirname(path.dirname(databasePath))});
    assert.deepEqual(await reopened(MI_RUNS, {id: 'eq.' + row.id}), [row]);
    await recordRun(reopened, row);
    assert.deepEqual(await reopened(MI_RUNS, {id: 'eq.' + row.id}), [row]);
  }));
