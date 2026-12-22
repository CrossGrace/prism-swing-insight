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

import {R4_SIZING} from '../tools/point_b_agentic.mjs';

const session=(date,bars,priorCompleteClose=200000)=>({date,bars,priorCompleteClose,sessionStartMinute:540});
const simulateR4=(days,options={})=>researchReplay(days,
  new Map(days.map(d=>[d.date,plan(a,ids)])),false,{sizing:R4_SIZING,...options});
const rally=[bar(540,183000),bar(541,200000,225000)];
const gain=session('2026-12-16',rally);

test('R4 compounds net cash, preserves legacy quantities and divides only remaining shares',()=>{
  const days=[gain,session('2026-12-17',rally),session('2026-12-18',rally)];
  const run=simulateR4(days);
  assert.deepEqual(run.events.map(e=>e.qty),[18,6,6,6,19,7,6,6,20,7,7,6]);
  assert.equal(run.orders[6].equity,run.events[3].cash);
  assert.equal(run.orders[12].equity,run.events[7].cash);
  assert.equal(run.account.shares,0);
  const legacy=researchReplay(days,null);
  assert.deepEqual(legacy.events.filter(e=>e.side==='buy').map(e=>e.qty),[18,18,18]);
  assert.ok(legacy.orders.every(o=>!Object.hasOwn(o,'equity')));
  const crash=Array.from({length:6},(_,i)=>bar(540+i,150000));
  const stopped=simulateR4([session(gain.date,crash),days[1]]);
  const stop=stopped.events.find(e=>e.reason==='STOP');
  assert.ok(stop.cash>0 && stop.cash<10000000);
  assert.equal(stopped.orders[6].qty,Math.floor(stop.cash*.35/(184000*1.003)));
  assert.ok(stopped.events.every(e=>e.cash>=0));
});

test('R4 marks held shares at order time and freezes quantities until replacement',()=>{
  const first=session(gain.date,[bar(540,183000)]);
  const opening=simulateR4([first]).account;
  const next=session('2026-12-17',[],200000);
  const before=simulateR4([first,next]).account.book.pending;
  const eq=opening.cash+opening.shares*200000;
  assert.equal(before[0].equity,eq);
  assert.equal(before[0].qty,Math.floor(eq*.25/(before[0].limit*1.003)));
  const update=revision(7,601,190000);
  const changes=new Map([[next.date,[update]]]);
  const revised=simulateR4([first,next],{changes}).account.book.pending;
  assert.equal(revised[0].equity,opening.cash+opening.shares*190000);
  assert.ok(revised.every(o=>o.activeMinute===601));
  assert.ok(revised.reduce((x,o)=>x+o.qty*o.limit*1.003,0)<=opening.cash);
  const filled=simulateR4([first,{...next,bars:[{...bar(600,190000,191000),open:190000,close:190000},bar(601,179000)]}],{changes});
  assert.equal(filled.events[1].minute,601);
  assert.equal(filled.events[1].qty,revised[0].qty);
  assert.deepEqual(filled.account.book.pending,revised.slice(1));
  const partial=simulateR4([session(gain.date,[rally[0],bar(541,198000,199000)]),next],{changes});
  assert.equal(partial.account.shares,12);
  assert.deepEqual(partial.account.book.pending,[]);
});

import {forward,R4} from '../tools/oci_r4.mjs';
import {paperRuns,policyModelLabel} from '../dashboard/swing/gui/model.mjs';

test('policy captions distinguish the next model from the archived R4 responses',()=>{
  assert.equal(policyModelLabel('s1','Astra 6.3 · low'),'S1 | Astra 6.3 Low');
  assert.equal(policyModelLabel('base','Astra 6.3 · low','고정 Point B'),'고정 Point B');
  assert.equal(policyModelLabel('r3',null),'R3 | 모델 미확인');
  const r4={decisionEligible:false,mode:'PAPER_ONLY'};
  const oci={study:{days:[],scenarios:{normal:{}}},pattern:{scenarios:{normal:{}},r4}};
  const title=()=>paperRuns({oci,decisionModel:{model:'gpt-6.3-astra',effort:'low'}})[0].name;
  assert.equal(title(),'R4 | 모델 미확인');
  r4.modelLabel='Luna 6 · max';
  assert.equal(title(),'R4 | Luna 6 Max');
  oci.study.modelLabel='Luna 6 · max';
  oci.pattern.r3={decisionEligible:false,mode:'PAPER_ONLY'};
  const names=Object.fromEntries(paperRuns({oci}).map(r=>[r.id,r.name]));
  assert.equal(names.trial,'Point B + Agentic | Luna 6 Max');
  assert.equal(names.r3,'R3 | Luna 6 Max');
  assert.equal(names.base,'고정 Point B | 규칙 기반');
  assert.equal(names.rebound,'반등 확인 | 규칙 기반');
});


