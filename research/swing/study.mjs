import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { locate } from '../../tools/db1_locate.mjs';
import { ingest, codes, segments, usable } from './archive.mjs';
import { capital, simulate, R4, S1, baseline } from './core.mjs';
import { mean, trend, observations, predict } from './patterns.mjs';
import { parity, verify } from './reference.mjs';

export const stresses = {
  double: { cost: 2 },
  tick1: { ticks: 1 },
  tick2: { ticks: 2 },
  tick3: { ticks: 3 },
  delay12: { delay: 12 },
  delay30: { delay: 30 },
  volume1: { participation: 0.01 },
};
export const options = {
  fixed6: {},
  fixed7: {},
  fixed8: {},
  fixed10: {},
  volatility: {},
  downtrend: {},
  loss7: { loss: 0.07 },
  exposure60: { maxWeight: 0.6 },
  day3: {},
  staged: {},
  trailing: { trail: true },
  overnight30: { overnight: 0.3 },
};
export const random = () => {
  let seed = 20261222;
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
};
export function shuffled(values, rand) {
  const xs = [...values];
  for (let i = xs.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [xs[i], xs[j]] = [xs[j], xs[i]];
  }
  return xs;
}
export function percentiles(xs) {
  xs.sort((a, b) => a - b);
  return xs.length
    ? {
        n: xs.length,
        p025: xs[Math.floor(0.025 * xs.length)],
        median: xs[Math.floor(0.5 * xs.length)],
        p95: xs[Math.floor(0.95 * xs.length)],
        p975: xs[Math.floor(0.975 * xs.length)],
      }
    : null;
}
export function uncertainty(rows, field, date) {
  const groups = Object.values(Object.groupBy(rows, (x) => x[date]));
  if (groups.length < 2) return null;
  const rand = random();
  const samples = Array.from({ length: 2000 }, () => {
    let n = 0,
      sum = 0;
    for (let i = 0; i < groups.length; i++) {
      for (const item of groups[Math.floor(rand() * groups.length)]) {
        n++;
        sum += item[field];
      }
    }
    return sum / n;
  });
  return { dates: groups.length, ...percentiles(samples) };
}
export function summary(run) {
  const { net, dd, trades, shares, limited, exposure } = run;
  const wins = trades.filter((t) => t.net > 0),
    losses = trades.filter((t) => t.net < 0);
  const avgWin = mean(wins.map((t) => t.net)),
    avgLoss = mean(losses.map((t) => t.net));
  return {
    net,
    dd,
    n: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? (100 * wins.length) / trades.length : null,
    avgWin,
    avgLoss,
    payoff: avgLoss && avgWin ? -avgWin / avgLoss : null,
    shares,
    limited,
    exposure,
  };
}
function detail(run) {
  const { trades, curve } = run;
  const monthly = {};
  let initial = capital;
  for (const [month, days] of Object.entries(Object.groupBy(curve, (d) => d.date.slice(0, 7)))) {
    const end = days.at(-1).equity;
    monthly[month] = {
      days: days.length,
      net: 100 * (end / initial - 1),
      closed: trades.filter((t) => t.closed.startsWith(month)).length,
    };
    initial = end;
  }
  const best = trades.filter((t) => t.net > 0).sort((a, b) => b.pnl - a.pnl)[0];
  return {
    ...summary(run),
    monthly,
    withoutBest: best ? run.net - (100 * best.pnl) / capital : null,
    pnlMeanWonCI: uncertainty(trades, 'pnl', 'opened'),
    trades,
  };
}
export function strategy(name, policy, day, t) {
  const plan = baseline(day, policy);
  if (name.startsWith('fixed')) plan.entryDip = Number(name.slice(5));
  if (!t && ['volatility', 'downtrend'].includes(name)) return { ...plan, status: 'WAIT' };
  if (name === 'volatility') {
    plan.entryDip = Math.max(6, Math.min(10, t.vol * 2));
    plan.spacing = Math.max(0.5, Math.min(1.5, t.vol * 0.2));
  }
  if (name === 'downtrend' && t.below) plan.status = 'WAIT';
  if (['day3', 'trailing'].includes(name)) plan.targets = [];
  if (name === 'staged') plan.targets = [7, 9, 11];
  return plan;
}
function patternPlans(base, days, scores) {
  const byDate = Object.groupBy(scores, (x) => x.date);
  return days.map(({ date }, i) => {
    let active = false;
    const changes = [];
    for (const s of byDate[date] ?? []) {
      if (active === s.edge) continue;
      active = s.edge;
      changes.push({
        minute: s.at + 1,
        status: 'ALLOW',
        entryDip: active ? 6 : base[i].entryDip,
        spacing: 0.75,
        ceiling: s.close,
      });
    }
    return { ...base[i], changes };
  });
}

