import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {get as httpGet} from 'node:http';
import {createServer} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const MODULE_FILE = fileURLToPath(import.meta.url);
const REPOSITORY_ROOT = path.resolve(path.dirname(MODULE_FILE), '..');
const DASHBOARD_SCRIPT = path.join(REPOSITORY_ROOT, 'server', 'local-dashboard.mjs');
const COLLECTOR_SCRIPT = path.join(REPOSITORY_ROOT, 'deploy', 'local-service-fixture', 'collector-worker.mjs');
const FIXTURE_ROOT = path.join(REPOSITORY_ROOT, 'tests', 'fixtures', 'local-service-fixture');
const DEFAULT_FIXTURE = path.join(FIXTURE_ROOT, 'on-time.json');
const MARKER_FILE = '.prism-local-service-fixture.json';
const LOCK_FILE = '.prism-local-service-fixture.lock';
const STATE_FILE = '.prism-local-service-fixture.state.json';
const MODE = 'synthetic-fixture';

function fail(code) { throw Object.assign(new Error(code), {code}); }

function parseArgs(argv) {
  const values = {};
  const positionals = [];
  for (let index = 0; index < argv.length; index++) {
    const entry = argv[index];
    if (!entry.startsWith('--')) { positionals.push(entry); continue; }
    const option = entry.slice(2);
    const separator = option.indexOf('=');
    const key = separator < 0 ? option : option.slice(0, separator);
    const inline = separator < 0 ? undefined : option.slice(separator + 1);
    if (key === 'internal-supervise' && inline === undefined) {
      values[key] = true;
      continue;
    }
    if (inline !== undefined) values[key] = inline;
    else if (argv[index + 1] && !argv[index + 1].startsWith('--')) values[key] = argv[++index];
    else fail('argument_value_missing');
  }
  return {values, positionals};
}

function inside(parent, target) {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
    fail('service_state_invalid');
  }
}

function atomicWrite(file, value) {
  const temporary = file + '.' + process.pid + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify(value) + '\n', {encoding: 'utf8', flag: 'wx', mode: 0o600});
  renameSync(temporary, file);
}

function safeEnvironment() {
  const env = {};
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
    'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function validateRoot(rootValue, {create = false} = {}) {
  if (typeof rootValue !== 'string' || !rootValue.trim()) fail('service_root_required');
  const root = path.resolve(rootValue);
  const tempRoot = realpathSync(os.tmpdir());
  if (!inside(tempRoot, root)) fail('service_root_must_be_under_tmp');
  if (inside(REPOSITORY_ROOT, root) || inside(root, REPOSITORY_ROOT)) fail('service_root_overlaps_repository');
  if (create) mkdirSync(root, {recursive: true, mode: 0o700});
  if (!existsSync(root)) fail('service_root_missing');
  const actual = realpathSync(root);
  if (actual !== root || !inside(tempRoot, actual)) fail('service_root_symlink_not_allowed');
  if (create) {
    const permissionCheck = path.join(root, '.permission-check.' + process.pid + '.' + randomUUID());
    try { writeFileSync(permissionCheck, '', {flag: 'wx', mode: 0o600}); rmSync(permissionCheck); }
    catch { fail('service_root_not_writable'); }
  }
  return root;
}

function prepareFixtureRoot(rootValue) {
  const root = validateRoot(rootValue, {create: true});
  const markerPath = path.join(root, MARKER_FILE);
  if (existsSync(markerPath)) {
    const marker = readJson(markerPath);
    if (marker?.schema !== 1 || marker?.mode !== MODE) fail('service_root_marker_invalid');
  } else {
    if (readdirSync(root).some(entry => entry !== MARKER_FILE)) fail('service_root_not_empty');
    const marker = JSON.stringify({schema: 1, mode: MODE, createdAt: new Date().toISOString()}) + '\n';
    try { writeFileSync(markerPath, marker, {encoding: 'utf8', flag: 'wx', mode: 0o600}); }
    catch (error) {
      if (error?.code !== 'EEXIST') fail('service_root_marker_write_failed');
      const createdByPeer = readJson(markerPath);
      if (createdByPeer?.schema !== 1 || createdByPeer?.mode !== MODE) fail('service_root_marker_invalid');
    }
  }
  validateStorageRoot(root);
  return root;
}

