import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync, readFileSync, rmSync, mkdtempSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {get as httpGet} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {isManagedProcess} from '../deploy/local-service-fixture.mjs';
import {evaluateSyntheticCollectionSlot} from '../deploy/local-service-fixture/schedule.mjs';

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LAUNCHER = path.join(REPOSITORY_ROOT, 'deploy', 'local-service-fixture.mjs');
const FIXTURE = path.join(REPOSITORY_ROOT, 'tests', 'fixtures', 'local-service-fixture', 'on-time.json');
const DASHBOARD_SCRIPT = path.join(REPOSITORY_ROOT, 'server', 'local-dashboard.mjs');
const COLLECTOR_SCRIPT = path.join(REPOSITORY_ROOT, 'deploy', 'local-service-fixture', 'collector-worker.mjs');
const MARKER_FILE = '.prism-local-service-fixture.json';
const STATE_FILE = '.prism-local-service-fixture.state.json';
const LOCK_FILE = '.prism-local-service-fixture.lock';
const CLOCK = '2026-12-15T08:00:00+09:00';
const SESSION_DATE = '2026-12-15';

function readFixture() { return JSON.parse(readFileSync(FIXTURE, 'utf8')); }

function invoke(command, root, extra = []) {
  const result = runLauncher(command, root, extra);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout.trim());
}

function runLauncher(command, root, extra = []) {
  return spawnSync(process.execPath, [LAUNCHER, command, '--mode', 'synthetic-fixture', '--root', root,
    ...extra], {cwd: REPOSITORY_ROOT, encoding: 'utf8', timeout: 20000, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']});
}

function runWorker(root, token = randomUUID()) {
  return spawnSync(process.execPath, [COLLECTOR_SCRIPT, '--mode', 'synthetic-fixture', '--root', root,
    '--fixture', FIXTURE, '--clock', CLOCK, '--token', token], {
    cwd: REPOSITORY_ROOT, encoding: 'utf8', timeout: 10000, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function markOwnedRoot(root) {
  writeFileSync(path.join(root, MARKER_FILE), JSON.stringify({schema: 1, mode: 'synthetic-fixture'}) + '\n',
    {encoding: 'utf8', mode: 0o600, flag: 'wx'});
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('timed out waiting for synthetic fixture process');
}

function waitForExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      reject(new Error('synthetic fixture process did not exit'));
    }, timeoutMs);
    const onExit = () => { clearTimeout(timer); resolve(); };
    child.once('exit', onExit);
    if (child.exitCode !== null || child.signalCode !== null) onExit();
  });
}

function getLocal(port, pathname) {
  return new Promise((resolve, reject) => {
    const request = httpGet({host: '127.0.0.1', port, path: pathname, timeout: 3000}, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({status: response.statusCode, body: Buffer.concat(chunks).toString('utf8')}));
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('local_request_timeout')));
  });
}

function processCommandLine(pid) {
  try { return readFileSync('/proc/' + pid + '/cmdline').toString('utf8').split('\0').filter(Boolean); }
  catch { return []; }
}

function managedProcess(pid, script, token) {
  const args = processCommandLine(pid);
  return args.includes(script) && args.includes(token);
}

test('08:00 KST fixture slot is idempotent and never labels late input preopen', () => {
  const fixture = readFixture();
  const input = {
    mode: 'synthetic-fixture', nowKst: CLOCK, sessionDate: SESSION_DATE,
    prerequisites: fixture.prerequisites, inputs: fixture.inputs,
  };
  assert.deepEqual(evaluateSyntheticCollectionSlot(input), {
    status: 'fixture_ready', sessionDate: SESSION_DATE,
    scheduledAt: '2026-12-15T08:00:00+09:00', phase: 'preopen',
  });
  assert.equal(evaluateSyntheticCollectionSlot({...input, nowKst: '2026-12-15T07:59:00+09:00'}).status, 'waiting');
  assert.equal(evaluateSyntheticCollectionSlot({...input, nowKst: '2026-12-15T08:01:00+09:00'}).status, 'missed_slot');
  assert.equal(evaluateSyntheticCollectionSlot({...input, prerequisites: {...fixture.prerequisites, storageReady: false}}).status,
    'missed_slot');
  assert.equal(evaluateSyntheticCollectionSlot({...input, alreadyRun: true}).status, 'already_run');

  const late = evaluateSyntheticCollectionSlot({...input, inputs: [{
    sessionDate: SESSION_DATE, availableAt: '2026-12-15T08:01:00+09:00', phase: 'late',
  }]});
  assert.equal(late.status, 'blocked_late_input');
  assert.equal(late.phase, 'late');
  assert.notEqual(late.phase, 'preopen');
  const lateDuplicate = evaluateSyntheticCollectionSlot({...input, alreadyRun: true, inputs: [{
    sessionDate: SESSION_DATE, availableAt: '2026-12-15T08:01:00+09:00', phase: 'late',
  }]});
  assert.equal(lateDuplicate.status, 'already_run');
  assert.equal(lateDuplicate.phase, 'late');
  assert.throws(() => evaluateSyntheticCollectionSlot({...input, mode: undefined}), /synthetic_fixture_mode_required/);
});

