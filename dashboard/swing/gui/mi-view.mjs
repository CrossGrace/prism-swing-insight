import {plot} from './mi-chart.mjs';
import {selectionLoader} from './model.mjs';
import {archiveOnly, seriesOptions} from './mi-options.mjs';
import {SECTIONS} from '../policy-lab/market-intelligence-config.mjs';

const clock = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'medium'});
const stamp = value => clock.format(new Date(value));
const list = value => Array.isArray(value) ? value.filter(Boolean) : [];
const origins = {reconstructed: '과거 복원', late: '사후 수집', observed: '직접 수신'};
const quality = {complete: '완료', partial: '부분 자료', missing: '결측', error: '오류'};
const show = value => value == null || value === '' ? '미확인' : String(value);

export function metadata(row, asOf) {
  const lag = Date.parse(asOf) - Date.parse(row.captured);
  const captured = row.source === 'sessions.v1' ? '가져오기' : '수집';
  const p = row.payload;
  const hhmm = slot => /^\d{6}$/.test(slot) ? slot.slice(0,2) + ':' + slot.slice(2,4) : '미확인';
  const session = Number.isInteger(p.minutes) ? '분봉 ' + p.minutes + '개 합산 (' + hhmm(p.first) + '–' + hhmm(p.last) + ')' : '';
  return [row.source, p.provider, p.content?.provider, session,
    p.coverage === 'calendar_unverified' ? '거래일 전체 범위 미확인' : p.coverage,
    p.status === 'stale' && '원본 지연(stale)',
    row.payload.phase && '원본 구분 ' + row.payload.phase, row.payload.stage,
    captured + ' ' + stamp(row.captured), '공개 ' + stamp(row.available),
    row.inserted && '보관 DB 저장 ' + stamp(row.inserted),
    lag >= 86400000 && captured + ' 후 ' + Math.floor(lag / 86400000) + '일 경과',
    '버전 ' + row.vintage].filter(Boolean).join(' · ');
}

function describe(add, box, payload) {
  const content = payload.content ?? payload;
  const items = [...list(payload.indicators), ...list(payload.sections), ...list(payload.results),
    ...list(payload.filings), ...list(content.items), ...list(content)];
  if (!items.length) add(box, 'p', typeof content === 'string' ? content : '세부 자료가 없습니다.');
  for (const item of items) {
    const title = Object.hasOwn(SECTIONS, item.id) ? SECTIONS[item.id] : item.title ?? item.label ?? item.name ?? item.id;
    if (title) add(box, 'h3', show(title));
    add(box, 'p', item.summary ?? item.text ?? item.snippet ?? (payload.filings ? item.id :
      [show(item.value), item.unit, item.observationDate, item.status === 'stale' ? '원본 지연(stale)' : item.status, item.source, item.provider, item.vintage].filter(Boolean).join(' · ')));
    for (const src of [...list(item.sources), ...(item.url ? [item] : [])])
      add(box, 'small', [src.date, src.title, src.url].filter(Boolean).join(' · '));
  }
}

