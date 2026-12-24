import {renderWatch,renderSelections} from './watch-view.mjs';
import {mountHealth} from './health.mjs';
import {renderOci,archiveSection,decisionSupplements} from './oci-view.mjs';
import {accountPanel,policyModelLabel,isArchived} from './model.mjs';
import {renderMi,renderResearch} from './mi-view.mjs';
import {candles, groupBars, eventKey, selectionLoader} from './model.mjs';
import {renderPaper,renderRepresentative} from './oci-view.mjs';
import {renderSymbol} from './symbol-view.mjs';

const $ = selector => document.querySelector(selector);
const content = $('#content');
const missing = '미확인';
const fmt = value => Number.isFinite(value) ? value.toLocaleString('ko-KR', {maximumFractionDigits: 4}) : value || missing;
const clock = time => /^\d{6}$/.test(time) ? time.slice(0, 2) + ':' + time.slice(2, 4) : missing;
const side = row => row.side === 'sell' ? '매도' : row.side === 'buy' ? '매수' : '방향 미확인';
const kinds = {order: '주문', fill: '체결', exit: '청산', audit: '판단 기록'};
function add(parent, tag, text, className) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (className) el.className = className;
  parent.append(el);
  return el;
}
function panel(title) {
  const el = add(content, 'section');
  add(el, 'h2', title);
  return el;
}
function button(parent, label, click) {
  const el = add(parent, 'button', label);
  el.onclick = click;
  return el;
}
function policyText(p) {
  return '진입 하락률(%) ' + fmt(p.entryDip) + ' · 추가 간격(%) ' + fmt(p.addStepPct ?? p.spacing)
    + '\n분할 비중(%) ' + (p.weights.join(' / ') || missing) + '\n익절 목표(%) ' + (p.targets.join(' / ') || missing);
}
function describe(record) {
  return [record.target_date, record.version?.split(':')[0], record.mode, record.action, record.modelLabel || '모델 미확인'].map(fmt).join(' · ')
    + '\n판단 근거 ' + fmt(record.rationale) + '\n자료 기준 ' + fmt(record.as_of) + ' · 완료 ' + fmt(record.completed_at)
    + (record.adjustment ? '\n조정안 · ' + policyText(record.adjustment) : '');
}
function label(row) {
  if (row.kind === 'exit') return fmt(row.exitDate) + ' ' + clock(row.exit) + ' · 매도 청산 · 평균 ' + fmt(row.sell);
  const when = fmt(row.date) + ' ' + clock(row.time);
  if (row.kind === 'audit') return when + ' · ' + fmt(row.action);
  if (row.kind === 'order') return when + ' · ' + side(row) + ' 주문 · 지정가 ' + fmt(row.limit) + ' · ' + fmt(row.status);
  return when + ' · ' + side(row) + ' 체결 · ' + fmt(row.price) + ' × ' + fmt(row.shares) + '주';
}
function detail(row, decisions) {
  const info = [label(row), '기록 번호 ' + fmt(row.id) + ' · 전략 ' + fmt(row.strategy), '사유 ' + fmt(row.reason)];
  if (row.sideSource) info.push('매수 방향은 원본 분할매수 주문 형식 기준입니다.');
  if (row.kind === 'order') info.push('단계 ' + fmt(row.stage) + ' · 비중(%) ' + fmt(row.weight)
    + ' · 축소율(%) ' + fmt(row.reductionPct) + ' · 체결 시각 ' + clock(row.fillTime)
    + (!row.time ? '\n제출 시각 미확인 · 활성 시각 ' + clock(eventKey(row).slice(10)) : ''));
  if (row.kind === 'fill') info.push('거래 묶음 ' + fmt(row.campaignId) + ' · 체결 후 보유 수량 ' + fmt(row.sharesHeld));
  if (row.kind === 'exit') info.push('거래 전체 수량 ' + fmt(row.shares) + '주');
  info.push(...(row.links.length ? row.links.map(({role, decisionIndex}) =>
    'Agentic ' + role + ' · ' + (decisionIndex == null ? '원본 연결 미검증' : describe(decisions[decisionIndex]))) : ['Agentic 영향 미확인']));
  return info.join('\n');
}

