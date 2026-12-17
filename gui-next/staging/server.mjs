import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import vectors from '../tests/fixtures/acceptance-v1.json' with {type: 'json'};
import {FIXTURE_CASES, V1_FIXTURE, findBar, findEvent, fixtureRun} from '../tests/fixtures/synthetic-review.mjs';
import {normalizeMarketIntelligence} from '../adapters/market-intelligence.mjs';
import {LIVE_STATUS_SYNTHETIC_QUOTE, createLiveStatusCandleSeries} from '../screens/live-status/fixtures.mjs';
import {S9_SYNTHETIC_FIXTURE} from '../screens/market-intelligence/fixtures.mjs';
import {SYNTHETIC_QUOTE_LIMITS} from '../quotes/mock-limits.fixture.mjs';
import {MockQuoteService} from '../quotes/service.mjs';
import {SyntheticQuoteProvider} from '../quotes/synthetic-provider.mjs';
import {LEGACY_HASH_ROUTES, envelope, errorEnvelope, isExplicitInstant, validateAgentDecision, validateAgenticCoverage,
  validateApiEnvelope, validateBoundedRange, validateCandleSeries, validateCloseSeries,
  validateMarketIntelligence, validateOrderPlan, validateQuoteSnapshot, validateTradeEvents,
  validateWatchlist} from '../contracts/contract.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const importMapText = '{"imports":{"lightweight-charts":"/vendor/lightweight-charts-5.4.0.standalone.production.mjs"}}';
