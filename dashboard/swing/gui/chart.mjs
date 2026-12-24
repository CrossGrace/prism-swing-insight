// The one chart of every page. `paint` draws; the exported forms add what a page needs around it:
// `mountChart` a symbol with frames, zoom, indicators and trades, `lineChart` one plain series, `plot` a stored market series.
import {isDomesticIndex} from './mi-options.mjs';
import {averages, averageColors, cloud, macd, nearest, rsi, sma, stacked, trend, turns, volumeByPrice, zones} from './indicators.mjs';
import {groupBars, weekStart} from './model.mjs';

const number = new Intl.NumberFormat('ko-KR', {maximumSignificantDigits: 10});
const fmt = value => Number.isFinite(value) ? number.format(value) : '미확인';
const won = v => fmt(Math.round(v))+'원';
const short = date => date.slice(5).replace('-','/');
const signed = v => (v > 0 ? '+' : '')+v.toFixed(2)+'%';
const ink = '#33473f', soft = '#8b9a93', rise = '#c43d42', fall = '#2564ae';
const sides = {buy:{name:'매수',color:rise}, sell:{name:'매도',color:fall}};
let clips = 0;

function attrs(el, props) {
  for (const [key,v] of Object.entries(props)) if (v != null) el.setAttribute(key,v);
  return el;
}

// Round steps inside low..high.
function grid(low, high, target) {
  const rough = (high-low)/target, unit = 10 ** Math.floor(Math.log10(rough));
  const step = [1,2,2.5,5,10].find(n => n*unit >= rough)*unit, first = Math.ceil(low/step);
  return Array.from({length:Math.max(0,Math.floor(high/step)-first+1)}, (_,i) => (first+i)*step);
}

