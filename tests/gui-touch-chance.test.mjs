import {test,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {recordText,shares,touchChance,touchRecord,touchText,touchView,wideText,yearEndText} from '../dashboard/swing/gui/touch-chance.mjs';
import {entryView,renderSymbol} from '../dashboard/swing/gui/symbol-view.mjs';

// Every test but the first reads an invented table: 0.50 at 0.1, then 0.01 less a step, 0.01 at 5.0.
const real=[...shares], invented=Array.from({length:50},(_,i)=>(50-i)/100);
const fill=list=>shares.splice(0,shares.length,...list);
beforeEach(()=>{ fill(invented); });
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-9,a+' is not '+b);
const said=(x,{range=2,...over}={})=>touchChance({price:1000*(1-x*range/100),close:1000,range,date:'2026-03-10',...over});
const FORMULA=[1.127,1.405,1.743,2.18,2.735];

test('the table of the study has 50 numbers that never rise and gives 9.8% at the first step',()=>{
  fill(real);
  assert.equal(real.length,50);
  assert.ok(real.every((n,i)=>n>0 && n<1 && (!i || n<=real[i-1])));
  assert.ok(real[0]>real[9] && real[9]>real[19] && real[19]>real[49]);
  assert.ok(Math.abs(said(1.127)-.098)<=.003);
});

test('grid points, the way between them, and both ends',()=>{
  near(said(.1),.5); near(said(1),.41); near(said(1.05),.405); near(said(5),.01);
  near(said(1,{range:7}),.41);
  assert.equal(said(5.2),0);
  for(const x of [.01,.05,.099]) assert.equal(said(x),null);
  assert.equal(said(0),1);
  assert.equal(said(-1),1);
});

test('nothing known leaves nothing said',()=>{
  for(const over of [{range:null},{range:NaN},{range:0},{close:null},{price:undefined},{date:undefined}]) assert.equal(said(1,{range:2,...over}),null);
  fill([]);
  for(const x of [-1,0,1,6]) assert.equal(said(x),null);
  assert.deepEqual([.1249,.01,.0099,0,1,null,undefined,NaN].map(touchText),['12%','1%','1% 미만','1% 미만','100%','미확인','미확인','미확인']);
});

test('the evenings from 12-26 to 12-31 have no number, not even at the close',()=>{
  for(const day of ['26','28','30','31']) for(const x of [0,1,6]) assert.equal(said(x,{date:'2026-12-'+day}),null,day);
  for(const date of ['2026-12-25','2027-01-04','2026-11-28']) near(said(1,{date}),.41);
});

// 20 even days that end on Friday 2026-03-13: a close of 1,000 and a range of 2%.
const daysTo=(end,count)=>Array.from({length:count},(_,i)=>new Date(Date.parse(end)-(count-1-i)*86400000).toISOString().slice(0,10));
const flat=date=>({date,open:1000,high:1010,low:990,close:1000,volume:5});
const friday='2026-03-13', monday='2026-03-16', even=daysTo(friday,20).map(flat), last={regular:1000};
const plan={date:monday,held:false,status:'ALLOW',anchor:1000,sellAll:940,stages:[1,2].map(stage=>({stage,level:stage,weight:10,price:1000-stage*20}))};
const live=over=>({state:'ok',today:monday,date:monday,mode:'LIVE',policy:'r7',position:{held:false},plan,...over});
const view=over=>touchView({daily:even,last,live:null,paper:null,...over});
const paper=(...dates)=>({policy:'s1',items:[{policy:'s1',book:{shares:0,days:dates.map(date=>({date,close:970,lastMinute:600}))}}]});

test('evening, weekend and running session name the session they speak about',()=>{
  assert.deepEqual([view().date,view().head],[null,'다음 거래일에 닿을 확률']);
  // On Saturday the last record of the executor is that of Friday, and a new date alone is no session.
  assert.equal(view({live:live({today:'2026-03-14',date:friday,plan:null})}).head,'다음 거래일에 닿을 확률');
  assert.equal(view({live:live()}).head,'오늘 닿을 확률');
  assert.equal(view({paper:paper(friday,monday)}).head,'03/16에 닿을 확률');
  // The bar of the day is stored: the next session is meant.
  assert.equal(view({live:live({today:friday,date:friday,plan:null})}).head,'다음 거래일에 닿을 확률');
  // Two later sessions are known, so a bar is missing.
  assert.equal(view({live:live(),paper:paper('2026-03-15')}),null);
  assert.equal(touchView({daily:[],last:null,live:null,paper:null}),null);
});

