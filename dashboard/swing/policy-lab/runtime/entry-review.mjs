import {validatePolicy} from './contracts.mjs';
import {replay} from './replay.mjs';
import {ruleDecisionProvider} from './strategy.mjs';

const key = (date, time) => date + 'T' + time;

function completedAt(date, minute) {
  return new Date(Date.parse(date) + (minute + 1) * 60_000).toISOString().slice(0, 19) + '+09:00';
}

function summarizeBars(date, bars, availableAt) {
  const first = bars[0];
  const last = bars.at(-1);
  return {
    id: date + ':' + first.time + ':' + last.time, complete: true, available_at: availableAt,
    open: first.open, high: Math.max(...bars.map(bar => bar.high)), low: Math.min(...bars.map(bar => bar.low)),
    close: last.close, volume: bars.reduce((total, bar) => total + bar.volume, 0),
  };
}

function hasCompleteGroup(bars, index, size) {
  const last = bars[index];
  return index >= size - 1 && last.minute % size === size - 1
    && last.minute - bars[index - size + 1].minute === size - 1;
}

/** Build analysis-only entry requests from the rule ledger and completed 15-minute intervals. */
export function* entryReviewSnapshots(sessions, inputPolicy, initialCapital, cutoff) {
  if (!Number.isFinite(Date.parse(cutoff)) || !/(?:Z|[+-]\d{2}:\d{2})$/.test(cutoff)) {
    throw new Error('An explicit observation cutoff with timezone is required.');
  }
  const policy = validatePolicy(inputPolicy);
  const bounded = sessions.map(session => ({
    ...session,
    bars: session.bars.filter(bar => Date.parse(completedAt(session.date, bar.minute)) <= Date.parse(cutoff)),
  })).filter(session => session.bars.length);
  if (!bounded.length) return;
  const triggered = new Map();
  const provider = {
    entry(snapshot) {
      const intent = ruleDecisionProvider.entry(snapshot);
      if (intent) {
        const id = key(snapshot.date, snapshot.bar.time);
        const strategies = triggered.get(id) ?? new Set();
        strategies.add(intent.strategy);
        triggered.set(id, strategies);
      }
      return intent;
    },
    exit: ruleDecisionProvider.exit,
  };
  replay(bounded, policy, initialCapital, provider, {observeTerminalSignal: true});
  const minutes = [];
  const fiveMinutes = [];
  const daily = [];
  for (const session of bounded) {
    const {date, bars} = session;
    for (const [index, bar] of bars.entries()) {
      const asOf = completedAt(date, bar.minute);
      minutes.push(summarizeBars(date, [bar], asOf));
      if (minutes.length > 30) minutes.shift();
      if (hasCompleteGroup(bars, index, 5)) {
        fiveMinutes.push(summarizeBars(date, bars.slice(index - 4, index + 1), asOf));
        if (fiveMinutes.length > 24) fiveMinutes.shift();
      }
      const id = key(date, bar.time);
      const strategies = triggered.get(id);
      const proactive = hasCompleteGroup(bars, index, 15);
      if (strategies || proactive) {
        yield {
          ticker: '010060', role: 'ENTRY', snapshot_id: id, as_of: asOf,
          review_triggers: [...(strategies ? ['RULE_SIGNAL'] : []), ...(proactive ? ['FIFTEEN_MINUTE'] : [])],
          strategy_ids: [...new Set([...(strategies ?? []), ...(proactive ? policy.strategies : [])])],
          minute_bars: [...minutes], five_minute_bars: [...fiveMinutes], daily_bars: [...daily],
        };
      }
    }
    const last = bars.at(-1);
    if (session.complete && [919, 979].includes(last.minute)) {
      daily.push(summarizeBars(date, bars, completedAt(date, last.minute)));
      if (daily.length > 60) daily.shift();
    }
  }
}
