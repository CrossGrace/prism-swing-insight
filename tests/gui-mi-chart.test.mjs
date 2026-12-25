import {test} from 'node:test';
import assert from 'node:assert/strict';
import {plot} from '../dashboard/swing/gui/chart.mjs';

class Element {
  constructor(tag) { this.tag = tag; }
  children = [];
  append(el) { this.children.push(el); }
  replaceChildren() { this.children = []; }
  setAttribute(k,v) { this[k] = String(v); }
  all() { return [this,...this.children.flatMap(el => el.all())]; }
  getBoundingClientRect() { return {width:this.clientWidth,left:12}; }
}

const prior = {document:globalThis.document,ResizeObserver:globalThis.ResizeObserver};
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

test('NASDAQ weekend keeps calendar spacing and connects real points without invented bars or volume',t=>{
  const chart = ['2026-12-15','2026-12-14','2026-12-11'].map((day,i)=>({
    day,slot:'1d',entity:'FRED.NASDAQCOM',payload:{value:i*0.25}}));
  const ui = render(t,'FRED.NASDAQCOM',chart);
  const [a,b,c] = ui.attr('data-point');
  assert.equal(b.cx-a.cx,3*(c.cx-b.cx));
  assert.equal(ui.attr('data-segment').length,2);
  assert.equal(ui.attr('data-gap').length,0);
  assert.equal(ui.all('rect').length,0);
  assert.equal(ui.all('tr').length,4);
  assert.match(ui.svg['aria-valuetext'],/미국 관측일 0 /);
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
  assert.match(ui.svg['aria-valuetext'],/미국 관측일 10 /);
});

function observations(t,series,days,viewport) {
  const items = days.map((day,i)=>({day,slot:'1d',entity:series,payload:{value:i+1}}));
  const ui = render(t,series,items.reverse(),viewport);
  assert.equal(ui.attr('data-point').length,days.length);
  assert.equal(ui.all('tr').length,days.length+1);
  assert.equal(ui.attr('data-volume').length,0);
  const segments = ui.attr('data-segment');
  assert.equal(segments.length,days.length-1);
  assert.equal(ui.attr('data-gap').length,0);
  for (const line of segments) assert.equal(line['stroke-dasharray'],undefined);
  return ui;
}

for (const width of [390,1280]) test('DGS10 uses Treasury sessions, retains missing weekdays and exact abrupt moves at '+width,t=>{
  const days = ['2026-09-11','2026-09-14','2026-09-16','2026-09-24','2026-10-09','2026-10-13',
    '2026-11-09','2026-11-12','2026-11-19','2026-11-20','2026-11-25','2026-11-27'];
  const rows = days.map((day,i)=>({day,slot:'1d',entity:'FRED.DGS10',
    payload:{value:i===9 ? 1.25 : 5,status:i===8 ? 'stale' : 'current'}}));
  const ui = render(t,'FRED.DGS10',rows.reverse(),width);
  assert.equal(ui.attr('data-segment').length,days.length-1);
  assert.equal(ui.attr('data-gap').length,0);
  assert.equal(ui.all('td').filter(el=>el.textContent.includes('중간 관측값 없음')).length,7);
  const pts = ui.attr('data-point');
  assert.equal(pts.length,days.length);
  assert.notEqual(pts[8].fill,pts[9].fill);
  assert.ok(+pts[9].cy > +pts[8].cy);
  const drop = ui.attr('data-segment')[8];
  assert.equal(drop.y1,pts[8].cy);
  assert.equal(drop.y2,pts[9].cy);
  ui.svg.onpointerdown({clientX:12+Number(pts[9].cx)});
  assert.match(ui.svg['aria-valuetext'],/2026-11-20 미국 관측일 1.25 /);
  ui.svg.onkeydown({key:'ArrowLeft',preventDefault(){}});
  assert.match(ui.svg['aria-valuetext'],/2026-11-19 미국 관측일 5 /);
  assert.equal(ui.all('tr').length,days.length+1);
});

test('currency gap joins only observed endpoints and keeps the note with the later row',t=>{
  const ui = observations(t,'FRED.DEXKOUS',['2026-09-04','2026-12-04']);
  const [a,b] = ui.attr('data-point');
  const [line] = ui.attr('data-segment');
  assert.deepEqual([line.x1,line.y1,line.x2,line.y2],[a.cx,a.cy,b.cx,b.cy]);
  const note = /2026-09-04 이후 중간 관측값 없음/;
  const [,latest,earliest] = ui.all('tr');
  assert.match(latest.children.at(-1).textContent,note);
  assert.doesNotMatch(earliest.children.at(-1).textContent,note);
  ui.svg.onpointerdown({clientX:12+Number(b.cx)});
  assert.match(ui.svg['aria-valuetext'],note);
  ui.svg.onkeydown({key:'ArrowLeft',preventDefault(){}});
  assert.doesNotMatch(ui.svg['aria-valuetext'],note);
  assert.match(ui.svg['aria-valuetext'],/2026-09-04 미국 관측일 1 /);
});

