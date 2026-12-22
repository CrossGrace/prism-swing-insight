// Offline SWING-BLIND-v2. No DB access, collection, policy registration or live execution.
import assert from 'node:assert/strict';
import { capital, baseline, R4, S1, simulate } from './core.mjs';
import { options, stresses, strategy, summary, uncertainty, random, shuffled, percentiles } from './study.mjs';
import { mean } from './patterns.mjs';
import { parity, verify } from './reference.mjs';
import { prepare, arms } from './evaluation-input.mjs';
import { manifestBook, readDecisions } from './evaluation-decisions.mjs';
export { exportE3Input } from './evaluation-decisions.mjs';
import { codeHash, digest, fixed, registered, takeFreeze } from './evaluation-lock.mjs';

const families = {R4,S1};
const delays = [0,12,30];
const named = (names,fn) => Object.fromEntries(names.map(name => [name,fn(name)]));
const limits = {holdExit:'comparison'};
const rule = name => name === 'pattern' ? 'price' : name;

export function rank(stats,policy,patternPass) {
  const eligible = registered.filter(name => {
    const row = stats[name];
    return Number.isFinite(row?.net) && row.net > 0 && Number.isFinite(row.dd) &&
      row.dd >= 0 && row.dd <= 10 && Number.isSafeInteger(row.n) && row.n > 0;
  }).sort((a,b) => stats[b].net - stats[a].net || stats[a].dd - stats[b].dd || stats[b].n - stats[a].n);
  const fallback = 'fixed'+policy.dip;
  // V2 section 3 inherits the v1 monthly fixed-control fallback (plan D).
  if (eligible[0] === 'pattern' && !patternPass) return eligible.find(n => fixed.includes(n)) ?? fallback;
  return eligible[0] ?? fallback;
}

function report(run) {
  const nets = run.trades.map(t => t.net);
  const peaks = run.trades.map(t => t.best).filter(Number.isFinite);
  const lows = run.trades.map(t => t.worst).filter(Number.isFinite);
  return {...summary(run),best:nets.length ? Math.max(...nets) : null,
    worst:nets.length ? Math.min(...nets) : null,
    peak:peaks.length ? Math.max(...peaks) : null, trough:lows.length ? Math.min(...lows) : null};
}

// Net returns use equal starting capital. The September mark carries inventory into October.
export function portfolio(runs, bootstrap = true) {
  const keys = Object.keys(runs);
  assert.equal(keys.length,3);
  const symbols = {}, trades = [], seen = new Set();
  for (const ticker of keys) {
    const run = runs[ticker];
    const mid = run.curve.find(row => row.date === '2026-09-30')?.equity;
    symbols[ticker] = {...report(run),regimes:mid && run.curve.at(-1).date > '2026-09-30' ?
      {recovery:100*(mid/capital-1),decline:100*(run.curve.at(-1).equity/mid-1)} : null};
    for (const t of run.trades) {
      const key = ticker+'/'+t.opened;
      assert(!seen.has(key),'DUPLICATE_ENTRY');
      seen.add(key);
      trades.push({...t,ticker,contribution:100*t.pnl/capital});
    }
  }
  const rows = Object.values(symbols);
  const net = mean(rows.map(r => r.net));
  const dd = Math.max(...rows.map(r => r.dd));
  const regimes = rows.every(r => r.regimes) ?
    named(['recovery','decline'],name => mean(rows.map(r => r.regimes[name]))) : null;
  const best = Math.max(0,...trades.map(t => t.pnl));
  const {shares,limited,exposure,...statistics} = report({trades,net,dd});
  return {symbols,...statistics,regimes,withoutBest:best ? net - 100*best/(capital*keys.length) : null,
    entryDates:new Set(trades.map(t => t.opened)).size,
    ...(bootstrap && {clusterMeanPct:uncertainty(trades,'contribution','opened')})};
}