// rows: {date, time?, open, high, low, close, volume} for candles, {date, time?, value} for points and curve.
// Every option is data to draw: marks {i,side,text}, levels {price,name,color}, splits {i,text,through}, study and shown.
// The scale is on the right, as in a trading program. Returns the positions, so that a page can answer the pointer.
function paint(svg, width, rows, o) {
  const {kind = 'candles', marks = [], levels = [], splits = [], lead = 0, study, shown = new Set(), panels = [], format = fmt} = o;
  const narrow = width < 540, candles = kind === 'candles', last = rows.length-1;
  svg.replaceChildren();
  const shape = (tag, props, text, parent = svg) => {
    const el = attrs(document.createElementNS('http://www.w3.org/2000/svg',tag),props);
    if (text != null) el.textContent = text;
    parent.append(el);
    return el;
  };
  const line = (x1,y1,x2,y2,stroke,other) => shape('line',{x1,y1,x2,y2,stroke,...other});
  const top = 14, bottom = top+(o.height ?? (narrow ? 230 : 330));
  const base = candles && o.volume !== false ? bottom+(narrow ? 56 : 70) : bottom;
  const panelHeight = narrow ? 56 : 72, chartEnd = base+panels.length*(panelHeight+12), height = chartEnd+22;

  const value = r => candles ? r.close : r.value;
  const lows = rows.map(r => candles ? r.low : r.value), highs = rows.map(r => candles ? r.high : r.value);
  let low = Math.min(...lows), high = Math.max(...highs);
  if (kind === 'curve') { low = Math.min(0,low); high = Math.max(0,high); }
  // A far level must not flatten the candles. It is counted at the edge instead.
  const reach = 2.4*(high-low || high*0.02), beyond = [];
  for (const l of levels.toSorted((a,b) => Math.abs(a.price-value(rows[last]))-Math.abs(b.price-value(rows[last])))) {
    const from = Math.min(low,l.price), to = Math.max(high,l.price);
    if (to-from > reach) beyond.push(l); else [low,high] = [from,to];
  }
  const pad = (high-low)*0.05 || Math.abs(high)*0.01 || 1;
  [low,high] = [low-pad,high+pad];
  const ticks = grid(low,high,narrow ? 4 : 6), scaleTop = top+(marks.length ? 12 : 0), scaleBottom = bottom-(marks.length ? 12 : 0);
  const y = v => scaleBottom-(v-low)/(high-low)*(scaleBottom-scaleTop);
  const left = 6, right = width-Math.max(48,...ticks.map(t => format(t).length*7+12));
  const offsets = o.offsets ?? rows.map((_,i) => i), span = offsets.at(-1)+lead;
  const step = (right-left)/(span+1), inset = Math.min(14,step/2), at = d => span ? left+inset+d/span*(right-left-2*inset) : (left+right)/2;
  const xs = offsets.map(at), xLead = i => i <= last ? xs[i] : at(offsets[last]+i-last);
  attrs(svg,{viewBox:'0 0 '+width+' '+height,height,'data-bars':rows.length});

  for (const split of splits) {
    const x = (xs[split.i-1]+xs[split.i])/2;
    shape('rect',{x,y:top,width:right-x,height:chartEnd-top,fill:'#f0f2fb'});
  }
  const axis = ticks.map(tick => {
    line(left,y(tick),right,y(tick),'#e5ece9');
    return [y(tick),shape('text',{x:right+6,y:y(tick)+4},format(tick))];
  });
  const minute = rows[0].time != null, days = rows[0].date !== rows[last].date, years = rows[0].date.slice(0,4) !== rows[last].date.slice(0,4);
  const tickWidth = minute ? (days ? 96 : 52) : years ? 66 : 54;
  const tickX = x => Math.max(tickWidth/2, Math.min(x,width-tickWidth/2));
  const stride = [1,2,5,10,15,20,30,60,120].find(n => n*step >= tickWidth) ?? 120;
  let previous = -Infinity;
  rows.forEach((row,i) => {
    const x = xs[i], end = i === last;
    if (minute && i && row.date !== rows[i-1].date) line((xs[i-1]+x)/2,top,(xs[i-1]+x)/2,base,'#94a59e',{'stroke-dasharray':'4 4'});
    if (minute && !days && i && !end && Number(row.time.slice(3))%stride !== 0) return;
    const center = tickX(x);
    if (i && (center-previous < tickWidth || (!end && tickX(xs[last])-center < tickWidth))) return;
    previous = center;
    line(x,top,x,chartEnd,'#eef3f0');
    shape('text',{x:center,y:height-5,'text-anchor':'middle','data-time':i},
      minute ? (days ? short(row.date)+' ' : '')+row.time : years ? row.date.slice(2).replaceAll('-','.') : short(row.date));
  });

  // One path per unbroken stretch: missing values leave a hole instead of a line to zero.
  const path = (values,scale) => {
    let open = false;
    return values.map((v,i) => {
      if (v == null) { open = false; return ''; }
      const point = (open ? 'L' : 'M')+xLead(i).toFixed(1)+' '+scale(v).toFixed(1);
      open = true;
      return point;
    }).join('');
  };
  const id = 'chart-clip-'+(++clips), inside = {'clip-path':'url(#'+id+')'};
  if (candles) shape('rect',{x:left,y:top,width:right-left,height:bottom-top},null,shape('clipPath',{id}));
  const over = (d,stroke,other) => d && shape('path',{d,fill:'none',stroke,'stroke-width':1.6,'stroke-linejoin':'round',...other});
  const labels = [], label = (price,text,color,kind) => { if (y(price) >= top && y(price) <= bottom) labels.push([y(price),text,color,kind]); };

  if (shown.has('zone')) for (const z of study.zones) {
    const from = Math.min(bottom,Math.max(top,y(z.high)-1)), to = Math.max(top,Math.min(bottom,y(z.low)+1));
    if (to <= from) continue;
    shape('rect',{x:left,y:from,width:right-left,height:to-from,fill:'#8a6d1f',opacity:0.16,'data-overlay':'zone'});
    label((z.low+z.high)/2,z.name+' '+z.touches+'회','#8a6d1f','zone-name');
  }
  if (shown.has('profile') && study.profile.length) {
    const most = Math.max(...study.profile.map(p => p.volume));
    for (const p of study.profile) {
      const w = p.volume/most*(right-left)*0.28, busiest = p.volume === most;
      shape('rect',{x:right-w,y:y(p.high)+0.5,width:w,height:Math.max(1,y(p.low)-y(p.high)-1),fill:'#6b5b95',opacity:busiest ? 0.42 : 0.2,'data-overlay':'profile'});
      if (busiest) label((p.low+p.high)/2,'거래 최다 '+fmt(Math.round((p.low+p.high)/2)),'#6b5b95','profile-name');
    }
  }
  if (shown.has('cloud')) {
    const runs = [];
    study.cloud.forEach((c,i) => { if (c) { if (!study.cloud[i-1]) runs.push([]); runs.at(-1).push([i,c]); } });
    for (const run of runs) shape('path',{...inside,fill:'#5b7f9b',opacity:0.2,'data-overlay':'cloud',
      d:'M'+[...run.map(([i,c]) => [i,c.a]),...run.toReversed().map(([i,c]) => [i,c.b])]
        .map(([i,v]) => xLead(i).toFixed(1)+' '+y(v).toFixed(1)).join('L')+'Z'});
  }

  const body = Math.min(18,step*0.72), most = candles ? Math.max(...rows.map(r => r.volume ?? 0)) : 0;
  if (base > bottom) {
    line(left,base,right,base,'#dae4df');
    shape('text',{x:right+6,y:base},'거래량');
  }
  if (candles && step < 1.8) {     // Too many bars for candles: the closes as one line, the volume as one shape.
    over(path(rows.map(r => r.close),y),'#56746c',{'data-line':rows.length});
    if (most && base > bottom) shape('path',{fill:'#9db0a8','data-volume':'all',
      d:'M'+xs[0]+' '+base+rows.map((r,i) => 'L'+xs[i].toFixed(1)+' '+(base-r.volume/most*(base-bottom-8)).toFixed(1)).join('')+'L'+xs[last]+' '+base+'Z'});
  } else if (candles) rows.forEach((r,i) => {
    const x = xs[i], color = r.close > r.open ? rise : r.close < r.open ? fall : '#657871';
    line(x,y(r.high),x,y(r.low),color);
    shape('rect',{x:x-body/2,y:y(Math.max(r.open,r.close)),width:body,height:Math.max(1.4,Math.abs(y(r.open)-y(r.close))),fill:color,'data-point':i});
    if (base === bottom) return;
    const h = most ? (r.volume ?? 0)/most*(base-bottom-8) : 0;
    shape('rect',{x:x-body/2,y:base-h,width:body,height:h,fill:color,opacity:0.5,'data-volume':i});
  });
  else if (kind === 'curve') {
    shape('path',{d:'M'+xs[0]+' '+y(0)+path(rows.map(r => r.value),y).replace('M','L')+'L'+xs[last]+' '+y(0)+'Z',fill:'#e0f3eb'});
    line(left,y(0),right,y(0),'#91a69d');
    over(path(rows.map(r => r.value),y),'#087e59',{'stroke-width':2});
  } else rows.forEach((r,i) => {
    if (i && !o.holes?.[i]) line(xs[i-1],y(rows[i-1].value),xs[i],y(r.value),'#137352',{'stroke-width':2.2,'data-segment':i});
    shape('circle',{cx:xs[i],cy:y(r.value),r:r.stale ? 3.5 : rows.length > 60 ? 1.6 : 2.6,fill:r.stale ? '#bd6000' : '#137352','data-point':i});
  });

  if (shown.has('ma')) study.averages.forEach((v,k) => over(path(v,y),averageColors[k],{...inside,'data-overlay':'ma'}));
  if (shown.has('trend')) for (const t of study.trends)
    over(path(Array.from({length:rows.length+lead},(_,i) => i < t.from ? null : t.at(i)),y),t.kind === 'high' ? '#a33b2f' : '#2b5c9e',
      {...inside,'stroke-dasharray':'7 4','data-overlay':'trend'});
  if (o.trade) line(xs[o.trade.from],y(o.trade.buy),xs[o.trade.to],y(o.trade.sell),ink,{...inside,'stroke-width':1.6,'stroke-dasharray':'2 3','data-trade':1});
  for (const l of levels) if (!beyond.includes(l)) {
    line(left,y(l.price),right,y(l.price),l.color,{'stroke-width':l.strong ? 1.8 : 1.2,'stroke-dasharray':l.strong ? null : '5 4','data-level':l.name});
    label(l.price,l.name+' '+fmt(Math.round(l.price))+(l.note ? ' '+l.note : ''),l.color,'level-name');
  }
  let noted = -Infinity;
  for (const split of splits) {
    const x = (xs[split.i-1]+xs[split.i])/2, close = x-noted < 180 ? 15 : 0;
    noted = x;
    line(x,top,x,chartEnd,'#5365ad',{'stroke-width':1.5,'stroke-dasharray':'5 3','data-split':split.date});
    if (split.text) shape('text',{x:x > width/2 ? x-5 : x+5,y:top+13+close,'text-anchor':x > width/2 ? 'end' : 'start',class:'chart-note'},split.text);
  }
  // Buys point up from below the bar, sells point down from above it, so no mark covers a price.
  const size = Math.max(4.5,Math.min(7,step));
  for (const m of marks) {
    const up = m.side === 'buy', x = xs[m.i], tip = up ? y(rows[m.i].low)+4 : y(rows[m.i].high)-4, d = up ? 1 : -1;
    const mark = shape('path',{d:'M'+x+' '+tip+'l'+-size+' '+1.5*size*d+'h'+2*size+'Z',fill:sides[m.side].color,stroke:'#fff','stroke-width':1,'data-side':m.side,'data-mark':m.i});
    shape('title',{},m.text,mark);
  }
  // Labels last, on a plate with the colour of their line, so that nothing runs through them.
  stacked(labels.map(([at]) => at),15,bottom-8).forEach(([k,at]) => {
    const [,text,color,kind] = labels[k], middle = Math.max(top+8,at);
    shape('rect',{x:left,y:middle-7.5,width:[...text].reduce((sum,c) => sum+(c > '\u1100' ? 10.5 : 6.6),13),height:15,fill:'#fff',opacity:0.88});
    shape('rect',{x:left,y:middle-6.5,width:3,height:13,fill:color});
    shape('text',{x:left+7,y:middle+4,'data-overlay':kind,class:'chart-label'},text);
  });
  for (const [under,at] of [[false,top+10],[true,bottom-4]]) {
    const away = beyond.filter(l => l.price < low === under);
    if (away.length) shape('text',{x:right-4,y:at,'text-anchor':'end',class:'chart-label','data-beyond':away.length},(under ? '▼ ' : '▲ ')+'화면 밖 '+away.length+'개 · '+
      won((under ? Math.min : Math.max)(...away.map(l => l.price)))+'까지');
  }

  panels.forEach((key,k) => {
    const from = base+12+k*(panelHeight+12), to = from+panelHeight;
    line(left,to,right,to,'#dae4df');
    if (key === 'rsi') {
      const scale = v => to-v/100*panelHeight;
      for (const v of [30,70]) {
        line(left,scale(v),right,scale(v),'#c9d6d0',{'stroke-dasharray':'3 3'});
        shape('text',{x:right+6,y:scale(v)+4},v);
      }
      over(path(study.rsi,scale),ink,{'data-overlay':'rsi'});
      return shape('text',{x:left+4,y:from+10,class:'chart-label'},'RSI 14');
    }
    const known = study.macd.filter(Boolean).flatMap(v => [v.line,v.signal,v.gap]);
    const far = Math.max(1,...known.map(Math.abs)), scale = v => (from+to)/2-v/far*(panelHeight/2-2);
    line(left,scale(0),right,scale(0),'#c9d6d0');
    shape('text',{x:right+6,y:scale(0)+4},'0');
    study.macd.forEach((v,i) => v && shape('rect',{x:xs[i]-body/2,y:Math.min(scale(0),scale(v.gap)),width:Math.max(0.6,body),
      height:Math.max(0.5,Math.abs(scale(v.gap)-scale(0))),fill:v.gap >= 0 ? rise : fall,opacity:0.35,'data-overlay':'macd-gap'}));
    over(path(study.macd.map(v => v && v.line),scale),ink,{'data-overlay':'macd'});
    over(path(study.macd.map(v => v && v.signal),scale),soft,{'data-overlay':'macd'});
    shape('text',{x:left+4,y:from+10,class:'chart-label'},'MACD 12·26·9');
  });

  const cursor = line(0,top,0,chartEnd,'#233f38',{'stroke-dasharray':'3 3'});
  const dot = shape('circle',{r:3.5,fill:'#fff',stroke:'#174b3d','stroke-width':2});
  const tag = candles && shape('rect',{x:right+1,width:width-right-1,height:17,rx:3,fill:ink}), price = candles && shape('text',{x:right+6,class:'chart-tag'});
  return {xs,y,step,marks,
    nearest:x => xs.reduce((best,v,i) => Math.abs(v-x) < Math.abs(xs[best]-x) ? i : best,0),
    point(i) {
      const v = value(rows[i]), h = y(v);
      attrs(cursor,{x1:xs[i],x2:xs[i]});
      attrs(dot,{cx:xs[i],cy:h,stroke:rows[i].stale ? '#bd6000' : '#174b3d'});
      if (!candles) return;
      attrs(tag,{y:h-9});
      for (const [at,el] of axis) attrs(el,{opacity:Math.abs(at-h) < 14 ? 0 : 1});
      attrs(price,{y:h+4});
      price.textContent = format(v);
    }};
}

