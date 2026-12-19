import {renderOci} from './oci-view.mjs';
import {accountPanel} from './model.mjs';
import {renderMi} from './mi-view.mjs';
import {candles, groupBars, eventKey, selectionLoader} from './model.mjs';
import {renderPaper} from './oci-view.mjs';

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
  return [record.target_date, record.version?.split(':')[0], record.mode, record.action].map(fmt).join(' · ')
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
function chart(data) {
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

function policyPanel(data, policy = panel('모의 정책 · ' + fmt(data.policy.name))) {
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
    policyPanel(data);
    if (data.account?.state === 'mock') accountPanel(data, {add, panel, button});
    chart(data);
  } else if (!data.oci) {
    add(content,'p','저장된 모의 실행이 없습니다.');
    return;
  }
  const ledger=observer;
  const overview=renderPaper({add,button,panel:firstPanel,journalPanel:panel},data,refresh);
  if (openR3) { openR3=false; [...content.querySelectorAll("button")].find(b=>b.textContent.includes("R3 · 장중 비교"))?.click(); }
  observer={disconnect() { overview?.disconnect(); ledger?.disconnect(); }};
}

function render(data) {
  content.replaceChildren();
  if (data.r3Policy) renderPolicy(data.r3Policy);
  if (data.watch) renderWatch(data);
  if (data.ticker==='005850' && data.watch && !data.selected) return;
  if (data.view === 'live-status') accountPanel(data, {add, panel, button});
  if (data.oci) renderOci({add, panel}, data);
  if (data.view==='paper-policy') return paperView(data);
  if (data.view === 'live-status') {
    if (data.series.length || !data.oci?.market) chart(data);
    return;
  }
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
  if (data.view === 'live-policy' && !data.r3Policy) add(content, 'p', '실전 적용 정책은 미확인입니다. 선택한 모의 실행과 대조합니다. 실주문은 전송하지 않습니다.');
  if (!data.runs.length && (data.oci || data.r3Policy)) return;
  if (!data.runs.length) return add(content, 'p', '저장된 모의 실행이 없습니다.');
  const select = add(content, 'select');
  select.setAttribute('aria-label', '최근 모의 실행 최대 30건');
  for (const run of data.runs) add(select, 'option', fmt(run.name) + ' · ' + fmt(run.created)).value = run.id;
  select.value = data.selected;
  select.onchange = () => refresh(select.value);
  if (data.account?.state === 'mock') accountPanel(data, {add, panel, button});
  if (data.view === 'live-policy') {
    const log = panel('모의 실행 마지막 거래일 · ' + fmt(data.end));
    for (const record of data.decisions) add(log, 'p', describe(record));
    if (!data.orders?.length) add(log, 'p', '표시할 모의 주문이 없습니다.');
    for (const row of data.orders ?? []) add(log, 'p', side(row) + ' · ' + fmt(row.stage) +
      '차 · 지정가 ' + fmt(row.limit) + '원 · 배정 ' + fmt(row.weight) + '% · ' + fmt(row.status));
  }
  const policy = panel('모의 정책 · ' + fmt(data.policy.name));
  policyPanel(data,policy);
}

