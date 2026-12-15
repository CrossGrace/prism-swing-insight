import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {chmodSync, mkdtempSync, rmSync} from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test, {after} from 'node:test';
import {tmpdir} from 'node:os';

const directory = mkdtempSync(path.join(tmpdir(), 'api-usage-preimport-fetch-'));
chmodSync(directory, 0o700);
const previousRoot = process.env.PRISM_STORAGE_ROOT;
const originalFetch = globalThis.fetch;
process.env.PRISM_STORAGE_ROOT = directory;
globalThis.fetch = async () => new Response('{}', {status: 429});

const recorder = await import('../api-usage/recorder.mjs');
const {perplexity} = await import('../tools/swing-v3-market/providers.mjs');
const {createApiUsageLedger, getApiUsageDatabasePath} = await import('../api-usage/ledger.mjs');

test('a global fetch mock installed before API telemetry imports remains uncounted', async () => {
  assert.equal(recorder.isApiUsageRealProviderTransport(globalThis.fetch), false);
  assert.equal(recorder.isApiUsageRealProviderTransport(recorder.apiUsageProviderTransport), true);
  const result = await perplexity({profile: 'FAST', ticker: '010060'}, {
    key: 'offline-fixture', fetcher: globalThis.fetch,
    clock: () => Date.parse('2026-12-14T05:59:59.000Z'),
  });
  assert.equal(result.status, 'FAILED');
  assert.equal(result.error, 'HTTP_429');
  await recorder.flushApiUsageWrites();
  const ledger = createApiUsageLedger({databasePath: getApiUsageDatabasePath(directory)});
  try {
    const rows = ledger.readWindow({from: '2026-12-13T15:00:00.000Z', through: '2026-12-14T06:00:00.000Z'});
    assert.deepEqual(rows.attempts, []);
  } finally {
    ledger.close();
  }
});

test('the explicit provider adapter uses its trusted HTTPS boundary without consulting global fetch', async () => {
  const originalRequest = https.request;
  const requests = [];
  https.request = (url, options, receiveResponse) => {
    const request = new EventEmitter();
    request.end = body => {
      requests.push({url: url.href, method: options.method, headers: options.headers, body});
      const response = new EventEmitter();
      response.statusCode = 429;
      response.headers = {'content-type': 'application/json'};
      queueMicrotask(() => {
        receiveResponse(response);
        response.emit('data', Buffer.from('{}'));
        response.emit('end');
      });
    };
    request.destroy = error => queueMicrotask(() => request.emit('error', error));
    return request;
  };
  try {
    const response = await recorder.apiUsageProviderTransport('https://api.perplexity.ai/v1/agent', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}',
    });
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), {});
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].headers['content-length'], '2');
    assert.equal(requests[0].body, '{}');
  } finally {
    https.request = originalRequest;
  }
});

after(async () => {
  globalThis.fetch = originalFetch;
  await recorder.shutdownApiUsageWriter();
  if (previousRoot === undefined) delete process.env.PRISM_STORAGE_ROOT;
  else process.env.PRISM_STORAGE_ROOT = previousRoot;
  rmSync(directory, {recursive: true, force: true});
});