export function validateStorageRoot(root) {
  const entries = [
    [path.join(root, 'storage'), 'directory'],
    [path.join(root, 'storage', '4_local_database'), 'directory'],
    [path.join(root, 'storage', '4_local_database', 'prism.sqlite'), 'file'],
    [path.join(root, 'storage', '4_local_database', 'prism.sqlite-journal'), 'file'],
    [path.join(root, 'storage', '4_local_database', 'prism.sqlite-wal'), 'file'],
    [path.join(root, 'storage', '4_local_database', 'prism.sqlite-shm'), 'file'],
  ];
  for (const [entry, kind] of entries) {
    const info = lstatSync(entry, {throwIfNoEntry: false});
    if (!info) continue;
    if (info.isSymbolicLink()
        || (kind === 'directory' && !info.isDirectory())
        || (kind === 'file' && (!info.isFile() || info.nlink !== 1))) fail('service_storage_path_invalid');
  }
}

function requireFixtureRoot(rootValue) {
  const root = validateRoot(rootValue);
  const marker = readJson(path.join(root, MARKER_FILE));
  if (marker?.schema !== 1 || marker?.mode !== MODE) fail('service_root_marker_invalid');
  return root;
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function processRunning(pid) {
  if (!processAlive(pid)) return false;
  try {
    const record = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const closing = record.lastIndexOf(')');
    const state = record.slice(closing + 2, closing + 3);
    return state !== 'Z' && state !== 'X';
  } catch { return true; }
}

function processCommandLine(pid) {
  try { return readFileSync('/proc/' + pid + '/cmdline').toString('utf8').split('\0').filter(Boolean); }
  catch { return []; }
}

function isManagedProcess(pid, script, token, internal = false) {
  if (!processRunning(pid)) return false;
  const args = processCommandLine(pid);
  if (!args.length || !args.includes(script) || !args.includes(token)) return false;
  return !internal || args.includes('--internal-supervise');
}

function findManagedChildren(token) {
  let entries;
  try { entries = readdirSync('/proc'); }
  catch { fail('managed_process_scan_failed'); }
  const children = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (isManagedProcess(pid, DASHBOARD_SCRIPT, token)) children.push({pid, script: DASHBOARD_SCRIPT});
    else if (isManagedProcess(pid, COLLECTOR_SCRIPT, token)) children.push({pid, script: COLLECTOR_SCRIPT});
  }
  return children;
}

function readLock(root) { return readJson(path.join(root, LOCK_FILE)); }
function readState(root) { return readJson(path.join(root, STATE_FILE)); }

function requireRecoverableIdentity(lock, state) {
  if (lock && (typeof lock.token !== 'string' || !lock.token || !Number.isInteger(lock.pid) || lock.pid < 1)) {
    fail('service_lock_invalid');
  }
  if (state && (state.mode !== MODE || typeof state.token !== 'string' || !state.token
      || !Number.isInteger(state.supervisorPid) || state.supervisorPid < 1)) {
    fail('service_identity_invalid');
  }
  if (lock && state && (lock.token !== state.token || lock.pid !== state.supervisorPid)) {
    fail('service_identity_mismatch');
  }
  if (lock) return lock.token;
  if (state?.mode !== MODE || typeof state.token !== 'string' || !state.token
      || !Number.isInteger(state.supervisorPid) || state.supervisorPid < 1) {
    fail('service_identity_invalid');
  }
  return state.token;
}

function removeLock(root, token) {
  const file = path.join(root, LOCK_FILE);
  const current = readLock(root);
  if (current?.token === token) {
    try { rmSync(file); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
}

function acquireLock(root) {
  const token = randomUUID();
  const file = path.join(root, LOCK_FILE);
  try {
    writeFileSync(file, JSON.stringify({pid: process.pid, token, phase: 'starting'}) + '\n',
      {encoding: 'utf8', flag: 'wx', mode: 0o600});
    return {token, acquired: true};
  } catch (error) {
    if (error?.code !== 'EEXIST') fail('service_lock_failed');
  }
  const current = readLock(root);
  if (!current?.token || !Number.isInteger(current.pid)) fail('service_lock_invalid');
  return {token: current.token, acquired: false};
}

function updateLock(root, token, pid, phase) {
  const file = path.join(root, LOCK_FILE);
  const lock = readLock(root);
  if (lock?.token !== token) fail('service_lock_lost');
  atomicWrite(file, {pid, token, phase});
}

function loopbackGet(port, pathname = '/') {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; resolve(value); } };
    const request = httpGet({host: '127.0.0.1', port, path: pathname, method: 'GET', timeout: 700}, response => {
      const ok = response.statusCode === 200;
      response.resume();
      finish(ok);
    });
    request.on('error', () => finish(false));
    request.on('timeout', () => request.destroy());
  });
}

