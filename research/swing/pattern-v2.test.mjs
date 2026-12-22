import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { patternV2Input, readPatternV2 } from './patterns.mjs';

const ticker = '010060';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture() {
  const kospi = {}, learn = [];
  for (let i = 0; i < 70; i++) {
    const date = new Date(Date.UTC(2026, 0, 1+i)).toISOString().slice(0, 10);
    kospi[date] = 2500;
    learn.push({date, sessionStartMinute:540, continuousLast:602, priorCompleteClose:10000, gaps:[],
      bars:Array.from({length:63}, (_, j) => ({
        minute:540+j, open:9400, high:j === 60 ? 9800 : 9400, low:9400, close:9400, volume:1,
      }))});
  }
  return {stage:'development', through:learn.at(-1).date, sets:{[ticker]:{learn}}, kospi};
}

test('Python artifact is byte pinned to its input and both policy targets', () => {
  const source = fixture();
  const input = patternV2Input(source);
  const child = spawnSync('python', ['-m','tools.pointb_patterns','--v2'], { input });
  assert.equal(child.status, 0, child.stderr?.toString());
  const bytes = child.stdout;
  const pin = sha(bytes);
  const rows = readPatternV2(bytes, input, pin);
  const last = rows.filter(x => x.date === source.through);
  assert.deepEqual(last.map(x => [x.at,x.entryMinute,x.score.targetPct,x.score.edge]),
    [[599,600,3,true],[599,600,7,false]]);
  assert.deepEqual(last, JSON.parse(bytes).rows.slice(-2));
  assert.throws(() => readPatternV2(bytes, input, '0'.repeat(64)));
  assert.throws(() => readPatternV2(bytes, input+' ', pin));
  const corrupt = Buffer.from(bytes.toString().replace('"edge":true','"edge":false'));
  assert.throws(() => readPatternV2(corrupt,input,pin));
});

test('sealed rows and post-cutoff prices rejected before serializing any bars', () => {
  for (const date of ['2026-07-13', '2026-08-11', '2026-03-15']) {
    const source = fixture();
    let read = false;
    source.sets[ticker].learn.push({date, get bars() {read = true; return [];}});
    assert.throws(() => patternV2Input(source));
    assert.equal(read,false);
  }
});

test('six-symbol validation consumes only frozen development history plus newer research tapes', () => {
  const {sets, kospi} = fixture();
  const learn = sets[ticker].learn;
  for (const k of ['005930','005850']) sets[k] = {learn};
  const weekdays = Array.from({length:110}, (_, i) => new Date(Date.UTC(2026,4,13+i)))
    .filter(d => ![0,6].includes(d.getUTCDay())).map(d => d.toISOString().slice(0,10))
    .filter(d => !['2026-05-25','2026-06-03','2026-07-17'].includes(d));
  const validation = learn.map((row,i) => {
    const date = weekdays[i];
    kospi[date] = 2400;
    return {...row,date};
  });
  for (const k of ['000660','009830','012330']) sets[k] = {validation};
  const source = {stage:'validation', through:validation.at(-1).date, sets, kospi};
  const run = () => {
    const input = patternV2Input(source);
    const child = spawnSync('python',['-m','tools.pointb_patterns','--v2'],{input});
    assert.equal(child.status,0,child.stderr?.toString());
    return readPatternV2(child.stdout,input,sha(child.stdout));
  };
  const initial = run();
  for (const i of [0, 30, 60, 61]) {
    const short = {...sets,'000660':{validation:validation.filter((_,j) => i !== j)}};
    assert.throws(() => patternV2Input({...source,sets:short}), /VALIDATION_WARMUP/);
  }
  assert(initial.length && initial.every(x => x.date >= '2026-08-11' && sets[x.ticker].validation));
  assert(initial.some(x => x.score.status === 'OK'));
  validation.at(-1).bars = []; // A later failure cannot influence prior scores.
  assert.deepEqual(run().filter(r => r.date < source.through),initial.filter(r => r.date < source.through));
  assert.throws(() => patternV2Input({...source,stage:'holdout'}));
});