let observer;
function chart(data,panel) {
  const paper = data.view === 'paper-policy';
  const minutes = candles(data.series);
  const byKey = new Map(minutes.map(bar => [bar.key, bar]));
  const last = minutes.at(-1);
  const card = panel(paper ? '저장된 모의 재생' : '저장 시세 · 실시간 연결 없음');
  if (last) {
    add(card, 'strong', last.date + ' ' + clock(last.key.slice(10)) + ' KST · 마지막 종가 ' + fmt(last.close) + '원');
    add(card, 'p', '저장 구간 기준 · 누락 구간과 원본 완전성은 미검증입니다.');
  } else add(card, 'p', '사용할 수 있는 저장 가격이 없습니다.');
  const controls = add(card, 'div', null, 'controls');
  const graph = add(card, 'div');
  const readout = add(card, 'p');
  let frame = 'date', anchor = last, bars = [], start = 0, width = 0, step = 0;
  let selected, ledger, explanation;
  const buttons = new Map();
  const groups = {order: data.orders, fill: data.fills, exit: data.exits, audit: data.audit};
  const rows = Object.values(groups).flatMap(list => list ?? []);
  function select(row) {
    selected = row;
    const point = byKey.get(eventKey(row));
    explanation.textContent = detail(row, data.decisions) + (point ? '' : '\n해당 분봉 연결 미확인');
    if (point) anchor = point;
    draw();
  }
  function draw() {
    if (!last) return;
    graph.replaceChildren();
    width = Math.max(240, graph.clientWidth);
    const size = Math.max(5, Math.floor((width - 76) / 13));
    bars = groupBars(minutes, frame);
    const center = bars.findIndex(b => b[frame] === anchor[frame]);
    start = Math.max(0, Math.min(bars.length - size, center - Math.floor(size / 2)));
    const visible = bars.slice(start, start + size);
    step = (width - 76) / visible.length;
    const x = i => 8 + (i + .5) * step;
    const high = Math.max(...visible.map(b => b.high)), low = Math.min(...visible.map(b => b.low));
    const y = n => 42 + (high === low ? 77 : 154 * (high - n) / (high - low));
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('height', '292');
    svg.setAttribute('aria-label', '저장 가격과 모의 기록 · 봉을 누르면 상세를 표시합니다.');
    graph.append(svg);
    function shape(type, attrs, text) {
      const el = document.createElementNS(svg.namespaceURI, type);
      for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
      if (text != null) el.textContent = text;
      svg.append(el);
      return el;
    }
    for (const n of new Set([high, (high + low) / 2, low])) {
      shape('line', {x1: 0, x2: width - 70, y1: y(n), y2: y(n), stroke: '#e4ebe6'});
      shape('text', {x: width - 66, y: y(n) + 4}, fmt(n));
    }
    const focus = bars[center];
    readout.textContent = (frame === 'week' ? focus.week + ' 주' : focus.date + (frame === 'key' ? ' ' + clock(focus.key.slice(10)) : ''))
      + ' · 시 ' + fmt(focus.open) + ' 고 ' + fmt(focus.high) + ' 저 ' + fmt(focus.low) + ' 종 ' + fmt(focus.close);
    const indices = new Map(visible.map((bar, index) => [bar[frame], index]));
    const markers = new Map();
    for (const row of rows) {
      const bar = byKey.get(eventKey(row));
      if (!bar || row.kind === 'audit') continue;
      const i = indices.get(bar[frame]);
      if (i == null) continue;
      const lane = row.kind === 'order' ? 0 : row.kind === 'exit' ? 3 : row.side === 'sell' ? 2 : row.side === 'buy' ? 1 : 4;
      const key = i + '/' + lane;
      if (!markers.has(key)) markers.set(key, {i, lane, items: []});
      markers.get(key).items.push(row);
    }
    visible.forEach((bar, i) => {
      const color = bar.close >= bar.open ? '#bb4944' : '#3566a4';
      const w = Math.min(14, step * .65);
      if (bar === focus) shape('rect', {x: x(i) - step / 2, width: step, y: 30, height: 175, fill: '#eef4ef'});
      shape('line', {x1: x(i), x2: x(i), y1: y(bar.high), y2: y(bar.low), stroke: color});
      shape('rect', {x: x(i) - w / 2, y: y(Math.max(bar.open, bar.close)), width: w,
        height: Math.max(1, Math.abs(y(bar.close) - y(bar.open))), fill: color});
      shape('rect', {x: x(i) - step / 2, y: 28, width: step, height: 180, fill: 'transparent', 'data-index': i})
        .onclick = () => { anchor = bar; draw(); };
    });
    for (const {i, lane, items} of markers.values()) {
      const cy = [14, 214, 232, 250, 268][lane];
      const target = shape('g', {'data-index': i});
      const circle = shape('circle', {cx: x(i), cy, r: 7, fill: ['#836218','#a73330','#365e9c','#156849','#666'][lane],
        stroke: items.includes(selected) ? 'black' : 'none', 'stroke-width': 2});
      const mark = shape('text', {x: x(i), y: cy + 4, 'text-anchor': 'middle'},
        items.length > 1 ? '+' : ['주', '매', '도', '청', '?'][lane]);
      mark.style.fill = 'white';
      target.append(circle, mark);
      target.onclick = () => {
        const row = items[(items.indexOf(selected) + 1) % items.length];
        showRows(items);
        select(row);
      };
    }
    const tick = bar => frame === 'key' ? clock(bar.key.slice(10)) : bar[frame];
    shape('text', {x: 0, y: 288}, tick(visible[0]));
    shape('text', {x: width - 70, y: 288, 'text-anchor': 'end'}, tick(visible.at(-1)));
    for (const [name, btn] of buttons) btn.setAttribute('aria-pressed', String(frame === name));
    prev.disabled = start === 0;
    next.disabled = start + size >= bars.length;
  }
  function move(direction) {
    const offset = Math.max(0, Math.min(bars.length - 1, bars.findIndex(b => b[frame] === anchor[frame]) +
      direction * Math.max(1, Math.floor((width - 76) / 26))));
    anchor = bars[offset];
    draw();
  }
  const prev = button(controls, '← 이전', () => move(-1));
  for (const [key, name] of [['week','주봉'], ['date','일봉'], ['key','분봉']])
    buttons.set(key, button(controls, name, () => { frame = key; draw(); }));
  const next = button(controls, '다음 →', () => move(1));
  controls.hidden = !last;
  if (last) {
    observer = new ResizeObserver(draw);
    observer.observe(graph);
    draw();
  }
  function showRows(items) {
    ledger.replaceChildren();
    if (!items) return add(ledger, 'p', '상세 원장 미확인');
    if (!items.length) return add(ledger, 'p', '해당 기록이 없습니다.');
    let offset = 0;
    function page() {
      ledger.replaceChildren();
      for (const row of items.slice(offset, offset + 50)) button(ledger, label(row), () => select(row));
      if (offset > 0) button(ledger, '이전 기록', () => { offset = Math.max(0, offset - 50); page(); });
      if (offset + 50 < items.length) button(ledger, '다음 기록', () => { offset += 50; page(); });
      ledger.scrollTop = 0;
    }
    page();
  }
  if (paper) {
    add(card, 'p', '주 주문(시각 누락 시 활성 기준) · 매 매수 체결 · 도 매도 체결 · 청 청산 · ? 방향 미확인 · + 복수 기록');
    const log = panel('주문과 체결 내역');
    if (data.completedCount != null && (!data.fills || !data.exits))
      add(log, 'p', '요약 기준 완료 거래 ' + fmt(data.completedCount) + '건 · 일부 상세 원장 미확인');
    const filters = add(log, 'div', null, 'controls');
    explanation = add(log, 'p', '차트 표시나 아래 기록을 선택하십시오.', 'detail');
    ledger = add(log, 'div', null, 'ledger');
    for (const [kind, items] of Object.entries(groups)) {
      button(filters, kinds[kind] + ' ' + (items?.length ?? missing), () => {
        selected = null;
        explanation.textContent = kinds[kind] + ' 기록을 선택하십시오.';
        showRows(items);
        draw();
      });
    }
    showRows(data.fills ?? data.orders ?? data.exits);
    add(log, 'p', '검증된 Agentic ON 순손익은 확인할 수 없습니다. 원본과 일치하는 판단만 표시합니다.');
    if (data.coverage.expected != null)
      add(log, 'p', '원본 일치 판단 ' + data.decisions.length + '건 · 대상 ' + data.coverage.expected + '일');
    for (const record of data.decisions) add(log, 'p', describe(record));
  }
}

