import assert from 'node:assert/strict';
import test from 'node:test';
import {marketTimeline, openTime, priorVolatility} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {activeDecision, decisionTimeline, experienceTimeline} from '../dashboard/swing/policy-lab/runtime/v3-decisions.mjs';
import {providerStudy} from '../dashboard/swing/policy-lab/v3-provider-study.mjs';
import {providerRuns} from '../dashboard/swing/policy-lab/v3-runs.mjs';
import {importSimulationRuns} from '../tools/import_simulation_runs.mjs';
import {runV3Study} from '../dashboard/swing/policy-lab/runtime/v3-study.mjs';
import {lockV3, recordV3, reportV3Forward} from '../tools/swing-forward/v3.mjs';

test('archived provider labels display Agentic without rewriting the recorded model', () => {
  const row = {id: 'S01', label: 'KIS 가격·시황 · Luna', decisions: [{model: 'gpt-6-luna'}]};
  const [run] = providerRuns('010060', ['2026-09-11', '2026-12-18'], [row]);
  assert.equal(run.summary.name, 'S01 · KIS 가격·시황 · Agentic');
  assert.equal(row.label, 'KIS 가격·시황 · Luna');
  assert.equal(run.result.provider.decisions[0].model, 'gpt-6-luna');
});

const ticker = '010060';
const when = (date, time) => date + 'T' + time + '+09:00';
const sample = (id, series, value, availableAt, extra = {}) => ({
  id, series, value, observedAt: availableAt, availableAt, source: 'TEST_FIXTURE', ...extra,
});
const observation = (role, action, date, extra = {}) => ({
  id: role + '-1', ticker, role, action, model: 'gpt-6-luna', effort: 'max', status: 'OBSERVED',
  trigger: {market: 'SESSION_OPEN', buy: 'BUY_REVIEW', sell: 'POSITION_REVIEW'}[role],
  asOf: when(date, '08:59:15'), requestedAt: when(date, '08:59:18'),
  completedAt: when(date, '08:59:22'), expiresAt: when(date, '09:12:00'),
  evidenceIds: ['k1', 'q1'], usesMemory: false, memoryIds: [], apiCostKrw: 100, ...extra,
});
const range = start => Array.from({length: 14}, (_, i) => '2026-10-' + String(start + i).padStart(2, '0'));
const quiet = [['090000', 100, 100, 100, 100, 100], ['151900', 100, 100, 100, 100, 100]];
const volatile = [
  ['090000', 96, 96, 95, 96, 100], ['090100', 96, 100, 96, 100, 100],
  ['090200', 104, 111, 103, 107, 100], ['090300', 105, 105, 100, 100, 100],
  ['151900', 100, 100, 100, 100, 100],
];
const date = '2026-10-19';
const source = {version: 1, ticker, validationStart: date,
  sessions: [...range(1).map(day => [day, quiet]), [date, volatile], ['2026-10-20', quiet]]};
const opening = [sample('k1', 'KOSPI_DAILY', -4, when(date, '08:55:00')),
  sample('q1', 'KOSDAQ_DAILY', -2, when(date, '08:55:00'))];
const get = (report, id, scenario = 0) => report.windows.validation.rows.find(row => row.id === id)?.scenarios[scenario];

test('V3 snapshots exclude future receipts and distinguish intraday, prior closes and staleness', () => {
  const timeline = marketTimeline([...opening,
    sample('k2', 'KOSPI_MINUTE', 1.5, when(date, '09:02:00')),
    sample('q2', 'KOSDAQ_MINUTE', 1.5, when(date, '09:02:00')),
    sample('a1', 'STOCK_SECTOR', 1, when(date, '09:02:00'), {ticker: '010120'}),
  ]);
  assert.equal(timeline(openTime(date, 540), ticker).regime, 'CRISIS');
  assert.equal(timeline(openTime(date, 541), ticker).marketBasis, 'PRIOR_CLOSE');
  const after = timeline(openTime(date, 542), ticker);
  assert.equal(after.marketBasis, 'INTRADAY');
  assert.equal(after.regime, 'STRONG_BULL');
  assert.ok(after.missing.includes('STOCK_SECTOR'));
  assert.equal(timeline(openTime(date, 558), ticker).marketBasis, 'PRIOR_CLOSE');
  assert.throws(() => marketTimeline([...opening, opening[0]]), /중복/);
  assert.equal(priorVolatility([{date, complete: false}]).get(date), null);
});

