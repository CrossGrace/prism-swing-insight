import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import https from 'node:https';
import {mkdtempSync, readdirSync, rmSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {AGENT_VERSION} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {API_USAGE_SOURCES_BY_PROVIDER} from '../api-usage/contract.mjs';
import {createApiUsageLedger, getApiUsageDatabasePath} from '../api-usage/ledger.mjs';
import {shutdownApiUsageWriter, flushApiUsageWrites} from '../api-usage/recorder.mjs';
import {closePrismLocalStores, createPrismLocalStore} from '../tools/prism_local_store.mjs';
import {ARCHIVE, MACRO, REPORTS} from '../tools/local_market_intelligence_store.mjs';
import {DECISIONS} from '../tools/agent_daily_decisions.mjs';
import {marketIntelligenceContext} from '../tools/market_intelligence_context.mjs';
import {checkProviderAuth} from '../tools/check_swing_v3_provider_auth.mjs';
import agentDecisions from '../server/handlers/agent-decisions.mjs';
import agentMarketJournal from '../server/handlers/agent-market-journal.mjs';
import agentOrderPlans from '../server/handlers/agent-order-plans.mjs';
import agentOrderPlanJournal from '../server/handlers/agent-order-plan-journal.mjs';

const origin = 'https://dashboard.test';
const ticker = '010060';
const observedDay = '2026-12-07';
const marketJournalDay = '2026-12-04';
const orderJournalDay = '2026-12-02';
const orderSingleDay = '2026-12-03';
const a1Opinion = {action: 'ALLOW', market: 'fixture', sector: 'fixture', company: 'fixture',
  rationale: 'fixture', evidence_ids: ['macro:X']};
const l4Opinion = {action: 'ALLOW', rationale: 'fixture', evidence_ids: ['macro:X'],
  entryFactor: 1, spacingFactor: 1, weights: [...POINT_A.policy.weights], targetFactors: [1, 1, 1]};
const providerReply = opinion => Response.json({status: 'completed',
  output: [{content: [{type: 'output_text', text: JSON.stringify(opinion)}]}]});

async function isolatedRuntime(run) {
  const root = mkdtempSync(path.join(tmpdir(), 'api-usage-handlers-'));
  const previousRoot = process.env.PRISM_STORAGE_ROOT;
  process.env.PRISM_STORAGE_ROOT = root;
  try { return await run({root, store: createPrismLocalStore({root})}); }
  finally {
    await shutdownApiUsageWriter();
    closePrismLocalStores();
    if (previousRoot === undefined) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = previousRoot;
    rmSync(root, {recursive: true, force: true});
  }
}

async function put(store, table, row, conflict) {
  await store(table, conflict ? {on_conflict: conflict} : {}, {
    method: 'POST', body: JSON.stringify(row), prefer: 'return=representation',
  });
}

async function seedSession(store, day) {
  const availableAt = new Date(Date.parse(day + 'T08:35:00+09:00')).toISOString();
  await put(store, ARCHIVE, {ticker, report_date: day, observations: []});
  await put(store, MACRO, {ticker, report_date: day, phase: 'preopen', stage: 'fixture',
    captured_at: availableAt, available_at: availableAt,
    indicators: [{id: 'X', observedAt: availableAt, availableAt, value: 1, status: 'current',
      label: 'fixture', unit: '%', observationDate: day, source: 'fixture'}]});
  await put(store, REPORTS, {ticker, report_date: day, phase: 'preopen', collected_at: availableAt,
    sections: [{id: 'company', summary: 'fixture', sources: []}]});
}

function a1Row(day) {
  const asOf = day + 'T08:59:59.999+09:00';
  return {ticker, target_date: day, version: AGENT_VERSION, mode: 'retrospective',
    model: 'gpt-6-luna', effort: 'max', as_of: asOf, sent_at: asOf,
    completed_at: day + 'T16:00:00+09:00', request_sha256: 'a'.repeat(64),
    response_sha256: 'b'.repeat(64), opinion: a1Opinion,
    evidence: [{id: 'macro:X', availableAt: day + 'T08:35:00+09:00', reconstructed: true}], usage: null};
}

async function seedAgentInputs(store) {
  for (const day of [observedDay, marketJournalDay, orderJournalDay, orderSingleDay]) {
    await seedSession(store, day);
  }
  await put(store, DECISIONS, a1Row(orderJournalDay));
  await put(store, DECISIONS, a1Row(orderSingleDay));
}

const get = url => new Request(url);
const post = (url, body) => new Request(url, {method: 'POST',
  headers: {'origin': origin, 'content-type': 'application/json'}, body});

async function waitForJob(handler, store, url, context) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await handler(get(url), context);
    const job = await response.json();
    assert.equal(response.status, 200);
    if (['completed', 'partial', 'failed', 'interrupted'].includes(job.status)) return job;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('API usage handler job did not finish.');
}

