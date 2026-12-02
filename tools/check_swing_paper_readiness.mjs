import {readFileSync} from 'node:fs';
import {assessPaperReadiness} from '../dashboard/swing/policy-lab/runtime/paper-readiness.mjs';

const [, , file] = process.argv;
if (!file) throw new Error('Usage: node tools/check_swing_paper_readiness.mjs <evidence.json>');
const evidence = JSON.parse(readFileSync(file, 'utf8'));
const result = assessPaperReadiness(evidence);
console.log(JSON.stringify(result, null, 2));
if (result.status === 'HOLD') process.exitCode = 2;