export function gate(result,current,randomControl,doubleNet) {
  const keys = Object.keys(current?.symbols ?? {});
  const reasons = [];
  if (!Number.isSafeInteger(result?.n) || result.n < 30) reasons.push('INSUFFICIENT_TRADES');
  if (randomControl?.n !== 200 || !Number.isFinite(randomControl?.p95)) reasons.push('INCOMPLETE_RANDOM');
  if (keys.length !== 3 || Object.keys(result?.symbols ?? {}).length !== 3 || result.dd < 0 ||
    ![result.net,result.dd,result.withoutBest,doubleNet,
    ...keys.flatMap(k => [result.symbols[k]?.net,current.symbols[k]?.net]),
    ...[result,current].flatMap(r => [r.regimes?.recovery,r.regimes?.decline])].every(Number.isFinite))
    reasons.push('MISSING');
  if (reasons.length) return {status:'INDETERMINATE',reasons};
  if (result.net <= 0) reasons.push('NONPOSITIVE');
  if (keys.filter(k => result.symbols[k].net >= current.symbols[k].net).length < 2) reasons.push('BREADTH');
  if (result.net <= randomControl.p95) reasons.push('RANDOM');
  if (doubleNet < 0) reasons.push('DOUBLE_COST');
  if (result.dd > 10) reasons.push('DRAWDOWN');
  if (result.withoutBest <= 0) reasons.push('WINNER_REMOVAL');
  const differences = named(['recovery','decline'],k => result.regimes[k]-current.regimes[k]);
  if (Object.values(differences).some(delta => delta < -1)) reasons.push('REGIME');
  return {status:reasons.length ? 'FAIL' : 'PASS',reasons,differences};
}

export function makePlans(tape,policy,name,{pattern=name === 'pattern',delay=0,decisions,rand} = {}) {
  const plans = tape.days.map((day,i) => {
    const op = strategy(rule(name),policy,day,tape.features[i]);
    if (name === 'downtrend' && op.status === 'WAIT') {
      op.status = 'ALLOW';
      op.blockEntry = true;
    }
    if (decisions) {
      const action = decisions.get(tape.ticker+'/'+day.date);
      assert(action,'AI_MISSING');
      if (action !== 'ALLOW') op.blockEntry = true;
    }
    return op;
  });
  if (!pattern) return plans;
  const target = name === 'staged' ? 7 : policy.targets[0];
  const scores = tape.scores.filter(r => r.score.targetPct === target);
  const eligible = scores.filter(r => r.score.status === 'OK');
  const edges = new Map();
  // Shuffle within ticker, target and clock minute. Never borrow the test month's signals.
  for (const group of Object.values(Object.groupBy(eligible,r => r.at))) {
    const values = group.map(r => r.score.edge);
    const permutation = rand ? shuffled(values,rand) : values;
    group.forEach((r,i) => edges.set(r,permutation[i]));
  }
  const byDate = Object.groupBy(scores,r => r.date);
  tape.days.forEach((day,i) => {
    const op = plans[i];
    let active = false;
    for (const r of byDate[day.date] ?? []) {
      // Every scheduled slot expires its predecessor. A missing close is not a
      // quote: reconstruct the original preopen ladder from the prior close.
      const edge = edges.get(r) === true;
      if (active === edge) continue;
      active = edge;
      op.changes.push({minute:r.entryMinute+delay,firstOnly:true,status:'ALLOW',
        entryDip:active ? 6 : op.entryDip,spacing:op.spacing,ceiling:active ? r.close : day.priorCompleteClose});
    }
  });
  return plans;
}

function replay(book,policy,name,settings={},stress={},bootstrap=false) {
  const entries = book.map(tape => [tape.ticker,simulate(tape.days,makePlans(tape,policy,name,settings),
    {...limits,...options[name],...stress})]);
  return portfolio(Object.fromEntries(entries),bootstrap);
}

export function comparePatterns(book,policy,fixedStats) {
  const best = Math.max(...fixed.map(k => fixedStats[k].net));
  const signals = book.flatMap(t => t.scores.filter(r => r.score.targetPct === policy.targets[0]));
  const missing = !signals.length || signals.some(r => r.score.status === 'MISSING');
  const checks = named(delays,delay => {
    const rand = random();
    const net = replay(book,policy,'pattern',{delay}).net;
    const sample = [];
    if (!missing) {
      for (let i=0;i<200;i++) {
        sample.push(mean(book.map(tape => simulate(tape.days,
          makePlans(tape,policy,'pattern',{delay,rand}),limits).net)));
      }
    }
    const shuffle = percentiles(sample);
    return {net,shuffle,pass:shuffle?.n === 200 && net > best && net > shuffle.p95};
  });
  return {bestFixed:best,checks,pass:Object.values(checks).every(r => r.pass),
    coverage:named(['OK','HALT_RECOVERY','INSUFFICIENT','MISSING'],s => signals.filter(r => r.score.status === s).length)};
}

function portion(book,condition) {
  return book.map(t => ({...t,days:t.days.filter(d => condition(d.date)),
    features:t.features.filter((_,i) => condition(t.days[i].date)),scores:t.scores.filter(r => condition(r.date))}));
}

