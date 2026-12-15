import {existsSync, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {evaluateSyntheticCollectionSlot} from './schedule.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const REPOSITORY_ROOT = path.resolve(path.dirname(SCRIPT), '../..');
const FIXTURE_ROOT = path.join(REPOSITORY_ROOT, 'tests', 'fixtures', 'local-service-fixture');
const SUPERVISOR_SCRIPT = path.join(REPOSITORY_ROOT, 'deploy', 'local-service-fixture.mjs');
const MARKER_FILE = '.prism-local-service-fixture.json';
const LOCK_FILE = '.prism-local-service-fixture.lock';
const STATE_FILE = '.prism-local-service-fixture.state.json';

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index++) {
    const entry = argv[index];
    if (!entry.startsWith('--')) throw new Error('argument_invalid');
    const [key, inline] = entry.slice(2).split('=', 2);
    if (inline !== undefined) values[key] = inline;
    else if (argv[index + 1] && !argv[index + 1].startsWith('--')) values[key] = argv[++index];
    else throw new Error('argument_value_missing');
  }
  return values;
}

function inside(parent, target) {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function requireOwnedTempRoot(rootValue) {
  const root = path.resolve(rootValue);
  const tempRoot = realpathSync(os.tmpdir());
  if (!inside(tempRoot, root) || inside(REPOSITORY_ROOT, root) || inside(root, REPOSITORY_ROOT)) {
    throw new Error('worker_root_must_be_under_tmp');
  }
  let actual;
  let rootInfo;
  try {
    actual = realpathSync(root);
    rootInfo = lstatSync(root);
  } catch { throw new Error('worker_root_invalid'); }
  if (actual !== root || !inside(tempRoot, actual) || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error('worker_root_invalid');
  }

  const markerPath = path.join(root, MARKER_FILE);
  let markerInfo;
  let marker;
  try {
    markerInfo = lstatSync(markerPath);
    if (markerInfo.isSymbolicLink() || !markerInfo.isFile()) throw new Error('worker_root_marker_invalid');
    marker = JSON.parse(readFileSync(markerPath, 'utf8'));
  } catch { throw new Error('worker_root_marker_invalid'); }
  if (marker?.schema !== 1 || marker?.mode !== 'synthetic-fixture') {
    throw new Error('worker_root_marker_invalid');
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if ((uid !== null && (rootInfo.uid !== uid || markerInfo.uid !== uid))
      || (rootInfo.mode & 0o022) !== 0 || (markerInfo.mode & 0o022) !== 0) {
    throw new Error('worker_root_not_owned');
  }
  return root;
}

function identityError(code) { return Object.assign(new Error(code), {code}); }

function readServiceFile(root, filename) {
  const file = path.join(root, filename);
  try {
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile()) throw identityError('service_identity_invalid');
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') throw identityError('service_identity_missing');
    if (error?.code) throw error;
    throw identityError('service_identity_invalid');
  }
}

function processRunning(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error?.code === 'EPERM'; }
  try {
    const record = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const closing = record.lastIndexOf(')');
    return !['Z', 'X'].includes(record.slice(closing + 2, closing + 3));
  } catch { return true; }
}

function processCommandLine(pid) {
  try { return readFileSync('/proc/' + pid + '/cmdline').toString('utf8').split('\0').filter(Boolean); }
  catch { return []; }
}

