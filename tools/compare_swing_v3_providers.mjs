import {readFileSync} from 'node:fs';
import {runV3Study} from '../dashboard/swing/policy-lab/runtime/v3-study.mjs';
import {providerStudy} from '../dashboard/swing/policy-lab/v3-provider-study.mjs';

const [, , dataset, input, extra] = process.argv;
if (!dataset || !input || extra) {
  throw new Error('Usage: node tools/compare_swing_v3_providers.mjs <dataset.json> <evidence.json>');
}
const parse = path => JSON.parse(readFileSync(path, 'utf8'));
const source = parse(dataset);
const evidence = parse(input);
const study = runV3Study(source, evidence);
console.log(JSON.stringify(providerStudy(source, evidence, study), null, 2));
