// No broker, approval, or model calls. The source scope is fixed before opening OHLCV.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ingest } from '../../research/swing/archive.mjs';
import { baseline, simulate } from '../../research/swing/core.mjs';
import { plan } from '../../tools/pointb_session.mjs';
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
        // Match replayMarked in tools/oci_r4.mjs. WAIT keeps the Point A ladder.
        plan(day.answer, day.ids);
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
  if (input.days) {
    const signals = Object.fromEntries(input.days.map(d => [d.date, d.signals]));
    const compare = rules => score([input.days], signals, rules, 1);
    return {date: input.days.at(-1).date, baseline: compare(input.base), candidate: compare(input.rules)};
  }
  const days = ingest(input.archive, 'development-v2').sets['010060'].learn;
  const raw = readFileSync(input.signals);
  // Pin the authorized development signal export before parsing any signals.
  if (createHash('sha256').update(raw).digest('hex') !==
      'b2aa8f3a2875110b89362e99e532379bf5d9418c9d4a70dbb256c98f2cb07217') throw Error('SIGNAL_SCOPE');
  const signals = JSON.parse(raw);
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
