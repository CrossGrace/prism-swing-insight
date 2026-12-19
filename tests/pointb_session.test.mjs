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

import {book} from '../tools/pointb_book.mjs';
import {changes,revision} from '../tools/pointb_compare.mjs';
const original={...preview(prepared(source).slice(0,2),{},a,ids),date:'2026-12-17',answer:a,ids};
const bar=(minute,low,high=200000)=>({minute,open:200000,high,low,close:200000,volume:100});
const edit={level:7,minute:601,ceiling:200000,targetFactors:[.9,1,1]};

test('hourly replacement only acts after the checkpoint, keeps fills and locks exits',()=>{
  const first=book({original,opening:540,edits:[],bars:[]});
  assert.deepEqual(first.buys,original.buys.map(({stage,limit,qty})=>({stage,limit,qty})));
  assert.deepEqual(first.sells,original.sells);
  const update=bars=>book({original,opening:540,edits:[edit],bars});
  const next=update([bar(600,186000)]);
  assert.equal(next.fills.length,0);
  assert.equal(next.buys[0].limit,188000);
  assert.ok(next.sells[0]<Math.ceil(188000*1.07/500)*500);
  const fill=update([bar(600,186000),bar(601,186000)]);
  assert.equal(fill.fills[0].minute,601);
  assert.equal(fill.fills[0].price,188000);
  const held=update([bar(540,183000)]);
  assert.equal(held.stage,1);
  assert.ok(held.buys.every(b=>b.stage>1&&b.limit<184000));
  const exited=update([bar(540,183000),bar(541,200000,240000),bar(602,170000)]);
  assert.equal(exited.shares,0);
  assert.deepEqual(exited.buys,[]);
  assert.equal(exited.exited,true);
});

test('vetoes, bad targets, out-of-order amendments, hard stop and delayed open',()=>{
  for(const edits of [[{...edit,level:8}],[{...edit,targetFactors:[1,2,1]}],[edit,{...edit,minute:600}]])
    assert.throws(()=>book({original,opening:540,edits,bars:[]}));
  assert.throws(()=>book({original:{...original,answer:{...a,risk:'HIGH',action:'AVOID'}},
    opening:540,edits:[edit],bars:[]}));
  const stop=book({original,opening:540,edits:[edit],bars:Array.from({length:8},(_,i)=>bar(601+i,150000))});
  assert.equal(stop.fills.length,7);
  assert.equal(stop.fills.at(-1).side,'sell');
  assert.equal(stop.shares,0);
  for (const level of [1,2,3]) assert.deepEqual(book({original,opening:540,edits:[{...edit,level}],bars:[]}).buys,[]);
  assert.ok(revision(7,661,200000).spacing<revision(5,661,200000).spacing);
  const rows=[660,720].map(at=>({at,methods:{drop:[7]},close:190000}));
  assert.deepEqual(changes(rows,'drop'),[revision(7,661,190000)]);
});

const day = (date, bars) => ({date,bars,complete:true,close:200000,priorCompleteClose:200000,sessionStartMinute:540});
const rally = [bar(540,183000),bar(541,200000,225000)];
const win = day('2026-12-16',rally);
const nextMorning = (days,previous) => ({...preview(days,previous,a,ids),answer:a,ids,
  date:days.at(-1).date===win.date?'2026-12-17':'2026-12-18'});
const project = (original,bars=[],edits=[]) => book({original,bars,opening:540,edits});

test('paper re-entry uses net proceeds across preopen, replacements, fills and next-day replay',()=>{
  const next=nextMorning([win],{[win.date]:original});
  const cash=project(original,rally).cash;
  assert.equal(next.inventory.cash,cash);
  assert.equal(next.inventory.shares,0);
  assert.equal(next.sizing,'NET_CASH_V1');
  assert.equal(next.buys[0].qty,19);
  assert.equal(next.buys[0].qty,Math.floor(cash*.35/(184000*1.003)));
  assert.deepEqual(project(next).buys,next.buys.map(({stage,limit,qty})=>({stage,limit,qty})));
  const changed=project(next,[bar(600,195000)],[edit]).buys[0];
  assert.equal(changed.qty,Math.floor(cash*.35/(changed.limit*1.003)));
  assert.equal(project(next,[bar(601,186000)],[edit]).fills[0].qty,changed.qty);
  const exit=project(next,rally);
  assert.deepEqual(exit.fills.map(e=>e.qty),[19,7,6,6]);
  assert.equal(exit.shares,0);
  const third=nextMorning([win,day(next.date,rally)],{[win.date]:original,[next.date]:next});
  assert.equal(third.inventory.cash,exit.cash);
  assert.equal(third.buys[0].qty,20);
});

test('paper losses shrink the next budget and a held position keeps its original budget',()=>{
  const crash=Array.from({length:6},(_,i)=>bar(540+i,150000));
  const stopped=project(original,crash);
  assert.ok(stopped.cash>0 && stopped.cash<10000000 && !stopped.shares);
  const next=nextMorning([day(win.date,crash)],{[win.date]:original});
  assert.equal(next.buys[0].qty,Math.floor(stopped.cash*.35/(184000*1.003)));
  assert.ok(next.buys[0].qty<original.buys[0].qty);
  const gain=nextMorning([win],{[win.date]:original});
  const held=nextMorning([win,day(gain.date,[bar(540,183000)])],{[win.date]:original,[gain.date]:gain});
  assert.equal(held.seed.position.budget,gain.seed.cash);
  assert.deepEqual(held.buys,gain.buys.slice(1));
  const adds=project(held,crash);
  assert.deepEqual(adds.fills.slice(0,5).map(e=>e.qty),held.buys.map(b=>b.qty));
  assert.equal(adds.fills.at(-1).qty,gain.buys.reduce((n,b)=>n+b.qty,0));
  assert.ok(adds.cash>=0 && !adds.shares);
});

test('legacy plans remain capped and unknown sizing cannot authorize a paper order',()=>{
  const legacy=nextMorning([win],{[win.date]:original});
  delete legacy.sizing;
  assert.equal(project(legacy).buys[0].qty,18);
  const exit=project(legacy,rally);
  assert.equal(exit.fills[0].qty,18);
  assert.equal(nextMorning([win,day(legacy.date,rally)],{[win.date]:original,[legacy.date]:legacy}).inventory.cash,exit.cash);
  assert.throws(()=>project({...legacy,sizing:'unknown'}),/INVALID_POINT_B_SIZING/);
  assert.throws(()=>project({...original,seed:{cash:100,shares:1,position:{}}}),/INVALID_POINT_B_BUDGET/);
});
