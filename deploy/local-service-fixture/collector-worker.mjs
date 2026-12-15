import {readFileSync, realpathSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {requireActiveServiceIdentity, requireFixtureRoot, writeCollectorState} from '../local-service-fixture.mjs';
import {evaluateSyntheticCollectionSlot} from './schedule.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const REPOSITORY_ROOT = path.resolve(path.dirname(SCRIPT), '../..');
const FIXTURE_ROOT = path.join(REPOSITORY_ROOT, 'tests', 'fixtures', 'local-service-fixture');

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

function nowIso() { return new Date().toISOString(); }

async function run() {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode !== 'synthetic-fixture') throw new Error('synthetic_fixture_mode_required');
  if (!args.root || !args.fixture || !args.clock || !args.token) throw new Error('worker_arguments_required');
  const root = requireFixtureRoot(args.root);
  await requireActiveService(root, args.token);
  const fixturePath = realpathSync(args.fixture);
  if (!inside(FIXTURE_ROOT, fixturePath)) throw new Error('fixture_path_invalid');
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
  writeCollectorState(root, initialState);

  let pending = '';
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    try {
      writeCollectorState(root, {...initialState, status: 'stopped', stoppedAt: nowIso()});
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
