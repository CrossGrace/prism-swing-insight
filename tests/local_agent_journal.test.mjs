import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {performance} from 'node:perf_hooks';
import {test} from 'node:test';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {AGENT_VERSION, LEGACY_AGENT_VERSION} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {createPrismLocalStore} from '../tools/prism_local_store.mjs';
import {ARCHIVE, MACRO, REPORTS} from '../tools/market_intelligence_tables.mjs';
import {DECISIONS, JOURNAL_JOBS, readAgentDecisions} from '../tools/agent_daily_decisions.mjs';
import {orderPlanVersion, readOrderPlans} from '../tools/agent_order_plans.mjs';
import {capturePreopen} from '../tools/point_b_agentic.mjs';
import agentDecisions from '../server/handlers/agent-decisions.mjs';
import agentMarketJournal from '../server/handlers/agent-market-journal.mjs';
import agentOrderPlans from '../server/handlers/agent-order-plans.mjs';
import agentOrderPlanJournal from '../server/handlers/agent-order-plan-journal.mjs';

const ticker = '010060';
const date = '2026-12-07';
const secondDate = '2026-12-08';
const origin = 'https://dashboard.test';
const a1Opinion = {action: 'ALLOW', market: 'fixture', sector: 'fixture', company: 'fixture',
  rationale: 'fixture', evidence_ids: ['macro:X']};
const l4Opinion = {action: 'ALLOW', rationale: 'fixture', evidence_ids: ['macro:X'],
  entryFactor: 1, spacingFactor: 1, weights: [...POINT_A.policy.weights], targetFactors: [1, 1, 1]};

