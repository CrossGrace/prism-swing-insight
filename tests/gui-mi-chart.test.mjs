import {test} from 'node:test';
import assert from 'node:assert/strict';
import {plot} from '../dashboard/swing/gui/mi-chart.mjs';

class Element {
  constructor(tag) { this.tag = tag; }
  children = [];
  append(el) { this.children.push(el); }
  replaceChildren() { this.children = []; }
  setAttribute(k,v) { this[k] = String(v); }
  all() { return [this,...this.children.flatMap(el => el.all())]; }
  getBoundingClientRect() { return {width:this.clientWidth,left:12}; }
}

function render(t, series, chart, viewport = 390) {
  const box = new Element('section');
  // 390 - 24px page margin - 26px panel padding/border, or the 1200px desktop cap.
  let width = viewport === 390 ? 340 : 1150;
  let resize;
  function add(parent,tag,text,cls) {
    const el = new Element(tag);
    el.textContent = text;
    el.className = cls;
    el.clientWidth = width;
    parent.append(el);
    return el;
  }
  const prior = {document:globalThis.document,ResizeObserver:globalThis.ResizeObserver};
  t.after(()=>Object.assign(globalThis,prior));
  globalThis.document = {createElementNS:(_,tag)=>Object.assign(new Element(tag),{clientWidth:width})};
  globalThis.ResizeObserver = class {
    constructor(draw) { resize = draw; }
    observe() {}
  };
  plot(add,box,{chart,series,date:'2026-12-16'},r=>r.entity);
  const all = tag => box.all().filter(el => el.tag === tag);
  const attr = key => box.all().filter(el => el[key] !== undefined);
  const svg = all('svg')[0];
  return {box,all,attr,svg,resize(w) {
    width = w;
    box.all().forEach(el=>{el.clientWidth=w;});
    resize();
  }};
}
const bar = (day,slot,close) => ({day,slot,entity:'KR.010060',
  payload:{open:close-50,high:close+50,low:close-100,close,volume:close-70000}});
const minute = Array.from({length:100},(_,i)=>bar('2026-12-15',
  '1m:'+(i<60?'09':'10')+String(i%60).padStart(2,'0')+'00',70000+i*10)).reverse();

function axes(ui,width) {
  const labels = ui.attr('data-time');
  assert.ok(labels.length >= 4);
  for (const [i,node] of labels.entries()) {
    assert.ok(+node.x >= 20 && +node.x <= width-20);
    if (i) assert.ok(+node.x - labels[i-1].x >= 50);
  }
  assert.equal(labels[0].textContent,'09:00');
  assert.equal(labels.at(-1).textContent,'10:39');
  assert.ok(ui.all('text').some(el=>/^7\d,\d{3}$/.test(el.textContent)));
  assert.ok(+ui.svg.height >= 300);
  for (const rect of ui.all('rect')) {
    assert.ok(+rect.x >= 0 && +rect.x + +rect.width <= width);
    assert.ok(+rect.y >= 0 && +rect.y + +rect.height <= +ui.svg.height);
  }
}

for (const viewport of [1280,390]) test('minute OHLCV, time and value axes, pointer and keyboard at '+viewport,t=>{
  const ui = render(t,'1m',minute,viewport);
  assert.equal(ui.attr('data-point').length,100);
  assert.equal(ui.attr('data-volume').length,100);
  assert.equal(ui.attr('data-volume')[0].height,'0');
  assert.equal(ui.all('tr').length,101);
  axes(ui,viewport===390?340:1150);
  const svg = ui.svg;
  svg.onpointerdown({clientX:12});
  assert.match(svg['aria-valuetext'],/09:00.*시가 69,950.*종가 70,000.*거래량 0/);
  svg.onkeydown({key:'ArrowRight',preventDefault(){}});
  assert.match(svg['aria-valuetext'],/09:01/);
  ui.resize(viewport===390?1150:340);
  axes(ui,viewport===390?1150:340);
  assert.equal(svg['aria-valuenow'],'2');
  svg.onpointermove({clientX:12+svg.clientWidth});
  assert.match(svg['aria-valuetext'],/10:39/);
  svg.onkeydown({key:'Home',preventDefault(){}});
  assert.equal(svg['aria-valuenow'],'1');
});

test('calendar spacing, unfilled gaps, index zero, no invented bars or volume',t=>{
  const chart = ['2026-12-15','2026-12-14','2026-12-11'].map((day,i)=>({
    day,slot:'1d',entity:'FRED.NASDAQCOM',payload:{value:i*0.25}}));
  const ui = render(t,'FRED.NASDAQCOM',chart);
  const [a,b,c] = ui.attr('data-point');
  assert.equal(b.cx-a.cx,3*(c.cx-b.cx));
  assert.equal(ui.attr('data-segment').length,1);
  assert.equal(ui.all('rect').length,0);
  assert.equal(ui.all('tr').length,4);
  assert.match(ui.svg['aria-valuetext'],/KST 0 /);
  assert.ok(ui.all('td').some(el=>el.textContent==='0.25'));
});

test('daily candle and partial input fallback without fabricated OHLCV',t=>{
  const daily = bar('2026-12-15','1d',75000);
  const full = render(t,'1d',[daily]);
  assert.equal(full.attr('data-point')[0].tag,'rect');
  assert.equal(full.attr('data-volume').length,1);
  delete daily.payload.volume;
  const partial = render(t,'1d',[daily]);
  assert.equal(partial.attr('data-point')[0].tag,'circle');
  assert.equal(partial.all('rect').length,0);
  assert.ok(partial.all('td').some(el=>el.textContent==='미확인'));
});

test('no chart for missing ticker or failed upstream',t=>{
  for (const [data,reason] of [[[],/자료가 없습니다/],[null,/읽지 못했습니다/]]) {
    const ui = render(t,'1d',data);
    assert.equal(ui.svg,undefined);
    assert.match(ui.all('p')[0].textContent,reason);
  }
});

test('stale index observations retain their values and are identified individually',t=>{
  const ui = render(t,'FRED.NASDAQCOM',[
    {day:'2026-12-09',slot:'1d',entity:'FRED.NASDAQCOM',quality:'complete',payload:{value:10,status:'stale'}},
    {day:'2026-12-08',slot:'1d',entity:'FRED.NASDAQCOM',quality:'complete',payload:{value:9,status:'current'}},
  ]);
  assert.ok(ui.all('p').some(el=>el.textContent.includes('원본 지연 1건')));
  assert.ok(ui.all('p').some(el=>el.textContent.includes('7일 전')));
  const [prior,latest] = ui.attr('data-point');
  assert.notEqual(prior.fill,latest.fill);
  assert.match(ui.svg['aria-valuetext'],/KST 10 /);
});