function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', () => reject(Object.assign(new Error('loopback_port_unavailable'), {code: 'loopback_port_unavailable'})));
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function waitForDashboard(child, port, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!child?.pid || child.exitCode !== null) fail('dashboard_start_failed');
    if (await loopbackGet(port)) return true;
    await delay(100);
  }
  fail('dashboard_health_timeout');
}

async function waitForCollector(child, root, token, timeoutMs = 10000) {
  const file = path.join(root, 'collector-state.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!child?.pid || child.exitCode !== null) fail('collector_start_failed');
    const state = readJson(file);
    if (state?.pid === child.pid && state?.token === token && state?.status === 'healthy') return state;
    await delay(50);
  }
  fail('collector_health_timeout');
}

function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    child.once('exit', onExit);
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (child.exitCode !== null || child.signalCode !== null) finish(true);
  });
}

async function stopChild(child, controlLine = null) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  if (controlLine) {
    try { child.stdin?.write(controlLine + '\n'); } catch {}
  } else {
    try { child.kill('SIGTERM'); } catch {}
  }
  if (await waitForExit(child, 4000)) return true;
  try { child.kill('SIGTERM'); } catch {}
  if (await waitForExit(child, 2000)) return true;
  try { child.kill('SIGKILL'); } catch {}
  return waitForExit(child, 1000);
}

function childEnvironment(root, port) {
  const env = safeEnvironment();
  env.PRISM_LOCAL_HOST = '127.0.0.1';
  env.PRISM_LOCAL_PORT = String(port);
  env.PRISM_STORAGE_ROOT = path.join(root, 'storage');
  env.PRISM_LOCAL_CONTROL = 'stdio';
  env.PRISM_LOCAL_FIXTURE_MODE = MODE;
  return env;
}

function publicStatus(state, status, health = {}) {
  if (!state) return {status};
  const defaultHealthy = status === 'healthy';
  return {
    status,
    mode: state.mode,
    port: state.port,
    supervisorPid: state.supervisorPid,
    dashboard: {pid: state.dashboardPid, healthy: health.dashboard ?? defaultHealthy},
    collector: {pid: state.collectorPid, healthy: health.collector ?? defaultHealthy, schedule: state.schedule ?? null},
    startedAt: state.startedAt,
  };
}

async function inspectService(root) {
  const lock = readLock(root);
  const state = readState(root);
  const lockAlive = lock && processRunning(lock.pid);
  if (lock && (!lockAlive || lock.phase !== 'starting')) requireRecoverableIdentity(lock, state);
  if (!lock || !lockAlive) {
    const managerAlive = isManagedProcess(state?.supervisorPid, MODULE_FILE, state?.token, true);
    const token = state?.token ?? lock?.token;
    const managedChildren = token ? findManagedChildren(token) : [];
    const dashboardPresent = processRunning(state?.dashboardPid)
      || managedChildren.some(child => child.script === DASHBOARD_SCRIPT);
    const collectorPresent = processRunning(state?.collectorPid)
      || managedChildren.some(child => child.script === COLLECTOR_SCRIPT);
    const dashboardAlive = managedChildren.some(child => child.script === DASHBOARD_SCRIPT)
      || isManagedProcess(state?.dashboardPid, DASHBOARD_SCRIPT, token);
    const collectorAlive = managedChildren.some(child => child.script === COLLECTOR_SCRIPT)
      || isManagedProcess(state?.collectorPid, COLLECTOR_SCRIPT, token);
    const dashboardHealthy = dashboardAlive && Number.isInteger(state?.port) && await loopbackGet(state.port);
    const status = state?.status === 'failed' ? 'failed'
      : managerAlive || dashboardPresent || collectorPresent ? 'unhealthy' : 'stopped';
    return publicStatus(state, status, {dashboard: dashboardHealthy, collector: collectorAlive});
  }
  if (!state || state.status === 'starting' || lock.phase === 'starting') return publicStatus(state, 'starting');
  if (state.status === 'stopping') return publicStatus(state, 'stopping');
  const managerAlive = isManagedProcess(state.supervisorPid, MODULE_FILE, state.token, true);
  const dashboardAlive = isManagedProcess(state.dashboardPid, DASHBOARD_SCRIPT, state.token);
  const collectorAlive = isManagedProcess(state.collectorPid, COLLECTOR_SCRIPT, state.token);
  const collectorState = readJson(path.join(root, 'collector-state.json'));
  const dashboardHealthy = managerAlive && dashboardAlive && await loopbackGet(state.port);
  const collectorHealthy = managerAlive && collectorAlive
    && collectorState?.status === 'healthy' && collectorState?.token === state.token;
  return publicStatus(state, dashboardHealthy && collectorHealthy ? 'healthy' : 'unhealthy',
    {dashboard: dashboardHealthy, collector: collectorHealthy});
}