test('bond, currency, equity and calendar-day series use separate rules',t=>{
  for (const id of ['DGS2','DGS10','DEXKOUS','SP500','NASDAQCOM','VIXCLS','DFEDTARU']) {
    const series = 'FRED.'+id;
    const equity = ['SP500','NASDAQCOM','VIXCLS'].includes(id);
    const calendar = id==='DFEDTARU';
    for (const [days,adjacent] of [
      [['2026-10-09','2026-10-13'],!equity && !calendar],
      [['2026-11-10','2026-11-12'],!equity && !calendar],
      [['2026-11-25','2026-11-27'],!calendar],
      [['2026-11-27','2026-11-30'],!calendar],
      [['2026-04-02','2026-04-06'],equity],
      [['2026-10-01','2026-10-05'],false],
      [['2026-11-25','2026-11-30'],false],
      [['2027-11-24','2027-11-26'],false],
    ]) {
      const ui = observations(t,series,days);
      assert.equal(ui.svg['aria-valuetext'].includes('중간 관측값 없음'),!adjacent,series+' '+days);
    }
  }
});

test('monthly series require consecutive observation months, including across years',t=>{
  for (const id of ['CPIAUCSL','UNRATE']) {
    const ui = observations(t,'FRED.'+id,['2025-12-01','2026-01-01','2026-02-01','2026-03-01','2026-05-01']);
    assert.match(ui.svg['aria-valuetext'],/2026-03-01 이후 중간 관측값 없음/);
  }
});

test('stock close-only fallback never bridges missing minutes or separate sessions',t=>{
  const rows = [['2026-11-27','151900'],['2026-11-30','090000'],['2026-11-30','090100'],['2026-11-30','090300']]
    .map(([day,time])=>({day,slot:'1m:'+time,entity:'KR.010060',payload:{close:5000}}));
  const ui = render(t,'1m',rows.reverse());
  assert.deepEqual(ui.attr('data-segment').map(e=>+e['data-segment']),[2]);
  assert.equal(ui.attr('data-gap').length,0);
});

const krDays = ['2026-12-04','2026-12-07','2026-12-08','2026-12-15'];
for (const width of [390,1280]) test('domestic daily observations share equal slots at '+width,t=>{
  for (const entity of ['KR.010060','INDEX.KOSPI','INDEX.KOSDAQ']) {
    const chart = krDays.map((day,i)=>{
      const row = bar(day,'1d',71000+i);
      row.payload.volume_status = 'reported';
      return {...row,entity};
    }).reverse();
    const original = structuredClone(chart);
    const ui = render(t,'1d',chart,width);
    const xs = ui.attr('data-point').map(p=>+p.x);
    assert.equal(xs.length,krDays.length);
    assert.deepEqual(ui.attr('data-volume').map(p=>+p.x),xs);
    assert.equal(ui.all('tr').length,krDays.length+1);
    for (let i=1;i<xs.length;i++)
      assert.ok(Math.abs(xs[i]-xs[i-1]-(xs[1]-xs[0]))<1e-8);
    ui.svg.onpointermove({clientX:12+xs[1]+Number(ui.attr('data-point')[1].width)/2});
    assert.match(ui.svg['aria-valuetext'],/2026-12-07 KST 71,001(?:원|pt) 시가 70,951.*고가 71,051.*저가 70,901.*종가 71,001.*거래량 1,001/);
    ui.svg.onkeydown({key:'ArrowLeft',preventDefault(){}});
    assert.match(ui.svg['aria-valuetext'],/2026-12-04 KST 71,000/);
    assert.deepEqual(chart,original);
  }
});

test('index close-only line uses returned points without filler or volume',t=>{
  for (const entity of ['INDEX.KOSPI','INDEX.KOSDAQ']) {
    const chart = krDays.map((day,i)=>({day,slot:'1d',entity,payload:{close:100+i}})).reverse();
    const ui = render(t,'1d',chart);
    const xs = ui.attr('data-point').map(p=>+p.cx);
    assert.equal(xs.length,4);
    assert.ok(Math.abs((xs[3]-xs[0])/3-(xs[1]-xs[0]))<1e-8);
    assert.deepEqual(ui.attr('data-segment').map(l=>[+l.x1,+l.x2]),xs.slice(1).map((x,i)=>[xs[i],x]));
    assert.equal(ui.attr('data-volume').length,0);
    assert.match(ui.svg['aria-valuetext'],/2026-12-15 KST 103/);
  }
});

