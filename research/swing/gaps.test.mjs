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