function requireActiveServiceIdentity(root, token) {
  const lock = readServiceFile(root, LOCK_FILE);
  const state = readServiceFile(root, STATE_FILE);
  if (typeof lock?.token !== 'string' || !lock.token || !Number.isInteger(lock.pid) || lock.pid < 1
      || typeof state?.token !== 'string' || !state.token || state.mode !== 'synthetic-fixture'
      || !Number.isInteger(state.supervisorPid) || state.supervisorPid < 1) {
    throw identityError('service_identity_invalid');
  }
  if (lock.token !== token || state.token !== token
      || lock.pid !== state.supervisorPid) throw identityError('service_identity_mismatch');
  if (!Number.isInteger(state.collectorPid) || state.collectorPid < 1) {
    throw identityError('service_identity_pending');
  }
  if (state.collectorPid !== process.pid) throw identityError('service_identity_mismatch');
  if (!['running', 'failed'].includes(lock.phase)
      || !['starting', 'ready', 'stopping', 'failed'].includes(state.status)) {
    throw identityError('service_not_active');
  }
  if (!processRunning(lock.pid)) throw identityError('service_owner_unverified');
  const args = processCommandLine(lock.pid);
  const valueAfter = option => {
    const index = args.indexOf(option);
    return index >= 0 ? args[index + 1] : null;
  };
  if (!args.includes(SUPERVISOR_SCRIPT) || !args.includes('--internal-supervise')
      || valueAfter('--mode') !== 'synthetic-fixture'
      || valueAfter('--root') !== root || valueAfter('--token') !== token) {
    throw identityError('service_owner_unverified');
  }
}

async function requireActiveService(root, token) {
  const deadline = Date.now() + 1500;
  while (true) {
    try { requireActiveServiceIdentity(root, token); return; }
    catch (error) {
      if (error?.code !== 'service_identity_pending' || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
}

function atomicWrite(file, value) {
  const temporary = file + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(value) + '\n', {encoding: 'utf8', flag: 'wx', mode: 0o600});
  renameSync(temporary, file);
}

function nowIso() { return new Date().toISOString(); }

async function run() {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode !== 'synthetic-fixture') throw new Error('synthetic_fixture_mode_required');
  if (!args.root || !args.fixture || !args.clock || !args.token) throw new Error('worker_arguments_required');
  const root = requireOwnedTempRoot(args.root);
  await requireActiveService(root, args.token);
  const fixturePath = path.resolve(args.fixture);
  if (!inside(FIXTURE_ROOT, fixturePath) || !existsSync(fixturePath)) throw new Error('fixture_path_invalid');
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
  let schedule = evaluateSyntheticCollectionSlot({
    mode: args.mode,
    nowKst: args.clock,
    sessionDate: fixture.sessionDate,
    prerequisites: fixture.prerequisites,
    alreadyRun: fixture.alreadyRun === true,
    alreadyRunPhase: fixture.alreadyRunPhase,
    inputs: fixture.inputs,
  });
  let databaseWrites = 0;
  let fixtureId = typeof fixture.id === 'string' ? fixture.id : 'local-fixture';
  if (args.ledger !== undefined) {
    if (args.ledger !== 'synthetic-test') throw new Error('fixture_ledger_invalid');
    const {persistSyntheticSlot} = await import('./synthetic-ledger.mjs');
    requireActiveServiceIdentity(root, args.token);
    ({schedule, databaseWrites, fixtureId} = await persistSyntheticSlot(root, fixture, schedule, args.clock));
  }
  const stateFile = path.join(root, 'collector-state.json');
  const initialState = {
    mode: args.mode,
    pid: process.pid,
    token: args.token,
    status: 'healthy',
    startedAt: nowIso(),
    clockKst: args.clock,
    schedule,
    fixtureId,
    action: schedule.status === 'fixture_ready' ? 'synthetic_fixture_selected' : 'no_op',
    externalRequests: 0,
    databaseWrites,
  };
  await requireActiveService(root, args.token);
  atomicWrite(stateFile, initialState);

  let pending = '';
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    try {
      await requireActiveService(root, args.token);
      atomicWrite(stateFile, {...initialState, status: 'stopped', stoppedAt: nowIso()});
    } catch (error) {
      process.stderr.write((error?.message ?? 'service_identity_invalid') + '\n');
      process.exitCode = 1;
    }
    process.exit(process.exitCode ?? 0);
  };
  process.on('SIGTERM', close);
  process.on('SIGINT', close);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    const lines = (pending + chunk).split(/\r?\n/);
    pending = lines.pop() ?? '';
    if (lines.includes('shutdown')) void close();
  });
  process.stdin.on('end', close);
  process.stdin.resume();
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT) {
  try { await run(); }
  catch (error) {
    process.stderr.write((error?.message ?? 'collector_fixture_failed') + '\n');
    process.exitCode = 1;
  }
}