test('stale lock without state reports unhealthy and stops verified managed children', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'prism-local-service-missing-state-'));
  markOwnedRoot(root);
  t.after(() => {
    if (existsSync(path.join(root, MARKER_FILE))) {
      try { invoke('stop', root); } catch {}
    }
    rmSync(root, {recursive: true, force: true});
  });

  const started = invoke('start', root, ['--clock', CLOCK, '--fixture', FIXTURE, '--port', '0']);
  const state = JSON.parse(readFileSync(path.join(root, STATE_FILE), 'utf8'));
  process.kill(state.supervisorPid, 'SIGKILL');
  await waitFor(() => !managedProcess(state.supervisorPid, LAUNCHER, state.token));
  unlinkSync(path.join(root, STATE_FILE));

  assert.equal(managedProcess(started.dashboard.pid, DASHBOARD_SCRIPT, state.token), true);
  const status = runLauncher('status', root);
  assert.equal(status.status, 0, status.stdout + status.stderr);
  assert.equal(JSON.parse(status.stdout).status, 'unhealthy');
  assert.equal(invoke('stop', root).status, 'stopped');
  assert.equal(managedProcess(started.dashboard.pid, DASHBOARD_SCRIPT, state.token), false);
  assert.equal(existsSync(path.join(root, LOCK_FILE)), false);
});

test('missing lock recovers only from complete persisted service identity', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'prism-local-service-missing-lock-'));
  markOwnedRoot(root);
  t.after(() => {
    if (existsSync(path.join(root, MARKER_FILE))) {
      try { invoke('stop', root); } catch {}
    }
    rmSync(root, {recursive: true, force: true});
  });

  const first = invoke('start', root, ['--clock', CLOCK, '--fixture', FIXTURE, '--port', '0']);
  const firstState = JSON.parse(readFileSync(path.join(root, STATE_FILE), 'utf8'));
  process.kill(firstState.supervisorPid, 'SIGKILL');
  await waitFor(() => !managedProcess(firstState.supervisorPid, LAUNCHER, firstState.token));
  assert.equal(managedProcess(first.dashboard.pid, DASHBOARD_SCRIPT, firstState.token), true);
  unlinkSync(path.join(root, LOCK_FILE));
  assert.equal(firstState.mode, 'synthetic-fixture');
  assert.ok(Number.isInteger(firstState.supervisorPid));

  const recovered = invoke('start', root, ['--clock', CLOCK, '--fixture', FIXTURE, '--port', '0']);
  assert.equal(recovered.status, 'started');
  const recoveredState = JSON.parse(readFileSync(path.join(root, STATE_FILE), 'utf8'));
  assert.notEqual(recoveredState.token, firstState.token);
  assert.equal(managedProcess(first.dashboard.pid, DASHBOARD_SCRIPT, firstState.token), false);
  assert.equal(invoke('stop', root).status, 'stopped');
});

test('missing lock with incomplete owner identity leaves an unknown process untouched', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'prism-local-service-owner-missing-'));
  markOwnedRoot(root);
  const otherProcess = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    windowsHide: true, stdio: 'ignore',
  });
  t.after(async () => {
    if (otherProcess.exitCode === null && otherProcess.signalCode === null) otherProcess.kill('SIGKILL');
    try { await waitForExit(otherProcess); } catch {}
    rmSync(root, {recursive: true, force: true});
  });
  await waitFor(() => otherProcess.pid > 0);
  const token = randomUUID();
  writeFileSync(path.join(root, STATE_FILE), JSON.stringify({
    mode: 'synthetic-fixture', token, status: 'ready', supervisorPid: null,
    dashboardPid: null, collectorPid: otherProcess.pid,
  }) + '\n', {encoding: 'utf8', mode: 0o600});

  const result = runLauncher('stop', root);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).reason, 'service_identity_invalid');
  assert.equal(otherProcess.exitCode, null);
  assert.equal(otherProcess.signalCode, null);
});