export function renderMi(mi, params, change, {add, panel, button}) {
  if (!archiveOnly(mi)) throw Error('archive required');
  const top = panel(mi.date + ' · 보관 자료');
  top.className = 'mi';
  add(top, 'p', '공개 기준 ' + stamp(mi.asOf) + ' · 모든 시각은 한국 시간입니다.');
  if (mi.date < stamp(Date.now()).slice(0,10)) add(top, 'p', '과거 조회입니다. 기준 시각 이후 공개된 자료는 제외됩니다.');
  if (!mi.current.length && !params.currentOffset) add(top, 'p', '독립 보관소에 기준일 시황이 없습니다. 장전 참고 자료와 보관 차트는 별도로 조회합니다.');
  add(top, 'p', '당시 매매 판단에 사용됐음을 입증하지 않습니다.', 'mi-warning');
  const controls = add(top, 'div', null, 'controls');
  const date = add(add(controls, 'label', '공개 기준일 '), 'input');
  date.type = 'date';
  date.value = mi.date;
  date.max = stamp(Date.now()).slice(0,10);
  date.onchange = () => date.value && change({date: date.value, series: mi.series});
  button(controls, '오늘', () => change({series: mi.series}));
  for (const issue of mi.issues) {
    const fields = ['전체 요청 중 미완료', issue.target, issue.source, issue.status, issue.reason];
    add(top, 'p', fields.filter(Boolean).join(' · '), 'mi-warning');
  }
  const chart = panel('보관 차트 · ' + seriesOptions[mi.series]);
  chart.className = 'mi';
  const select = add(chart, 'select');
  select.setAttribute('aria-label', '차트 선택');
  for (const [id,name] of Object.entries(seriesOptions)) add(select, 'option', name).value = id;
  select.value = mi.series;
  select.onchange = () => change({...params, series: select.value, chartOffset: 0, asOf: mi.asOf});
  const page = Number(params.chartOffset ?? 0);
  const info = row => [origins[row.origin], row.payload.status === 'stale' ? null : quality[row.quality], metadata(row, mi.asOf),
    row.payload.source, row.payload.realtime_start, row.payload.vintage].filter(Boolean).join(' · ');
  const observer = plot(add, chart, mi, info, page);
  if (page || mi.chartNext != null) {
    const controls = add(chart, 'div', null, 'controls');
    const jump = chartOffset => change({...params, asOf: mi.asOf, chartOffset});
    if (mi.chartNext != null) button(controls, '이전 구간', () => jump(mi.chartNext));
    if (page) button(controls, '다음 구간', () => jump(page - 100));
    if (page > 100) button(controls, '최신 구간', () => jump(0));
  }
  function records(title, rows, history = false) {
    const box = panel(title);
    box.className = 'mi';
    if (!rows.length) add(box, 'p', history ? '조회 가능한 이전 요약이 없습니다.' : '이 페이지에 기준일 자료가 없습니다.');
    for (const row of rows) {
      const card = add(box, history ? 'details' : 'article');
      add(card, history ? 'summary' : 'strong', row.day + ' · ' + row.entity + ' · ' + origins[row.origin] + ' · ' + quality[row.quality]);
      add(card, 'small', metadata(row, mi.asOf));
      describe(add, card, row.payload);
    }
    return box;
  }
  function pages(box, key, next) {
    if (Number(params[key])) button(box, '첫 페이지', () => change({...params, asOf: mi.asOf, [key]: 0}));
    if (Number.isInteger(next)) button(box, '다음 페이지', () => change({...params, asOf: mi.asOf, [key]: next}));
  }
  for (const [kind,title] of Object.entries({market:'거시경제 보관 자료',sector:'업종·테마',stock:'종목별 시황',summary:'일일 요약'}))
    records(mi.date + ' · ' + title, mi.current.filter(row => row.kind === kind));
  if (mi.currentNext != null || Number(params.currentOffset)) pages(panel('기준일 전체 자료'), 'currentOffset', mi.currentNext);
  const history = records('이전 일일 요약 · 시장과 선택 종목', mi.previous, true);
  pages(history, 'offset', mi.previousNext);
  return observer;
}

// The macro selection belongs to the market. Issuer dates belong to individual symbols.
const researchState = {tab:'macro', dates:new Map(), series:'FRED.SP500', category:'all'};
const categories = {company:'기업·실적', markets:'시장·위험', sector:'업종·공급망', policy:'정책·공시'};
const marketSections = {overnight:'해외 시장', events:'주요 일정', domestic:'국내 시장'};
const kst = time => Number.isFinite(Date.parse(time)) ? stamp(time).slice(0,16) + ' KST' : '시각 미확인';

function reportText(add,card,text) {
  const p=add(card,'p');
  for(const part of text.split(/(\[web:\d+\])/g)) {
    if(/^\[web:\d+\]$/.test(part)) add(p,'sup',part.replace('web:',''));
    else p.append(part);
  }
}

