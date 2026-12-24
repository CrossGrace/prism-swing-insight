import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sma, rsi, macd, cloud, nearest, stacked, turns, trend, zones} from '../dashboard/swing/gui/indicators.mjs';
import {plot} from '../dashboard/swing/gui/mi-chart.mjs';
import {olderBars} from '../server/handlers/daily-history.mjs';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

let seed = 7;
const random = () => (seed = seed*16807%2147483647)/2147483647;
const bars = [];
for (let i=0,close=1000;i<260;i++) {
  const open = close*(1+(random()-0.5)*0.02);
  close = open*(1+(random()-0.5)*0.05);
  bars.push({open,close,high:Math.max(open,close)*(1+random()*0.01),low:Math.min(open,close)*(1-random()*0.01),volume:1000});
}
const closes = bars.map(b=>b.close);
const near = (a,b) => assert.ok(Math.abs(a-b)<1e-6,a+' is not '+b);

test('averages, RSI and MACD match the plain definitions and stay unknown without history',()=>{
  const line = sma(closes,20);
  assert.equal(line[18],null);
  near(line[200],closes.slice(181,201).reduce((a,b)=>a+b)/20);
  const strength = rsi(closes);
  assert.equal(strength[13],null);
  let up=0,down=0;
  for(let i=1;i<=14;i++){ const d=closes[i]-closes[i-1]; if(d>0) up+=d; else down-=d; }
  near(strength[14],100-100/(1+up/down));
  assert.equal(rsi(Array(20).fill(5)).at(-1),50);
  assert.equal(rsi(Array.from({length:20},(_,i)=>i+1)).at(-1),100);
  const ema = n => closes.reduce((e,v)=>e+2/(n+1)*(v-e));
  const m = macd(closes);
  assert.equal(m[59],null);
  near(m.at(-1).line,ema(12)-ema(26));
  near(m.at(-1).gap,m.at(-1).line-m.at(-1).signal);
});

test('the cloud on screen was calculated 26 sessions earlier',()=>{
  const c = cloud(bars), middle = (to,n) => { const w=bars.slice(to-n+1,to+1);
    return (Math.max(...w.map(b=>b.high))+Math.min(...w.map(b=>b.low)))/2; };
  assert.equal(c[76],null);
  near(c[77].b,middle(51,52));
  near(c[200].a,(middle(174,9)+middle(174,26))/2);
});

test('no value changes when later bars arrive',()=>{
  const cut = bars.slice(0,200), short = cut.map(b=>b.close);
  assert.deepEqual(sma(closes,60).slice(0,200),sma(short,60));
  assert.deepEqual(rsi(closes).slice(0,200),rsi(short));
  assert.deepEqual(macd(closes).slice(0,200),macd(short));
  assert.deepEqual(cloud(bars).slice(0,200),cloud(cut));
  assert.deepEqual(turns(bars).filter(p=>p.i<197),turns(cut));
});

test('turning points need three later bars, zones need two touches',()=>{
  const flat = [10,11,12,15,12,11,10,11,12,15.2,12,11,10].map(v=>({high:v+0.5,low:v-0.5}));
  const points = turns(flat);
  assert.deepEqual(points.map(p=>[p.i,p.kind]),[[3,'high'],[6,'low'],[9,'high']]);
  assert.equal(turns(flat.slice(0,12)).length,2);
  assert.deepEqual(zones(points),[{low:15.5,high:15.7,touches:2}]);
  const t = trend(points,'high');
  near(t.at(3),15.5); near(t.at(9),15.7);
  assert.equal(trend(points,'low'),null);
});

test('labels at nearly the same height are moved apart and stay above the floor',()=>{
  assert.deepEqual(stacked([50,20,22,24],14,200),[[1,20],[2,34],[3,48],[0,62]]);
  assert.deepEqual(stacked([90,95],14,100),[[0,86],[1,100]]);
  assert.deepEqual(stacked([10,60],14,100),[[0,10],[1,60]]);
  assert.deepEqual(stacked([],14,100),[]);
});