test('recovery rejects lock and state identity mismatch before signaling a live process', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'prism-local-service-identity-'));
  markOwnedRoot(root);
  const otherProcess = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    windowsHide: true, stdio: 'ignore',
  });
  t.after(async () => {
    if (otherProcess.exitCode === null && otherProcess.signalCode === null) otherProcess.kill('SIGKILL');
    try { await waitForExit(otherProcess); } catch {}
    rmSync(root, {recursive: true, force: true});
  });
  await waitFor(() => otherProcess.pid > 0);
  writeFileSync(path.join(root, LOCK_FILE), JSON.stringify({pid: otherProcess.pid, token: randomUUID(), phase: 'running'}) + '\n',
    {encoding: 'utf8', mode: 0o600});
  writeFileSync(path.join(root, STATE_FILE), JSON.stringify({
    mode: 'synthetic-fixture', token: randomUUID(), status: 'ready', supervisorPid: otherProcess.pid,
    dashboardPid: null, collectorPid: null,
  }) + '\n', {encoding: 'utf8', mode: 0o600});

  const result = runLauncher('stop', root);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).reason, 'service_identity_mismatch');
  assert.equal(otherProcess.exitCode, null);
  assert.equal(otherProcess.signalCode, null);

  const staleToken = randomUUID();
  const stalePid = 2 ** 30;
  writeFileSync(path.join(root, LOCK_FILE), JSON.stringify({pid: stalePid, token: staleToken, phase: 'failed'}) + '\n',
    {encoding: 'utf8', mode: 0o600});
  writeFileSync(path.join(root, STATE_FILE), JSON.stringify({
    mode: 'synthetic-fixture', token: staleToken, status: 'failed', supervisorPid: stalePid,
    dashboardPid: null, collectorPid: otherProcess.pid,
  }) + '\n', {encoding: 'utf8', mode: 0o600});
  const unverified = runLauncher('stop', root);
  assert.equal(unverified.status, 1);
  assert.equal(JSON.parse(unverified.stdout).reason, 'stale_collector_unverified');
  assert.equal(otherProcess.exitCode, null);
  assert.equal(otherProcess.signalCode, null);
  otherProcess.kill('SIGTERM');
  await waitForExit(otherProcess);
});

test('direct collector worker requires active matching service identity before writing', () => {
  const ownedRoot = mkdtempSync(path.join(os.tmpdir(), 'prism-local-worker-owned-'));
  try {
    markOwnedRoot(ownedRoot);
    const token = randomUUID();
    const unregistered = runWorker(ownedRoot, token);
    assert.equal(unregistered.status, 1);
    assert.equal(existsSync(path.join(ownedRoot, 'collector-state.json')), false);

    writeFileSync(path.join(ownedRoot, LOCK_FILE), JSON.stringify({pid: 2 ** 30, token, phase: 'running'}) + '\n',
      {encoding: 'utf8', mode: 0o600});
    writeFileSync(path.join(ownedRoot, STATE_FILE), JSON.stringify({
      mode: 'synthetic-fixture', token, status: 'ready', supervisorPid: 2 ** 30,
      dashboardPid: null, collectorPid: 2 ** 30,
    }) + '\n', {encoding: 'utf8', mode: 0o600});
    const mismatchedOwner = runWorker(ownedRoot, token);
    assert.equal(mismatchedOwner.status, 1);
    assert.equal(existsSync(path.join(ownedRoot, 'collector-state.json')), false);
  } finally {
    rmSync(ownedRoot, {recursive: true, force: true});
  }

  const unownedRoot = mkdtempSync(path.join(os.tmpdir(), 'prism-local-worker-unowned-'));
  try {
    const unowned = runWorker(unownedRoot);
    assert.equal(unowned.status, 1);
    assert.equal(existsSync(path.join(unownedRoot, 'collector-state.json')), false);
  } finally {
    rmSync(unownedRoot, {recursive: true, force: true});
  }

  const unsafe = runWorker(REPOSITORY_ROOT);
  assert.equal(unsafe.status, 1);
});

