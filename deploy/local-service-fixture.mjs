import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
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

function checkEntry(file, directory = false) {
  const info = lstatSync(file, {throwIfNoEntry: false});
  if (!info) return false;
  if ((directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)
      || info.uid !== process.getuid() || (info.mode & 0o022)) fail('service_storage_path_invalid');
  return true;
}

function readJson(file) {
  if (!checkEntry(file)) return null;
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('service_state_invalid');
    return value;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    fail('service_state_invalid');
  }
}

function atomicWrite(file, value) {
  requireFixtureRoot(path.dirname(file));
  checkEntry(file);
  const temporary = file + '.' + process.pid + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify(value) + '\n', {encoding: 'utf8', flag: 'wx', mode: 0o600});
  renameSync(temporary, file);
}

function safeEnvironment() {
  const env = {NODE_OPTIONS: '--max-old-space-size=512'};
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
  if (root === REPOSITORY_ROOT || inside(REPOSITORY_ROOT, root) || inside(root, REPOSITORY_ROOT)) {
    fail('service_root_overlaps_repository');
  }
  let current = tempRoot;
  for (const part of path.relative(tempRoot, root).split(path.sep)) {
    current = path.join(current, part);
    if (!lstatSync(current, {throwIfNoEntry: false})) {
      if (!create) fail('service_root_missing');
      try { mkdirSync(current, {mode: 0o700}); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const info = lstatSync(current);
    if (info.isSymbolicLink() || realpathSync(current) !== current) fail('service_root_symlink_not_allowed');
    if (!info.isDirectory() || (info.mode & 0o022)
        || (info.uid !== process.getuid() && (current === root || info.uid !== 0))) fail('service_root_not_owned');
  }
  return root;
}

function prepareFixtureRoot(rootValue) {
  const root = validateRoot(rootValue, {create: true});
  const markerPath = path.join(root, MARKER_FILE);
  if (checkEntry(markerPath)) {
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
  requireFixtureRoot(root);
  const storage = path.join(root, 'storage');
  const directory = path.join(storage, '4_local_database');
  checkEntry(storage, true);
  checkEntry(directory, true);
  for (const suffix of ['', '-journal', '-wal', '-shm']) checkEntry(path.join(directory, 'prism.sqlite' + suffix));
  for (const file of [LOCK_FILE, STATE_FILE, 'collector-state.json']) checkEntry(path.join(root, file));
}

export function requireFixtureRoot(rootValue) {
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

function validToken(token) {
  return typeof token === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(token);
}

export function isManagedProcess(pid, script, token, root) {
  if (![MODULE_FILE, DASHBOARD_SCRIPT, COLLECTOR_SCRIPT].includes(script)
      || !validToken(token) || !processRunning(pid)) return false;
  const [node, entry, ...args] = processCommandLine(pid);
  if (node !== process.execPath || entry !== script) return false;
  try {
    if (realpathSync('/proc/' + pid + '/exe') !== process.execPath) return false;
  } catch { return false; }
  if (script === DASHBOARD_SCRIPT) {
    return args.length === 4 && args[0] === '--service-token' && args[1] === token
      && args[2] === '--root' && args[3] === root;
  }
  if (script === MODULE_FILE && args.shift() !== '--internal-supervise') return false;
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i].startsWith('--') || !args[i + 1] || args[i + 1].startsWith('--')
        || args[i].includes('=') || options.has(args[i])) return false;
    options.set(args[i], args[i + 1]);
  }
  return options.get('--token') === token && options.get('--root') === root && options.get('--mode') === MODE;
}

function findManagedChildren(token, root) {
  let entries;
  try { entries = readdirSync('/proc'); }
  catch { fail('managed_process_scan_failed'); }
  const children = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (isManagedProcess(pid, DASHBOARD_SCRIPT, token, root)) children.push({pid, script: DASHBOARD_SCRIPT});
    else if (isManagedProcess(pid, COLLECTOR_SCRIPT, token, root)) children.push({pid, script: COLLECTOR_SCRIPT});
  }
  return children;
}

