import {replay} from '../../dashboard/swing/policy-lab/replay.mjs';
import {assessPaperReadiness} from '../../dashboard/swing/policy-lab/runtime/paper-readiness.mjs';
import {summarize} from '../../dashboard/swing/policy-lab/runtime/study.mjs';
import {checkCaptures, checkedPlan, isDate, mode, preparedTape} from './protocol.mjs';

function audit(result) {
  let cash = result.initialCapital;
  let shares = 0;
  let accountingErrors = 0;
  let riskViolations = 0;
  const events = result.events;
  for (const event of events) {
    const buy = event.side === 'buy';
    cash += (buy ? -event.amount : event.amount) - event.fee - event.tax;
    shares += buy ? event.shares : -event.shares;
    if (Math.abs(event.cash - cash) > 0.02 * Number(event.id) + 0.01 || shares !== event.sharesHeld) accountingErrors++;
    if (event.cash < -0.01 || shares < 0 || !Number.isSafeInteger(event.shares) || event.shares <= 0) riskViolations++;
  }
  const fills = result.orders?.filter(order => order.status === 'FILLED') ?? [];
  if (result.orders && (fills.length !== events.filter(event => event.side === 'buy').length
      || fills.some(order => order.fillPrice > order.limit))) riskViolations++;
  const arrivals = fills.map(order => [order.date, order.fillTime].join('T'));
  const duplicateOrders = arrivals.length - new Set(arrivals).size;
  return {accountingErrors, riskViolations, duplicateOrders};
}

function checkedReview(review, locked, terminalId, firstDay) {
  if (review === undefined) return null;
  const validation = review?.validation;
  const references = [validation?.evidenceId, ...(Array.isArray(review?.repeats)
    ? review.repeats.map(repeat => repeat?.evidenceId) : [])];
  if (review?.planId !== locked.id || review.terminalId !== terminalId
      || typeof review.reviewer !== 'string' || !review.reviewer.trim()
      || !validation || !Array.isArray(validation.period) || validation.period.length !== 2
      || !validation.period.every(isDate) || validation.period[0] > validation.period[1]
      || validation.period[1] >= firstDay || !Array.isArray(review.repeats)
      || references.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))
      || new Set(references).size !== references.length || references.includes(locked.id) || references.includes(terminalId)
      || review.repeats.some(row => !Number.isFinite(row.netPct))) {
    throw new Error('Reviewer evidence must match this ledger, cite a disjoint validation period and distinct replay artifacts.');
  }
  return review;
}