async function isolatedStore(t) {
  const root = await mkdtemp(join(tmpdir(), 'prism-s3-journal-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return createPrismLocalStore({root});
}

async function put(store, table, row, conflict) {
  const [saved] = await store(table, conflict ? {on_conflict: conflict} : {}, {
    method: 'POST', body: JSON.stringify(row), prefer: 'return=representation',
  });
  return saved;
}

const preopenTime = day => day + 'T08:35:00+09:00';

async function seedSession(store, day) {
  const availableAt = new Date(Date.parse(preopenTime(day))).toISOString();
  await put(store, ARCHIVE, {ticker, report_date: day, observations: []});
  await put(store, MACRO, {ticker, report_date: day, phase: 'preopen', stage: 'fixture',
    captured_at: availableAt, available_at: availableAt,
    indicators: [{id: 'X', observedAt: availableAt, availableAt, value: 1, status: 'current',
      label: 'fixture', unit: '%', observationDate: day, source: 'fixture'}]});
  await put(store, REPORTS, {ticker, report_date: day, phase: 'preopen', collected_at: availableAt,
    sections: [{id: 'company', summary: 'fixture', sources: []}]});
}

function a1Row(day, mode, version = AGENT_VERSION, overrides = {}) {
  const observed = mode === 'observed';
  const asOf = observed ? day + 'T08:40:00+09:00' : day + 'T08:59:59+09:00';
  const completedAt = observed ? day + 'T08:40:06+09:00' : day + 'T16:00:00+09:00';
  const availableAt = observed ? day + 'T08:35:00+09:00' : day + 'T08:30:00+09:00';
  return {ticker, target_date: day, version, mode, model: 'gpt-6-luna', effort: 'max',
    as_of: asOf, sent_at: asOf, completed_at: completedAt,
    request_sha256: 'a'.repeat(64), response_sha256: 'b'.repeat(64),
    opinion: {...a1Opinion}, evidence: [{id: 'macro:X', availableAt, reconstructed: false}], usage: null,
    ...overrides};
}

function l4Row(day, mode, version = orderPlanVersion(POINT_A.policy)) {
  const row = a1Row(day, mode);
  return {ticker, target_date: day, mode, version, as_of: row.as_of,
    sent_at: row.as_of, completed_at: row.completed_at, request_sha256: 'c'.repeat(64),
    response_sha256: 'd'.repeat(64), input_sha256: 'e'.repeat(64),
    opinion: {...l4Opinion, a1Action: 'ALLOW'}, evidence: row.evidence, usage: null};
}

const providerReply = opinion => Response.json({status: 'completed',
  output: [{content: [{type: 'output_text', text: JSON.stringify(opinion)}]}]});

const a1Url = (day, mode = 'observed') => origin
  + '/api/agent-decisions?ticker=' + ticker + '&date=' + day + '&mode=' + mode;
const a1JobUrl = jobId => origin + '/api/agent-decisions?jobId=' + encodeURIComponent(jobId);
const l4Url = origin + '/api/agent-order-plans';
const l4JournalUrl = origin + '/api/agent-order-plan-journal';
const a1JournalUrl = origin + '/api/agent-market-journal';

const get = url => new Request(url);
const post = (url, body = '') => new Request(url, {method: 'POST',
  headers: {'origin': origin, 'content-type': 'application/json'}, body});

async function waitForJob(handler, store, url, context) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await handler(get(url), context);
    const job = await response.json();
    assert.equal(response.status, 200);
    if (['completed', 'partial', 'failed', 'interrupted'].includes(job.status)) return job;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Journal job did not reach a terminal state.');
}

test('A1 reads stay read-only; 26-second model response is accepted asynchronously with distinct 409 reasons', async t => {
  const store = await isolatedStore(t);
  await seedSession(store, date);
  let now = Date.parse(date + 'T08:49:20+09:00');
  let resolveProvider;
  let startedProvider;
  const waitingForProvider = new Promise(resolve => { startedProvider = resolve; });
  const providerGate = new Promise(resolve => { resolveProvider = resolve; });
  let calls = 0;
  const context = {store, key: 'fixture-key', clock: () => now, fetcher: async () => {
    calls++;
    startedProvider();
    await providerGate;
    return providerReply(a1Opinion);
  }};

  const readStart = performance.now();
  const before = await agentDecisions(get(a1Url(date)), context);
  assert.equal(before.status, 200);
  assert.deepEqual(await before.json(), []);
  assert.equal(calls, 0);

  const acceptedResponse = await agentDecisions(post(a1Url(date)), context);
  const accepted = await acceptedResponse.json();
  assert.equal(acceptedResponse.status, 202);
  assert.equal(accepted.accepted, true);
  assert.ok(performance.now() - readStart < 25_000);
  await Promise.race([waitingForProvider, new Promise((_, reject) =>
    setTimeout(() => reject(new Error('Provider stub did not start.')), 1000))]);

  const duplicate = await agentDecisions(post(a1Url(date)), context);
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, 'JOB_IN_PROGRESS');

  now += 26_000;
  resolveProvider();
  const job = await waitForJob(agentDecisions, store, a1JobUrl(accepted.jobId), context);
  assert.equal(job.status, 'completed');
  assert.equal(job.items[0].date, date);
  assert.equal(job.items[0].status, 'completed');
  assert.equal(calls, 1);

  const [saved] = await store(DECISIONS, {ticker: 'eq.' + ticker, target_date: 'eq.' + date,
    version: 'eq.' + AGENT_VERSION, mode: 'eq.observed', limit: 1});
  assert.equal(Date.parse(saved.completed_at) - Date.parse(saved.sent_at), 26_000);
  assert.match(saved.request_sha256, /^[a-f0-9]{64}$/);
  assert.match(saved.response_sha256, /^[a-f0-9]{64}$/);

  const existing = await agentDecisions(post(a1Url(date)), context);
  assert.equal(existing.status, 409);
  assert.equal((await existing.json()).code, 'ARTIFACT_EXISTS');
});

