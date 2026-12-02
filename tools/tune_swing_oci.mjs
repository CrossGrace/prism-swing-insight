import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tuneOciLadder} from '../dashboard/swing/policy-lab/runtime/profit-study.mjs';

const path = process.argv[2];
if (!path) throw new Error('Usage: node tools/tune_swing_oci.mjs <minute-dataset.json>');
const data = readFileSync(path);
const report = tuneOciLadder(JSON.parse(data));
console.log(JSON.stringify({...report, datasetSha256: createHash('sha256').update(data).digest('hex')}, null, 2));
