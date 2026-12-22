// Only the already designated primary development cohort can reach this runner.
import assert from 'node:assert/strict';
import {codes, ingest, segments} from './archive.mjs';
import {R4, S1, baseline, simulate} from './core.mjs';
import {summary} from './study.mjs';
import {parity} from './reference.mjs';

const [file, ticker, ...names] = process.argv.slice(2);
assert(codes.includes(ticker) && names.length && names.every(k => ['R4','S1'].includes(k)));
const days = ingest(file, 'development').sets[ticker].learn.slice(61);
const paths = segments(days).map(run => {
  const policies = {};
  for (const name of names) {
    const plans = run.map(day => baseline(day, {R4,S1}[name]));
    parity(run, plans);
    const stats = summary(simulate(run, plans));
    policies[name] = {...stats, assessment:stats.n < 30 ? 'INSUFFICIENT_TRADES' : 'REFERENCE_ONLY'};
  }
  return {from:run[0].date, through:run.at(-1).date, sessions:run.length, policies};
});
console.log(JSON.stringify({ticker, status:paths.length ? 'DEVELOPMENT_ONLY' : 'INPUT_UNAVAILABLE',
  decisionEligible:false, buyCostPct:0.3, sellCostPct:0.5, paths}));