export function forwardReport(locked, supplied, engine, reviewInput) {
  const study = checkedPlan(locked, engine);
  const captures = checkCaptures(locked, supplied);
  const sessions = preparedTape(study, captures);
  const macroDecisionsBySession = new Map(captures.map(({day, macro}) => [day, macro]));
  const observed = captures.filter(day => day.macro.length).length;
  const unexplainedGaps = captures.filter(day => day.missingMinutes && !day.gapSource).map(day => day.day);
  const noEvent = captures.filter(day => day.noMacroEventSource).length;
  const macroMissing = captures.filter(day => !day.macro.length && !day.noMacroEventSource).map(day => day.day);
  const terminalId = supplied.at(-1)?.id ?? locked.id;
  const review = checkedReview(reviewInput, locked, terminalId, study.sessions[0]);
  const completeCosts = captures.length > 0 && captures.every(day => day.apiCostKrw !== null);
  const apiCostKrw = completeCosts ? captures.reduce((total, day) => total + day.apiCostKrw, 0) : null;
  const variants = [
    {id: 'm11', policy: study.signal, ladderResearch: {signalHoldDays: study.resting.maxHoldDays}},
    {id: 'resting', policy: study.resting},
    {id: 'luna', policy: study.resting, macroDecisionsBySession},
  ];
  const scenarios = sessions.length ? study.costs.map(({slip, delay}) => {
    const results = variants.map(({id, policy, ladderResearch, macroDecisionsBySession}) => {
      const result = replay(sessions, {...policy, slip}, study.initialCapital, undefined,
        {executionDelayMinutes: delay, ladderResearch, macroDecisionsBySession});
      const fees = id === 'luna' ? apiCostKrw : 0;
      const metrics = summarize(result);
      const audits = audit(result);
      return {
        id, metrics, audit: audits,
        netAfterApiPct: fees === null ? null : metrics.liquidatedNet - (100 * fees / study.initialCapital),
        equity: result.dailyEquity.map(({equity}) => equity),
        pauseTouches: result.orders?.reduce((sum, order) => sum + (order.pausedTouches ?? 0), 0) ?? 0,
        reducedFills: result.orders?.filter(order => order.decisionId).length ?? 0,
      };
    });
    const [signal, resting, applied] = results;
    const paired = captures.map(({day, macro, noMacroEventSource}, index) => ({
      day, macroStatus: macro.length ? 'OBSERVED' : noMacroEventSource ? 'NO_EVENT' : 'MISSING',
      restingVsSignalKrw: Math.round(resting.equity[index] - signal.equity[index]),
      lunaVsRestingKrw: Math.round(applied.equity[index] - resting.equity[index]),
    }));
    return {slip, delay, results: results.map(({equity, ...row}) => row), paired};
  }) : [];

  const base = scenarios[0]?.results[2];
  const stress = scenarios[1]?.results[2];
  const allAudits = scenarios.flatMap(scenario => scenario.results.map(row => row.audit));
  const incidents = Object.fromEntries([
    ['duplicateOrders', 'duplicateOrders'], ['riskViolations', 'riskViolations'], ['orderErrors', 'accountingErrors'],
  ].map(([key, field]) => [key, allAudits.length ? Math.max(...allAudits.map(audit => audit[field])) : null]));
  const ready = assessPaperReadiness({
    validation: review?.validation ?? {},
    forward: {sessions: captures.length, reviewed: review?.forwardReviewed},
    repeats: review?.repeats.map(row => row.netPct),
    worstAllowedNetPct: study.worstAllowedNetPct,
    incidents: {...incidents, futureData: review?.futureDataIncidents},
  });
  const full = captures.length === study.sessions.length;
  const checks = {
    ...ready.checks,
    completeFrozenCalendar: full ? 'PASS' : 'FAIL',
    completeMinuteEvidence: unexplainedGaps.length ? 'FAIL' : full ? 'PASS' : 'UNVERIFIED',
    macroCoverage: macroMissing.length ? 'FAIL' : full && observed ? 'PASS' : 'UNVERIFIED',
    forwardApiCostsRecorded: apiCostKrw === null ? 'UNVERIFIED' : full ? 'PASS' : 'UNVERIFIED',
    forwardPositiveAfterApi: base?.netAfterApiPct == null || !full ? 'UNVERIFIED' : base.netAfterApiPct > 0 ? 'PASS' : 'FAIL',
    forwardPositiveAt30Bp: stress?.netAfterApiPct == null || !full ? 'UNVERIFIED' : stress.netAfterApiPct > 0 ? 'PASS' : 'FAIL',
    forwardMaxDrawdown: !full || !base ? 'UNVERIFIED' : base.metrics.drawdown <= 10 ? 'PASS' : 'FAIL',
  };
  const readiness = {checks, status: Object.values(checks).every(value => value === 'PASS') ? 'READY_FOR_REVIEW' : 'HOLD'};
  return {
    version: 1, mode, planId: locked.id, planLockedAt: study.lockedAt, engine,
    terminalId,
    planned: study.sessions.length, captured: captures.length, observed, noEvent, macroMissing, unexplainedGaps,
    nextSession: study.sessions[captures.length] ?? null,
    period: [study.sessions[0], study.sessions.at(-1)],
    apiCostKrw, scenarios,
    forwardEvidence: {
      independentValidation: readiness.checks.independentValidation,
      ledgerReview: readiness.checks.forwardEvidenceReviewed,
      netAfterApiPct: base?.netAfterApiPct ?? null,
      netAt30BpAfterApiPct: stress?.netAfterApiPct ?? null,
    },
    readiness,
  };
}
