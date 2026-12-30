import {actionNames,checkName,dayText,missingReference,noPlan,planView,policyModelLabel,riskNames,tradingDay} from './model.mjs';

const unknown='미확인';
const signed=n=>Number.isFinite(n)?(n>0?'+':'')+n.toLocaleString('ko-KR',{maximumFractionDigits:2,minimumFractionDigits:2})+'%':unknown;
const kst=t=>Number.isFinite(Date.parse(t))?new Date(Date.parse(t)+32400000).toISOString().slice(11,16):unknown;
const jobs={CLOSED:'휴장',RUNNING:'진행 중',COLLECTED:'수집 완료',VERIFIED:'검증 완료',PARTIAL:'요약 일부 확인',
  PRICE_ONLY:'가격·거래량 판단 예정',PAPER_READY:'저장됨',ALREADY_SAVED:'저장됨',FAILED:'실패',OVERDUE:'시한 경과',MISSING:'미실행',PENDING:'실행 전'};
const failed=['FAILED','OVERDUE','MISSING','UNKNOWN'];

// The six prices and the exit terms. The status page draws the same table with order states.
export function drawPlan(add,box,p) {
  add(box,'h3',p.title);
  if(p.stamp) add(box,'small',p.stamp);
  for(const line of p.notes) add(box,'p',line,p.tone==='warn'?'run-alert':'run-info');
  if(!p.rows.length) return;
  const table=add(box,'table',null,'plan-table'), states=p.rows.some(r=>r.state);
  const head=add(add(table,'thead'),'tr'), shares=p.rows.some(r=>r.shares);
  for(const label of ['매수','가격',...(p.heads??['기준가 대비','비중']),...(states?[shares?'상태 · 수량':'상태']:[])]) add(head,'th',label).setAttribute('scope','col');
  const rows=add(table,'tbody');
  for(const r of p.rows) {
    const row=add(rows,'tr');
    if(r.tone) row.setAttribute('data-tone',r.tone);
    add(row,'th',r.stage+'차').setAttribute('scope','row');
    for(const v of [r.price,r.drop,r.weight,...(states?[r.shares?r.state+' '+r.shares:r.state]:[])]) add(row,'td',v);
  }
  const terms=add(box,'dl',null,'plan-terms');
  for(const [name,value] of p.facts) { add(terms,'dt',name); add(terms,'dd',value); }
}

// AVOID or HIGH at 08:40 blocks new buys of the day. No answer blocks nothing.
const blocks=extra=>extra?.state==='ok' && (extra.action==='AVOID' || extra.risk==='HIGH');
const answered=o=>o?.state==='ok';
const noAnswer=o=>({invalid:'쓸 수 없는 답변',missing:'답변 없음'})[o?.state]??'답변 '+unknown;

// The answers stay side by side at every width, so that a different one stands out. The reasons follow below.
function opinionCards(add,box,opinions) {
  const grid=add(box,'div',null,'opinions'), reasons=add(box,'div',null,'opinion-reasons');
  for(const el of [grid,reasons]) el.style?.setProperty?.('--count',opinions.length);
  for(const o of opinions) {
    const card=add(grid,'div');
    add(card,'small',o.name);
    if(!answered(o)) { add(card,'b',noAnswer(o),'is-missing'); continue; }
    add(card,'b',actionNames[o.action]??unknown).setAttribute('data-action',o.action??'');
    add(card,'span','위험 '+(riskNames[o.risk]??unknown));
    if(o.firstDip!=null) add(card,'span','첫 매수 -'+o.firstDip+'%');
    if(!o.rationale && !o.warning) continue;
    const why=add(reasons,'p');
    if(opinions.length>1) add(why,'b',o.name+' ');
    add(why,'span',o.rationale??'');
    if(o.warning) add(why,'span',' 주의: '+o.warning,'opinion-warning');
  }
}

// One line per day: the answer, the risk, and what the paper book and the price did.
function verdict({plan,extra}) {
  if(plan?.state==='ok') return plan.status==='WAIT'?'매수 보류':blocks(extra)?'새 매수 막음':'매수 허용';
  return answered(extra)?actionNames[extra.action]??unknown:'판단 없음';
}
const riskOf=({plan,extra})=>{
  const said=(plan?.state==='ok'?plan.opinions:[extra]).filter(answered).map(o=>riskNames[o.risk]??unknown);
  return said.length?[...new Set(said)].join('·'):unknown;
};

