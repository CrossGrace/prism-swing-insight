import {prepareReplay, TICKERS} from '../dashboard/swing/policy-lab/replay.mjs';
import {orderPlanPolicy, runOrderPlanReplay} from '../dashboard/swing/policy-lab/runtime/order-plans.mjs';
import {runLadder} from '../dashboard/swing/policy-lab/capital-ladder.mjs';
import {generateOrderPlan, statefulPlanVersion} from './agent_order_plans.mjs';
import {generateAgentDecision} from './agent_daily_decisions.mjs';

export const STATEFUL_RESEARCH = Object.freeze({fixedSessionOrders: true, frozenQuantity: true, volumeParticipation: 0.05});
export async function statefulSimulation(source, input, {store, key, generate = generateOrderPlan, generateA1 = generateAgentDecision, progress = () => {}}) {
  if (!TICKERS.has(input.ticker) || source.ticker !== input.ticker || !/^[0-9a-f]{64}$/.test(input.datasetId ?? '') || !Number.isSafeInteger(input.initialCapital) || input.initialCapital <= 0) throw new Error('Invalid simulation input');
  const policy = orderPlanPolicy(input.policy);
  const data = prepareReplay(source);
  const all = [...data.search, ...data.validation];
  const first = all.findIndex(s => s.date === input.start), last = all.findIndex(s => s.date === input.end);
  if (first < 0 || last < first) throw new Error('Invalid trading range');
  const sessions = all.slice(first, last + 1);
  if (sessions.some(s => !s.complete || !(s.priorCompleteClose > 0))) throw new Error('Strict replay requires complete sessions and prior close: ' + sessions.filter(s => !s.complete || !(s.priorCompleteClose > 0)).map(s => s.date).join(', '));
  const capital = input.initialCapital, records = [], versions = new Map(), plans = new Map();
  const resting = {...policy, entryMode: 'restingLadder', maxHoldDays: policy.entryMode === 'capitalLadder' ? policy.signalHoldDays ?? policy.maxHoldDays : policy.maxHoldDays};
  const research = {...STATEFUL_RESEARCH, restingDepth: policy.restingDepth ?? 7};
  let state = {cash: capital, shares: 0, averageBuy: null, stage: 0, exitStage: 0, campaignBudget: capital, ladderAnchor: null, entryDate: null, holdingDays: 0};
  for (let i = 0; i < sessions.length; i++) {
    const {date, priorCompleteClose} = sessions[i];
    const portfolioState = {...state, priorClose: priorCompleteClose};
    await generateA1({store, key, ticker: input.ticker, date, mode: 'retrospective'});
    const row = await generate({store, key, ticker: input.ticker, date, mode: 'retrospective', policy, portfolioState, datasetId: input.datasetId});
    const version = statefulPlanVersion(policy, input.datasetId, portfolioState);
    if (row.version !== version || JSON.stringify(row.opinion.portfolioState) !== JSON.stringify(portfolioState)) {
      // jsonb does not preserve property order.
      const normalize = value => JSON.stringify(Object.entries(value ?? {}).sort());
      if (row.version !== version || normalize(row.opinion.portfolioState) !== normalize(portfolioState)) throw new Error('State cache mismatch: ' + date);
    }
    versions.set(date, version); records.push(row);
    const {ledger, comparison} = runOrderPlanReplay(input.ticker, sessions.slice(0, i + 1), policy, capital, 'retrospective', day => versions.get(day), records, {strict: true, stateful: true});
    for (const entry of comparison.records) plans.set(entry.target_date, entry);
    // Re-use the same engine for prefix replay. No current or later bars enter the model request.
    runLadder(sessions.slice(0, i + 1), resting, capital, 0, undefined, research, {
      order(day) { const p = plans.get(day); return {...p.adjustment, id: p.version, skip: p.opinion.action !== 'ALLOW'}; },
      exit(day) { const p = plans.get(day); return {targets: p.adjustment.targets, id: p.version}; },
      sessionClose(day, next) { if (day === date) state = next; },
    });
    if (Math.abs(state.cash - ledger.cash) > 1e-6 || state.shares !== ledger.shares) throw new Error('Prefix accounting mismatch: ' + date);
    await progress({date, done: i + 1, total: sessions.length});
  }
  const {ledger, comparison} = runOrderPlanReplay(input.ticker, sessions, policy, capital, 'retrospective', day => versions.get(day), records, {strict: true, stateful: true});
  const {trades, events, orders, ...metrics} = ledger;
  return {summary: {ticker: input.ticker, name: policy.name + ' · Agentic L4 stateful', start: input.start, end: input.end, scope: 'all', count: trades.length, net: metrics.liquidatedNet}, result: {version: 2, policy, datasetId: input.datasetId, metrics, trades, events, orders, series: sessions.map(({date,bars})=>[date,bars.map(({time,open,high,low,close,volume,vwap,ema20})=>[time,open,high,low,close,volume,vwap,ema20])]), orderPlanComparison: comparison}};
}