function companyReports(data) {
  const w=data.watch;
  const reports=new Map();
  for(const entry of [w.company,...(w.history??[])]) {
    if(!entry?.date || reports.has(entry.date)) continue;
    reports.set(entry.date,{...entry, label:({reference:'공시 기준',preopen:'장전 수집',late:'개장 후 수집'})[entry.phase]??'저장 자료'});
  }
  if(data.ticker==='010060') for(const b of data.oci?.reference??[]) {
    if(b.scope!=='KR.010060') continue;
    reports.set(b.market_date,{date:b.market_date,received:b.inserted_at,
      label:b.origin==='reconstructed'?'사후 복원':'참고용',
      sections:b.items.map(i=>({id:i.section,summary:i.text}))});
  }
  return [...reports.values()].sort((a,b)=>b.date.localeCompare(a.date));
}

function researchDate(ui,box,title,rows,key,draw) {
  const {add,button}=ui;
  const head=add(box,'div',null,'brief-head');
  const titleBox=add(head,'div');
  add(titleBox,'h2',title);
  const meta=add(titleBox,'small');
  const dates=add(head,'div',null,'brief-dates');
  const prev=button(dates,'‹',()=>select(index+1));
  prev.setAttribute('aria-label','이전 자료');
  const picker=add(dates,'select');
  picker.setAttribute('aria-label',title+' 기준일');
  rows.forEach((r,i)=>add(picker,'option',r.date+(i===0?' · 최신':'')).value=r.date);
  const next=button(dates,'›',()=>select(index-1));
  next.setAttribute('aria-label','다음 자료');
  const body=add(box,'div');
  let index;
  function select(i) {
    index=i;
    const row=rows[i];
    picker.value=row.date;
    prev.disabled=i===rows.length-1;
    next.disabled=i===0;
    researchState.dates.set(key,i===0?null:row.date);
    meta.textContent=row.label+' · 저장 '+kst(row.received)+' · '+rows.length+'일분';
    body.replaceChildren();
    draw(body,row);
  }
  picker.onchange=()=>select(picker.selectedIndex);
  select(Math.max(0,rows.findIndex(r=>r.date===researchState.dates.get(key))));
}

function originLabel(r) {
  if(!r?.source)return 'FRED';
  return r.source+(r.fallback?' · 대체':' · 기본');
}

function observationInfo({payload:r}) {
  return [originLabel(r),r.origin!=='display'&&'DB1 · '+(r.origin==='reconstructed'?'사후 복원':'수신 자료'),
    r.report&&'자료 기준일 '+r.report,(r.origin==='display'?'수신 ':'저장 ')+kst(r.received)].filter(Boolean).join(' · ');
}

export function indicatorSummary(id,r,status) {
  const period=/\.(NASDAQCOM|SP500|VIXCLS)$/.test(id)?'일별 종가':
    /\.(CPIAUCSL|UNRATE)$/.test(id)?'월별 통계':'일별 관측값';
  const checks=[];
  if(status?.error)checks.push(status.error==='missing'?'수집 미확인':status.error==='partial'?'최신 종가 수집 실패':'수집 실패');
  if(status?.delayed)checks.push('수집 지연');
  const beforeClose=!checks.length&&status?.awaiting===null&&status.latest&&status.expectedDate&&status.latest<status.expectedDate;
  if(beforeClose)checks.push('종가 후 수집 대기');
  if(status?.awaiting)checks.push('원본 갱신 대기');
  if(!checks.length && r?.status==='stale')checks.push('원본 지연');
  if(!checks.length && (!status?.latest || status.delayed!==false))checks.push('수집 미확인');
  const state=checks.join(' · ')||'수집 정상';
  const details=[period+' (실시간 아님)',state,
    status?.latest?originLabel(r??status)+' 최근 관측일 '+status.latest:'최근 관측일 미확인',
    status?.received&&'최근 수집 '+kst(status.received),
    status?.checkedAt&&status.error&&'최근 시도 '+kst(status.checkedAt),
    (status?.awaiting||beforeClose)&&'이전 평일 기준 '+status.expectedDate+' (미국 휴장 미반영)',
    r&&r.origin!=='display'&&'DB1 보관 자료를 표시합니다.'];
  return {state,warning:!!checks.length,text:details.filter(Boolean).join(' · ')};
}