test('the chance comes from the regular close before the open, also for a step already reached',()=>{
  const v=entryView({daily:even,last,live:live(),paper:paper(monday)});
  assert.equal(v.price,970);
  assert.deepEqual(v.steps.map(s=>[s.distance>=0,s.chance]),[[true,'41%'],[false,'31%']]);
  assert.deepEqual(entryView({daily:even,last,live:null,paper:null}).steps.map(s=>s.chance),['40%','37%','34%','29%','24%']);
  // The last price with later trades is no regular close.
  assert.ok(entryView({daily:even,last:null,live:null,paper:null}).steps.every(s=>s.chance==='미확인'));
  assert.ok(entryView({daily:even,last,live:live({plan:{...plan,anchor:985}}),paper:null}).steps.every(s=>s.chance==='미확인'));
  fill([]);
  assert.ok(entryView({daily:even,last,live:live(),paper:null}).steps.every(s=>s.chance==='미확인'));
});

test('a plan of another day, on another base or of an open position does not fit',()=>{
  const v=view({live:live()});
  assert.equal(v.fits(plan),true);
  for(const over of [{anchor:985},{anchor:undefined},{date:friday},{held:true}]) assert.equal(v.fits({...plan,...over}),false);
  assert.equal(view({last:{regular:null},live:live()}).fits(plan),false);
});

// ---- said against actual ----
const past=daysTo('2027-01-04',20).map(flat);
const later=count=>[...past,...Array.from({length:count},(_,i)=>flat(new Date(Date.parse('2027-01-05')+i*86400000).toISOString().slice(0,10)))];
const closes=daily=>new Map(daily.map(b=>[b.date,b.close]));
const record=(daily,...rest)=>touchRecord(daily,FORMULA,closes(daily),...rest);

test('the record counts no session before its first day and none without trading',()=>{
  assert.equal(record(past).sessions.length,0);
  const daily=later(3);
  assert.deepEqual(record(daily).sessions.map(s=>s.date),['2027-01-05','2027-01-06','2027-01-07']);
  assert.deepEqual(record(daily,'2027-01-07').sessions.map(s=>s.date),['2027-01-07']);
  daily[21]={...daily[21],volume:0,low:1};
  const {sessions,first}=record(daily);
  assert.deepEqual([sessions.map(s=>s.date),first.touched],[['2027-01-05','2027-01-07'],0]);
});

test('the record reads the bars before a session, its regular close and its low',()=>{
  const daily=later(2);
  daily[20]={...daily[20],low:970};                      // steps at 977.46, 971.9, 965.14 ...
  const {first,all,sessions}=record(daily);
  assert.deepEqual([first.count,first.touched,first.share,all.count,all.touched],[2,1,.5,10,2]);
  near(sessions[0].rows[0].said,said(1.127));
  near(first.said,(sessions[0].rows[0].said+sessions[1].rows[0].said)/2);
  // A daily bar can end with a later trade. Without the regular close of the evening nothing was said.
  const known=closes(daily);
  known.set('2027-01-04',990);
  assert.equal(touchRecord(daily,FORMULA,known).sessions[0].rows[1].touched,false);
  known.delete('2027-01-04');
  assert.deepEqual(touchRecord(daily,FORMULA,known).sessions.map(s=>s.date),['2027-01-06']);
});

test('the first session after the year-end evening has no said number and does not count',()=>{
  const daily=[...daysTo('2026-12-30',20),'2027-01-04','2027-01-05'].map(flat);
  assert.deepEqual(record(daily,'2027-01-04').sessions.map(s=>s.date),['2027-01-05']);
});

test('the record speaks from the fifth session on',()=>{
  const wait='기록은 1월 5일 거래부터 셉니다.';
  assert.equal(recordText(record(past)),wait);
  assert.equal(recordText(record(later(4))),wait);
  const daily=later(5);
  assert.equal(recordText(record(daily)),'1월 5일부터 5거래일: 1차 가격에 닿는다고 평균 40%라고 했고, 실제로 0번(0%) 닿았습니다.');
  daily[22]={...daily[22],low:900};
  assert.match(recordText(record(daily)),/실제로 1번\(20%\) 닿았습니다\.$/);
});

