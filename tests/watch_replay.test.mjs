import {test} from 'node:test';
import assert from 'node:assert/strict';
import {researchLimit, researchReplay} from '../tools/point_b_agentic.mjs';
import {compare, morning} from '../tools/watch_replay.mjs';
import {prepared} from '../tools/pointb_session.mjs';

const opinion = {risk:'LOW',action:'WAIT',entryFactor:1,spacingFactor:1,weights:[35,25,10,10,10,10,0],
  targetFactors:[1,1,1],rationale:'synthetic',warning:'synthetic',evidence_ids:['PRICE'],links:[]};
const execution = 'krx-equities-v1';

test('research-only equity order tick boundaries and exact grid values',()=>{
  for (const [boundary, before, after] of [[2000,1,5],[5000,5,10],[20000,10,50],[50000,50,100],
    [200000,100,500],[500000,500,1000]]) {
    assert.equal(researchLimit(boundary-1),boundary-before);
    assert.equal(researchLimit(boundary-0.5,true),boundary);
    assert.equal(researchLimit(boundary),boundary);
    assert.equal(researchLimit(boundary+1,true),boundary+after);
  }
  assert.equal(researchLimit(100000*1.1,true),110000);
});

test('R3 uses frozen conditional entry, veto, no company evidence',()=>{
  assert.deepEqual(morning(opinion),{status:'ALLOW',entryDip:10,spacing:.625,
    weights:[15,15,15,15,20,20,0],targets:[7,9,11]});
  assert.equal(morning({...opinion,action:'AVOID',risk:'HIGH'}).status,'WAIT');
  assert.throws(()=>morning({...opinion,evidence_ids:['FRED']}));
});

test('KRX corrected simulation uses late close for time exit and rejects trailing gap',()=>{
  const bars=[919,979].map(minute=>({minute,open:100000,low:100000,high:100000,close:100000,volume:1}));
  const days=[{date:'2026-11-19',bars,sessionStartMinute:600,continuousLast:979,priorCompleteClose:100000}];
  const seed={cash:9900000,shares:1,position:{age:2,day:-2,stage:1,sold:0,avg:100000,anchor:100000}};
  const replay = () => researchReplay(days,null,false,{seed,execution});
  assert.equal(replay().events[0].minute,979);
  assert.equal(researchReplay(days,null,false,{seed}).events[0].minute,919);
  bars.pop();
  assert.throws(replay,/MISSING_FINAL_BAR/);
});

test('same price tape, symbol isolation, mandatory date-specific opinions and hourly evidence',()=>{
  const dates=['2026-12-17','2026-12-18'];
  const bars=Array.from({length:380},(_,i)=>{
    const m=i+540, price=i===10?41000:46900;
    return [String(Math.floor(m/60)).padStart(2,'0')+String(m%60).padStart(2,'0')+'00',
      price,price,price,price,50];
  });
  const ticker='005850';
  const dataset={ticker,version:1,validationStart:dates[1],sessions:dates.map(d=>[d,bars])};
  assert.throws(()=>prepared(dataset));
  const signals={[dates[1]]:[600,660,720,780,840,900].map(at=>({at,status:'MISSING'}))};
  const body={ticker,dataset,calendar:dates.map(d=>[d,540,919]),answers:{[dates[1]]:opinion},signals};
  const result=compare(body);
  assert.equal(result.missingHours.length,6);
  assert.equal(result.normal.candidate.entries,1);
  assert.equal(result.normal.fixed.entries,1);
  assert.equal(result.costs.capital,10_000_000);
  assert.throws(()=>compare({...body,ticker:'010060'}));
  assert.throws(()=>compare({...body,signals:{}}));
  assert.throws(()=>compare({...body,answers:{}}));
});
