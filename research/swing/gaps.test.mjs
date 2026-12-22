import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, gapsFor, segments, codes } from './archive.mjs';
import { evaluate } from './study.mjs';

const ticker = '010060';
const row = (i) => ({
  date: '2026-12-' + (23+i), priorCompleteClose: 100000, sessionStartMinute: 540, continuousLast: 919,
  bars: Array.from({length:380}, (_, i) => i+540).map(minute => ({minute, open:100000, high:100000, low:100000, close:100000, volume:5})),
  missing:0,
});
test('unproven gap splits a path, proven nontrading never invents a bar', () => {
  const day = row(1);
  day.bars.shift();
  day.missing = 1;
  const proof = {ticker,date:day.date,minute:540,source:'KRX',halted:true,wholeMinute:true};
  assert.equal(classify(ticker,day.date,540), 'UNKNOWN');
  assert.equal(classify(ticker,day.date,540,{...proof,source:'collector',failed:true}), 'COLLECT_FAIL');
  assert.equal(classify(ticker,day.date,540,{...proof,ticker:'005930'}), 'UNKNOWN');
  assert.equal(classify(ticker,day.date,540,proof), 'HALT');
  assert.equal(classify(ticker,day.date,540,{...proof,halted:false,volume:0}), 'NO_TRADE');
  assert.equal(segments([row(0),day,row(2)]).length,2);
  day.gaps = gapsFor(ticker,day.date,540,919,day.bars,()=>proof);
  assert.equal(segments([row(0),day,row(2)]).length,1);
  assert.equal(day.bars.length,379);
});
test('independent restarts have no pooled results or synthetic full return', () => {
  const sets = {}, coverage = {};
  for (const code of codes) {
    const forward = [row(0),{...row(1),bars:[],missing:380},row(2)];
    sets[code] = {learn:[],daily:[],forward};
    coverage[code] = {complete:false, developmentComplete:false};
  }
  const out = evaluate({sets,coverage}, 'forward');
  assert.equal(out.status,'CONTINUE_CAPTURE');
  assert.equal(out.symbols[ticker].results,undefined);
  assert.deepEqual(out.symbols[ticker].segments.map(s=>s.from),['2026-12-23','2026-12-25']);
});

import { observations, outcome } from './patterns.mjs';
import { trials } from './study.mjs';
import { R4 } from './core.mjs';
for (const reason of ['HALT', 'NO_TRADE', 'UNKNOWN', 'COLLECT_FAIL']) {
  test('elapsed gaps, labels and sensitivity share the same ' + reason + ' rule', () => {
    const tape = [row(0), row(1), row(2)];
    const day = tape[1];
    day.bars.splice(10, 1);
    day.gaps = [{minute:550, reason}];
    day.missing = 1;
    const proven = ['HALT','NO_TRADE'].includes(reason);
    assert.equal(outcome(tape, 0, 541)?.kind, proven ? 'TIME' : undefined);
    assert.equal(outcome([day,row(2),row(3)], 0, 550), null);
    const report = trials(tape, R4, tape.map(() => null), [], 'forward', false);
    assert.equal(report.results.price.reasons.includes('INCOMPLETE_MINUTES'), !proven);
    day.bars[0].low = 90000;
    day.bars.splice(90, 1);
    day.gaps.push({minute:631, reason:'UNKNOWN'});
    day.missing++;
    const history = Array.from({length:25}, (_,i) => {
      const d = row(0);
      d.date = '2026-11-' + String(i + 1).padStart(2, '0');
      d.bars[0].low = 99000;
      return d;
    });
    const tapes = Object.fromEntries(codes.map(k => [k, [...history, day]]));
    const signals = observations(tapes).filter(s => s.ticker === ticker);
    assert.deepEqual(signals.map(s => s.at), proven ? [600] : []);
  });
}