test('actual fixture launcher starts, deduplicates, reports health, stops and restarts both isolated processes', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'prism-local-service-fixture-'));
  let latestToken = null;
  t.after(() => {
    if (existsSync(path.join(root, '.prism-local-service-fixture.json'))) {
      try { invoke('stop', root); } catch {}
    }
    rmSync(root, {recursive: true, force: true});
  });

  const startArgs = ['--clock', CLOCK, '--fixture', FIXTURE, '--port', '0'];
  const first = invoke('start', root, startArgs);
  assert.equal(first.status, 'started');
  assert.equal(first.mode, 'synthetic-fixture');
  assert.ok(Number.isInteger(first.port) && first.port > 0);
  assert.ok(first.dashboard.pid > 0);
  assert.ok(first.collector.pid > 0);

  const statePath = path.join(root, '.prism-local-service-fixture.state.json');
  const firstState = JSON.parse(readFileSync(statePath, 'utf8'));
  latestToken = firstState.token;
  assert.ok(managedProcess(first.dashboard.pid, DASHBOARD_SCRIPT, firstState.token));
  assert.ok(managedProcess(first.collector.pid, COLLECTOR_SCRIPT, firstState.token));
  const collectorStatePath = path.join(root, 'collector-state.json');
  const collectorState = JSON.parse(readFileSync(collectorStatePath, 'utf8'));
  assert.deepEqual(collectorState.schedule, {
    status: 'fixture_ready', sessionDate: SESSION_DATE,
    scheduledAt: '2026-12-15T08:00:00+09:00', phase: 'preopen',
  });
  assert.equal(collectorState.externalRequests, 0);
  assert.equal(collectorState.databaseWrites, 0);

  const duplicate = invoke('start', root, startArgs);
  assert.equal(duplicate.status, 'already_running');
  assert.equal(duplicate.dashboard.pid, first.dashboard.pid);
  assert.equal(duplicate.collector.pid, first.collector.pid);
  assert.deepEqual(invoke('status', root).status, 'healthy');

  const dashboard = await getLocal(first.port, '/');
  assert.equal(dashboard.status, 200);
  assert.match(dashboard.body, /<!doctype html/i);
  const databaseRead = await getLocal(first.port, '/api/simulation-runs');
  assert.equal(databaseRead.status, 200);
  assert.deepEqual(JSON.parse(databaseRead.body), {items: [], next: null});
  const isolatedDatabase = path.join(root, 'storage', '4_local_database', 'prism.sqlite');
  assert.equal(existsSync(isolatedDatabase), true);
  assert.ok(isolatedDatabase.startsWith(root + path.sep));

  process.kill(firstState.supervisorPid, 'SIGKILL');
  await new Promise(resolve => setTimeout(resolve, 150));
  const recovered = invoke('start', root, startArgs);
  assert.equal(recovered.status, 'started');
  const recoveredState = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.notEqual(recoveredState.token, firstState.token);
  assert.equal(managedProcess(first.dashboard.pid, DASHBOARD_SCRIPT, firstState.token), false);
  assert.equal(managedProcess(first.collector.pid, COLLECTOR_SCRIPT, firstState.token), false);
  assert.equal(invoke('status', root).status, 'healthy');

  assert.equal(invoke('stop', root).status, 'stopped');
  assert.equal(managedProcess(recovered.dashboard.pid, DASHBOARD_SCRIPT, recoveredState.token), false);
  assert.equal(managedProcess(recovered.collector.pid, COLLECTOR_SCRIPT, recoveredState.token), false);
  assert.equal(JSON.parse(readFileSync(collectorStatePath, 'utf8')).status, 'stopped');

  const restarted = invoke('start', root, startArgs);
  assert.equal(restarted.status, 'started');
  const secondState = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.notEqual(secondState.token, recoveredState.token);
  assert.notEqual(secondState.token, latestToken);
  assert.equal(managedProcess(recovered.dashboard.pid, DASHBOARD_SCRIPT, recoveredState.token), false);
  assert.equal(managedProcess(recovered.collector.pid, COLLECTOR_SCRIPT, recoveredState.token), false);
  assert.equal(managedProcess(first.dashboard.pid, DASHBOARD_SCRIPT, firstState.token), false);
  assert.equal(managedProcess(first.collector.pid, COLLECTOR_SCRIPT, firstState.token), false);
  assert.equal(invoke('status', root).status, 'healthy');
  assert.equal(invoke('stop', root).status, 'stopped');
});