test('A1 range job keeps per-date errors and never exposes provider text', async t => {
  const store = await isolatedStore(t);
  await seedSession(store, date);
  await seedSession(store, secondDate);
  let calls = 0;
  const context = {store, key: 'private-key', clock: () => Date.parse('2026-12-13T16:00:00+09:00'),
    fetcher: async (_url, options) => {
      calls++;
      const request = JSON.parse(options.body);
      const input = JSON.parse(request.input);
      if (input.date === secondDate) throw new Error('Authorization: Bearer secret-provider-text');
      return providerReply(a1Opinion);
    }};
  const response = await agentMarketJournal(post(a1JournalUrl, JSON.stringify({
    ticker, start: date, end: secondDate,
  })), context);
  const accepted = await response.json();
  assert.equal(response.status, 202);
  const job = await waitForJob(agentMarketJournal, store,
    origin + '/api/agent-market-journal?jobId=' + accepted.jobId, context);
  assert.equal(job.status, 'partial');
  assert.deepEqual(job.items.map(item => [item.date, item.status]), [
    [date, 'completed'], [secondDate, 'failed'],
  ]);
  assert.equal(job.items[1].errorStatus, 502);
  assert.equal(job.items[1].errorCode, 'UPSTREAM_FAILURE');
  const output = JSON.stringify(job);
  assert.equal(output.includes('secret-provider-text'), false);
  assert.equal(output.includes('private-key'), false);
  assert.equal(calls, 2);

  const payload = JSON.stringify({ticker, start: date, end: secondDate});
  const noRetry = await agentMarketJournal(post(a1JournalUrl, payload), context);
  assert.equal(noRetry.status, 409);
  assert.equal((await noRetry.json()).code, 'JOB_RETRY_REQUIRED');
  assert.equal(calls, 2);

  const explicitRetry = await agentMarketJournal(post(a1JournalUrl, JSON.stringify({ticker, start: date, end: secondDate,
    retryOf: accepted.jobId})), context);
  const retryAccepted = await explicitRetry.json();
  assert.equal(explicitRetry.status, 202);
  const retryJob = await waitForJob(agentMarketJournal, store,
    origin + '/api/agent-market-journal?jobId=' + retryAccepted.jobId, context);
  assert.equal(retryJob.status, 'failed');
  assert.equal(retryJob.items[0].date, secondDate);
  assert.equal(calls, 3);
});

test('date, mode and version reads separate observed/restored A1 and L4 rows; end-only is rejected', async t => {
  const store = await isolatedStore(t);
  const day = '2026-12-11';
  for (const version of [AGENT_VERSION, LEGACY_AGENT_VERSION]) {
    await put(store, DECISIONS, a1Row(day, 'observed', version));
    await put(store, DECISIONS, a1Row(day, 'retrospective', version));
  }
  const currentL4 = orderPlanVersion(POINT_A.policy);
  const oldL4 = 'L4-v3:' + 'f'.repeat(64);
  assert.notEqual(oldL4, currentL4);
  for (const version of [currentL4, oldL4]) {
    await put(store, DECISIONS, l4Row(day, 'observed', version));
    await put(store, DECISIONS, l4Row(day, 'retrospective', version));
  }
  const context = {store};

  const a1Observed = await agentDecisions(get(origin + '/api/agent-decisions?ticker=' + ticker
    + '&date=' + day + '&mode=observed'), context);
  assert.deepEqual((await a1Observed.json()).map(row => [row.mode, row.version]), [['observed', AGENT_VERSION]]);
  const a1Restored = await agentDecisions(get(origin + '/api/agent-decisions?ticker=' + ticker
    + '&date=' + day + '&mode=retrospective'), context);
  assert.deepEqual((await a1Restored.json()).map(row => [row.mode, row.version]), [['retrospective', AGENT_VERSION]]);
  const allA1 = await agentDecisions(get(origin + '/api/agent-decisions?ticker=' + ticker
    + '&date=' + day + '&versions=all'), context);
  assert.equal((await allA1.json()).length, 4);

  const l4Observed = await agentOrderPlans(get(origin + '/api/agent-order-plans?ticker=' + ticker
    + '&date=' + day + '&mode=observed'), context);
  assert.deepEqual((await l4Observed.json()).map(row => [row.mode, row.version]), [['observed', currentL4]]);
  const allL4 = await agentOrderPlans(get(origin + '/api/agent-order-plans?ticker=' + ticker
    + '&date=' + day + '&versions=all'), context);
  assert.equal((await allL4.json()).length, 4);

  const endOnlyA1 = await agentDecisions(get(origin + '/api/agent-decisions?ticker=' + ticker + '&end=' + day), context);
  assert.equal(endOnlyA1.status, 400);
  const endOnlyL4 = await agentOrderPlans(get(origin + '/api/agent-order-plans?ticker=' + ticker + '&end=' + day), context);
  assert.equal(endOnlyL4.status, 400);
});

