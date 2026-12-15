import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {tmpdir} from 'node:os';
import {
  API_USAGE_SOURCES_BY_PROVIDER,
  createUnobservedApiUsageSnapshot,
  getApiUsageKstWindow,
} from '../api-usage/contract.mjs';
import {
  buildApiUsageSnapshot,
  getApiUsageCoverageGaps,
  readApiUsageSnapshot,
} from '../api-usage/aggregate.mjs';
import {ApiUsageIntegrityError, createApiUsageLedger, createApiUsageReadOnlyLedger,
  getApiUsageDatabasePath} from '../api-usage/ledger.mjs';
import {API_USAGE_SYNTHETIC_FIXTURE as fixture} from '../api-usage/fixtures.mjs';
import {readApiUsageTelemetryGaps} from '../api-usage/reliability.mjs';
import {perplexity} from '../tools/swing-v3-market/providers.mjs';
import {
  apiUsageFetch,
  apiUsageProviderTransport,
  enqueueApiUsageAttempt,
  flushApiUsageWrites,
  shutdownApiUsageWriter,
} from '../api-usage/recorder.mjs';

async function withLedger(run) {
  const directory = mkdtempSync(path.join(tmpdir(), 'api-usage-test-'));
  chmodSync(directory, 0o700);
  const ledger = createApiUsageLedger({databasePath: path.join(directory, 'api_usage.sqlite')});
  try { return await run(ledger); }
  finally {
    ledger.close();
    rmSync(directory, {recursive: true, force: true});
  }
}