// What the saved answer had in front of it, from its own record.
export const inputText=i=>i?(i.mode==='PRICE_ONLY'?'가격·거래량만 사용':i.mode==='PRICE_INDEX'?'가격·거래량과 지수 종가':
  (i.indexClose?'지수 종가 · ':'')+'당일 요약 '+i.today+'개 · 직전 거래일 요약 '+i.prior+'개')+' · 이전 판단 '+i.history+'건 참고':'';

function pastDays(add,box,days,results,check) {
  if(!days.length) return add(box,'p','저장된 지난 판단이 없습니다.');
  const list=add(box,'div',null,'day-list');
  const row=day=>{
    const r=results?.[day.date], item=add(list,'details');
    const head=add(item,'summary');
    add(head,'time',day.date.slice(5).replace('-','/'));
    add(head,'b',verdict(day));
    add(head,'span','위험 '+riskOf(day));
    add(head,'span',r?'체결 '+r.fills+'건':'체결 '+unknown);
    add(head,'span',r?signed(r.change):unknown,r?.change>0?'is-up':r?.change<0?'is-down':'');
    if(day.plan?.state==='ok') {
      add(item,'small','아침 '+kst(day.plan.at)+' · AI 3개 의견 평균으로 정한 계획');
      opinionCards(add,item,[...day.plan.opinions,...(answered(day.extra)?[{...day.extra,name:check+' · '+day.extra.name}]:[])]);
    } else if(answered(day.extra)) {
      add(item,'small',day.extra.name+(day.completed?' · '+kst(day.completed)+' 완료':''));
      opinionCards(add,item,[{...day.extra,name:'장전 판단'}]);
    } else add(item,'p',day.reason??'확인된 판단이 없습니다.');
    if(answered(day.extra) && day.inputs) add(item,'small','08:40 자료: '+inputText(day.inputs));
    if(r) add(item,'small','체결 수는 모의 '+r.policy.toUpperCase()+' 기준입니다.');
  };
  days.slice(0,10).forEach(row);
  const early=days.filter(day=>results?.[day.date] && results[day.date].basis!=='regular').map(day=>day.date.slice(5).replace('-','/'));
  add(box,'small','등락은 정규장 종가를 전날 정규장 종가와 비교한 값입니다.'+
    (early.length?' '+early.slice(0,3).join(', ')+(early.length>3?' 등 '+early.length+'일':'')+'은 정규장 종가 기록이 없어 전 거래일 15:19 가격과 비교했습니다.':''));
  if(days.length>10) {
    const more=add(box,'button','이전 '+(days.length-10)+'일 더 보기');
    more.type='button';
    more.onclick=()=>{ more.remove?.(); days.slice(10).forEach(row); };
  }
}

function jobLine(add,box,schedule) {
  if(!schedule) return add(box,'p','장전 작업 상태를 읽지 못했습니다.','mi-warning');
  const bad=schedule.rows.filter(row=>failed.includes(row.status));
  const text=row=>row.time+' '+row.name+' '+(jobs[row.status]??unknown);
  if(bad.length) return add(box,'p',bad.map(text).join(' · '),'run-alert');
  const partial=schedule.rows.find(row=>row.missing);
  if(partial) add(box,'p',partial.time+' '+partial.name+' · '+missingReference(partial.missing),'mi-warning');
  add(box,'small','08:40 확인 준비 · '+schedule.rows.filter(row=>row!==partial).map(text).join(' · '));
}

// A confirmed closed day, with the next morning that decides. A saved answer of today is still shown.
const shutDay=data=>tradingDay({calendar:data.calendar},data.today)===false || data.oci?.schedule?.rows.every(row=>row.status==='CLOSED');
const shutText=(data,time)=>'오늘은 장이 열리지 않습니다. 다음 결정은 '+(data.calendar?.day===data.today && data.calendar.next?dayText(data.calendar.next):'다음 거래일')+' '+time+'입니다.';