test('unrelated daily and OCI minute slots retain elapsed spacing',t=>{
  const daily = krDays.slice(0,3).map(day=>({...bar(day,'1d',71000),entity:'KR.010120'}));
  const minutes = ['090000','090300','090400'].map(time=>bar(krDays[0],'1m:'+time,71000));
  for (const [series,rows] of [['1d',daily],['1m',minutes]]) {
    const [a,b,c] = render(t,series,rows.reverse()).attr('data-point');
    assert.ok(Math.abs(b.x-a.x-3*(c.x-b.x))<1e-8);
  }
});

test('index volumes require explicit reporting, including zero',t=>{
  const entity = 'INDEX.KOSDAQ';
  for (const status of [undefined,'not_reported','missing_from_source','unlabeled','reported']) {
    const row = {...bar(krDays[0],'1d',70000),entity};
    row.payload.volume_status = status;
    const ui = render(t,entity,[row]);
    const reported = status==='reported';
    assert.equal(ui.attr('data-volume').length,reported ? 1 : 0);
    assert.equal(ui.attr('data-point')[0].tag,reported ? 'rect' : 'circle');
    assert.match(ui.svg['aria-valuetext'],/70,000pt/);
    assert.equal(ui.all('td').at(-2).textContent,reported ? '0' : '미확인');
  }
});

test('domestic index does not infer missing sessions from dates alone',t=>{
  const days = ['2026-09-23','2026-09-28','2026-12-04','2026-12-07'];
  for (const entity of ['INDEX.KOSPI','INDEX.KOSDAQ']) {
    const chart = days.map((day,i)=>({day,slot:'1d',entity,payload:{close:100+i}})).reverse();
    const ui = render(t,entity,chart);
    assert.equal(ui.attr('data-segment').length,3);
    for (let i=days.length-1;i>=0;i--) {
      assert.match(ui.svg['aria-valuetext'],new RegExp(days[i]));
      assert.doesNotMatch(ui.svg['aria-valuetext'],/중간 관측값 없음/);
      if (i>0) ui.svg.onkeydown({key:'ArrowLeft',preventDefault(){}});
    }
    assert.ok(ui.all('td').every(el=>!el.textContent.includes('중간 관측값 없음')));
  }
});

test('FRED distinguishes daily closes, source dates, Korean collection time and failed updates',async()=>{
  const {indicatorSummary}=await import('../dashboard/swing/gui/mi-view.mjs');
  const point={origin:'display',status:'current',date:'2026-12-18'};
  const status={latest:point.date,delayed:false,received:'2026-12-21T23:05:01Z',error:null};
  const show=changes=>indicatorSummary('FRED.SP500',point,{...status,...changes});
  const fresh=show({});
  assert.equal(fresh.warning,false);
  assert.match(fresh.text,/일별 종가.*실시간 아님.*FRED 최근 관측일 2026-12-18.*수집 2026-12-22 08:05 KST/);
  const failure=show({error:'network',checkedAt:'2026-12-22T01:01:00Z'});
  assert.match(failure.text,/수집 실패.*최근 수집.*최근 시도 2026-12-22 10:01/);
  assert.equal(show({delayed:true}).state,'수집 지연');
  assert.equal(show({error:'missing'}).state,'수집 미확인');
  assert.equal(show({awaiting:null,expectedDate:'2026-12-21'}).state,'종가 후 수집 대기');
  assert.equal(show({awaiting:true,expectedDate:'2026-12-21'}).state,'원본 갱신 대기');
  assert.match(show({awaiting:true,expectedDate:'2026-12-21'}).text,/최근 미국장 마감일 2026-12-21 기준/);
  const legacy=indicatorSummary('FRED.UNRATE',{origin:'observed'});
  assert.match(legacy.text,/월별 통계.*수집 미확인.*DB1/);
  assert.doesNotMatch(legacy.text,/종가|수집 정상/);
});

test('macro refresh reads only a visible, matching snapshot without overlapping or applying late results',async t=>{
  const {refreshIndicators}=await import('../dashboard/swing/gui/mi-view.mjs');
  const watch={decisionEligible:false,indicators:{}};
  let tick,resolve,requests=0,draws=0,errors=0,visible=false,signal;
  t.mock.method(globalThis,'setInterval',(callback,ms)=>{
    assert.equal(ms,300000);
    tick=callback;
  });
  t.mock.method(globalThis,'fetch',(url,init)=>{
    assert.equal(url,'/api/gui/v1/snapshot?view=market-intelligence');
    assert.equal(init.method,'GET');
    signal=init.signal;
    requests++;
    return new Promise(r=>{resolve=entry=>r(Response.json({view:'market-intelligence',watch:entry}));});
  });
  const stop=refreshIndicators(()=>visible,()=>draws++,()=>errors++);
  await tick();
  assert.equal(requests,0);
  visible=true;
  const first=tick();
  await tick();
  assert.equal(requests,1);
  resolve(watch);
  await first;
  const second=tick();
  resolve({...watch,decisionEligible:true});
  await second;
  const third=tick();
  visible=false;
  resolve(watch);
  await third;
  visible=true;
  const last=tick();
  stop();
  assert.equal(signal.aborted,true);
  resolve(watch);
  await last;
  assert.deepEqual([draws,errors],[1,1]);
});

