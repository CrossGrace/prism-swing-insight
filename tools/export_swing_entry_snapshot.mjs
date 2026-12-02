import {readFileSync} from 'node:fs';
import {prepareReplay} from '../dashboard/swing/policy-lab/replay.mjs';
import {entryReviewSnapshots} from '../dashboard/swing/policy-lab/runtime/entry-review.mjs';

const [, , input, policyFile, cutoff] = process.argv;
if (!input || !policyFile || !cutoff) {
  throw new Error('Usage: node tools/export_swing_entry_snapshot.mjs <minute-dataset.json> <policy.json> <cutoff ISO time>');
}
const dataset = JSON.parse(readFileSync(input, 'utf8'));
if (dataset.ticker !== '010060') throw new Error('Only OCI Holdings is supported for Agent entry observations.');
const policy = JSON.parse(readFileSync(policyFile, 'utf8'));
const {search, validation} = prepareReplay(dataset);
let latest;
for (const snapshot of entryReviewSnapshots([...search, ...validation], policy, 10_000_000, cutoff)) {
  if (Date.parse(snapshot.as_of) === Date.parse(cutoff)) latest = snapshot;
}
if (!latest) throw new Error('The cutoff did not emit a rule or 15-minute review snapshot.');
console.log(JSON.stringify(latest));
