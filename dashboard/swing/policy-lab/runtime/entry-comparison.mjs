import {prepareReplay} from './market.mjs';
import {replay} from './replay.mjs';
import {ruleDecisionProvider} from './strategy.mjs';
import {summarize} from './study.mjs';

function instant(value) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
  return Date.parse(value);
}

// Compare only decisions recorded before the actual simulated fill. A later historical
// observation can explain a trade but can never change either ledger.
export function compareEntryTraces(source, policy, traces, executionDelayMinutes = 0) {
  if (source.ticker !== '010060' || policy.entryMode === 'capitalLadder' || !Array.isArray(traces)) {
    throw new Error('Provide OCI rule-entry data and an array of shadow observations.');
  }
  const {validation} = prepareReplay(source);
  const decisions = new Map();
  const requestIds = new Set();
  for (const trace of traces) {
    if (trace?.mode !== 'shadow' || !/^[a-f0-9]{64}$/.test(trace.request_id) || requestIds.has(trace.request_id)) {
      throw new Error('Invalid or duplicate trace identity.');
    }
    requestIds.add(trace.request_id);
    if (trace.status !== 'OBSERVED' || trace.opinion?.role !== 'ENTRY') continue;
    const opinion = trace.opinion;
    const match = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3])([0-5]\d)00$/.exec(opinion.snapshot_id);
    if (!match) throw new Error('Invalid entry snapshot ID.');
    const asOf = Date.parse(match[1] + 'T' + match[2] + ':' + match[3] + ':00+09:00') + 60_000;
    const received = instant(trace.completed_at);
    const requested = instant(trace.requested_at);
    if (opinion.ticker !== source.ticker || !Number.isFinite(asOf) || instant(opinion.as_of) !== asOf
        || instant(trace.snapshot_as_of) !== asOf || !(requested >= asOf && received >= requested)
        || !['APPROVE', 'WAIT', 'UNKNOWN', 'VETO'].includes(opinion.decision)) {
      throw new Error('Invalid entry trace or observation time.');
    }
    const key = opinion.snapshot_id + '/' + (opinion.strategy_id ?? '*');
    if (decisions.has(key)) throw new Error('Duplicate decision for entry snapshot and strategy.');
    decisions.set(key, {received, decision: opinion.decision});
  }
  const coverage = {attempts: 0, timely: 0, late: 0, missing: 0, vetoes: 0};
  const provider = {...ruleDecisionProvider, allowEntryFill({snapshotId, strategy, date, minute}) {
    coverage.attempts++;
    const open = Date.parse(date + 'T00:00:00+09:00') + minute * 60_000;
    const matches = [decisions.get(snapshotId + '/' + strategy), decisions.get(snapshotId + '/*')].filter(Boolean);
    if (!matches.length) {
      coverage.missing++;
      return true;
    }
    const available = matches.filter(row => row.received <= open);
    if (!available.length) {
      coverage.late++;
      return true;
    }
    coverage.timely++;
    if (available.some(row => row.decision === 'VETO')) {
      coverage.vetoes++;
      return false;
    }
    return true;
  }};
  const evaluate = provider => summarize(replay(validation, policy, 10_000_000, provider, {executionDelayMinutes}));
  return {testing: [validation[0].date, validation.at(-1).date], executionDelayMinutes,
    rules: evaluate(ruleDecisionProvider), recordedVetoes: evaluate(provider), coverage};
}