function controls(days, plans, scores, n, opts = {}) {
  const rand = random();
  const randomTime = [],
    shuffledPattern = [];
  for (let i = 0; i < 200; i++) {
    if (scores.length) {
      const perm = shuffled(
        scores.map((s) => s.edge),
        rand,
      );
      const changes = patternPlans(
        plans,
        days,
        scores.map((s, j) => ({ ...s, edge: perm[j] })),
      );
      shuffledPattern.push(simulate(days, changes).net);
    }
    if (n && n <= Math.floor(days.length / 3)) {
      // Leave three sessions between starts to avoid overlap. Uniform over
      // admissible date sets by sampling in the compressed calendar.
      const starts = shuffled(
        Array.from({ length: days.length - 2 * n }, (_, j) => j),
        rand,
      )
        .slice(0, n)
        .sort((a, b) => a - b)
        .map((j, k) => j + 2 * k);
      const randomPlans = plans.map((p, j) => ({
        ...p,
        randomMinute: starts.includes(j)
          ? days[j].bars[Math.floor(rand() * days[j].bars.length)].minute
          : null,
      }));
      const run = simulate(days, randomPlans, opts);
      if (run.trades.length === n) randomTime.push(run.net);
    }
  }
  return { randomTime: percentiles(randomTime), shuffledPattern: percentiles(shuffledPattern) };
}

const candidates = { price: {}, pattern: {}, ...options };

function plansFor(name, days, policy, features, signals) {
  if (name === 'pattern')
    return patternPlans(
      days.map((d) => baseline(d, policy)),
      days,
      signals,
    );
  return days.map((d, i) => strategy(name, policy, d, features[i]));
}

// A monthly choice is diagnostic only. The 70-trade deployment test still
// applies separately. Stable sorting preserves registration order on ties.
export function selectPrior(stats, shuffle95, policy) {
  const fallback = 'fixed' + policy.dip;
  const eligible = Object.keys(stats)
    .filter((name) => {
      const { net, dd, n } = stats[name];
      return net > 0 && dd <= 10 && n > 0;
    })
    .sort((a, b) => stats[b].net - stats[a].net || stats[a].dd - stats[b].dd || stats[b].n - stats[a].n);
  const fixedBest = eligible.find((name) => name.startsWith('fixed')) ?? fallback;
  const fixedNet = Object.keys(stats)
    .filter((name) => name.startsWith('fixed'))
    .map((name) => stats[name].net);
  const patternPass =
    Number.isFinite(shuffle95) &&
    fixedNet.length === 4 &&
    stats.pattern?.net > Math.max(shuffle95, ...fixedNet);
  if (!eligible.length) return { selected: fallback, reason: 'FIXED_DEFAULT', patternPass };
  if (eligible[0] === 'pattern' && !patternPass)
    return { selected: fixedBest, reason: 'FIXED_CONTROL', patternPass };
  return { selected: eligible[0], reason: 'PRIOR_RANK', patternPass };
}

export function rolling(days, policy, features, scores, pooled = true) {
  const months = [];
  // No outcome, maturity or later observation is visible to order construction.
  const signals = scores.map(({ date, at, edge, close }) => ({ date, at, edge, close }));
  let start = 0;
  for (const [month, test] of Object.entries(Object.groupBy(days, (d) => d.date.slice(0, 7)))) {
    const prior = days.slice(0, start);
    const trainSignals = signals.filter((s) => s.date.slice(0, 7) < month);
    const stats = {};
    let shuffle95 = null;
    if (prior.length) {
      for (const [name, opts] of Object.entries(candidates)) {
        if (name === 'pattern' && !pooled) continue;
        const plans = plansFor(name, prior, policy, features.slice(0, start), trainSignals);
        stats[name] = summary(simulate(prior, plans, opts));
      }
      if (pooled && trainSignals.length) {
        shuffle95 = controls(
          prior,
          prior.map((d) => baseline(d, policy)),
          trainSignals,
          0,
        ).shuffledPattern.p95;
      }
    }
    const choice = selectPrior(stats, shuffle95, policy);
    const testSignals = signals.filter((s) => s.date.slice(0, 7) === month);
    const plans = plansFor(
      choice.selected,
      test,
      policy,
      features.slice(start, start + test.length),
      testSignals,
    );
    const opts = candidates[choice.selected];
    months.push({
      month,
      trainThrough: prior.at(-1)?.date ?? null,
      trainDays: prior.length,
      training: stats,
      shuffle95,
      ...choice,
      from: test[0].date,
      through: test.at(-1).date,
      days: test.length,
      missingMinutes: test.reduce((n, d) => n + d.missing, 0),
      result: summary(simulate(test, plans, opts)),
      double: summary(simulate(test, plans, { ...opts, cost: 2 })),
    });
    start += test.length;
  }
  return { decisionEligible: false, reset: 'MONTHLY_FLAT', months };
}