// Poll the saved snapshot only while the latest macro view remains open.
export function refreshIndicators(watch,visible,draw,failed) {
  let pending=false;
  const load=selectionLoader(data=>{
    if(!visible())return;
    const w=data.watch;
    if(w?.ticker!==watch.ticker || w.decisionEligible!==false || !w.indicators)return failed();
    draw(w);
  },()=>{if(visible())failed();},(url,init)=>fetch(url,{...init,signal:AbortSignal.any([init.signal,AbortSignal.timeout(15000)])}));
  const timer=setInterval(async()=>{
    if(pending||!visible())return;
    pending=true;
    try{await load({ticker:watch.ticker,view:'market-intelligence'});}
    finally{pending=false;}
  },300000);
  return ()=>{clearInterval(timer);load.cancel();};
}

// A past summary can show only retained observations already received when it was saved.
export function reportIndicators(w,cutoff) {
  if(!cutoff||!w.indicators)return w;
  const indicators={};
  for(const [id,rows] of Object.entries(w.indicators)){
    indicators[id]=rows.filter(r=>Date.parse(r.received)<=Date.parse(cutoff));
  }
  return {indicators,cutoff};
}

function indicatorBoard(ui,root,latest,cutoff) {
  let w=reportIndicators(latest,cutoff);
  const {add,button}=ui;
  const box=add(root,'section',null,'indicator-board');
  const heading=add(box,'div',null,'indicator-head');
  add(heading,'h2','시장 지표');
  add(heading,'small','미국 관측일 기준 · 수신 시각은 한국 시간입니다. 최신 자료를 5분마다 확인합니다.');
  const notice=add(box,'p',null,'mi-warning');
  notice.hidden=!!w.indicators;
  notice.textContent='저장한 지표를 조회하지 못했습니다.';
  const grid=add(box,'div',null,'indicator-layout');
  const menu=add(grid,'div',null,'indicator-list');
  const graph=add(grid,'div',null,'mi indicator-plot');
  const keys=Object.keys(seriesOptions).filter(id=>id.startsWith('FRED.'));
  const buttons=new Map(keys.map(id=>[id,button(menu,'',()=>select(id))]));
  let observer;
  function select(id,selectedDay) {
    observer?.disconnect();
    graph.replaceChildren();
    researchState.series=id;
    for(const [key,el] of buttons) el.setAttribute('aria-pressed',String(id===key));
    add(graph,'h3',seriesOptions[id]);
    const rows=w.indicators?.[id]??[];
    const status=indicatorSummary(id,rows[0],w.indicatorStatus?.[id]);
    if(w.cutoff)add(graph,'small','요약 저장 시각 '+kst(w.cutoff)+'까지 받은 자료만 표시합니다.');
    else add(graph,'small',status.text,status.warning?'mi-warning':'');
    if(!rows.length){add(graph,'p','저장된 관측값이 없습니다.','mi-empty');return;}
    const chart=rows.map(r=>({day:r.date,entity:id,slot:'1d',payload:r}));
    observer=plot(add,graph,{chart,series:id,title:seriesOptions[id],date:chart[0].day,selectedDay},observationInfo);
  }
  function draw(next) {
    const current=researchState.series;
    const svg=graph.querySelector('svg');
    const cursor=svg?.getAttribute('data-observation');
    const selectedDay=cursor!==w.indicators?.[current]?.[0]?.date?cursor:null;
    const focused=svg&&document.activeElement===svg;
    w=next;
    for(const [id,item] of buttons) {
      const r=w.indicators?.[id]?.[0];
      const status=indicatorSummary(id,r,w.indicatorStatus?.[id]);
      item.replaceChildren();
      add(item,'span',seriesOptions[id]);
      const unit=id==='FRED.DEXKOUS'?'원':/^FRED\.(DGS2|DGS10|UNRATE|DFEDTARU)$/.test(id)?'%':'';
      add(item,'b',r?r.value.toLocaleString('ko-KR',{maximumFractionDigits:4})+unit:'미수록');
      add(item,'small',[r?.date,r&&originLabel(r)].filter(Boolean).join(' · '));
      if(r?.source)add(item,'small','수신 '+kst(r.received),'index-received');
      if(!w.cutoff&&status.warning)add(item,'small',status.state,'is-stale');
    }
    select(current,selectedDay);
    if(focused)graph.querySelector('svg')?.focus({preventScroll:true});
  }
  draw(w);
  const visible=()=>box.isConnected&&!document.hidden&&!researchState.dates.get('macro')&&!graph.querySelector('details[open]');
  const stop=refreshIndicators(latest,visible,next=>{
    notice.hidden=true;
    if(JSON.stringify([w.indicators,w.indicatorStatus])!==JSON.stringify([next.indicators,next.indicatorStatus])){
      draw(next);
      latest.indicators=next.indicators;
      latest.indicatorStatus=next.indicatorStatus;
    }
  },()=>{
    notice.hidden=false;
    notice.textContent='지표를 다시 읽지 못했습니다. 이전 화면을 유지합니다.';
  });
  return {show:time=>draw(reportIndicators(latest,time)),disconnect(){stop();observer?.disconnect();}};
}