function choose(book,policy) {
  if (book.some(t => !t.days.length)) return {selected:'fixed'+policy.dip,training:{},pattern:null};
  const training = named(registered,name => replay(book,policy,name));
  const pattern = comparePatterns(book,policy,training);
  return {selected:rank(training,policy,pattern.pass),training,pattern};
}

export function developFamily(book,policy) {
  const months = [...new Set(book.flatMap(t => t.days.map(d => d.date.slice(0,7))))].sort();
  const monthly = months.map(month => {
    const train = portion(book,date => date.slice(0,7) < month);
    const test = portion(book,date => date.startsWith(month));
    const choice = choose(train,policy);
    return {month,...choice,trainThrough:train.map(t => t.days.at(-1)?.date ?? null),
      result:replay(test,policy,choice.selected),double:replay(test,policy,choice.selected,{},{cost:2})};
  });
  return {monthly,reset:'MONTHLY_FLAT',...choose(book,policy)};
}

// Random starts use the v1 compressed calendar. Every replicate contains all three
// symbols and the same number of completed trades per symbol as the selected rule.
function randomEntries(book,policy,name,result) {
  const rand = random(), sample = [];
  const tapes = book.map(t => ({...t,n:result.symbols[t.ticker].n,
    base:t.days.map((d,i) => strategy(rule(name),policy,d,t.features[i]))}));
  if (!result.n || tapes.some(t => t.n*3 > t.days.length)) return null;
  for (let iteration=0;iteration<200;iteration++) {
    let sum = 0, complete = true;
    for (const t of tapes) {
      if (!t.n) continue;
      const starts = shuffled(Array.from({length:t.days.length-2*t.n},(_,i) => i),rand)
        .slice(0,t.n).sort((a,b) => a-b).map((i,k) => i+2*k);
      const plans = t.base.map((op,i) => ({...op,randomMinute:starts.includes(i) ?
        t.days[i].bars[Math.floor(rand()*t.days[i].bars.length)].minute : null}));
      const run = simulate(t.days,plans,{...limits,...options[name]});
      if (run.trades.length !== t.n) complete = false;
      sum += run.net;
    }
    if (complete) sample.push(sum/tapes.length);
  }
  return percentiles(sample);
}

function buyHold(book) {
  return portfolio(Object.fromEntries(book.map(({ticker,days}) => {
    const entry = days[0].bars[0].open*1.003;
    const shares = Math.floor(capital/entry);
    const cash = capital - shares*entry;
    let peak = capital, dd = 0;
    const curve = days.map(day => {
      let equity;
      for (const b of day.bars) {
        equity = cash + shares*b.close*0.995;
        peak = Math.max(peak,equity);
        dd = Math.max(dd,100*(1-equity/peak));
      }
      return {date:day.date,equity};
    });
    return [ticker,{net:100*(curve.at(-1).equity/capital-1),dd,shares,curve,trades:[]}];
  })),false);
}

function compareArms(book,ai,run) {
  const keys = book.flatMap(t => t.days.map(d => t.ticker+'/'+d.date));
  return named(arms,arm => {
    const decisions = ai?.[arm] ?? new Map();
    const missing = keys.filter(k => !decisions.get(k));
    const pairedWith = arm === 'maskedPriceNews' ? 'priceNews' : 'price';
    const paired = keys.filter(k => decisions.get(k) && ai[pairedWith].get(k));
    const changed = paired.filter(k => decisions.get(k) !== ai[pairedWith].get(k));
    const coverage = {eligible:keys.length,provided:decisions.size,missing:missing.length,
      pairedWith,paired:paired.length,changed:changed.length,
      newlyAllowed:changed.filter(k => decisions.get(k) === 'ALLOW').length,
      newlyBlocked:changed.filter(k => ai[pairedWith].get(k) === 'ALLOW').length};
    // A deliberately sparse news or masking arm is paired descriptively. It has no
    // full-path P&L: inserting a price-only answer for missing dates would invent decisions.
    if (missing.length || paired.length !== keys.length) return {status:'INDETERMINATE',coverage,
      reason:ai?.invalid ? 'AI_INVALID' : 'AI_INCOMPLETE'};
    return {status:run ? 'RECONSTRUCTED' : 'DECISIONS_ONLY',coverage,...run?.(decisions)};
  });
}