test('V3 decision studies separate market, buy, sell, memory, rules and failover', () => {
  const memory = {id: 'memory1', ticker, closedAt: when('2026-10-14', '15:20:00'),
    availableAt: when('2026-10-14', '15:30:00'), netPct: 2, reason: 'TEST_CLOSE'};
  const observations = [observation('market', 'PAUSE', date), observation('buy', 'REDUCE', date),
    observation('sell', 'TIGHTEN', date)];
  const withMemory = observations.map(row => ({...row, id: row.id + '-memory', usesMemory: true,
    memoryIds: [memory.id], action: 'KEEP'}));
  const r = runV3Study(source, {market: opening, decisions: [...observations, ...withMemory], experience: [memory]});
  const adaptive = get(r, 'V3-E00');
  for (const number of ['01', '02', '03', '04', '05', '06', '07']) {
    const row = get(r, 'V3-E' + number);
    assert.equal(row.status, 'REPLAYED');
    assert.equal(row.violations, 0);
  }
  assert.ok(get(r, 'V3-E01').affectedDecisions.includes('market-1'));
  assert.ok(get(r, 'V3-E02').affectedDecisions.includes('buy-1'));
  assert.ok(get(r, 'V3-E03').affectedDecisions.includes('sell-1'));
  assert.equal(get(r, 'V3-E06').observed, 3);
  assert.equal(get(r, 'V3-E06').apiCostKrw, 300);
  assert.equal(get(r, 'V3-E07').filledOrders, 0);
  assert.equal(get(r, 'V3-E05', 5).liquidatedNet, adaptive.liquidatedNet);
  assert.equal(get(r, 'V3-E05', 5).status, 'FAILOVER');
  assert.ok(r.windows.validation.attribution.some(({id}) => id === 'market-1'));
  assert.equal(get(runV3Study(source, {disable: ['market']}), 'V3-E01'), undefined);
});

test('provider replays survive the shared history import with orders and time-valid Luna evidence', () => {
  const market = opening.map(row => ({...row, provider: 'NAVER'}));
  const decisions = [observation('market', 'WIDEN', date), observation('buy', 'REDUCE', date),
    observation('sell', 'TIGHTEN', date)].map(row => ({...row, sourceArm: 'S02'}));
  const report = runV3Study(source, {ledgerArm: 'M11'});
  const providers = providerStudy(source, {market, providerDecisions: decisions}, report);
  const runs = providerRuns(ticker, report.windows.validation.period, providers.rows);
  const content = JSON.stringify({schema: 'prism-provider-runs-v1', runs});
  const saved = importSimulationRuns({file: 'v3.json', content}, 'test-owner');
  const baseline = saved[0], naver = saved[2], perplexity = saved[3];
  assert.equal(saved.length, 7);
  assert.equal(baseline.result.provider.hasLedger, true);
  assert.equal(naver.result.provider.status, 'REPLAYED');
  assert.equal(naver.result.provider.decisions.length, 3);
  assert.equal(naver.result.provider.decisions[0].evidence[0].id, 'k1');
  assert.equal(naver.result.provider.decisions[0].applied, true);
  assert.ok(naver.result.orders.some(row => row.priceDecisionId === 'market-1'));
  assert.equal(naver.summary.net, providers.rows[2].net);
  assert.equal(perplexity.summary.count, null);
  assert.equal(perplexity.result.provider.hasLedger, false);
  assert.deepEqual(perplexity.result.events, []);
  assert.deepEqual(importSimulationRuns({file: 'v3.json', content}, 'test-owner'), saved);
});

