import {ruleDecisionProvider} from './strategy.mjs';

const minuteKey = (date, time) => date + 'T' + time;
const recordKey = (timestamp, lane) => timestamp + ':' + lane;

function validTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3])[0-5]\d00$/.test(value)) return false;
  const date = value.slice(0, 10);
  const parsed = new Date(date);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

/** Reapply timestamped entry vetoes using the same fills and mandatory exits as rule replay. */
export function recordedEntryDecisionProvider(records) {
  const vetoes = new Set();
  for (const {date, time, availableAt, lane, decision} of records) {
    const timestamp = minuteKey(date, time);
    const key = recordKey(timestamp, lane);
    if (!validTimestamp(timestamp) || !validTimestamp(availableAt) || availableAt > timestamp
        || !['standard', 'breakout', 'retest'].includes(lane) || decision !== 'VETO' || vetoes.has(key)) {
      throw new Error('Invalid, duplicate, or future recorded entry decision.');
    }
    vetoes.add(key);
  }
  return Object.freeze({
    entry(snapshot) {
      const rule = ruleDecisionProvider.entry(snapshot);
      const key = recordKey(minuteKey(snapshot.date, snapshot.bar.time), snapshot.policy.signalMode);
      return vetoes.has(key) ? null : rule;
    },
    exit: ruleDecisionProvider.exit,
  });
}
