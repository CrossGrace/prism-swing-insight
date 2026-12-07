import {prepareLadder, runLadder} from '../capital-ladder.mjs';
import {validatePolicy} from './contracts.mjs';
import {prepareReplay} from './market.mjs';
import {POINT_A} from './point-a.mjs';
import {summarize} from './study.mjs';
import {activeDecision, decisionTimeline, experienceTimeline} from './v3-decisions.mjs';
import {marketTimeline, openTime, timestamp} from './v3-market.mjs';
import {technicalHistory} from './v3-history-study.mjs';

const roles = ['market', 'buy', 'sell'];
const tradingDate = at => new Date(at + 9 * 3600000).toISOString().slice(0, 10);

export function ladderSupervisor(policy, decisions, marketMode = () => null) {
  const at = (role, date, minute) => activeDecision(decisions, role, false, openTime(date, minute));
  const entry = (date, minute) => [marketMode(date, minute), ...['market', 'buy'].map(role => at(role, date, minute))];
  return {
    buy(date, minute) {
      const opinions = entry(date, minute);
      const pause = opinions.find(row => row?.action === 'PAUSE');
      if (pause) return {action: 'PAUSE', requestId: pause.id};
      const reduce = opinions.find(row => row?.action === 'REDUCE');
      return reduce ? {action: 'REDUCE', requestId: reduce.id, reduction: 3} : null;
    },
    order(date, minute) {
      const widen = entry(date, minute).find(row => row?.action === 'WIDEN');
      return widen ? {id: widen.id, entryDip: Math.min(99, policy.entryDip * 1.25, Math.max(7, policy.entryDip)),
        spacing: policy.addStepPct * 1.25} : null;
    },
    exit(date, minute) {
      const tighten = at('sell', date, minute);
      return tighten?.action === 'TIGHTEN' ? {id: tighten.id, trailingPct: 2} : null;
    },
  };
}

