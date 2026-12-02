import {readFileSync} from 'node:fs';
import {compareEntryTraces} from '../dashboard/swing/policy-lab/runtime/entry-comparison.mjs';

const [, , dataset, policy, traces, extraDelay = '0'] = process.argv;
if (!traces) throw new Error('Usage: node tools/compare_swing_entry_traces.mjs <dataset> <policy> <trace-array> [delayMinutes]');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
console.log(JSON.stringify(compareEntryTraces(read(dataset), read(policy), read(traces), Number(extraDelay)), null, 2));