test('L4 refuses missing or invalid A1 before any model call', async t => {
  const store = await isolatedStore(t);
  const day = '2026-12-11';
  await seedSession(store, day);
  let calls = 0;
  const context = {store, key: 'fixture-key', clock: () => Date.parse('2026-12-13T16:00:00+09:00'),
    fetcher: async () => { calls++; return providerReply(l4Opinion); }};
  const payload = JSON.stringify({ticker, date: day, mode: 'retrospective', policy: POINT_A.policy});
  const missing = await agentOrderPlans(post(l4Url, payload), context);
  assert.equal(missing.status, 422);
  assert.equal((await missing.json()).code, 'A1_REQUIRED');
  await put(store, DECISIONS, a1Row(day, 'retrospective', AGENT_VERSION, {
    opinion: {...a1Opinion, evidence_ids: []},
  }));
  const invalid = await agentOrderPlans(post(l4Url, payload), context);
  assert.equal(invalid.status, 422);
  assert.equal((await invalid.json()).code, 'A1_REQUIRED');
  assert.equal(calls, 0);
});

test('L4 journal accepts a complete A1-covered range and reports each saved plan', async t => {
  const store = await isolatedStore(t);
  await seedSession(store, date);
  await seedSession(store, secondDate);
  await put(store, DECISIONS, a1Row(date, 'retrospective'));
  await put(store, DECISIONS, a1Row(secondDate, 'retrospective'));
  let calls = 0;
  const context = {store, key: 'fixture-key', clock: () => Date.parse('2026-12-13T16:00:00+09:00'),
    fetcher: async () => { calls++; return providerReply(l4Opinion); }};
  const response = await agentOrderPlanJournal(post(l4JournalUrl, JSON.stringify({
    ticker, dates: [date, secondDate], policy: POINT_A.policy,
  })), context);
  const accepted = await response.json();
  assert.equal(response.status, 202);
  const job = await waitForJob(agentOrderPlanJournal, store,
    origin + '/api/agent-order-plan-journal?jobId=' + accepted.jobId, context);
  assert.equal(job.status, 'completed');
  assert.deepEqual(job.items.map(item => [item.date, item.status]), [
    [date, 'completed'], [secondDate, 'completed'],
  ]);
  assert.equal(calls, 2);
});

test('A1 and L4 read pages preserve all rows beyond one local-store page', async t => {
  const store = await isolatedStore(t);
  const currentL4 = orderPlanVersion(POINT_A.policy);
  for (let index = 0; index < 151; index++) {
    const day = new Date(Date.UTC(2022, 0, index + 1)).toISOString().slice(0, 10);
    await put(store, DECISIONS, a1Row(day, 'retrospective'));
    await put(store, DECISIONS, l4Row(day, 'retrospective', currentL4));
  }
  const a1 = await readAgentDecisions(store, ticker, {version: AGENT_VERSION, limit: 300});
  const l4 = await readOrderPlans(store, ticker, currentL4, {limit: 300});
  assert.equal(a1.length, 151);
  assert.equal(l4.length, 151);
  assert.deepEqual(a1.map(row => row.target_date), l4.map(row => row.target_date));
});

test('missing key, invalid input and provider failure use redacted 503/422/502 results', async t => {
  const store = await isolatedStore(t);
  const preopenClock = () => Date.parse(date + 'T08:40:00+09:00');
  const noKey = await agentDecisions(post(a1Url(date)), {store, key: '', clock: preopenClock});
  assert.equal(noKey.status, 503);
  const noKeyBody = await noKey.json();
  assert.equal(noKeyBody.code, 'PROVIDER_NOT_CONFIGURED');
  assert.equal(JSON.stringify(noKeyBody).includes('secret'), false);
  const invalidSession = await agentDecisions(post(a1Url(date)), {store, key: 'private-key', clock: preopenClock});
  assert.equal(invalidSession.status, 422);
  const invalidSessionBody = await invalidSession.json();
  assert.equal(invalidSessionBody.code, 'SESSION_UNVERIFIED');
  assert.equal(JSON.stringify(invalidSessionBody).includes('private-key'), false);

  await seedSession(store, date);
  const failedContext = {store, key: 'private-api-key', clock: () => Date.parse('2026-12-13T16:00:00+09:00'),
    fetcher: async () => { throw new Error('Authorization: Bearer secret-provider-response'); }};
  const accepted = await agentDecisions(post(a1Url(date, 'retrospective')), failedContext);
  assert.equal(accepted.status, 202);
  const acceptedBody = await accepted.json();
  const job = await waitForJob(agentDecisions, store, a1JobUrl(acceptedBody.jobId), failedContext);
  assert.equal(job.status, 'failed');
  assert.equal(job.items[0].errorStatus, 502);
  assert.equal(job.items[0].errorCode, 'UPSTREAM_FAILURE');
  const publicJson = JSON.stringify(job);
  assert.equal(publicJson.includes('secret-provider-response'), false);
  assert.equal(publicJson.includes('private-api-key'), false);
});