async function runHandlerJob(handler, request, jobUrl, context, store) {
  const response = await handler(request, context);
  const accepted = await response.json();
  assert.equal(response.status, 202, JSON.stringify(accepted));
  const job = await waitForJob(handler, store, jobUrl(accepted.jobId), context);
  assert.equal(job.status, 'completed', JSON.stringify(job));
  return job;
}

function mockHttpsProviderResponses() {
  const originalRequest = https.request;
  const calls = [];
  let fencedDispatches = 0;
  https.request = (input, _options, onResponse) => {
    const request = new EventEmitter();
    request.end = body => {
      const payload = JSON.parse(body.toString());
      const name = payload.text?.format?.name;
      calls.push(name);
      const gapDirectory = path.join(process.env.PRISM_STORAGE_ROOT, '4_local_database', 'api_usage_gaps');
      const intents = readdirSync(gapDirectory).filter(entry => entry.endsWith('.intent'));
      if (intents.some(entry => entry.startsWith('openai__'))) fencedDispatches++;
      const answer = name === 'prism_agent_a1' ? a1Opinion : l4Opinion;
      const responseBody = JSON.stringify({status: 'completed',
        output: [{content: [{type: 'output_text', text: JSON.stringify(answer)}]}]});
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = {};
      queueMicrotask(() => {
        onResponse(response);
        response.emit('data', Buffer.from(responseBody));
        response.emit('end');
      });
    };
    request.destroy = error => request.emit('error', error);
    return request;
  };
  return {calls, get fencedDispatches() { return fencedDispatches; }, restore: () => { https.request = originalRequest; }};
}

async function readAttempts(root) {
  await flushApiUsageWrites();
  const ledger = createApiUsageLedger({databasePath: getApiUsageDatabasePath(root)});
  try {
    return ledger.readWindow({from: '2000-01-01T00:00:00.000Z', through: '2100-01-01T00:00:00.000Z'}).attempts;
  } finally { ledger.close(); }
}

function contexts(store) {
  const observed = {store, key: 'fixture-key', clock: () => Date.parse(observedDay + 'T08:40:00+09:00')};
  const retro = {store, key: 'fixture-key', clock: () => Date.parse('2026-12-07T16:00:00+09:00')};
  const orderSingle = {store, key: 'fixture-key', clock: () => Date.parse('2026-12-07T16:00:00+09:00')};
  const orderJournal = {store, key: 'fixture-key', clock: () => Date.parse('2026-12-07T16:00:00+09:00')};
  return {observed, retro, orderSingle, orderJournal};
}

async function exerciseAllHandlers(store, contextsByHandler) {
  await runHandlerJob(agentDecisions,
    post(origin + '/api/agent-decisions?ticker=' + ticker + '&date=' + observedDay + '&mode=observed'),
    id => origin + '/api/agent-decisions?jobId=' + encodeURIComponent(id), contextsByHandler.observed, store);
  await runHandlerJob(agentMarketJournal,
    post(origin + '/api/agent-market-journal', JSON.stringify({ticker, start: marketJournalDay, end: marketJournalDay})),
    id => origin + '/api/agent-market-journal?jobId=' + encodeURIComponent(id), contextsByHandler.retro, store);
  await runHandlerJob(agentOrderPlans,
    post(origin + '/api/agent-order-plans', JSON.stringify({ticker, date: orderSingleDay,
      mode: 'retrospective', policy: POINT_A.policy})),
    id => origin + '/api/agent-order-plans?jobId=' + encodeURIComponent(id), contextsByHandler.orderSingle, store);
  await runHandlerJob(agentOrderPlanJournal,
    post(origin + '/api/agent-order-plan-journal', JSON.stringify({ticker, dates: [orderJournalDay],
      policy: POINT_A.policy})),
    id => origin + '/api/agent-order-plan-journal?jobId=' + encodeURIComponent(id), contextsByHandler.orderJournal, store);
}

