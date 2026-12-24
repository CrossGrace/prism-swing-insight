import {selectionLoader, paperDay, preferredPaperRuns, paperRuns, fillTotals, candles, patternNames, journalGroups, chartFrames, chartWindow,
  holdReturn, holdText, policyNotice, isArchived, R5_MODELS} from './model.mjs';
import {averages,averageColors,sma} from './indicators.mjs';
import {SECTIONS} from '../policy-lab/market-intelligence-config.mjs';

const actions = {ALLOW:'매수 허용', WAIT:'보류', AVOID:'회피'};
const risks = {LOW:'낮음', MEDIUM:'보통', HIGH:'높음'};
const labels = {CLOSED:'휴장', RUNNING:'진행 중', COLLECTED:'수집 완료', VERIFIED:'검증 완료',
  PARTIAL:'요약 일부 확인', PRICE_ONLY:'가격·거래량 판단 예정', PAPER_READY:'호가 저장', ALREADY_SAVED:'저장됨', FAILED:'실패', OVERDUE:'시한 경과',
  MISSING:'미실행', PENDING:'실행 전'};
const sections = {...SECTIONS, overnight:'해외 시장', events:'주요 일정', domestic:'국내 시장'};
const pct = n => Number.isFinite(n) ? n.toFixed(2) + '%' : '—';
const won = n => Number.isFinite(n) ? n.toLocaleString('ko-KR') + '원' : '—';
const kst = (t,seconds=false) => new Date(Date.parse(t) + 32400000).toISOString().slice(0,seconds?19:16).replace('T',' ');
const lookup = (map, key) => Object.hasOwn(map,key) ? map[key] : '미확인';

// The same underlying values are available in text for keyboard and mobile readers.
function trend(add, card, rows, keys, caption) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 720 136');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', caption);
  const values = rows.flatMap(r => keys.map(k => r[k]));
  const lo = Math.min(...values), span = Math.max(...values) - lo || 1;
  function line(points, color, width) {
    const path = document.createElementNS(ns, 'polyline');
    for (const [k,v] of Object.entries({points, stroke:color, 'stroke-width':width, fill:'none',
      'stroke-linejoin':'round', 'vector-effect':'non-scaling-stroke'})) path.setAttribute(k,v);
    svg.append(path);
  }
  for (const y of [8,48,88,128]) line('0,' + y + ' 720,' + y, '#dae5df', 1);
  keys.forEach((key, i) => line(rows.map((r, n) =>
    (n * 720 / Math.max(1,rows.length - 1)) + ',' + (128 - (r[key] - lo) * 120 / span)).join(' '),
    i ? '#4168ad' : '#107454', 2));
  card.append(svg);
  const axis = add(card, 'div', null, 'oci-axis');
  for (const row of [rows[0],rows.at(-1)]) add(axis, 'small', row.date);
}

function schedule({panel, add}, data) {
  const card = panel('오늘의 장전 모의 판단' + (data ? ' · ' + data.date : ''));
  if (!data) return add(card,'p','예약 상태를 읽지 못했습니다. 다시 조회해 주십시오.','mi-warning');
  const grid = add(card,'div',null,'oci-grid oci-schedule');
  for (const row of data.rows) {
    const tile = add(grid,'div',null,'oci-tile');
    add(tile,'small',row.time + ' · ' + row.name);
    const state = add(tile,'b',lookup(labels,row.status));
    if (['FAILED','OVERDUE','MISSING','UNKNOWN'].includes(row.status)) state.className = 'oci-alert';
    add(tile,'small','예약 ' + row.enabled + (row.started !== '—' ? ' · ' + row.started + ' → ' + row.ended : ''));
  }
  const p = data.plan;
  if (!p) return add(card,'p','오늘 확인된 모의 호가가 없습니다.');
  add(card,'h3',lookup(actions,p.action) + ' · 위험 ' + lookup(risks,p.risk));
  add(card,'p','매수  ' + (p.buys.map(b => won(b.limit) + ' × ' + b.qty + '주').join(' · ') || '보류'));
  add(card,'p','익절  ' + (p.sells.map(won).join(' · ') || '없음') +
    (p.basis === 'IF_FIRST_LIMIT_FILLED' ? ' · 첫 지정가 체결 가정' : ' · 모의 보유 평단 기준'));
  add(card,'p',p.rationale);
  add(card,'p',p.warning,'mi-warning');
}

const supplementLabels={RECONSTRUCTED:'사후 재구성',PRICE_ONLY:'장전 가격·거래량 보완'};

// Keep supplements out of the original scheduled history, including unapplied records.
export function decisionSupplements({panel,add},rows) {
  if(!rows?.length)return;
  const card=panel('보완 판단 · 모의 전용');
  card.className='paper-supplements';
  add(card,'p','당시 정기 장전 판단 원본과 구분해 표시합니다. 실계좌 주문에는 사용하지 않습니다.');
  for(const row of rows){
    const line=add(card,'div',null,'paper-supplement');
    const applied=row.applied===true?'모의 원장 반영':row.applied===false?'모의 원장 미반영':'반영 여부 미확인';
    add(line,'h3','판단 기준일 '+row.date+' · '+lookup(supplementLabels,row.kind));
    add(line,'strong',applied+' · '+lookup(actions,row.action)+' · 위험 '+lookup(risks,row.risk));
    const completed=Number.isFinite(Date.parse(row.completed))?kst(row.completed,true)+' KST':'시각 미확인';
    add(line,'p','실제 생성 '+completed+' · '+(row.modelLabel||'모델 미확인'));
    add(line,'small','직전 거래일 '+row.through+'까지의 가격과 거래량만 사용');
    add(line,'p','가격은 직전 연속매매 마지막 가격을 100으로, 거래량은 20거래일 중앙값을 1로 놓은 상대값입니다.');
    if(row.rationale)add(line,'p',row.rationale);
    if(row.warning)add(line,'p',row.warning,'mi-warning');
  }
  return card;
}

export function decisionHistory({panel,add}, history) {
  const card=panel('장전 모의 판단 기록');
  if (!history?.length) return add(card,'p','저장된 정기 판단 기록이 없습니다.');
  for (const row of history) {
    const line=add(card,'div',null,'oci-detail');
    const result=row.action ? lookup(actions,row.action)+' · 위험 '+lookup(risks,row.risk) :
      row.reason==='VERIFY_FAILED' ? '자료 검증 실패 · 판단 미실행' : lookup(labels,row.status);
    add(line,'h3',row.date+' · '+result);
    if(row.action) {
      add(line,'small',kst(row.completed)+' KST 완료 · '+(row.modelLabel||'모델 미확인'));
      if (row.inputs) {
        const {mode,today,prior,history}=row.inputs;
        const source=mode==='PRICE_ONLY' ? '가격·거래량만 사용' :
          mode==='PRICE_INDEX' ? '가격·거래량과 지수 종가' :
          (row.inputs.indexClose?'지수 종가 · ':'')+`당일 요약 ${today}개 · 직전 거래일 요약 ${prior}개`;
        add(line,'p',`${source} · 이전 판단 ${history}건 참고`);
      }
      add(line,'p',row.rationale);
      add(line,'p',row.warning,'mi-warning');
    }
  }
}

function picker(add, box, label, values, draw) {
  const controls = add(box,'div',null,'controls');
  const select = add(add(controls,'label',label + ' '),'select');
  for (const [key,name] of values) add(select,'option',name).value = key;
  const output = add(box,'div');
  select.onchange = () => { output.replaceChildren(); draw(output,select.value); };
  select.onchange();
}

function sessionViewer(add, card, study) {
  const details = add(card,'details',null,'oci-detail');
  add(details,'summary','실험에 사용한 분봉 · 날짜별 시세');
  let initialized = false;
  details.ontoggle = () => {
    if (!details.open || initialized) return;
    initialized = true;
    const dates = [study.from,...study.days.map(row => row.date)].reverse();
    let selected;
    const fail = () => { selected.box.textContent = '해당일 실험 분봉을 확인할 수 없습니다.'; };
    const load = selectionLoader(data => {
      if (data.date !== selected.date || !data.bars?.length) return fail();
      const box = selected.box;
      box.replaceChildren();
      const time = v => v.slice(0,2) + ':' + v.slice(2,4);
      const rows = data.bars.map((bar) => ({date:time(bar[0]),close:bar[4]}));
      add(box,'p',data.date + ' · ' + rows.length + '개 분봉 · 마지막 가격 ' + won(rows.at(-1).close));
      add(box,'small','연속매매 구간의 분봉 종가입니다. 누락 시각은 채우지 않았으며 종가 동시호가는 제외합니다.');
      trend(add,box,rows,['close'],data.date + ' 실험 분봉 종가');
      const table = add(add(box,'div',null,'oci-bars'),'table');
      const header = add(add(table,'thead'),'tr');
      for (const h of ['시각','시가','고가','저가','종가','거래량']) add(header,'th',h);
      const body = add(table,'tbody');
      for (const [t,...fields] of data.bars) {
        const tr = add(body,'tr');
        add(tr,'th',time(t));
        for (const x of fields) add(tr,'td',x.toLocaleString('ko-KR'));
      }
    },fail);
    picker(add,details,'분봉 날짜',dates.map(d => [d,d]),(box,date) => {
      selected = {box,date};
      box.textContent = '분봉을 읽고 있습니다.';
      load({ticker:'010060',view:'paper-policy',date});
    });
  };
}