function policyPanel(data, policy) {
  add(policy, 'p', '진입 방식 ' + fmt(data.policy.entryMode) + ' · 손절(%) ' + fmt(data.policy.stop) +
    ' · 기준 ' + fmt(data.policy.stopAnchor) + '\n' + policyText(data.policy));
}

function paperView(data) {
  // Keep the result selector above any account or research panels already mounted.
  const firstPanel=title=>{
    const card=panel(title);
    content.prepend(card);
    return card;
  };
  observer=null;
  if (data.runs.length) {
    // Next to the current study, an older imported run is a past record.
    const ui=data.oci?.study?archiveSection({add,panel},'과거 기록 · 이전에 저장한 모의 실행','이전 방식으로 저장한 실행, 주문, 체결 내역을 봅니다.'):{panel};
    policyPanel(data,ui.panel('모의 정책 · ' + fmt(data.policy.name)));
    if (data.account?.state === 'mock') accountPanel(data, {add, panel:ui.panel, button});
    chart(data,ui.panel);
  } else if (!data.oci) {
    add(content,'p',data.forward?'저장된 과거 비교가 없습니다.':'저장된 모의 실행이 없습니다.');
    return;
  }
  const ledger=observer;
  const overview=renderPaper({add,button,panel:firstPanel,journalPanel:panel},data,refresh);
  observer={disconnect() { overview?.disconnect(); ledger?.disconnect(); }};
}