async function withStorageRoot(run) {
  const directory = mkdtempSync(path.join(tmpdir(), 'api-usage-read-test-'));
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

function createReadFixtureDatabase(root, attempts = []) {
  const databasePath = getApiUsageDatabasePath(root);
  const directory = path.dirname(databasePath);
  mkdirSync(directory, {recursive: true, mode: 0o750});
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA journal_mode = DELETE;
    CREATE TABLE api_usage_attempts (
      attempt_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      started_at TEXT NOT NULL,
      outcome TEXT NOT NULL,
      source TEXT NOT NULL
    );
    CREATE TABLE api_usage_coverage (
      provider TEXT NOT NULL,
      source TEXT NOT NULL,
      from_at TEXT NOT NULL,
      through_at TEXT NOT NULL,
      PRIMARY KEY(provider, source, from_at, through_at)
    );
  `);
  const insert = db.prepare(`INSERT INTO api_usage_attempts
    (attempt_id, provider, started_at, outcome, source) VALUES (?, ?, ?, ?, ?)`);
  for (const attempt of attempts) insert.run(attempt.attemptId, attempt.provider, attempt.startedAt,
    attempt.outcome, attempt.source);
  db.close();
  chmodSync(directory, 0o750);
  chmodSync(databasePath, 0o640);
  return databasePath;
}

function storageFingerprint(root) {
  const directory = path.dirname(getApiUsageDatabasePath(root));
  const entries = readdirSync(directory).sort();
  return {
    rootEntries: readdirSync(root).sort(),
    rootMode: statSync(root).mode & 0o777,
    rootMtime: statSync(root).mtimeMs,
    directoryMode: statSync(directory).mode & 0o777,
    directoryMtime: statSync(directory).mtimeMs,
    entries,
    files: Object.fromEntries(entries.map(name => {
      const filePath = path.join(directory, name);
      const info = statSync(filePath);
      return [name, {mode: info.mode & 0o777, size: info.size, mtime: info.mtimeMs,
        inode: info.ino, content: readFileSync(filePath)}];
    })),
  };
}

test('default snapshot reports missing without creating a storage directory or database', async () =>
  withStorageRoot(async root => {
    const asOf = '2026-12-14T06:00:00.000Z';
    const rootEntries = readdirSync(root);
    const rootMode = statSync(root).mode & 0o777;
    const snapshot = await readApiUsageSnapshot({asOf});
    assert.deepEqual(snapshot, createUnobservedApiUsageSnapshot(asOf));
    assert.deepEqual(readdirSync(root), rootEntries);
    assert.equal(statSync(root).mode & 0o777, rootMode);
    assert.equal(existsSync(path.join(root, '4_local_database')), false);
  }));

test('default snapshot treats an unavailable ledger as missing without changing files', async () =>
  withStorageRoot(async root => {
    const databasePath = getApiUsageDatabasePath(root);
    const directory = path.dirname(databasePath);
    mkdirSync(directory, {mode: 0o750});
    writeFileSync(databasePath, 'synthetic unavailable sqlite data');
    chmodSync(directory, 0o750);
    chmodSync(databasePath, 0o640);
    const before = storageFingerprint(root);
    const asOf = '2026-12-14T06:00:00.000Z';
    assert.deepEqual(await readApiUsageSnapshot({asOf}), createUnobservedApiUsageSnapshot(asOf));
    assert.deepEqual(storageFingerprint(root), before);
  }));

test('default snapshot preserves partial coverage through a read-only ledger without changing files', async () =>
  withStorageRoot(async root => {
    const asOf = '2026-12-14T06:00:00.000Z';
    createReadFixtureDatabase(root, [{
      attemptId: 'au_60000000000000000000000000000001', provider: 'openai',
      startedAt: '2026-12-14T05:00:00.000Z', outcome: 'success', source: 'agent_order_plans',
    }]);
    const before = storageFingerprint(root);
    const snapshot = await readApiUsageSnapshot({asOf});
    const today = snapshot.daily.at(-1);
    assert.deepEqual(today.openai,
      {attempts: 1, succeeded: 1, failed: 0, unresolved: 0, coverage: 'partial'});
    assert.deepEqual(today.perplexity,
      {attempts: null, succeeded: null, failed: null, unresolved: null, coverage: 'missing'});
    assert.deepEqual(storageFingerprint(root), before);
  }));

function kstBounds(date, asOf) {
  return {
    from: new Date(Date.parse(date + 'T00:00:00.000+09:00')).toISOString(),
    through: date === '2026-12-14'
      ? asOf
      : new Date(Date.parse(date + 'T00:00:00.000Z') + 86_400_000 - 9 * 3_600_000).toISOString(),
  };
}

function fixtureCoverage() {
  const coverage = [];
  for (const day of fixture.expectedSnapshot.daily) {
    for (const provider of Object.keys(API_USAGE_SOURCES_BY_PROVIDER)) {
      const metric = day[provider];
      if (metric.coverage === 'missing') continue;
      const bounds = kstBounds(day.date, fixture.asOf);
      if (metric.coverage === 'complete') {
        for (const source of API_USAGE_SOURCES_BY_PROVIDER[provider]) {
          coverage.push({provider, source, ...bounds});
        }
        continue;
      }
      const attempt = fixture.receivedAttempts.find(record => record.provider === provider
        && new Date(Date.parse(record.startedAt) + 9 * 3_600_000).toISOString().slice(0, 10) === day.date);
      assert.ok(attempt, 'partial fixture rows have at least one recorded attempt');
      coverage.push({provider, source: attempt.source, from: attempt.startedAt,
        through: new Date(Date.parse(attempt.startedAt) + 1).toISOString()});
    }
  }
  return coverage;
}

test('ledger de-duplicates a repeated attempt and only finalizes unresolved outcomes', () => withLedger(ledger => {
  const unresolved = {
    attemptId: 'au_10000000000000000000000000000001', provider: 'openai',
    startedAt: '2026-12-14T05:00:00.000Z', outcome: 'unresolved', source: 'agent_order_plans',
  };
  ledger.recordAttempt(unresolved);
  ledger.recordAttempt(unresolved);
  ledger.recordAttempt({...unresolved, outcome: 'success'});
  ledger.recordAttempt(unresolved);
  const rows = ledger.readWindow({from: '2026-12-14T00:00:00.000Z', through: '2026-12-14T06:00:00.000Z'});
  assert.equal(rows.attempts.length, 1);
  assert.equal(rows.attempts[0].outcome, 'success');
  assert.deepEqual(Object.keys(rows.attempts[0]).sort(), ['attemptId', 'outcome', 'provider', 'source', 'startedAt']);
}));

test('ledger rejects reused IDs with conflicting immutable fields or terminal outcomes', () => withLedger(ledger => {
  const valid = {
    attemptId: 'au_20000000000000000000000000000001', provider: 'openai',
    startedAt: '2026-12-14T05:00:00.000Z', outcome: 'success', source: 'agent_order_plans',
  };
  ledger.recordAttempt(valid);
  assert.throws(() => ledger.recordAttempt({...valid, source: 'agent_daily_decisions'}), ApiUsageIntegrityError);
  assert.throws(() => ledger.recordAttempt({...valid, outcome: 'http_failure'}), ApiUsageIntegrityError);
  assert.throws(() => ledger.recordAttempt({...valid, provider: 'perplexity', source: 'market_intelligence_capture'}),
    ApiUsageIntegrityError);
}));

test('aggregate matches the committed S0 synthetic snapshot and preserves missing versus zero', () => withLedger(async ledger => {
  for (const attempt of fixture.receivedAttempts) ledger.recordAttempt(attempt);
  for (const interval of fixtureCoverage()) ledger.recordVerifiedCoverage(interval);
  const bounds = getApiUsageKstWindow(fixture.asOf);
  const rows = ledger.readWindow({
    from: new Date(Date.parse(bounds.startDate + 'T00:00:00.000+09:00')).toISOString(),
    through: fixture.asOf,
  });
  assert.deepEqual(buildApiUsageSnapshot({attempts: fixture.receivedAttempts,
    coverage: fixtureCoverage(), asOf: fixture.asOf}), fixture.expectedSnapshot);
  assert.deepEqual(buildApiUsageSnapshot({...rows, asOf: fixture.asOf}), fixture.expectedSnapshot);
  const databasePath = ledger.databasePath;
  ledger.close();
  const readOnlyLedger = createApiUsageReadOnlyLedger({databasePath});
  try {
    assert.deepEqual(await readApiUsageSnapshot({asOf: fixture.asOf, ledger: readOnlyLedger}),
      fixture.expectedSnapshot);
  } finally {
    readOnlyLedger.close();
  }
  assert.equal(fixture.expectedSnapshot.daily[1].perplexity.attempts, null);
  assert.equal(fixture.expectedSnapshot.daily[2].openai.attempts, 0);
}));

test('same-path ledger handles keep their shared SQLite connection open until the final close', () => withLedger(first => {
  const attempt = {
    attemptId: 'au_50000000000000000000000000000001', provider: 'openai',
    startedAt: '2026-12-14T05:00:00.000Z', outcome: 'success', source: 'agent_order_plans',
  };
  first.recordAttempt(attempt);
  const second = createApiUsageLedger({databasePath: first.databasePath});
  first.close();
  assert.equal(second.readWindow({from: '2026-12-14T00:00:00.000Z',
    through: '2026-12-14T06:00:00.000Z'}).attempts.length, 1);
  second.close();
  second.close();
  const reopened = createApiUsageLedger({databasePath: first.databasePath});
  assert.equal(reopened.readWindow({from: '2026-12-14T00:00:00.000Z',
    through: '2026-12-14T06:00:00.000Z'}).attempts.length, 1);
  reopened.close();
}));

test('a mocked global fetch at the Swing V3 provider boundary is not recorded', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'api-usage-mock-test-'));
  chmodSync(directory, 0o700);
  const previousRoot = process.env.PRISM_STORAGE_ROOT;
  const originalFetch = globalThis.fetch;
  process.env.PRISM_STORAGE_ROOT = directory;
  let transportCalls = 0;
  globalThis.fetch = async () => {
    transportCalls++;
    return new Response('{}', {status: 429});
  };
  let ledger;
  try {
    const result = await perplexity({profile: 'FAST', ticker: '010060'}, {
      key: 'synthetic-test-key', fetcher: globalThis.fetch,
      clock: () => Date.parse('2026-12-14T05:59:59.000Z'),
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(transportCalls, 1);
    await flushApiUsageWrites();
    ledger = createApiUsageLedger({databasePath: getApiUsageDatabasePath(directory)});
    const rows = ledger.readWindow({from: '2026-12-14T00:00:00.000Z',
      through: '2026-12-14T06:00:00.000Z'});
    assert.deepEqual(rows.attempts, []);
  } finally {
    globalThis.fetch = originalFetch;
    ledger?.close();
    await shutdownApiUsageWriter();
    if (previousRoot === undefined) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = previousRoot;
    rmSync(directory, {recursive: true, force: true});
  }
});

test('all verified source intervals produce complete zero counts; partial and missing remain distinct', () => {
  const asOf = '2026-12-14T06:00:00.000Z';
  const bounds = kstBounds('2026-12-14', asOf);
  const fullCoverage = Object.entries(API_USAGE_SOURCES_BY_PROVIDER).flatMap(([provider, sources]) =>
    sources.map(source => ({provider, source, ...bounds})));
  const snapshot = buildApiUsageSnapshot({
    asOf,
    coverage: fullCoverage,
    attempts: [{attemptId: 'au_30000000000000000000000000000001', provider: 'openai',
      startedAt: '2026-12-14T07:00:00.000Z', outcome: 'success', source: 'agent_daily_decisions'}],
  });
  const today = snapshot.daily.at(-1);
  assert.deepEqual(today.openai, {attempts: 0, succeeded: 0, failed: 0, unresolved: 0, coverage: 'complete'});
  assert.deepEqual(today.perplexity, {attempts: 0, succeeded: 0, failed: 0, unresolved: 0, coverage: 'complete'});

  const partial = buildApiUsageSnapshot({asOf, coverage: [fullCoverage[0]]}).daily.at(-1);
  assert.equal(partial.openai.attempts, 0);
  assert.equal(partial.openai.coverage, 'partial');
  assert.equal(partial.perplexity.attempts, null);
  assert.equal(partial.perplexity.coverage, 'missing');
  assert.deepEqual(createUnobservedApiUsageSnapshot(asOf).daily.at(-1).openai,
    {attempts: null, succeeded: null, failed: null, unresolved: null, coverage: 'missing'});
});

test('coverage gaps are the complement of the verified source intervals', () => {
  const coverage = [
    {provider: 'openai', source: 'agent_order_plans', from: '2026-12-14T00:00:00.000Z', through: '2026-12-14T01:00:00.000Z'},
    {provider: 'openai', source: 'agent_order_plans', from: '2026-12-14T02:00:00.000Z', through: '2026-12-14T03:00:00.000Z'},
  ];
  assert.deepEqual(getApiUsageCoverageGaps({coverage, provider: 'openai', source: 'agent_order_plans',
    from: '2026-12-14T00:00:00.000Z', through: '2026-12-14T03:00:00.000Z'}), [
    {from: '2026-12-14T01:00:00.000Z', through: '2026-12-14T02:00:00.000Z'},
  ]);
});

test('transport records each real dispatch once, retries independently, and classifies HTTP and network outcomes', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const statuses = [200, 429];
  globalThis.fetch = async () => new Response('{}', {status: statuses.shift()});
  try {
    const wrapped = apiUsageFetch(globalThis.fetch, 'perplexity', 'collect_market_intelligence', {
      clock: () => new Date('2026-12-14T05:59:59.000Z'), recordAttempt: record => calls.push(record),
      providerDispatch: true, reserveIntent: () => () => {},
    });
    await wrapped('https://api.perplexity.ai/v1/agent', {body: 'same synthetic payload'});
    await wrapped('https://api.perplexity.ai/v1/agent', {body: 'same synthetic payload'});
  } finally {
    globalThis.fetch = originalFetch;
  }
  const finals = calls.filter(record => record.outcome !== 'unresolved');
  assert.deepEqual(finals.map(record => record.outcome), ['success', 'http_failure']);
  assert.notEqual(finals[0].attemptId, finals[1].attemptId);
  assert.ok(finals.every(record => record.source === 'collect_market_intelligence'));
  assert.ok(finals.every(record => Object.keys(record).length === 5));
  assert.ok(finals.every(record => !JSON.stringify(record).includes('api.perplexity.ai')));
});

test('transport failure and recorder failure do not retry or block the provider request', async () => {
  const originalFetch = globalThis.fetch;
  let transportCalls = 0;
  globalThis.fetch = async () => {
    transportCalls++;
    throw new TypeError('synthetic connection failure');
  };
  try {
    const wrapped = apiUsageFetch(globalThis.fetch, 'openai', 'agent_daily_decisions', {
      clock: () => new Date('2026-12-14T05:59:59.000Z'), recordAttempt: () => { throw new Error('synthetic storage failure'); },
      providerDispatch: true, reserveIntent: () => () => {},
    });
    await assert.rejects(wrapped('https://api.openai.com/v1/responses'), /synthetic connection failure/);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(transportCalls, 1);
});

test('an injected synthetic fetcher is left unrecorded', async () => {
  let recorded = 0;
  const syntheticFetcher = async () => new Response('{}', {status: 200});
  const wrapped = apiUsageFetch(syntheticFetcher, 'openai', 'point_b_agentic', {
    recordAttempt: () => { recorded++; },
  });
  await wrapped('https://api.openai.com/v1/responses');
  assert.equal(recorded, 0);
});

test('a transport cancelled before dispatch does not create an attempt', async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  controller.abort();
  const records = [];
  globalThis.fetch = async (_input, init) => {
    if (init.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    return new Response('{}', {status: 200});
  };
  try {
    const wrapped = apiUsageFetch(globalThis.fetch, 'openai', 'agent_order_plans', {
      recordAttempt: record => records.push(record),
      providerDispatch: true, reserveIntent: () => () => {},
    });
    await assert.rejects(wrapped('https://api.openai.com/v1/responses', {signal: controller.signal}),
      {name: 'AbortError'});
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(records, []);
});

test('Point B inner dispatch is counted once when the decision module receives its wrapper', async () => {
  const originalFetch = globalThis.fetch;
  const records = [];
  globalThis.fetch = async () => new Response('{}', {status: 200});
  try {
    const pointBTransport = apiUsageFetch(globalThis.fetch, 'openai', 'point_b_agentic', {
      clock: () => new Date('2026-12-14T05:59:59.000Z'), recordAttempt: attempt => records.push(attempt),
      providerDispatch: true, reserveIntent: () => () => {},
    });
    const pointBWrapper = (url, options) => pointBTransport(url, options);
    const decisionFetcher = apiUsageFetch(pointBWrapper, 'openai', 'agent_daily_decisions', {
      recordAttempt: attempt => records.push(attempt),
    });
    await decisionFetcher('https://api.openai.com/v1/responses', {body: 'synthetic'});
  } finally {
    globalThis.fetch = originalFetch;
  }
  const terminal = records.filter(record => record.outcome !== 'unresolved');
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].source, 'point_b_agentic');
});

test('background local writer persists attempt outcomes under an isolated storage root', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'api-usage-writer-test-'));
  chmodSync(directory, 0o700);
  const previousRoot = process.env.PRISM_STORAGE_ROOT;
  process.env.PRISM_STORAGE_ROOT = directory;
  const attempt = {
    attemptId: 'au_40000000000000000000000000000001', provider: 'perplexity',
    startedAt: '2026-12-14T05:59:59.000Z', outcome: 'unresolved', source: 'swing_v3_market_providers',
  };
  let ledger;
  try {
    enqueueApiUsageAttempt(attempt);
    enqueueApiUsageAttempt({...attempt, outcome: 'transport_failure'});
    await flushApiUsageWrites();
    ledger = createApiUsageLedger({databasePath: getApiUsageDatabasePath(directory)});
    const rows = ledger.readWindow({from: '2026-12-14T00:00:00.000Z', through: '2026-12-14T06:00:00.000Z'});
    assert.equal(rows.attempts.length, 1);
    assert.equal(rows.attempts[0].outcome, 'transport_failure');
  } finally {
    ledger?.close();
    await shutdownApiUsageWriter();
    await flushApiUsageWrites();
    if (previousRoot === undefined) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = previousRoot;
    rmSync(directory, {recursive: true, force: true});
  }
});

test('default snapshot read returns missing data when path setup fails with ENOTDIR', async () => {
  const previousRoot = process.env.PRISM_STORAGE_ROOT;
  process.env.PRISM_STORAGE_ROOT = '/dev/null/blocked';
  try {
    const asOf = '2026-12-14T06:00:00.000Z';
    assert.deepEqual(await readApiUsageSnapshot({asOf}), createUnobservedApiUsageSnapshot(asOf));
  } finally {
    if (previousRoot === undefined) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = previousRoot;
  }
});

test('an untrusted provider URL is rejected before intent reservation or transport', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'api-usage-rejected-url-'));
  chmodSync(directory, 0o700);
  const previousRoot = process.env.PRISM_STORAGE_ROOT;
  const originalRequest = https.request;
  process.env.PRISM_STORAGE_ROOT = directory;
  let transportCalls = 0;
  https.request = () => { transportCalls++; throw new Error('unexpected transport call'); };
  try {
    const wrapped = apiUsageFetch(apiUsageProviderTransport, 'openai', 'agent_order_plans', {
      clock: () => new Date('2026-12-14T05:59:59.000Z'), providerDispatch: true,
    });
    await assert.rejects(wrapped('https://untrusted.example/v1/responses', {
      headers: {authorization: 'Bearer synthetic-test-secret'},
    }), /Untrusted API usage provider URL/);
    await assert.rejects(wrapped('https://api.openai.com/v1/responses', {
      headers: {authorization: 'Bearer synthetic-test-secret\nX-Injected: invalid'},
    }), TypeError);
    assert.equal(transportCalls, 0);
    assert.equal(existsSync(path.join(directory, '4_local_database')), false);
  } finally {
    https.request = originalRequest;
    if (previousRoot === undefined) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = previousRoot;
    rmSync(directory, {recursive: true, force: true});
  }
});

test('the durable dispatch intent exists before the real adapter opens HTTPS', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'api-usage-intent-test-'));
  chmodSync(directory, 0o700);
  const previousRoot = process.env.PRISM_STORAGE_ROOT;
  const originalRequest = https.request;
  process.env.PRISM_STORAGE_ROOT = directory;
  let observedIntent;
  let ledger;
  https.request = (_url, _options, receiveResponse) => {
    const markerDirectory = path.join(directory, '4_local_database', 'api_usage_gaps');
    const names = readdirSync(markerDirectory).filter(name => name.endsWith('.intent'));
    assert.equal(names.length, 1);
    observedIntent = readFileSync(path.join(markerDirectory, names[0]), 'utf8');
    const request = new EventEmitter();
    request.end = () => queueMicrotask(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = {'content-type': 'application/json'};
      receiveResponse(response);
      response.emit('data', Buffer.from('{}'));
      response.emit('end');
    });
    request.destroy = error => queueMicrotask(() => request.emit('error', error));
    return request;
  };
  try {
    const wrapped = apiUsageFetch(apiUsageProviderTransport, 'openai', 'agent_order_plans', {
      clock: () => new Date('2026-12-14T05:59:59.000Z'), providerDispatch: true,
    });
    const response = await wrapped('https://api.openai.com/v1/responses', {
      method: 'POST', headers: {authorization: 'Bearer synthetic-test-secret'}, body: '{}',
    });
    assert.equal(response.status, 200);
    assert.match(observedIntent ?? '', /dispatch intent/);
    assert.doesNotMatch(observedIntent ?? '', /synthetic-test-secret|\{\}/);
    await flushApiUsageWrites();
    await new Promise(resolve => setImmediate(resolve));
    ledger = createApiUsageLedger({databasePath: getApiUsageDatabasePath(directory)});
    const rows = ledger.readWindow({from: '2026-12-14T00:00:00.000Z',
      through: '2026-12-14T06:00:00.000Z'});
    assert.equal(rows.attempts.length, 1);
    assert.equal(rows.attempts[0].outcome, 'success');
    assert.equal(readdirSync(path.join(directory, '4_local_database', 'api_usage_gaps'))
      .some(name => name.endsWith('.intent')), false);
  } finally {
    https.request = originalRequest;
    ledger?.close();
    await shutdownApiUsageWriter();
    if (previousRoot === undefined) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = previousRoot;
    rmSync(directory, {recursive: true, force: true});
  }
});

test('a failed durable intent fence fails closed before calling the provider', async () => {
  let transportCalls = 0;
  let recordCalls = 0;
  const wrapped = apiUsageFetch(async () => {
    transportCalls++;
    return new Response('{}', {status: 200});
  }, 'openai', 'agent_order_plans', {
    clock: () => new Date('2026-12-14T05:59:59.000Z'), providerDispatch: true,
    reserveIntent: () => { const error = new Error('synthetic ENOSPC'); error.code = 'ENOSPC'; throw error; },
    recordAttempt: () => { recordCalls++; throw new Error('synthetic SQLite FULL'); },
  });
  await assert.rejects(wrapped('https://api.openai.com/v1/responses'), /fence unavailable/);
  assert.equal(transportCalls, 0);
  assert.equal(recordCalls, 0);
});

test('failed attempt persistence leaves aggregate coverage unknown without retrying or aborting HTTP', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'api-usage-lock-test-'));
  chmodSync(directory, 0o700);
  const previousRoot = process.env.PRISM_STORAGE_ROOT;
  process.env.PRISM_STORAGE_ROOT = directory;
  const databasePath = getApiUsageDatabasePath(directory);
  const ledger = createApiUsageLedger({databasePath});
  const asOf = '2026-12-14T06:00:00.000Z';
  const bounds = kstBounds('2026-12-14', asOf);
  for (const [provider, sources] of Object.entries(API_USAGE_SOURCES_BY_PROVIDER)) {
    for (const source of sources) ledger.recordVerifiedCoverage({provider, source, ...bounds});
  }
  const lock = new DatabaseSync(databasePath);
  lock.exec('BEGIN IMMEDIATE');
  let transportCalls = 0;
  try {
    const wrapped = apiUsageFetch(async () => {
      transportCalls++;
      return new Response('{}', {status: 200});
    }, 'perplexity', 'swing_v3_market_providers', {
      clock: () => new Date('2026-12-14T05:59:59.000Z'),
      providerDispatch: true,
    });
    const response = await wrapped('https://api.perplexity.ai/v1/agent', {method: 'POST'});
    assert.equal(response.status, 200);
    assert.equal(transportCalls, 1);
    await assert.rejects(flushApiUsageWrites(), /telemetry writes failed/);
    const gaps = readApiUsageTelemetryGaps({databasePath, from: '2026-12-14', through: '2026-12-14'});
    assert.deepEqual(gaps, [{provider: 'perplexity', source: 'swing_v3_market_providers',
      from: '2026-12-14', through: '2026-12-14'}]);
    const persisted = buildApiUsageSnapshot({...ledger.readWindow({from: '2026-12-13T15:00:00.000Z', through: asOf}),
      gaps, asOf});
    assert.equal(persisted.daily.at(-1).perplexity.coverage, 'partial');
    const snapshot = await readApiUsageSnapshot({asOf, ledger});
    assert.deepEqual(snapshot.daily.at(-1).perplexity,
      {attempts: null, succeeded: null, failed: null, unresolved: null, coverage: 'missing'});
  } finally {
    try { lock.exec('ROLLBACK'); } catch {}
    lock.close();
    await shutdownApiUsageWriter();
    ledger.close();
    if (previousRoot === undefined) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = previousRoot;
    rmSync(directory, {recursive: true, force: true});
  }
});
