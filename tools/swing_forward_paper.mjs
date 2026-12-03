import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {capture, checkCaptures, checkedPlan, plan} from './swing-forward/protocol.mjs';
import {forwardReport} from './swing-forward/report.mjs';

const [, , command, folder, inputPath, extra] = process.argv;
if (!folder || extra || !['lock', 'record', 'report'].includes(command) || (command !== 'report' && !inputPath)) {
  throw new Error('Usage: node tools/swing_forward_paper.mjs <lock|record|report> <private-directory> [input-or-review.json]');
}
const root = fileURLToPath(new URL('../', import.meta.url));
const paths = ['dashboard/swing/policy-lab/capital-ladder.mjs', 'dashboard/swing/policy-lab/runtime',
  'dashboard/swing/policy-lab/replay.mjs', 'tools/swing-forward'];
const projectFiles = execFileSync('git', ['ls-files', '--', ...paths], {cwd: root, encoding: 'utf8'})
  .trim().split('\n').sort();
const hash = createHash('sha256').update(process.versions.node);
for (const file of projectFiles) hash.update('\0' + file + '\0').update(readFileSync(join(root, file)));
const engine = hash.digest('hex');
const print = value => console.log(JSON.stringify(value, null, 2));

function read(path) {
  const raw = readFileSync(path);
  if (raw.byteLength > 4_000_000) throw new Error('Evidence file exceeds 4 MB.');
  return JSON.parse(raw.toString('utf8'));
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

const lockPath = join(folder, 'plan.json');
if (command === 'lock') {
  const locked = plan(read(inputPath), engine);
  mkdirSync(folder, {recursive: true, mode: 0o700});
  publish(lockPath, locked);
  print({planId: locked.id, firstSession: locked.body.sessions[0], planned: locked.body.sessions.length});
} else {
  const locked = read(lockPath);
  const study = checkedPlan(locked, engine);
  const files = readdirSync(folder).filter(file => /^\d{4}-\d{2}-\d{2}\.json$/.test(file)).sort();
  const rows = files.map((file, index) => {
    const expected = study.sessions[index] + '.json';
    if (file !== expected) throw new Error('Forward evidence filenames differ from the frozen calendar.');
    return read(join(folder, file));
  });
  if (command === 'record') {
    const entry = capture(locked, rows.at(-1), read(inputPath));
    checkCaptures(locked, [...rows, entry]);
    publish(join(folder, entry.body.day + '.json'), entry);
    print({captureId: entry.id, day: entry.body.day, planId: locked.id});
  } else {
    print(forwardReport(locked, rows, engine, inputPath ? read(inputPath) : undefined));
  }
}