function study({panel,add}, data, agent) {
  const card = panel(agent ? '과거 가격 재현 · Agentic 판단과 모의 호가' : '포인트 B · 가격 블라인드 비교');
  if (!data) return add(card,'p','가격 실험 원본을 확인할 수 없습니다.','mi-warning');
  const {days,actions:counts,scenarios,from,to} = data;
  add(card,'p',from + ' ~ ' + to + ' · 기준일 1일과 판단 ' + days.length + '일 · 가격과 거래량만 사용했습니다.');
  add(card,'p','사후 모의 실험입니다. 장전 거시·기업 자료를 사용한 성과와 실계좌 수익은 미검증입니다.','mi-warning');
  if (!agent) {
    picker(add,card,'비교 조건',[['normal','기본 비용'],['stress','비용 강화'],['lastFive','마지막 5거래일 · 새 자본']],(out,key) => {
      const pair = scenarios[key];
      const grid = add(out,'div',null,'oci-grid');
      for (const k of ['base','trial']) {
        const m = pair[k];
        const tile = add(grid,'div',null,'oci-tile ' + k);
        add(tile,'small',k === 'base' ? '고정 포인트 B' : '포인트 B + Agentic');
        add(tile,'b',pct(m.net));
        add(tile,'p','최대 낙폭 ' + pct(m.drawdown) + ' · 청산 ' + m.count + '건');
        add(tile,'p',m.wins + '승 ' + m.losses + '패 · 승률 ' + pct(m.winRate));
        add(tile,'p','평균 이익 ' + pct(m.avgWin) + ' · 평균 손실 ' + pct(m.avgLoss));
        add(tile,'p','손익비 ' + (m.payoff?.toFixed(2) ?? '—') + ' · 최대 이익 제외 ' + pct(m.withoutBestPnlPct));
      }
      add(out,'p','Agentic 결합과 고정 정책의 순수익률 차이는 ' + (pair.trial.net - pair.base.net).toFixed(2) + '%p입니다.');
      if (key === 'normal') {
        trend(add,out,[{date:from,base:0,trial:0},...days],['base','trial'],'누적 수익률 · 초록은 고정, 파랑은 Agentic 결합');
        add(out,'small','누적 수익률 · 초록은 고정 포인트 B, 파랑은 Agentic 결합입니다.');
      }
    });
    sessionViewer(add,card,data);
  }
  add(card,'h3',Object.keys(actions).map(k => actions[k] + ' ' + counts[k] + '일').join('  ·  '));
  picker(add,card,'실험일',days.map((d,i) => [i,d.date + ' · ' + actions[d.action]]).reverse(),(out,index) => {
    const d = days[index];
    add(out,'h3',lookup(actions,d.action) + ' · 위험 ' + lookup(risks,d.risk) + ' · 전일 기준가 ' + won(d.priorClose));
    add(out,'p',d.why);
    add(out,'p',d.warning,'mi-warning');
    const states = {EXPIRED:'만료', FILLED:'체결', CANCELLED_EXIT:'청산 취소'};
    add(out,'p','매수 호가  ' + (d.buy.map(b => won(b.price) + ' (' + b.weight + '% · ' + lookup(states,b.status) + ')').join(' / ') || '없음'));
    add(out,'p','모의 익절가  ' + (d.sells.map(won).join(' · ') || '없음'));
    for (const [name,rows,net] of [['고정',d.baseFills,d.base],['Agentic 결합',d.fills,d.trial]]) {
      add(out,'h4',name + ' · 기본 비용 기준 누적 ' + pct(net));
      add(out,'p',rows.map(f => f.time + ' ' + lookup({buy:'매수',sell:'매도'},f.side) + ' ' + won(f.price) + ' × ' + f.qty + '주').join('\n') || '당일 모의 체결이 없습니다.');
    }
  });
}

export function references({add,panel}, blocks, {macroOnly = false} = {}) {
  const card = panel(macroOnly ? '공통 거시경제 · 최근 30일' : '장전 참고 자료 · 최근 30일');
  if (!blocks) return add(card,'p','참고 자료를 조회하지 못했습니다.','mi-warning');
  if (!blocks.length) return add(card,'p','조회 시각까지 저장된 참고 자료가 없습니다.');
  add(card,'p','자료 기준일과 실제 저장 시각은 다를 수 있습니다. 과거 판단에 사용했다는 의미는 아닙니다.');
  const dates = [...new Set(blocks.map(b => b.market_date))].sort().reverse();
  picker(add,card,'자료 기준일',dates.map(d => [d,d]),(out,value) => {
    for (const scope of macroOnly ? ['GLOBAL'] : ['GLOBAL','KR.010060']) {
      const b = blocks.find(row => row.market_date === value && row.scope === scope);
      const title = scope === 'GLOBAL' ? '거시경제' : 'OCI홀딩스';
      if (!b) { add(out,'p',title + ' 자료가 없습니다.'); continue; }
      const details = add(out,'details',null,'oci-detail');
      details.open = scope === 'GLOBAL';
      add(details,'summary',title + ' · ' + value + ' · ' + b.items.length + '개 항목 · ' +
        (b.origin === 'reconstructed' ? '사후 복원' : '참고용') + ' · 저장 ' + kst(b.inserted_at) + ' KST');
      for (const item of b.items) {
        add(details,'h3',Object.hasOwn(sections,item.section) ? sections[item.section] : item.section);
        add(details,'p',item.text);
      }
    }
  });
}

// Older studies keep every number, but no longer sit between the current results.
export function archiveSection({add,panel}, title, note, open=false) {
  const box=panel(title);
  box.className='past-records';
  const details=add(box,'details');
  details.open=open;
  add(details,'summary',note);
  return {add,panel:name=>{
    const section=add(details,'section');
    add(section,'h2',name);
    return section;
  }};
}

export function renderOci(ui, data) {
  const {panel,add} = ui, o = data.oci;
  if ('market' in o) {
    const m = o.market, bar = m?.prices.at(-1);
    const card = panel('저장 일봉 · OCI홀딩스');
    if (!bar) add(card,'p','일봉 DB를 조회하지 못했습니다.','mi-warning');
    else {
      const quote = add(card,'div',null,'mi-quote');
      add(quote,'strong',won(bar.close));
      add(quote,'span',bar.date + ' 종가 · ' + m.prices.length + '거래일');
      add(card,'p','시가 ' + won(bar.open) + ' · 고가 ' + won(bar.high) + ' · 저가 ' + won(bar.low) +
        ' · 거래량 ' + bar.volume.toLocaleString('ko-KR') + '주');
      trend(add,card,m.prices,['close'],'저장 일봉 종가 추이');
      if (m.status === 'stale') add(card,'p','최신 가격 수신이 지연됐습니다.','mi-warning');
      if (m.status === 'partial') add(card,'p','일부 자료가 누락됐습니다.' + (m.gaps.length ? ' 공백 ' + m.gaps.join(', ') : ''),'mi-warning');
    }
  }
  if ('schedule' in o) schedule(ui,o.schedule);
  if (data.view==='agentic-decision') decisionHistory(ui,o.schedule?.history);
  if ('intraday' in o) showBook(ui,o.intraday);
  const agent=data.view === 'agentic-decision';
  const past=!agent && ('pattern' in o || 'study' in o) ?
    archiveSection(ui,'과거 기록 · 포인트 B 연구','고정 포인트 B, Agentic 결합, 급락 대응 방식 비교를 봅니다. 지금 쓰는 정책이 아닙니다.') : ui;
  if ('pattern' in o) patternComparison(past,o.pattern);
  if ('study' in o) study(past,o.study,agent);
  if ('reference' in o) references(ui,o.reference);
}