function validPid(pid) {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

function readLock(root) {
  const lock = readJson(path.join(root, LOCK_FILE));
  if (lock && (!validToken(lock.token) || !validPid(lock.pid)
      || !['starting', 'running', 'failed'].includes(lock.phase))) fail('service_lock_invalid');
  return lock;
}

function readState(root) {
  const state = readJson(path.join(root, STATE_FILE));
  if (state && (state.mode !== MODE || !validToken(state.token) || !validPid(state.supervisorPid)
      || !['starting', 'ready', 'stopping', 'stopped', 'failed'].includes(state.status)
      || [state.dashboardPid, state.collectorPid].some(pid => pid !== null && !validPid(pid)))) {
    fail('service_identity_invalid');
  }
  return state;
}

function terminal(state) {
  return ['stopped', 'failed'].includes(state?.status) && state.dashboardPid === null && state.collectorPid === null;
}

function readIdentity(root) {
  requireFixtureRoot(root);
  const lock = readLock(root);
  const state = readState(root);
  if (lock && state && (lock.token !== state.token || lock.pid !== state.supervisorPid)) {
    // Only this startup's recorded, fully stopped predecessor can still occupy the state file.
    if (lock.phase === 'starting' && terminal(state) && lock.token !== state.token
        && lock.previousToken === state.token && lock.previousPid === state.supervisorPid) {
      return {lock, state: null};
    }
    fail('service_identity_mismatch');
  }
  return {lock, state};
}

export function requireActiveServiceIdentity(root, token) {
  const {lock, state} = readIdentity(root);
  if (!lock || !state) fail('service_identity_missing');
  if (lock.token !== token || lock.pid !== process.ppid) fail('service_identity_mismatch');
  if (!Number.isInteger(state.collectorPid) || state.collectorPid < 1) {
    fail('service_identity_pending');
  }
  if (state.collectorPid !== process.pid) fail('service_identity_mismatch');
  if (!['running', 'failed'].includes(lock.phase)
      || !['starting', 'ready', 'stopping', 'failed'].includes(state.status)) {
    fail('service_not_active');
  }
  if (!isManagedProcess(lock.pid, MODULE_FILE, token, root)
      || !isManagedProcess(process.pid, COLLECTOR_SCRIPT, token, root)) fail('service_owner_unverified');
}

export function writeCollectorState(root, value) {
  requireActiveServiceIdentity(root, value.token);
  atomicWrite(path.join(root, 'collector-state.json'), value);
}

function removeLock(root, token) {
  const file = path.join(root, LOCK_FILE);
  const current = readLock(root);
  if (current?.token === token) {
    try { rmSync(file); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
}

export function acquireLock(root) {
  validateStorageRoot(root);
  const {lock, state} = readIdentity(root);
  if (lock) return {token: lock.token, acquired: false};
  if (state && !terminal(state)) fail('service_identity_invalid');
  const previous = state ? {previousToken: state.token, previousPid: state.supervisorPid} : {};
  const token = randomUUID();
  const file = path.join(root, LOCK_FILE);
  try {
    writeFileSync(file, JSON.stringify({pid: process.pid, token, phase: 'starting', ...previous}) + '\n',
      {encoding: 'utf8', flag: 'wx', mode: 0o600});
    return {token, acquired: true};
  } catch (error) {
    if (error?.code !== 'EEXIST') fail('service_lock_failed');
  }
  const current = readLock(root);
  if (!current) fail('service_lock_invalid');
  return {token: current.token, acquired: false};
}

function updateLock(root, token, pid, phase) {
  const file = path.join(root, LOCK_FILE);
  const {lock} = readIdentity(root);
  const owner = phase === 'starting' ? process.ppid : process.pid;
  if (lock?.token !== token || lock.pid !== owner) fail('service_lock_lost');
  atomicWrite(file, phase === 'starting' ? {...lock, pid} : {pid, token, phase});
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
  const {lock, state} = readIdentity(root);
  const lockAlive = lock && processRunning(lock.pid);
  if (!lock || !lockAlive) {
    const managerAlive = isManagedProcess(state?.supervisorPid, MODULE_FILE, state?.token, root);
    const token = state?.token ?? lock?.token;
    const managedChildren = token ? findManagedChildren(token, root) : [];
    const dashboardPresent = processRunning(state?.dashboardPid)
      || managedChildren.some(child => child.script === DASHBOARD_SCRIPT);
    const collectorPresent = processRunning(state?.collectorPid)
      || managedChildren.some(child => child.script === COLLECTOR_SCRIPT);
    const dashboardAlive = managedChildren.some(child => child.script === DASHBOARD_SCRIPT)
      || isManagedProcess(state?.dashboardPid, DASHBOARD_SCRIPT, token, root);
    const collectorAlive = managedChildren.some(child => child.script === COLLECTOR_SCRIPT)
      || isManagedProcess(state?.collectorPid, COLLECTOR_SCRIPT, token, root);
    const dashboardHealthy = dashboardAlive && Number.isInteger(state?.port) && await loopbackGet(state.port);
    const status = state?.status === 'failed' ? 'failed'
      : managerAlive || dashboardPresent || collectorPresent ? 'unhealthy' : 'stopped';
    return publicStatus(state, status, {dashboard: dashboardHealthy, collector: collectorAlive});
  }
  if (!state || state.status === 'starting' || lock.phase === 'starting') return publicStatus(state, 'starting');
  if (state.status === 'stopping') return publicStatus(state, 'stopping');
  const managerAlive = isManagedProcess(state.supervisorPid, MODULE_FILE, state.token, root);
  const dashboardAlive = isManagedProcess(state.dashboardPid, DASHBOARD_SCRIPT, state.token, root);
  const collectorAlive = isManagedProcess(state.collectorPid, COLLECTOR_SCRIPT, state.token, root);
  const collectorState = readJson(path.join(root, 'collector-state.json'));
  const dashboardHealthy = managerAlive && dashboardAlive && await loopbackGet(state.port);
  const collectorHealthy = managerAlive && collectorAlive
    && collectorState?.status === 'healthy' && collectorState.token === state.token && collectorState.pid === state.collectorPid;
  return publicStatus(state, dashboardHealthy && collectorHealthy ? 'healthy' : 'unhealthy',
    {dashboard: dashboardHealthy, collector: collectorHealthy});
}

async function terminateOwnedProcess(pid, script, token, root) {
  if (!processRunning(pid)) return true;
  if (!isManagedProcess(pid, script, token, root)) return false;
  try { process.kill(pid, 'SIGTERM'); } catch { return !processRunning(pid); }
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (!isManagedProcess(pid, script, token, root)) return !processRunning(pid);
    await delay(100);
  }
  if (!isManagedProcess(pid, script, token, root)) return !processRunning(pid);
  try { process.kill(pid, 'SIGKILL'); } catch {}
  await delay(100);
  return !processRunning(pid);
}

async function recoverStaleService(root, lock, state) {
  const token = lock?.token ?? state.token;
  const supervisorPid = lock?.pid ?? state.supervisorPid;
  if (processRunning(supervisorPid)) fail('service_owner_unverified');
  if (state?.dashboardPid && processRunning(state.dashboardPid)
      && !isManagedProcess(state.dashboardPid, DASHBOARD_SCRIPT, token, root)) fail('stale_dashboard_unverified');
  if (state?.collectorPid && processRunning(state.collectorPid)
      && !isManagedProcess(state.collectorPid, COLLECTOR_SCRIPT, token, root)) fail('stale_collector_unverified');
  const managedChildren = findManagedChildren(token, root);
  const candidates = new Map(managedChildren.map(child => [child.pid, child.script]));
  if (Number.isInteger(state?.dashboardPid)) candidates.set(state.dashboardPid, DASHBOARD_SCRIPT);
  if (Number.isInteger(state?.collectorPid)) candidates.set(state.collectorPid, COLLECTOR_SCRIPT);
  for (const [pid, script] of candidates) {
    if (!await terminateOwnedProcess(pid, script, token, root)) fail('stale_process_stop_failed');
  }
  if (findManagedChildren(token, root).length) fail('stale_process_stop_failed');
  const latest = readIdentity(root);
  if (latest.lock?.token !== lock?.token || latest.lock?.pid !== lock?.pid
      || latest.state?.token !== state?.token || latest.state?.supervisorPid !== state?.supervisorPid) {
    fail('service_identity_mismatch');
  }
  atomicWrite(path.join(root, STATE_FILE), {...(state ?? {}), mode: MODE, status: 'stopped',
    token, supervisorPid, dashboardPid: null, collectorPid: null, stoppedAt: new Date().toISOString()});
  removeLock(root, token);
}

async function clearPriorService(root) {
  const {lock, state} = readIdentity(root);
  if (!lock && (!state || (terminal(state) && !findManagedChildren(state.token, root).length))) return null;

  const current = await inspectService(root);
  if (current.status === 'healthy') return {...current, status: 'already_running'};
  if (lock && processRunning(lock.pid)) {
    if (current.status === 'starting') return current;
    if (state && isManagedProcess(state.supervisorPid, MODULE_FILE, state.token, root)) return current;
    fail('service_owner_unverified');
  }
  if (state && isManagedProcess(state.supervisorPid, MODULE_FILE, state.token, root)) return current;
  await recoverStaleService(root, lock, state);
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
    if ((state?.token === token && state.status === 'failed') || supervisor.exitCode !== null || supervisor.signalCode !== null) break;
    await delay(100);
  }
  const {lock, state} = readIdentity(root);
  if (lock?.token === token && lock.pid === supervisor.pid && isManagedProcess(supervisor.pid, MODULE_FILE, token, root)) {
    try { supervisor.kill('SIGTERM'); } catch {}
    await waitForExit(supervisor, 1000);
  }
  if (!state && !processRunning(supervisor.pid)) removeLock(root, token);
  fail('service_start_failed');
}

async function runSupervisor(values) {
  if (values.mode !== MODE || !values.root || !values.token || !values.clock || !values.fixture) fail('supervisor_arguments_invalid');
  const root = requireFixtureRoot(values.root);
  const token = values.token;
  const {port: requestedPort} = validateStartOptions(values, root);
  ledgerArgs(values);
  const {lock} = readIdentity(root);
  if (!validToken(token) || lock?.token !== token || lock.phase !== 'starting' || lock.pid !== process.ppid
      || !isManagedProcess(process.pid, MODULE_FILE, token, root)) fail('service_lock_lost');
  updateLock(root, token, process.pid, 'starting');
  const port = requestedPort || await freeLoopbackPort();
  validateStorageRoot(root);

  const state = {
    mode: MODE, token, status: 'starting', supervisorPid: process.pid,
    dashboardPid: null, collectorPid: null, port,
    clockKst: values.clock, startedAt: new Date().toISOString(), schedule: null,
  };
  const saveState = () => {
    const {lock: current} = readIdentity(root);
    if (current?.token !== token || current.pid !== process.pid) fail('service_lock_lost');
    atomicWrite(path.join(root, STATE_FILE), state);
  };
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
    updateLock(root, token, process.pid, 'running');
    dashboard = spawn(process.execPath, [DASHBOARD_SCRIPT, '--service-token', token, '--root', root], {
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
  const {lock, state} = readIdentity(root);
  if (!lock) {
    const managerAlive = isManagedProcess(state?.supervisorPid, MODULE_FILE, state?.token, root);
    const managedChildren = state?.token ? findManagedChildren(state.token, root) : [];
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
  if (!processRunning(lock.pid)) {
    await recoverStaleService(root, lock, state);
    return publicStatus(readState(root), 'stopped');
  }
  const pid = state?.supervisorPid;
  if (!isManagedProcess(pid, MODULE_FILE, state?.token, root)) {
    if (state?.status === 'starting') return publicStatus(state, 'starting');
    fail('service_owner_unverified');
  }
  try { process.kill(pid, 'SIGTERM'); } catch {}
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (!readLock(root)) return publicStatus(readState(root), 'stopped');
    await delay(100);
  }
  if (isManagedProcess(pid, MODULE_FILE, state.token, root)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  await delay(200);
  const latest = readIdentity(root);
  if (latest.lock?.token !== lock.token) fail('service_lock_lost');
  await recoverStaleService(root, latest.lock, latest.state);
  return publicStatus(readState(root), 'stopped');
}

async function main() {
  const {values, positionals} = parseArgs(process.argv.slice(2));
  if (values['internal-supervise']) return runSupervisor(values);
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
