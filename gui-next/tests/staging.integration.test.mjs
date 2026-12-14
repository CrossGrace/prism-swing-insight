import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {after, before, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';

const guiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let stagingProcess;
let baseUrl;

before(async () => {
  stagingProcess = spawn('npm', ['run', 'staging', '--', '--port=0'], {
    cwd: guiRoot,
    env: {PATH: process.env.PATH},
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ready = new Promise((resolveReady, rejectReady) => {
    const output = createInterface({input: stagingProcess.stdout});
    const errorOutput = [];
    stagingProcess.stderr.on('data', chunk => errorOutput.push(String(chunk)));
    const timeout = setTimeout(() => rejectReady(new Error('Staging did not start within 8 seconds.')), 8000);
    output.on('line', line => {
      const match = /^PRISM_GUI_STAGING_URL=(http:\/\/127\.0\.0\.1:\d+)$/.exec(line.trim());
      if (!match) return;
      clearTimeout(timeout);
      baseUrl = match[1];
      output.close();
      resolveReady();
    });
    stagingProcess.once('exit', code => {
      clearTimeout(timeout);
      rejectReady(new Error(`Staging exited before readiness (${code}): ${errorOutput.join('')}`));
    });
  });
  await ready;
});

after(async () => {
  if (!stagingProcess || stagingProcess.exitCode !== null) return;
  if (process.platform !== 'win32') {
    try { process.kill(-stagingProcess.pid, 'SIGTERM'); } catch { stagingProcess.kill('SIGTERM'); }
  } else stagingProcess.kill('SIGTERM');
  await new Promise(resolveExit => {
    const timeout = setTimeout(() => {
      if (stagingProcess.exitCode === null && process.platform !== 'win32') {
        try { process.kill(-stagingProcess.pid, 'SIGKILL'); } catch { /* process already exited */ }
      }
      resolveExit();
    }, 1000);
    stagingProcess.once('exit', () => {
      clearTimeout(timeout);
      resolveExit();
    });
  });
});

test('the user-facing npm staging entrypoint serves a local fixture page with no remote assets', async () => {
  const response = await fetch(baseUrl);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /PRISM GUI Next/);
  assert.match(html, /모두 테스트용/);
  assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);
  assert.match(response.headers.get('content-security-policy'), /script-src 'self'/);
  assert.doesNotMatch(html, /<script[^>]+https?:\/\//i);
  const appResponse = await fetch(new URL('/app.mjs', baseUrl));
  const app = await appResponse.text();
  assert.equal(appResponse.status, 200);
  assert.doesNotMatch(app, /fetch\(\s*['"]https?:\/\//i);
});

test('all S1–S9 resource interfaces respond through the fixture-only v1 loopback API', async () => {
  const paths = [
    '/api/gui/v1/manifest',
    '/api/gui/v1/fixtures',
    '/api/gui/v1/watchlist',
    '/api/gui/v1/candles?symbol=SYNTH-KR-001&venue=SYNTHETIC-KRX&timeframe=1m',
    '/api/gui/v1/runs?symbol=SYNTH-KR-001',
    '/api/gui/v1/runs/run-synthetic-001',
    '/api/gui/v1/agent-decisions?runId=run-synthetic-001',
    '/api/gui/v1/agent-order-plans?runId=run-synthetic-001',
    '/api/gui/v1/point-b-replays/result-synthetic-unverified',
    '/api/gui/v1/market-intelligence?symbol=SYNTH-KR-001',
    '/api/gui/v1/quotes?symbol=SYNTH-KR-001',
  ];
  const results = await Promise.all(paths.map(async path => {
    const response = await fetch(new URL(path, baseUrl));
    const body = await response.json();
    return {path, response, body};
  }));
  for (const {path, response, body} of results) {
    assert.equal(response.status, 200, path + ' should succeed: ' + JSON.stringify(body));
    assert.equal(body.contractVersion, 'prism-gui-v1');
    assert.equal(body.meta.readOnly, true);
  }
  assert.equal(results.find(item => item.path.includes('point-b-replays')).body.data.onEligibility, 'UNVERIFIED');
  assert.equal(results.find(item => item.path.includes('point-b-replays')).body.data.on.netPct, null);
  assert.equal(results.find(item => item.path.includes('market-intelligence')).body.meta.sourceState, 'missing');
  assert.deepEqual(results.find(item => item.path.includes('manifest')).body.data.legacyHashAliases['paper-trading'],
    {tabId: 'paper-policy', subview: 'runs'});
});

test('fixture vector detail exposes synthetic F02 input and the exact expected behavior', async () => {
  const response = await fetch(new URL('/api/gui/v1/fixtures/F02', baseUrl));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.data.vector.id, 'F02');
  assert.equal(body.data.caseData.events.length, 3);
  assert.equal(new Set(body.data.caseData.events.map(event => event.eventId)).size, 3);
  assert.match(body.data.vector.expected, /selectable/);
});

test('loopback staging rejects write methods, unbounded parameters, unknown query keys and unknown routes', async () => {
  const write = await fetch(new URL('/api/gui/v1/runs/run-synthetic-001', baseUrl), {method: 'POST', body: '{}'});
  assert.equal(write.status, 405);
  assert.equal(write.headers.get('allow'), 'GET');
  assert.equal((await write.json()).error.code, 'METHOD_NOT_ALLOWED');

  const unknownQuery = await fetch(new URL('/api/gui/v1/quotes?symbol=SYNTH-KR-001&url=https%3A%2F%2Fexample.com', baseUrl));
  assert.equal(unknownQuery.status, 400);
  assert.equal((await unknownQuery.json()).error.code, 'QUERY_KEY_NOT_ALLOWLISTED');

  const oversized = await fetch(new URL('/api/gui/v1/runs?symbol=SYNTH-KR-001&limit=1201', baseUrl));
  assert.equal(oversized.status, 400);
  assert.equal((await oversized.json()).error.code, 'ROW_LIMIT_EXCEEDED');

  const wrongSymbol = await fetch(new URL('/api/gui/v1/quotes?symbol=005930', baseUrl));
  assert.equal(wrongSymbol.status, 404);
  const unknown = await fetch(new URL('/api/gui/v1/orders', baseUrl));
  assert.equal(unknown.status, 404);
});