const levels=['미확인','회피','매수 중단','보류','소극 매수','매수','강한 매수','적극 매수'];
function patternComparison({panel,add}, data) {
  const card=panel('포인트 B · 급락 대응 7단계');
  if (!data) return add(card,'p','패턴 비교 결과를 확인할 수 없습니다.','mi-warning');
  const names=patternNames;
  const {scenarios,days,split}=data;
  const {base,...rest}=scenarios.normal;
  const passed=Object.keys(rest).filter(k=>rest[k].net>base.net && rest[k].drawdown<=base.drawdown);
  const total=days.flatMap(d=>d.checks);
  add(card,'p',passed.length?'두 조건 충족 · '+passed.map(k=>names[k]).join(', '):
    '비용 후 수익이 늘면서 최대 낙폭이 커지지 않은 방식은 없습니다. 기존 모의 기준을 유지합니다.','mi-warning');
  add(card,'small','가격 재생 · 시간별 '+total.length+'회 중 직전 봉 미확인 '+total.filter(x=>x.drop==null).length+
    '회입니다. 장중 Agentic 판단이나 실계좌 수익은 포함하지 않습니다.');
  picker(add,card,'비교 구간',[['normal','전체'],['stress','비용 강화'],['early',split+' 이전'],['late',split+' 이후 · 자본 초기화']],(out,key)=>{
    const grid=add(out,'div',null,'oci-grid');
    for (const [k,name] of Object.entries(names)) {
      const m=scenarios[key][k];
      const tile=add(grid,'div',null,'oci-tile '+(k==='base'?'base':'trial'));
      add(tile,'small',name);
      add(tile,'b',pct(m.net));
      add(tile,'p','최대 낙폭 '+pct(m.drawdown)+' · 청산 '+m.count+'건');
      add(tile,'p',m.wins+'승 '+m.losses+'패 · 승률 '+pct(m.winRate));
      add(tile,'p','평균 이익 '+pct(m.avgWin)+' · 평균 손실 '+pct(m.avgLoss));
      add(tile,'p','손익비 '+(m.payoff?.toFixed(2)??'—')+' · 최대 이익 제외 '+pct(m.withoutBestPnlPct));
      if (m.activeDays!=null) add(tile,'small','적극 매수 신호 '+m.activeDays+'일 · 변경 호가 체결 '+m.adjustedFills+'건');
    }
  });
  add(card,'h3','개장 후 1시간마다 확인한 신호');
  add(card,'p',levels.slice(1).join(' → '));
  add(card,'small','전일 대비 저점이 5% 이상 내리면 네 방식으로 판단합니다. 적극 매수는 첫 호가 −6%, 간격 0.375%로 좁힙니다. 최대 6회입니다.');
  picker(add,card,'거래일',days.map((d,i)=>[i,d.date+(d.checks.some(x=>x.levels.includes(7))?' · 적극 매수':'')]).reverse(),(out,i)=>{
    for (const x of days[i].checks) {
      const box=add(out,'div',null,'oci-tile');
      add(box,'b',x.at/60+'시 · '+(x.drop==null?'직전 분봉 미확인':'저점 하락폭 '+pct(x.drop)+' · 저점 대비 '+pct(x.recovery)));
      if (x.drop==null) continue;
      add(box,'small','유사 사례 1분봉 '+x.samples[0]+'건 / 5분봉 '+x.samples[1]+'건 · 이후 15분 상승 비율 '+pct(x.score==null?null:100*x.score));
      add(box,'p',Object.values(names).slice(1).map((name,j)=>name+'  '+levels[x.levels[j]]).join(' · '));
    }
  });
}

function showBook({panel,add}, data) {
  const card=panel('장중 모의 호가');
  if (!data?.book) add(card,'p','오늘 확인된 장중 모의 호가가 없습니다.');
  else {
    const b=data.book;
    add(card,'h3',(levels[b.level]??'장전 유지')+' · 수정 '+b.revisions+'회 · 모의 보유 '+b.shares+'주');
    add(card,'small',b.observed?kst(b.observed)+' 시세 조회 기준 · 장전 원본은 보존됩니다.':'장전 수정본입니다.');
    add(card,'p','매수  '+(b.buys.map(o=>won(o.limit)+' × '+o.qty+'주').join(' · ')||'없음'));
    add(card,'p','익절  '+(b.sells.map(won).join(' · ')||'없음'));
  }
  for (const row of data?.rows??[]) add(card,'p',row.hour+'시 · '+lookup({...labels,CHECKED:'패턴 확인',KEPT:'유지',AMENDED:'수정 완료',MISSING:'자료 미확인'},row.status));
}

const signed = n => Number.isFinite(n) ? (n>0?'+':'')+pct(n) : '미확인';
const shares = n => Number.isSafeInteger(n) ? n.toLocaleString('ko-KR')+'주' : '미확인';
const shortTime = t => /^\d{6}$/.test(t) ? t.slice(0,2)+':'+t.slice(2,4) : '시각 미확인';
const direction = {buy:'매수',sell:'매도'};
const colors = {buy:'#ce403c',sell:'#245fc1'};
const amount = f => Number.isFinite(f.amount) ? f.amount :
  Number.isFinite(f.price) && Number.isSafeInteger(f.shares) ? f.price*f.shares : null;
const pointKey = f => f.date+f.time;

let clips=0, showAverages=true;