async function terminateOwnedProcess(pid, script, token) {
  if (!processRunning(pid)) return true;
  if (!isManagedProcess(pid, script, token, script === MODULE_FILE)) return false;
  try { process.kill(pid, 'SIGTERM'); } catch { return !processRunning(pid); }
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (!isManagedProcess(pid, script, token, script === MODULE_FILE)) return true;
    await delay(100);
  }
  try { process.kill(pid, 'SIGKILL'); } catch {}
  await delay(100);
  return !isManagedProcess(pid, script, token, script === MODULE_FILE);
}

async function recoverStaleService(root, lock, state) {
  const token = requireRecoverableIdentity(lock, state);
  if (state?.dashboardPid && processRunning(state.dashboardPid)
      && !isManagedProcess(state.dashboardPid, DASHBOARD_SCRIPT, token)) fail('stale_dashboard_unverified');
  if (state?.collectorPid && processRunning(state.collectorPid)
      && !isManagedProcess(state.collectorPid, COLLECTOR_SCRIPT, token)) fail('stale_collector_unverified');
  const managedChildren = findManagedChildren(token);
  const candidates = new Map(managedChildren.map(child => [child.pid, child.script]));
  if (Number.isInteger(state?.dashboardPid)) candidates.set(state.dashboardPid, DASHBOARD_SCRIPT);
  if (Number.isInteger(state?.collectorPid)) candidates.set(state.collectorPid, COLLECTOR_SCRIPT);
  for (const [pid, script] of candidates) {
    if (!await terminateOwnedProcess(pid, script, token)) fail('stale_process_stop_failed');
  }
  if (findManagedChildren(token).length) fail('stale_process_stop_failed');
  atomicWrite(path.join(root, STATE_FILE), {...(state ?? {}), mode: MODE, status: 'stopped',
    token, dashboardPid: null, collectorPid: null, stoppedAt: new Date().toISOString()});
  removeLock(root, token);
}

async function clearPriorService(root) {
  const lock = readLock(root);
  const state = readState(root);
  if (!lock && (!state || state.status === 'stopped' || state.status === 'failed')) {
    const dashboardAlive = isManagedProcess(state?.dashboardPid, DASHBOARD_SCRIPT, state?.token);
    const collectorAlive = isManagedProcess(state?.collectorPid, COLLECTOR_SCRIPT, state?.token);
    const managedChildren = state?.token ? findManagedChildren(state.token) : [];
    if (!dashboardAlive && !collectorAlive && !managedChildren.length) return null;
  }

  const current = await inspectService(root);
  if (current.status === 'healthy') return {...current, status: 'already_running'};
  if (lock && processRunning(lock.pid)) {
    if (current.status === 'starting') return current;
    if (state && isManagedProcess(state.supervisorPid, MODULE_FILE, state.token, true)) return current;
    fail('service_owner_unverified');
  }
  if (state && isManagedProcess(state.supervisorPid, MODULE_FILE, state.token, true)) return current;
  const dashboardAlive = isManagedProcess(state?.dashboardPid, DASHBOARD_SCRIPT, state?.token);
  const collectorAlive = isManagedProcess(state?.collectorPid, COLLECTOR_SCRIPT, state?.token);
  const managedChildren = state?.token ? findManagedChildren(state.token) : [];
  if (dashboardAlive || collectorAlive || managedChildren.length || lock) {
    await recoverStaleService(root, lock, state);
  }
  return null;
}

function validateStartOptions(values, root) {
  if (values.mode !== MODE) fail('synthetic_fixture_mode_required');
  const clock = values.clock;
  if (typeof clock !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?\+09:00$/.test(clock)
      || !Number.isFinite(Date.parse(clock))) fail('fixed_kst_clock_required');
  const fixtureInput = values.fixture ? path.resolve(values.fixture) : DEFAULT_FIXTURE;
  if (!inside(FIXTURE_ROOT, fixtureInput) || !existsSync(fixtureInput)) fail('fixture_path_invalid');
  const fixture = realpathSync(fixtureInput);
  if (!inside(FIXTURE_ROOT, fixture)) fail('fixture_path_invalid');
  const port = values.port === undefined ? 0 : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail('loopback_port_invalid');
  return {mode: MODE, root, clock, fixture, port};
}

