import {prepareReplay} from './market.mjs';
import {replay} from './replay.mjs';
import {validatePolicy} from './contracts.mjs';
import {campaignExcursions} from './excursions.mjs';

export function summarize(result) {
  const wins = result.trades.filter(trade => trade.net > 0);
  const losses = result.trades.filter(trade => trade.net < 0);
  const grossProfit = wins.reduce((total, trade) => total + trade.net, 0);
  const grossLoss = losses.reduce((total, trade) => total - trade.net, 0);
  return {
    completed: result.trades.length, wins: wins.length, losses: losses.length,
    averageWin: result.averageWin, averageLoss: result.averageLoss, payoffRatio: result.payoffRatio,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    liquidatedNet: result.liquidatedNet, drawdown: result.drawdown,
    netLiquidationValue: result.netLiquidationValue,
  };
}

function evaluate(sessions, policy, capital, withExcursions = false) {
  const result = replay(sessions, policy, capital);
  const metrics = summarize(result);
  return withExcursions ? {...metrics, excursions: campaignExcursions(sessions, result.events)} : metrics;
}

function viewOf(source, lastSession) {
  const sessions = source.sessions.slice(0, lastSession + 1);
  const prepared = prepareReplay({...source, sessions, validationStart: sessions[1][0]});
  return [...prepared.search, ...prepared.validation];
}

/**
 * Select among declared policies on each trailing training window. Evaluate the
 * winner on the following disjoint window, with a fresh account for every run.
 * Sessions at or after holdoutStart are excluded from both windows.
 */
export function walkForward(source, policies, {
  trainSessions, testSessions, holdoutStart = source.validationStart,
  minimumTrades = 2, initialCapital = 10_000_000,
}) {
  if (![trainSessions, testSessions, minimumTrades].every(value => Number.isInteger(value) && value > 0)
      || !Array.isArray(policies) || !policies.length || policies.length > 216) {
    throw new Error('Provide positive train/test lengths and 1–216 candidate policies.');
  }
  if (trainSessions < 2 || !Number.isSafeInteger(initialCapital) || initialCapital <= 0) {
    throw new Error('Provide at least two training sessions and a positive integer initial capital.');
  }
  if (!Array.isArray(source.sessions) || source.sessions.length > 150) {
    throw new Error('Invalid minute dataset sessions.');
  }
  const dates = source.sessions.map(session => session?.[0]);
  if (dates.some((date, index) => typeof date !== 'string' || (index && date <= dates[index - 1]))) {
    throw new Error('Minute dataset dates must be strictly chronological.');
  }
  const holdout = dates.indexOf(holdoutStart);
  const locked = dates.findIndex(date => date >= source.validationStart);
  if (locked < 0 || holdout > locked) throw new Error('The dataset holdout cannot be moved later.');
  if (holdout < trainSessions + testSessions) {
    throw new Error('The holdout must start on a known session after at least one complete fold.');
  }
  const candidates = policies.map(validatePolicy);
  if (candidates.some(policy => typeof policy.id !== 'string' || !policy.id)
      || new Set(candidates.map(policy => policy.id)).size !== candidates.length) {
    throw new Error('Each candidate needs a unique policy ID.');
  }

  const folds = [];
  for (let testStart = trainSessions; testStart + testSessions <= holdout; testStart += testSessions) {
    const trainStart = testStart - trainSessions;
    const testEnd = testStart + testSessions - 1;
    const training = viewOf(source, testStart - 1).slice(trainStart);
    const scores = candidates.map(policy => ({
      policy, metrics: evaluate(training, policy, initialCapital),
    })).sort((a, b) => b.metrics.liquidatedNet - a.metrics.liquidatedNet
      || a.metrics.drawdown - b.metrics.drawdown);
    const winner = scores.find(({metrics}) => metrics.completed >= minimumTrades);
    const testing = winner ? viewOf(source, testEnd).slice(testStart) : [];
    folds.push({
      training: [source.sessions[trainStart][0], source.sessions[testStart - 1][0]],
      testing: [source.sessions[testStart][0], source.sessions[testEnd][0]],
      candidates: scores.map(({policy, metrics}) => ({id: policy.id, metrics})),
      selectedId: winner?.policy.id ?? null,
      validation: winner ? evaluate(testing, winner.policy, initialCapital, true) : null,
    });
  }
  return {holdoutStart, trainSessions, testSessions, minimumTrades, initialCapital, folds};
}

export function costStress(sessions, inputPolicy, initialCapital, scenarios) {
  const policy = validatePolicy(inputPolicy);
  return scenarios.map(({fee = policy.fee, tax = policy.tax, slip = policy.slip}) => ({
    fee, tax, slip, metrics: evaluate(sessions, {...policy, fee, tax, slip}, initialCapital),
  }));
}

export function slippageStress(sessions, policy, initialCapital, basisPoints = [10, 20, 30, 50]) {
  return costStress(sessions, policy, initialCapital, basisPoints.map(slip => ({slip})));
}

export function executionDelayStress(sessions, policy, initialCapital, delays = [0, 1, 2, 5]) {
  return delays.map(executionDelayMinutes => ({
    executionDelayMinutes,
    metrics: summarize(replay(sessions, policy, initialCapital, undefined, {executionDelayMinutes})),
  }));
}
