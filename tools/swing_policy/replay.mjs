// No broker, approval, or model calls. The source scope is fixed before opening OHLCV.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ingest } from '../../research/swing/archive.mjs';
import { baseline, simulate } from '../../research/swing/core.mjs';
import { changes } from '../pointb_compare.mjs';

const input = JSON.parse(readFileSync(0, 'utf8'));
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const round = x => Number.isFinite(x) ? +x.toFixed(4) : null;

function score(groups, signals, rules, cost) {
  const trades = [];
  let equity = 1, drawdown = 0, shares = 0;
  for (const days of groups) {
    const plans = days.map(day => {
      const op = baseline(day, {dip: rules.firstDip, targets: rules.targets});
      if (rules.aiFactor && day.answer) {
        if (day.answer.risk === 'HIGH' || day.answer.action === 'AVOID') op.status = 'WAIT';
        else op.entryDip *= day.answer.entryFactor;
      }
      op.spacing = rules.gap;
      op.weights = [...rules.weights, 0];
      if (rules.pattern && op.status === 'ALLOW') op.changes = changes(signals[day.date] ?? [], 'pattern');
      return op;
    });
    const result = simulate(days, plans, {cost, maxWeight: rules.maxInvested / 100,
      stopAfterSix: rules.stopAfterSix, emergencyStop: rules.emergencyStop});
    equity *= 1 + result.net / 100;
    drawdown = Math.max(drawdown, result.dd);
    trades.push(...result.trades);
    shares = result.shares;
  }
  const wins = trades.filter(t => t.net > 0), losses = trades.filter(t => t.net < 0);
  const mean = rows => rows.reduce((s, t) => s + t.net, 0) / rows.length;
  const win = mean(wins), loss = mean(losses);
  return {result:{trades: trades.length, wins: wins.length, avgWin: round(win), avgLoss: round(loss),
    payoff: round(-win / loss), net: round(100 * (equity - 1)), maxDrawdown: round(drawdown)}, shares};
}

function replay() {
  if (input.day) {
    const day = input.day;
    const compare = rules => score([[day]], {[day.date]: day.signals}, rules, 1);
    return {date: day.date, baseline: compare(input.base), candidate: compare(input.rules)};
  }
  const days = ingest(input.archive, 'development-v2').sets['010060'].learn;
  const signals = JSON.parse(readFileSync(input.signals, 'utf8'));
  const groups = [];
  let group;
  // Reproduce the submitted selection protocol including its disclosed intraday gaps.
  for (const day of days) {
    if (!day.priorCompleteClose || !day.bars.length || day.bars.at(-1).minute !== day.continuousLast) {
      group = null;
      continue;
    }
    if (!group) groups.push(group = []);
    group.push(day);
  }
  const all = groups.flat();
  return {from: all[0].date, to: all.at(-1).date, sessions: all.length,
    dataHash: hash([groups, signals]), gapDays: all.filter(d => d.missing).length,
    result: score(groups, signals, input.rules, 1).result,
    doubleCost: score(groups, signals, input.rules, 2).result};
}
console.log(JSON.stringify(replay()));