function ledgerArgs(values) {
  if (values.ledger === undefined) return [];
  if (values.ledger !== 'synthetic-test') fail('fixture_ledger_invalid');
  return ['--ledger', values.ledger];
}

async function startService(values) {
  const ledger = ledgerArgs(values);
  if (values.mode !== MODE) fail('synthetic_fixture_mode_required');
  const options = validateStartOptions(values, path.resolve(values.root ?? ''));
  const root = prepareFixtureRoot(values.root);
  const prior = await clearPriorService(root);
  if (prior) return prior;
  const lockResult = acquireLock(root);
  if (!lockResult.acquired) {
    const current = await clearPriorService(root);
    if (current) return current;
    fail('service_start_race');
  }

  const {token} = lockResult;
  const scriptArgs = [MODULE_FILE, '--internal-supervise', '--root', root, '--mode', MODE,
    '--clock', options.clock, '--fixture', options.fixture, '--port', String(options.port), '--token', token, ...ledger];
  let supervisor;
  try {
    supervisor = spawn(process.execPath, scriptArgs, {
      cwd: REPOSITORY_ROOT, env: safeEnvironment(), detached: true, stdio: 'ignore', windowsHide: true,
    });
    supervisor.unref();
  } catch {
    removeLock(root, token);
    fail('supervisor_start_failed');
  }

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const state = readState(root);
    if (state?.token === token && state.status === 'ready') {
      const current = await inspectService(root);
      if (current.status === 'healthy') return {...current, status: 'started'};
      break;
    }
    if (state?.token === token && state.status === 'failed') break;
    await delay(100);
  }
  const state = readState(root);
  if (isManagedProcess(state?.supervisorPid, MODULE_FILE, token, true)) {
    try { process.kill(state.supervisorPid, 'SIGTERM'); } catch {}
    await delay(250);
  }
  if (!state || !processRunning(state.supervisorPid)) removeLock(root, token);
  fail('service_start_failed');
}

async function runSupervisor(values) {
  if (values.mode !== MODE || !values.root || !values.token || !values.clock || !values.fixture) fail('supervisor_arguments_invalid');
  const root = requireFixtureRoot(values.root);
  const token = values.token;
  const lock = readLock(root);
  if (lock?.token !== token) fail('service_lock_lost');
  updateLock(root, token, process.pid, 'running');
  const requestedPort = Number(values.port);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) fail('loopback_port_invalid');
  const port = requestedPort || await freeLoopbackPort();
  const storageRoot = path.join(root, 'storage');
  validateStorageRoot(root);

  const state = {
    mode: MODE, token, status: 'starting', supervisorPid: process.pid,
    dashboardPid: null, collectorPid: null, port,
    clockKst: values.clock, startedAt: new Date().toISOString(), schedule: null,
  };
  const saveState = () => atomicWrite(path.join(root, STATE_FILE), state);
  let dashboard = null;
  let collector = null;
  let stopping = false;

  async function stopEverything(status, failure = null) {
    if (stopping) return;
    stopping = true;
    state.status = 'stopping';
    saveState();
    const [dashboardStopped, collectorStopped] = await Promise.all([
      stopChild(dashboard, 'shutdown'), stopChild(collector, 'shutdown'),
    ]);
    const allStopped = dashboardStopped && collectorStopped;
    state.status = allStopped ? status : 'failed';
    if (allStopped) {
      state.dashboardPid = null;
      state.collectorPid = null;
    }
    state.stoppedAt = new Date().toISOString();
    if (failure || !allStopped) state.failure = failure ?? 'child_stop_failed';
    saveState();
    if (allStopped) removeLock(root, token);
    else updateLock(root, token, process.pid, 'failed');
  }

  try {
    saveState();
    dashboard = spawn(process.execPath, [DASHBOARD_SCRIPT, '--service-token', token], {
      cwd: REPOSITORY_ROOT, env: childEnvironment(root, port), stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
    });
    state.dashboardPid = dashboard.pid ?? null;
    saveState();
    collector = spawn(process.execPath, [COLLECTOR_SCRIPT, '--mode', MODE, '--root', root,
      '--fixture', values.fixture, '--clock', values.clock, '--token', token, ...ledgerArgs(values)], {
      cwd: REPOSITORY_ROOT, env: safeEnvironment(), stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
    });
    state.collectorPid = collector.pid ?? null;
    saveState();
    const [collectorState] = await Promise.all([
      waitForCollector(collector, root, token), waitForDashboard(dashboard, port),
    ]);
    state.schedule = collectorState.schedule;
    state.status = 'ready';
    saveState();
  } catch (error) {
    await stopEverything('failed', error?.code ?? 'service_start_failed');
    process.exitCode = 1;
    return;
  }

  const exitReason = await new Promise(resolve => {
    let settled = false;
    const finish = reason => {
      if (settled) return;
      settled = true;
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGINT', onSignal);
      dashboard?.removeListener('exit', onDashboardExit);
      collector?.removeListener('exit', onCollectorExit);
      resolve(reason);
    };
    const onSignal = () => finish('requested_stop');
    const onDashboardExit = () => finish('dashboard_exited');
    const onCollectorExit = () => finish('collector_exited');
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
    dashboard?.once('exit', onDashboardExit);
    collector?.once('exit', onCollectorExit);
    if (dashboard?.exitCode !== null || collector?.exitCode !== null) finish('child_exited');
  });
  const finalStatus = exitReason === 'requested_stop' ? 'stopped' : 'failed';
  await stopEverything(finalStatus, finalStatus === 'failed' ? exitReason : null);
  if (finalStatus === 'failed') process.exitCode = 1;
}

