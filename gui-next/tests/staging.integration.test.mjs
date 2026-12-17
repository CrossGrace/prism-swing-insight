import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {request as httpRequest} from 'node:http';
import {createInterface} from 'node:readline';
import {after, before, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';

const guiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let stagingProcess;
let baseUrl;

function requestWithHost(path, host, extraHeaders = {}) {
  const base = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: '127.0.0.1', port: Number(base.port), path,
      method: 'GET', headers: {Host: host, ...extraHeaders},
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({status: response.statusCode, body: Buffer.concat(chunks).toString('utf8')}));
    });
    request.once('error', reject);
    request.end();
  });
}

function browserModuleSpecifiers(source) {
  const specifiers = [];
  const staticImports = /\b(?:import|export)\s+(?:[^'";]*?\s+from\s*)?(['"])([^'"]+)\1/g;
  const dynamicImports = /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g;
  for (const match of source.matchAll(staticImports)) specifiers.push(match[2]);
  for (const match of source.matchAll(dynamicImports)) specifiers.push(match[2]);
  return [...new Set(specifiers)];
}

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
  assert.match(response.headers.get('content-security-policy'), /sha256-[A-Za-z0-9+/]+=*/);
  assert.doesNotMatch(html, /<script[^>]+https?:\/\//i);
  assert.match(html, /data-s6-mount/);
  assert.match(html, /data-s8-mount/);
  assert.match(html, /data-s5-mount/);
  assert.match(html, /data-s9-mount/);
  assert.match(html, /data-s7-mount/);
  assert.match(html, /lightweight-charts-5\.4\.0\.standalone\.production\.mjs/);
  assert.doesNotMatch(html, /<script[^>]+src="https?:\/\//i);
  const appResponse = await fetch(new URL('/app.mjs', baseUrl));
  const app = await appResponse.text();
  assert.equal(appResponse.status, 200);
  assert.doesNotMatch(app, /fetch\(\s*['"]https?:\/\//i);
  for (const screenImport of [
    'mountLiveStatus', 'mountLivePolicy', 'mountPaperPolicy', 'mountMarketIntelligence', 'mountAgenticDecision',
  ]) assert.match(app, new RegExp(screenImport));
});

test('S10 browser module dependency closure is same-origin, served, and free of Node builtins', async () => {
  const page = await fetch(baseUrl);
  const html = await page.text();
  assert.equal(page.status, 200);
  const importMapMatch = /<script type="importmap">([^<]+)<\/script>/.exec(html);
  assert.ok(importMapMatch, 'the page must provide its closed local import map');
  const importMap = JSON.parse(importMapMatch[1]).imports;
  for (const target of Object.values(importMap)) {
    const mapped = new URL(target, baseUrl);
    assert.equal(mapped.origin, new URL(baseUrl).origin, 'import-map targets must stay on the loopback origin');
  }

  const pending = ['/app.mjs'];
  const visited = new Set();
  while (pending.length) {
    const path = pending.pop();
    if (visited.has(path)) continue;
    visited.add(path);
    const response = await fetch(new URL(path, baseUrl));
    assert.equal(response.status, 200, `browser dependency is missing or outside the static allowlist: ${path}`);
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('javascript')) continue;
    const source = await response.text();
    const moduleUrl = new URL(path, baseUrl);
    for (const specifier of browserModuleSpecifiers(source)) {
      assert.ok(!specifier.startsWith('node:'), `browser module ${path} imports Node builtin ${specifier}`);
      const mapped = specifier.startsWith('.') || specifier.startsWith('/')
        ? specifier
        : importMap[specifier];
      assert.ok(mapped, `browser module ${path} has an unmapped bare import ${specifier}`);
      const dependency = new URL(mapped, moduleUrl);
      assert.equal(dependency.origin, new URL(baseUrl).origin, `browser dependency ${specifier} must be same-origin`);
      assert.equal(dependency.search, '', `browser dependency ${specifier} must not add a query string`);
      assert.equal(dependency.hash, '', `browser dependency ${specifier} must not add a fragment`);
      pending.push(dependency.pathname);
    }
  }
  assert.ok(visited.has('/contracts/contract.mjs'));
  assert.ok(visited.has('/vendor/lightweight-charts-5.4.0.standalone.production.mjs'));
  assert.equal(visited.has('/contracts/adapter-request.mjs'), false, 'Node-only adapter I/O must stay outside the browser graph');
});

test('the S10 static allowlist serves all five screens, chart modules, pinned dependency, and notices on one origin', async () => {
  const paths = [
    '/screens/live-status/index.mjs', '/screens/live-status/live-status.css',
    '/screens/live-policy/index.mjs', '/screens/live-policy/fixtures.mjs', '/screens/live-policy/styles.css',
    '/screens/paper-policy/index.mjs', '/screens/paper-policy/styles.css',
    '/screens/market-intelligence/index.mjs', '/screens/market-intelligence/styles.css',
    '/screens/agentic-decision/index.mjs', '/screens/agentic-decision/styles.css',
    '/chart/index.mjs', '/chart/data.mjs', '/chart/trades.mjs', '/contracts/contract.mjs',
    '/vendor/lightweight-charts-5.4.0.standalone.production.mjs',
    '/third-party/lightweight-charts-LICENSE.txt', '/third-party/NOTICES.txt',
  ];
  const responses = await Promise.all(paths.map(path => fetch(new URL(path, baseUrl))));
  for (let index = 0; index < paths.length; index += 1) {
    assert.equal(responses[index].status, 200, paths[index]);
    assert.equal(responses[index].headers.get('cross-origin-resource-policy'), 'same-origin');
    const body = await responses[index].text();
    assert.ok(body.length > 0, paths[index]);
    assert.doesNotMatch(body, /import\s*\(\s*['"]https?:\/\//i, paths[index]);
  }
  const chart = await fetch(new URL('/vendor/lightweight-charts-5.4.0.standalone.production.mjs', baseUrl)).then(response => response.text());
  const license = await fetch(new URL('/third-party/lightweight-charts-LICENSE.txt', baseUrl)).then(response => response.text());
  const notices = await fetch(new URL('/third-party/NOTICES.txt', baseUrl)).then(response => response.text());
  assert.match(chart, /v5\.4\.0/);
  assert.match(license, /Apache License/);
  assert.match(notices, /TradingView Lightweight Charts/);
  const denied = await fetch(new URL('/node_modules/lightweight-charts/package.json', baseUrl));
  assert.equal(denied.status, 404);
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
    '/api/gui/v1/agent-evidence?runId=run-synthetic-001',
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
  assert.equal(results.find(item => item.path.includes('manifest')).body.data.status, 's10-integrated-staging');
});

test('S6 screen fixtures expose only exact synthetic quote and candle resolutions', async () => {
  const quoteResponse = await fetch(new URL('/api/gui/v1/fixtures/live-status/quote?symbol=SYNTH-KR-001', baseUrl));
  const quote = await quoteResponse.json();
  assert.equal(quoteResponse.status, 200);
  assert.equal(quote.resource, 'quotes');
  assert.equal(quote.meta.sourceState, 'synthetic');
  assert.equal(quote.data.last, '12345');
  assert.equal(quote.data.provenance.evidenceState, 'synthetic');

  for (const timeframe of ['1m', '1d', '1w']) {
    const query = new URLSearchParams({symbol: 'SYNTH-KR-001', venue: 'SYNTHETIC-KRX', timeframe});
    const response = await fetch(new URL(`/api/gui/v1/fixtures/live-status/candles?${query}`, baseUrl));
    const body = await response.json();
    assert.equal(response.status, 200, timeframe);
    assert.equal(body.resource, 'candles');
    assert.equal(body.meta.sourceState, 'synthetic');
    assert.equal(body.data.timeframe, timeframe);
    assert.equal(body.data.bars[0].provenance.evidenceState, 'synthetic');
  }

  const unknown = await fetch(new URL('/api/gui/v1/fixtures/live-status/candles?symbol=SYNTH-KR-001&venue=SYNTHETIC-KRX&timeframe=5m', baseUrl));
  assert.equal(unknown.status, 404);
});

test('S7 and S9 load exact synthetic provenance through read-only routes', async () => {
  const [evidenceResponse, marketResponse] = await Promise.all([
    fetch(new URL('/api/gui/v1/agent-evidence?runId=run-synthetic-001', baseUrl)),
    fetch(new URL('/api/gui/v1/fixtures/market-intelligence?symbol=SYNTH-KR-001', baseUrl)),
  ]);
  const [evidence, market] = await Promise.all([evidenceResponse.json(), marketResponse.json()]);
  assert.equal(evidenceResponse.status, 200);
  assert.equal(evidence.resource, 'agent-evidence');
  assert.equal(evidence.meta.sourceState, 'synthetic');
  assert.ok(evidence.data.some(row => row.evidenceId === 'evidence-fixture-a'));
  assert.equal(marketResponse.status, 200);
  assert.equal(market.resource, 'market-intelligence');
  assert.equal(market.meta.sourceState, 'synthetic');
  assert.equal(market.data.provenance.evidenceState, 'synthetic');
  assert.ok(market.data.evidence.some(row => row.provenance.evidenceState === 'restored'));
  assert.ok(market.data.evidence.every(row => row.provenance.sourceId === 'market-intelligence'));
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
  const patchFixture = await fetch(new URL('/api/gui/v1/fixtures/live-status/quote?symbol=SYNTH-KR-001', baseUrl), {method: 'PATCH'});
  assert.equal(patchFixture.status, 405);
  const badOriginHost = await requestWithHost('/api/gui/v1/manifest', 'example.invalid');
  assert.equal(badOriginHost.status, 403);
  const origin = new URL(baseUrl).origin;
  const sameOrigin = await requestWithHost('/api/gui/v1/manifest', new URL(baseUrl).host, {Origin: origin});
  assert.equal(sameOrigin.status, 200);
  const wrongOrigin = await requestWithHost('/api/gui/v1/manifest', new URL(baseUrl).host, {Origin: 'http://example.invalid'});
  assert.equal(wrongOrigin.status, 403);
  const opaqueOrigin = await requestWithHost('/api/gui/v1/manifest', new URL(baseUrl).host, {Origin: 'null'});
  assert.equal(opaqueOrigin.status, 403);
});