function today({add,panel},data,day) {
  const oci=data.ticker==='010060', check=checkName(oci);
  const box=panel('오늘의 결정 · '+data.today.slice(5).replace('-','/'));
  box.className='decision-today';
  if(shutDay(data) && day.plan.state==='missing' && !answered(day.extra))
    return add(box,'p',shutText(data,'08:20'),'run-info');
  const {plan,extra}=day;
  // The page shows the plan itself. Orders and holdings stay on the status and symbol pages.
  const view=planView({today:data.today,status:{state:'missing'},plan:{today:plan,extra,policy:null,blocked:null,...(oci?{}:{paperCheck:true})}},Date.now());
  if(data.paperDecision && data.paperDecision.policy!=='r5')
    add(box,'p','지금 모의 정책은 '+data.paperDecision.policy.toUpperCase()+'입니다. 아래 R5 계획은 참고용이며, 실전 정책은 현황에서 확인하십시오.','run-info');
  if(plan.state==='ok') {
    const line=add(box,'p',null,'decision-line');
    add(line,'b',verdict(day)).setAttribute('data-action',verdict(day)==='매수 허용'?'ALLOW':'AVOID');
    add(line,'span',plan.status==='WAIT'?'세 AI의 의견을 모아 오늘은 새로 사지 않기로 했습니다.':
      blocks(extra)?check+'이 '+(extra.action==='AVOID'?'매수 금지':'고위험')+'라서 오늘은 새로 사지 않습니다.':
      (plan.a1?.policy==='r10'?'차트의 선에서 정한 돈의 '+plan.a1.part+'%로 시작해 그 아래 여섯 자리에 나누어 사는 계획입니다.':plan.a1?'첫 가격에 정한 돈의 절반을 사고, 나머지는 그 아래 정해진 가격에 나누어 사는 계획입니다.':plan.sellAll?'아래 다섯 가격에 나누어 사고, 여섯 번째 가격에 닿으면 모두 파는 계획입니다.':'아래 여섯 가격에 나누어 사는 계획입니다.')+' 실제 주문과 정지 여부는 현황에서 확인하십시오.');
    drawPlan(add,box,{...view,title:plan.a1?.held?plan.a1.name+' 매수':plan.a1?.policy==='r10'?'첫 매수와 그 아래 자리(미리 보기)':plan.a1?'첫 매수와 그 아래 정해진 가격':plan.sellAll?'다섯 번 매수 계획':'여섯 단계 매수 계획',
      notes:plan.a1?.policy==='r10'?[]:plan.a1?['첫 가격만 AI가 정하고, 나머지는 A1 공격형 규칙이 정합니다.']:plan.winnersUntil?['비중은 AI가 아니라 R7 규칙이 정합니다.']:[]});
    add(box,'h3','AI 의견 '+plan.opinions.length+'개');
    opinionCards(add,box,plan.opinions);
    if(view.rule) add(box,'small',view.rule);
  } else {
    add(box,'p',plan.state==='invalid'?'오늘의 계획을 읽을 수 없습니다. 오늘은 새로 사지 않습니다.':
      '오늘의 계획이 아직 없습니다. 거래일에는 08:20부터 08:50 사이에 정합니다. '+noPlan,
      plan.state==='invalid'?'run-alert':'run-info');
    const buys=data.oci?.schedule?.plan?.buys;
    if(buys?.length && data.paperDecision?.policy==='r4')
      add(box,'p','모의 R4 매수 호가 '+buys.map(b=>b.limit.toLocaleString('ko-KR')+'원 × '+b.qty+'주').join(' · '));
  }
  add(box,'h3',check);
  add(box,'p',answered(extra)?(actionNames[extra.action]??unknown)+' · 위험 '+(riskNames[extra.risk]??unknown)+' → '+
    (blocks(extra)?'오늘 새 매수를 막습니다.':'새 매수를 막지 않습니다.'):
    noAnswer(extra)+' · 답이 없으면 새 매수를 막지 않습니다.',blocks(extra)?'run-alert':'');
  if(answered(extra)) {
    const why=add(box,'details');
    add(why,'summary','이유 보기');
    if(extra.rationale) add(why,'p',extra.rationale);
    if(extra.warning) add(why,'p','주의: '+extra.warning);
  }
  add(box,'small',(oci?'웹 검색까지 한':'가격만 본')+' 다른 AI가 매수 금지나 고위험이라고 하면 실전과 모의 모두 그날은 새로 사지 않습니다. 가격 계산에는 넣지 않습니다.');
  if(oci) jobLine(add,box,data.oci?.schedule);
}

const rules={s1:'S1은 매수 보류 의견에도 지정가 매수를 허용합니다. 매수 금지나 고위험이면 막습니다.',
  r4:'R4는 매수 보류 의견에도 지정가 매수를 허용합니다. 매수 금지나 고위험이면 막습니다.'};

