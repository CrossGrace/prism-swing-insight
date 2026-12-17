import {periods} from './mi-options.mjs';
const colors = ['#087568','#ad5600','#7441b8','#344962'];
const number = new Intl.NumberFormat('ko-KR', {maximumSignificantDigits: 10});
const fmt = value => Number.isFinite(value) ? number.format(value) : '미확인';
const minutes = row => Number(row.slot.slice(3,5))*60 + Number(row.slot.slice(5,7));
const time = row => row.slot.slice(3,5) + ':' + row.slot.slice(5,7);
const label = row => row.day + (row.slot === '1d' ? '' : ' ' + time(row));
const fields = ['open','high','low','close','volume'];
const names = ['시가','고가','저가','종가','거래량'];
const fullBar = ({payload:p}) => fields.every(key => Number.isFinite(p[key])) &&
  p.low <= Math.min(p.open,p.close) && p.high >= Math.max(p.open,p.close) && p.volume >= 0;

// Full closures only. Offline 2026 cross-check: pandas_market_calendars 5.3.1.2
// SIFMA_US (H.15), NASDAQ and CBOE_Index_Options; pandas 3.1.2
// USFederalHolidayCalendar for H.10, excluding uncertain Saturday observance.
// Outside this verified set, never infer a weekday closure from the gap length.
const commonClosures = ['2026-01-01','2026-01-19','2026-02-16','2026-05-25',
  '2026-06-19','2026-09-07','2026-11-26','2026-12-25'];
const federal = new Set([...commonClosures,'2026-10-12','2026-11-11']);
const treasury = new Set([...federal,'2026-07-03']);
const equities = new Set([...commonClosures,'2026-04-03','2026-07-03']);
const closures = new Map([
  ['FRED.DGS10',treasury], ['FRED.DGS2',treasury], ['FRED.DEXKOUS',federal],
  ['FRED.NASDAQCOM',equities], ['FRED.SP500',equities], ['FRED.VIXCLS',equities],
]);

function adjacent(series, a, b) {
  if (series === '1m') return a.day === b.day && minutes(b) === minutes(a)+1;
  if (series === 'FRED.UNRATE' || series === 'FRED.CPIAUCSL') {
    const month = day => Number(day.slice(0,4))*12 + Number(day.slice(5,7));
    return month(b.day) === month(a.day)+1;
  }
  // DFEDTARU has calendar-day observations. Stock close-only fallback
  // and unknown series also retain breaks across unverified days.
  const holidays = closures.get(series);
  const end = Date.parse(b.day);
  for (let t = Date.parse(a.day)+86400000; t < end; t += 86400000) {
    if (!holidays) return false;
    const day = new Date(t);
    if (![0,6].includes(day.getUTCDay()) && !holidays.has(day.toISOString().slice(0,10))) return false;
  }
  return true;
}

// Day labels are calendar dates. Minute slots are already in Seoul time.
function positions(rows, minute) {
  const offsets = [0];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i-1], b = rows[i];
    const distance = minute ? (a.day === b.day ? minutes(b) - minutes(a) : 4)
      : (Date.parse(b.day) - Date.parse(a.day)) / 86400000;
    offsets.push(offsets.at(-1) + distance);
  }
  return offsets;
}

function grid(low, high, target) {
  const pad = (high-low)*0.06 || Math.abs(high)*0.01 || 1;
  const rough = (high-low+2*pad) / target;
  const unit = 10 ** Math.floor(Math.log10(rough));
  const step = [1,2,2.5,5,10].find(n => n*unit >= rough) * unit;
  const first = Math.floor((low-pad)/step);
  const last = Math.ceil((high+pad)/step);
  return Array.from({length:last-first+1}, (_,i) => (first+i)*step);
}