async function stopService(root) {
  const lock = readLock(root);
  const state = readState(root);
  if (!lock) {
    const managerAlive = isManagedProcess(state?.supervisorPid, MODULE_FILE, state?.token, true);
    const managedChildren = state?.token ? findManagedChildren(state.token) : [];
    const dashboardAlive = processRunning(state?.dashboardPid)
      || managedChildren.some(child => child.script === DASHBOARD_SCRIPT);
    const collectorAlive = processRunning(state?.collectorPid)
      || managedChildren.some(child => child.script === COLLECTOR_SCRIPT);
    if (managerAlive && (state?.status !== 'stopped' || dashboardAlive || collectorAlive)) {
      return publicStatus(state, 'unhealthy');
    }
    if (dashboardAlive || collectorAlive) {
      await recoverStaleService(root, null, state);
      return publicStatus(readState(root), 'stopped');
    }
    return publicStatus(state, state?.status === 'failed' ? 'failed' : 'stopped');
  }
  if (!processRunning(lock.pid) || lock.phase !== 'starting') requireRecoverableIdentity(lock, state);
  if (!processRunning(lock.pid)) {
    await recoverStaleService(root, lock, state);
    return publicStatus(readState(root), 'stopped');
  }
  const pid = state?.supervisorPid;
  if (!isManagedProcess(pid, MODULE_FILE, state?.token, true)) {
    if (state?.status === 'starting') return publicStatus(state, 'starting');
    fail('service_owner_unverified');
  }
  try { process.kill(pid, 'SIGTERM'); } catch {}
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (!readLock(root)) return publicStatus(readState(root), 'stopped');
    await delay(100);
  }
  if (isManagedProcess(pid, MODULE_FILE, state.token, true)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  await delay(200);
  await recoverStaleService(root, readLock(root) ?? lock, readState(root) ?? state);
  return publicStatus(readState(root), 'stopped');
}

async function main() {
  const {values, positionals} = parseArgs(process.argv.slice(2));
  if (values['internal-supervise']) {
    try { return await runSupervisor(values); }
    catch (error) {
      try {
        const root = path.resolve(values.root);
        const lock = readLock(root);
        if (lock?.token === values.token) {
          const state = readState(root) ?? {};
          atomicWrite(path.join(root, STATE_FILE), {...state, mode: MODE, token: values.token,
            supervisorPid: process.pid, status: 'failed', failure: error?.code ?? 'supervisor_failed'});
          removeLock(root, values.token);
        }
      } catch {}
      throw error;
    }
  }
  if (values.mode !== MODE) fail('synthetic_fixture_mode_required');
  const command = positionals[0];
  if (command === 'start') return startService(values);
  const root = requireFixtureRoot(values.root);
  if (command === 'status') return inspectService(root);
  if (command === 'stop') return stopService(root);
  fail('usage_start_status_stop_only');
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_FILE) {
  try {
    const result = await main();
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({status: 'error', reason: error?.code ?? 'service_fixture_failed'}) + '\n');
    process.exitCode = 1;
  }
}
