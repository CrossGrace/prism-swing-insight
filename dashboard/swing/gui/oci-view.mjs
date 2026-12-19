import {selectionLoader} from './model.mjs';
import {SECTIONS} from '../policy-lab/market-intelligence-config.mjs';

const actions = {ALLOW:'매수 허용', WAIT:'보류', AVOID:'회피'};
const risks = {LOW:'낮음', MEDIUM:'보통', HIGH:'높음'};
const labels = {CLOSED:'휴장', RUNNING:'진행 중', COLLECTED:'수집 완료', VERIFIED:'검증 완료',
  PAPER_READY:'호가 저장', ALREADY_SAVED:'저장됨', FAILED:'실패', OVERDUE:'시한 경과',
  MISSING:'미실행', PENDING:'실행 전'};
const sections = {...SECTIONS, overnight:'해외 시장', events:'주요 일정', domestic:'국내 시장'};
const pct = n => Number.isFinite(n) ? n.toFixed(2) + '%' : '—';
const won = n => Number.isFinite(n) ? n.toLocaleString('ko-KR') + '원' : '—';
const kst = t => new Date(Date.parse(t) + 32400000).toISOString().slice(0,16).replace('T',' ');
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
  const card = panel(agent ? 'Luna · 과거 판단과 모의 호가' : '포인트 B · 가격 블라인드 비교');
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
        add(tile,'small',k === 'base' ? '고정 포인트 B' : '포인트 B + Luna');
        add(tile,'b',pct(m.net));
        add(tile,'p','최대 낙폭 ' + pct(m.drawdown) + ' · 청산 ' + m.count + '건');
        add(tile,'p',m.wins + '승 ' + m.losses + '패 · 승률 ' + pct(m.winRate));
        add(tile,'p','평균 이익 ' + pct(m.avgWin) + ' · 평균 손실 ' + pct(m.avgLoss));
        add(tile,'p','손익비 ' + (m.payoff?.toFixed(2) ?? '—') + ' · 최대 이익 제외 ' + pct(m.withoutBestPnlPct));
      }
      add(out,'p','Luna 결합과 고정 정책의 순수익률 차이는 ' + (pair.trial.net - pair.base.net).toFixed(2) + '%p입니다.');
      if (key === 'normal') {
        trend(add,out,[{date:from,base:0,trial:0},...days],['base','trial'],'누적 수익률 · 초록은 고정, 파랑은 Luna 결합');
        add(out,'small','누적 수익률 · 초록은 고정 포인트 B, 파랑은 Luna 결합입니다.');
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
    for (const [name,rows,net] of [['고정',d.baseFills,d.base],['Luna 결합',d.fills,d.trial]]) {
      add(out,'h4',name + ' · 기본 비용 기준 누적 ' + pct(net));
      add(out,'p',rows.map(f => f.time + ' ' + lookup({buy:'매수',sell:'매도'},f.side) + ' ' + won(f.price) + ' × ' + f.qty + '주').join('\n') || '당일 모의 체결이 없습니다.');
    }
  });
}

function references({add,panel}, blocks) {
  const card = panel('장전 참고 자료 · 최근 30일');
  if (!blocks?.length) return add(card,'p','조회 시각까지 저장된 참고 자료를 확인할 수 없습니다.');
  add(card,'p','자료 기준일과 실제 저장 시각은 다를 수 있습니다. 과거 판단에 사용했다는 의미는 아닙니다.');
  const dates = [...new Set(blocks.map(b => b.market_date))].sort().reverse();
  picker(add,card,'자료 기준일',dates.map(d => [d,d]),(out,value) => {
    for (const scope of ['GLOBAL','KR.010060']) {
      const b = blocks.find(row => row.market_date === value && row.scope === scope);
      const title = scope === 'GLOBAL' ? '거시경제' : 'OCI홀딩스';
      if (!b) { add(out,'p',title + ' 자료가 없습니다.'); continue; }
      const details = add(out,'details',null,'oci-detail');
      add(details,'summary',title + ' · ' + b.items.length + '개 항목 · ' +
        (b.origin === 'reconstructed' ? '사후 복원' : '참고용') + ' · 저장 ' + kst(b.inserted_at) + ' KST');
      for (const item of b.items) {
        add(details,'h3',Object.hasOwn(sections,item.section) ? sections[item.section] : item.section);
        add(details,'p',item.text);
      }
    }
  });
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
  if ('intraday' in o) showBook(ui,o.intraday);
  if ('pattern' in o) patternComparison(ui,o.pattern);
  if ('study' in o) study(ui,o.study,data.view === 'agentic-decision');
  if ('reference' in o) references(ui,o.reference);
}

const levels=['미확인','회피','매수 중단','보류','소극 매수','매수','강한 매수','적극 매수'];
function patternComparison({panel,add}, data) {
  const card=panel('포인트 B · 급락 대응 7단계');
  if (!data) return add(card,'p','패턴 비교 결과를 확인할 수 없습니다.','mi-warning');
  const names={base:'고정 포인트 B',drop:'급락 폭',pattern:'유사 패턴',rebound:'반등 확인',flow:'거래량·약세 회피'};
  const {scenarios,days,split}=data;
  const {base,...rest}=scenarios.normal;
  const passed=Object.keys(rest).filter(k=>rest[k].net>base.net && rest[k].drawdown<=base.drawdown);
  const total=days.flatMap(d=>d.checks);
  add(card,'p',passed.length?'두 조건 충족 · '+passed.map(k=>names[k]).join(', '):
    '비용 후 수익이 늘면서 최대 낙폭이 커지지 않은 방식은 없습니다. 기존 모의 기준을 유지합니다.','mi-warning');
  add(card,'small','가격 재생 · 시간별 '+total.length+'회 중 직전 봉 미확인 '+total.filter(x=>x.drop==null).length+
    '회입니다. 장중 Luna 판단이나 실계좌 수익은 포함하지 않습니다.');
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
  const card=panel('Luna · 장중 모의 호가');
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