export function plot(add, box, mi, info, page = 0) {
  if (!mi.chart) {
    add(box,'p','차트를 읽지 못했습니다. 다시 조회하십시오.','mi-warning');
    return;
  }
  if (!mi.chart.length) {
    add(box,'p','조회 시점까지 차트 자료가 없습니다. 다른 종목이나 지표를 선택하십시오.','mi-empty');
    add(box,'small','늦게 공개된 자료는 과거 기준일에서 제외됩니다. 오늘 화면의 이전 구간도 확인하십시오.');
    return;
  }
  const rows = mi.chart.slice().reverse(), last = rows.at(-1);
  const minute = mi.series === '1m', index = mi.series.startsWith('FRED.');
  const kis = Boolean(last.averages);
  const bars = !index && rows.every(fullBar);
  const value = row => index ? row.payload.value : row.payload.close;
  const days = rows[0].day !== last.day;
  const offsets = positions(rows, minute);
  const gaps = rows.map((row,i) => !bars && i > 0 && !adjacent(mi.series,rows[i-1],row));
  const lows = rows.map(r => bars ? r.payload.low : value(r));
  const highs = rows.map(r => bars ? r.payload.high : value(r));
  if (kis) {
    const averages = rows.flatMap(r => r.averages).filter(Number.isFinite);
    lows.push(...averages);
    highs.push(...averages);
    add(box,'p','KIS 사후 수집 · ' + (last.priceBasis === 'unadjusted' ? '비수정 원주가' : '공식 지수') +
      ' · 기준일 당일 봉은 제외합니다.');
    if (rows.some(r => !r.calendar)) add(box,'p','거래일이 확인되지 않은 구간은 계산을 보류합니다.','mi-warning');
  }
  const maxVolume = bars ? Math.max(...rows.map(r => r.payload.volume)) : 0;
  const description = bars ? '캔들 · 거래량' : index ? '지표' : '종가';
  add(box,'small',[last.entity, description, label(rows[0]) + ' – ' + label(last) + ' KST',
    rows.length + '건', page ? '이전 구간' : '최근 저장 구간'].join('  ·  '));
  if (!page && last.day < mi.date) {
    const age = (Date.parse(mi.date) - Date.parse(last.day)) / 86400000;
    add(box,'p','기준일보다 이전 자료입니다. 마지막 관측일은 ' + last.day + ' (' + age + '일 전)입니다.','mi-warning');
  }
  const stale = rows.filter(r => r.payload.status === 'stale').length;
  if (stale) add(box,'p','원본 지연 ' + stale + '건을 주황색으로 표시합니다.','mi-warning');
  const header = add(box,'div',null,'mi-quote');
  const quote = add(header,'strong'), when = add(header,'span');
  const values = add(box,'div',null,'mi-values');
  const legend = kis ? periods.map((period,j) => {
    const item = add(box,'span');
    item.setAttribute('style','color:'+colors[j]+';display:inline-block;margin:0 1em .5em 0;font-weight:600');
    return item;
  }) : [];
  const frame = add(box,'div',null,'mi-plot');
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  frame.append(svg);
  function attrs(el, props) {
    for (const [key,v] of Object.entries(props)) el.setAttribute(key,v);
    return el;
  }
  function shape(tag, props, text) {
    const el = attrs(document.createElementNS(svg.namespaceURI,tag),props);
    if (text != null) el.textContent = text;
    svg.append(el);
    return el;
  }
  attrs(svg,{tabindex:0,role:'slider','aria-label':last.entity + ' ' + description + ' · 좌우 방향키로 이동',
    'aria-valuemin':1,'aria-valuemax':rows.length});
  if (bars && !minute && rows.some(r => r.payload.coverage === 'calendar_unverified'))
    add(box,'small','분봉을 합산한 일봉입니다. 하루 전체 거래를 포함하는지는 미확인입니다.');
  if (bars) add(box,'small','빨강 상승 · 파랑 하락 · 회색 보합  /  아래 막대는 거래량입니다.');
  function gapNote(i) {
    return index && gaps[i] ? ' · ' + rows[i-1].day + ' 이후 중간 관측값 없음' : '';
  }
  if (minute) add(box,'small','분봉이 있어도 하루 전체 거래가 수록됐다는 뜻은 아닙니다.');
  if (minute && days) add(box,'small','날짜가 바뀌는 구간은 축약하고 점선으로 표시합니다.');
  add(box,'small','차트를 터치하거나 마우스와 좌우 방향키로 관측값을 확인하십시오.');
  const source = add(box,'small',null,'mi-source');

  let selected = rows.length-1, xs, cursor, marker, y, width;
  function select(i) {
    selected = Math.max(0,Math.min(i,rows.length-1));
    const row = rows[selected];
    quote.textContent = fmt(value(row)) + (index ? (row.payload.unit ?? '') : mi.series.startsWith('INDEX.') ? ' pt' : '원');
    when.textContent = label(row) + ' KST';
    values.textContent = bars ? fields.map((key,j) => names[j] + ' ' + fmt(row.payload[key])).join('   ')
      : '구간 최저 ' + fmt(Math.min(...lows)) + '   최고 ' + fmt(Math.max(...highs));
    legend.forEach((item,j) => {
      item.textContent = periods[j]+'일선 '+(Number.isFinite(row.averages[j]) ? fmt(row.averages[j]) :
        row.calendar ? '자료 부족' : '달력 미확인');
    });
    source.textContent = info(row) + gapNote(selected);
    source.className = row.payload.status === 'stale' ? 'mi-warning' : 'mi-source';
    attrs(cursor,{x1:xs[selected],x2:xs[selected]});
    attrs(marker,{cx:xs[selected],cy:y(value(row)),stroke:row.payload.status === 'stale' ? '#bd6000' : '#174b3d'});
    attrs(svg,{'aria-valuenow':selected+1,'aria-valuetext':when.textContent+' '+quote.textContent+' '+values.textContent+gapNote(selected)});
  }
  function draw() {
    const w = Math.max(240,frame.clientWidth);
    if (width === w) return;
    width = w;
    svg.replaceChildren();
    const narrow = w < 540;
    const ticks = grid(Math.min(...lows),Math.max(...highs),narrow ? 4 : 6);
    const right = w - 10;
    const left = Math.max(54,...[...ticks,maxVolume].map(t => fmt(t).length*7.5 + 12));
    const top = 16, bottom = narrow ? 220 : 292, base = bottom + (bars ? (narrow ? 76 : 96) : 0);
    const height = base + 36;
    attrs(svg,{viewBox:'0 0 '+w+' '+height,height});
    const span = offsets.at(-1);
    const step = (right-left)/(span+1);
    const inset = Math.min(14,step/2);
    xs = offsets.map(d => span ? left+inset+d/span*(right-left-2*inset) : (left+right)/2);
    y = v => bottom - (v-ticks[0])/(ticks.at(-1)-ticks[0])*(bottom-top);
    const line = (x1,y1,x2,y2,stroke,other={}) => shape('line',{x1,y1,x2,y2,stroke,...other});
    for (const tick of ticks) {
      line(left,y(tick),right,y(tick),'#dce6e1');
      shape('text',{x:left-9,y:y(tick)+4,'text-anchor':'end'},fmt(tick));
    }
    if (bars) {
      line(left,base,right,base,'#dae4df');
      if (maxVolume) {
        line(left,bottom+20,right,bottom+20,'#e9efec');
        shape('text',{x:left-9,y:bottom+24,'text-anchor':'end'},fmt(maxVolume));
      }
      shape('text',{x:left-9,y:(base+bottom+20)/2+4,'text-anchor':'end'},'거래량');
      shape('text',{x:left-9,y:base,'text-anchor':'end'},'0');
    }
    const years = rows[0].day.slice(0,4) !== last.day.slice(0,4);
    const tickWidth = minute ? (days ? 96 : 52) : years ? 86 : 54;
    const tickX = x => Math.max(tickWidth/2, Math.min(x,w-tickWidth/2));
    const stride = [1,2,5,10,15,20,30,60,120].find(n => n*step >= tickWidth) ?? 120;
    let previous = -Infinity;
    rows.forEach((row,i) => {
      const x = xs[i], end = i === rows.length-1;
      if (minute && i && row.day !== rows[i-1].day)
        line((xs[i-1]+x)/2,top,(xs[i-1]+x)/2,base,'#94a59e',{'stroke-dasharray':'4 4'});
      if (minute && !days && i && !end && minutes(row)%stride !== 0) return;
      const center = tickX(x);
      if (i && (center-previous < tickWidth || (!end && tickX(xs.at(-1))-center < tickWidth))) return;
      previous = center;
      const date = row.day.slice(5).replace('-','/');
      const text = minute ? (days ? date+' ' : '') + time(row) : years ? row.day : date;
      line(x,top,x,base,'#e9efec');
      shape('text',{x:center,y:base+24,'text-anchor':'middle','data-time':i},text);
    });
    const bodyWidth = Math.min(18,step*0.72);
    rows.forEach((row,i) => {
      const x = xs[i], p = row.payload;
      if (!bars) {
        if (i && (index || !gaps[i]))
          line(xs[i-1],y(value(rows[i-1])),x,y(value(row)),'#137352',{'stroke-width':2.2,'data-segment':i});
        shape('circle',{cx:x,cy:y(value(row)),r:p.status === 'stale' ? 3.5 : 2.6,
          fill:p.status === 'stale' ? '#bd6000' : '#137352','data-point':i});
        return;
      }
      const color = p.close > p.open ? '#c43d42' : p.close < p.open ? '#2564ae' : '#657871';
      line(x,y(p.high),x,y(p.low),color);
      shape('rect',{x:x-bodyWidth/2,y:y(Math.max(p.open,p.close)),width:bodyWidth,
        height:Math.max(1.4,Math.abs(y(p.open)-y(p.close))),fill:color,'data-point':i});
      const h = maxVolume ? p.volume/maxVolume*(base-bottom-20) : 0;
      shape('rect',{x:x-bodyWidth/2,y:base-h,width:bodyWidth,height:h,fill:color,opacity:0.55,'data-volume':i});
    });
    if (kis) rows.forEach((row,i) => {
      const prev = rows[i-1];
      row.averages.forEach((v,j) => {
        if (!Number.isFinite(v)) return;
        if (prev && row.calendar && row.calendar === prev.calendar && row.sequence === prev.sequence+1 &&
            Number.isFinite(prev.averages[j]))
          line(xs[i-1],y(prev.averages[j]),xs[i],y(v),colors[j],{'stroke-width':1.7,'data-ma':periods[j]});
        else shape('circle',{cx:xs[i],cy:y(v),r:2,fill:colors[j],'data-ma':periods[j]});
      });
    });
    cursor = line(0,top,0,base,'#233f38',{'stroke-dasharray':'3 3'});
    marker = shape('circle',{r:4,fill:'#fff',stroke:'#174b3d','stroke-width':2});
    select(selected);
  }
  svg.onpointerdown = svg.onpointermove = event => {
    const bounds = svg.getBoundingClientRect();
    const x = (event.clientX-bounds.left)*width/bounds.width;
    const nearest = xs.reduce((best,v,i) => Math.abs(v-x)<Math.abs(xs[best]-x) ? i : best,0);
    if (nearest !== selected) select(nearest);
  };
  svg.onkeydown = event => {
    const next = {ArrowLeft:selected-1,ArrowRight:selected+1,Home:0,End:rows.length-1}[event.key];
    if (Number.isInteger(next)) { event.preventDefault(); select(next); }
  };
  draw();
  const details = add(box,'details');
  add(details,'summary','관측값과 출처 보기 · '+rows.length+'건');
  const scroll = add(details,'div',null,'mi-table');
  attrs(scroll,{tabindex:0,'aria-label':'관측값 표'});
  const table = add(scroll,'table');
  const head = add(add(table,'thead'),'tr');
  for (const title of ['한국 시각',...(index ? ['지표'] : names),...(kis ? periods.map(n=>n+'일선') : []),'출처와 공개 시각']) add(head,'th',title);
  const body = add(table,'tbody');
  for (const [i,row] of mi.chart.entries()) {
    const tr = add(body,'tr');
    add(tr,'th',label(row));
    for (const v of index ? [value(row)] : fields.map(key=>row.payload[key])) add(tr,'td',fmt(v));
    if (kis) for (const v of row.averages) add(tr,'td',fmt(v));
    add(tr,'td',info(row) + gapNote(rows.length-1-i));
  }
  const observer = new ResizeObserver(draw);
  observer.observe(frame);
  return observer;
}