test('only the closest zones are drawn, named by their side of the price',()=>{
  const list=[10,20,30,40,50,60].map(v=>({low:v,high:v+1,touches:2}));
  assert.deepEqual(nearest(list,40.5).map(z=>[z.low,z.name]),[[20,'지지'],[30,'지지'],[40,'현재가'],[50,'저항'],[60,'저항']]);
  assert.deepEqual(nearest([],40),[]);
});

class Element {
  constructor(tag) { this.tag=tag; }
  children=[];
  append(el) { this.children.push(el); }
  replaceChildren() { this.children=[]; }
  setAttribute(k,v) { this[k]=String(v); }
  all() { return [this,...this.children.flatMap(el=>el.all())]; }
}
function render(t,chart,context,width=340) {
  const prior={document:globalThis.document,ResizeObserver:globalThis.ResizeObserver};
  t.after(()=>Object.assign(globalThis,prior));
  globalThis.document={createElementNS:(_,tag)=>new Element(tag)};
  globalThis.ResizeObserver=class { observe() {} };
  const box=new Element('section');
  plot((parent,tag,text,cls)=>{
    const el=new Element(tag);
    Object.assign(el,{textContent:text,className:cls,clientWidth:width});
    parent.append(el);
    return el;
  },box,{chart,context,series:'1d',date:chart[0].day},()=>'');
  return {box,over:name=>box.all().filter(el=>el['data-overlay']===name),
    button:name=>box.all().find(el=>el.tag==='button'&&el.textContent===name),
    legend:()=>box.all().find(el=>el.className==='mi-legend').all().map(el=>el.textContent).filter(Boolean)};
}
const day = i => new Date(Date.UTC(2026,0,1)+i*86400000).toISOString().slice(0,10);
const rows = bars.slice(160).map((payload,i)=>({day:day(i),slot:'1d',entity:'KR.010060',payload})).reverse();
const older = bars.slice(0,160).map(b=>[b.high,b.low,b.close]).reverse();

