import assert from 'node:assert/strict';
import {test} from 'node:test';
import {capture, checkCaptures, checkedPlan, digest, plan} from '../tools/swing-forward/protocol.mjs';
import {forwardReport} from '../tools/swing-forward/report.mjs';
import {readForwardPaper} from '../dashboard/swing/policy-lab/research.mjs';

const engine = 'e'.repeat(64);
const now = new Date('2027-01-01T18:00:00+09:00');
const sessions = [];
for (let offset = 2; sessions.length < 20; offset++) {
  const date = new Date(Date.UTC(2027, 0, offset));
  if (![0, 6].includes(date.getUTCDay())) sessions.push(date.toISOString().slice(0, 10));
}
const bars = [['090000', 100, 100, 93, 95, 100], ['090100', 93, 93, 91, 92, 100],
  ['090200', 91, 91, 90, 91, 100], ['151900', 90, 91, 89, 90, 100]];
const anchor = ['2026-12-30', [['090000', 100, 100, 100, 100, 100], ['151900', 100, 100, 100, 100, 100]]];
const input = {calendarSource: 'Fixture calendar', sessions, warmup: anchor, worstAllowedNetPct: -2};
const at = (day, time = '15:21:00') => new Date(day + 'T' + time + '+09:00');
const record = (day, extras = {}) => ({day, bars, source: 'fixture tape', ...extras});
const locked = plan(input, engine, now);
const [first, second] = sessions;

function opinion(day, id = 'a') {
  const asOf = day + 'T08:59:00+09:00';
  return {request_id: id.repeat(64), status: 'OBSERVED', model: 'gpt-6-luna', reasoning_effort: 'max',
    target_session: day, snapshot_as_of: asOf, requested_at: asOf, completed_at: day + 'T09:00:30+09:00',
    macro_evidence: [{id: 'rate', kind: 'RATE_DECISION', available_at: asOf}],
    opinion: {role: 'MACRO', ticker: '010060', as_of: asOf, decision: 'VETO', allocation_delta_pct_points: 0,
      evidence_ids: ['rate'], next_review_at: day + 'T09:02:00+09:00'}};
}

test('freeze calendar, policies, costs and engine before the first KST session', () => {
  assert.equal(checkedPlan(locked, engine).resting.maxHoldDays, 3);
  assert.equal(checkedPlan(locked, engine).sessions.length, 20);
  assert.throws(() => plan(input, engine, at(first, '00:00:00')), /Lock/);
  assert.throws(() => plan({...input, sessions: sessions.slice(1)}, engine, now), /20–60/);
  assert.throws(() => checkedPlan(locked, 'f'.repeat(64)), /engine/);
  const tampered = {...locked.body, initialCapital: 200};
  assert.throws(() => checkedPlan({body: tampered, id: digest(tampered)}, engine), /differs/);
});

test('accept only chronological completed captures and bind them to the locked plan', () => {
  const a = capture(locked, null, record(first), at(first));
  assert.throws(() => capture(locked, null, record(first), at(first, '15:19:59')), /same KST/);
  assert.throws(() => capture(locked, null, record(first), at(second)), /same KST/);
  assert.throws(() => capture(locked, null, record(second), at(second)), /next planned/);
  const b = capture(locked, a, record(second, {apiCostKrw: 0}), at(second));
  assert.equal(b.body.previousId, a.id);
  assert.equal(checkCaptures(locked, [a, b]).length, 2);
  assert.throws(() => checkCaptures(locked, [b, a]), /next planned/);
  assert.throws(() => checkCaptures(locked, [{...a, body: {...a.body, source: 'modified'}}]), /digest/);
  const otherPlan = plan({...input, calendarSource: 'different'}, engine, now);
  assert.throws(() => checkCaptures(otherPlan, [a]), /ordering/);
});

test('compare identical tapes and costs while keeping missing Luna costs unverified', () => {
  const a = capture(locked, null, record(first, {macro: [opinion(first)]}), at(first));
  const b = capture(locked, a, record(second, {noMacroEventSource: 'Market review checked'}), at(second));
  assert.throws(() => capture(locked, null, record(first, {macro: [opinion(second)]}), at(first)), /target/);
  const late = {...opinion(first), completed_at: first + 'T15:20:00+09:00', opinion: {
    ...opinion(first).opinion, next_review_at: first + 'T15:21:00+09:00'}};
  assert.throws(() => capture(locked, null, record(first, {macro: [late]}), at(first)), /before the tape cutoff/);
  const reused = capture(locked, a, record(second, {macro: [opinion(second)]}), at(second));
  assert.throws(() => checkCaptures(locked, [a, reused]), /Duplicate/);
  const result = forwardReport(locked, [a, b], engine);
  assert.deepEqual(readForwardPaper(result), result);
  assert.equal(result.readiness.status, 'HOLD');
  assert.equal(result.captured, 2);
  assert.equal(result.observed, 1);
  assert.equal(result.noEvent, 1);
  assert.equal(result.apiCostKrw, null);
  assert.deepEqual(result.unexplainedGaps, [first, second]);
  assert.deepEqual(result.macroMissing, []);
  const scenario = result.scenarios[0];
  assert.equal(scenario.results[2].pauseTouches, 1);
  assert.equal(scenario.results[2].netAfterApiPct, null);
  assert.ok(scenario.results.every(row => row.audit.accountingErrors === 0));
  assert.equal(scenario.paired[1].macroStatus, 'NO_EVENT');
  assert.throws(() => readForwardPaper({...result, readiness: {...result.readiness, status: 'READY_FOR_REVIEW'}}), /형식/);
  assert.throws(() => forwardReport(locked, [a, b], engine, {planId: locked.id, terminalId: locked.id}), /match/);
});