test('V3 rejects future IDs, news-only pressure, delayed responses and future memories', () => {
  const headline = sample('headline', 'NEWS', 'Untrusted headline', when(date, '08:50:00'));
  const later = sample('later', 'KOSPI_DAILY', -7, when(date, '09:05:00'));
  const snapshot = marketTimeline([...opening, headline, later]);
  const memories = experienceTimeline([{id: 'm1', ticker, closedAt: later.availableAt,
    availableAt: later.availableAt, netPct: -8, reason: 'FUTURE'}]);
  for (const changes of [{evidenceIds: ['later']}, {evidenceIds: ['headline']},
    {completedAt: when(date, '09:02:00')}, {usesMemory: true, memoryIds: ['m1']}]) {
    const row = decisionTimeline([observation('market', 'PAUSE', date, changes)], ticker, snapshot, memories);
    assert.equal(row.accepted.length, 0);
  }
  const rows = [observation('market', 'PAUSE', date), observation('market', 'KEEP', date,
    {id: 'market-2', status: 'TIMEOUT', asOf: when(date, '09:01:00'), requestedAt: when(date, '09:01:01'),
      completedAt: when(date, '09:01:30')})];
  const recorded = decisionTimeline(rows, ticker, snapshot, memories);
  assert.equal(activeDecision(recorded.accepted, 'market', false, openTime(date, 541)).action, 'PAUSE');
  assert.equal(activeDecision(recorded.accepted, 'market', false, openTime(date, 542)), null);
  assert.equal(get(runV3Study(source), 'V3-E05').afterApiNet, null);
});

test('V3 forward captures use the locked engine and actual in-order same-date receipt', () => {
  const engine = 'a'.repeat(64);
  const calendar = Array.from({length: 20}, (_, i) => '2026-11-' + String(i + 1).padStart(2, '0'));
  const locked = lockV3({ticker, calendar, calendarSource: 'TEST_CALENDAR',
    warmup: range(1).map(day => [day, quiet])}, engine, new Date('2026-10-20T10:00:00Z'));
  assert.equal(reportV3Forward(locked, [], engine).verdict, 'HOLD');
  assert.throws(() => reportV3Forward(locked, [], 'b'.repeat(64)), /mismatch/);
  const day = {date: calendar[0], bars: quiet, source: 'TEST_TAPE'};
  assert.throws(() => recordV3(locked, null, day, new Date('2026-11-01T05:00:00Z')), /same KST/);
  const capture = recordV3(locked, null, day, new Date('2026-11-01T10:00:00Z'));
  const report = reportV3Forward(locked, [capture], engine);
  assert.equal(report.captured, 1);
  assert.equal(report.gates.additional60Sessions, false);
  assert.throws(() => reportV3Forward(locked, [{...capture, id: 'f'.repeat(64)}], engine), /chain/);
});

test('historical research threads only completed bars and reports missing Luna distinctly', async () => {
  const {historicalMarket, historicalStudy, scheduleHistory, technicalHistory} =
    await import('../dashboard/swing/policy-lab/runtime/v3-history-study.mjs');
  const bars = Array.from({length: 20}, (_, index) => ({minute: 540 + index, close: 100 + index}));
  const sessions = [{date, sessionStartMinute: 540, bars}];
  const inputs = technicalHistory(sessions, ticker);
  const sample = marketTimeline(inputs);
  assert.equal(sample(openTime(date, 545), ticker).evidence.STOCK_RETURN_5M, undefined);
  assert.equal(sample(openTime(date, 546), ticker).evidence.STOCK_RETURN_5M.id, inputs[0].id);
  assert.deepEqual(scheduleHistory(sessions, 30, at => sample(at, ticker)).map(row => row.role), ['market', 'buy', 'sell']);
  const gapped = [{...sessions[0], bars: bars.filter(bar => bar.minute < 544 || bar.minute > 556)}];
  const gapSample = marketTimeline(technicalHistory(gapped, ticker));
  assert.deepEqual(scheduleHistory(gapped, 30, at => gapSample(at, ticker)), []);
  const regular = sampleEvidence('ordinary');
  const archived = {...sampleEvidence('archived'), historicalOnly: true};
  function sampleEvidence(id) {
    return {id, series: 'NEWS', availableAt: when(date, '08:50:00')};
  }
  assert.deepEqual(historicalMarket([regular, archived], [], 'B04'), []);
  assert.deepEqual(historicalMarket([regular, archived], [], 'B05'), [archived]);
  const report = historicalStudy(source, {market: opening});
  assert.equal(report.rows[0].status, 'REPLAYED');
  assert.equal(report.rows[2].net, null);
  assert.equal(report.rows[4].status, 'INSUFFICIENT_INPUT');
  assert.equal(report.attribution[3].deltaPct, null);
  assert.equal(report.verdict, 'HOLD');
});