function macroView(ui,root,w) {
  const {add}=ui;
  const box=add(root,'section',null,'brief-box');
  const rows=w.macro?.filter(b=>b.scope==='GLOBAL').map(b=>({date:b.market_date,received:b.inserted_at,
    label:b.origin==='reconstructed'?'사후 복원':'공통 자료',items:b.items})).sort((a,b)=>b.date.localeCompare(a.date));
  let board,cutoff;
  if(rows?.length) researchDate(ui,box,'거시경제 요약',rows,'macro',(body,row)=>{
    cutoff=researchState.dates.get('macro')?row.received:null;
    board?.show(cutoff);
    const cards=add(body,'div',null,'brief-cards');
    for(const [id,name] of Object.entries(marketSections)) {
      const text=row.items.find(i=>i.section===id)?.text;
      const card=add(cards,'article',null,text?'':'brief-missing');
      const head=add(card,'h3');
      add(head,'span',name);
      if(!text) add(head,'small','미수록');
      reportText(add,card,text||'이 날짜에 확인된 자료가 없습니다.');
    }
  });
  else add(box,'p',rows?'최근 120일간 공통 자료가 없습니다.':'거시경제 요약을 조회하지 못했습니다.','mi-warning');
  board=indicatorBoard(ui,root,w,cutoff);
  return board;
}

// Results in 100 million won. An unknown figure is a word, never a zero.
const hundredMillion=n=>Number.isSafeInteger(n)?Math.round(n/1e8).toLocaleString('ko-KR'):'미확인';

function filingsView({add},root,f) {
  const box=add(root,'section',null,'filings-box');
  add(box,'h2','분기 실적과 공시');
  if(f.quarters.length) {
    const plot=add(box,'div',null,'mi-table filings-table'), el=add(plot,'table');
    plot.setAttribute('tabindex','0');
    el.setAttribute('aria-label','분기 실적');
    const head=add(add(el,'thead'),'tr'), rows=add(el,'tbody');
    for(const name of ['분기','매출','영업이익','전년 영업이익','순이익']) add(head,'th',name).setAttribute('scope','col');
    for(const q of f.quarters) {
      const row=add(rows,'tr');
      add(row,'th',String(q.year).slice(2)+'년 '+q.quarter+'분기').setAttribute('scope','row');
      for(const n of [q.revenue,q.operating,q.operatingBefore,q.net]) add(row,'td',hundredMillion(n));
    }
    const separate=f.quarters.some(q=>q.scope!=='CFS');
    add(box,'small','단위 억원 · '+(separate?'연결이 없는 분기는 별도':'연결')+' 기준 · 전년은 같은 분기의 값입니다. 4분기는 연간에서 1~9월을 뺀 값입니다.');
  } else add(box,'p','저장된 분기 실적이 없습니다.');
  if(f.filings.length) {
    const more=add(box,'details'), list=add(more,'ul',null,'filings-list');
    more.prepend(add(more,'summary','최근 공시 '+f.filings.length+'건 (임원·대주주 지분 보고 제외)'));
    for(const r of f.filings) {
      const item=add(list,'li'), link=add(item,'a',r.title);
      link.href=r.link; link.target='_blank'; link.rel='noopener noreferrer';
      add(item,'small',r.date+' · '+r.filer);
    }
  }
  add(box,'small','금융감독원 DART · 마지막 확인 '+kst(f.checked)+' · 참고 자료이며 매매 판단에 쓰이지 않습니다.');
}