// Price and return charts share the same date selection. Use numeric SVG coordinates
// at the actual container width so axis labels retain their size on narrow screens.
function plot(box,rows,{curve,minute,weekByDate,focus,fills,selected,onPick,representative,historyThrough,lines}) {
  box.replaceChildren();
  box.onclick=null;
  if (!rows?.length || curve && rows.some((r,i)=>!Number.isFinite(r.net) ||
      !/^\d{4}-\d\d-\d\d$/.test(r.date) || i && r.date<=rows[i-1].date)) {
    box.textContent=curve?'일별 평가 기록 미확인':'저장 시세 미확인';
    return;
  }
  const width=Math.max(230,box.clientWidth), height=representative?176:curve?146:246;
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('height',height);
  svg.setAttribute('aria-label',representative?(curve?'대표 모의 누적 수익률':'대표 모의 시세와 체결가'):curve?'일별 누적 수익률':(minute?'분봉':weekByDate?'주봉':'일봉')+' 가격과 매수·매도 체결가');
  svg.setAttribute('data-bars',rows.length);
  box.append(svg);
  function shape(tag,attrs,value) {
    const el=document.createElementNS(svg.namespaceURI,tag);
    for (const [k,v] of Object.entries(attrs)) el.setAttribute(k,v);
    if (value!=null) el.textContent=value;
    svg.append(el);
    return el;
  }
  const key=r=>minute?r.key:weekByDate?r.week:r.date;
  const positions=new Map(rows.map((r,i)=>[key(r),i]));
  const marks=[];
  for (const f of fills??[]) {
    const i=positions.get(minute?pointKey(f):weekByDate?weekByDate.get(f.date):f.date);
    if (i!=null && Object.hasOwn(colors,f.side) && Number.isFinite(f.price) && f.price>0)
      marks.push({i,f});
  }
  const values=curve ? [0,...rows.map(r=>r.net)] :
    [...rows.flatMap(r=>[r.low,r.high]),...marks.map(m=>m.f.price)];
  let lo=Math.min(...values),hi=Math.max(...values);
  if (lo===hi) { lo-=1; hi+=1; }
  const left=10,right=width-62,top=curve?12:22,bottom=height-(curve?25:38);
  const dx=(right-left)/Math.max(1,rows.length-1);
  const x=i=>rows.length===1?(left+right)/2:left+dx*i;
  const y=v=>top+(hi-v)/(hi-lo)*(bottom-top);
  const n=curve?2:4;
  for(let i=0;i<=n;i++) {
    const v=lo+(hi-lo)*i/n;
    shape('line',{x1:0,x2:right+6,y1:y(v),y2:y(v),stroke:'#e5ece9'});
    shape('text',{x:width-1,y:y(v)+4,'text-anchor':'end'},curve?pct(v):Math.round(v).toLocaleString('ko-KR'));
  }
  const firstForward=historyThrough?rows.findIndex(r=>r.date>historyThrough):-1;
  if(firstForward>0){
    const split=x(firstForward-.5);
    shape('rect',{x:split,y:4,width:right+6-split,height:bottom+6,fill:'#e9edff'});
  }
  const idx=positions.get(focus);
  if (idx!=null) shape('line',{x1:x(idx),x2:x(idx),y1:6,y2:bottom+10,stroke:'#79988a','stroke-dasharray':'3 3'});
  const ticks=Math.min(rows.length,Math.max(2,Math.floor(right/85)));
  for (let j=0;j<ticks;j++) {
    const i=ticks===1?0:Math.round(j*(rows.length-1)/(ticks-1));
    shape('text',{x:x(i),y:height-4,'text-anchor':ticks===1?'middle':j===0?'start':j===ticks-1?'end':'middle'},
      minute?shortTime(rows[i].key.slice(10)):rows[i].date.slice(5).replace('-','/'));
  }
  if (curve) {
    const points=rows.map((r,i)=>x(i)+','+y(r.net)).join(' ');
    shape('polygon',{points:x(0)+','+y(0)+' '+points+' '+x(rows.length-1)+','+y(0),fill:'#e0f3eb'});
    shape('line',{x1:0,x2:right,y1:y(0),y2:y(0),stroke:'#91a69d'});
    shape('polyline',{points,fill:'none',stroke:'#087e59','stroke-width':2.3,'stroke-linejoin':'round'});
    const i=idx??rows.length-1;
    shape('circle',{cx:x(i),cy:y(rows[i].net),r:4.5,fill:'#087e59',stroke:'white'});
  } else {
    if (dx<1) {
      shape('polyline',{points:rows.map((r,i)=>x(i)+','+y(r.close)).join(' '),fill:'none',stroke:'#56746c','stroke-width':1.5});
    } else rows.forEach((r,i)=>{
      const color=r.close>=r.open?'#e48179':'#739ad9',w=Math.min(12,dx*.66);
      shape('line',{x1:x(i),x2:x(i),y1:y(r.low),y2:y(r.high),stroke:color});
      shape('rect',{x:x(i)-w/2,y:y(Math.max(r.open,r.close)),width:w,height:Math.max(1,Math.abs(y(r.close)-y(r.open))),fill:color});
    });
    // Averages may lie outside the visible prices. They are cut at the frame instead of flattening the candles.
    if (lines) {
      const clip='trade-clip-'+(++clips), area=shape('clipPath',{id:clip});
      const frame=document.createElementNS(svg.namespaceURI,'rect');
      for (const [k,v] of Object.entries({x:0,y:top-8,width:right+6,height:bottom-top+16})) frame.setAttribute(k,v);
      area.append(frame);
      lines.forEach((values,k)=>{
        const points=values.flatMap((v,i)=>v==null?[]:[x(i).toFixed(1)+','+y(v).toFixed(1)]);
        if (points.length>1) shape('polyline',{points:points.join(' '),fill:'none',stroke:averageColors[k],'stroke-width':1.6,
          'stroke-linejoin':'round','clip-path':'url(#'+clip+')','data-average':averages[k]});
      });
    }
    // Draw the selected fill last. The tip is at the fill price, even across gaps.
    for (const {i,f} of marks.sort((a,b)=>Number(a.f===selected)-Number(b.f===selected))) {
      const cx=x(i),cy=y(f.price),d=f.side==='buy'?1:-1;
      if (f===selected) shape('circle',{cx,cy,r:8,fill:'none',stroke:'#182f27','stroke-width':1.5});
      const mark=shape('path',{d:'M'+cx+' '+cy+'l-5 '+(10*d)+'h10Z',fill:colors[f.side],stroke:'white',
        'stroke-width':.9,'data-side':f.side});
      const title=document.createElementNS(svg.namespaceURI,'title');
      title.textContent=direction[f.side]+' '+f.date+' '+shortTime(f.time)+' · '+won(f.price)+' × '+shares(f.shares)+' · '+won(amount(f));
      mark.append(title);
      if (selected===f) {
        const label=direction[f.side]+' '+shares(f.shares);
        const w=label.length*8+18;
        const left=Math.max(0,Math.min(cx-w/2,right-w));
        const top=cy<46?cy+14:cy-36;
        shape('rect',{x:left,y:top,width:w,height:21,rx:5,fill:colors[f.side]});
        const text=shape('text',{x:left+w/2,y:top+14,'text-anchor':'middle'},label);
        text.style.fill='white';
      }
    }
  }
  if(firstForward>0){
    const split=x(firstForward-.5);
    shape('line',{x1:split,x2:split,y1:4,y2:bottom+10,stroke:'#5365ad','stroke-width':1.5,
      'stroke-dasharray':'5 3','data-history-through':historyThrough});
  }
  box.onclick=e=>{
    const px=e.clientX-svg.getBoundingClientRect().left,py=e.clientY-svg.getBoundingClientRect().top;
    const distance=({i,f})=>Math.hypot(x(i)-px,y(f.price)+(f.side==='buy'?5:-5)-py);
    const hit=marks.filter(m=>distance(m)<12).sort((a,b)=>distance(a)-distance(b))[0];
    const index=hit?.i??Math.max(0,Math.min(rows.length-1,Math.round((px-left)/dx)));
    onPick(rows[index],hit?.f);
  };
}