test('R4 starts flat with its own six orders and only revises from a known hourly close',()=>{
  const row={...session(R4.firstDay,[]),continuousLast:919,signals:[],answer:a,ids};
  const initial=forward([row]);
  assert.equal(initial.id,384872);
  assert.equal(initial.equity,10000000);
  assert.deepEqual(initial.buys.map(b=>b.qty),[5,5,5,11,11,17]);
  assert.equal(initial.buys[0].limit,180000);
  assert.deepEqual(initial.sells,[192600,196200,199800]);
  const signal={at:600,status:'OK',close:190000,methods:{pattern:[7,'EDGE']}};
  const current={...row,bars:[{...bar(599,190000,191000),open:190000,close:190000}],signals:[signal]};
  const revised=forward([current]);
  assert.equal(revised.buys[0].activeMinute,601);
  assert.equal(revised.buys[0].limit,188000);
  assert.throws(()=>forward([{...current,signals:[{...signal,close:180000}]}]));
  assert.throws(()=>forward([row,row]));
  assert.deepEqual(forward([{...current,answer:{...a,risk:'HIGH',action:'AVOID'}}]).buys,[]);
  assert.equal(forward([{...row,answer:{...a,action:'WAIT'}}]).buys[0].limit,180000);
  const missing=forward([{...current,signals:[{at:600,status:'MISSING'}]}]);
  assert.equal(missing.missingHours,1);
  assert.deepEqual(missing.buys,initial.buys);
  const oci={study:{days:[],scenarios:{normal:{}}},pattern:{scenarios:{normal:{}},
    r4:{decisionEligible:false,mode:'PAPER_ONLY'},r3:{decisionEligible:false,mode:'PAPER_ONLY'}}};
  assert.deepEqual(paperRuns({oci}).slice(0,4).map(x=>x.id),['r4','base','trial','r3']);
  oci.pattern.r4.decisionEligible=true;
  assert.equal(paperRuns({oci})[0].id,'base');
});

test('R4 tick bands and late close apply to held positions without changing legacy execution',async()=>{
  const {researchLimit}=await import('../tools/point_b_agentic.mjs');
  assert.equal(researchLimit(199999),199900);
  assert.equal(researchLimit(199999,true),200000);
  assert.equal(researchLimit(200499),200000);
  assert.equal(researchLimit(200499,true),200500);
  const day=(date,bars,continuousLast=919)=>({...session(date,bars),continuousLast,answer:a,ids,signals:[]});
  const barAt=(minute,low=185000)=>({minute,open:185000,high:185000,low,close:185000,volume:10});
  const days=[day(R4.firstDay,[barAt(540,179000),barAt(919)]),
    day('2026-12-22',[barAt(919)]),day('2026-12-23',[barAt(919)],979)];
  const held=forward(days);
  assert.equal(held.shares,5);
  assert.equal(held.buys[0].equity,held.cash+held.shares*200000);
  days[2].bars.push(barAt(979));
  const result=forward(days);
  assert.equal(result.shares,0);
  assert.deepEqual(result.fills.map(x=>[x.reason,x.minute]),[['TIME',979]]);
  days[1].bars=[];
  assert.throws(()=>forward(days),/MISSING_FINAL_BAR/);
});

test('R4 delayed inception needs an explicit ordered missing prefix, never a gap in the book',()=>{
  const later={...session('2026-12-22',[]),continuousLast:919,signals:[],answer:a,ids};
  assert.throws(()=>forward([later]));
  for (const missingBeforeStart of [[R4.firstDay,R4.firstDay],['2026-12-20'],[R4.firstDay,later.date]]) {
    assert.throws(()=>forward([{...later,missingBeforeStart}]));
  }
  const rows=[{...later,missingBeforeStart:[R4.firstDay]}];
  assert.deepEqual(forward(rows),forward([{...later,date:R4.firstDay}]));
  assert.throws(()=>forward([...rows,{...later,date:'2026-12-23',missingBeforeStart:[later.date]}]));
});
