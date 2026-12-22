// Input contract shared with W3 extractV2, W4 saved Python output and E3 export_decisions.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { codes, cutoff, start, usable, segments } from './archive.mjs';
import { mean, patternV2Input, readPatternV2, trend } from './patterns.mjs';
import { sha } from './evaluation-lock.mjs';

const registry = JSON.parse(readFileSync(new URL('./universe.json',import.meta.url)));
const research = registry.symbols.filter(row => row.archive === 'research' &&
  row.status === 'pending' && row.roles.length === 1 && row.roles[0] === 'research')
  .map(row => row.ticker).sort();
assert(codes.length === 3 && research.length === 3 && registry.symbols.length === 6 &&
  new Set([...codes,...research]).size === 6 && registry.symbols.every(row => row.roles.includes('research')),
  'UNIVERSE_CHANGED');

export const arms = ['price','priceNews','maskedPriceNews'];
export function readDecisions(book, stage, bytes, expected) {
  const result = Object.fromEntries(arms.map(k => [k,new Map()]));
  if (bytes == null && expected == null) return result;
  assert.equal(sha(bytes),expected,'DECISIONS_CHANGED');
  const dates = new Set(book.flatMap(t => t.days.map(d => t.ticker+'/'+d.date)));
  const rows = JSON.parse(bytes);
  assert(Array.isArray(rows),'INVALID_DECISIONS');
  for (const row of rows) {
    const {day,ticker,arm,status,action} = row;
    const key = ticker+'/'+day;
    assert(dates.has(key) && arms.includes(arm) && !result[arm].has(key) &&
      row.stage === stage && (stage === 2 || arm === 'price') && row.version === 1 && row.decisionEligible === false &&
      row.origin === 'reconstructed' && row.cutoff === day+'T08:33:00+09:00','DECISION_SCOPE');
    const ok = status === 'OK' && ['ALLOW','WAIT','AVOID'].includes(action) &&
      row.model === 'gpt-6-luna' && row.effort === 'max' && row.inputVersion === 'swing-blind-v2-e3-v1' &&
      typeof row.inputHash === 'string' && /^[a-f0-9]{64}$/.test(row.inputHash) &&
      typeof row.receivedAt === 'string' && /(Z|[+-]\d\d:\d\d)$/.test(row.receivedAt) &&
      Number.isFinite(Date.parse(row.receivedAt));
    result[arm].set(key,ok ? action : null);
  }
  return result;
}

// A saved score must refer to the actual closed minute and its first executable successor.
// Insufficient evidence and recovery are never positive signals.
function indexScores(rows, book) {
  const keyed = new Map(rows.map(r => [[r.ticker,r.date,r.at,r.score.targetPct].join('/'),r]));
  for (const tape of book) {
    for (const day of tape.days) {
      for (let at = day.sessionStartMinute+59; at < day.continuousLast; at += 60) {
        for (const target of [3,7]) {
          const id = [tape.ticker,day.date,at,target].join('/');
          const row = keyed.get(id);
          assert(row,'SCORE_MISSING');
          keyed.delete(id);
          const score = row.score;
          if (score.status === 'OK') {
            const bar = day.bars.find(b => b.minute === at);
            assert(bar && row.close === bar.close &&
              score.edge === (score.expectedNet > 0 && score.hitRate >= score.baseRate),'SCORE_CONFLICT');
          }
          tape.scores.push(row);
        }
      }
    }
  }
  assert.equal(keyed.size,0,'SCORE_SCOPE');
}

export function prepare(snapshot, {scores,scoreHash,decisions,decisionHash}) {
  const {stage,through,input,inputHash,sets,coverage} = snapshot;
  const dev = stage === 'development';
  assert((dev || stage === 'validation') && snapshot.decisionEligible === false &&
    through === (dev ? '2026-07-10' : '2026-12-22'), 'RESEARCH_LOCKED');
  assert.deepEqual(Object.keys(sets).sort(),dev ? codes : [...codes,...research].sort());
  const targets = dev ? codes : research;
  const book = [], gaps = {};
  for (const ticker of targets) {
    const all = dev ? sets[ticker].learn : sets[ticker].validation;
    assert(all.length > 61 && all[0].date === (dev ? start : '2026-05-13') &&
      all.at(-1).date === (dev ? cutoff(ticker) : through), 'CALENDAR_SCOPE');
    const days = all.slice(61);
    if (!dev) assert(days.some(d => d.date === '2026-09-30') &&
      days.some(d => d.date === '2026-10-01'), 'REGIME_BOUNDARY');
    if (!coverage[ticker]?.complete || !all.slice(36).every(usable)) {
      gaps[ticker] = {
        missing:all.slice(36).filter(d => !usable(d)).map(d => d.date),
        segments:segments(days).map(run => [run[0].date,run.at(-1).date]),
      };
    }
    book.push({ticker,days,scores:[],features:days.map((day,j) => {
      const i = j+61;
      const feature = trend(all,i);
      if (!feature) return null;
      // Use prior official daily closes, never 15:19 proxies or today's closing price.
      const closes = all.slice(i-24,i+1).map(d => d.priorCompleteClose);
      const ma = mean(closes.slice(-20));
      return {vol:feature.vol,below:day.priorCompleteClose < ma && ma < mean(closes.slice(0,20))};
    })});
  }
  const calendar = book.map(t => t.days.map(d => d.date));
  for (const dates of calendar) {
    const last = dates.at(-1);
    const full = calendar.find(ds => ds.at(-1) === through);
    assert.deepEqual(dates,full.filter(date => date <= last),'CALENDAR_MISMATCH');
  }
  if (Object.keys(gaps).length) return {status:'INDETERMINATE',reason:'INCOMPLETE_MINUTES',gaps};
  assert(sha(input) === inputHash && sha(patternV2Input(snapshot)) === inputHash,'INPUT_CHANGED');
  indexScores(readPatternV2(scores,input,scoreHash),book);
  let ai;
  try {
    ai = readDecisions(book,dev ? 1 : 2,decisions,decisionHash);
  } catch {
    // Reject the entire AI sidecar without losing the single-use rules-only result.
    ai = readDecisions(book,dev ? 1 : 2);
    ai.invalid = true;
  }
  return {status:'READY',book,ai};
}
