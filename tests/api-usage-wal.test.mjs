import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {tmpdir} from 'node:os';
import {createUnobservedApiUsageSnapshot} from '../api-usage/contract.mjs';
import {readApiUsageSnapshot} from '../api-usage/aggregate.mjs';
import {createApiUsageLedger, getApiUsageDatabasePath} from '../api-usage/ledger.mjs';
import {enqueueApiUsageAttempt, flushApiUsageWrites, shutdownApiUsageWriter} from '../api-usage/recorder.mjs';

async function withStorageRoot(run) {
  const directory = mkdtempSync(path.join(tmpdir(), 'api-usage-wal-test-'));
  chmodSync(directory, 0o700);
  const previousRoot = process.env.PRISM_STORAGE_ROOT;
  process.env.PRISM_STORAGE_ROOT = directory;
  try { return await run(directory); }
  finally {
    if (previousRoot === undefined) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = previousRoot;
    rmSync(directory, {recursive: true, force: true});
  }
}

function storageFingerprint(root) {
  const directory = path.dirname(getApiUsageDatabasePath(root));
  const entries = readdirSync(directory).sort();
  const rootInfo = statSync(root, {bigint: true});
  const directoryInfo = statSync(directory, {bigint: true});
  return {
    rootEntries: readdirSync(root).sort(),
    rootMode: rootInfo.mode & 0o777n,
    rootMtime: rootInfo.mtimeNs,
    rootCtime: rootInfo.ctimeNs,
    directoryMode: directoryInfo.mode & 0o777n,
    directoryMtime: directoryInfo.mtimeNs,
    directoryCtime: directoryInfo.ctimeNs,
    entries,
    files: Object.fromEntries(entries.map(name => {
      const filePath = path.join(directory, name);
      const info = statSync(filePath, {bigint: true});
      return [name, {mode: info.mode & 0o777n, size: info.size, mtime: info.mtimeNs,
        ctime: info.ctimeNs, inode: info.ino, content: readFileSync(filePath)}];
    })),
  };
}

test('default snapshot reads a closed real WAL ledger without creating or changing SQLite files', async () =>
  withStorageRoot(async root => {
    const asOf = '2026-12-14T06:00:00.000Z';
    const databasePath = getApiUsageDatabasePath(root);
    const writer = createApiUsageLedger({databasePath});
    writer.recordAttempt({
      attemptId: 'au_61000000000000000000000000000001', provider: 'openai',
      startedAt: '2026-12-14T05:00:00.000Z', outcome: 'success', source: 'agent_order_plans',
    });
    writer.recordVerifiedCoverage({provider: 'openai', source: 'agent_order_plans',
      from: '2026-12-14T05:00:00.000Z', through: '2026-12-14T05:00:01.000Z'});
    const header = readFileSync(databasePath);
    assert.equal(header[18], 2, 'real ledger uses WAL read/write format');
    assert.equal(header[19], 2, 'real ledger uses WAL read/write format');
    writer.close();

    const before = storageFingerprint(root);
    assert.deepEqual(before.entries, ['api_usage.sqlite']);
    const snapshot = await readApiUsageSnapshot({asOf});
    assert.deepEqual(snapshot.daily.at(-1).openai,
      {attempts: 1, succeeded: 1, failed: 0, unresolved: 0, coverage: 'partial'});
    assert.deepEqual(snapshot.daily.at(-1).perplexity,
      {attempts: null, succeeded: null, failed: null, unresolved: null, coverage: 'missing'});
    assert.deepEqual(storageFingerprint(root), before);
  }));

test('default snapshot leaves an active WAL untouched and reports it as missing until the writer closes', async () =>
  withStorageRoot(async root => {
    const asOf = '2026-12-14T06:00:00.000Z';
    const databasePath = getApiUsageDatabasePath(root);
    const writer = createApiUsageLedger({databasePath});
    writer.recordAttempt({
      attemptId: 'au_62000000000000000000000000000001', provider: 'openai',
      startedAt: '2026-12-14T05:00:00.000Z', outcome: 'success', source: 'agent_order_plans',
    });
    const before = storageFingerprint(root);
    assert.deepEqual(before.entries, ['api_usage.sqlite', 'api_usage.sqlite-shm', 'api_usage.sqlite-wal']);
    assert.ok(before.files['api_usage.sqlite-wal'].size > 0, 'committed writer data remains in the live WAL');

    const unavailable = createUnobservedApiUsageSnapshot(asOf);
    assert.deepEqual(await readApiUsageSnapshot({asOf}), unavailable);
    assert.deepEqual(await readApiUsageSnapshot({asOf, ledger: writer}), unavailable);
    assert.deepEqual(storageFingerprint(root), before);

    writer.close();
    const afterClose = storageFingerprint(root);
    assert.deepEqual(afterClose.entries, ['api_usage.sqlite']);
    const available = await readApiUsageSnapshot({asOf});
    assert.deepEqual(available.daily.at(-1).openai,
      {attempts: 1, succeeded: 1, failed: 0, unresolved: 0, coverage: 'partial'});
    assert.deepEqual(available.daily.at(-1).perplexity,
      {attempts: null, succeeded: null, failed: null, unresolved: null, coverage: 'missing'});
    assert.deepEqual(storageFingerprint(root), afterClose);
  }));

test('background writer closes its WAL before acknowledging so snapshot reads do not alter SQLite files', async () =>
  withStorageRoot(async root => {
    const asOf = '2026-12-14T06:00:00.000Z';
    const attempt = {
      attemptId: 'au_63000000000000000000000000000001', provider: 'openai',
      startedAt: '2026-12-14T05:00:00.000Z', outcome: 'unresolved', source: 'agent_order_plans',
    };
    try {
      enqueueApiUsageAttempt(attempt);
      enqueueApiUsageAttempt({...attempt, outcome: 'success'});
      await flushApiUsageWrites();

      const before = storageFingerprint(root);
      assert.deepEqual(before.entries, ['api_usage.sqlite']);
      const snapshot = await readApiUsageSnapshot({asOf});
      assert.deepEqual(snapshot.daily.at(-1).openai,
        {attempts: 1, succeeded: 1, failed: 0, unresolved: 0, coverage: 'partial'});
      assert.deepEqual(storageFingerprint(root), before);
    } finally {
      await shutdownApiUsageWriter();
    }
  }));