// Post-validation, no candles or plans are accepted and no policy or result is recomputed.
// Pin the rules-only report separately from the later Python decision and input exports.
export function compareSavedDecisions(report,reportHash,artifacts) {
  const stage = report.stage === 'development' ? 1 : 2;
  assert(digest(report) === reportHash && report.version === 'swing-blind-v2' &&
    report.decisionEligible === false && report.codeHash === codeHash() &&
    (stage === 1 ? report.status === 'PROPOSED' :
      report.stage === 'validation' && report.status === 'EVALUATED'),'REPORT_CHANGED');
  const {manifest,expectedRows,expectedHash,decisions,decisionHash} = artifacts;
  const proof = {manifest,manifestHash:report.manifestHash,frozenSha:report.freezeCommit ?? null,
    expectedRows,expectedHash};
  const book = manifestBook(stage,proof);
  const source = JSON.parse(manifest);
  assert(source.inputHash === report.inputHash && source.digest === report.digest,'MANIFEST_SCOPE');
  const ai = readDecisions(book,stage,decisions,decisionHash,proof);
  return {scope:'DECISIONS_ONLY',decisionEligible:false,promotionEligible:false,reportHash,
    manifestHash:report.manifestHash,decisionHash,expectedHash,contribution:compareArms(book,ai)};
}

function diagnostics(book,policy,name,ai) {
  const contribution = compareArms(book,ai,decisions => ({
    aiOnly:replay(book,policy,rule(name),{decisions}, {},true),
    aiAndPattern:replay(book,policy,rule(name),{decisions,pattern:true},{},true),
  }));
  return {rulesOnly:replay(book,policy,rule(name),{}, {},true),
    patternOnly:replay(book,policy,rule(name),{pattern:true},{},true),contribution};
}

export function validateFamily(book,policy,name,ai) {
  assert(registered.includes(name),'UNREGISTERED');
  const current = replay(book,policy,'price',{}, {},true);
  const candidate = replay(book,policy,name,{}, {},true);
  const controls = named(fixed,k => replay(book,policy,k));
  const pattern = comparePatterns(book,policy,controls);
  const randomControl = randomEntries(book,policy,name,candidate);
  const sensitivity = named(Object.keys(stresses),k => replay(book,policy,name,{},stresses[k]));
  const verdict = {...gate(candidate,current,randomControl,sensitivity.double.net),
    scope:'RULE_ONLY',promotionEligible:false};
  if (name === 'pattern' && !pattern.pass) {
    verdict.reasons.push('PATTERN_OFF');
    if (verdict.status === 'PASS') verdict.status = 'FAIL';
    if (pattern.coverage.MISSING) verdict.status = 'INDETERMINATE';
  }
  return {name,current,candidate,controls,randomControl,pattern,sensitivity,verdict,
    ...diagnostics(book,policy,name,ai)};
}

// Phase 1 returns the proposed freeze as JSON bytes. It never writes or commits them.
// Phase 2 requires the very same in-memory claim consumed once by extractV2 before SQL.
export function evaluateV2(snapshot,artifacts,{referenceDir,claim} = {}) {
  const dev = snapshot.stage === 'development';
  assert(dev || snapshot.stage === 'validation','RESEARCH_LOCKED');
  const freeze = dev ? null : takeFreeze(claim,snapshot);
  if (dev) verify(referenceDir);
  const identity = {version:'swing-blind-v2',stage:snapshot.stage,decisionEligible:false,
    codeHash:codeHash(),inputHash:snapshot.inputHash,digest:snapshot.digest,
    scoreHash:artifacts.scoreHash,decisionHash:artifacts.decisionHash ?? null};
  if (!dev) assert.equal(identity.codeHash,freeze.codeHash,'CODE_CHANGED');
  const {book,ai,...state} = prepare(snapshot,artifacts,freeze?.commit ?? null);
  if (state.status !== 'READY') return {...identity,...state};
  identity.manifestHash = state.manifestHash;
  identity.promotionEligible = false;
  identity.expectedHash = artifacts.expectedHash ?? null;
  const checks = named(Object.keys(families),family =>
    book.map(t => parity(t.days,t.days.map(d => baseline(d,families[family])),'comparison')));
  const results = named(Object.keys(families),family => {
    const policy = families[family];
    if (!dev) return validateFamily(book,policy,freeze.selected[family],ai);
    const choice = developFamily(book,policy);
    return {...choice,...diagnostics(book,policy,choice.selected,ai)};
  });
  const report = {...identity,checks,results,buyHold:buyHold(book),seed:20261222,
    independentMdeSd:2.8/Math.sqrt(30),holdout:'LOCKED'};
  if (!dev) return {...report,status:'EVALUATED',freezeHash:freeze.hash,freezeCommit:freeze.commit};
  const selected = named(Object.keys(families),f => results[f].selected);
  const proposed = JSON.stringify({...identity,selected,resultHash:digest(report)},null,2)+'\n';
  return {...report,status:'PROPOSED',proposed};
}