export function trials(days, policy, features, scores, mode, pooled = true) {
  const results = {};
  const base = days.map((day) => baseline(day, policy));
  const withPattern = patternPlans(base, days, scores);
  const checks = { price: parity(days, base) };
  if (pooled) checks.pattern = parity(days, withPattern);
  for (const [name, opts] of Object.entries(candidates)) {
    if (name === 'pattern' && !pooled) continue;
    const plans = name === 'pattern' ? withPattern : plansFor(name, days, policy, features, scores);
    const run = simulate(days, plans, opts);
    const sensitivity = {};
    for (const [stress, params] of Object.entries(stresses)) {
      sensitivity[stress] = summary(simulate(days, plans, { ...opts, ...params }));
    }
    const reasons = ['SEALED_LOCKED', 'LONG_AND_FORWARD_NOT_COMBINED'];
    if (mode !== 'forward') reasons.push('FORWARD_PENDING');
    if (run.net <= 0) reasons.push('NONPOSITIVE_NET');
    if (
      mode === 'forward' &&
      features.some((f) => !f) &&
      ['volatility', 'downtrend', 'pattern'].includes(name)
    )
      reasons.push('FORWARD_WARMUP');
    if (run.dd > 10) reasons.push('DRAWDOWN');
    if (sensitivity.double.net <= 0) reasons.push('DOUBLE_COST');
    const stats = detail(run);
    const control = controls(
      days,
      plans.map((x) => ({ ...x, changes: [] })),
      name === 'pattern' ? scores : [],
      stats.n,
      opts,
    );
    if (!(control.randomTime?.n === 200 && run.net > control.randomTime.p95)) reasons.push('RANDOM');
    if (stats.n < 70) reasons.push('INSUFFICIENT_TRADES');
    if (!(stats.pnlMeanWonCI?.p025 > 0)) reasons.push('LOWER_BOUND');
    if (!(stats.withoutBest > 0)) reasons.push('WINNER_REMOVAL');
    if (!days.every(usable)) reasons.push('INCOMPLETE_MINUTES');
    results[name] = { ...stats, sensitivity, reasons, control };
  }
  const refs = results.pattern?.control ?? {};
  if (!pooled) {
    for (const row of Object.values(results)) row.reasons.push('SHUFFLED');
    return { from: days[0].date, through: days.at(-1).date, checks, refs, patternBetter: null, results };
  }
  const fixed = Math.max(...[6, 7, 8, 10].map((k) => results['fixed' + k].net));
  for (const row of Object.values(results)) {
    if (!(refs.shuffledPattern && row.net > refs.shuffledPattern.p95)) row.reasons.push('SHUFFLED');
  }
  const patternBetter =
    scores.length > 0 && results.pattern.net > fixed && results.pattern.net > refs.shuffledPattern.p95;
  if (!patternBetter) results.pattern.reasons.push('PATTERN_OFF');
  return { from: days[0].date, through: days.at(-1).date, checks, refs, patternBetter, results };
}

