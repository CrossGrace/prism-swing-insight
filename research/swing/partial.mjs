// Development diagnostics only. No archive access, candidate selection or validation capability.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { codes, cutoff, segments, start, usable } from './archive.mjs';
import { baseline, R4, S1, simulate } from './core.mjs';
import { sha } from './evaluation-lock.mjs';
import { patternV2Input, readPatternV2 } from './patterns.mjs';
import { summary } from './study.mjs';

const warmup = 61;
const reasons = new Set(['HALT','NO_TRADE','UNKNOWN','COLLECT_FAIL']);

// The archive supplies a classified record for every absent minute. Reject
// inconsistent evidence instead of creating a new bar or compressing the day.
function checkDay(day) {
  const {bars,gaps,missing,sessionStartMinute:first,continuousLast:last,priorCompleteClose:prior} = day;
  assert(Number.isInteger(first) && Number.isInteger(last) && first >= 540 && first <= last && last < 1440 &&
    (prior == null || (Number.isSafeInteger(prior) && prior > 0)) &&
    Array.isArray(bars) && Array.isArray(gaps) && missing === gaps.length &&
    bars.length + missing === last-first+1,'MINUTE_SCOPE');
  let i = 0, j = 0;
  for (let minute=first; minute<=last; minute++) {
    const b = bars[i];
    if (b?.minute === minute) {
      assert([b.open,b.high,b.low,b.close,b.volume].every(n => Number.isSafeInteger(n) && n>0) &&
        b.low <= Math.min(b.open,b.close) && b.high >= Math.max(b.open,b.close),'BAR_SCOPE');
      i++;
    } else {
      assert(gaps[j]?.minute === minute && reasons.has(gaps[j].reason),'GAP_SCOPE');
      j++;
    }
  }
}

// prepare() returns early on incomplete histories. Bind the saved Python
// output here even though neither price-only control consumes a score.
function verifiedDays(snapshot, artifacts) {
  assert(snapshot.stage === 'development' && snapshot.through === '2026-07-10' &&
    snapshot.decisionEligible === false,'RESEARCH_LOCKED');
  const {sets,coverage,input,inputHash} = snapshot;
  assert.deepEqual(Object.keys(sets).sort(),codes,'RESEARCH_LOCKED');
  assert.deepEqual(Object.keys(coverage).sort(),codes,'COVERAGE_SCOPE');
  for (const code of codes) {
    const set = sets[code];
    assert.deepEqual(Object.keys(set).sort(),['daily','forward','learn'],'RESEARCH_LOCKED');
    assert(Array.isArray(set.daily) && !set.daily.length && Array.isArray(set.forward) &&
      !set.forward.length,'RESEARCH_LOCKED');
  }
  assert(sha(input) === inputHash && sha(patternV2Input(snapshot)) === inputHash,'INPUT_CHANGED');
  const checksum = createHash('sha256');
  for (const code of codes) checksum.update(code).update(JSON.stringify(sets[code]));
  assert.equal(checksum.digest('hex'),snapshot.digest,'ARCHIVE_CHANGED');
  const rows = readPatternV2(artifacts.scores,input,artifacts.scoreHash);
  const {tapes} = JSON.parse(input);
  const calendar = tapes['005850'].map(d => [d.date,d.sessionStartMinute,d.continuousLast]);
  const expectedScores = new Map();
  let incomplete = false;
  for (const code of codes) {
    const days = tapes[code], info = coverage[code];
    assert(days.length > warmup && days[0].date === start && days.at(-1).date === cutoff(code) &&
      days.every(d => ![0,6].includes(new Date(d.date).getUTCDay())), 'CALENDAR_SCOPE');
    assert.deepEqual(days.map(d => [d.date,d.sessionStartMinute,d.continuousLast]),
      calendar.filter(([d]) => d <= cutoff(code)),'CALENDAR_MISMATCH');
    days.forEach(checkDay);
    const target = days.slice(warmup);
    assert(info.expected === days.length && info.complete === target.every(usable) &&
      info.developmentComplete === info.complete &&
      info.missingMinutes === days.reduce((sum,d) => sum+d.missing,0),'COVERAGE_SCOPE');
    // Same 25-day trend context as the registered development gate.
    if (!days.slice(warmup-25).every(usable)) incomplete = true;
    for (const d of target) {
      for (let at=d.sessionStartMinute+59; at<d.continuousLast; at+=60) {
        const close = d.bars.find(b => b.minute === at)?.close;
        for (const pct of [3,7]) expectedScores.set([code,d.date,at,pct].join('/'),close);
      }
    }
  }
  for (const {ticker,date,at,score,close} of rows) {
    const key = [ticker,date,at,score.targetPct].join('/');
    assert(Number.isInteger(at) && expectedScores.has(key),'SCORE_SCOPE');
    if (close !== null) assert(close === expectedScores.get(key),'SCORE_CONFLICT');
    if (score.status === 'OK') assert(close > 0 &&
      score.edge === (score.expectedNet > 0 && score.hitRate >= score.baseRate),'SCORE_CONFLICT');
    expectedScores.delete(key);
  }
  assert(!expectedScores.size,'SCORE_SCOPE');
  assert(incomplete,'COMPLETE_DEVELOPMENT');
  return tapes;
}

function control(days,policy) {
  const run = simulate(days,days.map(d => baseline(d,policy)),{holdExit:'comparison'});
  const {net,dd,n,wins,losses,winRate,avgWin,avgLoss,payoff} = summary(run);
  const closed = run.trades.map(t => t.net);
  const peaks = run.trades.map(t => t.best).filter(Number.isFinite);
  const lows = run.trades.map(t => t.worst).filter(Number.isFinite);
  return {net,dd,n,wins,losses,winRate,avgWin,avgLoss,payoff,
    peak:peaks.length ? Math.max(...peaks) : null,trough:lows.length ? Math.min(...lows) : null,
    best:n ? Math.max(...closed) : null,worst:n ? Math.min(...closed) : null,
    hasOpenPosition:run.shares > 0};
}

function exclusion(day) {
  const causes = new Set(day.gaps.map(g => g.reason).filter(r => r === 'UNKNOWN' || r === 'COLLECT_FAIL'));
  if (!day.priorCompleteClose) causes.add('NO_PRIOR_CLOSE');
  if (day.bars.at(-1)?.minute !== day.continuousLast) causes.add('NO_FINAL_MARK');
  return {date:day.date,reasons:[...causes]};
}

// Returns are marked at each run's last confirmed minute, net of costs.
// Closed-trade statistics never include an artificial liquidation at a gap.
export function partialReference(snapshot, artifacts) {
  const tapes = verifiedDays(snapshot,artifacts);
  const symbols = {};
  for (const code of codes) {
    const days = tapes[code].slice(warmup);
    symbols[code] = {
      warmupThrough:tapes[code][warmup-1].date,
      contextGaps:tapes[code].slice(warmup-25,warmup).filter(d => !usable(d)).map(exclusion),
      excluded:days.filter(d => !usable(d)).map(exclusion),
      segments:segments(days).map(run => ({
        from:run[0].date,through:run.at(-1).date,sessions:run.length,
        R4:control(run,R4),S1:control(run,S1),
      })),
    };
  }
  return {status:'INDETERMINATE',reason:'INCOMPLETE_MINUTES',stage:'development',referenceOnly:true,
    promotionEligible:false,decisionEligible:false,holdout:'LOCKED',warmupSessions:warmup,
    inputHash:snapshot.inputHash,digest:snapshot.digest,scoreHash:artifacts.scoreHash,symbols};
}