// The chart consumes price bars, confirmed fills and a dated return series only.
// Account identity, data loading and order entry stay outside the component.
export function investmentDetail({add,button},box,run,loadMinute,journal) {
  const {prices,fills,curve}=run;
  const totals=fillTotals(fills);
  const header=add(box,'div',null,'trade-heading');
  add(header,'h2',run.name||'이름 미확인');
  add(header,'small',run.source);
  if (run.id==='r4') {
    add(box,'p',run.terms);
    add(box,'small','주문 시 현금과 보유 주식 평가액을 합산합니다. 장전에는 직전 연속매매 마감가, 장중 재주문에는 판단 시점의 가격을 적용합니다. 익절 시 남은 수량을 남은 매도 횟수로 나눠 올림합니다.');
    const x=run.latest;
    const state={PENDING:'시작 대기',PREOPEN:'장전',INTRADAY:'장중',MARKED:'마감',CLOSED:'휴장'};
    const start=x?.startedOn ? x.startedOn+'부터 · ' : '';
    add(box,'p','이전 R4 별도 모의 기록 · '+start+
      (x?kst(x.updated)+' 기준 '+(x.status==='MISSING'?'첫 유효 장전 판단 대기':lookup(state,x.status)):'최근 상태 미확인'));
    if (x?.missingBeforeStart?.length)
      add(box,'small','시작 전 장전 판단 누락 · '+x.missingBeforeStart.join(', '));
    if (x?.buys) {
      add(box,'div','평가금 '+won(Math.round(x.equity))+' · 현금 '+won(Math.round(x.cash))+' · 보유 '+shares(x.shares));
      if (x.status!=='MARKED') {
        add(box,'div','매수 대기 · '+(x.buys.map(b=>won(b.limit)+' × '+shares(b.qty)).join(' / ')||'없음'));
        let left=x.shares;
        const exits=x.sells.map((price,i)=>{
          if (!x.shares) return won(price);
          if (!left) return null;
          const qty=Math.ceil(left/(x.sells.length-i));
          left-=qty;
          return won(price)+' × '+shares(qty);
        }).filter(Boolean);
        add(box,'div',(x.shares?'익절 목표 · ':'첫 매수 가정 익절가 · ')+(exits.join(' / ')||'없음'));
      }
      if (x.missingHours) add(box,'div','시간별 신호 누락 '+x.missingHours+'건');
    }
    add(box,'h3','과거 재생 결과');
  }
  if (run.id==='r3') {
    add(box,'p','첫 매수 10% × 장전 판단 배수 · 기본 간격 0.625% · 적극매수 간격 0.375% · 6차 한도 · 익절 7·9·11%');
    const x=run.latest;
    const status={PENDING:'시작 대기',PREOPEN:'장전',INTRADAY:'장중',MARKED:'마감',CLOSED:'휴장'};
    let line='별도 모의 추적 ('+run.firstDay+'부터) · ';
    line+=x?kst(x.updated)+' 기준 '+lookup(status,x.status):'최근 상태 미확인';
    if (Number.isFinite(x?.candidate) && Number.isFinite(x?.fixed))
      line+=' · 누적 R3 '+signed(x.candidate)+' / 포인트 B '+signed(x.fixed);
    add(box,'small',line);
  }
  const stats=add(box,'div',null,'trade-stats');
  for (const side of ['buy','sell']) {
    const item=add(stats,'div',null,side);
    add(item,'span',direction[side]+' 합계');
    add(item,'b',shares(totals?.[side].shares));
    add(item,'span',won(totals?.[side].amount));
  }
  const summary=add(stats,'div');
  add(summary,'span','수익률');
  add(summary,'b',signed(run.net));
  add(summary,'span',Number.isFinite(run.winRate)?'승률 '+pct(run.winRate):
    Number.isSafeInteger(run.count)?'청산 '+run.count+'건':'청산 미확인');

  if (run.dailyOnly && !run.fills.length) add(box,'small','진입 체결이 없어 수익성을 판단할 수 없습니다.');
  if (run.dailyOnly) add(box,'div','마지막 날 보유 '+shares(run.held)+' · 미청산분은 예상 매도 비용 차감 후 평가했습니다.');
  if (Number.isFinite(run.wins)) add(box,'div',
    '청산 '+run.count+'건 · '+run.wins+'승 '+run.losses+'패 · 평균 이익 '+pct(run.avgWin)+
    ' · 평균 손실 '+pct(run.avgLoss)+' · 손익비 '+(run.payoff?.toFixed(2)??'—'),'trade-result');
  if (Number.isFinite(run.net) && prices.length) {
    const context=add(box,'div',null,'trade-context');
    add(context,'b',holdText(run.net,holdReturn(prices)));
    add(context,'p',policyNotice(run.policy,run.ticker));
  }
  const main=add(box,'div',null,'trade-main');
  const charts=add(main,'div');
  const controls=add(charts,'div',null,'controls trade-controls');
  const {weeks,byDate:weekByDate,levels}=chartFrames(prices);
  const dayLevel=1, minuteLevel=levels.findIndex(l=>l.frame==='key');
  if(run.dailyOnly) levels.splice(minuteLevel);
  const drill=run.dailyOnly?dayLevel:minuteLevel;
  const frames=new Map();
  const intervals=add(controls,'div',null,'trade-intervals');
  for (const [frame,name,index] of [['week','주봉',0],['date','일봉',dayLevel],['key','분봉',minuteLevel]]) {
    if(frame==='key' && run.dailyOnly) continue;
    frames.set(frame,button(intervals,name,()=>setZoom(index)));
  }
  const scale=add(controls,'div',null,'trade-scale');
  const minus=button(scale,'−',()=>changeZoom(-1));
  const plus=button(scale,'+',()=>changeZoom(1));
  minus.setAttribute('aria-label','차트 축소');
  plus.setAttribute('aria-label','차트 확대');
  const reset=button(scale,'전체 기간',()=>setZoom(dayLevel));
  const calendar=add(controls,'div',null,'trade-calendar');
  const earlier=button(calendar,'‹',()=>moveDay(-1));
  earlier.setAttribute('aria-label','이전 거래일');
  const dates=add(calendar,'select');
  const later=button(calendar,'›',()=>moveDay(1));
  later.setAttribute('aria-label','다음 거래일');
  dates.setAttribute('aria-label','거래일 선택');
  const byDate=Map.groupBy(fills??[],f=>f.date);
  for (const r of prices.toReversed()) {
    const count=byDate.get(r.date)?.length;
    add(dates,'option',r.date+(count?' · '+count+'건':'')).value=r.date;
  }
  dates.onchange=()=>choose(dates.value,null,drill);
  dates.disabled=reset.disabled=!prices.length;
  for (const b of frames.values()) b.disabled=!prices.length;
  const quote=add(charts,'div',null,'trade-quote');
  const legend=add(charts,'div',null,'trade-legend');
  add(legend,'span','▲ 매수','buy');
  add(legend,'span','▼ 매도','sell');
  // Moving averages of the stored daily closes, for reference. No trading rule reads them.
  const averageRows=averages.map(n=>sma(prices.map(r=>r.close),n));
  const averageLegend=add(charts,'div',null,'mi-legend');
  const averageKeys=averages.map((n,k)=>{
    const key=add(averageLegend,'span');
    add(key,'i',null,'mi-line-'+k);
    return {key,text:add(key,'span')};
  });
  const averageButton=button(add(charts,'div',null,'controls mi-overlays'),'이동평균',()=>{ showAverages=!showAverages; draw(); });
  const graph=add(charts,'div',null,'trade-plot trade-price');
  graph.tabIndex=0;
  graph.setAttribute('aria-label','가격 차트. +와 −로 확대·축소하고 좌우 화살표로 이동합니다.');
  const tools=add(charts,'div',null,'trade-range');
  const range=add(tools,'b');
  add(tools,'span','휠·두 손가락으로 확대 / 좌우로 끌어 이동');
  const info=add(charts,'div',null,'trade-focus');
  const nav=add(info,'div',null,'controls');
  const prev=button(nav,'‹',()=>step(-1)), next=button(nav,'›',()=>step(1));
  prev.setAttribute('aria-label','이전 체결');
  next.setAttribute('aria-label','다음 체결');
  const readout=add(info,'div');
  const caption=add(charts,'div',null,'trade-heading');
  add(caption,'h3','누적 수익률');
  const value=add(caption,'strong');
  const returns=add(charts,'div',null,'trade-plot');

  const right=add(main,'div',null,'trade-history');
  add(right,'h3','체결 내역'+(fills?' · '+fills.length+'건':''));
  add(right,'small',run.dailyOnly?'일봉 모의 체결 · 금액은 수수료·세금 제외':'한국 시간 · 금액은 수수료·세금 제외');
  const list=add(right,'div',null,'trade-list');
  if (!fills) add(list,'p','체결 원장 미확인');
  else if (!fills.length) add(list,'p','체결이 없습니다.');
  const buttons=new Map();
  for (const f of (fills??[]).toReversed()) {
    const b=button(list,'',()=>{
      choose(f.date,f,drill);
      if (graph.getBoundingClientRect?.().top<0) controls.scrollIntoView({block:'start'});
    });
    add(b,'span',direction[f.side]??'미확인',f.side==='buy'?'buy':f.side==='sell'?'sell':'');
    add(b,'span',(f.date?.slice(5)??'—')+' '+shortTime(f.time));
    add(b,'b',shares(f.shares));
    add(b,'span',won(f.price));
    add(b,'b',won(amount(f)));
    buttons.set(f,b);
  }
  let selected,date,bars,focus,loading,level=dayLevel,ratio=.5;
  let visible=[],all=[],start=0,anchor=0;
  const minute=()=>levels[level].frame==='key';
  function draw() {
    const {frame,size}=levels[level];
    const weekly=frame==='week';
    const rows=minute()?bars:weekly?weeks:prices;
    all=rows??[];
    const key=minute()?focus:weekly?weekByDate.get(date):date;
    anchor=all.findIndex(r=>r[frame]===key);
    const bar=all[anchor];
    ({start,visible}=chartWindow(all,size,Math.max(0,anchor),ratio));
    const dayIndex=prices.findIndex(r=>r.date===date);
    earlier.disabled=dayIndex<=0;
    later.disabled=dayIndex<0 || dayIndex===prices.length-1;
    for (const [name,b] of frames) b.setAttribute('aria-pressed',String(name===frame));
    minus.disabled=!prices.length || level===0;
    plus.disabled=!prices.length || level===levels.length-1 || (minute() && !(bars?.length>5));
    const label=weekly?'주봉':minute()?'분봉':'일봉';
    range.textContent=visible.length?label+' '+visible.length+'개':'';
    const dayCount=fills?(byDate.get(date)?.length??0)+'건 체결':'체결 미확인';
    quote.textContent=date ? date+(minute()&&bar?' '+shortTime(focus.slice(10)):'')+
      (bar?' · '+(weekly?'주간 종가 ':'종가 ')+won(bar.close):'')+' · '+(weekly?'선택일 ':'')+dayCount:'';
    const lines=frame==='date' && showAverages ? averageRows.map(values=>values.slice(start,start+visible.length)) : null;
    averageButton.hidden=frame!=='date';
    averageButton.setAttribute('aria-pressed',String(showAverages));
    averageKeys.forEach(({key,text},k)=>{
      const v=averageRows[k][anchor];
      key.hidden=!lines;
      text.textContent=' '+averages[k]+'일 '+(v==null?'자료 부족':won(Math.round(v)));
    });
    if (rows) plot(graph,visible,{lines,minute:minute(),weekByDate:weekly?weekByDate:null,focus:key,fills,selected,
      onPick:(r,f)=>pickBar(r,f,level,visible.indexOf(r)/Math.max(1,visible.length-1))});
    else { graph.onclick=null; graph.textContent='분봉을 읽고 있습니다.'; }
    const net=curve?.find(r=>r.date===date)?.net;
    value.textContent=date && Number.isFinite(net)?date+'  '+signed(net):'';
    plot(returns,curve,{curve:true,focus:date,onPick:r=>choose(r.date,null,dayLevel)});
    const i=fills?.indexOf(selected)??-1;
    prev.disabled=!fills?.length || (i<0 ? !fills.some(f=>f.date<date) : i===0);
    next.disabled=!fills?.length || (i<0 ? !fills.some(f=>f.date>date) : i===fills.length-1);
    readout.replaceChildren();
    if (selected) {
      const f=selected;
      add(readout,'b',(direction[f.side]??'방향 미확인')+'  '+won(f.price)+' × '+shares(f.shares)+'  =  '+won(amount(f)),
        f.side==='buy'?'buy':f.side==='sell'?'sell':'');
      add(readout,'small',f.date+' '+shortTime(f.time)+' · '+(i+1)+' / '+fills.length+'번째 체결'+
        (minute() && rows && !bar?' · 해당 분봉 미확인':''));
    } else add(readout,'span',!fills?'체결 원장 미확인':'이 시점에 확인된 체결이 없습니다.');
  }
  function step(delta) {
    const f=selected?fills[fills.indexOf(selected)+delta]:
      delta<0?fills.findLast(f=>f.date<date):fills.find(f=>f.date>date);
    if (f) choose(f.date,f,level);
  }
  function choose(day,f,target,key,position=.5) {
    if (date!==day) bars=undefined;
    date=day;
    ratio=position;
    level=target>=minuteLevel && !weekByDate.has(day)?dayLevel:target;
    const group=byDate.get(day);
    buttons.get(selected)?.setAttribute('aria-pressed','false');
    selected=f??(key?group?.find(r=>pointKey(r)===key):group?.at(-1));
    const active=buttons.get(selected);
    if (active) {
      active.setAttribute('aria-pressed','true');
      if (active.offsetTop<list.scrollTop || active.offsetTop+active.offsetHeight>list.scrollTop+list.clientHeight)
        list.scrollTop=active.offsetTop-list.clientHeight/2;
    }
    dates.value=day;
    focus=selected?pointKey(selected):key;
    if (minute() && !bars && loading!==day) {
      if (run.minutes) bars=run.minutes.filter(r=>r.date===day);
      else {
        loading=day;
        loadMinute(day,items=>{
          if (loading!==day) return;
          loading=null;
          if (date!==day) return;
          bars=items;
          focus??=bars.at(-1)?.key;
          draw();
        });
      }
    }
    if (minute()) focus??=bars?.at(-1)?.key;
    draw();
  }
  function pickBar(row,fill,target,position) {
    // A weekly candle starts on the first observed session. A fill inside it
    // always points back to the execution day, not to the start of the week.
    const same=row===all[anchor];
    const day=fill?.date??(same?date:row.date);
    choose(day,fill??(same?selected:null),target,same?focus:minute()?row.key:null,position);
  }
  function moveDay(delta) {
    const day=prices[prices.findIndex(r=>r.date===date)+delta];
    if (day) choose(day.date,null,level);
  }
  function setZoom(target) {
    choose(date,selected,target,focus);
  }
  function changeZoom(delta,position) {
    if (delta<0?minus.disabled:plus.disabled) return;
    let target=level+delta;
    // Short sessions should not require extra steps with identical windows.
    if (minute() && bars?.length) {
      while (target>minuteLevel && levels[target].size>=bars.length) target+=delta;
    }
    if (position==null || delta<0 || !visible.length) return choose(date,selected,target,focus,ratio);
    const row=visible[Math.round(position*(visible.length-1))];
    pickBar(row,null,target,position);
  }
  function moveBars(delta) {
    const index=Math.max(0,Math.min(all.length-1,anchor+delta));
    if (all[index] && index!==anchor) pickBar(all[index],null,level,.5);
  }
  chartGestures(graph,changeZoom,moveBars,()=>({start,count:visible.length,total:all.length,anchor}));
  choose(prices.at(-1)?.date??curve?.at(-1)?.date??fills?.at(-1)?.date,null,dayLevel);
  if (journal) {
    button(header,'상세 매매일지 ↓',()=>journal.scrollIntoView({block:'start'}));
    renderJournal({add,button},journal,run,f=>{
      choose(f.date,f,drill);
      controls.scrollIntoView({block:'start'});
    });
  }
  const observer=new ResizeObserver(draw);
  observer.observe(charts);
  return observer;
}