function nextDecisionLabel(policy,setting,fallback) {
  const name=setting?.models?.find(m=>m.id===setting.model)?.name;
  return policyModelLabel(policy,name && name+' · '+setting.effort,fallback);
}

function paperControls(card,ticker) {
  const box=add(card,'details',null,'paper-settings');
  add(box,'summary','모의 운용 관리');
  const root=add(box,'div');
  box.ontoggle=async()=>{
    root.replaceChildren();
    if(!box.open)return;
    const holder=add(root,'div','불러오는 중입니다.');
    try {
      const r=await fetch('/api/gui/v1/snapshot?'+new URLSearchParams({ticker,view:'paper-policy'}),{cache:'no-store'});
      const data=await r.json();
      if(!r.ok || !data.forward?.editable || data.ticker!==ticker)throw Error();
      if(!holder.isConnected)return;
      holder.replaceChildren();
      forwardPanel(holder,data);
    } catch {holder.textContent='모의 운용 설정을 확인하지 못했습니다.';}
  };
}

function forwardPanel(root,{forward:f,ticker,decisionModel}) {
  const names={s1:'S1 · 삼성전자 반등 확인',r5:'R5 · 아침 AI가 간격 결정',r4:'R4 · 평가금 복리',r3:'R3 · 장중 비교',base:'고정 Point B',trial:'Point B + Agentic',
    pattern:'유사 패턴',drop:'급락 폭',flow:'거래량·약세 회피',rebound:'반등 확인'};
  const labels={PREOPEN:'장전',INTRADAY:'장중',MARKED:'마감',MISSING:'갱신 보류',UNKNOWN:'미확인'};
  const at=s=>new Date(s).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',hour12:false});
  const krw=n=>Math.round(n).toLocaleString('ko-KR')+'원';
  const controls=add(root,'div',null,'forward-actions');
  const select=add(controls,'select');
  select.setAttribute('aria-label','모의 운용 확인 정책');
  const past=f.items.filter(row=>isArchived(row.policy));
  const group=(rows,parent)=>rows.forEach(row=>{
    add(parent,'option',nextDecisionLabel(row.policy,decisionModel,names[row.policy])).value=row.policy;
  });
  group(f.items.filter(row=>!isArchived(row.policy)),select);
  if(past.length) {
    const old=add(select,'optgroup');
    old.label='과거 기록 정책';
    group(past,old);
  }
  select.value=f.policy;
  const detail=add(root,'div'), status=add(root,'p');
  status.setAttribute('role','status');
  const editable=f.editable && ['127.0.0.1','localhost','[::1]'].includes(location.hostname);
  const once=button(controls,'한 번만 갱신',()=>save('update'));
  const pin=button(controls,'자동 운용으로 지정',()=>save('select'));
  function show(){
    const row=f.items.find(x=>x.policy===select.value), b=row.book;
    pin.disabled=row.policy===f.policy;
    detail.replaceChildren();
    const current=row.policy===f.policy;
    const pending=current && row.revision!==f.revision;
    add(detail,'p',(current?'자동':'요청 전용')+' · '+(pending?'선택 후 첫 갱신 대기':labels[row.status])+
      (row.at?' · 마지막 시도 '+at(row.at):'')+(row.noPlan?' · 장전 판단 누락':''));
    if(row.policy==='r5')add(detail,'p','실전 R5와 같은 아침 계획과 매도 규칙을 씁니다. 수량은 모의 원금 1,000만 원 기준입니다.');
    if(row.policy==='s1')add(detail,'p','첫 하락률 7% × 장전 배수 · 매수 간격 0.75% · 분할 익절 3·5·7% · 장중 반등 확인');
    if(!b)return add(detail,'small','확인된 운용 원장이 없습니다.');
    add(detail,'h3','마지막 정상 기록 · '+b.start+' ~ '+b.date);
    add(detail,'small','시세 수신 '+at(b.asOf)+' · 모의 체결 '+b.count+'건');
    add(detail,'p','평가금 '+krw(b.equity)+' · 현금 '+krw(b.cash)+' · 보유 '+b.shares+'주 · 기준가 '+krw(b.mark));
    add(detail,'p','청산 비용 반영 수익률 '+b.net.toFixed(2)+'%');
    if(b.invalidDates?.length)add(detail,'p','장전 의견 검증 실패로 매수 차단 · 최근 '+b.invalidDates.join(', '),'mi-warning');
    if(b.gaps || b.missingHours)add(detail,'p','누적 분봉 공백 '+b.gaps+'개 · 시간별 신호 누락 '+b.missingHours+'건','mi-warning');
    if(b.fills.length){
      const log=add(detail,'details');
      const recent=b.fills.slice(0,40);
      add(log,'summary','최근 모의 체결 '+recent.length+'건');
      for(const x of recent)add(log,'p',x.date+' '+String(Math.floor(x.minute/60)).padStart(2,'0')+':'+
        String(x.minute%60).padStart(2,'0')+' '+side(x)+' '+x.qty+'주 · '+krw(x.price));
    }
  }
  async function save(action){
    if(!editable)return;
    const policy=select.value;
    once.disabled=pin.disabled=select.disabled=true;
    status.textContent='처리 중입니다.';
    try {
      const reply=await fetch('/api/gui/v1/paper-policy',{method:'POST',redirect:'error',credentials:'same-origin',
        headers:{'content-type':'application/json','x-prism-policy':'inquiry-only'},
        body:JSON.stringify({ticker,policy,action,revision:f.revision})});
      if(root.isConnected){
        const r=await fetch('/api/gui/v1/snapshot?'+new URLSearchParams({ticker,view:'paper-policy'}),{cache:'no-store'});
        const latest=await r.json();
        if(!latest.forward || latest.ticker!==ticker)throw Error();
        f=latest.forward;
        if(reply.ok && root.isConnected){
          await refresh();
          const settings=content.querySelector('.paper-settings');
          if(settings && $('#ticker').value===ticker)
            add(settings.parentElement,'p',action==='select'?'자동 운용 정책을 저장했습니다.':'선택한 정책만 갱신했습니다.').setAttribute('role','status');
          return;
        }
        show();
        status.textContent='갱신을 확인하지 못했습니다. 기존 기록을 보존했습니다.';
      }
    } catch {status.textContent='결과를 확인하지 못했습니다. 다시 조회해 주세요.';}
    finally {select.disabled=once.disabled=false;pin.disabled=select.value===f.policy;}
  }
  select.onchange=()=>{status.textContent='';show();};
  show();
}

