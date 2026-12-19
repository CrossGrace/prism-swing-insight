import {test} from 'node:test';
import assert from 'node:assert/strict';
import {plan,preview,evaluate,prepared} from '../tools/pointb_session.mjs';
import {researchReplay} from '../tools/point_b_agentic.mjs';

const a={risk:'LOW',action:'ALLOW',entryFactor:1,spacingFactor:1,weights:[35,25,10,10,10,10,0],
  targetFactors:[1,1,1],rationale:'ok',warning:'risk',evidence_ids:['PRICE'],links:[]};
const ids=['PRICE'];
function bars(p) {return [['090000',p,p,p,p,10],['151900',p,p,p,p,10]];}
const source={version:1,ticker:'010060',validationStart:'2026-12-16',sessions:[
  ['2026-12-15',bars(200000)],['2026-12-16',bars(200000)],['2026-12-17',bars(180000)]]};

test('bounded six-step preview matches Point B execution prices and risk veto',()=>{
  const d=prepared(source);
  const orders=preview(d.slice(0,2),{},a,ids);
  assert.equal(orders.buys.length,6);
  assert.equal(orders.buys[0].limit,184000);
  const run=researchReplay(d,new Map([[d.at(-1).date,plan(a,ids)]]));
  assert.deepEqual(orders.buys.map(b=>b.limit),run.orders.map(b=>b.limit));
  assert.equal(orders.buys[0].qty,run.events[0].qty);
  assert.throws(()=>plan({...a,risk:'HIGH'},ids));
  assert.throws(()=>plan({...a,evidence_ids:[]},ids));
  assert.throws(()=>plan({...a,entryFactor:0.5},ids));
  const hold=preview(d,{'2026-12-17':{answer:a,ids}},{...a,risk:'HIGH',action:'AVOID'},ids);
  assert.equal(hold.buys.length,0);
  assert.equal(hold.sells.length,3);
  assert.equal(hold.inventory.shares,run.account.shares);
});

test('no implicit ON when rows are missing or invalid; future bar cannot change earlier order',()=>{
  const r=evaluate(source,{});
  assert.equal(r.normal.trial,null);
  const answers={'2026-12-16':a,'2026-12-17':{...a,weights:[]}};
  const result=evaluate(source,answers);
  assert.deepEqual(result.invalid,['2026-12-17']);
  assert.equal(result.observedAgentReturn,null);
  assert.equal(result.normal.trial.entries,0);
  const before=x=>preview(prepared(x).slice(0,2),{},a,ids);
  const copy=structuredClone(source);
  copy.sessions[2][1]=bars(500000);
  assert.deepEqual(before(copy),before(source));
});
