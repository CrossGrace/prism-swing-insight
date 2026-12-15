import assert from 'node:assert/strict';
import {readApiUsageSnapshot} from '../api-usage/aggregate.mjs';

assert.ok(process.env.PRISM_STORAGE_ROOT, 'PRISM_STORAGE_ROOT must point to the writer process ledger.');
const snapshot = await readApiUsageSnapshot({asOf: '2026-12-14T06:00:00.000Z'});
const metric = snapshot.daily.at(-1).perplexity;
assert.notEqual(metric.coverage, 'complete');
assert.deepEqual(metric, {attempts: 0, succeeded: 0, failed: 0, unresolved: 0, coverage: 'partial'});
process.stdout.write(JSON.stringify({readerCoverage: metric.coverage, lostAttemptNotClaimedComplete: true}) + '\n');