function decisionModelPanel(setting,policy,ticker) {
  const root=panel('판단 모델');
  root.className='decision-model';
  content.prepend(root);
  if (!setting.models || setting.ticker!==ticker) return add(root,'p','모델 설정을 읽지 못했습니다. 다시 조회해 주세요.','mi-warning');
  const {models,efforts}=setting;
  const current=add(root,'strong');
  const updateLabel=()=>{current.textContent=nextDecisionLabel(policy,{...setting,models});};
  updateLabel();
  const scope=add(root,'small');
  const describeScope=()=>{scope.textContent=(policy==='r5'?'R5의 세 의견은 모델이 고정돼 있습니다. 아래 설정은 매수 보류 확인과 R4 비교에 쓰는 '+ticker+' 08:40 판단에 적용합니다.':
    ticker+' 종목의 다음 장전 판단에 적용합니다.')+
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
      const settings=content.querySelector('.paper-settings');
      if(settings)settings.open=false;
      updateLabel();
      model.disabled=effort.disabled=false;
      status.textContent='저장했습니다. 다음 장전 판단부터 적용합니다.';
    } catch {
      current.textContent='설정 재확인 필요';
      status.textContent='저장 결과를 확인하지 못했습니다. 다시 조회해 주세요.';
      button(status,'다시 조회',()=>refresh());
    }
  }
}