export function renderPaper(ui,data,refresh,runs=paperRuns(data)) {
  const {add,button,panel}=ui;
  if (!runs.length) return;
  runs=preferredPaperRuns(runs,data);
  const card=panel(data.forward?'과거 모의 비교':'모의투자 결과');
  card.className='trade-board';
  if (data.oci) add(card,'small',runs[0].start+' ~ '+runs[0].end+' · 과거 가격 재생');
  if(data.forward)add(card,'p','아래는 저장된 과거 구간의 정책별 비교입니다. 대표 정책의 전체 기간은 위에서 확인할 수 있습니다.');
  const archived=r=>r.policy!==data.forward?.policy&&isArchived(r.policy);
  const past=runs.filter(archived), current=runs.filter(r=>!archived(r));
  const menu=current.length?add(card,'div',null,'trade-menu'):null;
  let archive;
  if (past.length) {
    const box=add(card,'details',null,'trade-archive');
    // With no current policy the past results are all there is, so they must not look empty.
    box.open=!current.length;
    const title=add(box,'summary');
    const losses=past.filter(r=>r.net<0).length;
    add(title,'b','과거 기록 '+past.length+'개 · 손실 '+losses+'개');
    add(title,'small',past.map(r=>(r.name||'이름 미확인').replace(' | 규칙 기반','')+' '+signed(r.net)).join(' / '));
    add(box,'p','지금 쓰지 않는 정책입니다. 비교와 확인을 위해 결과를 그대로 남깁니다.');
    archive=add(box,'div',null,'trade-menu');
  }
  if (data.ticker==='010060') add(card,'a','운영하지 않는 종목 · LS ELECTRIC 과거 기록 보기 ↗','trade-retired').href='#/paper-policy/010120';
  const detail=add(card,'div');
  const journal=ui.journalPanel(data.forward?'과거 비교 · 상세 매매일지':'상세 매매일지');
  let observer;
  const entries=new Map();
  function select(run) {
    if (data.selected && run.id!==data.selected) return refresh(run.id);
    observer?.disconnect();
    detail.replaceChildren();
    for (const [item,b] of entries) b.setAttribute('aria-pressed',String(item===run));
    let reply,expected;
    const load=selectionLoader(result=>reply(result.date===expected && Array.isArray(result.bars)
      ? candles([[expected,result.bars]]) : []),()=>reply([]));
    observer=investmentDetail(ui,detail,{...run,ticker:data.ticker},(date,done)=>{
      expected=date;
      reply=done;
      load({view:'paper-policy',ticker:data.ticker,date});
    },journal);
  }
  for (const run of runs) {
    const b=button(archived(run)?archive:menu,'',()=>select(run));
    if (run.created) b.title=run.created;
    entries.set(run,b);
    add(b,'b',run.name||'이름 미확인');
    add(b,'strong',signed(run.net),run.net<0?'sell':run.net>0?'buy':'');
    add(b,'small',Number.isFinite(run.drawdown)?'최대 낙폭 '+pct(run.drawdown):
      (run.start??'—')+' ~ '+(run.end??'—'));
    add(b,'small',Number.isSafeInteger(run.count)?'청산 '+run.count+'건':'청산 미확인');
  }
  select(runs.find(r=>r.id===data.selected)??current[0]??runs[0]);
  return {disconnect:()=>observer?.disconnect()};
}

const reasons={STOP_GAP:'시가 하락 손절',TAKE_GAP_CAPPED:'시가 상승 목표가',STOP_FIRST_OR_COLLISION:'손절 우선',TAKE:'목표가 도달',TARGET:'목표가 도달',STOP:'손절',TIME:'보유 기한 종료',TIME_EXIT:'보유 기한 종료',
  POLICY_SIGNAL:'매수 신호',PYRAMID_ADD:'추가 매수'};
const profit=n=>Number.isFinite(n)?(n>0?'+':'')+won(n):'미확인';

