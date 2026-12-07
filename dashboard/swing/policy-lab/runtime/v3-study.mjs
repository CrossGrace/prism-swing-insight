import {LADDER_DEFAULTS, RESTING_DEFAULTS, runLadder} from '../capital-ladder.mjs';
import {BENCHMARK_CAPITAL, FIXED, SCENARIOS, ARMS} from './v3-terms.mjs';
import {validatePolicy} from './contracts.mjs';
import {campaignExcursions} from './excursions.mjs';
import {prepareReplay} from './market.mjs';
import {replay} from './replay.mjs';
import {summarize, walkForward} from './study.mjs';
import {activeDecision, decisionTimeline, experienceTimeline, marketRules} from './v3-decisions.mjs';
import {marketTimeline, openTime, priorVolatility, timestamp} from './v3-market.mjs';

export {ARMS, SCENARIOS} from './v3-terms.mjs';

export function v3Supervisors(ticker, sample, atr, accepted, enabled, useRules, policy = FIXED) {
  const {market, buy, sell, memory} = enabled;
  const snapshotCache = new Map();
  function current(date, minute) {
    const at = openTime(date, minute);
    if (!snapshotCache.has(at)) snapshotCache.set(at, sample(at, ticker));
    return snapshotCache.get(at);
  }
  function action(role, date, minute, active) {
    return active ? activeDecision(accepted, role, !!memory, openTime(date, minute)) : null;
  }
  function marketMode(date, minute) {
    const opinion = action('market', date, minute, market);
    if (useRules) {
      const kind = marketRules(current(date, minute));
      if (kind === 'PAUSE' || !opinion || opinion.action === 'KEEP') return {action: kind, id: 'RULE_' + kind};
    }
    return opinion;
  }
  return {
    order(date, minute) {
      const volatility = atr.get(date) ?? null;
      const first = volatility === null ? policy.entryDip : Math.max(3, Math.min(6, volatility));
      const step = volatility === null ? policy.addStepPct : Math.max(0.5, Math.min(1.5, volatility / 5));
      const widening = [marketMode(date, minute), action('buy', date, minute, buy)]
        .find(row => row?.action === 'WIDEN');
      const dip = first + policy.entryDip - RESTING_DEFAULTS.entryDip;
      const spacing = step + policy.addStepPct - LADDER_DEFAULTS.addStepPct;
      const adjustedDip = volatility === null ? first : Math.max(0.01, dip);
      const adjustedStep = volatility === null ? step : Math.max(0.01, spacing);
      return {entryDip: widening ? Math.min(99, adjustedDip * 1.25, Math.max(7, adjustedDip)) : adjustedDip,
        spacing: widening ? adjustedStep * 1.25 : adjustedStep, id: widening?.id};
    },
    buy(date, minute) {
      const opinions = [marketMode(date, minute), action('buy', date, minute, buy)];
      const pause = opinions.find(row => row?.action === 'PAUSE');
      if (pause) return {action: 'PAUSE', requestId: pause.id};
      const reduce = opinions.find(row => row?.action === 'REDUCE');
      return reduce ? {action: 'REDUCE', reduction: 3, requestId: reduce.id} : null;
    },
    exit(date, minute) {
      const opinion = action('sell', date, minute, sell);
      return opinion?.action === 'TIGHTEN' ? {id: opinion.id, targets: [2.5, 5, 7.5], trailingPct: 2} : null;
    },
  };
}

function checkLedgers({events, orders}, policy) {
  const invalidEvents = events.filter(row => row.cash < -0.01 || row.sharesHeld < 0 || row.shares < 1
      || (policy.maxPositionShares && row.sharesHeld > policy.maxPositionShares)).length;
  const invalidOrders = (orders ?? []).filter(row => row.stage > 7
      || (row.status === 'FILLED' && row.fillPrice > row.limit + 1e-8)).length;
  return invalidEvents + invalidOrders;
}

function metrics(result, policy, context, costKrw) {
  const {events, trades, orders, dailyEquity} = result;
  const realized = events.reduce((sum, row) => sum + row.realizedPnl, 0);
  const winner = trades.reduce((best, row) => {
    const pnl = events.filter(event => event.campaignId === row.id && event.side === 'sell')
      .reduce((value, event) => value + event.realizedPnl, 0);
    return Math.max(best, pnl);
  }, 0);
  const changed = new Set(events.map(row => row.decisionId).filter(Boolean));
  for (const order of orders ?? []) {
    for (const id of [order.priceDecisionId, order.decisionId, ...(order.pauseDecisionIds ?? [])]) {
      if (id) changed.add(id);
    }
  }
  return {...summarize(result), apiCostKrw: costKrw,
    afterApiNet: costKrw === null ? null : result.liquidatedNet - costKrw / BENCHMARK_CAPITAL * 100,
    tradesAfterBestWinnerKrw: realized - winner, fills: events.length,
    orders: orders?.length ?? null, filledOrders: orders?.filter(row => row.status === 'FILLED').length ?? null,
    violations: checkLedgers(result, policy), affectedDecisions: [...changed],
    occupiedPct: result.occupiedPct, maxExposurePct: result.maxExposure,
    excursions: campaignExcursions(context, events), dailyEquity};
}