export function runV4Study(source, {market = [], decisions = [], mode = 'replay', scope = 'validation',
  scenario = {slip: POINT_A.policy.slip, delay: 0, penetration: 0}, restingDepth = 2} = {}) {
  if (!['replay', 'mock'].includes(mode) || !['all', 'search', 'validation'].includes(scope)) {
    throw new Error('검증 모드와 구간을 확인하세요.');
  }
  const {slip, delay, penetration} = scenario;
  if (![slip, delay, penetration].every(value => Number.isInteger(value) && value >= 0)
      || delay > 5 || slip > 200 || penetration > 200) throw new Error('체결 비용과 지연을 확인하세요.');
  const {search, validation} = prepareReplay(source);
  const all = [...search, ...validation];
  const sessions = scope === 'all' ? all : scope === 'search' ? search : validation;
  const bounds = new Map(sessions.map(({date, bars}) => [date,
    [openTime(date, 8 * 60), openTime(date, bars.at(-1).minute + 1)]]));
  const evaluationEnd = openTime(sessions.at(-1).date, 24 * 60);
  const input = decisions.filter(row => {
    const sent = timestamp(row?.requestedAt);
    if (!Number.isFinite(sent)) return false;
    const range = bounds.get(tradingDate(sent));
    return range && sent >= range[0] && sent < range[1] && timestamp(row.completedAt) < range[1]
      && (mode === 'mock' || row.archiveReplay === true
        && timestamp(row.responseReceivedAt) > evaluationEnd
        && timestamp(row.completedAt) - timestamp(row.asOf) === row.simulatedLatencyMs);
  });
  const technical = technicalHistory(all, source.ticker);
  const sample = marketTimeline([...market, ...technical]);
  const {accepted, audit} = decisionTimeline(input, source.ticker, sample, experienceTimeline());
  const observations = accepted.filter(row => row.status === 'OBSERVED' && !row.usesMemory);
  const observedSlots = new Set(observations.map(row => tradingDate(row.sent) + ':' + row.role));
  const missingRoles = roles.filter(role => sessions.some(({date}) => !observedSlots.has(date + ':' + role)));
  const expectedSlots = sessions.length * roles.length;
  const cost = audit.length && audit.every(row => Number.isFinite(row.apiCostKrw))
    ? audit.reduce((sum, row) => sum + row.apiCostKrw, 0) : null;
  const signalTape = prepareLadder(sessions);
  const rows = [];
  for (const resting of [false, true]) {
    for (const luna of [false, true]) {
      const id = (resting ? 'PREORDER' : 'SIGNAL') + (luna ? '_ON' : '_OFF');
      const policy = validatePolicy({...POINT_A.policy, slip,
        ...(resting ? {entryMode: 'restingLadder', maxHoldDays: POINT_A.policy.signalHoldDays} : {})});
      const state = !luna ? 'OFF' : !observations.length ? 'ON_FAILED'
        : missingRoles.length ? 'ON_PARTIAL' : mode === 'mock' ? 'ON_MOCK' : 'ON_REPLAY';
      if (luna && missingRoles.length) {
        rows.push({id, state, metrics: null, missingRoles, responses: observations.length, coverage: observedSlots.size, expected: expectedSlots, applied: null});
        continue;
      }
      const ledger = runLadder(resting ? sessions : signalTape, policy, POINT_A.initialCapital, delay, undefined,
        {restingPenetrationBps: penetration, restingDepth}, luna ? ladderSupervisor(policy, accepted) : undefined);
      const applied = new Set((ledger.supervisorAudit ?? []).map(row => row.decisionId));
      for (const order of ledger.orders ?? []) {
        for (const decisionId of [order.priceDecisionId, order.decisionId, ...(order.pauseDecisionIds ?? [])]) {
          if (decisionId) applied.add(decisionId);
        }
      }
      for (const event of ledger.events) if (event.decisionId) applied.add(event.decisionId);
      rows.push({id, state, responses: luna ? observations.length : 0, applied: applied.size,
        appliedDecisionIds: [...applied], missingRoles: [],
        coverage: luna ? observedSlots.size : null, expected: luna ? expectedSlots : null,
        metrics: {...summarize(ledger), apiCostKrw: luna ? cost : 0,
          afterApiNet: luna && cost === null ? null : ledger.liquidatedNet - (luna ? cost : 0) / POINT_A.initialCapital * 100,
          submitted: ledger.orders?.length ?? null,
          filled: ledger.orders?.filter(order => order.status === 'FILLED').length ?? null},
        ledger: {policy, events: ledger.events, trades: ledger.trades, orders: ledger.orders}});
    }
  }
  return {schema: 'prism-swing-v4-study', ticker: source.ticker, scope, scenario, restingDepth,
    period: [sessions[0].date, sessions.at(-1).date], sessions: sessions.length, rows, audit,
    verdict: 'HOLD', reasons: ['INDEPENDENT_FORWARD_REQUIRED', 'CROSS_SYMBOL_VALIDATION_REQUIRED']};
}

export function compareRestingDepths(source) {
  const scenarios = [
    {slip: 20, delay: 0, penetration: 0},
    {slip: 30, delay: 0, penetration: 0},
    {slip: 50, delay: 0, penetration: 0},
    {slip: 20, delay: 1, penetration: 0},
    {slip: 20, delay: 0, penetration: 10},
  ];
  const evaluate = (restingDepth, scope) => scenarios.map(scenario => {
    const report = runV4Study(source, {restingDepth, scope, scenario});
    const base = report.rows.find(row => row.id === 'SIGNAL_OFF').metrics;
    const candidate = report.rows.find(row => row.id === 'PREORDER_OFF').metrics;
    return {scenario, deltaNetPct: candidate.afterApiNet - base.afterApiNet, base, candidate};
  });
  const ranked = [1, 2, 3, 7].map(depth => {
    const search = evaluate(depth, 'search');
    return {depth, search, worstDeltaNetPct: Math.min(...search.map(item => item.deltaNetPct))};
  }).sort((a, b) => b.worstDeltaNetPct - a.worstDeltaNetPct || a.depth - b.depth);
  const selected = ranked[0].depth;
  return {schema: 'prism-v4-depth-study', ticker: source.ticker, selected, ranked,
    validation: evaluate(selected, 'validation'), verdict: 'HOLD', historicalOnly: true};
}
