import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkPlan, lockV3, recordV3, reportV3Forward} from './swing-forward/v3.mjs';

const [, , operation, directory, input, extra] = process.argv;
if (!directory || extra || !['lock', 'record', 'report'].includes(operation)
    || (operation !== 'report' && !input)) {
  throw new Error('Usage: node tools/swing_v3_forward.mjs <lock|record|report> <private-directory> [input.json]');
}
const root = fileURLToPath(new URL('../', import.meta.url));
const paths = ['dashboard/swing/policy-lab/capital-ladder.mjs', 'dashboard/swing/policy-lab/runtime',
  'dashboard/swing/policy-lab/replay.mjs', 'swing_insight/agent_v3.py', 'swing_insight/luna_v3.py', 'tools/swing-forward',
  'tools/make_swing_v3_snapshot.mjs'];
const files = execFileSync('git', ['ls-files', '--', ...paths], {cwd: root, encoding: 'utf8'})
  .trim().split('\n').sort();
const hash = createHash('sha256').update(process.versions.node);
for (const file of files) hash.update('\0' + file + '\0').update(readFileSync(join(root, file)));
const engine = hash.digest('hex');
const print = value => console.log(JSON.stringify(value, null, 2));
function read(path) {
  const raw = readFileSync(path);
  if (raw.byteLength > 20_000_000) throw new Error('Evidence exceeds 20 MB.');
  return JSON.parse(raw);
}

function publish(path, value) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify(value) + '\n', {mode: 0o600, flag: 'wx', flush: true});
  try {
    linkSync(temporary, path);
  } finally {
    unlinkSync(temporary);
  }
}

const lockPath = join(directory, 'plan.json');
if (operation === 'lock') {
  const locked = lockV3(read(input), engine);
  mkdirSync(directory, {mode: 0o700, recursive: true});
  publish(lockPath, locked);
  print({planId: locked.id, firstSession: locked.body.calendar[0], planned: locked.body.calendar.length, engine});
} else {
  const locked = read(lockPath);
  checkPlan(locked, engine);
  const captures = readdirSync(directory).filter(file => /^\d{4}-\d{2}-\d{2}\.json$/.test(file)).sort()
    .map(file => read(join(directory, file)));
  if (operation === 'record') {
    const capture = recordV3(locked, captures.at(-1), read(input));
    reportV3Forward(locked, [...captures, capture], engine);
    publish(join(directory, capture.body.date + '.json'), capture);
    print({planId: locked.id, captureId: capture.id, date: capture.body.date});
  } else {
    print(reportV3Forward(locked, captures, engine));
  }
}