// Refresh only the selected ledger. A read never runs the simulator or changes policy.
function mountRepresentative(data) {
  const historical=observer;
  const card=add(content,'section',null,'representative');
  content.prepend(card);
  const body=add(card,'div');
  const notice=add(card,'small','화면을 보는 동안 1분마다 원장을 다시 확인합니다.');
  notice.setAttribute('role','status');
  const selected={};
  let graphs,active=true,pending=false;
  function draw(next) {
    const focused=body.contains(document.activeElement);
    const expanded=body.querySelector('details[open]');
    graphs?.disconnect();
    body.replaceChildren();
    graphs=renderRepresentative({add,button},body,next,selected);
    const log=body.querySelector('details');
    if(expanded&&log)log.open=true;
    if(focused)body.querySelector(expanded?'summary':'select')?.focus({preventScroll:true});
    data=next;
  }
  draw(data);
  const visible=()=>active&&card.isConnected&&!document.hidden&&ticker.value===data.ticker;
  function failed(){
    if(!visible())return;
    notice.className='mi-warning';
    notice.textContent='최근 조회에 실패했습니다. 이전에 확인한 원장을 유지합니다.';
  }
  const load=selectionLoader(next=>{
    if(!visible())return;
    if(!next.forward)return failed();
    const identity=r=>[r.forward?.policy,r.forward?.revision,r.decisionModel?.model,r.decisionModel?.effort].join('/');
    if(identity(next)!==identity(data))return refresh();
    if(JSON.stringify(next.forward)!==JSON.stringify(data.forward))draw(next);
    notice.className='';
    notice.textContent='화면 확인 '+new Date().toLocaleTimeString('ko-KR',{timeZone:'Asia/Seoul',hour12:false})+' KST · 1분마다 다시 조회합니다.';
  },failed,(url,init)=>fetch(url,{...init,signal:AbortSignal.any([init.signal,AbortSignal.timeout(20000)])}));
  async function poll(){
    if(pending||!visible())return;
    pending=true;
    try{await load({view:'paper-policy',ticker:data.ticker});}
    finally{pending=false;}
  }
  const timer=setInterval(poll,60000);
  document.addEventListener('visibilitychange',poll);
  observer={disconnect(){
    active=false;
    clearInterval(timer);
    document.removeEventListener('visibilitychange',poll);
    load.cancel();
    graphs?.disconnect();
    historical?.disconnect();
  }};
}

function render(data) {
  renderContent(data);
  if(data.view==='paper-policy'&&(data.forward||state&&['010060','005850','005930'].includes(data.ticker)))mountRepresentative(data);
  if(data.paperDecision && data.view==='agentic-decision'){
    const {policy,scheduled,book,supplements}=data.paperDecision;
    const extra=decisionSupplements({add,panel},supplements);
    if(extra)content.prepend(extra);
    const card=panel('정기 모의투자 · '+data.ticker+' · '+policy.toUpperCase());
    card.classList.add('forward-paper');
    content.prepend(card);
    const stage={PREOPEN:'장전',INTRADAY:'장중',MARKED:'마감',MISSING:'갱신 보류'};
    const time=v=>new Date(Date.parse(v)+32400000).toISOString().slice(0,16).replace('T',' ');
    add(card,'strong',scheduled?time(scheduled.at)+' KST · '+stage[scheduled.status]+
      (scheduled.noPlan?' · 장전 판단 누락':''):'정기 실행 결과 미확인');
    add(card,'p','실전 설정과 독립적으로 모의 원장을 관리합니다. 실계좌로 주문을 보내지 않습니다.');
    if(policy==='s1')add(card,'small','S1은 대기 의견에도 지정가 매수를 허용합니다. 회피·고위험·검증 실패 시 매수를 차단합니다. 장중에는 유사 패턴과 반등을 함께 확인합니다.');
    if(policy==='r4')add(card,'small','R4는 대기 의견에도 지정가 매수를 허용합니다. 회피 또는 고위험이면 신규 매수를 막습니다.');
    if(book){
      add(card,'p','마지막 확인 원장 '+book.start+' ~ '+book.date+' · 시세 '+time(book.asOf)+' KST');
      add(card,'p','모의 평가금 '+Math.round(book.equity).toLocaleString('ko-KR')+'원 · 보유 '+book.shares+'주 · 주식 비중 '+
        (book.weight===null?'미확인':book.weight.toFixed(2)+'%'));
    }else add(card,'p','확인된 모의 원장이 없습니다.');
    if(data.decisionModel?.editable && ['127.0.0.1','localhost','[::1]'].includes(location.hostname))
      paperControls(card,data.ticker);
    add(card,'a','대표 모의투자와 과거 비교 보기 ↗').href='#/paper-policy/'+data.ticker;
  }
  if(data.view==='agentic-decision' && data.decisionModel)decisionModelPanel(data.decisionModel,data.paperDecision?.policy,data.ticker);
}