// ---- the page ----
class Element {
  constructor(tag) { this.tag=tag; }
  children=[]; attrs={}; dataset={}; own=''; hidden=false; clientWidth=354;
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children=items; this.own=''; }
  set textContent(v) { this.children=[]; this.own=String(v); }
  get textContent() { return this.own+this.children.map(c=>c.textContent).join(' '); }
  setAttribute(k,v) { this.attrs[k]=String(v); }
  getBoundingClientRect() { return {left:0,top:0,width:this.clientWidth}; }
  scrollIntoView() {}
}
const add=(parent,tag,text,name)=>{ const el=new Element(tag); if(text!=null) el.textContent=text; if(name) el.className=name; parent.append(el); return el; };
const button=(parent,label,click)=>{ const el=add(parent,'button',label); el.onclick=click; return el; };
async function page(t,mode,over={},days=null) {
  const saved=['document','ResizeObserver','fetch'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]);
  t.after(()=>saved.forEach(([key,old])=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]));
  globalThis.document={createElementNS:(_,tag)=>new Element(tag),hidden:true};
  globalThis.ResizeObserver=class { observe() {} disconnect() {} };
  const daily=over.bars??even, answer={ticker:'005930',name:'삼성전자',missing:[],minutesFrom:null,last,paper:null,live:live({restricted:true}),...over,
    daily:{rows:daily.map(b=>[b.date,b.open,b.high,b.low,b.close,b.volume]),asOf:friday+'T11:00:00Z'}};
  globalThis.fetch=async url=>{ const found=url.includes('symbol-chart')?answer:url.includes('symbol-days')?days:null;
    return {ok:!!found,status:found?200:503,headers:{get:()=>'application/json'},json:async()=>structuredClone(found)}; };
  const root=new Element('div'), shown=renderSymbol({add,button},root,{ticker:'005930',mode,symbols:[],navigate() {}});
  await new Promise(done=>setTimeout(done,20));
  shown.disconnect();
  return root.textContent.replace(/\s+/g,' ');
}

test('both tables show the chance as a trial, and the live one hides it on another base',async t=>{
  const entry=await page(t,'price',{live:null});
  assert.match(entry,/남은 거리 다음 거래일에 닿을 확률 시험 중 1차 977원 -2\.25% 40%/);
  assert.match(entry,/시험 중이라 주문에는 쓰지 않고, 닿아도 체결되지 않을 수 있습니다\. 기록은 1월 5일 거래부터 셉니다\./);
  assert.ok(!entry.includes(wideText) && !entry.includes(yearEndText));
  const now=await page(t,'live');
  assert.match(now,/오늘 닿을 확률: 장 전 기준 · 시험 중 단계 가격 기준가 대비 비중 닿을 확률 1차 980원 -1% 10% 41%/);
  assert.match(now,/940원에 닿으면 모두 팝니다\(오늘 닿을 확률 21%\)/);
  assert.doesNotMatch(await page(t,'live',{live:live({restricted:true,plan:{...plan,anchor:985}})}),/닿을 확률/);
});

test('a wide daily range and the year-end say so under the table',async t=>{
  const wide=n=>even.map(b=>({...b,high:1000+n*5,low:1000-n*5}));
  assert.ok((await page(t,'price',{live:null,bars:wide(5)})).includes(wideText));
  assert.ok(!(await page(t,'price',{live:null,bars:wide(4.9)})).includes(wideText));
  const rest=await page(t,'price',{live:null,bars:daysTo('2026-12-30',20).map(flat)});
  assert.match(rest,/1차 977원 -2\.25% 적지 않음/);
  assert.ok(rest.includes(yearEndText));
});

test('the record on the page needs the regular closes of the daily summary',async t=>{
  const bars=later(5), days={ticker:'005930',days:bars.map(b=>({date:b.date,price:{close:b.close}})),missing:[],sealed:[]};
  assert.match(await page(t,'price',{live:null,bars},days),/1월 5일부터 5거래일: 1차 가격에 닿는다고 평균 40%라고 했고/);
  assert.match(await page(t,'price',{live:null,bars}),/견준 기록은 미확인입니다/);
});
