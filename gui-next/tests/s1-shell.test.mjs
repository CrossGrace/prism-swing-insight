import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {after, before, test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {LEGACY_HASH_ROUTES, TAB_IDS, validateRouteState} from '../contracts/contract.mjs';
import {
  createCurrentHandleManager, EVIDENCE_STATE_LABELS, evidenceStateLabel, parseHashRoute,
  routeFromDecisionNavigation, serializeRoute, shouldMountRouteForHashChange, showFixture, showManifestFailureForRoute,
} from '../staging/app.mjs';

const guiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rootPath = resolve(guiRoot, 'staging/index.html');
const cssPath = resolve(guiRoot, 'staging/styles.css');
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
    const timeout = setTimeout(() => rejectReady(new Error('S1 staging did not start within 8 seconds.')), 8000);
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

test('S1 menu matches the five frozen tabs and keeps each legacy hash route', () => {
  assert.deepEqual(TAB_IDS, ['live-status', 'live-policy', 'paper-policy', 'market-intelligence', 'agentic-decision']);
  for (const [legacyHash, expected] of Object.entries(LEGACY_HASH_ROUTES)) {
    const route = parseHashRoute('#' + legacyHash, {legacyHashAliases: LEGACY_HASH_ROUTES, tabIds: TAB_IDS});
    assert.equal(route.tabId, expected.tabId, legacyHash);
    assert.equal(route.subview, expected.subview, legacyHash);
    assert.equal(validateRouteState(route).valid, true, legacyHash);
  }
});

test('S1 URL state round-trips the selected policy, run, KST date, timeframe and exact event ID', () => {
  const route = {
    tabId: 'paper-policy', symbol: 'SYNTH-KR-001', policyVersion: 'paper-v3', runId: 'run-synthetic-001',
    sessionDate: '2026-12-14', eventId: 'fill-a2', decisionId: 'decision-point-b', planId: 'plan-point-b-preopen',
    timeframe: '1m', mode: 'fixed', subview: 'runs',
  };
  const hash = serializeRoute(route, {tabIds: TAB_IDS});
  assert.deepEqual(parseHashRoute(hash, {legacyHashAliases: LEGACY_HASH_ROUTES, tabIds: TAB_IDS}), route);
  assert.equal(validateRouteState(route).valid, true);

  const moved = {...route, tabId: 'agentic-decision', subview: null};
  assert.deepEqual(parseHashRoute(serializeRoute(moved, {tabIds: TAB_IDS}), {tabIds: TAB_IDS}), moved);
});

test('S1 paper-to-Agentic navigation preserves the exact run, decision, plan, and event IDs', () => {
  const route = routeFromDecisionNavigation({
    route: {symbol: 'SYNTH-KR-001', runId: 'run-synthetic-001', eventId: 'fill-point-b', planId: 'plan-point-b-preopen'},
    decisionId: 'decision-point-b',
  });
  assert.deepEqual(route, {
    symbol: 'SYNTH-KR-001', runId: 'run-synthetic-001', eventId: 'fill-point-b',
    planId: 'plan-point-b-preopen', decisionId: 'decision-point-b', tabId: 'agentic-decision', subview: null,
  });
  assert.deepEqual(parseHashRoute(serializeRoute(route, {tabIds: TAB_IDS}), {tabIds: TAB_IDS}), {
    ...route, policyVersion: null, sessionDate: null, timeframe: null, mode: null,
  });
});

test('S1 same-tab route updates keep the mounted screen while external routes remount it', () => {
  assert.equal(shouldMountRouteForHashChange('paper-policy', 'paper-policy', {appInitiated: true}), false);
  assert.equal(shouldMountRouteForHashChange('paper-policy', 'agentic-decision', {appInitiated: true}), true);
  assert.equal(shouldMountRouteForHashChange('paper-policy', 'paper-policy'), true);
});

test('S1 stale mount cleanup cannot destroy a newer active screen handle', () => {
  const handles = createCurrentHandleManager();
  let oldDestroyed = 0;
  let currentDestroyed = 0;
  const oldHandle = {destroy() { oldDestroyed += 1; }};
  const currentHandle = {destroy() { currentDestroyed += 1; }};
  handles.set(oldHandle);
  handles.set(currentHandle);

  assert.equal(oldDestroyed, 1);
  assert.equal(handles.clearIfCurrent(oldHandle), false);
  assert.equal(handles.current, currentHandle);
  assert.equal(currentDestroyed, 0);
  assert.equal(handles.clearIfCurrent(currentHandle), true);
  assert.equal(currentDestroyed, 1);
  assert.equal(handles.current, null);
});

test('S1 contract failure is rendered for the currently navigated tab after manifest failure', () => {
  const rendered = [];
  const screen = {tabId: null};
  const applied = showManifestFailureForRoute({tabId: 'market-intelligence'}, {
    manifestReady: false,
    manifestFailed: true,
    screenMountRoot(tabId) { screen.tabId = tabId; return screen; },
    setMountMessage(root, message, state) { rendered.push({root, message, state}); },
  });

  assert.equal(applied, true);
  assert.equal(screen.tabId, 'market-intelligence');
  assert.deepEqual(rendered, [{root: screen, message: '계약 API 연결 실패 · unavailable', state: 'error'}]);
});

test('S1 drops ambiguous or invalid route fields without inventing values', () => {
  const route = parseHashRoute('#/paper-policy?symbol=A&symbol=B&sessionDate=2026-02-30&timeframe=5m&subview=orders', {
    legacyHashAliases: LEGACY_HASH_ROUTES, tabIds: TAB_IDS,
  });
  assert.equal(route.tabId, 'paper-policy');
  assert.equal(route.symbol, null);
  assert.equal(route.sessionDate, null);
  assert.equal(route.timeframe, null);
  assert.equal(route.subview, null);
  assert.equal(parseHashRoute('#/unknown-screen', {tabIds: TAB_IDS}).tabId, 'live-status');
  assert.equal(parseHashRoute('#editor?subview=unknown', {
    legacyHashAliases: LEGACY_HASH_ROUTES, tabIds: TAB_IDS,
  }).subview, null);
});

test('S1 labels observed, restored, synthetic and missing evidence as distinct states', () => {
  const labels = Object.keys(EVIDENCE_STATE_LABELS).map(evidenceStateLabel);
  assert.equal(new Set(labels).size, labels.length);
  assert.equal(evidenceStateLabel('observed'), '관측 · observed');
  assert.equal(evidenceStateLabel('restored'), '복원 · restored');
  assert.equal(evidenceStateLabel('synthetic'), '합성 · synthetic');
  assert.equal(evidenceStateLabel('missing'), '누락 · missing');
});

test('rapid fixture picker changes ignore an older response that arrives last', async () => {
  const oldGlobals = new Map(['document', 'window', 'fetch'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const nodes = new Map(['#fixture-title', '#fixture-expected', '#fixture-json'].map(selector => [selector, {textContent: ''}]));
  const pressed = new Map();
  const buttons = ['F01', 'F02'].map(id => ({
    dataset: {fixtureId: id},
    setAttribute(name, value) { if (name === 'aria-pressed') pressed.set(id, value); },
  }));
  const pending = new Map();
  Object.defineProperty(globalThis, 'document', {configurable: true, writable: true, value: {
    querySelector: selector => nodes.get(selector) ?? null,
    querySelectorAll: selector => selector === '[data-fixture-id]' ? buttons : [],
  }});
  Object.defineProperty(globalThis, 'window', {configurable: true, writable: true, value: {
    location: {href: 'http://127.0.0.1:58080/', origin: 'http://127.0.0.1:58080'},
  }});
  Object.defineProperty(globalThis, 'fetch', {configurable: true, writable: true, value: url => new Promise(resolve => {
    pending.set(new URL(url).pathname.split('/').at(-1), resolve);
  })});
  const response = id => ({
    ok: true,
    async json() {
      return {
        contractVersion: 'prism-gui-v1', resource: 'fixture',
        data: {vector: {id, expected: `expected ${id}`}, caseData: {id}},
        meta: {sourceState: 'synthetic', readOnly: true, asOf: null},
      };
    },
  });

  try {
    const olderRequest = showFixture('F01');
    const newerRequest = showFixture('F02');
    pending.get('F02')(response('F02'));
    await newerRequest;
    pending.get('F01')(response('F01'));
    await olderRequest;

    assert.equal(nodes.get('#fixture-title').textContent, 'F02 · 합성 fixture');
    assert.equal(nodes.get('#fixture-expected').textContent, 'expected F02');
    assert.deepEqual(JSON.parse(nodes.get('#fixture-json').textContent), {id: 'F02'});
    assert.equal(pressed.get('F01'), 'false');
    assert.equal(pressed.get('F02'), 'true');
  } finally {
    for (const [key, descriptor] of oldGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test('S1 user entrypoint renders exactly five top-level labels and a responsive, keyboard-ready shell', async () => {
  const response = await fetch(baseUrl);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /<html lang="ko">/);
  assert.match(html, /name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/);
  assert.match(html, /모두 테스트용/);
  assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);

  const nav = /<nav id="primary-navigation"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? '';
  const entries = [...nav.matchAll(/<a\b[^>]*data-tab-id="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)];
  assert.deepEqual(entries.map(([, id]) => id), TAB_IDS);
  assert.deepEqual(entries.map(([, , label]) => label.replace(/<[^>]*>/g, '').trim()), [
    '실전투자현황', '실전투자 정책', '모의투자 정책', 'Market Intelligence', 'Agentic Decision',
  ]);
  assert.match(html, /기존 화면 주소 호환표/);
  const compatibilityStart = html.indexOf('<div class="compatibility-table"');
  const compatibilityEnd = html.indexOf('</details>', compatibilityStart);
  const compatibility = compatibilityStart >= 0 && compatibilityEnd > compatibilityStart
    ? html.slice(compatibilityStart, compatibilityEnd) : '';
  const compatibilityRows = [...compatibility.matchAll(/<div role="row">([\s\S]*?)<\/div>/g)].slice(1);
  const displayedAliases = compatibilityRows.map(([, row]) =>
    [...row.matchAll(/<(?:code|span)>([\s\S]*?)<\/(?:code|span)>/g)].map(([, value]) => value.trim()));
  assert.deepEqual(displayedAliases, [
    ['#dashboard', '실전투자현황', '—'], ['#applied', '실전투자 정책', '—'],
    ['#editor', '모의투자 정책', '정책'], ['#simulation', '모의투자 정책', '실행·복기'],
    ['#results', '모의투자 정책', '실행·복기'], ['#paper-trading', '모의투자 정책', '실행·복기'],
    ['#research', '모의투자 정책', '연구 기록'], ['#market-intelligence', 'Market Intelligence', '—'],
    ['#agentic-decision', 'Agentic Decision', '—'],
  ]);
  assert.equal(displayedAliases.length, Object.keys(LEGACY_HASH_ROUTES).length);
  const tabIdByLabel = Object.fromEntries(entries.map(([, id, label]) => [label.replace(/<[^>]*>/g, '').trim(), id]));
  const subviewByLabel = {'—': null, '정책': 'policy', '실행·복기': 'runs', '연구 기록': 'research'};
  const displayedRouteByHash = Object.fromEntries(displayedAliases.map(([hash, label, subview]) => [hash.slice(1), {
    tabId: tabIdByLabel[label], subview: subviewByLabel[subview],
  }]));
  assert.deepEqual(displayedRouteByHash, LEGACY_HASH_ROUTES);
  for (const id of TAB_IDS) assert.match(html, new RegExp(`data-screen="${id}"`));
  for (const mount of ['data-s6-mount', 'data-s8-mount', 'data-s5-mount', 'data-s9-mount', 'data-s7-mount']) {
    assert.match(html, new RegExp(mount));
  }

  const [appResponse, paperResponse, agenticResponse, cssResponse] = await Promise.all([
    fetch(new URL('/app.mjs', baseUrl)),
    fetch(new URL('/screens/paper-policy/index.mjs', baseUrl)),
    fetch(new URL('/screens/agentic-decision/index.mjs', baseUrl)),
    fetch(new URL('/styles.css', baseUrl)),
  ]);
  const [app, paper, agentic, css] = await Promise.all([
    appResponse.text(), paperResponse.text(), agenticResponse.text(), cssResponse.text(),
  ]);
  for (const response of [appResponse, paperResponse, agenticResponse, cssResponse]) assert.equal(response.status, 200);
  for (const mount of ['mountLiveStatus', 'mountLivePolicy', 'mountPaperPolicy', 'mountMarketIntelligence', 'mountAgenticDecision']) {
    assert.match(app, new RegExp(mount));
  }
  assert.match(paper, /eventId/);
  assert.match(paper, /기록된 판단 이유 없음 · missing/);
  assert.match(agentic, /62-SESSION COVERAGE/);
  assert.match(agentic, /미검증/);
  assert.doesNotMatch(html, /<(?:script|link)[^>]+https?:\/\//i);
  assert.doesNotMatch(app, /fetch\(\s*['"]https?:\/\//i);
  assert.match(css, /:focus-visible/);
  assert.match(css, /@media \(max-width: 760px\)/);
  assert.match(css, /position: fixed;/);
  assert.match(css, /env\(safe-area-inset-bottom\)/);
});

test('S1 fixture review keeps same-time fills and each source reason separately selectable', async () => {
  const manifestResponse = await fetch(new URL('/api/gui/v1/manifest', baseUrl));
  const manifest = await manifestResponse.json();
  assert.equal(manifestResponse.status, 200);
  assert.equal(manifest.meta.sourceState, 'synthetic');
  assert.deepEqual(manifest.data.screens.map(screen => screen.id), TAB_IDS);
  assert.deepEqual(manifest.data.legacyHashAliases, LEGACY_HASH_ROUTES);

  const [f02Response, f03Response, f04Response, f08Response, f09Response] = await Promise.all(
    ['F02', 'F03', 'F04', 'F08', 'F09'].map(id => fetch(new URL(`/api/gui/v1/fixtures/${id}`, baseUrl))),
  );
  const [f02, f03, f04, f08, f09] = await Promise.all([
    f02Response.json(), f03Response.json(), f04Response.json(), f08Response.json(), f09Response.json(),
  ]);
  assert.deepEqual([f02Response.status, f03Response.status, f04Response.status, f08Response.status, f09Response.status], [200, 200, 200, 200, 200]);
  assert.equal(f02.meta.sourceState, 'synthetic');
  assert.equal(new Set(f02.data.caseData.events.map(event => event.eventId)).size, 3);
  assert.notEqual(f03.data.caseData.events[0].orderId, f03.data.caseData.events[1].orderId);
  assert.deepEqual(f04.data.caseData.events.map(event => event.reason.text), [
    '합성 체결 사유 A', '합성 체결 사유 B', '합성 체결 사유 C',
  ]);
  assert.deepEqual(f04.data.caseData.events.map(event => event.reason.sourceRecordId), [
    'fixture:fill-a1', 'fixture:fill-a2', 'fixture:fill-b1',
  ]);
  assert.equal(f08.data.caseData.events[0].barRef, null);
  assert.deepEqual(f09.data.caseData.bars.map(bar => [bar.volume, bar.volumeState]), [['0', 'known'], [null, 'missing']]);
});

test('S1 staging remains read-only and has no order route', async () => {
  const write = await fetch(new URL('/api/gui/v1/runs/run-synthetic-001', baseUrl), {method: 'POST', body: '{}'});
  const orders = await fetch(new URL('/api/gui/v1/orders', baseUrl));
  assert.equal(write.status, 405);
  assert.equal(write.headers.get('allow'), 'GET');
  assert.equal(orders.status, 404);
});

test('S1 checked-in shell assets keep fixture copy and responsive styles in the assigned scope', async () => {
  const [html, css] = await Promise.all([readFile(rootPath, 'utf8'), readFile(cssPath, 'utf8')]);
  assert.match(html, /실전투자현황/);
  assert.match(html, /합성 수락 자료/);
  assert.match(css, /@media \(max-width: 420px\)/);
  assert.match(css, /prefers-reduced-motion/);
});