function companyView(ui,root,data) {
  const {add,button,ticker}=ui;
  if(data.watch.filings) filingsView(ui,root,data.watch.filings);
  const box=add(root,'section',null,'brief-box company-brief');
  const title=data.watch.name??ticker.selectedOptions[0]?.textContent??data.ticker;
  const rows=companyReports(data);
  if(!rows.length) {
    add(box,'h2',title+' · 기업자료');
    const failed=data.watch.history===null || (data.ticker==='010060' && data.oci?.reference==null);
    add(box,'p',failed?'기업자료를 조회하지 못했습니다.':'이 종목에 저장된 기업자료가 없습니다.');
    button(box,'공통 거시경제 보기',()=>ui.switchTab('macro'));
    return;
  }
  researchDate(ui,box,title,rows,data.ticker,(body,row)=>{
    const layout=add(body,'div',null,'company-layout');
    const nav=add(layout,'div',null,'company-filter');
    const articles=add(layout,'div',null,'company-articles');
    const entries=Object.entries(categories);
    const buttons=new Map();
    function showCategory(key) {
      researchState.category=key;
      for(const [id,b] of buttons) b.setAttribute('aria-pressed',String(id===key));
      articles.replaceChildren();
      for(const [id,name] of entries) {
        if(key!=='all' && id!==key) continue;
        const card=add(articles,'article');
        add(card,'h3',name);
        const parts=row.sections.filter(i=>i.id===id && i.summary);
        if(!parts.some(i=>!i.reference)) add(card,'p','해당 일자에 수집된 내용이 없습니다.','brief-note');
        for(const part of parts) {
          const block=part.reference?add(card,'details'):card;
          if(part.reference) add(block,'summary','기준 공시 보기');
          reportText(add,block,part.summary);
          if(part.sources?.length) {
            const refs=add(block,'div',null,'watch-refs');
            for(const ref of part.sources) {
              const el=add(refs,ref.link?'a':'span',(ref.title||ref.host)+(ref.date?' · '+ref.date:''));
              if(ref.link) { el.href=ref.link; el.target='_blank'; el.rel='noopener noreferrer'; }
            }
          }
        }
      }
    }
    for(const [key,name] of [['all','전체'],...entries]) {
      const b=button(nav,name,()=>showCategory(key));
      b.dataset.short=name.split('·')[0];
      b.setAttribute('aria-label',name);
      buttons.set(key,b);
    }
    showCategory(researchState.category);
  });
}

const noFlow={unconfigured:'수급 저장소가 이 서버에 연결되지 않았습니다.',
  missing:'수급 저장소가 아직 없습니다. 실시간 수집기가 첫 자료를 저장하면 표시합니다.',
  invalid:'수급 저장소를 읽을 수 없습니다. 파일 형식을 확인하십시오.'};
const shareText=n=>Number.isSafeInteger(n)?(n>0?'+':'')+n.toLocaleString('ko-KR'):'확인 안 됨';