function scenarioRun(sessions, scenario, arm, state, excluded = null, capture = false) {
  const {ticker, sample, atr, accepted, audit, coverage} = state;
  const {slip, delay, penetration, offline = false} = scenario;
  const policy = validatePolicy({...arm.policy, slip});
  const armRoles = ['market', 'buy', 'sell'].filter(role => arm[role]);
  const windowAudit = audit.filter(row => {
    const sent = timestamp(row.reportAt);
    const bounds = coverage.days.get(kstDate(sent));
    return armRoles.includes(row.role) && row.usesMemory === !!arm.memory
      && bounds && sent >= bounds[0] && sent < bounds[1];
  });
  const windowDecisions = offline ? [] : accepted.filter(row => {
    const bounds = coverage.days.get(kstDate(row.sent));
    return row.id !== excluded && bounds && row.sent >= bounds[0] && row.completed < bounds[1];
  });
  const costs = windowAudit.filter(row => row.id !== excluded).map(row => row.apiCostKrw);
  const apiCost = !armRoles.length ? 0 : costs.length && costs.every(Number.isFinite) ? costs.reduce((a, b) => a + b, 0) : null;
  const inTime = new Set(windowDecisions.map(({id}) => id));
  const observed = windowAudit.filter(row => row.status === 'OBSERVED' && inTime.has(row.id));
  const missingRoles = armRoles.filter(role => !observed.some(row => row.role === role));
  const comparable = !missingRoles.length && (!arm.rules || coverage.daysWithIndex > 0);
  const result = arm.adaptive
    ? runLadder(sessions, policy, BENCHMARK_CAPITAL, delay, undefined, {restingPenetrationBps: penetration},
      v3Supervisors(ticker, sample, atr, windowDecisions, arm, arm.rules))
    : replay(sessions, policy, BENCHMARK_CAPITAL, undefined, {
      executionDelayMinutes: delay, ladderResearch: arm.id === 'M11' ? {signalHoldDays: 3}
        : {restingPenetrationBps: penetration},
    });
  return {id: scenario.id, status: offline && armRoles.length ? 'FAILOVER' : comparable ? 'REPLAYED' : 'INSUFFICIENT_INPUT',
    missingRoles, observed: observed.length, failed: windowAudit.length - observed.length,
    ...metrics(result, policy, sessions, offline ? null : apiCost),
    ...(capture && comparable ? {ledger: {
      policy, events: result.events, trades: result.trades, orders: result.orders,
      metrics: Object.fromEntries(['liquidatedNet', 'drawdown', 'shares', 'cash', 'stockValue', 'endingEquity',
        'realizedPnl', 'unrealizedPnl', 'win', 'averageWin', 'averageLoss', 'payoffRatio', 'initialCapital']
        .map(key => [key, result[key]])),
    }} : {})};
}

function kstDate(at) {
  return Number.isFinite(at) ? new Date(at + 9 * 3600000).toISOString().slice(0, 10) : null;
}

