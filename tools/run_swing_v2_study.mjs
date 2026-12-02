import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {walkForward} from '../dashboard/swing/policy-lab/runtime/study.mjs';

const [, , dataPath, studyPath] = process.argv;
if (!dataPath || !studyPath) {
  throw new Error('Usage: node tools/run_swing_v2_study.mjs <minute-dataset.json> <study-config.json>');
}
const data = readFileSync(dataPath);
const config = readFileSync(studyPath);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', args, {cwd: new URL('../', import.meta.url), encoding: 'utf8'}).trim();
const changes = git('status', '--porcelain', '--untracked-files=all', '--',
  'dashboard/swing/policy-lab', 'tools/run_swing_v2_study.mjs');
if (changes) throw new Error('Commit the study runtime before producing a reproducibility manifest.');
const {policies, ...options} = JSON.parse(config);
const study = walkForward(JSON.parse(data), policies, options);
console.log(JSON.stringify({
  manifest: {
    version: 1, commit: git('rev-parse', 'HEAD'),
    datasetSha256: sha256(data), studyConfigSha256: sha256(config), node: process.version,
    mode: 'walk-forward', result: 'research',
  },
  ...study,
}, null, 2));