test('market cards, chart history and refreshed selection retain the actual index source',async t=>{
  const {renderMarket}=await import('../dashboard/swing/gui/mi-view.mjs');
  const content=new Element('main'), id='FRED.SP500';
  const node=tag=>Object.assign(new Element(tag),{dataset:{},clientWidth:340,isConnected:true,
    querySelector(selector){return this.all().find(el=>el.tag===selector);},
    getAttribute(k){return this[k];}});
  t.after(()=>Object.assign(globalThis,prior));
  globalThis.document={createElementNS:(_,tag)=>node(tag)};
  globalThis.ResizeObserver=class {observe(){} disconnect(){}};
  const add=(parent,tag,textContent,className)=>{
    const el=Object.assign(node(tag),{textContent,className});
    parent.append(el);
    return el;
  };
  const button=(p,s,onclick)=>Object.assign(add(p,'button',s),{onclick});
  const current={date:'2026-12-21',received:'2026-12-22T04:12:00Z',source:'KIS',
    value:100,fallback:false,status:'current',origin:'display'};
  const older={...current,date:'2026-12-18',source:'FRED',value:90,fallback:true,received:'2026-12-19T04:13:00Z'};
  const watch={decisionEligible:false,indicators:{[id]:[current,older]},
    indicatorStatus:{[id]:{...current,latest:current.date,delayed:false}}};
  let tick;
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return 0;});
  t.mock.method(globalThis,'fetch',async()=>Response.json({view:'market-intelligence',
    watch:{...watch,indicators:{[id]:[{...current,value:101},older]}}}));
  const view=renderMarket({watch},{add,button,content});
  t.after(()=>view.disconnect());
  const find=tag=>content.all().find(e=>e.tag===tag);
  const source=()=>content.all().find(e=>e.className==='mi-source').textContent;
  const card=content.all().find(e=>e.tag==='button'&&e['aria-pressed']==='true'&&e.children.length);
  assert.match(card.children.map(e=>e.textContent).join(' '),/S&P 500.*100.*직전 대비.*2026-12-21.*KIS.*13:12 KST/);
  assert.doesNotMatch(find('svg')['aria-label'],/FRED/);
  assert.match(source(),/^KIS · .*13:12 KST/);
  find('svg').onkeydown({key:'Home',preventDefault(){}});
  await tick();
  assert.equal(find('svg')['data-observation'],'2026-12-18');
  assert.match(source(),/FRED · 대체 자료.*13:13 KST/);
  find('svg').onkeydown({key:'End',preventDefault(){}});
  assert.match(find('svg')['aria-valuetext'],/101/);
  assert.match(source(),/^KIS · /);
});

test('past macro summaries omit later receipts and current source checks without mutating the latest view',async()=>{
  const {reportIndicators}=await import('../dashboard/swing/gui/mi-view.mjs');
  const id='FRED.SP500',cutoff='2026-12-21T08:40:00+09:00';
  const before={date:'2026-12-17',received:cutoff,source:'FRED',value:1};
  const late={date:'2026-12-18',received:'2026-12-20T23:40:01Z',source:'KIS',value:2};
  const latest={indicators:{[id]:[late,before]},indicatorStatus:{[id]:{source:'KIS'}}};
  assert.deepEqual(reportIndicators(latest,cutoff),{indicators:{[id]:[before]},cutoff});
  assert.equal(reportIndicators(latest,null),latest);
  assert.equal(latest.indicators[id][0],late);
});

test('an indicator tile says how far it moved, rates in points and prices in percent',async()=>{
  const {indicatorStep}=await import('../dashboard/swing/gui/mi-view.mjs'), rows=(...v)=>v.map(value=>({value}));
  assert.deepEqual(indicatorStep('FRED.SP500',rows(102,100)),{text:'직전 대비 +2.00%',tone:'is-up'});
  assert.deepEqual(indicatorStep('FRED.DGS10',rows(4.1,4.25)),{text:'직전 대비 -0.15%p',tone:'is-down'});
  assert.deepEqual(indicatorStep('FRED.DFEDTARU',rows(4.25,4.25)),{text:'직전 대비 0.00%p',tone:''});
  for(const bad of [undefined,[],rows(1),rows(1,null),rows(1,0)]) assert.equal(indicatorStep('FRED.SP500',bad),null);
});