function windowStudy(sessions, state, arms, ledgerArm) {
  const days = new Map(sessions.map(({date, bars}) => [date, [openTime(date, 8 * 60), openTime(date, bars.at(-1).minute + 1)]]));
  const regimeAudits = sessions.map(({date, bars, sessionStartMinute}) => {
    const open = openTime(date, sessionStartMinute);
    // At the opening order, in-session index candles have not completed yet.
    const samples = [open, ...bars.filter(bar => bar.minute % 15 === 0).map(bar => openTime(date, bar.minute + 1))]
      .map(at => state.sample(at, state.ticker));
    const regimes = [...new Set(samples.map(({regime}) => regime).filter(regime => regime !== 'MISSING'))];
    return {date, regimes, intraday: samples.some(row => row.marketBasis === 'INTRADAY'), opening: samples[0], latest: samples.at(-1)};
  });
  const coverage = {days, daysWithIndex: regimeAudits.filter(day => day.regimes.length).length};
  const local = {...state, coverage};
  const rows = arms.map(arm => ({
    id: arm.id, label: arm.label, scenarios: SCENARIOS.map(scenario => scenarioRun(sessions, scenario, arm, local, null,
      arm.id === ledgerArm && scenario === SCENARIOS[0])),
  }));
  const reference = rows.find(row => row.id === 'V3-E00').scenarios[0];
  for (const row of rows) {
    const candidate = row.scenarios[0];
    row.deltaVsAdaptive = candidate.status === 'REPLAYED' && candidate.afterApiNet !== null
      ? candidate.afterApiNet - reference.afterApiNet : null;
  }
  const joint = arms.find(arm => arm.id === 'V3-E05');
  const jointResult = rows.find(row => row.id === 'V3-E05')?.scenarios[0];
  const attribution = (jointResult?.affectedDecisions ?? []).slice(0, 30).map(id => {
    const excluded = scenarioRun(sessions, SCENARIOS[0], joint, local, id);
    return {id, marginalKrw: jointResult.netLiquidationValue - excluded.netLiquidationValue,
      method: 'ONE_DECISION_REMOVED'};
  });
  const regimes = Object.fromEntries([...new Set(regimeAudits.flatMap(row => row.regimes))]
    .map(regime => [regime, regimeAudits.filter(row => row.regimes.includes(regime)).length]));
  const regimePerformance = Object.fromEntries(Object.keys(regimes).map(regime => {
    const matching = new Set(regimeAudits.filter(row => row.regimes.includes(regime)).map(row => row.date));
    return [regime, rows.map(({id, scenarios}) => {
      const values = scenarios[0].dailyEquity;
      const daily = values.map((row, index) => matching.has(row.date) ? row.equity
        - (values[index - 1]?.equity ?? BENCHMARK_CAPITAL) : 0);
      return {id, pnlKrw: daily.reduce((sum, value) => sum + value, 0)};
    })];
  }));
  const latest = regimeAudits.at(-1).latest;
  return {period: [sessions[0].date, sessions.at(-1).date], sessions: days.size, daysWithIndex: coverage.daysWithIndex,
    daysWithIntradayIndex: regimeAudits.filter(row => row.intraday).length,
    timeline: regimeAudits.map(({date, opening, latest}) => ({
      date, opening: opening.regime, closing: latest.regime, basis: latest.marketBasis,
      evidence: Object.values(latest.evidence).map(({series, source, availableAt}) => ({series, source, availableAt})),
    })), regimes, regimePerformance, latest, rows, attribution};
}

export function runV3Study(source, {market = [], decisions = [], experience = [], disable = [], ledgerArm, jointRules = false} = {}) {
  const {ticker} = source;
  const {search, validation, barCount} = prepareReplay(source);
  const sample = marketTimeline(market);
  const memories = experienceTimeline(experience);
  const {accepted, audit} = decisionTimeline(decisions, ticker, sample, memories);
  const state = {ticker, sample, accepted, audit, atr: priorVolatility([...search, ...validation])};
  const arms = ARMS.filter(arm => !['market', 'buy', 'sell', 'memory'].some(role => arm[role] && disable.includes(role)))
    .map(arm => jointRules && arm.id === 'V3-E05' ? {...arm, rules: true} : arm);
  const windows = {search: windowStudy(search, state, arms), validation: windowStudy(validation, state, arms, ledgerArm)};
  const candidates = [3, 4, 5].flatMap(entryDip => [0.5, 0.75, 1.25].map(addStepPct => ({
    ...FIXED, id: `fixed-${entryDip}-${addStepPct}`, entryDip, addStepPct,
  })));
  const walk = search.length >= 17
    ? walkForward(source, candidates,
      {trainSessions: 12, testSessions: 5})
    : null;
  return {schema: 'prism-swing-v3', version: 1, ticker, barCount, windows, walk, audit,
    readiness: {verdict: 'HOLD', historicalOnly: true, prospectiveSessions: null,
      review: reviewV3(windows.validation),
      reasons: ['INDEPENDENT_FORWARD_EVIDENCE_REQUIRED',
        ...(accepted.some(row => row.status === 'OBSERVED') ? [] : ['LUNA_OBSERVATIONS_MISSING']),
        ...(windows.validation.daysWithIndex ? [] : ['MARKET_COVERAGE_MISSING'])]}};
}

function reviewV3(validation) {
  const baseline = validation.rows.find(row => row.id === 'M11').scenarios[0];
  const candidate = validation.rows.find(row => row.id === 'V3-E05')?.scenarios[0];
  const net = candidate?.status === 'REPLAYED' ? candidate.afterApiNet : null;
  return {
    aboveM11: net === null ? null : net > baseline.afterApiNet,
    positiveLunaDelta: net === null ? null : validation.rows.find(row => row.id === 'V3-E05').deltaVsAdaptive > 0,
    drawdownWithinM11: net === null ? null : candidate.drawdown <= baseline.drawdown,
    profitFactorTarget: net === null || candidate.profitFactor === null ? null : candidate.profitFactor >= 1.5,
    testedRiskViolations: validation.rows.flatMap(row => row.scenarios).reduce((sum, row) => sum + row.violations, 0),
  };
}