let selection = {};
const load = selectionLoader(render, reason => {
  if (location.hash === '#/market-intelligence' && reason !== 'auth') {
    selection = {};
    content.textContent = '시황을 읽지 못했습니다. 독립 보관 서비스의 연결과 자료 유형을 확인하십시오.';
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
  const tab = links.find(link => link.hash === location.hash) ?? links[0];
  for (const link of links) link.setAttribute('aria-current', link === tab ? 'page' : 'false');
  $('h1').textContent = tab.textContent;
  content.textContent = '저장 자료를 읽고 있습니다.';
  if (tab.dataset.tabId !== 'market-intelligence' || $('#ticker').value==='005850') selection = {};
  return load({...selection, ticker: $('#ticker').value, view: tab.dataset.tabId, ...(run ? {run} : {})});
}
$('#refresh').onclick = $('#ticker').onchange = () => {
  const {offset, currentOffset, chartOffset, asOf, ...filters} = selection;
  selection = filters;
  return refresh();
};
window.addEventListener('hashchange', () => refresh());
refresh();

function resultCard(box,title,m) {
  const f=(n,s='')=>Number.isFinite(n)?n.toFixed(2)+s:'미확인';
  const row=add(box,'div',null,'watch-result');
  add(row,'strong',title);
  add(row,'b',f(m.net,'%'),m.net<0?'sell':'buy');
  add(row,'span','최대 낙폭 '+f(m.drawdown,'%')+' · 청산 '+(m.count??'—')+'건 · 승률 '+f(m.winRate,'%'));
  add(row,'span','평균 수익 '+f(m.avgWin,'%')+' · 평균 손실 '+f(m.avgLoss,'%')+' · 손익비 '+f(m.payoff));
}
function renderPolicy(p) {
  const card=panel('R3 · 장중 패턴 정책');
  add(card,'strong','기본 표시 · 모의 비교 전용');
  add(card,'p','자동 모의 판단은 Point B입니다. 실계좌 주문은 전송하지 않습니다.');
  add(card,'h3','진입과 청산');
  add(card,'p','AVOID 또는 HIGH는 매수를 차단합니다. WAIT도 조건부 지정가가 가능합니다. 기준 하락률 10%에 장전 배수를 적용하고 0.625% 간격으로 15·15·15·15·20·20%를 배정합니다.');
  add(card,'p','매시간 1분·5분 패턴을 확인합니다. 5% 이상 하락 시 3건 이상인 시간축의 15분 후 상승 비율 평균이 60% 이상이면 적극 매수로 변경합니다. 표본 부족 시 미체결 매수를 취소하며 시세가 없으면 변경하지 않습니다.');
  add(card,'p','평단 대비 7·9·11% 분할 익절 · 6차 매수 후 5% 손절 · 3거래일째 시간 청산');
  resultCard(card,'기존 탐색 표본 · '+p.from+' ~ '+p.to,p);
  add(card,'p','독립 추적 · '+(p.latest?.status??'미확인')+' · '+(p.latest?.date??'날짜 미확인'));
  const link=add(card,'a','모의투자에서 R3 체결 일지 보기 →');
  link.href='#/paper-policy';
  link.onclick=()=>{openR3=true;};
}
let openR3=false;
function renderWatch({watch:w,view,ticker}) {
  if(w.corrected && view==='live-policy') {
    const box=panel('호가 단위·장 종료 시각 보정 비교');
    add(box,'p','같은 과거 표본으로 다시 계산했습니다. 기존 R3 원장과 구분합니다.');
    resultCard(box,'고정 Point B',w.corrected.fixed);
    resultCard(box,'R3',w.corrected.candidate);
  }
  if(view==='live-status'||ticker==='005850' && !['market-intelligence','paper-policy'].includes(view)){
    const box=panel('로컬 시세 · '+ticker);
    const p=w.prices;
    add(box,'strong',p?.status??'수집 상태 미확인');
    if(p){
      add(box,'p','확인 시각 '+fmt(p.asOf)+' · 일봉 '+fmt(p.daily.count)+'개 / '+fmt(p.daily.through)+' · 121일 평균 '+fmt(p.daily.sma121));
      if(p.calendarWarning) add(box,'p','거래일 달력 갱신 필요 · '+p.calendarThrough+'까지');
      add(box,'p','KIS 일봉 '+fmt(p.daily.close)+'원 · 정규장 마감 체결 '+fmt(p.daily.regularClose)+'원');
      add(box,'p',p.daily.closeVerified?'정규장 종가 대조 완료':'정규장 종가 일치 미확인 · KIS 일봉 기준');
      add(box,'p','분봉 '+fmt(p.minute.count)+'개 / '+fmt(p.minute.through)+' · 공백 '+(p.minute.gaps??'미확인'));
      for(const [k,x] of Object.entries(p.patterns)) add(box,'span',k+' '+fmt(x.status)+' · '+(x.matches??'—')+'건　');
    }
  }
  if(view==='market-intelligence' && ticker==='005850'){
    const box=panel('에스엘 · 기업 및 산업');
    const c=w.company;
    add(box,'strong',c?[c.date,c.phase,c.status].join(' · '):'확인된 기업자료가 없습니다.');
    for(const x of c?.sections??[]){
      add(box,'h3',({company:'기업·실적',markets:'시장·고객',sector:'사업·공급망',policy:'정책·위험'})[x.id]??x.id);
      add(box,'p',x.summary);
      for(const source of x.sources) {
        const a=add(box,'a',(source.title||'근거 자료')+' ↗　');
        a.href=source.url; a.rel='noopener noreferrer'; a.target='_blank';
      }
    }
  }
  if(ticker==='005850' && view!=='market-intelligence'){
    const box=panel('에스엘 · Point B와 R3');
    const s=w.simulation;
    add(box,'p','가격·거래량으로 재구성한 모의 연구입니다. 당일 자동 매매에는 사용하지 않습니다.');
    if(!s) return add(box,'p','확인된 모의 결과가 없습니다.');
    add(box,'strong',s.status+' · 장전 판단 '+s.completed+' / '+s.expected+'회');
    add(box,'p',s.from+' ~ '+s.to+' · 수집 '+fmt(s.coverage.sessions)+'일 · 분봉 공백 '+(s.coverage.missingMinutes??'미확인')+'개');
    if(s.coverageStatus!=='COMPLETE') add(box,'p','빈 분봉의 원인은 미확인입니다. 체결 결과는 관측된 분봉만 재생한 참고치입니다.');
    for(const [k,label] of [['normal','기본 비용'],['stress','비용 상승']]){
      if(!s[k]) continue;
      resultCard(box,label+' · 고정 Point B',s[k].fixed);
      resultCard(box,label+' · R3',s[k].candidate);
    }
  }
}