test('all four agent handler entrypoints account for the production default transport', async () => isolatedRuntime(async ({root, store}) => {
  const httpsMock = mockHttpsProviderResponses();
  const originalFetch = globalThis.fetch;
  let fallbackFetchCalls = 0;
  globalThis.fetch = async () => {
    fallbackFetchCalls++;
    throw new Error('Unexpected untracked fetch fallback.');
  };
  try {
    await seedAgentInputs(store);
    const observedContext = await marketIntelligenceContext(store, ticker,
      Date.parse(observedDay + 'T08:40:00+09:00'));
    assert.ok(observedContext.today && observedContext.company, JSON.stringify(observedContext));
    await exerciseAllHandlers(store, contexts(store));
    const attempts = await readAttempts(root);
    assert.equal(httpsMock.calls.length, 4);
    assert.equal(httpsMock.fencedDispatches, 4);
    assert.equal(fallbackFetchCalls, 0);
    assert.deepEqual(httpsMock.calls.sort(), ['prism_agent_a1', 'prism_agent_a1',
      'prism_agent_order_plan', 'prism_agent_order_plan']);
    assert.equal(attempts.length, 4);
    assert.ok(attempts.every(attempt => attempt.outcome === 'success' && attempt.provider === 'openai'));
    assert.deepEqual(attempts.map(attempt => attempt.source).sort(), [
      'agent_daily_decisions', 'agent_daily_decisions', 'agent_order_plans', 'agent_order_plans',
    ]);
    assert.ok(API_USAGE_SOURCES_BY_PROVIDER.openai.includes('agent_daily_decisions'));
    assert.ok(API_USAGE_SOURCES_BY_PROVIDER.openai.includes('agent_order_plans'));
  } finally {
    globalThis.fetch = originalFetch;
    httpsMock.restore();
  }
}));

test('all four agent handler entrypoints exclude injected synthetic transports', async () => isolatedRuntime(async ({root, store}) => {
  const originalRequest = https.request;
  const originalFetch = globalThis.fetch;
  let unexpectedNetworkCalls = 0;
  https.request = () => { unexpectedNetworkCalls++; throw new Error('Unexpected provider HTTP dispatch.'); };
  globalThis.fetch = async () => { unexpectedNetworkCalls++; throw new Error('Unexpected global fetch.'); };
  let fakeCalls = 0;
  const fakeFetcher = async (_url, options) => {
    fakeCalls++;
    const name = JSON.parse(options.body).text?.format?.name;
    return providerReply(name === 'prism_agent_a1' ? a1Opinion : l4Opinion);
  };
  const byHandler = contexts(store);
  for (const context of Object.values(byHandler)) context.fetcher = fakeFetcher;
  try {
    await seedAgentInputs(store);
    await exerciseAllHandlers(store, byHandler);
    assert.equal(fakeCalls, 4);
    assert.equal(unexpectedNetworkCalls, 0);
    assert.deepEqual(await readAttempts(root), []);
  } finally {
    https.request = originalRequest;
    globalThis.fetch = originalFetch;
  }
}));

test('Perplexity authentication diagnostic bypasses usage recording for both checks', async () => isolatedRuntime(async ({root}) => {
  const httpsMock = mockHttpsProviderResponses();
  const originalFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (input, options) => {
    fetchCalls.push({url: new URL(input).href, method: options.method});
    return new Response(JSON.stringify(new URL(input).pathname === '/search' ? {results: []} : {output: []}),
      {status: 200, headers: {'content-type': 'application/json'}});
  };
  try {
    const status = await checkProviderAuth({key: 'fixture-key',
      now: Date.parse('2026-12-14T12:00:00.000Z'), lunaCheck: async () => 'OK'});
    assert.deepEqual(status, {perplexity: 'NO_EVIDENCE', timeMachine: 'NO_EVIDENCE', luna: 'OK'});
    assert.deepEqual(fetchCalls.map(call => new URL(call.url).pathname).sort(), ['/search', '/v1/agent']);
    assert.equal(httpsMock.calls.length, 0);
    assert.deepEqual(await readAttempts(root), []);
  } finally {
    globalThis.fetch = originalFetch;
    httpsMock.restore();
  }
}));