async function ledgerFixture(t) {
  const {createPrismLocalStore, closePrismLocalStores} = await import('../tools/prism_local_store.mjs');
  const root = mkdtempSync(path.join(os.tmpdir(), 'prism-service-ledger-'));
  t.after(() => {
    try {
      if (existsSync(path.join(root, MARKER_FILE))) invoke('stop', root);
    } finally {
      closePrismLocalStores();
      rmSync(root, {recursive: true, force: true});
    }
  });
  const storage = path.join(root, 'storage');
  const args = ['--clock', CLOCK, '--ledger', 'synthetic-test', '--port', '0'];
  return {root, args, store: createPrismLocalStore({root: storage}),
    state: () => JSON.parse(readFileSync(path.join(root, 'collector-state.json'), 'utf8'))};
}

test('launcher commits once after a failed transaction and recovers after supervisor loss', async t => {
  const {DatabaseSync} = await import('node:sqlite');
  const {MI_RUNS} = await import('../tools/market_intelligence_tables.mjs');
  const {exportObservedPreopen} = await import('../tools/market_intelligence_preopen.mjs');
  const {root, args, store, state} = await ledgerFixture(t);
  invoke('start', root, ['--clock', CLOCK]);
  invoke('stop', root);
  assert.deepEqual(await store(MI_RUNS, {}), []);
  const db = new DatabaseSync(path.join(root, 'storage', '4_local_database', 'prism.sqlite'));
  try {
    db.exec(`CREATE TRIGGER fail_run AFTER INSERT ON prism_records WHEN NEW.table_name = '${MI_RUNS}'
      BEGIN SELECT RAISE(ABORT, 'fixture_write_failure'); END`);
    const failed = runLauncher('start', root, args);
    assert.equal(failed.status, 1);
    assert.equal(JSON.parse(failed.stdout).reason, 'service_start_failed');
    assert.deepEqual(await store(MI_RUNS, {}), []);
    db.exec('DROP TRIGGER fail_run');
  } finally { db.close(); }

  const first = invoke('start', root, args);
  assert.equal(first.status, 'started');
  assert.equal(state().databaseWrites, 1);
  assert.equal(state().externalRequests, 0);
  const rows = await store(MI_RUNS, {available_at: 'lte.' + CLOCK});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].phase, 'preopen');
  assert.equal(rows[0].available_at, readFixture().inputs[0].availableAt);
  assert.equal(rows[0].fixture_id, readFixture().id);
  assert.equal(rows[0].source_class, 'synthetic_fixture');
  assert.equal(rows[0].origin, 'test_fixture');
  assert.equal(rows[0].observed, false);
  process.kill(first.supervisorPid, 'SIGKILL');
  await waitFor(() => !processCommandLine(first.supervisorPid).length);
  const recovered = invoke('start', root, args);
  assert.equal(recovered.collector.schedule.status, 'already_run');
  assert.equal(state().databaseWrites, 0);
  assert.equal(invoke('status', root).status, 'healthy');
  assert.equal(invoke('stop', root).status, 'stopped');
  assert.deepEqual(await store(MI_RUNS, {}), rows);
  const result = await exportObservedPreopen(store, {date: SESSION_DATE, asOf: CLOCK});
  assert.equal(result.reason, 'observed_snapshot_missing_or_invalid');
});

test('launcher excludes late input at cutoff and cannot replace it with a preopen retry', async t => {
  const {MI_RUNS} = await import('../tools/market_intelligence_tables.mjs');
  const {root, args, store, state} = await ledgerFixture(t);
  invoke('start', root, [...args, '--fixture', path.join(path.dirname(FIXTURE), 'late.json')]);
  assert.equal(state().schedule.status, 'blocked_late_input');
  invoke('stop', root);
  assert.deepEqual(await store(MI_RUNS, {available_at: 'lte.' + CLOCK}), []);
  const rows = await store(MI_RUNS, {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].available_at, '2026-12-15T08:00:01+09:00');
  assert.equal(rows[0].phase, 'late');
  assert.equal(rows[0].observed, false);
  invoke('start', root, args);
  assert.equal(state().schedule.status, 'already_run');
  assert.equal(state().schedule.phase, 'late');
  assert.equal(state().fixtureId, rows[0].fixture_id);
  assert.equal(state().databaseWrites, 0);
  assert.deepEqual(await store(MI_RUNS, {}), rows);
});