function canvas(frame, label) {
  const svg = attrs(document.createElementNS('http://www.w3.org/2000/svg','svg'),{tabindex:0,role:'slider','aria-label':label});
  frame.append(svg);
  return svg;
}

// Pointer and arrow keys move one cursor over the rows. `picture` is the last result of paint.
function follow(svg, count, state) {
  const x = event => {
    const bounds = svg.getBoundingClientRect();
    return (event.clientX-bounds.left)*state.width/bounds.width;
  };
  svg.onpointerdown = svg.onpointermove = event => {
    const i = state.picture.nearest(x(event));
    if (i !== state.selected) state.select(i);
  };
  svg.onkeydown = event => {
    const next = {ArrowLeft:state.selected-1,ArrowRight:state.selected+1,Home:0,End:count-1}[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    state.select(Math.max(0,Math.min(next,count-1)));
  };
}

// One plain series. rows: [{date:'YYYY-MM-DD', value}], oldest first. Pointer, touch and arrow keys read single values.
// options: label (spoken name), format (value to text), zero (area from 0, for returns), height, splits [{date,text}], onSelect(row).
// Returns {select(date), disconnect()}.
export function lineChart(add, box, rows, {label, format = fmt, zero = false, height = 120, splits = [], onSelect} = {}) {
  const read = add(box,'div',null,'chart-read'), frame = add(box,'div',null,'chart-plot');
  if (!rows?.length || rows.some((r,i) => !Number.isFinite(r.value) || i && r.date <= rows[i-1].date)) {
    read.textContent = '일별 기록 미확인';
    return {select() {},disconnect() {}};
  }
  const svg = canvas(frame,label);
  const state = {selected:rows.length-1, select(i,quiet) {
    state.selected = i;
    const row = rows[i];
    read.replaceChildren();
    add(read,'b',format(row.value));
    add(read,'span',row.date);
    state.picture.point(i);
    attrs(svg,{'aria-valuemin':1,'aria-valuemax':rows.length,'aria-valuenow':i+1,'aria-valuetext':row.date+' '+format(row.value)});
    if (!quiet) onSelect?.(row);
  }};
  function draw() {
    const width = Math.max(240,frame.clientWidth);
    if (width === state.width) return;
    state.width = width;
    state.picture = paint(svg,width,rows,{kind:zero ? 'curve' : 'points',height,format,
      splits:splits.map(s => ({...s,i:rows.findIndex(r => r.date >= s.date)})).filter(s => s.i > 0)});
    state.select(state.selected,true);
  }
  follow(svg,rows.length,state);
  draw();
  const observer = new ResizeObserver(draw);
  observer.observe(frame);
  return {select(date) {
    const i = rows.findLastIndex(r => r.date <= date);
    if (i >= 0) state.select(i,true);
  },disconnect:() => observer.disconnect()};
}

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
  const value = row => index ? row.payload.value : row.payload.close;
  const days = rows[0].day !== last.day;
  const daily = last.slot === '1d' && (mi.series === '1d' || mi.series === last.entity);
  const krIndex = daily && isDomesticIndex(last.entity);
  const volumeKnown = ({payload:p}) => !krIndex ||
    (p.volume_status === 'reported' && Number.isFinite(p.volume) && p.volume >= 0);
  const bars = !index && rows.every(row => volumeKnown(row) && fullBar(row));
  const compact = krIndex || (daily && last.entity === 'KR.010060');
  // Only the horizontal scale changes. Labels and selection still use the original rows.
  const offsets = compact ? rows.map((_,i) => i) : positions(rows, minute);
  const gaps = rows.map((row,i) => !bars && i > 0 && !adjacent(mi.series,rows[i-1],row));
  const description = bars ? '캔들 · 거래량' : index ? '지표' : '종가';
  const suffix = index ? ' 미국 관측일' : ' KST';
  const title=mi.title??last.entity;
  add(box,'small',[title, description, label(rows[0]) + ' – ' + label(last) + suffix,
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
  const frame = add(box,'div',null,'chart-plot'), svg = canvas(frame,title + ' ' + description + ' · 좌우 방향키로 이동');
  if (bars && !minute && rows.some(r => r.payload.coverage === 'calendar_unverified'))
    add(box,'small','분봉을 합산한 일봉입니다. 하루 전체 거래를 포함하는지는 미확인입니다.');
  if (bars) add(box,'small','빨강 상승 · 파랑 하락 · 회색 보합  /  아래 막대는 거래량입니다.');
  function gapNote(i) {
    // Domestic index responses do not carry an exchange calendar.
    return index && gaps[i] ? ' · ' + rows[i-1].day + ' 이후 중간 관측값 없음' : '';
  }
  if (minute) add(box,'small','분봉이 있어도 하루 전체 거래가 수록됐다는 뜻은 아닙니다.');
  if (minute && days) add(box,'small','날짜가 바뀌는 구간은 축약하고 점선으로 표시합니다.');
  add(box,'small','차트를 터치하거나 마우스와 좌우 방향키로 관측값을 확인하십시오.');
  const source = add(box,'small',null,'mi-source');

  const extremes = () => '구간 최저 ' + fmt(Math.min(...rows.map(value))) + '   최고 ' + fmt(Math.max(...rows.map(value)));
  const retained = mi.selectedDay ? rows.findIndex(r=>r.day===mi.selectedDay) : -1;
  const state = {selected:retained<0 ? rows.length-1 : retained, select(i) {
    state.selected = i;
    const row = rows[i];
    quote.textContent = fmt(value(row)) + (index ? (row.payload.unit ?? '') : krIndex ? 'pt' : '원');
    when.textContent = label(row) + suffix;
    values.textContent = bars ? fields.map((key,j) => names[j] + ' ' + fmt(row.payload[key])).join('   ') : extremes();
    source.textContent = info(row) + gapNote(i);
    source.className = row.payload.status === 'stale' ? 'mi-warning' : 'mi-source';
    state.picture.point(i);
    attrs(svg,{'aria-valuemin':1,'aria-valuemax':rows.length,'aria-valuenow':i+1,...(index ? {'data-observation':row.day} : {}),
      'aria-valuetext':when.textContent+' '+quote.textContent+' '+values.textContent+gapNote(i)});
  }};
  const drawn = rows.map(row => ({date:row.day,time:minute ? time(row) : null,value:value(row),stale:row.payload.status === 'stale',...(bars ? row.payload : {})}));
  function draw() {
    const width = Math.max(240,frame.clientWidth);
    if (width === state.width) return;
    state.width = width;
    state.picture = paint(svg,width,drawn,{kind:bars ? 'candles' : 'points',offsets,holes:index || krIndex ? null : gaps});
    state.select(state.selected);
  }
  follow(svg,rows.length,state);
  draw();
  const details = add(box,'details');
  add(details,'summary','관측값과 출처 보기 · '+rows.length+'건');
  const scroll = add(details,'div',null,'mi-table');
  attrs(scroll,{tabindex:0,'aria-label':'관측값 표'});
  const table = add(scroll,'table');
  const head = add(add(table,'thead'),'tr');
  for (const title of index ? ['미국 관측일','지표','출처와 기록 시각'] : ['한국 시각',...names,'출처와 공개 시각']) add(head,'th',title);
  const body = add(table,'tbody');
  for (const [i,row] of mi.chart.entries()) {
    const tr = add(body,'tr');
    add(tr,'th',label(row));
    const cells = index ? [value(row)] : fields.map(key =>
      key === 'volume' && !volumeKnown(row) ? null : row.payload[key]);
    for (const v of cells) add(tr,'td',fmt(v));
    add(tr,'td',info(row) + gapNote(rows.length-1-i));
  }
  const observer = new ResizeObserver(draw);
  observer.observe(frame);
  return observer;
}

// ---- the symbol chart ----
const frames = {minute:'1분', day:'일', week:'주', month:'월'};
const spoken = {minute:'분봉', day:'일봉', week:'주봉', month:'월봉'};
const ranges = {3:'3개월', 6:'6개월', 12:'1년', all:'전체'};
const units = {minute:'분', day:'일', week:'주', month:'개월'};
const overlays = {ma:'이동평균', cloud:'구름대', trend:'추세선', zone:'지지·저항', profile:'거래 많은 가격', rsi:'RSI', macd:'MACD'};
const panelKeys = ['rsi','macd'], LEAD = 26, FEWEST = 10;
const weekday = date => '일월화수목금토'[new Date(date).getUTCDay()];

export const chartView = () => ({frame:'day',range:null,from:null,to:null,day:null,shown:new Set(['ma'])});

// Indicators of all bars of the frame. A value without enough earlier bars stays null.
function series(bars) {
  const closes = bars.map(b => b.close);
  return {averages:averages.map(n => sma(closes,n)), rsi:rsi(closes), macd:macd(closes), cloud:cloud(bars,LEAD,LEAD)};
}
// Lines and price zones of the bars on screen only. A wide window needs wider turning points.
function shapes(bars) {
  const points = turns(bars,Math.max(3,Math.round(bars.length/40)));
  return {trends:['high','low'].map(kind => trend(points,kind)).filter(Boolean), zones:nearest(zones(points),bars.at(-1).close), profile:volumeByPrice(bars)};
}

// source: {name, daily:[{date,open,high,low,close,volume}], minutesFrom, fills:[{date,time:'HH:MM'|null,side,price,qty}],
//   levels:[{price,name,color,strong,note}], splits:[{date,text}], trade:{from,to,buy,sell} in dates}.
// `view` (from chartView) is changed in place, so a page that draws again keeps frame, zoom and indicators.
export function mountChart({add,button}, box, view, {loadDay, onPick}) {
  let source = {daily:[],fills:[],levels:[],splits:[]}, rows = [], start = 0, count = 0, cursor = null, picture, width, memo, study;
  const days = new Map(), press = (el,on) => el.setAttribute('aria-pressed',String(on));
  const bar = add(box,'div',null,'chart-bar');
  const frameBox = add(bar,'div',null,'chart-set'), frameButtons = new Map(), rangeButtons = new Map(), chips = new Map();
  for (const [key,name] of Object.entries(frames)) frameButtons.set(key,button(frameBox,name,() => setFrame(key)));
  const rangeBox = add(bar,'div',null,'chart-set');
  for (const [key,name] of Object.entries(ranges)) rangeButtons.set(key,button(rangeBox,name,() => setRange(key)));
  const dayBox = add(bar,'div',null,'chart-set');
  const earlier = button(dayBox,'‹',() => moveDay(-1)), picker = add(dayBox,'select'), later = button(dayBox,'›',() => moveDay(1));
  earlier.setAttribute('aria-label','이전 거래일');
  later.setAttribute('aria-label','다음 거래일');
  picker.setAttribute('aria-label','분봉 날짜');
  picker.onchange = () => setDay(picker.value);
  const read = add(box,'div',null,'chart-read'), frame = add(box,'div',null,'chart-plot'), svg = canvas(frame,'');
  const chipBox = add(box,'div',null,'chart-chips');
  chipBox.setAttribute('role','group');
  chipBox.setAttribute('aria-label','보조지표');
  for (const [key,name] of Object.entries(overlays)) chips.set(key,button(chipBox,name,() => toggle(key)));
  const legend = add(box,'div',null,'chart-legend'), reason = add(box,'small',null,'chart-reason');
  add(box,'small','선과 지표는 참고용입니다. 과거 자료에서 반등 효과는 확인되지 않았습니다.','chart-reason');
  const table = add(box,'details',null,'chart-table');
  add(table,'summary','표로 보기');
  const cells = add(table,'div',null,'mi-table');
  table.ontoggle = fillTable;

  // One of the two boxes belongs to each frame. Until the first bars arrive, both side by side are wider than a phone.
  const pickers = () => { rangeBox.hidden = minute(); dayBox.hidden = !minute(); };
  const minute = () => view.frame === 'minute', keyOf = {day:d => d, week:weekStart, month:d => d.slice(0,7)};
  const minuteDays = () => source.minutesFrom ? source.daily.filter(r => r.date >= source.minutesFrom).map(r => r.date) : [];

  function setFrame(key) {
    view.frame = key;
    cursor = null;
    if (key === 'minute' && !view.day) view.day = view.to ?? minuteDays().at(-1);
    refresh();
  }
  function setRange(key) {
    Object.assign(view,{range:key,to:null,from:key === 'all' ? source.daily[0]?.date : monthsBefore(source.daily.at(-1)?.date,key)});
    cursor = null;
    refresh();
  }
  function monthsBefore(date, n) {
    if (!date) return null;
    const d = new Date(date);
    d.setUTCMonth(d.getUTCMonth()-n);
    return d.toISOString().slice(0,10);
  }
  function setDay(day) { view.day = day; cursor = null; refresh(); }
  function moveDay(delta) {
    const list = minuteDays(), next = list[list.indexOf(view.day)+delta];
    if (next) setDay(next);
  }
  function toggle(key) {
    if (!view.shown.delete(key)) {
      // One panel below the volume at a time.
      if (panelKeys.includes(key)) for (const k of panelKeys) view.shown.delete(k);
      view.shown.add(key);
    }
    draw();
  }
  function refresh() {
    memo = null;
    pickers();
    frameButtons.get('minute').disabled = !source.minutesFrom;
    if (minute()) {
      const list = minuteDays();
      if (!list.includes(view.day)) view.day = list.at(-1);
      picker.replaceChildren();
      for (const day of list.toReversed()) add(picker,'option',day.slice(2).replaceAll('-','.')+' '+weekday(day)).value = day;
      picker.value = view.day;
      earlier.disabled = view.day === list[0];
      later.disabled = view.day === list.at(-1);
      const got = days.get(view.day);
      if (!got) {
        const day = view.day;
        loadDay(day).then(items => days.set(day,items),() => days.set(day,null)).then(() => { if (minute() && view.day === day) refresh(); if (!days.get(day)) days.delete(day); });
        rows = [];
        return say('분봉을 읽고 있습니다.');
      }
      rows = got;
      [start,count] = [0,rows.length];
      if (!rows.length) return say(view.day+'의 분봉이 저장되어 있지 않습니다.');
    } else {
      rows = view.frame === 'day' ? source.daily : groupBars(source.daily.map(r => ({...r,span:keyOf[view.frame](r.date)})),'span');
      if (!rows.length) return say('저장된 일봉이 없습니다.');
      if (!view.from) { view.range = (frame.clientWidth || 340) < 540 ? '3' : '6'; view.from = monthsBefore(source.daily.at(-1).date,view.range); }
      const end = view.to ? rows.findLastIndex(r => r.date <= view.to)+1 || rows.length : rows.length;
      start = Math.max(0,rows.findIndex(r => r.date >= view.from));
      if (end-start < FEWEST) start = Math.max(0,end-FEWEST);
      count = Math.max(1,end-start);
    }
    draw();
  }
  function say(text) {
    svg.replaceChildren();
    picture = null;
    read.textContent = text;
    buttons();
  }
  function buttons() {
    for (const [key,el] of frameButtons) press(el,key === view.frame);
    for (const [key,el] of rangeButtons) press(el,key === view.range);
  }
  // Keeps the zoom as dates, so another frame or another page shows the same stretch.
  function setWindow(from, size) {
    count = Math.max(Math.min(FEWEST,rows.length),Math.min(rows.length,Math.round(size)));
    start = Math.max(0,Math.min(rows.length-count,Math.round(from)));
    if (!minute()) Object.assign(view,{range:null,from:rows[start].date,to:start+count === rows.length ? null : rows[start+count-1].date});
    if (cursor !== null) cursor = Math.max(start,Math.min(start+count-1,cursor));
    draw();
  }
  function zoom(factor, ratio = 1) {
    const size = Math.max(Math.min(FEWEST,rows.length),Math.min(rows.length,Math.round(count*factor)));
    if (size === count) return false;
    setWindow(start+(count-size)*ratio,size);
    return true;
  }
  // One mark per bar and side. A fill between two stored minutes belongs to the bar before it.
  function marksOf() {
    const found = new Map(), index = new Map(rows.map((r,i) => [minute() ? r.date+r.time : keyOf[view.frame](r.date),i]));
    for (const f of source.fills) {
      const i = !minute() ? index.get(keyOf[view.frame](f.date)) : f.date !== view.day ? undefined :
        index.get(f.date+f.time) ?? rows.findLastIndex(r => r.time <= f.time);
      if (i === undefined || i < start || i >= start+count) continue;
      const key = i+f.side, m = found.get(key);
      if (m) { m.qty += f.qty; m.amount += f.price*f.qty; m.fills.push(f); }
      else found.set(key,{i:i-start,side:f.side,qty:f.qty,amount:f.price*f.qty,fills:[f]});
    }
    return [...found.values()].map(m => ({...m,text:sides[m.side].name+' '+m.fills.length+'건 · '+m.qty.toLocaleString('ko-KR')+'주 · 평균 '+won(m.amount/m.qty)}));
  }
  function draw() {
    if (!rows.length) return;
    const visible = rows.slice(start,start+count), atEnd = start+count === rows.length;
    memo ??= series(rows);
    const lead = view.shown.has('cloud') && atEnd && memo.cloud.at(-1) ? LEAD : 0, cut = v => v.slice(start,start+count);
    study = {...shapes(visible), averages:memo.averages.map(cut), rsi:cut(memo.rsi), macd:cut(memo.macd), cloud:memo.cloud.slice(start,start+count+lead)};
    const has = {ma:study.averages.some(v => v.some(x => x !== null)) ? '' : '봉 5개 이상',
      cloud:study.cloud.some(Boolean) || atEnd && memo.cloud.at(-1) ? '' : '봉 52개 이상',
      trend:study.trends.length ? '' : '보이는 구간에 고점이나 저점 2개 이상',
      zone:study.zones.length ? '' : '두 번 이상 닿은 가격대',
      profile:study.profile.length ? '' : '거래량이 있는 봉',
      rsi:study.rsi.some(v => v !== null) ? '' : '봉 15개 이상', macd:study.macd.some(Boolean) ? '' : '봉 61개 이상'};
    for (const [key,el] of chips) {
      el.disabled = !!has[key];
      el.title = has[key] ? has[key]+'가 필요합니다.' : '';
      press(el,view.shown.has(key) && !has[key]);
    }
    const lacking = Object.keys(has).filter(key => has[key]);
    reason.textContent = lacking.length ? '지금은 볼 수 없는 지표: '+lacking.map(key => overlays[key]+'('+has[key]+' 필요)').join(', ')+'. 지금 '+rows.length+'개입니다.' : '';
    const shown = new Set([...view.shown].filter(key => !has[key])), from = i => visible.findIndex(r => r.date >= i);
    width = Math.max(240,frame.clientWidth);
    const trade = source.trade && !minute() && {...source.trade,from:from(keyDate(source.trade.from)),to:from(keyDate(source.trade.to))};
    picture = paint(svg,width,visible,{lead,study,shown,marks:marksOf(),levels:source.levels,panels:panelKeys.filter(key => shown.has(key)),
      trade:trade && trade.from >= 0 && trade.to >= 0 ? trade : null,
      splits:minute() ? [] : source.splits.map(s => ({...s,i:from(s.date)})).filter(s => s.i > 0)});
    picture.shown = shown;
    svg.setAttribute('aria-label',(source.name ?? '')+' '+spoken[view.frame]+' 차트. 방향키로 이동, + 와 - 로 확대와 축소');
    svg.setAttribute('data-frame',view.frame);
    buttons();
    if (minute()) for (const el of rangeButtons.values()) press(el,false);
    select(cursor ?? start+count-1,true);
    fillTable();
  }
  // The first session of the week or month that holds a date.
  function keyDate(date) { return rows.findLast(r => r.date <= date)?.date ?? date; }

  function select(i, quiet) {
    if (!quiet) cursor = i;
    const k = i-start, r = rows[i], before = rows[i-1]?.close, change = before ? 100*(r.close/before-1) : null;
    picture.point(k);
    read.replaceChildren();
    const item = (name,v,tone) => { const el = add(read,'span',name ? name+' ' : ''); add(el,'b',v,tone); };
    item('',minute() ? r.date.slice(5).replace('-','/')+' '+r.time : r.date.slice(2).replaceAll('-','.')+(view.frame === 'day' ? ' '+weekday(r.date) : view.frame === 'week' ? ' 주' : ' 월'));
    item('종',fmt(r.close)+(change === null ? '' : ' '+signed(change)),change > 0 ? 'buy' : change < 0 ? 'sell' : '');
    for (const [name,key] of [['거래량','volume'],['시','open'],['고','high'],['저','low']]) item(name,fmt(r[key]));
    for (const m of picture.marks.filter(m => m.i === k)) add(read,'span',(m.side === 'buy' ? '▲ ' : '▼ ')+fmt(m.qty)+'주 '+fmt(Math.round(m.amount/m.qty)),m.side);
    explain(k);
    attrs(svg,{'aria-valuemin':1,'aria-valuemax':count,'aria-valuenow':k+1,'aria-valuetext':read.textContent});
  }
  function explain(k) {
    legend.replaceChildren();
    const {shown} = picture, item = (name,v,cls) => {
      const el = add(legend,'span');
      add(el,'i',null,cls);
      add(el,'span',name+' '+(v ?? '자료 부족'));
    };
    const price = v => v == null ? null : fmt(Math.round(v));
    if (shown.has('ma')) averages.forEach((n,j) => item(n+units[view.frame],price(study.averages[j][k]),'mi-line-'+j));
    if (shown.has('cloud')) item('구름대',study.cloud[k] && [study.cloud[k].a,study.cloud[k].b].toSorted((a,b) => a-b).map(price).join('~'),'mi-cloud');
    if (shown.has('trend')) for (const t of study.trends)
      item(t.kind === 'high' ? '고점 추세선' : '저점 추세선',k >= t.from ? price(t.at(k)) : '이 봉 뒤에서 시작','mi-trend-'+t.kind);
    if (shown.has('zone')) item('지지·저항',study.zones.length+'곳','mi-zone');
    if (shown.has('profile')) item('거래 많은 가격','막대가 길수록 많음','mi-profile');
    if (shown.has('rsi')) item('RSI 14',study.rsi[k]?.toFixed(1),'mi-ink');
    if (shown.has('macd')) {
      item('MACD',price(study.macd[k]?.line),'mi-ink');
      item('시그널',price(study.macd[k]?.signal),'mi-soft');
    }
  }
  function fillTable() {
    cells.replaceChildren();
    if (!table.open || !rows.length) return;
    const el = add(cells,'table'), head = add(add(el,'thead'),'tr'), body = add(el,'tbody');
    for (const name of [minute() ? '시각' : '날짜',...names]) add(head,'th',name).setAttribute('scope','col');
    for (const r of rows.slice(start,start+count).toReversed()) {
      const tr = add(body,'tr');
      add(tr,'th',minute() ? r.time : r.date).setAttribute('scope','row');
      for (const key of fields) add(tr,'td',fmt(r[key]));
    }
  }

  // One finger or the mouse button moves the window, two fingers and the wheel zoom, a tap reads one bar.
  const touches = new Map(), place = e => { const b = svg.getBoundingClientRect(); return {x:(e.clientX-b.left)*width/b.width,y:(e.clientY-b.top)*width/b.width}; };
  let grip = null, moved = false, waiting = false;
  const nextFrame = globalThis.requestAnimationFrame ?? (run => run());
  function soon(run) {
    if (waiting) return;
    waiting = true;
    nextFrame(() => { waiting = false; if (picture) run(); });
  }
  const spread = () => { const [a,b] = [...touches.values()]; return Math.abs(a.x-b.x)+Math.abs(a.y-b.y)*0.3; };
  function hold() { grip = {start,count,x:[...touches.values()][0]?.x,spread:touches.size === 2 ? spread() : null}; }
  svg.onpointerdown = e => {
    if (!picture || e.button > 0) return;
    touches.set(e.pointerId,place(e));
    moved = touches.size > 1;
    hold();
  };
  svg.onpointermove = e => {
    if (!picture) return;
    const p = place(e);
    if (!touches.has(e.pointerId)) { if (e.pointerType !== 'touch') select(start+picture.nearest(p.x)); return; }
    touches.set(e.pointerId,p);
    if (touches.size === 2 && grip.spread) {
      const factor = grip.spread/Math.max(20,spread()), middle = [...touches.values()].reduce((sum,t) => sum+t.x,0)/2, ratio = Math.min(1,Math.max(0,middle/width));
      return soon(() => setWindow(grip.start+(grip.count-grip.count*factor)*ratio,grip.count*factor));
    }
    if (!moved && Math.abs(p.x-grip.x) < 6) return;
    if (!moved) svg.setPointerCapture?.(e.pointerId);
    moved = true;
    soon(() => { const next = grip.start-Math.round((p.x-grip.x)/picture.step); if (next !== start) setWindow(next,count); });
  };
  svg.onpointerup = e => {
    if (!touches.delete(e.pointerId)) return;
    if (touches.size) return hold();
    if (moved || !picture) return;
    const p = place(e), near = picture.marks.map(m => [Math.hypot(picture.xs[m.i]-p.x,picture.y(m.side === 'buy' ? rows[start+m.i].low : rows[start+m.i].high)+(m.side === 'buy' ? 10 : -10)-p.y),m])
      .filter(([far]) => far < 16).toSorted((a,b) => a[0]-b[0])[0]?.[1];
    select(near ? start+near.i : start+picture.nearest(p.x));
    if (near) onPick?.(near.fills[0]);
  };
  svg.onpointercancel = e => { touches.delete(e.pointerId); };
  svg.onwheel = e => {
    if (!picture || e.ctrlKey || e.metaKey || !e.deltaY || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    // At the widest view the page scrolls on.
    if (zoom(Math.exp(e.deltaY*(e.deltaMode ? 25 : 1)*0.0015),Math.min(1,Math.max(0,place(e).x/width)))) e.preventDefault();
  };
  svg.onkeydown = e => {
    if (!picture || e.altKey || e.ctrlKey || e.metaKey) return;
    const i = cursor ?? start+count-1, next = {ArrowLeft:i-1,ArrowRight:i+1,Home:0,End:rows.length-1}[e.key];
    if (['+','=','-'].includes(e.key)) zoom(e.key === '-' ? 1.25 : 0.8,(i-start)/Math.max(1,count-1));
    else if (next === undefined) return;
    else {
      const to = Math.max(0,Math.min(rows.length-1,next));
      cursor = to;
      if (to < start || to >= start+count) setWindow(to < start ? to : to-count+1,count); else select(to);
    }
    e.preventDefault();
  };
  pickers();
  const observer = new ResizeObserver(() => { if (Math.max(240,frame.clientWidth) !== width && picture) draw(); });
  observer.observe(frame);
  return {
    update(next) { source = {...source,...next}; refresh(); },
    // Shows a stretch of days with some room around it.
    show(from, to = from, room = 20) {
      if (minute()) view.frame = 'day';
      const a = source.daily.findIndex(r => r.date >= from), b = source.daily.findLastIndex(r => r.date <= to);
      if (a < 0 || b < a) return;
      const size = Math.max(b-a+1+room,room ? 45 : FEWEST), first = Math.max(0,Math.min(source.daily.length-size,Math.round((a+b+1-size)/2))), end = Math.min(source.daily.length,first+size);
      Object.assign(view,{range:null,from:source.daily[first].date,to:end === source.daily.length ? null : source.daily[end-1].date});
      cursor = null;
      refresh();
    },
    disconnect:() => observer.disconnect()};
}