function renderJournal({add,button},journal,run,open) {
  journal.replaceChildren();
  journal.className='trade-journal';
  const head=add(journal,'div',null,'trade-heading');
  add(head,'h2','상세 매매일지 · '+(run.name||'이름 미확인'));
  if (!run.fills?.length)
    return add(journal,'p',run.fills?'체결이 없습니다.':'체결 원장을 확인할 수 없습니다.');
  const groups=journalGroups(run);
  const select=add(head,'select');
  select.setAttribute('aria-label','매매일지 거래 선택');
  add(select,'option','전체 체결 '+run.fills.length+'건').value='';
  const label=(g,i)=>{
    const start=g.rows[0].date??'날짜 미확인',end=g.rows.at(-1).date;
    return g.dayOnly?start:(groups.length-i)+'번째 거래 · '+start+(end && end!==start?' ~ '+end:'');
  };
  groups.forEach((g,i)=>{ add(select,'option',label(g,i)).value=String(i); });
  add(journal,'p',run.dailyOnly?'일봉 모의 체결입니다. 각 내역을 누르면 해당 거래일로 이동합니다.':
    '최근 거래부터 표시합니다. 체결 시각은 한국 기준이며, 각 내역을 누르면 해당 분봉으로 이동합니다.');
  add(journal,'small','체결 금액은 비용 차감 전입니다. 거래 손익과 수익률은 청산 원장 기준입니다.');
  const body=add(journal,'div');
  function renderGroup(group,index) {
    const {rows,balances,closed,net,pnl,dayOnly}=group;
    const section=add(body,'article');
    const heading=add(section,'div',null,'trade-heading');
    add(heading,'h3',label(group,index));
    if (closed) {
      const result=add(heading,'b','청산 손익 '+profit(pnl)+'  ·  '+signed(net));
      result.className=pnl>0?'buy':pnl<0?'sell':'';
    } else add(heading,'small',dayOnly?'거래 묶음 미확인':balances?'보유 중':'청산 미확인');
    const totals=fillTotals(rows);
    if (totals) {
      const summary=add(section,'div',null,'journal-totals');
      for (const side of ['buy','sell']) {
        const t=totals[side];
        if (t.shares) add(summary,'span',direction[side]+' '+shares(t.shares)+' · 평균 '+
          won(Math.round(t.amount/t.shares))+' · 합계 '+won(t.amount),side);
      }
    }
    const columns=['체결 일시','구분','체결가','수량','체결 금액','체결 후 보유','체결 사유'];
    const labels=add(section,'div',null,'journal-row journal-label');
    for (const col of columns) add(labels,'span',col);
    let buys=0;
    for (const [i,f] of rows.entries()) {
      const row=button(section,'',()=>open(f));
      row.className='journal-row';
      const held=balances?.[i]??f.sharesHeld;
      const isBuy=f.side==='buy';
      let reason=Object.hasOwn(reasons,f.reason)?reasons[f.reason]:f.reason;
      if (isBuy && balances && !run.dailyOnly) reason='분할매수 '+(++buys)+'차';
      const fields=[(f.date??'—')+' '+shortTime(f.time),direction[f.side]??'미확인',
        won(f.price),shares(f.shares),won(amount(f)),shares(held),reason||'미확인'];
      for (const [j,v] of fields.entries()) {
        const field=add(row,'span',v,j===1?(isBuy?'buy':f.side==='sell'?'sell':''):'');
        field.setAttribute('data-label',columns[j]);
      }
      const extra=[];
      if (Number.isFinite(f.fee)) extra.push('수수료 '+won(f.fee));
      if (Number.isFinite(f.tax)) extra.push('세금 '+won(f.tax));
      if (f.side==='sell' && Number.isFinite(f.realizedPnl)) extra.push('체결 손익 '+profit(f.realizedPnl));
      if (extra.length) add(row,'small',extra.join(' · '));
    }
  }
  select.onchange=()=>{
    body.replaceChildren();
    groups.forEach((g,i)=>{ if (!select.value || select.value===String(i)) renderGroup(g,i); });
  };
  select.onchange();
}

// Bind to the stable chart container because zooming replaces the SVG.
function chartGestures(graph,zoom,move,windowState) {
  const width=()=>Math.max(1,graph.clientWidth-72);
  const position=x=>Math.max(0,Math.min(1,(x-graph.getBoundingClientRect().left-10)/width()));
  let wheel=0,lastWheel=0,drag,pinch=0,dragged=false;
  // Resolve the pointer once per gesture. After switching to minutes the same
  // pixel may represent a different time from the selected execution.
  let gestureX;
  function pointZoom(direction,x) {
    const first=gestureX==null || Math.abs(gestureX-x)>12;
    if (first) gestureX=x;
    zoom(direction,first?position(x):undefined);
  }
  graph.onwheel=e=>{
    if (e.ctrlKey || e.metaKey || !e.deltaY) return;
    e.preventDefault();
    if (e.timeStamp-lastWheel>300 || wheel*e.deltaY<0) {
      wheel=0;
      gestureX=undefined;
    }
    lastWheel=e.timeStamp;
    wheel+=e.deltaY*(e.deltaMode===1?25:e.deltaMode===2?100:1);
    if (Math.abs(wheel)>=65) {
      pointZoom(-Math.sign(wheel),e.clientX);
      wheel=0;
    }
  };
  graph.onkeydown=e=>{
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (['+','=','-'].includes(e.key)) zoom(e.key==='-'?-1:1);
    else if (e.key==='ArrowLeft' || e.key==='ArrowRight') move(e.key==='ArrowLeft'?-1:1);
    else return;
    e.preventDefault();
  };
  const distance=([a,b])=>Math.hypot(b.clientX-a.clientX,b.clientY-a.clientY);
  graph.ontouchstart=e=>{
    if (e.touches.length!==2) { pinch=0; return; }
    e.preventDefault();
    drag=null;
    gestureX=undefined;
    pinch=distance(e.touches);
  };
  graph.ontouchmove=e=>{
    if (!pinch || e.touches.length!==2) return;
    e.preventDefault();
    const span=distance(e.touches);
    if (span>pinch*1.28 || span<pinch/1.28) {
      pointZoom(span>pinch?1:-1,(e.touches[0].clientX+e.touches[1].clientX)/2);
      pinch=span;
    }
  };
  graph.ontouchend=graph.ontouchcancel=()=>{ pinch=0; };
  graph.onpointerdown=e=>{
    dragged=false;
    const {count,total,start}=windowState();
    if (e.isPrimary && e.button===0 && count<total && count>1)
      drag={id:e.pointerId,x:e.clientX,start,count,total};
  };
  graph.onpointermove=e=>{
    if (drag?.id!==e.pointerId || pinch) return;
    const dx=drag.x-e.clientX;
    if (!drag.active && Math.abs(dx)<6) return;
    if (!drag.active) {
      graph.setPointerCapture(e.pointerId);
      drag.active=dragged=true;
    }
    const offset=Math.round(dx*(drag.count-1)/width());
    const start=Math.max(0,Math.min(drag.total-drag.count,drag.start+offset));
    const current=windowState();
    if (start!==current.start) move(start+Math.round((drag.count-1)/2)-current.anchor);
  };
  graph.onpointerup=graph.onpointercancel=()=>{ drag=null; };
  graph.onlostpointercapture=e=>{ if (e.target===graph) drag=null; };
  graph.addEventListener?.('click',e=>{
    if (dragged) { e.stopImmediatePropagation(); dragged=false; }
  },true);
}

