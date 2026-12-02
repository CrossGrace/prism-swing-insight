import {STRATEGIES} from './registry.mjs';

function strategySignal(id, bar, previous, policy) {
  switch (id) {
    case 'dipReversal':
      return bar.dip >= policy.dip && bar.rsi <= policy.rsi;
    case 'openingRangeBreakout':
      return bar.openingRangeHigh !== null && bar.close > bar.openingRangeHigh
        && (previous?.close ?? bar.open) <= bar.openingRangeHigh && bar.ema20 !== null && bar.close > bar.ema20;
    case 'priorFiveDayBreakout':
      return bar.priorFiveSessionHigh !== null && bar.close > bar.priorFiveSessionHigh
        && (previous?.close ?? bar.open) <= bar.priorFiveSessionHigh;
    case 'trendPullbackReclaim':
      return bar.dailyTrend && bar.ema20 !== null && bar.close > bar.ema20
        && previous?.close <= previous?.ema20;
    case 'connorsRsi2':
      return bar.connorsEntry;
    case 'donchianBreakout':
      return bar.channelEntry;
    case 'crabelNr7':
      return bar.close > bar.nr7High && (previous?.close ?? bar.nr7High) <= bar.nr7High;
    case 'volumeBreakout':
      return bar.openingRangeHigh !== null && bar.close > bar.openingRangeHigh
        && (previous?.close ?? bar.open) <= bar.openingRangeHigh && bar.ema20 !== null
        && bar.close > bar.ema20 && bar.relativeVolume !== null && bar.relativeVolume >= 1.5;
    default:
      return false;
  }
}

function entrySignal(bar, previous, policy, firstRetest) {
  if (policy.signalMode === 'retest') return firstRetest ? 'priorFiveDayBreakout' : null;
  if (policy.signalMode === 'breakout') {
    return strategySignal('priorFiveDayBreakout', bar, previous, policy) ? 'priorFiveDayBreakout' : null;
  }
  for (const strategy of STRATEGIES) {
    if (policy.strategies.includes(strategy.id) && strategySignal(strategy.id, bar, previous, policy)) {
      return strategy.id;
    }
  }
  return null;
}

// Cache only completed-bar signal flags. Replaying a different policy cannot change them.
const retestsBySession = new WeakMap();

export function firstRetestBars(session) {
  if (retestsBySession.has(session)) return retestsBySession.get(session);
  const result = new Set();
  const {bars} = session;
  let armed = false;
  for (const [index, bar] of bars.entries()) {
    const level = bar.priorFiveSessionHigh;
    if (level === null) continue;
    if (armed && bar.low <= level && bar.close > level) {
      result.add(bar);
      break;
    }
    if (armed && bar.close < level) armed = false;
    if (!armed && bar.minute % 5 === 4 && index >= 4 && bar.minute - bars[index - 4].minute === 4
        && (bars[index - 5]?.close ?? bars[index - 4].open) <= level && bar.close > level) armed = true;
  }
  retestsBySession.set(session, result);
  return result;
}

function exitSignal(bar, position) {
  if (position?.strategy === 'connorsRsi2' && bar.connorsExit) return 'CONNORS_SMA5_EXIT';
  if (position?.strategy === 'donchianBreakout' && bar.channelExit) return 'DONCHIAN_LOW_EXIT';
  if (position?.strategy === 'crabelNr7' && bar.close < position.nr7Low) return 'NR7_LOW_EXIT';
  return null;
}

// The replay loop applies fills and risk independently from the signal provider.
export const ruleDecisionProvider = Object.freeze({
  entry({bar, previous, policy, firstRetest}) {
    const strategy = entrySignal(bar, previous, policy, firstRetest);
    return strategy ? {strategy, nr7Low: bar.nr7Low} : null;
  },
  exit({bar, position}) {
    return exitSignal(bar, position);
  },
});