test('launcher refuses a conflicting provenance without changing the existing row', async t => {
  const {MI_RUNS} = await import('../tools/market_intelligence_tables.mjs');
  const {root, args, store} = await ledgerFixture(t);
  invoke('start', root, args);
  invoke('stop', root);
  const [row] = await store(MI_RUNS, {});
  const conflict = {...row, origin: 'other_test_fixture'};
  await store(MI_RUNS, {on_conflict: 'id'}, {method: 'POST', body: [conflict]});
  const failed = runLauncher('start', root, args);
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stdout).reason, 'service_start_failed');
  assert.deepEqual(await store(MI_RUNS, {}), [conflict]);
});

test('launcher rejects linked ancestors before creation and unsafe state or storage entries', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'prism-path-check-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  markOwnedRoot(root);
  const link = path.join(root, 'alias');
  symlinkSync(root, link);
  const reject = (target, reason) => {
    const result = runLauncher('start', target, ['--clock', CLOCK]);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).reason, reason);
  };
  reject(path.join(link, 'new'), 'service_root_symlink_not_allowed');
  assert.equal(existsSync(path.join(root, 'new')), false);
  for (const entry of ['storage', STATE_FILE, 'collector-state.json', LOCK_FILE]) {
    const file = path.join(root, entry);
    symlinkSync(root, file);
    reject(root, 'service_storage_path_invalid');
    assert.equal(readlinkSync(file), root);
    unlinkSync(file);
    assert.equal(existsSync(path.join(root, LOCK_FILE)), false);
  }
});

test('invalid lock identity and unowned supervisor startup leave state untouched', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'prism-owner-check-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  markOwnedRoot(root);
  const lock = path.join(root, LOCK_FILE);
  writeFileSync(lock, JSON.stringify({pid: 2 ** 30, token: 'invalid', phase: 'starting'}), {mode: 0o600});
  const rejected = runLauncher('stop', root);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.ok(rejected.stdout, rejected.stderr);
  assert.equal(JSON.parse(rejected.stdout).reason, 'service_lock_invalid');
  unlinkSync(lock);
  const result = runLauncher('--internal-supervise', root, ['--clock', CLOCK, '--fixture', FIXTURE,
    '--port', '0', '--token', randomUUID()]);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).reason, 'service_lock_lost');
  assert.equal(existsSync(path.join(root, STATE_FILE)), false);
});

test('interrupted restart recovers only its recorded terminal predecessor and leaves a peer healthy', async t => {
  const {root, args} = await ledgerFixture(t);
  const peer = await ledgerFixture(t);
  const running = invoke('start', peer.root, peer.args);
  const {token} = JSON.parse(readFileSync(path.join(peer.root, STATE_FILE)));
  for (const [pid, script] of [[running.supervisorPid, LAUNCHER], [running.dashboard.pid, DASHBOARD_SCRIPT],
    [running.collector.pid, COLLECTOR_SCRIPT]]) {
    assert.equal(isManagedProcess(pid, script, token, peer.root), true);
    assert.equal(isManagedProcess(pid, script, token, root), false);
    assert.equal(isManagedProcess(pid, script, randomUUID(), peer.root), false);
  }
  invoke('start', root, args);
  invoke('stop', root);
  const previous = JSON.parse(readFileSync(path.join(root, STATE_FILE)));
  // Interrupt only this test child after lock acquisition, before supervisor handoff.
  const attempt = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import {acquireLock} from './deploy/local-service-fixture.mjs';
     if (acquireLock(process.argv[1]).acquired) process.kill(process.pid, 'SIGKILL');`, root],
    {cwd: REPOSITORY_ROOT, encoding: 'utf8'});
  assert.equal(attempt.signal, 'SIGKILL', attempt.stderr);
  const file = path.join(root, LOCK_FILE);
  const lock = JSON.parse(readFileSync(file));
  assert.notEqual(lock.token, previous.token);
  for (const change of [{previousToken: randomUUID()}, {previousPid: lock.previousPid + 1}, {phase: 'running'}]) {
    writeFileSync(file, JSON.stringify({...lock, ...change}));
    const rejected = runLauncher('stop', root);
    assert.equal(rejected.status, 1);
    assert.equal(JSON.parse(rejected.stdout).reason, 'service_identity_mismatch');
  }
  writeFileSync(file, JSON.stringify(lock));
  const restarted = invoke('start', root, args);
  assert.equal(restarted.status, 'started');
  assert.equal(restarted.collector.schedule.status, 'already_run');
  const current = invoke('status', peer.root);
  assert.equal(current.status, 'healthy');
  assert.equal(current.supervisorPid, running.supervisorPid);
  assert.deepEqual(current.dashboard, running.dashboard);
  assert.deepEqual(current.collector, running.collector);
});
