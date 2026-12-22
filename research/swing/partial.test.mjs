import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { codes, cutoff, start, usable } from './archive.mjs';
import { baseline, R4, S1, simulate } from './core.mjs';
import { sha } from './evaluation-lock.mjs';
import { patternV2Input } from './patterns.mjs';
import { partialReference } from './partial.mjs';

const through = '2026-07-10', symbol = '005850';
const dates = [];
for (let d = Date.parse(start); d <= Date.parse(through); d += 86400000) {
  const day = new Date(d);
  if (![0,6].includes(day.getUTCDay())) dates.push(day.toISOString().slice(0,10));
}
const bar = (minute,price=10000) => ({minute,open:price,high:price,low:price,close:price,volume:5000});
function day(date,i) {
  return {date,sessionStartMinute:540,continuousLast:600,priorCompleteClose:i ? 10000 : undefined,
    bars:Array.from({length:61},(_,j) => bar(540+j)),missing:0,gaps:[]};
}
function gap(d,reason,minute=550) {
  d.bars = d.bars.filter(b => b.minute !== minute);
  d.gaps.push({minute,reason});
  d.missing++;
}
function fixture(edit) {
  const sets = {}, coverage = {};
  for (const k of codes) sets[k] = {learn:dates.filter(d => d <= cutoff(k)).map(day),forward:[],daily:[]};
  edit(sets[symbol].learn,sets);
  const hash = createHash('sha256');
  for (const k of codes) {
    hash.update(k).update(JSON.stringify(sets[k]));
    const {learn} = sets[k], complete = learn.slice(61).every(usable);
    coverage[k] = {complete,developmentComplete:complete,expected:learn.length,
      missingMinutes:learn.reduce((n,d) => n+d.missing,0)};
  }
  const snapshot = {stage:'development',through,decisionEligible:false,sets,coverage,kospi:{},digest:hash.digest('hex')};
  snapshot.input = patternV2Input(snapshot);
  snapshot.inputHash = sha(snapshot.input);
  const child = spawnSync('python',['-B','-m','tools.pointb_patterns','--v2'],{
    input:snapshot.input,maxBuffer:8_000_000,
  });
  assert.equal(child.status,0,child.stderr.toString());
  return [snapshot,{scores:child.stdout,scoreHash:sha(child.stdout)}];
}

test('a jump after a gap cannot close an earlier position or affect another ticker', () => {
  const [snapshot,artifacts] = fixture(days => {
    gap(days[5],'UNKNOWN');
    days[60].bars[60] = bar(600,8800);
    days[61].bars[60] = bar(600,8900);
    gap(days[62],'COLLECT_FAIL');
    days[63].bars[0] = bar(540,20000);
  });
  const out = partialReference(snapshot,artifacts);
  assert.equal(out.status,'INDETERMINATE');
  assert.equal(out.promotionEligible,false);
  assert.equal(out.decisionEligible,false);
  assert.equal(out.holdout,'LOCKED');
  const a = out.symbols[symbol], b = out.symbols['005930'];
  assert.deepEqual(a.excluded.map(d => d.date),[dates[62]]);
  assert.deepEqual(a.segments.map(s => [s.from,s.through]),[[dates[61],dates[61]],[dates[63],through]]);
  assert.deepEqual(b.segments.map(s => [s.from,s.through]),[[dates[61],cutoff('005930')]]);
  for (const [name,policy] of Object.entries({R4,S1})) {
    const first = a.segments[0][name], next = a.segments[1][name];
    const target = snapshot.sets[symbol].learn[61];
    const expected = simulate([target],[baseline(target,policy)],{holdExit:'comparison'});
    assert(first.hasOpenPosition && first.n === 0 && first.winRate === null);
    assert.equal(first.net,expected.net);
    assert.equal(first.dd,expected.dd);
    assert(!next.hasOpenPosition && next.n === 0 && next.net === 0);
    assert.equal(b.segments[0][name].n,0);
  }
  for (const obj of [out,...Object.values(out.symbols)])
    for (const field of ['R4','S1','net','n','trades','portfolio','selected','proposed','results'])
      assert(!Object.hasOwn(obj,field));
  assert.doesNotMatch(JSON.stringify(out),/"(equity|cash|pnl|price|capital|paid|curve|events|bars|trades|opening|shares)":/);
});