// A new book has too few days for a readable chart. Market prices of the days before its start come from a longer
// book of the same symbol. Results and fills of that book are never taken.
export function pricesBefore(items,book,wanted=40) {
  const own=(book.days??[]).filter(d=>d.lastMinute!=null).length;
  if(own>=20||book.historyThrough)return [];
  const longest=items.map(r=>(r.book?.days??[]).filter(d=>d.date<book.start&&d.status==='MARKED'))
    .reduce((a,b)=>b.length>a.length?b:a,[]);
  return longest.slice(-wanted).map(({date,open,high,low,close})=>({date,open,high,low,close}));
}
// The server validates the continuous ledger. No client-side joins with the results of comparison runs.
export function renderRepresentative({add,button},box,data,selection) {
  const f=data.forward, row=f?.items?.find(r=>r.policy===f.policy);
  const model=data.decisionModel;
  const name=model?.models?.find(m=>m.id===model.model)?.name;
  const policy=f?.policy?.toUpperCase();
  const deciding=policy==='R5'?R5_MODELS:name?name+' '+model.effort.toUpperCase():'모델 미확인';
  const header=add(box,'div',null,'representative-head');
  const title=add(header,'div');
  add(title,'small','대표 모의투자 · '+(data.watch?.name??(data.ticker==='010060'?'OCI홀딩스':data.ticker)));
  add(title,'h2',policy?policy+' | '+deciding:'대표 정책 미확인');
  if(!row) {
    add(box,'p','선택한 정책의 운용 기록을 읽지 못했습니다.','mi-warning');
    return;
  }
  const states={MARKED:'마감 평가',PREOPEN:'장전',INTRADAY:'장중',MISSING:'갱신 보류',UNKNOWN:'갱신 미확인'};
  const pending=row.revision!=null&&row.revision!==f.revision;
  const held=pending||!row.book||['MISSING','UNKNOWN'].includes(row.status);
  const badge=add(header,'div',pending?'선택 후 첫 갱신 대기':lookup(states,row.status),'representative-state');
  badge.dataset.held=String(held);
  const b=row.book, latest=b?.days?.at(-1);
  const attempt=row.automatic?'정기 갱신':row.automatic===false?'수동 갱신':'갱신';
  add(box,'small','마지막 '+attempt+(held?' 시도':'')+' '+(row.at?kst(row.at)+' KST':'시각 미확인')+
    (row.noPlan?' · 장전 판단 누락':'')+(held&&b?' · 마지막 정상 원장을 표시합니다.':''));
  if(!b) {
    add(box,'p','확인된 대표 모의 원장이 없습니다.','mi-warning');
    return;
  }
  const days=b.days??[], prices=days.filter(r=>r.lastMinute!=null), before=pricesBefore(f.items,b);
  const time=m=>Number.isInteger(m)?String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0'):'시각 미확인';
  const rounded=n=>Number.isFinite(n)?won(Math.round(n)):'미확인';
  const fills=b.fills.map(r=>({...r,time:time(r.minute).replace(':','')+'00',shares:r.qty}));
  const ledger={...b,fills};
  const period=add(box,'div',null,'representative-period');
  add(period,'b',b.start+' ~ '+b.date+(days.length?' · '+days.length+'거래일':''));
  const reconstructed=[...new Set([...(b.reconstructedDecisions??[]),
    ...days.filter(d=>d.decisionStatus==='RECONSTRUCTED').map(d=>d.date)])];
  const forwardLabel=reconstructed.length?'이후 모의':'당일 자료 반영';
  const start=b.historyThrough&&days.find(d=>d.date>b.historyThrough);
  if(start){
    add(period,'span','과거 재생 '+b.historyThrough+'까지');
    add(period,'span',forwardLabel+' '+start.date+'부터','representative-split');
    add(box,'small','과거 재생의 현금과 보유 수량을 이어서 평가합니다.');
  }
  if(policy==='R5')add(box,'small','R5 모의투자는 '+b.start+'에 1,000만 원으로 새로 시작했습니다. 실전과 같은 아침 계획과 매도 규칙을 씁니다. R4 모의투자는 비교용으로 계속 갱신합니다.');
  const controls=add(box,'div',null,'representative-date');
  const prev=button(controls,'‹',()=>choose(days[days.indexOf(focus)-1]));
  prev.setAttribute('aria-label','대표 모의 이전 거래일');
  const select=add(controls,'select');
  select.setAttribute('aria-label','대표 모의 평가일');
  for(const day of [...days].reverse())add(select,'option',day.date).value=day.date;
  const next=button(controls,'›',()=>choose(days[days.indexOf(focus)+1]));
  next.setAttribute('aria-label','대표 모의 다음 거래일');
  const reset=button(controls,'최신',()=>choose(latest));
  const phase=add(controls,'b');
  controls.hidden=!days.length;
  const stats=add(box,'div',null,'representative-stats');
  stats.setAttribute('aria-live','polite');
  const modelLine=add(box,'div',null,'representative-model');
  if(reconstructed.length)add(box,'p','사후 평가 포함 · '+reconstructed.join(', ')+
    ' 판단을 나중에 재구성해 모의 실적에 반영했습니다.','mi-warning');
  if(b.missingDecisions?.length)add(box,'div','장전 판단 누락 · '+b.missingDecisions.join(', ')+
    ' · 해당일은 신규 매수 없이 기존 보유분만 관리합니다.','representative-missing');
  if(b.missingBeforeStart?.length)add(box,'p','시작 전 판단 누락 · '+b.missingBeforeStart.join(', '),'mi-warning');
  if(b.invalidDates?.length)add(box,'p','장전 판단 검증 실패로 매수 보류 · '+b.invalidDates.join(', '),'mi-warning');
  if(b.gaps||b.missingHours)add(box,'p','분봉 공백 '+b.gaps+'개 · 시간별 신호 누락 '+b.missingHours+'건','mi-warning');
  const details=add(box,'div',null,'representative-quote');
  const charts=add(box,'div',null,'representative-charts');
  function graph(title) {
    const cell=add(charts,'div');
    add(cell,'h3',title);
    return add(cell,'div',null,'representative-plot');
  }
  const price=graph('연속매매 시세와 체결가'), curve=graph('누적 수익률');
  if(!days.length) {
    charts.replaceChildren();
    add(box,'p','날짜별 시세와 평가 기록을 확인하지 못했습니다.','mi-warning');
  } else {
    const legend=add(box,'div',null,'trade-legend');
    add(legend,'span','▲ 매수','buy');
    add(legend,'span','▼ 매도','sell');
    if(start)add(legend,'span','점선 이후 '+(reconstructed.length?'모의 평가':'당일 자료 반영'),'representative-split');
    if(before.length)add(legend,'span','점선 이후 '+policy+' 모의투자','representative-split');
    add(box,'small',(before.length?'점선 앞은 모의투자를 시작하기 전 시세이며 실적에 넣지 않습니다. ':'')+(days.length===1?'':'그래프에서 날짜를 고르면 그날까지의 누적 실적과 체결 내역을 볼 수 있습니다. ')+
      '시세는 연속매매 마지막 분봉 기준입니다. 정규장 종가와 다를 수 있습니다.');
  }
  const log=add(box,'details');
  const summary=add(log,'summary'), list=add(log,'div',null,'representative-fills');
  add(box,'small','최신 시세 조회 기준 '+kst(b.asOf)+' KST');
  let focus=days.find(d=>d.date===selection.date)??latest, selected;
  function draw(){
    // Keep the whole timeline clickable. Only the cursor, daily metrics and journal follow the selection.
    const options={representative:true,historyThrough:b.historyThrough,focus:focus.date,onPick:choose};
    if(prices.length)plot(price,[...before,...prices],{...options,fills,selected,
      historyThrough:before.at(-1)?.date??b.historyThrough,onPick:(day,fill)=>{if(days.includes(day))choose(day,fill);}});
    else price.textContent='장전입니다. 당일 연속매매 시세를 기다립니다.';
    if(days.length>1)plot(curve,days,{...options,curve:true});
    else curve.textContent='수익률 선은 두 번째 거래일부터 그립니다.';
  }
  function choose(day,fill) {
    focus=day;
    selected=fill;
    selection.date=day===latest?null:day.date;
    const d=paperDay(ledger,day);
    select.value=d.date;
    prev.disabled=day===days[0];
    next.disabled=reset.disabled=day===latest;
    const source=Object.hasOwn(supplementLabels,day?.decisionStatus)?supplementLabels[day.decisionStatus]:
      reconstructed.includes(d.date)?supplementLabels.RECONSTRUCTED:null;
    phase.textContent=(day===latest?'최신':'선택일까지')+' · '+(source??(d.historical?'과거 재생':'당일 자료 반영'));
    stats.replaceChildren();
    const count=d.count==null?'미확인':d.count+'건';
    for(const [label,value,detail] of [
      ['누적 수익률',signed(d.net),'청산 비용 반영'],
      ['평가금',rounded(d.equity),'현금 '+rounded(d.cash)],
      [day?.status==='PREOPEN'?'전일 기준가':'평가 기준가',won(d.mark),day?.lastMinute!=null?time(day.lastMinute)+' 연속매매':'원장 기준'],
      ['누적 체결',count,'보유 '+shares(d.shares)]]){
      const item=add(stats,'div');
      add(item,'span',label);
      add(item,'strong',value);
      add(item,'small',detail);
    }
    const actual=day?.modelLabel?.replace(/ · (\w+)$/,(_,level)=>' '+level.toUpperCase());
    modelLine.replaceChildren();
    const origin=source??(d.missing?'장전 판단':d.historical?'재생 판단':'실제 판단');
    for(const [label,value] of [[d.date+' '+origin,d.missing?'장전 판단 누락':actual??'모델 미확인'],
      ['다음 장전 판단',deciding]]){
      const item=add(modelLine,'div');
      add(item,'span',label);
      add(item,'b',value);
    }
    summary.textContent=d.date+'까지 모의 체결 '+count;
    list.replaceChildren();
    if(d.fills.length!==d.count)add(list,'small','전체 체결 내역을 확인하지 못했습니다.');
    else if(!d.fills.length)add(list,'small','이날까지 체결이 없습니다.');
    for(const r of d.fills){
      const line=add(list,'div');
      add(line,'span',r.date+' '+shortTime(r.time));
      add(line,'b',direction[r.side],r.side);
      add(line,'span',shares(r.qty)+' × '+won(r.price));
      add(line,'b',won(amount(r)));
    }
    list.scrollTop=0;
    if(!day)return;
    const quote=day.lastMinute==null?'장전 · 당일 시세 대기':
      time(day.lastMinute)+' · 시가 '+won(day.open)+' · 고가 '+won(day.high)+' · 저가 '+won(day.low)+' · 평가가 '+won(day.close);
    details.textContent=(day!==latest?day.date+' · ':'')+quote+(fill?' · '+shortTime(fill.time)+' '+direction[fill.side]+' '+shares(fill.qty)+' × '+won(fill.price):'');
    draw();
  }
  select.onchange=()=>choose(days.find(d=>d.date===select.value));
  choose(focus);
  if(!days.length)return;
  const observer=new ResizeObserver(draw);
  observer.observe(charts);
  return observer;
}