const importMapHash = createHash('sha256').update(importMapText).digest('base64');
const staticFiles = new Map([
  ['/', ['staging/index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['staging/index.html', 'text/html; charset=utf-8']],
  ['/app.mjs', ['staging/app.mjs', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['staging/styles.css', 'text/css; charset=utf-8']],
  ['/chart/index.mjs', ['chart/index.mjs', 'text/javascript; charset=utf-8']],
  ['/chart/data.mjs', ['chart/data.mjs', 'text/javascript; charset=utf-8']],
  ['/chart/trades.mjs', ['chart/trades.mjs', 'text/javascript; charset=utf-8']],
  ['/contracts/contract.mjs', ['contracts/contract.mjs', 'text/javascript; charset=utf-8']],
  ['/screens/live-status/index.mjs', ['screens/live-status/index.mjs', 'text/javascript; charset=utf-8']],
  ['/screens/live-status/timeframe.mjs', ['screens/live-status/timeframe.mjs', 'text/javascript; charset=utf-8']],
  ['/screens/live-status/live-status.css', ['screens/live-status/live-status.css', 'text/css; charset=utf-8']],
  ['/screens/live-policy/index.mjs', ['screens/live-policy/index.mjs', 'text/javascript; charset=utf-8']],
  ['/screens/live-policy/fixtures.mjs', ['screens/live-policy/fixtures.mjs', 'text/javascript; charset=utf-8']],
  ['/screens/live-policy/styles.css', ['screens/live-policy/styles.css', 'text/css; charset=utf-8']],
  ['/screens/paper-policy/index.mjs', ['screens/paper-policy/index.mjs', 'text/javascript; charset=utf-8']],
  ['/screens/paper-policy/styles.css', ['screens/paper-policy/styles.css', 'text/css; charset=utf-8']],
  ['/screens/market-intelligence/index.mjs', ['screens/market-intelligence/index.mjs', 'text/javascript; charset=utf-8']],
  ['/screens/market-intelligence/styles.css', ['screens/market-intelligence/styles.css', 'text/css; charset=utf-8']],
  ['/screens/agentic-decision/index.mjs', ['screens/agentic-decision/index.mjs', 'text/javascript; charset=utf-8']],
  ['/screens/agentic-decision/styles.css', ['screens/agentic-decision/styles.css', 'text/css; charset=utf-8']],
  ['/vendor/lightweight-charts-5.4.0.standalone.production.mjs', [
    'node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.mjs', 'text/javascript; charset=utf-8',
  ]],
  ['/third-party/lightweight-charts-LICENSE.txt', ['node_modules/lightweight-charts/LICENSE', 'text/plain; charset=utf-8']],
  ['/third-party/NOTICES.txt', ['staging/THIRD_PARTY_NOTICES.txt', 'text/plain; charset=utf-8']],
]);
const runId = 'run-synthetic-001';
const replayId = 'result-synthetic-unverified';
const createdAt = '2026-12-14T09:20:00+09:00';
const quoteService = new MockQuoteService({
  provider: new SyntheticQuoteProvider({quote: LIVE_STATUS_SYNTHETIC_QUOTE, feedEvents: []}),
  limits: SYNTHETIC_QUOTE_LIMITS,
});

class RequestFailure extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function parsePort(argv) {
  const argument = argv.find(value => value.startsWith('--port='));
  const raw = argument?.slice('--port='.length) ?? '8283';
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Port must be an integer between 0 and 65535.');
  if (argv.some(value => !value.startsWith('--port='))) throw new Error('Only --port=<number> is supported.');
  return port;
}

function securityHeaders(contentType) {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'self'; script-src 'self' 'sha256-${importMapHash}'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}

function sendJson(response, body, status = 200) {
  response.writeHead(status, securityHeaders('application/json; charset=utf-8'));
  response.end(JSON.stringify(body));
}

function rejectQuery(url, allowed, required = []) {
  const params = {};
  for (const [key, value] of url.searchParams.entries()) {
    if (!allowed.includes(key)) throw new RequestFailure('QUERY_KEY_NOT_ALLOWLISTED', 'Query key is not allowlisted.');
    if (Object.hasOwn(params, key)) throw new RequestFailure('DUPLICATE_QUERY_VALUE', 'Repeated query keys are not accepted.');
    params[key] = value;
  }
  for (const key of required) if (!params[key]) throw new RequestFailure('QUERY_VALUE_REQUIRED', `Query value ${key} is required.`);
  return params;
}

function requireSymbol(symbol) {
  if (symbol !== V1_FIXTURE.symbol) throw new RequestFailure('FIXTURE_SYMBOL_NOT_FOUND', 'Only the bundled synthetic symbol is available.', 404);
}

function response(resource, data, state = 'synthetic', asOf = null, limit = null) {
  const body = envelope(resource, data, {sourceState: state, asOf, limit});
  const checked = validateApiEnvelope(body, resource);
  if (!checked.valid) throw new Error('Fixture response violates the v1 API contract.');
  return body;
}

function caseData(fixtureId) {
  const refs = FIXTURE_CASES[fixtureId];
  if (!refs) return null;
  const data = {...refs};
  if (Array.isArray(refs.events)) data.events = refs.events.map(findEvent);
  if (Array.isArray(refs.bars)) data.bars = refs.bars.map(findBar);
  if (typeof refs.plan === 'string') data.plan = V1_FIXTURE.orderPlans.find(plan => plan.planId === refs.plan) ?? null;
  if (typeof refs.fill === 'string') data.fill = findEvent(refs.fill);
  if (typeof refs.event === 'string') data.event = findEvent(refs.event);
  if (typeof refs.signal === 'string') data.signal = findEvent(refs.signal);
  if (typeof refs.decision === 'string') data.decision = V1_FIXTURE.decisions.find(item => item.decisionId === refs.decision) ?? null;
  if (typeof refs.evidence === 'string') data.evidence = V1_FIXTURE.evidence.find(item => item.evidenceId === refs.evidence) ?? null;
  if (typeof refs.orderId === 'string') data.order = V1_FIXTURE.orders.find(item => item.orderId === refs.orderId) ?? null;
  if (refs.quote) data.quoteValidation = validateQuoteSnapshot(refs.quote);
  if (refs.series) data.seriesValidation = validateCandleSeries(refs.series);
  if (refs.closeOnlySeries) data.closeOnlyValidation = validateCloseSeries(refs.closeOnlySeries);
  if (refs.coverage) data.coverageValidation = validateAgenticCoverage(refs.coverage);
  return data;
}

async function routeApi(url) {
  const path = url.pathname;
  if (path === '/api/gui/v1/manifest') {
    rejectQuery(url, []);
    return response('manifest', {
      status: 's10-integrated-staging', fixtureOnly: true,
      screens: [
        {id: 'live-status', status: 'synthetic-fixture-mounted'}, {id: 'live-policy', status: 'synthetic-fixture-mounted'},
        {id: 'paper-policy', status: 'synthetic-fixture-mounted'}, {id: 'market-intelligence', status: 'synthetic-fixture-mounted'},
        {id: 'agentic-decision', status: 'synthetic-fixture-mounted'},
      ],
      legacyHashAliases: LEGACY_HASH_ROUTES,
      routes: ['watchlist', 'candles', 'runs', 'agent-decisions', 'agent-order-plans', 'agent-evidence',
        'point-b-replays', 'market-intelligence', 'quotes', 'fixtures/live-status/quote',
        'fixtures/live-status/candles', 'fixtures/market-intelligence'],
    });
  }
  if (path === '/api/gui/v1/fixtures') {
    rejectQuery(url, []);
    return response('fixtures', vectors, 'synthetic');
  }
  if (path === '/api/gui/v1/fixtures/data') {
    rejectQuery(url, []);
    return response('fixture', V1_FIXTURE, 'synthetic', null);
  }
  if (path === '/api/gui/v1/fixtures/live-status/quote') {
    const query = rejectQuery(url, ['symbol'], ['symbol']);
    requireSymbol(query.symbol);
    const quote = await quoteService.getQuote(query.symbol);
    const checked = validateQuoteSnapshot(quote, query.symbol);
    if (!checked.valid) throw new Error('S6 synthetic quote violates the v1 contract.');
    return response('quotes', quote, 'synthetic', quote.exchangeAt, 1);
  }
  if (path === '/api/gui/v1/fixtures/live-status/candles') {
    const query = rejectQuery(url, ['symbol', 'venue', 'timeframe'], ['symbol', 'venue', 'timeframe']);
    requireSymbol(query.symbol);
    if (query.venue !== V1_FIXTURE.venue || !['1m', '1d', '1w'].includes(query.timeframe)) {
      throw new RequestFailure('FIXTURE_QUERY_NOT_FOUND', 'Only the bundled synthetic live-status series is available.', 404);
    }
    const series = createLiveStatusCandleSeries(query.symbol, query.timeframe);
    const checked = validateCandleSeries(series, {symbol: query.symbol, venue: query.venue, timeframe: query.timeframe});
    if (!checked.valid) throw new Error('S6 synthetic candles violate the v1 contract.');
    return response('candles', series, 'synthetic', createdAt, series.bars.length);
  }
  if (path === '/api/gui/v1/fixtures/market-intelligence') {
    const query = rejectQuery(url, ['symbol', 'asOf'], ['symbol']);
    const allowedSymbols = new Set([S9_SYNTHETIC_FIXTURE.record.symbol,
      ...(S9_SYNTHETIC_FIXTURE.record.report?.symbolImpacts ?? []).map(item => item.symbol)]);
    if (!allowedSymbols.has(query.symbol)) {
      throw new RequestFailure('FIXTURE_SYMBOL_NOT_FOUND', 'Only symbols named in the bundled synthetic market fixture are available.', 404);
    }
    if (query.asOf !== undefined && (!isExplicitInstant(query.asOf)
        || Date.parse(query.asOf) > Date.parse(S9_SYNTHETIC_FIXTURE.record.asOf))) {
      throw new RequestFailure('ASOF_INVALID', 'asOf must be an explicit time no later than the bundled synthetic record.');
    }
    const normalized = normalizeMarketIntelligence(S9_SYNTHETIC_FIXTURE.record, {
      symbol: query.symbol,
      evidenceState: 'synthetic',
    });
    if (!normalized.ok) throw new Error('S9 synthetic record failed S3 normalization.');
    const record = {...normalized.data, asOf: query.asOf ?? normalized.data.asOf};
    const checked = validateMarketIntelligence(record);
    if (!checked.valid) throw new Error('S9 normalized record violates the v1 contract.');
    return response('market-intelligence', record, 'synthetic', record.asOf, 1);
  }
  const fixturePath = /^\/api\/gui\/v1\/fixtures\/(F\d{2})$/.exec(path);
  if (fixturePath) {
    rejectQuery(url, []);
    const [vector] = vectors.vectors.filter(item => item.id === fixturePath[1]);
    const caseValue = caseData(fixturePath[1]);
    if (!vector || !caseValue) throw new RequestFailure('FIXTURE_NOT_FOUND', 'Synthetic acceptance vector was not found.', 404);
    return response('fixture', {vector, caseData: caseValue}, 'synthetic');
  }
  if (path === '/api/gui/v1/watchlist') {
    rejectQuery(url, []);
    const checked = validateWatchlist(V1_FIXTURE.watchlist);
    if (!checked.valid) throw new Error('Synthetic watchlist violates the v1 contract.');
    return response('watchlist', V1_FIXTURE.watchlist, 'synthetic');
  }
  if (path === '/api/gui/v1/candles') {
    const query = rejectQuery(url, ['symbol', 'venue', 'timeframe'], ['symbol', 'venue', 'timeframe']);
    requireSymbol(query.symbol);
    if (query.venue !== V1_FIXTURE.venue || query.timeframe !== '1m') throw new RequestFailure('FIXTURE_QUERY_NOT_FOUND', 'Only the bundled synthetic 1m series is available.', 404);
    const checked = validateCandleSeries(V1_FIXTURE.candleSeries, {symbol: query.symbol, venue: query.venue, timeframe: query.timeframe});
    if (!checked.valid) throw new Error('Synthetic candles violate the v1 contract.');
    return response('candles', V1_FIXTURE.candleSeries, 'synthetic', createdAt, V1_FIXTURE.candleSeries.bars.length);
  }
  if (path === '/api/gui/v1/runs') {
    const query = rejectQuery(url, ['symbol', 'from', 'to', 'limit', 'cursor'], ['symbol']);
    requireSymbol(query.symbol);
    const range = validateBoundedRange({from: query.from ?? null, to: query.to ?? query.from ?? null,
      limit: query.limit === undefined ? null : Number(query.limit)});
    if (!range.valid) throw new RequestFailure(range.errors[0].code, range.errors[0].message);
    return response('runs', {items: [{runId, symbol: V1_FIXTURE.symbol, venue: V1_FIXTURE.venue,
      policyVersion: 'policy-synthetic-v1', createdAt, state: 'synthetic', provenance: V1_FIXTURE.watchlist.provenance}], next: null}, 'synthetic', createdAt, 1);
  }
  if (path === `/api/gui/v1/runs/${runId}`) {
    rejectQuery(url, []);
    const run = fixtureRun();
    const checks = [validateTradeEvents(run.events, V1_FIXTURE.candleSeries, run.orderPlans),
      validateAgenticCoverage(run.coverage), ...run.decisions.map(validateAgentDecision),
      ...run.orderPlans.map(validateOrderPlan)];
    if (checks.some(check => !check.valid)) throw new Error('Synthetic run violates the v1 data contract.');
    return response('run', run, 'synthetic', createdAt, 1);
  }
  if (path === '/api/gui/v1/agent-decisions') {
    const query = rejectQuery(url, ['runId'], ['runId']);
    if (query.runId !== runId) throw new RequestFailure('RUN_NOT_FOUND', 'Synthetic run was not found.', 404);
    const checks = V1_FIXTURE.decisions.map(validateAgentDecision);
    if (checks.some(check => !check.valid)) throw new Error('Synthetic decisions violate the v1 contract.');
    return response('agent-decisions', V1_FIXTURE.decisions, 'synthetic', createdAt, V1_FIXTURE.decisions.length);
  }
  if (path === '/api/gui/v1/agent-order-plans') {
    const query = rejectQuery(url, ['runId'], ['runId']);
    if (query.runId !== runId) throw new RequestFailure('RUN_NOT_FOUND', 'Synthetic run was not found.', 404);
    const checks = V1_FIXTURE.orderPlans.map(validateOrderPlan);
    if (checks.some(check => !check.valid)) throw new Error('Synthetic order plans violate the v1 contract.');
    return response('agent-order-plans', V1_FIXTURE.orderPlans, 'synthetic', createdAt, V1_FIXTURE.orderPlans.length);
  }
  if (path === '/api/gui/v1/agent-evidence') {
    const query = rejectQuery(url, ['runId'], ['runId']);
    if (query.runId !== runId) throw new RequestFailure('RUN_NOT_FOUND', 'Synthetic run was not found.', 404);
    return response('agent-evidence', V1_FIXTURE.evidence, 'synthetic', createdAt, V1_FIXTURE.evidence.length);
  }
  if (path === `/api/gui/v1/point-b-replays/${replayId}`) {
    rejectQuery(url, []);
    const checked = validateAgenticCoverage({expectedSessions: V1_FIXTURE.pointBReplay.coverage.expected,
      verifiedObservedSessions: null, missingSessions: null, state: 'unverified', onReturnPct: V1_FIXTURE.pointBReplay.on.netPct,
      differencePctPoints: V1_FIXTURE.pointBReplay.differencePctPoints, evidenceRefs: []});
    if (!checked.valid) throw new Error('Synthetic Point B result violates the v1 coverage contract.');
    return response('point-b-replay', V1_FIXTURE.pointBReplay, 'unverified', null, 1);
  }
  if (path === '/api/gui/v1/market-intelligence') {
    const query = rejectQuery(url, ['symbol', 'asOf'], ['symbol']);
    requireSymbol(query.symbol);
    if (query.asOf !== undefined && !isExplicitInstant(query.asOf)) throw new RequestFailure('ASOF_INVALID', 'asOf must include an explicit time-zone offset.');
    const checked = validateMarketIntelligence(V1_FIXTURE.marketIntelligence);
    if (!checked.valid) throw new Error('Synthetic market-intelligence record violates the v1 contract.');
    return response('market-intelligence', V1_FIXTURE.marketIntelligence, 'missing', V1_FIXTURE.marketIntelligence.asOf);
  }
  if (path === '/api/gui/v1/quotes') {
    const query = rejectQuery(url, ['symbol'], ['symbol']);
    requireSymbol(query.symbol);
    const checked = validateQuoteSnapshot(V1_FIXTURE.quote, query.symbol);
    if (!checked.valid) throw new Error('Synthetic quote violates the v1 contract.');
    return response('quotes', V1_FIXTURE.quote, 'synthetic', V1_FIXTURE.quote.exchangeAt);
  }
  throw new RequestFailure('ROUTE_NOT_FOUND', 'S0 staging route was not found.', 404);
}

async function handle(request, response) {
  const host = request.headers.host ?? '';
  const remoteAddress = request.socket.remoteAddress ?? '';
  const isLoopbackAddress = remoteAddress === '127.0.0.1' || remoteAddress === '::1'
    || remoteAddress === '::ffff:127.0.0.1';
  const origin = request.headers.origin;
  const isSameOrigin = origin === undefined || origin === `http://${host}`;
  if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host) || !isLoopbackAddress || !isSameOrigin) {
    sendJson(response, errorEnvelope('LOOPBACK_ONLY', 'This fixture stage is available only on loopback.'), 403);
    return;
  }
  if (request.method !== 'GET') {
    response.writeHead(405, {...securityHeaders('application/json; charset=utf-8'), Allow: 'GET'});
    response.end(JSON.stringify(errorEnvelope('METHOD_NOT_ALLOWED', 'Only GET is available in S0 staging.')));
    return;
  }
  let url;
  try {
    url = new URL(request.url ?? '/', 'http://127.0.0.1');
  } catch {
    sendJson(response, errorEnvelope('INVALID_URL', 'Request URL is invalid.'), 400);
    return;
  }
  if (url.pathname === '/favicon.ico') {
    response.writeHead(204, securityHeaders('image/x-icon'));
    response.end();
    return;
  }
  const staticFile = staticFiles.get(url.pathname);
  if (staticFile) {
    if (url.search) {
      sendJson(response, errorEnvelope('QUERY_NOT_ALLOWED', 'Static routes do not accept query parameters.'), 400);
      return;
    }
    try {
      const body = await readFile(join(root, staticFile[0]));
      response.writeHead(200, securityHeaders(staticFile[1]));
      response.end(body);
    } catch {
      sendJson(response, errorEnvelope('STAGING_ASSET_UNAVAILABLE', 'Staging asset is unavailable.'), 500);
    }
    return;
  }
  try {
    sendJson(response, await routeApi(url));
  } catch (error) {
    if (error instanceof RequestFailure) {
      sendJson(response, errorEnvelope(error.code, error.message), error.status);
      return;
    }
    console.error('S0 fixture request failed:', error instanceof Error ? error.message : 'unknown');
    sendJson(response, errorEnvelope('FIXTURE_VALIDATION_FAILED', 'Synthetic fixture failed contract validation.'), 500);
  }
}

export function startStaging({port = 8283} = {}) {
  const server = createServer((request, response) => { void handle(request, response); });
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    console.log(`PRISM_GUI_STAGING_URL=http://127.0.0.1:${address.port}`);
  });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startStaging({port: parsePort(process.argv.slice(2))});
}