function renderContent(data) {
  content.replaceChildren();
  if (isLive(data.view)) {
    const symbol=location.hash.match(/[/]([0-9]{6})$/)?.[1];
    observer=renderSelections(data,{add,panel,button,refresh,symbol});
    return;
  }
  if (data.watch && data.view==='market-intelligence') {
    observer=renderResearch(data,{add,button,content,ticker:$('#ticker')},renderWatch);
    return;
  }
  if (data.watch) {
    observer=renderWatch(data,{add,panel,button});
    return;
  }
  if (data.oci) renderOci({add, panel}, data);
  if (data.view==='paper-policy') return paperView(data);
  if (data.view === 'market-intelligence') {
    observer = renderMi(data.mi, selection, params => {
      selection = params;
      return refresh();
    }, {add, panel, button});
    return;
  }
  if (data.view === 'agentic-decision') {
    if (data.oci && !data.decisions.length) return;
    add(content, 'p', '최근 판단 최대 30건 · retrospective는 사후 재구성입니다. 적용 여부는 모의 재생에서 확인하십시오.');
    add(content, 'p', '검증된 Agentic ON 순손익과 이익 기여도는 확인할 수 없습니다.');
    if (!data.decisions.length) add(content, 'p', '조회 가능한 판단이 없습니다.');
    for (const item of data.decisions) add(panel(fmt(item.target_date)), 'p', describe(item));
    return;
  }
}