test('bind operator review to a specific ledger and reject overlapping evidence', () => {
  const a = capture(locked, null, record(first, {apiCostKrw: 0.75}), at(first));
  const review = {planId: locked.id, terminalId: a.id, reviewer: 'Fixture reviewer',
    validation: {evidenceId: '1'.repeat(64), period: ['2026-12-15', '2026-12-20'], independent: true},
    repeats: [{evidenceId: '2'.repeat(64), netPct: 2}], forwardReviewed: true, futureDataIncidents: 0};
  const reviewed = forwardReport(locked, [a], engine, review);
  assert.equal(reviewed.apiCostKrw, 0.75);
  assert.equal(reviewed.readiness.checks.independentValidation, 'PASS');
  assert.equal(reviewed.readiness.checks.fiveFreshRepeats, 'FAIL');
  assert.equal(reviewed.readiness.checks.completeFrozenCalendar, 'FAIL');
  assert.equal(reviewed.readiness.checks.macroCoverage, 'FAIL');
  assert.equal(reviewed.readiness.status, 'HOLD');
  assert.throws(() => forwardReport(locked, [a], engine, {...review, validation: {
    ...review.validation, period: [first, second],
  }}), /disjoint/);
});

test('empty report renders and all planned sessions can be captured without accidental promotion', () => {
  assert.equal(readForwardPaper(forwardReport(locked, [], engine)).nextSession, first);
  const captures = [];
  for (const day of sessions) {
    captures.push(capture(locked, captures.at(-1), record(day, {apiCostKrw: 0}), at(day)));
  }
  const result = readForwardPaper(forwardReport(locked, captures, engine));
  assert.equal(result.nextSession, null);
  assert.equal(result.readiness.checks.forwardPaperSessions, 'PASS');
  assert.equal(result.readiness.checks.completeFrozenCalendar, 'PASS');
  assert.equal(result.readiness.checks.independentValidation, 'UNVERIFIED');
  assert.equal(result.readiness.status, 'HOLD');
});

test('all evidence gates can reach operator review with profitable complete fixture evidence', () => {
  const profitableBars = [['090000', 100, 100, 95, 96, 100], ['090100', 100, 110, 100, 100, 100],
    ['151900', 100, 100, 100, 100, 100]];
  const captures = [];
  for (const day of sessions) {
    const macro = day === first ? [opinion(day)] : [];
    const extra = macro.length ? {macro} : {noMacroEventSource: 'Fixture review'};
    captures.push(capture(locked, captures.at(-1), record(day, {...extra, bars: profitableBars, gapSource: 'Synthetic fixture gaps', apiCostKrw: 0}), at(day)));
  }
  const validation = {
    evidenceId: '1'.repeat(64), period: ['2026-12-15', '2026-12-20'], independent: true,
    costsVerified: true, netPct: 2, profitFactor: 1.3, drawdownPct: 5, expectancyKrw: 100, netPctAt30Bps: 1,
  };
  const review = {planId: locked.id, terminalId: captures.at(-1).id, reviewer: 'Fixture reviewer', validation,
    repeats: ['2', '3', '4', '5', '6'].map(key => ({evidenceId: key.repeat(64), netPct: 2})),
    forwardReviewed: true, futureDataIncidents: 0};
  const report = readForwardPaper(forwardReport(locked, captures, engine, review));
  assert.equal(report.readiness.status, 'READY_FOR_REVIEW', JSON.stringify(report.readiness.checks));
  assert.ok(report.scenarios.every(row => row.results.every(result => result.audit.accountingErrors === 0)));
  assert.equal(forwardReport(locked, captures, engine, {...review, futureDataIncidents: 1}).readiness.status, 'HOLD');
});

test('carry a completed late-open normal-close tape into the forward ledger', async () => {
  const {forwardMarketInput} = await import('../tools/swing_forward_market_input.mjs');
  const shifted = [['100000', 100, 100, 97, 98, 100], ['151900', 98, 99, 97, 97, 100]];
  const source = {version: 1, ticker: '010060', validationStart: first, sessions: [anchor, [first, shifted]]};
  const market = forwardMarketInput(source, first);
  assert.equal(market.bars.length, 2);
  assert.match(market.source, /SHA-256/);
  const stored = capture(locked, null, market, at(first, '15:31:00'));
  assert.equal(stored.body.missingMinutes, 318);
  assert.throws(() => forwardMarketInput(source, second), /completed market session/);
  assert.throws(() => forwardMarketInput({...source, sessions: [anchor, [first, shifted.slice(0, 1)]]}, first),
    /completed market session/);
});