// For reference only: no rule and no answer of the AI reads these filings.
const filingKinds={news:'회사 소식',bad:'회사 소식 · 주의할 내용',routine:'일상 공시'};
function recentFilings({add,panel},data) {
  const box=panel('지난 거래일 뒤 회사 공시'), f=data.filings, short=date=>date.slice(5).replace('-','/'), most=10;
  const checked=f && new Date(Date.parse(f.checked)+32400000).toISOString().slice(0,10);
  // A check from before that day says nothing about the days after it.
  if(!f || !f.rows.length && checked<f.since) add(box,'p','회사 공시를 확인하지 못했습니다.','run-info');
  else if(!f.rows.length) add(box,'p',Number(f.since.slice(5,7))+'월 '+Number(f.since.slice(8))+'일부터 '+
    (checked<data.today?'마지막 확인':'지금')+'까지 새 공시가 없습니다.');
  else {
    const list=add(box,'ul',null,'sym-list');
    for(const r of f.rows.slice(0,most)) {
      const item=add(list,'li');
      Object.assign(add(item,'a',r.title),{href:r.link,target:'_blank',rel:'noopener noreferrer'});
      add(item,'small',short(r.date)+' · '+(filingKinds[r.kind]??unknown));
    }
    if(f.rows.length>most) add(box,'small','이 밖에 '+(f.rows.length-most)+'건이 더 있습니다.');
    if(f.rows.some(r=>r.kind==='news' || r.kind==='bad'))
      add(box,'p','과거 시험에서 회사 소식 다음 날의 급락은 소식 없는 급락보다 하루 뒤 0.8%포인트 나빴습니다. 참고만 하며 매수와 매도 규칙은 바뀌지 않습니다.');
  }
  if(f) add(box,'small',(checked<data.today && tradingDay({calendar:data.calendar},data.today)?'오늘 아침 확인 전입니다. ':'')+
    '금융감독원 DART · 마지막 확인 '+short(checked)+' '+kst(f.checked)+' · 임원과 대주주의 지분 보고는 뺐습니다.');
}

// A live stock has the plan of three sessions and one more answer. The other symbols have one answer a day.
export function renderDecision(data,ui) {
  const {add,panel}=ui, paper=data.paperDecision, live=data.ticker==='010060' || data.traded===true;
  // The 08:40 job also records why it did not answer.
  const jobsByDay=new Map((data.oci?.schedule?.history??[]).map(row=>[row.date,row]));
  const single=(paper?.history??[]).map(row=>({date:row.date,completed:row.completed,
    extra:row.action?{state:'ok',name:row.modelLabel??'모델 '+unknown,action:row.action,risk:row.risk,rationale:row.rationale,warning:row.warning}:{state:'missing'},
    reason:row.status==='UNKNOWN'?'판단 기록을 검증하지 못했습니다.':null}));
  const days=live?(data.days??[]).map(row=>{
    const job=jobsByDay.get(row.date);
    return {...row,completed:job?.completed,inputs:job?.inputs,reason:job?.reason==='VERIFY_FAILED'?'자료 검증에 실패해 판단하지 않았습니다.':
      job && failed.includes(job.status)?'장전 판단 '+jobs[job.status]:null};
  }):single;
  // Nothing decides for a stock that left the watchlist. Only its record is shown.
  if(data.left) { pastDays(add,panel('지난 결정'),days,paper?.results,checkName(data.ticker==='010060')); return; }
  const now=days.find(row=>row.date===data.today);
  if(live) today(ui,data,now??{plan:{state:'missing'},extra:{state:'missing'}});
  else {
    // The server has no model setting for a stock without a morning answer. An unreadable setting is no null.
    const never=!paper && data.decisionModel===null, box=panel('오늘의 결정 · '+(data.today??unknown).slice(5).replace('-','/'));
    box.className='decision-today';
    if(answered(now?.extra)) {
      opinionCards(add,box,[{...now.extra,name:now.extra.name+' · '+kst(now.completed)+' 완료'}]);
      if(rules[paper.policy]) add(box,'small',rules[paper.policy]);
    } else add(box,'p',never?'이 종목은 아침 AI 판단을 하지 않습니다.':!paper?'정기 모의 판단을 확인할 수 없습니다.':now?.reason??(shutDay(data)?shutText(data,'아침'):'오늘 저장된 장전 판단이 없습니다.'),'run-info');
    add(box,'small',(never?'':'모의투자에만 쓰는 판단입니다. ')+'이 종목은 실전 주문을 하지 않습니다.');
  }
  if(paper?.scheduled?.noPlan) add(panel('모의투자'),'p','장전 판단이 없어 오늘 모의 매수를 하지 않았습니다.','mi-warning');
  recentFilings(ui,data);
  const past=panel('지난 결정');
  pastDays(add,past,days.filter(row=>row!==now),paper?.results,checkName(data.ticker==='010060'));
  if(data.decisionModel) modelSetting(ui,data.decisionModel,paper?.policy,data.ticker);
}