for (const width of [340,1150]) test('overlays stay inside the picture and follow the buttons at '+width,t=>{
  const ui=render(t,rows,older,width);
  assert.equal(ui.over('ma').length,4);
  assert.equal(ui.over('rsi').length,1);
  assert.ok(ui.legend().some(v=>/^120일 [\d,]+$/.test(v)));
  assert.equal(ui.legend().filter(v=>v.includes('자료 부족')).length,0);
  for (const name of ['일목 구름','추세선','지지·저항','MACD']) {
    assert.equal(ui.button(name)['aria-pressed'],'false');
    ui.button(name).onclick();
    assert.equal(ui.button(name)['aria-pressed'],'true');
  }
  for (const name of ['cloud','trend','macd','macd-gap']) assert.ok(ui.over(name).length,name);
  const svg=ui.box.all().find(el=>el.tag==='svg');
  for (const name of ['rsi','macd']) for (const el of ui.over(name)) for (const [,x,v] of el.d.matchAll(/[ML]([\d.-]+) ([\d.-]+)/g))
    assert.ok(+x>=0 && +x<=width && +v>=0 && +v<=+svg.height);
  for (const name of ['cloud','trend','ma']) for (const el of ui.over(name)) assert.match(el['clip-path'],/^url\(#mi-clip-\d+\)$/);
  for (const name of ['일목 구름','추세선','지지·저항','MACD','RSI']) ui.button(name).onclick();
  assert.equal(ui.over('rsi').length,0);
  ui.button('RSI').onclick();
});

test('without older bars a long average starts late and is labelled as short of data',t=>{
  const ui=render(t,rows,null);
  assert.ok(ui.legend().includes('120일 자료 부족'));
  assert.equal(ui.over('ma').length,3);
  assert.ok(!ui.over('ma').some(el=>/NaN|null/.test(el.d)));
});

test('the trade chart draws averages of the visible days and hides them on other scales',async t=>{
  const {investmentDetail}=await import('../dashboard/swing/gui/oci-view.mjs');
  const prior={document:globalThis.document,ResizeObserver:globalThis.ResizeObserver};
  t.after(()=>Object.assign(globalThis,prior));
  class Node extends Element {
    style={};
    clientWidth=340;
    scrollIntoView() {}
    getBoundingClientRect() { return {left:0,top:0,width:340}; }
    addEventListener() {}
  }
  globalThis.document={createElementNS:(_,tag)=>new Node(tag)};
  globalThis.ResizeObserver=class { observe() {} };
  const box=new Node('section');
  const add=(parent,tag,text,cls)=>{ const el=Object.assign(new Node(tag),{textContent:text,className:cls}); parent.append(el); return el; };
  const button=(parent,text,onclick)=>Object.assign(add(parent,'button',text),{onclick});
  const prices=bars.slice(0,100).map(({volume,...b},i)=>({...b,date:day(i)}));
  investmentDetail({add,button},box,{name:'시험',source:'',prices,fills:[],curve:null,dailyOnly:true,held:0});
  const lines=()=>box.all().filter(el=>el['data-average']), find=text=>box.all().find(el=>el.tag==='button'&&el.textContent===text);
  assert.deepEqual(lines().map(el=>[el['data-average'],el.points.split(' ').length]),[['5',96],['20',81],['60',41]]);
  assert.ok(box.all().some(el=>el.textContent===' 120일 자료 부족'));
  const toggle=find('이동평균');
  toggle.onclick();
  assert.equal(lines().length,0);
  assert.equal(toggle['aria-pressed'],'false');
  toggle.onclick();
  assert.equal(lines().length,3);
  find('주봉').onclick();
  assert.equal(lines().length,0);
  assert.equal(toggle.hidden,true);
});

test('older bars are the last receipts known at the time and stop at a split',async t=>{
  const root=await mkdtemp(join(tmpdir(),'prism-older-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const folder=join(root,'prism-minute-archive/market');
  await mkdir(folder,{recursive:true});
  const db=new DatabaseSync(join(folder,'mi.sqlite3'));
  db.exec(`CREATE TABLE db1_raw(id TEXT PRIMARY KEY,seen TEXT);
    CREATE TABLE db1_bars(id TEXT,symbol TEXT,interval TEXT,origin TEXT,basis TEXT,start TEXT,end TEXT,ohlcv TEXT,confirmed INT,written TEXT,available TEXT)`);
  const stamp=d=>d+'T00:00:00.000000+00:00';
  let id=0;
  const save=(d,close,at,confirmed=1)=>{
    db.prepare('INSERT INTO db1_raw VALUES(?,?)').run(String(++id),stamp(at));
    db.prepare("INSERT INTO db1_bars VALUES(?,'005930','1d','receipt','unadjusted',?,?,?,?,?,?)").run(String(id),stamp(d),d+'T06:30:00.000000+00:00',
      JSON.stringify({open:String(close),high:String(close+1),low:String(close-1),close:String(close),volume:'5'}),confirmed,stamp(at),stamp(at));
  };
  save('2026-01-02',500,'2026-01-10');
  save('2026-01-05',100,'2026-01-10');
  save('2026-01-06',101,'2026-01-10');
  save('2026-01-06',102,'2026-01-12');
  save('2026-01-07',103,'2026-01-10');
  save('2026-01-08',104,'2026-01-10',0);
  db.close();
  const watch=join(root,'prism-watchlist'), ask=(before,at)=>olderBars(watch,'005930',before,stamp(at));
  assert.deepEqual(await ask('2026-01-09','2026-01-20'),[[104,102,103],[103,101,102],[101,99,100]]);
  assert.deepEqual(await ask('2026-01-07','2026-01-11'),[[102,100,101],[101,99,100]]);
  assert.equal(await ask('2026-01-09','2026-01-09'),null);
  assert.equal(await olderBars(undefined,'005930','2026-01-09',stamp('2026-01-20')),null);
  assert.equal(await olderBars(join(root,'none/x'),'005930','2026-01-09',stamp('2026-01-20')),null);
});
