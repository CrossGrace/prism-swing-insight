import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {API_USAGE_SOURCES_BY_PROVIDER} from '../api-usage/contract.mjs';
import {createApiUsageLedger, getApiUsageDatabasePath} from '../api-usage/ledger.mjs';
import {apiUsageFetch, enqueueApiUsageCoverage, flushApiUsageWrites, shutdownApiUsageWriter} from '../api-usage/recorder.mjs';
import {existsSync, readdirSync} from 'node:fs';
import path from 'node:path';

const root = process.env.PRISM_STORAGE_ROOT;
assert.ok(root, 'PRISM_STORAGE_ROOT must point to a temporary ledger directory.');
const databasePath = getApiUsageDatabasePath(root);
const ledger = createApiUsageLedger({databasePath});
const bounds = {from: '2026-12-13T15:00:00.000Z', through: '2026-12-14T06:00:00.000Z'};
for (const [provider, sources] of Object.entries(API_USAGE_SOURCES_BY_PROVIDER)) {
  for (const source of sources) ledger.recordVerifiedCoverage({provider, source, ...bounds});
}

enqueueApiUsageCoverage({provider: 'perplexity', source: 'swing_v3_market_providers', ...bounds});
await flushApiUsageWrites();

const lock = new DatabaseSync(databasePath);
lock.exec('BEGIN IMMEDIATE');
let transportCalls = 0;
const providerFetch = apiUsageFetch(async () => {
  transportCalls++;
  return new Response('{}', {status: 200});
}, 'perplexity', 'swing_v3_market_providers', {
  clock: () => new Date('2026-12-14T05:59:59.000Z'), providerDispatch: true,
});
const response = await providerFetch('https://api.perplexity.ai/v1/agent', {method: 'POST'});
assert.equal(response.status, 200);
let failure;
try { await flushApiUsageWrites(); }
catch (error) { failure = error.message; }
finally {
  lock.exec('ROLLBACK');
  lock.close();
}
assert.match(failure ?? '', /telemetry writes failed/);
await shutdownApiUsageWriter();
ledger.close();
const markerDirectory = path.join(path.dirname(databasePath), 'api_usage_gaps');
const intentRetained = existsSync(markerDirectory) && readdirSync(markerDirectory).some(name => name.endsWith('.intent'));
assert.equal(transportCalls, 1);
assert.equal(intentRetained, true);
process.stdout.write(JSON.stringify({writerFailure: failure, transportCalls, intentRetained}) + '\n');