// Two hypothetical paths per daily bar. Repeating the low allows up to six
// distinct ladder fills. This approximation cannot certify minute fills.
export function longDaily(history, policy) {
  const missing = history.filter((d) => !d.close);
  if (missing.length) {
    // Never bridge a missing corporate-action day. Each contiguous run starts
    // flat and has its own 61-session warmup. Segments cannot enter combine().
    const segments = [];
    let run = [];
    for (const d of [...history, null]) {
      if (d?.close) {
        run.push(d);
        continue;
      }
      if (run.length >= 62)
        segments.push({
          from: run[61].date,
          through: run.at(-1).date,
          sessions: run.length - 61,
          paths: longDaily(run, policy).paths,
        });
      run = [];
    }
    return {
      status: segments.length ? 'PARTIAL_DAILY_PROXY' : 'INPUT_UNAVAILABLE',
      missing: missing.length,
      excluded: missing.map((d) => d.date),
      segments,
    };
  }
  if (history.length < 62) return { status: 'INPUT_UNAVAILABLE', missing: 0 };
  const paths = {};
  for (const highFirst of [true, false]) {
    const days = history.slice(1).map((d) => {
      const lows = Array(6).fill(d.low);
      const path = [d.open, ...(highFirst ? [d.high, ...lows] : [...lows, d.high]), d.close];
      return {
        date: d.date,
        priorCompleteClose: d.priorCompleteClose,
        sessionStartMinute: 0,
        continuousLast: path.length - 1,
        bars: path.map((p, minute) => ({ open: p, high: p, low: p, close: p, minute, volume: d.volume })),
      };
    });
    const features = days.map((d, i) => trend(days, i)).slice(60);
    const tape = days.slice(60);
    const result = {};
    for (const [name, opts] of Object.entries({ price: {}, ...options })) {
      const plans = tape.map((d, i) => strategy(name, policy, d, features[i]));
      const run = simulate(tape, plans, opts);
      result[name] = { ...detail(run), double: summary(simulate(tape, plans, { ...opts, cost: 2 })) };
    }
    paths[highFirst ? 'highFirst' : 'lowFirst'] = result;
  }
  return { status: 'DAILY_PROXY_ONLY', paths };
}

// Long daily OHLC does not identify the intraday path. Never pool the two
// reconstructions together, or reuse a day in both daily and minute cohorts.
export function combine(development, forward, daily) {
  const results = {};
  if (daily.status !== 'DAILY_PROXY_ONLY') return null;
  for (const [name, d] of Object.entries(development.results)) {
    if (name === 'pattern') continue;
    const f = forward.results[name];
    const paths = {};
    for (const [path, book] of Object.entries(daily.paths)) {
      const parts = [book[name], d, f];
      const trades = parts.flatMap((x) => x.trades);
      if (new Set(trades.map((t) => t.opened)).size !== trades.length) throw Error('DUPLICATE_DATE');
      const ci = uncertainty(trades, 'pnl', 'opened');
      paths[path] = {
        n: trades.length,
        pnlMeanWonCI: ci,
        allPositive: parts.every((x) => x.net > 0),
        sufficient: trades.length >= 70 && ci?.p025 > 0,
        drawdownWithinLimit: parts.every((x) => x.dd <= 10),
        positiveDoubleCost: parts.every((x) => (x.double ?? x.sensitivity.double).net > 0),
      };
    }
    results[name] = { status: 'HOLDOUT_LOCKED', paths };
  }
  return results;
}

