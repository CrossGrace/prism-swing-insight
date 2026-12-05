import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {runV3Study} from '../dashboard/swing/policy-lab/runtime/v3-study.mjs';

const args = process.argv.slice(2);
const dashboard = args.at(-1) === '--dashboard';
if (dashboard) args.pop();
const [datasetPath, evidencePath, ...rest] = args;
if (!datasetPath || rest.length) {
  throw new Error('Usage: node tools/run_swing_v3_study.mjs <minute-dataset.json> [as-of-evidence.json] [--dashboard]');
}
const dataset = readFileSync(datasetPath);
const evidence = evidencePath ? readFileSync(evidencePath) : null;
if (dataset.byteLength > 4_000_000 || evidence?.byteLength > 20_000_000) {
  throw new Error('Input exceeds the replay size limits.');
}
const sha256 = data => createHash('sha256').update(data).digest('hex');
const result = runV3Study(JSON.parse(dataset), evidence ? JSON.parse(evidence) : undefined);
const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
const engine = [
  'dashboard/swing/policy-lab/capital-ladder.mjs',
  'dashboard/swing/policy-lab/runtime/v3-market.mjs',
  'dashboard/swing/policy-lab/runtime/v3-decisions.mjs',
  'dashboard/swing/policy-lab/runtime/v3-terms.mjs',
  'dashboard/swing/policy-lab/runtime/v3-study.mjs',
].map(path => [path, sha256(readFileSync(path))]);
if (dashboard) {
  for (const window of Object.values(result.windows)) {
    for (const arm of window.rows) {
      for (const scenario of arm.scenarios) {
        delete scenario.excursions;
        if (['M11', 'FIXED', 'V3-E00', 'V3-E07'].includes(arm.id)) {
          scenario.dailyEquity = scenario.dailyEquity.map(({date, equity}) => ({date, equity}));
        } else delete scenario.dailyEquity;
      }
    }
  }
  for (const fold of result.walk?.folds ?? []) {
    delete fold.candidates;
    if (fold.validation) delete fold.validation.excursions;
  }
}
console.log(JSON.stringify({...result, input: {
  datasetSha256: sha256(dataset), evidenceSha256: evidence ? sha256(evidence) : null,
  baseCommit, engine, node: process.version,
}}, null, dashboard ? undefined : 2));