const isLive=view=>view==='live-status' || view==='live-policy';
let selection = {};
const load = selectionLoader(render, reason => {
  if (location.hash === '#/market-intelligence' && reason !== 'auth') {
    selection = {};
    content.textContent = '시황을 읽지 못했습니다. 저장 자료와 연결 상태를 확인하십시오.';
    return;
  }
  content.textContent = reason === 'auth' ? '접근 권한과 로그인을 확인하십시오.' : '자료를 읽지 못했습니다. 저장소 준비 상태를 확인하십시오.';
});
function refresh(run) {
  observer?.disconnect();
  // Fragments are invisible to the HTTP server. Keep the original bookmark verbatim.
  if (/^#(?:dashboard|applied|editor|results|research|intelligence|market-intelligence|agentic-decision|paper-trading)(?:\/|$)/.test(location.hash)) {
    return location.replace('/index.html' + location.hash);
  }
  const links = [...document.querySelectorAll('[data-tab-id]')];
  const tab = links.find(link => '#/'+link.dataset.tabId === location.hash.replace(/\/[0-9]{6}$/, '')) ?? links[0];
  for (const link of links) {
    link.setAttribute('aria-current', link === tab ? 'page' : 'false');
    if (state) link.href='#/'+link.dataset.tabId+(!isLive(link.dataset.tabId) && ticker.selectedOptions[0]?.dataset.watch?'/'+ticker.value:'');
  }
  $('h1').textContent = tab.dataset.tabId==='market-intelligence' ? '거시·기업' : tab.textContent;
  content.textContent = '저장 자료를 읽고 있습니다.';
  const live=isLive(tab.dataset.tabId);
  const controls=$('#symbol-controls');
  if (controls) controls.hidden=live;
  if (live) {
    selection={};
    return load({view:tab.dataset.tabId});
  }
  if (tab.dataset.tabId !== 'market-intelligence' || $('#ticker').selectedOptions?.[0]?.dataset.watch) selection = {};
  return load({...selection, ticker: $('#ticker').value, view: tab.dataset.tabId, ...(run ? {run} : {})});
}
const ticker=$('#ticker'), state=$('#watch-state');
const defaults=state?[...ticker.options].map(o=>({ticker:o.value,label:o.textContent})):[];
// Not operated any more. The saved results open from the past records link, not from the menu.
const retired={'010120':'LS ELECTRIC · 010120 · 과거 기록'};
let generation=0;
function choose() {
  const {offset,currentOffset,chartOffset,asOf,...filters}=selection;
  selection=filters;
  return refresh();
}
async function populate() {
  const version=++generation;
  try {
    const response=await fetch('/api/gui/v1/watchlist',{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error'});
    if(!response.ok) throw Error('watchlist');
    const {items}=await response.json();
    if(version!==generation) return;
    const saved=ticker.value;
    const options=items.filter(row=>/^[0-9]{6}$/.test(row.ticker) && typeof row.name==='string');
    const known=new Map(defaults.map(o=>[o.ticker,o]));
    for(const row of options) {
      if(row.ticker!=='010060') known.set(row.ticker,{...row,label:row.name+' · '+row.ticker,watch:true});
    }
    if(Object.hasOwn(retired,saved) && !known.has(saved)) known.set(saved,{ticker:saved,label:retired[saved]});
    ticker.replaceChildren();
    for(const row of known.values()) {
      const option=add(ticker,'option',row.label);
      option.value=row.ticker;
      if(row.watch) option.dataset.watch='1';
    }
    ticker.value=known.has(saved)?saved:ticker.options[0].value;
    watchReady=true;
    state.textContent='';
  } catch {
    if(version===generation) state.textContent='관심종목 목록을 읽지 못했습니다. 다시 조회하십시오.';
  }
}
let watchReady=false;
function openSymbol(code,mode='price') {
  load.cancel();
  observer?.disconnect();
  $('#symbol-controls').hidden=true;
  $('h1').textContent='종목';
  for(const link of document.querySelectorAll('[data-tab-id]')) link.setAttribute('aria-current',link.dataset.tabId==='symbol'?'page':'false');
  const symbols=[...ticker.options].map(o=>({ticker:o.value,name:o.textContent.split(' · ')[0]})).filter(row=>!Object.hasOwn(retired,row.ticker));
  content.textContent=symbols.some(row=>row.ticker===code)?'':'선택한 종목을 찾을 수 없습니다. 관심종목 등록 상태를 확인하십시오.';
  observer=content.textContent?null:renderSymbol({add,button},content,{ticker:code,mode,symbols,navigate:(next,kind)=>{
    location.hash='#/symbol/'+next+(kind==='price'?'':'/'+kind);
  }});
}
async function navigate() {
  const liveRoute=!location.hash || isLive(location.hash.split('/')[1]);
  if(state && !liveRoute && !watchReady) {
    load.cancel();
    const route=location.hash;
    await populate();
    if(route!==location.hash) return;
  }
  const symbol=location.hash.match(/^#\/symbol(?:\/([0-9]{6})(?:\/(price|paper|live))?)?$/);
  if(symbol) return openSymbol(symbol[1]??'010060',symbol[2]);
  const target=location.hash.match(/^#\/[a-z-]+\/([0-9]{6})$/)?.[1];
  if(target && state && !liveRoute) {
    const listed=[...ticker.options].some(o=>o.value===target);
    if(!listed && Object.hasOwn(retired,target)) add(ticker,'option',retired[target]).value=target;
    else if(!listed) {
      load.cancel();
      ticker.selectedIndex=-1;
      observer?.disconnect();
      content.textContent='선택한 종목을 찾을 수 없습니다. 관심종목 등록 상태를 확인하십시오.';
      return;
    }
    ticker.value=target;
    selection={};
  }
  return refresh();
}
ticker.onchange=()=>{
  if(state) {
    const route=location.hash.replace(/\/[0-9]{6}$/, '') || '#/live-status';
    history.replaceState(null,'',route+(ticker.selectedOptions[0]?.dataset.watch?'/'+ticker.value:''));
  }
  selection={};
  return refresh();
};
$('#refresh').onclick=async()=>{
  if(!state) return choose();
  await populate();
  return /\/[0-9]{6}$/.test(location.hash)?navigate():choose();
};
window.addEventListener('hashchange',navigate);
navigate();
mountHealth(add);
