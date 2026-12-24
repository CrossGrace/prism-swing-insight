import {isDomesticIndex} from './mi-options.mjs';
import {averages, averageColors, cloud, macd, nearest, rsi, sma, stacked, trend, turns, zones} from './indicators.mjs';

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

const overlays = {ma:'이동평균', cloud:'일목 구름', trend:'추세선', zone:'지지·저항', rsi:'RSI', macd:'MACD'};
const shown = new Set(['ma','rsi']);     // the choice stays while the page is open
const ink = '#33473f', soft = '#8b9a93';
let clips = 0;

// mi.context holds older bars, newest first, as [high, low, close]. They only warm up the averages.
function indicators(rows, context) {
  const older = (context ?? []).toReversed().map(([high,low,close]) => ({high,low,close}));
  const bars = [...older, ...rows.map(r => r.payload)], start = older.length;
  const closes = bars.map(b => b.close), cut = values => values.slice(start);
  const points = turns(bars,3,start);
  return {averages:averages.map(n => cut(sma(closes,n))), rsi:cut(rsi(closes)), macd:cut(macd(closes)), cloud:cut(cloud(bars)),
    trends:['high','low'].map(kind => trend(points,kind)).filter(Boolean).map(t => ({...t, from:t.from-start, at:i => t.at(i+start)})),
    zones:nearest(zones(points),closes.at(-1))};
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
  const lows = rows.map(r => bars ? r.payload.low : value(r));
  const highs = rows.map(r => bars ? r.payload.high : value(r));
  const maxVolume = bars ? Math.max(...rows.map(r => r.payload.volume)) : 0;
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
  const study = bars && daily && !krIndex ? indicators(rows,mi.context) : null;
  const legend = study && add(box,'div',null,'mi-legend');
  if (study) {
    const choices = add(box,'div',null,'controls mi-overlays');
    for (const [key,name] of Object.entries(overlays)) {
      const toggle = add(choices,'button',name);
      toggle.type = 'button';
      toggle.setAttribute('aria-pressed',String(shown.has(key)));
      toggle.onclick = () => {
        if (!shown.delete(key)) shown.add(key);
        toggle.setAttribute('aria-pressed',String(shown.has(key)));
        draw(true);
      };
    }
  }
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
  attrs(svg,{tabindex:0,role:'slider','aria-label':title + ' ' + description + ' · 좌우 방향키로 이동',
    'aria-valuemin':1,'aria-valuemax':rows.length});
  if (bars && !minute && rows.some(r => r.payload.coverage === 'calendar_unverified'))
    add(box,'small','분봉을 합산한 일봉입니다. 하루 전체 거래를 포함하는지는 미확인입니다.');
  if (bars) add(box,'small','빨강 상승 · 파랑 하락 · 회색 보합  /  아래 막대는 거래량입니다.');
  function gapNote(i) {
    // Domestic index responses do not carry an exchange calendar.
    return index && gaps[i] ? ' · ' + rows[i-1].day + ' 이후 중간 관측값 없음' : '';
  }
  if (minute) add(box,'small','분봉이 있어도 하루 전체 거래가 수록됐다는 뜻은 아닙니다.');
  if (minute && days) add(box,'small','날짜가 바뀌는 구간은 축약하고 점선으로 표시합니다.');
  if (study) add(box,'small','보조지표는 저장된 일봉으로 계산한 참고 자료이며 매매 판단에 쓰이지 않습니다. 추세선과 지지·저항은 최근 고점·저점을 잇는 방식에 따라 달라집니다.');
  add(box,'small','차트를 터치하거나 마우스와 좌우 방향키로 관측값을 확인하십시오.');
  const source = add(box,'small',null,'mi-source');

  const retained = mi.selectedDay ? rows.findIndex(r=>r.day===mi.selectedDay) : -1;
  let selected = retained<0 ? rows.length-1 : retained, xs, cursor, marker, y, width;
  function explain(i) {
    legend.replaceChildren();
    const item = (name,v,cls) => {
      const el = add(legend,'span');
      add(el,'i',null,cls);
      add(el,'span',name+' '+(v == null ? '자료 부족' : v));
    };
    const won = v => v == null ? null : fmt(Math.round(v));
    if (shown.has('ma')) averages.forEach((n,k) => item(n+'일',won(study.averages[k][i]),'mi-line-'+k));
    if (shown.has('cloud')) item('구름',study.cloud[i] && [study.cloud[i].a,study.cloud[i].b].toSorted((a,b) => a-b).map(won).join('~'),'mi-cloud');
    if (shown.has('trend')) for (const kind of ['high','low']) {
      const t = study.trends.find(t => t.kind === kind);
      item(kind === 'high' ? '고점 추세선' : '저점 추세선',t && i >= t.from ? won(t.at(i)) : null,'mi-trend-'+kind);
    }
    if (shown.has('zone') && !study.zones.length) item('지지·저항','두 번 이상 닿은 가격대 없음','mi-zone');
    if (shown.has('rsi')) item('RSI 14',study.rsi[i]?.toFixed(1),'mi-ink');
    if (shown.has('macd')) {
      item('MACD',won(study.macd[i]?.line),'mi-ink');
      item('시그널',won(study.macd[i]?.signal),'mi-soft');
    }
  }
  function select(i) {
    selected = Math.max(0,Math.min(i,rows.length-1));
    const row = rows[selected];
    quote.textContent = fmt(value(row)) + (index ? (row.payload.unit ?? '') : krIndex ? 'pt' : '원');
    when.textContent = label(row) + suffix;
    if(index)svg.setAttribute('data-observation',row.day);
    values.textContent = bars ? fields.map((key,j) => names[j] + ' ' + fmt(row.payload[key])).join('   ')
      : '구간 최저 ' + fmt(Math.min(...lows)) + '   최고 ' + fmt(Math.max(...highs));
    if (study) explain(selected);
    source.textContent = info(row) + gapNote(selected);
    source.className = row.payload.status === 'stale' ? 'mi-warning' : 'mi-source';
    attrs(cursor,{x1:xs[selected],x2:xs[selected]});
    attrs(marker,{cx:xs[selected],cy:y(value(row)),stroke:row.payload.status === 'stale' ? '#bd6000' : '#174b3d'});
    attrs(svg,{'aria-valuenow':selected+1,'aria-valuetext':when.textContent+' '+quote.textContent+' '+values.textContent+gapNote(selected)});
  }
  function draw(again) {
    const w = Math.max(240,frame.clientWidth);
    if (width === w && again !== true) return;
    width = w;
    svg.replaceChildren();
    const narrow = w < 540;
    const ticks = grid(Math.min(...lows),Math.max(...highs),narrow ? 4 : 6);
    const right = w - 10;
    const left = Math.max(54,...[...ticks,maxVolume].map(t => fmt(t).length*7.5 + 12));
    const top = 16, bottom = narrow ? 220 : 292, base = bottom + (bars ? (narrow ? 76 : 96) : 0);
    const panels = study ? ['rsi','macd'].filter(key => shown.has(key)) : [];
    const panelHeight = narrow ? 64 : 76, chartEnd = base + panels.length*(panelHeight+18);
    const height = chartEnd + 36;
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
      line(x,top,x,chartEnd,'#e9efec');
      shape('text',{x:center,y:chartEnd+24,'text-anchor':'middle','data-time':i},text);
    });
    // One path per unbroken stretch: missing values leave a hole instead of a line to zero.
    const path = (values,scale) => {
      let open = false;
      return values.map((v,i) => {
        if (v == null) { open = false; return ''; }
        const point = (open ? 'L' : 'M')+xs[i].toFixed(1)+' '+scale(v).toFixed(1);
        open = true;
        return point;
      }).join('');
    };
    const clip = 'mi-clip-'+(++clips);
    if (study) {
      const area = shape('clipPath',{id:clip});
      area.append(attrs(document.createElementNS(svg.namespaceURI,'rect'),{x:left,y:top,width:right-left,height:bottom-top}));
      if (shown.has('zone')) for (const z of study.zones) {
        const high = Math.min(bottom,Math.max(top,y(z.high)-1)), low = Math.max(top,Math.min(bottom,y(z.low)+1));
        if (low <= high) continue;
        shape('rect',{x:left,y:high,width:right-left,height:low-high,fill:'#8a6d1f',opacity:0.16,'data-overlay':'zone'});
      }
      if (shown.has('cloud')) {
        const runs = [];
        study.cloud.forEach((c,i) => { if (c) { if (!study.cloud[i-1]) runs.push([]); runs.at(-1).push([i,c]); } });
        for (const run of runs) shape('path',{'clip-path':'url(#'+clip+')',fill:'#5b7f9b',opacity:0.18,'data-overlay':'cloud',
          d:'M'+[...run.map(([i,c]) => [i,c.a]),...run.toReversed().map(([i,c]) => [i,c.b])]
            .map(([i,v]) => xs[i].toFixed(1)+' '+y(v).toFixed(1)).join('L')+'Z'});
      }
    }
    const bodyWidth = Math.min(18,step*0.72);
    rows.forEach((row,i) => {
      const x = xs[i], p = row.payload;
      if (!bars) {
        if (i && (index || krIndex || !gaps[i]))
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
    if (study) {
      const over = (d,stroke,other) => d && shape('path',{d,fill:'none',stroke,'stroke-width':1.8,'stroke-linejoin':'round',...other});
      const inside = {'clip-path':'url(#'+clip+')'};
      if (shown.has('ma')) study.averages.forEach((v,k) => over(path(v,y),averageColors[k],{...inside,'data-overlay':'ma'}));
      if (shown.has('trend')) for (const t of study.trends)
        over(path(rows.map((_,i) => i < t.from ? null : t.at(i)),y),t.kind === 'high' ? '#a33b2f' : '#2b5c9e',
          {...inside,'stroke-dasharray':'7 4','data-overlay':'trend'});
      // Labels last, so that no candle or line covers them.
      if (shown.has('zone')) {
        const names = study.zones.map(z => [y((z.low+z.high)/2),z.name+' '+z.touches+'회']).filter(([at]) => at > top && at < bottom);
        stacked(names.map(([at]) => at),14,bottom-4).forEach(([k,at]) => shape('text',{x:left+6,y:at+4,'data-overlay':'zone-name',
          stroke:'#fff','stroke-width':3,'paint-order':'stroke'},names[k][1]));
      }
      panels.forEach((key,k) => {
        const from = base+18+k*(panelHeight+18), to = from+panelHeight;
        line(left,to,right,to,'#dae4df');
        if (key === 'rsi') {
          const scale = v => to-v/100*panelHeight;
          for (const v of [30,70]) {
            line(left,scale(v),right,scale(v),'#c9d6d0',{'stroke-dasharray':'3 3'});
            shape('text',{x:left-9,y:scale(v)+4,'text-anchor':'end'},v);
          }
          shape('text',{x:left+6,y:from+11},'RSI 14');
          over(path(study.rsi,scale),ink,{'data-overlay':'rsi'});
        } else {
          const known = study.macd.filter(Boolean).flatMap(v => [v.line,v.signal,v.gap]);
          const reach = Math.max(1,...known.map(Math.abs)), scale = v => (from+to)/2-v/reach*(panelHeight/2-2);
          line(left,scale(0),right,scale(0),'#c9d6d0');
          shape('text',{x:left-9,y:scale(0)+4,'text-anchor':'end'},'0');
          study.macd.forEach((v,i) => v && shape('rect',{x:xs[i]-bodyWidth/2,y:Math.min(scale(0),scale(v.gap)),width:bodyWidth,
            height:Math.max(0.5,Math.abs(scale(v.gap)-scale(0))),fill:v.gap >= 0 ? '#c43d42' : '#2564ae',opacity:0.35,'data-overlay':'macd-gap'}));
          shape('text',{x:left+6,y:from+11},known.length ? 'MACD 12·26·9' : 'MACD · 자료 부족');
          over(path(study.macd.map(v => v && v.line),scale),ink,{'data-overlay':'macd'});
          over(path(study.macd.map(v => v && v.signal),scale),soft,{'data-overlay':'macd'});
        }
      });
    }
    cursor = line(0,top,0,chartEnd,'#233f38',{'stroke-dasharray':'3 3'});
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