test('proven gaps preserve timing, unknown gaps, absent anchors and missing final marks split paths', () => {
  const args = fixture(days => {
    gap(days[61],'HALT');
    gap(days[62],'NO_TRADE');
    days[61].bars.at(-1).low = 8900;
    days[61].bars.at(-1).close = 9000;
    gap(days[63],'NO_TRADE',591);
    days[63].bars = days[63].bars.map(b => bar(b.minute,b.minute === 600 ? 11000 : 9150));
    // Keep the position open until comparison expiry on the first liquid minute.
    days[62].bars = days[62].bars.map(b => bar(b.minute,9150));
    gap(days[64],'UNKNOWN');
    days[66].priorCompleteClose = undefined;
    gap(days[68],'HALT',600);
  });
  const {segments,excluded} = partialReference(...args).symbols[symbol];
  assert.deepEqual(segments.map(s => s.from),[61,65,67,69].map(i => dates[i]));
  assert.deepEqual(excluded.map(d => d.date),[64,66,68].map(i => dates[i]));
  const days = args[0].sets[symbol].learn.slice(61,64);
  const plans = days.map(d => baseline(d,R4));
  const expected = simulate(days,plans,{holdExit:'comparison',trace:true});
  assert.equal(expected.events.at(-1).minute,592);
  assert.notEqual(expected.net,simulate(days,plans,{holdExit:'legacy'}).net);
  assert.equal(segments[0].R4.net,expected.net);
  assert.equal(segments[0].R4.n,1);
  assert.equal(segments[0].R4.winRate,100);
  assert.equal(segments[0].R4.avgLoss,null);
  assert.equal(segments[0].R4.payoff,null);
});

test('closed wins, losses and payoff use complete trades per path only', () => {
  const args = fixture(days => {
    days[61].bars[0] = bar(540,8900);
    days[62].bars = days[62].bars.map(b => bar(b.minute,8000));
    days[62].bars[6] = bar(546,6000);
    gap(days[63],'UNKNOWN');
    for (const d of days.slice(64)) gap(d,'COLLECT_FAIL');
  });
  const {segments} = partialReference(...args).symbols[symbol];
  assert.equal(segments.length,1);
  for (const stats of [segments[0].R4,segments[0].S1]) {
    assert.equal(stats.n,2);
    assert.equal(stats.wins,1);
    assert.equal(stats.losses,1);
    assert.equal(stats.winRate,50);
    assert(stats.avgWin > 0 && stats.avgLoss < 0 && stats.dd > 0);
    assert.equal(stats.payoff,-stats.avgWin/stats.avgLoss);
  }
});

test('complete inputs and validation, holdout or sealed windows cannot take the partial path', () => {
  assert.throws(() => partialReference(...fixture(() => {})),/COMPLETE_DEVELOPMENT/);
  for (const stage of ['validation','forward','holdout',3])
    assert.throws(() => partialReference({stage,get sets(){assert.fail('early read');}},{}),/RESEARCH_LOCKED/);
  const [snapshot,artifacts] = fixture(days => gap(days[61],'UNKNOWN'));
  snapshot.sets[symbol].learn.push({date:'2026-07-13',get bars(){assert.fail('early read');}});
  assert.throws(() => partialReference(snapshot,artifacts),/RESEARCH_LOCKED|CALENDAR_SCOPE/);
});

test('input, archive and Python artifacts must all agree before any partial replay', () => {
  const [snapshot,artifacts] = fixture(days => gap(days[65],'UNKNOWN'));
  const bad = 'a'.repeat(64);
  assert.throws(() => partialReference({...snapshot,inputHash:bad},artifacts),/INPUT_CHANGED/);
  assert.throws(() => partialReference({...snapshot,digest:bad},artifacts),/ARCHIVE_CHANGED/);
  assert.throws(() => partialReference(snapshot,{...artifacts,scoreHash:bad}),/PATTERN_OUTPUT_CHANGED/);
  const edit = change => {
    const body = JSON.parse(artifacts.scores);
    change(body);
    const scores = Buffer.from(JSON.stringify(body));
    return {scores,scoreHash:sha(scores)};
  };
  assert.throws(() => partialReference(snapshot,edit(b => {b.inputHash=bad;})),/PATTERN_INPUT_CHANGED/);
  assert.throws(() => partialReference(snapshot,edit(b => b.rows.pop())),/SCORE_SCOPE/);
  assert.throws(() => partialReference(snapshot,edit(b => {b.rows[0].close=1;})),/SCORE_CONFLICT/);
  snapshot.sets[symbol].learn[61].bars[0].low--;
  assert.throws(() => partialReference(snapshot,artifacts),/INPUT_CHANGED/);
});

test('missing trend context stays in warmup and a wholly broken symbol has no fabricated run', () => {
  const context = partialReference(...fixture(days => gap(days[60],'UNKNOWN'))).symbols[symbol];
  assert.deepEqual(context.contextGaps,[{date:dates[60],reasons:['UNKNOWN']}]);
  assert.equal(context.segments[0].from,dates[61]);
  assert.equal(context.excluded.length,0);
  const broken = partialReference(...fixture(days => {
    for (const d of days.slice(61)) gap(d,'UNKNOWN');
  })).symbols[symbol];
  assert.deepEqual(broken.segments,[]);
  assert.equal(broken.excluded.length,dates.length-61);
});

test('a fabricated gap count cannot conceal an unknown minute even if the input is rehashed', () => {
  const args = fixture(days => {
    gap(days[61],'UNKNOWN');
    days[61].missing = 0;
    gap(days[62],'COLLECT_FAIL');
  });
  assert.throws(() => partialReference(...args),/MINUTE_SCOPE/);
});