test('restart readback recovers saved artifacts and marks unfinished work interrupted without retry', async t => {
  const store = await isolatedStore(t);
  const savedDay = '2026-12-10';
  const missingDay = '2026-12-11';
  await put(store, DECISIONS, a1Row(savedDay, 'observed'));
  const now = Date.parse('2026-12-13T16:00:00+09:00');
  const makeJob = (id, day) => ({
    id, workKey: 'work-' + id, kind: 'a1-single', ticker, dates: [day], mode: 'observed',
    version: AGENT_VERSION, status: 'running', processId: 'stopped-process',
    createdAt: new Date(now - 60_000).toISOString(), updatedAt: new Date(now - 10_000).toISOString(),
    items: [{date: day, status: 'running'}],
  });
  await put(store, JOURNAL_JOBS, makeJob('restart-saved', savedDay), 'id');
  await put(store, JOURNAL_JOBS, makeJob('restart-missing', missingDay), 'id');
  let calls = 0;
  const context = {store, clock: () => now, key: 'should-not-be-used', fetcher: async () => { calls++; throw Error('no'); }};

  const recovered = await agentDecisions(get(a1JobUrl('restart-saved')), context);
  const recoveredJob = await recovered.json();
  assert.equal(recoveredJob.status, 'completed');
  assert.equal(recoveredJob.items[0].status, 'completed');
  const interrupted = await agentDecisions(get(a1JobUrl('restart-missing')), context);
  const interruptedJob = await interrupted.json();
  assert.equal(interruptedJob.status, 'interrupted');
  assert.equal(interruptedJob.items[0].errorCode, 'PROCESS_RESTARTED');
  assert.match(interruptedJob.items[0].errorMessage, /자동 재호출하지 않았습니다/);
  assert.equal(calls, 0);

  const [persisted] = await store(JOURNAL_JOBS, {id: 'eq.restart-missing', limit: 1});
  assert.equal(persisted.status, 'interrupted');
});

test('Point B captured A1/L4 request hashes remain byte-for-byte stable', async () => {
  const day = '2026-12-07';
  const at = suffix => day + 'T08:' + suffix + '+09:00';
  const capturedAt = at('35:00');
  const macro = {report_date: day, phase: 'preopen', captured_at: capturedAt, available_at: capturedAt,
    indicators: [{id: 'X', observedAt: capturedAt, availableAt: capturedAt, value: 1,
      status: 'current', label: 'fixture', unit: '%', observationDate: day, source: 'fixture'}]};
  const company = {ticker, report_date: day, phase: 'preopen', collected_at: capturedAt,
    sections: [{id: 'company', summary: 'fixture', sources: []}]};
  let now = Date.parse(at('40:00'));
  const opinions = [
    {action: 'ALLOW', market: 'fixture', sector: 'fixture', company: 'fixture',
      rationale: 'fixture', evidence_ids: ['macro:X', 'company:company']},
    {action: 'ALLOW', rationale: 'fixture', evidence_ids: ['macro:X', 'company:company'],
      weights: [35, 25, 10, 10, 10, 10, 0], entryFactor: 1, spacingFactor: 1, targetFactors: [0.95, 1, 1.05]},
  ];
  const transport = async (_url, options) => {
    const index = transport.calls++;
    now += index === 0 ? 6000 : 8000;
    return providerReply(opinions[index]);
  };
  transport.calls = 0;
  const result = await capturePreopen({source: 'observed', macro, company},
    {clock: () => now, transport, key: 'fixture'});
  assert.equal(result.status, 'ALLOW');
  assert.equal(result.packet.a1.requestSha256,
    '7800180ec6955e816884eb416873fea395bed4b381287539ae4880f358744e87');
  assert.equal(result.packet.l4.requestSha256,
    'a8dc32a7138fe9267822390d5b3d2b4755338616da13acd4bed6713daeb9d124');
  assert.equal(transport.calls, 2);
});
