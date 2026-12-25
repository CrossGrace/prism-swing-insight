import {plot} from './chart.mjs';
import {selectionLoader} from './model.mjs';
import {seriesOptions} from './mi-options.mjs';

const stamp=time=>new Date(Date.parse(time)+32400000).toISOString();
const marketSections = {overnight:'해외 시장', events:'주요 일정', domestic:'국내 시장'};
const kst = time => Number.isFinite(Date.parse(time)) ? stamp(time).slice(0,16).replace('T',' ') + ' KST' : '시각 미확인';
// The choices stay while the page is open.
const chosen = {day:null, series:'FRED.SP500'};

function reportText(add,card,text) {
  const p=add(card,'p');
  for(const part of text.split(/(\[web:\d+\])/g)) {
    if(/^\[web:\d+\]$/.test(part)) add(p,'sup',part.replace('web:',''));
    else p.append(part);
  }
}

function datedBrief(ui,box,title,rows,draw) {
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
    chosen.day=i===0?null:row.date;
    meta.textContent=row.label+'저장 '+kst(row.received)+' · '+rows.length+'일분';
    body.replaceChildren();
    draw(body,row);
  }
  picker.onchange=()=>select(picker.selectedIndex);
  select(Math.max(0,rows.findIndex(r=>r.date===chosen.day)));
}

function originLabel(r) {
  if(!r?.source)return 'FRED';
  return r.source+(r.fallback?' · 대체 자료':'');
}

function observationInfo({payload:r}) {
  return [originLabel(r),r.origin!=='display'&&'DB1 · '+(r.origin==='reconstructed'?'나중에 복원한 자료':'받은 자료'),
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

// The move since the observation before. A rate moves in points, everything else in percent.
export function indicatorStep(id,rows) {
  const [now,before]=(rows??[]).map(r=>r.value);
  if(!Number.isFinite(now)||!Number.isFinite(before)||!before)return null;
  const rate=/^FRED\.(DGS2|DGS10|UNRATE|DFEDTARU)$/.test(id), n=rate?now-before:(now/before-1)*100;
  const text=n.toFixed(2).replace(/^-(?=0\.00$)/,'');
  return {text:'직전 대비 '+(n>0&&text!=='0.00'?'+':'')+text+(rate?'%p':'%'),tone:text==='0.00'?'':n>0?'is-up':'is-down'};
}

// Poll the saved snapshot only while the latest macro view remains open.
export function refreshIndicators(visible,draw,failed) {
  let pending=false;
  const load=selectionLoader(data=>{
    if(!visible())return;
    const w=data.watch;
    if(w?.decisionEligible!==false || !w.indicators)return failed();
    draw(w);
  },()=>{if(visible())failed();},(url,init)=>fetch(url,{...init,signal:AbortSignal.any([init.signal,AbortSignal.timeout(15000)])}));
  const timer=setInterval(async()=>{
    if(pending||!visible())return;
    pending=true;
    try{await load({view:'market-intelligence'});}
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
    chosen.series=id;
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
    const current=chosen.series;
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
      const step=indicatorStep(id,w.indicators?.[id]);
      if(step)add(item,'small',step.text,step.tone);
      add(item,'small',[r?.date,r&&originLabel(r)].filter(Boolean).join(' · '));
      if(r?.source)add(item,'small','수신 '+kst(r.received),'index-received');
      if(!w.cutoff&&status.warning)add(item,'small',status.state,'is-stale');
    }
    select(current,selectedDay);
    if(focused)graph.querySelector('svg')?.focus({preventScroll:true});
  }
  draw(w);
  const visible=()=>box.isConnected&&!document.hidden&&!chosen.day&&!graph.querySelector('details[open]');
  const stop=refreshIndicators(visible,next=>{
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

export function renderMarket({watch:w},ui) {
  if(w.decisionEligible!==false) throw Error('mismatch');
  const {add}=ui, root=add(ui.content,'div',null,'market');
  const box=add(root,'section',null,'brief-box');
  const rows=w.macro?.filter(b=>b.scope==='GLOBAL').map(b=>({date:b.market_date,received:b.inserted_at,
    label:b.origin==='reconstructed'?'나중에 복원한 자료 · ':'',items:b.items})).sort((a,b)=>b.date.localeCompare(a.date));
  let board,cutoff;
  if(rows?.length) datedBrief(ui,box,'거시경제 요약',rows,(body,row)=>{
    cutoff=chosen.day?row.received:null;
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