// The only control on the screen. It changes a preference for later mornings, never an order.
function modelSetting({add,button,panel,refresh},setting,policy,ticker) {
  const box=panel('판단 모델'), fold=add(box,'details',null,'decision-model');
  const heading=add(fold,'summary'), root=add(fold,'div');
  if (!setting.models || setting.ticker!==ticker) {
    heading.textContent='모델 설정을 읽지 못했습니다.';
    fold.open=true;
    return add(root,'p','잠시 후 다시 조회해 주세요.','mi-warning');
  }
  const {models,efforts}=setting;
  // R5 averages three fixed sessions. The choice below belongs to the 08:40 check.
  const updateLabel=()=>{heading.textContent=(policy==='r5'?'08:40 추가 확인 · ':policy?policy.toUpperCase()+' · ':'')+
    policyModelLabel(null,models.find(m=>m.id===setting.model)?.name+' · '+setting.effort);};
  updateLabel();
  const scope=add(root,'p');
  const describeScope=()=>{scope.textContent=(policy==='r5'?'세 의견의 모델은 고정돼 있습니다. 이 설정은 08:40 추가 확인에 쓰며, 그 답이 매수 금지나 고위험이면 실전에서도 그날은 새로 사지 않습니다.':
    '다음 장전 판단부터 적용합니다.')+
    (setting.inherited?' 기본 설정을 사용 중입니다. 같은 값으로도 종목별 저장이 가능합니다.':'');};
  describeScope();
  if (!setting.editable || !['127.0.0.1','localhost','[::1]'].includes(location.hostname)) {
    add(root,'small','모델 변경은 로컬 대시보드에서 가능합니다.');
    return;
  }
  const controls=add(root,'div',null,'model-controls');
  function field(label) {
    const wrap=add(controls,'label',label);
    const field=add(wrap,'select');
    field.setAttribute('aria-label',label);
    return field;
  }
  const model=field('모델'), effort=field('추론 강도');
  for (const m of models) add(model,'option',m.name).value=m.id;
  for (const level of efforts) add(effort,'option',level).value=level;
  model.value=setting.model;
  effort.value=setting.effort;
  const save=button(controls,'변경 저장',submit);
  const status=add(root,'p');
  status.setAttribute('role','status');
  function changed() {
    save.disabled=!setting.inherited && model.value===setting.model && effort.value===setting.effort;
    status.textContent=save.disabled?'':'저장하면 '+ticker+'에만 적용됩니다.';
  }
  model.onchange=()=>{
    effort.value=model.value===setting.model?setting.effort:models.find(m=>m.id===model.value).effort;
    changed();
  };
  effort.onchange=changed;
  changed();
  async function submit() {
    const body={ticker,model:model.value,effort:effort.value,revision:setting.revision};
    save.disabled=model.disabled=effort.disabled=true;
    status.textContent='저장 중입니다.';
    try {
      const response=await fetch('/api/gui/v1/decision-model',{method:'POST',redirect:'error',credentials:'same-origin',
        headers:{'content-type':'application/json','x-prism-policy':'inquiry-only'},body:JSON.stringify(body)});
      const saved=await response.json();
      if (!response.ok || saved.ticker!==ticker || saved.inherited!==false || saved.model!==body.model || saved.effort!==body.effort || saved.revision!==body.revision+1)
        throw Error();
      if(!root.isConnected)return;
      setting=saved;
      describeScope();
      updateLabel();
      model.disabled=effort.disabled=false;
      status.textContent='저장했습니다. 다음 장전 판단부터 적용합니다.';
    } catch {
      heading.textContent='설정 재확인 필요';
      status.textContent='저장 결과를 확인하지 못했습니다. 다시 조회해 주세요.';
      button(status,'다시 조회',()=>refresh());
    }
  }
}