// Estimates and published figures never share a table, a scale or a total.
export function flowView({add},root,data) {
  const f=data.watch.flow;
  const box=add(root,'section',null,'flow-view');
  add(box,'h2',(data.watch.name??data.ticker)+' · 투자자 수급');
  add(box,'p','순매수 수량(주)입니다. 매수·매도 규칙에는 쓰지 않는 참고 자료입니다.');
  if(f?.state!=='ok') return add(box,'p',noFlow[f?.state]??'수급 자료를 받지 못했습니다.','mi-warning');
  if(!f.estimates.length && !f.program && !f.daily.length)
    return add(box,'p','이 종목에 저장된 수급 자료가 없습니다. 수집 종목에 들어 있는지 확인하십시오.','mi-warning');
  function table(parent,label,columns,rows) {
    const max=Math.max(1,...rows.flatMap(r=>r.slice(1)).filter(Number.isSafeInteger).map(Math.abs));
    const el=add(add(parent,'div',null,'mi-table'),'table');
    el.setAttribute('aria-label',label);
    const head=add(add(el,'thead'),'tr');
    for(const name of columns) add(head,'th',name).setAttribute('scope','col');
    const body=add(el,'tbody');
    for(const [when,...values] of rows) {
      const tr=add(body,'tr');
      add(tr,'th',when).setAttribute('scope','row');
      for(const n of values) {
        const cell=add(tr,'td');
        add(cell,'span',shareText(n),n===null?'flow-unknown':'');
        const track=add(cell,'i',null,'flow-bar');
        if(!n) continue;
        const bar=add(track,'i',null,n>0?'buy':'sell');
        bar.style.width=Math.max(1,50*Math.abs(n)/max)+'%';
      }
    }
  }
  const stale=date=>date===f.today?'오늘':date+' 기록 · 오늘 자료 아님';
  const intraday=add(box,'div',null,'flow-part is-estimate');
  add(intraday,'h3','장중 추정 · 확정 아님');
  if(f.estimates.length) {
    const seen=f.estimates.map(r=>r.seen).sort().at(-1);
    add(intraday,'small',stale(f.estimates[0].date)+' · 저장 '+kst(seen),f.estimates[0].date===f.today?'':'flow-old');
    table(intraday,'장중 추정 순매수',['발표 회차','외국인 추정','기관 추정'],
      f.estimates.toReversed().map(r=>[r.time,r.foreign,r.institution]));
    add(intraday,'small','증권사 직원이 입력하는 추정치라 확정값과 다를 수 있습니다. 기관은 10:00부터 집계하므로 09:30 값은 확인 안 됨입니다.');
  } else add(intraday,'p','저장된 외국인·기관 추정치가 없습니다.');
  add(intraday,'p',f.program?'프로그램 장중 누적 '+shareText(f.program.net)+(f.program.net===null?'':'주')+' · '+f.program.time+' · '+stale(f.program.date):
    '저장된 프로그램 장중 자료가 없습니다.',f.program && f.program.date!==f.today?'flow-old':'');
  const final=add(box,'div',null,'flow-part');
  add(final,'h3','일별 확정');
  if(f.daily.length) {
    const legend=add(final,'div',null,'flow-legend');
    add(legend,'span','▶ 순매수','buy');
    add(legend,'span','◀ 순매도','sell');
    add(final,'small','최근 '+f.daily.length+'거래일 · 저장 '+kst(f.daily[0].seen)+(f.daily[0].date===f.today?'':' · 오늘 확정값은 아직 없습니다'));
    table(final,'일별 확정 순매수',['거래일','외국인','기관','프로그램'],f.daily.map(r=>[r.date.slice(5).replace('-','/'),r.foreign,r.institution,r.program]));
    add(final,'small','발표 뒤에도 정정될 수 있습니다. 프로그램은 외국인·기관 매매와 겹치므로 더해서 보면 안 됩니다.');
  } else add(final,'p','저장된 일별 확정 자료가 없습니다.');
}

export function renderResearch(data,ui,renderPrices) {
  const {add,button,content}=ui;
  if(data.watch.ticker!==data.ticker || data.watch.decisionEligible!==false) throw Error('mismatch');
  const root=add(content,'div',null,'research');
  const nav=add(root,'div',null,'research-tabs');
  const body=add(root,'div');
  const tabs=new Map();
  let observer;
  function switchTab(key) {
    observer?.disconnect();
    body.replaceChildren();
    root.dataset.tab=researchState.tab=key;
    for(const [id,b] of tabs) b.setAttribute('aria-pressed',String(id===key));
    if(key==='macro') observer=macroView(ui,body,data.watch);
    if(key==='company') companyView({...ui,switchTab},body,data);
    if(key==='flow') flowView(ui,body,data);
    if(key==='prices') {
      const panel=title=>{const box=add(body,'section');add(box,'h2',title);return box;};
      observer=renderPrices(data,{add,panel,button});
    }
  }
  for(const [key,name] of [['macro','거시경제'],['company','종목별 자료'],['prices','시세·패턴'],['flow','투자자 수급']])
    tabs.set(key,button(nav,name,()=>switchTab(key)));
  switchTab(researchState.tab);
  return {disconnect(){observer?.disconnect();}};
}