export function evaluate({ sets, coverage, digest }, mode, monthly = mode === 'development') {
  const out = {
    status: 'INPUT_UNAVAILABLE',
    profile: 'SWING-BLIND-v1',
    decisionEligible: false,
    holdout: 'LOCKED',
    mode,
    digest,
    coverage,
    symbols: {},
  };
  const tapes = {},
    targets = {};
  for (const k of codes) {
    const { learn, forward } = sets[k];
    targets[k] = mode === 'forward' ? forward : learn.slice(61);
    tapes[k] = learn;
    out.symbols[k] = {};
  }
  // Missing peer sessions block the pooled pattern, not another symbol's
  // independent price path. Never compress the calendar of a damaged series.
  // Report interrupted paths separately. Never pool, compound or carry inventory across a break.
  const interrupted = new Set();
  for (const k of codes) {
    const days = targets[k];
    if (days.every(usable)) continue;
    interrupted.add(k);
    const policy = k === '005930' ? S1 : R4;
    const runs = segments(days).map(run => {
      const features = run.map((_, i) => trend(run, i));
      const report = trials(run, policy, features, [], mode, false);
      for (const item of Object.values(report.results)) item.reasons.push('PARTIAL_HISTORY');
      return report;
    });
    out.symbols[k] = { partial: true, excluded: days.filter(d => !usable(d)).map(d => d.date), segments: runs };
    if (runs.length) out.status = 'CONTINUE_CAPTURE';
  }
  const historical = (k) => (coverage[k].developmentComplete ?? coverage[k].complete) &&
    sets[k].learn.slice(61).every(usable);
  const ready = (k) => !interrupted.has(k) && targets[k].length && (mode === 'forward' ? coverage[k].complete : historical(k));
  // Require both unmodified price-only controls for every eligible symbol
  // before running daily proxies, experimental variants or pattern scoring.
  if (mode === 'development') {
    for (const k of codes.filter(ready)) {
      const days = targets[k];
      const priceOnly = {};
      for (const [name, policy] of Object.entries({ R4, S1 })) {
        priceOnly[name] = parity(
          days,
          days.map((day) => baseline(day, policy)),
        );
      }
      out.symbols[k].priceOnly = priceOnly;
    }
  }
  for (const k of codes) out.symbols[k].longDaily = longDaily(sets[k].daily, k === '005930' ? S1 : R4);
  if (!codes.some(ready)) return out;
  const pooled = codes.every((k) => ready(k) && historical(k) && tapes[k].every(usable));
  const dev = mode === 'forward' ? evaluate({ sets, coverage, digest }, 'development', false) : null;
  const train = pooled ? observations(tapes) : [];
  const current = pooled && mode === 'forward' ? observations(targets) : train;
  const pool = mode === 'forward' ? [...train, ...current] : train;
  for (const k of codes) {
    if (!ready(k)) continue;
    const days = targets[k];
    out.symbols[k].optimisticMdeSd = 2.8 / Math.sqrt(days.length);
    const rows = current.filter((r) => r.ticker === k && r.date >= days[0].date);
    const scores = rows.map((r) => ({ ...r, ...predict(r, pool) })).filter((r) => r.edge !== undefined);
    const matured = scores.filter((s) => s.label);
    const features = days.map((d, i) =>
      mode === 'development' && !tapes[k].slice(i + 36, i + 61).every(usable)
        ? null : trend(mode === 'forward' ? days : tapes[k], mode === 'forward' ? i : i + 61),
    );
    out.symbols[k].trendWarmup = features.filter((f) => !f).length;
    if (monthly && mode === 'development')
      out.symbols[k].rolling = rolling(days, k === '005930' ? S1 : R4, features, scores, pooled);
    out.symbols[k] = {
      ...out.symbols[k],
      ...trials(days, k === '005930' ? S1 : R4, features, scores, mode, pooled),
      signals: {
        status: pooled ? 'AVAILABLE' : 'MISSING_PEER_HISTORY',
        queries: rows.length,
        scored: scores.length,
        matured: matured.length,
        distinctDates: new Set(matured.map((s) => s.date)).size,
        netMeanCI: uncertainty(
          matured.map((s) => ({ date: s.date, net: s.label.net })),
          'net',
          'date',
        ),
        scores: scores.map(({ date, at, prior, probability, expected, edge, label }) => ({
          date,
          at,
          prior,
          probability,
          expected,
          edge,
          label,
        })),
      },
    };
    if (out.symbols[k].longDaily.status !== 'DAILY_PROXY_ONLY' || coverage[k].warmupGaps?.length) {
      out.symbols[k].partial = true;
      for (const row of Object.values(out.symbols[k].results)) row.reasons.push('PARTIAL_HISTORY');
    }
    if (dev?.symbols[k].results) {
      const joined = combine(dev.symbols[k], out.symbols[k], out.symbols[k].longDaily);
      out.symbols[k].combined = joined;
      if (joined)
        for (const [name, item] of Object.entries(joined)) {
          const row = out.symbols[k].results[name];
          row.reasons = row.reasons.filter(
            (x) => !['LONG_AND_FORWARD_NOT_COMBINED', 'INSUFFICIENT_TRADES', 'LOWER_BOUND'].includes(x),
          );
          const checks = Object.values(item.paths);
          if (checks.some((x) => x.n < 70)) row.reasons.push('INSUFFICIENT_TRADES');
          if (checks.some((x) => !(x.pnlMeanWonCI?.p025 > 0))) row.reasons.push('LOWER_BOUND');
          if (checks.some((x) => !x.allPositive)) row.reasons.push('NONPOSITIVE_COHORT');
          if (checks.some((x) => !x.drawdownWithinLimit)) row.reasons.push('COHORT_DRAWDOWN');
          if (checks.some((x) => !x.positiveDoubleCost)) row.reasons.push('COHORT_DOUBLE_COST');
        }
    }
    out.status = 'CONTINUE_CAPTURE';
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = join(homedir(), '.local/state');
  const [
    mode,
    file = join(root, 'prism-minute-archive/market/mi.sqlite3'),
    ref = join(root, 'prism-r4-review-20261221'),
  ] = process.argv.slice(2);
  const reference = verify(ref);
  const result = existsSync(locate(file))
    ? evaluate(ingest(file, mode), mode)
    : { status: 'INPUT_UNAVAILABLE', reason: 'ARCHIVE_MISSING' };
  console.log(JSON.stringify({ ...result, reference }));
}
