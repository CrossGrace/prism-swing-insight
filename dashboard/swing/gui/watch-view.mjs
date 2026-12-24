import {renderPaper,decisionHistory} from './oci-view.mjs';
import {plot} from './mi-chart.mjs';
import {policyModelLabel,ruleLabel,ageText,liveView,holdText,policyNotice,isArchived} from './model.mjs';

const value=(n,suffix='')=>Number.isFinite(n)?n.toLocaleString('ko-KR',{maximumFractionDigits:2})+suffix:'미확인';
const won=n=>value(n,'원'), pct=n=>value(n,'%');
const clock=t=>/^\d{6}$/.test(t)?t.slice(0,2)+':'+t.slice(2,4):'미확인';
const received=t=>Number.isFinite(Date.parse(t))
  ? new Date(Date.parse(t)+32400000).toISOString().slice(0,16).replace('T',' ')+' KST':'미확인';
const labels={'1m':'1분','5m':'5분','1d':'일봉','1w':'주봉'};
const signals={matched:'일치',no_match:'일치 없음',stale:'갱신 지연',insufficient:'표본 부족',
  no_data:'자료 없음',constant_query:'가격 변동 없음'};
const decision={ALLOW:'허용',WAIT:'대기',AVOID:'회피',INVALID:'검증 실패'};

export function renderWatch({watch:w,view,ticker,paperDecision,forward,decisionModel},{add,panel,button}) {
  if(w.ticker!==ticker || w.decisionEligible!==false) throw Error('mismatch');
  const title=w.name+' · '+ticker;
  const hero=panel(title);
  hero.className='watch-summary';
  const link=(box,label,tab)=>{
    const a=add(box,'a',label+' ↗');
    a.href='#/'+tab+'/'+ticker;
  };
  function metrics(box,pairs) {
    const grid=add(box,'div',null,'watch-grid');
    for(const [label,amount] of pairs) {
      const cell=add(grid,'div');
      add(cell,'small',label);
      add(cell,'b',amount);
    }
  }
  function table(box,headers,rows) {
    const scroll=add(box,'div',null,'mi-table');
    scroll.setAttribute('tabindex','0');
    const el=add(scroll,'table');
    const head=add(add(el,'thead'),'tr');
    for(const h of headers) add(head,'th',h);
    const body=add(el,'tbody');
    for(const cells of rows) {
      const row=add(body,'tr');
      for(const cell of cells) add(row,'td',cell??'미확인');
    }
  }
  function priceView() {
    const p=w.prices;
    if(!p) { add(hero,'p','종목과 일치하는 시세 자료를 확인할 수 없습니다.','mi-warning'); return; }
    const d=p.daily, m=p.minute;
    add(hero,'small','일봉 기준 '+(d.through??'미확인')+' · 수집 '+received(p.asOf)+' · 조회 전용');
    metrics(hero,[['정규장 마감',won(d.regularClose)],['시간외 '+clock(d.afterMinute),won(d.afterClose)],
      ['KIS 일봉 종가',won(d.close)],['121일 이동평균',won(d.sma121)]]);
    if(p.status==='ERROR') add(hero,'p','최근 수집에 실패했습니다. 이전 저장값입니다.','mi-warning');
    if(!d.closeVerified) add(hero,'p','정규장과 시간외 가격 대조가 끝나지 않았습니다.','mi-warning');
    else if(d.closeStatus==='AFTER_MATCH') add(hero,'p','KIS 일봉은 시간외 가격과 일치합니다. 일봉 차트와 이동평균은 KIS 일봉 기준입니다.');
    add(hero,'p','마지막 연속매매 분봉 · '+(m.through??'미확인')+' '+clock(m.last)+' · '+won(m.lastPrice));
    add(hero,'p','일봉 '+value(d.count,'개')+' · 1분봉 '+value(m.count,'개')+' / '+value(m.days,'거래일')+
      ' · 분봉 공백 '+value(m.gaps,'분'),m.gaps?'mi-warning':'');
    const card=panel('가격과 거래량');
    const tabs=add(card,'div',null,'controls'), graph=add(card,'div',null,'mi-notes');
    let current;
    const show=interval=>{
      current?.disconnect();
      graph.replaceChildren();
      for(const entry of tabs.children) entry.setAttribute('aria-pressed',String(entry.value===interval));
      const chart=w.charts?.[interval];
      current=plot(add,graph,{series:interval,chart,context:w.charts?.context,date:chart?.[0]?.day},
        row=>'KIS · DB 저장 '+received(row.written));
    };
    for(const [key,name] of [['1d','일봉'],['1m','최근 거래일 1분봉']])
      button(tabs,name,()=>show(key)).value=key;
    show('1d');
    metrics(panel('패턴 검색'),Object.entries(labels).map(([key,label])=>{
      const r=p.patterns[key];
      return [label+' · '+(signals[r.status]??'미확인'),['matched','no_match'].includes(r.status)?value(r.matches,'건'):'—'];
    }));
    if(view!=='market-intelligence') link(hero,'기업자료 보기','market-intelligence');
    link(hero,'모의 결과 보기','paper-policy');
    return {disconnect(){current?.disconnect();}};
  }
  if(view==='market-intelligence') return priceView();
  const s=w.simulation, d=w.diagnostic;
  add(hero,'p','관심종목 조회 전용입니다. 이 화면에서는 주문을 전송하지 않습니다.');
  const candidate=s?.candidatePolicy==='R4'?'R4':'R3';
  const models=[...(w.s1??[]),w.r4,s,w.additional].filter(Boolean);
  const policyOf=study=>(study.candidatePolicy??candidate).toLowerCase();
  const policyName=study=>policyModelLabel(policyOf(study),study.modelLabel);
  if(w.s1Status==='UNVERIFIED')add(hero,'p','S1 원장이 일치하지 않아 S1 결과를 숨겼습니다.','mi-warning');
  if(w.comparisonStatus==='UNVERIFIED')add(hero,'p','모델별 비교 자료가 일치하지 않아 추가 결과를 숨겼습니다.','mi-warning');
  if(s) {
    if(w.s1)add(hero,'p','S1 · 첫 하락률 7% × 장전 배수 · 매수 간격 0.75% · 장중 반등 확인 · 분할 익절 3·5·7%');
    if(w.r4) add(hero,'p','R4 · 에스엘에 저장된 같은 분봉, 시간별 신호, 장전 판단에 R4 규칙을 적용해 다시 계산한 결과입니다.'.replace('에스엘',w.name));
    if(candidate==='R4') add(hero,'p','R4 · 장전에는 전날까지의 가격과 거래량만 사용했습니다. 장중에는 1분·5분 유사 패턴을 반영하고 현금과 보유 주식 평가액을 합쳐 주문 수량을 계산했습니다.');
    add(hero,'strong',(s.from??'—')+' ~ '+(s.to??'—')+' · 과거 장전 판단 '+s.completed+' / '+s.expected+'건');
    for(const study of models)if(study.invalidDates?.length)
      add(hero,'p',policyName(study)+' · 장전 응답 '+study.completed+'건 중 유효 '+(study.completed-study.invalidDates.length)+'건 · 검증 실패일에는 신규 매수를 막았습니다. '+study.invalidDates.join(', '),'mi-warning');
    add(hero,'p','가격과 거래량으로 재구성한 과거 연구입니다. 당일 판단과 구분해 보십시오.');
    add(hero,'p',value(s.coverage.sessions,'거래일')+' · 관측된 분봉만 재생 · 공백 '+value(s.coverage.missingMinutes,'분'),'mi-warning');
  }
  if(view==='agentic-decision') {
    if(paperDecision)decisionHistory({panel,add},paperDecision.history);
    else add(hero,'p','정기 모의 판단을 확인할 수 없습니다.');
    if(s?.plans && candidate==='R4') {
      add(hero,'p','대기 의견에도 지정가 주문을 허용합니다. 매수 회피와 고위험, 검증 실패 시에는 신규 매수를 막습니다.');
      const box=panel('과거 장전 계획 · 최근 날짜순');
      if(w.additional) {
        const select=add(box,'select');
        select.setAttribute('aria-label','과거 정책 및 판단 모델');
        for(const study of models)add(select,'option',policyName(study));
        const body=add(box,'div');
        select.onchange=()=>{body.replaceChildren();showPlans(body,models[select.selectedIndex]);};
        select.onchange();
      } else showPlans(box,s);
      function showPlans(container,study) {
        table(container,['거래일','의견','신규 매수','하락률'],
          study.plans.map(p=>[p.date,p.status==='INVALID'?'검증 실패':decision[p.action]??'—',p.status==='ALLOW'?'허용':'차단',
            p.status==='ALLOW'?pct(p.entryDip):'—']));
      }
    } else if(s?.plans) table(panel('과거 장전 계획 · 최근 날짜순'),['거래일','진입 상태','진입 하락률'],
      s.plans.map(p=>[p.date,decision[p.status]??'미확인',pct(p.entryDip)]));
    return;
  }
  if(w.dailyFrozen)add(hero,'p','일봉 빠른 모의는 이전 기준일의 저장본입니다.');
  const fixedName=ruleLabel('고정 Point B');
  const names={'normal-fixed':fixedName,'stress-fixed':fixedName+' · 비용 상승',daily:ruleLabel('일봉 빠른 모의')};
  const policies={'normal-fixed':'base','stress-fixed':'base',daily:'daily'};
  for(const study of models) {
    const key=study===s?'candidate':study===w.additional?'additional':study===w.r4?'r4':'s1-'+w.s1.indexOf(study);
    names['normal-'+key]=policyName(study);
    names['stress-'+key]=policyName(study)+' · 비용 상승';
    policies['normal-'+key]=policies['stress-'+key]=policyOf(study);
  }
  const runs=(w.runs??[]).map(run=>({...run,name:names[run.id],policy:policies[run.id],
    source:run.dailyOnly?
      run.prices[0].date+' ~ '+run.prices.at(-1).date+' · 일봉 '+run.observed+'개 중 30개 준비 · 1,000만 원, 1주 단위 복리. 시장은 상승장으로 가정하며 기업 필터는 적용하지 않습니다.':
      s.from+' ~ '+s.to+' · 저장 분봉 기준 · 공백 '+value(s.coverage.missingMinutes,'분')+
        ' · 마지막 관측가로 평가 · 체결가 차이 '+value(run.id.startsWith('stress-')?s.costs.stressSlipBps:s.costs.slipBps,'bp')}));
  if(w.archiveStatus==='UNVERIFIED') add(hero,'p','과거 원장 대조에 실패해 과거 성과를 숨겼습니다.','mi-warning');
  if(w.dailyStatus!=='COMPLETE') add(hero,'p',w.dailyStatus==='INSUFFICIENT'?
    '빠른 모의에 최소 일봉 32개가 필요합니다.':w.dailyStatus==='GAP'?
    '일봉 공백이 있어 빠른 모의를 보류했습니다.':'시세와 일치하는 빠른 모의 결과가 없습니다.','mi-warning');
  function results() {
    const box=panel(title+(forward||w.additional?' · 과거 모의 비교':' · 모의투자'));
    hero.before(box);
    box.dataset.watchPaper='1';
    const links=add(box,'div',null,'watch-jumps');
    for(const [label,target] of [['주가·체결','.trade-controls'],['누적 수익률','.trade-plot:last-child']])
      button(links,label+' ↓',()=>box.querySelector(target)?.scrollIntoView({block:'center'}));
    button(links,'모의 기준 ↓',()=>hero.scrollIntoView({block:'start'}));
    return box;
  }
  let journal;
  const observer=runs.length?renderPaper({add,button,panel:results,journalPanel:title=>journal=panel(title)},{ticker,forward,decisionModel},null,runs):null;
  if(journal) hero.before(journal);
  if(w.dailyStatus==='COMPLETE') {
    const help=add(hero,'details');
    add(help,'summary','일봉 빠른 모의 기준');
    add(help,'p','RSI(14) 45 이하, 3거래일간 2% 이상 하락 후 전일 대비 상승하면 다음 거래일 시가로 진입합니다. 손절 3%, 목표 5%, 진입 3거래일 후 청산하며 같은 봉에서는 손절을 우선합니다.');
    add(help,'p','KIS 일봉 기준 · 수수료 매수·매도 각 0.10%, 매도세 0.20%, 가격 차이 각 0.10%. 과거 재생이며 시장 상황과 실제 호가·체결은 달라질 수 있습니다.');
  }
  if(s?.status==='COMPLETE') {
    const c=s.costs;
    add(hero,'p','초기 자금 '+won(c.capital)+' · 수수료 '+value(c.feeBps,'bp')+' · 매도세 '+value(c.sellTaxBps,'bp'));
    for(const [band,label,slip] of [['normal','기본 비용',c.slipBps],['stress','비용 상승',c.stressSlipBps]]) {
      const box=panel(label+' · 체결가 차이 '+value(slip,'bp'));
      const rows=models.filter(study=>study[band]).map(study=>[policyName(study),study[band].candidate,isArchived(policyOf(study))]);
      rows.push([fixedName,s[band].fixed,true]);
      const past=rows.filter(r=>r[2]), current=rows.filter(r=>!r[2]);
      const grid=current.length?add(box,'div',null,'watch-pair'):null;
      const archive=add(box,'details',null,'trade-archive');
      archive.open=!current.length;
      const heading=add(archive,'summary');
      add(heading,'b','과거 기록 정책 '+past.length+'개');
      add(heading,'small',past.map(([name,r])=>name.replace(' | 규칙 기반','')+' '+signed(r.net)).join(' / '));
      const pastGrid=add(archive,'div',null,'watch-pair');
      for(const [name,result,old] of rows) {
        const item=add(old?pastGrid:grid,'div');
        add(item,'b',name);
        add(item,'strong',pct(result.net),result.net<0?'watch-loss':'');
        add(item,'p','최대 낙폭 '+pct(result.drawdown)+' · 청산 '+value(result.count,'건'));
        add(item,'p',value(result.wins,'승')+' '+value(result.losses,'패')+' · 승률 '+pct(result.winRate));
        add(item,'p','평균 수익 '+pct(result.avgWin)+' · 평균 손실 '+pct(result.avgLoss)+' · 손익비 '+value(result.payoff));
        if(result.trades.length) {
          const details=add(item,'details');
          add(details,'summary','청산 내역 '+result.trades.length+'건');
          for(const t of result.trades) add(details,'p',t.opened+' → '+t.closed+' · '+pct(t.net)+' · '+won(t.pnl)+(t.reason==='STOP'?' · 손절':''));
        }
      }
    }
    link(hero,'과거 장전 판단 보기','agentic-decision');
  } else if(s) add(hero,'p','과거 재생 결과가 아직 확정되지 않았습니다.');
  if(d) {
    const box=panel('분봉 진단');
    add(box,'p',d.dates.join(' ~ '));
    add(box,'p',d.status==='INSUFFICIENT'?'분봉 자료가 부족합니다.':
      '신호 '+value(d.signals,'건')+' · 청산 '+value(d.count,'건'));
  } else if(!s && !runs.length) add(hero,'p','확인된 모의 결과가 없습니다.');
  return observer;
}

// The executor's own files, re-read every 15 seconds. This panel has no control that changes anything.
function renderRun(first,{add,panel},updates) {
  const box=panel('OCI홀딩스 자동매매');
  box.className='run-panel';
  box.setAttribute('aria-live','off');
  const body=add(box,'div');
  let run=first, received=Date.now(), painted, closed=false, busy=false, open=false, openPlan=false;
  function paint() {
    // Elapsed time is added to the server clock, so a wrong phone clock cannot make old data look new.
    const gap=Math.max(0,Date.now()-received), base=Date.parse(run?.now);
    // Labels age with the panel, so a lost connection cannot keep an old one.
    if(!closed && Number.isFinite(base)) {
      const aged={...run,now:new Date(base+gap).toISOString()};
      for(const update of updates) update(aged);
    }
    const view=liveView(Number.isFinite(base)?run:null,(Number.isFinite(base)?base:received)+gap);
    const lost=gap>15000?(gap<60000?Math.floor(gap/1000)+'초 전':ageText(gap)):'';
    const signature=JSON.stringify([view,lost,run?.evidence]);
    if(closed || signature===painted) return;
    painted=signature;
    draw(view,lost);
  }
  function draw(v,lost) {
    body.replaceChildren();
    box.setAttribute('data-mode',v.mode.key);
    box.setAttribute('data-money',v.mode.kind);
    if(lost) add(body,'p','화면 갱신이 끊겼습니다. 마지막 확인은 '+lost+'입니다. 연결과 로그인을 확인하십시오.','run-alert');
    const head=add(body,'div',null,'run-mode');
    add(head,'b',v.mode.label,'run-badge');
    add(head,'span',v.mode.tag,'run-money');
    if(v.mode.stamp) add(head,'small',v.mode.stamp);
    add(head,'p',v.mode.text);
    if(v.halt) {
      const halt=add(body,'div',null,'run-alert');
      add(halt,'b','정지 사유');
      add(halt,'p',v.halt.reason);
      add(halt,'small',v.halt.stamp);
    }
    if(v.hit) add(body,'p',v.hit,'run-alert');
    for(const line of v.warnings) add(body,'p',line,'run-alert');
    for(const line of v.notes) add(body,'p',line,'run-info');
    const old=v.stale?' is-old':'';
    if(v.tiles.length) {
      const grid=add(body,'div',null,'run-tiles'+old);
      for(const t of v.tiles) {
        const tile=add(grid,'div');
        tile.setAttribute('data-tone',t.tone);
        add(tile,'span',t.label);
        add(tile,'b',t.value);
        if(t.note) add(tile,'small',t.note);
      }
      const limits=add(body,'div',null,'run-limits'+old);
      for(const l of v.limits) {
        const row=add(limits,'div');
        row.setAttribute('data-tone',l.tone);
        add(row,'span',l.label);
        add(row,'b',l.ratio===null?'남은 금액 '+l.left:l.left+' 남음');
        const track=add(row,'div',null,'run-meter');
        track.setAttribute('role','img');
        track.setAttribute('aria-label',l.text);
        if(l.ratio!==null) add(track,'i').style.width=100*l.ratio+'%';
        add(row,'small',l.text+' · '+l.result);
      }
      const orders=add(body,'div',null,'run-orders'+old);
      add(orders,'h3','미체결 주문'+(v.orders?.length?' · '+v.orders.length+'건':''));
      if(!v.orders) add(orders,'p','주문 기록을 읽을 수 없어 미체결 여부는 확인 안 됨입니다.','run-alert');
      else if(!v.orders.length) add(orders,'p','없음');
      for(const o of v.orders??[]) {
        const row=add(orders,'div',null,'run-order');
        row.setAttribute('data-tone',o.tone);
        add(row,'b',o.title);
        add(row,'span',o.progress);
        if(o.state) add(row,'small',o.state);
      }
    }
    if(v.plan) drawPlan(v.plan);
    const facts=add(body,'div',null,'run-facts');
    const fact=(label,{value,note,tone})=>{
      const cell=add(facts,'div');
      cell.setAttribute('data-tone',tone);
      add(cell,'span',label);
      add(cell,'b',value);
      add(cell,'small',note);
    };
    fact('현재가',v.quote);
    if(v.reconcile) fact('마지막 잔고 대조',v.reconcile);
    fact('오늘 사전점검',v.preflight);
    const {checks}=v.preflight;
    if(checks.length) {
      const list=add(body,'details',null,'run-checks');
      list.open=open;
      list.ontoggle=()=>{if(list.isConnected) open=list.open;};
      add(list,'summary','통과하지 못한 점검 '+checks.length+'개');
      for(const c of checks) {
        const row=add(list,'p');
        row.setAttribute('data-tone',c.tone);
        add(row,'b',c.state);
        add(row,'span',c.name+' · '+c.text);
      }
    }
    verification(body,run,add);
    add(body,'small','이 화면은 보기 전용입니다. 주문, 취소, 당일 승인은 이 화면에서 할 수 없습니다.','run-note');
  }
  function drawPlan(p) {
    const plan=add(body,'section',null,'run-plan');
    add(plan,'h3',p.title);
    if(p.stamp) add(plan,'small',p.stamp);
    for(const line of p.notes) add(plan,'p',line,p.tone==='warn'?'run-alert':'run-info');
    if(!p.rows.length) return;
    const table=add(plan,'table'), states=p.rows.some(r=>r.state);
    const head=add(add(table,'thead'),'tr');
    for(const label of ['매수','가격','기준가 대비','비중',...(states?['상태']:[])]) add(head,'th',label).setAttribute('scope','col');
    const rows=add(table,'tbody');
    for(const r of p.rows) {
      const row=add(rows,'tr');
      if(r.tone) row.setAttribute('data-tone',r.tone);
      add(row,'th',r.stage+'차').setAttribute('scope','row');
      for(const v of [r.price,r.drop,r.weight,...(states?[r.state]:[])]) add(row,'td',v);
    }
    const terms=add(plan,'dl');
    for(const [name,value] of p.facts) { add(terms,'dt',name); add(terms,'dd',value); }
    if(!p.opinions.length) return;
    const list=add(plan,'details',null,'run-opinions');
    list.open=openPlan;
    list.ontoggle=()=>{if(list.isConnected) openPlan=list.open;};
    add(list,'summary','AI 의견 '+p.opinions.length+'개 보기');
    if(p.rule) add(list,'small',p.rule);
    for(const o of p.opinions) {
      const item=add(list,'div');
      add(item,'b',o.name);
      add(item,'span',o.text);
      if(o.why) add(item,'p',o.why);
      if(o.warning) add(item,'p','주의할 점: '+o.warning);
    }
  }
  async function poll() {
    if(closed || busy || document.hidden) return;
    busy=true;
    try {
      const response=await fetch('/api/gui/v1/snapshot?view=live-status',{method:'GET',cache:'no-store',
        credentials:'same-origin',redirect:'error',signal:AbortSignal.timeout(10000)});
      if(!response.ok) throw Error('not-ready');
      const next=(await response.json()).live.run;
      if(!Number.isFinite(Date.parse(next.now))) throw Error('invalid');
      run=next;
      received=Date.now();
    } catch { /* The gap since the last good answer is shown instead. */ }
    finally { busy=false; }
    paint();
  }
  const visible=()=>{ if(!document.hidden) { paint(); poll(); } };
  const timers=[setInterval(poll,5000),setInterval(paint,5000)];
  for(const timer of timers) timer.unref?.();
  document.addEventListener?.('visibilitychange',visible);
  paint();
  return {disconnect() {
    closed=true;
    timers.forEach(clearInterval);
    document.removeEventListener?.('visibilitychange',visible);
  }};
}

const shortStamp=at=>received(at).replace(/^\d{4}-/,'').replace(' KST','');

// Resolve the installed release without embedding a workstation path or a confirmation.
// An empty answer must stop here, because cd "" would stay in the current folder.
export const revokeCommand='d="$(systemctl --user show prism-oci-live.service -p WorkingDirectory --value)" && cd -- "${d:?}" && '+
  'PRISM_DISABLE_SIGNAL_PUBLISH=1 "$HOME/.local/share/prism-swing/venv/bin/python" -B -m tools.swing_live_executor revoke';

function verification(box,run,add) {
  const {success={},consent:c,delivered}=run?.evidence??{};
  const labels={REVOKED:'사용자 해제',TOTAL_LOSS:'누적 손실 도달',KILL_SWITCH:'비상 정지',MISMATCH:'수량 불일치',
    ACCOUNT:'계좌 변경',CONFIG:'설정 변경',REVIEWED:'정지 확인 후 재승인 대기'};
  const state=c?.state!=='ok'?'승인 기록 미확인':c.event==='INVALIDATED'?'승인 무효 · '+(labels[c.reason]??'재승인 필요'):
    c.event==='STANDING'?'상시 승인 기록 · 당일 금액 미확정':
    c.event==='PREPARED'?'상시 승인 기록 · 당일 금액 확정':'당일 승인 기록';
  const heading=add(box,'div',null,'audit-heading');
  add(heading,'h3','마지막 성공 시각');
  add(heading,'small','한국 시간 · 저장 기록 기준');
  const grid=add(box,'div',null,'audit-times');
  for(const [key,label] of [['feed','시세 체결'],['preflight','장전 통과'],['consent','승인·확정'],['executor','실행기 대조'],['alert','알림 전송']]) {
    const item=add(grid,'div');
    add(item,'span',label);
    add(item,'b',shortStamp(success[key]));
  }
  if(delivered===false) add(box,'p','최근 알림 전송에 실패했습니다. 시험 발송 성공을 다시 확인해야 합니다.','run-alert');
  const active=c?.state==='ok' && c.event!=='INVALIDATED';
  const sameDay=at=>at&&received(at).startsWith(run.today);
  const current=active && sameDay(c.dailyAt) && c.event!=='STANDING';
  const confirmed=current && run.status?.armed===true && run.status.date===run.today && run.status.mode==='LIVE'
    && Date.parse(run.status.at)>=Date.parse(c.dailyAt) && Date.parse(run.now)-Date.parse(run.status.at)<180000;
  const line=add(box,'div',null,'audit-consent');
  add(line,'b',state);
  if(c?.state==='ok')add(line,'small',received(c.at)+' 기준');
  add(line,'p',run.endedAt?'장 마감으로 실행기 종료':confirmed?'오늘 실행기가 승인 기록을 확인했습니다. 매수 가능 여부는 점검과 한도를 함께 확인하십시오.':
    current?'오늘 승인 기록이 있습니다. 실행기의 승인 확인은 미확인입니다.':
    active && c.dailyAt && !sameDay(c.dailyAt)?'이전 거래일 승인은 만료됐습니다. 오늘 금액 확정은 미확인입니다.':'오늘 매수 승인을 확인하지 못했습니다.');
  add(line,'small','상시 승인 '+shortStamp(c?.standingAt)+' · 당일 승인·확정 '+shortStamp(c?.dailyAt));
  add(line,'small','승인 시 계좌 대조 '+shortStamp(c?.verifiedAt)+' · 현재 상태는 잔고 대조를 확인하십시오.');
  if(run?.status?.synthetic)return;
  add(line,'small','승인 해제는 WSL 터미널에서 다음 명령을 직접 실행합니다. 보유분 관리는 계속합니다.');
  add(line,'code',revokeCommand);
}

// Each inquiry includes the same account. Never sum balances or per-policy limits.
export function latestBalance(items) {
  const latest=items.filter(r=>r.enabled && !r.changed && Number.isFinite(Date.parse(r.estimate?.at)))
    .map(r=>r.estimate).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at))[0];
  if(!latest || latest.blocked || ![latest.cash,latest.stock,latest.equity].every(n=>Number.isSafeInteger(n) && n>=0))
    return null;
  return latest;
}

function balance(box,account,add,run,updates) {
  const summary=add(box,'div',null,'balance-summary');
  const total=add(summary,'div',null,'balance-total');
  add(total,'span','당일 확정 운용금');
  const amount=add(total,'b'),stamp=add(total,'small');
  const refresh=next=>{
    const f=next?.funding;
    amount.textContent=f?won(f.amount):'모름';
    stamp.textContent=f?received(f.at)+(f.confirmed?' 확정':' 실행기 시작 기준'):'당일 확정 기록을 확인할 수 없습니다.';
    summary.className='balance-summary'+(f?'':' is-saved');
  };
  refresh(run);
  updates.push(refresh);
  const note=add(summary,'div');
  add(note,'small','운용금은 당일 매매 기준입니다. 현재 평가금과 다를 수 있습니다.');
  if(account && run?.today && received(account.at).startsWith(run.today))
    add(note,'small','조회 시점 총평가금 '+won(account.equity)+' · '+received(account.at));
}

// Inquiry preferences are independent of the executor's daily allocation.
export function executionLabel(ticker,run) {
  if(ticker==='005850') return '모의투자만';
  const s=run?.status;
  if(s?.synthetic) return '합성 화면 시험';
  if(run?.restricted) return '로컬 화면에서 확인';
  if(ticker!=='010060' || s?.state!=='ok' || !run.today || s.date!==run.today) return '오늘 운용 기록 미확인';
  if(s.mode==='HALTED') return '실행기 정지';
  // Use the same freshness as the panel above. A crashed executor leaves its last LIVE status behind.
  const at=Date.parse(run.now);
  if(!Number.isFinite(at) || !liveView(run,at).fresh) return '실행기 상태 미확인';
  if(s.mode==='DRY_RUN') return '실행기 연습';
  if(s.mode!=='LIVE') return '운용 방식 미확인';
  if(s.policy==='one-share-test') return '실전 1주 시험';
  if(!['r4','r5'].includes(s.policy)) return '실전 정책 미확인';
  const live='실전 '+s.policy.toUpperCase();
  if(s.armed!==true) return live+' · 승인 미확인';
  const close=Date.parse(run.today+'T'+(run.feed?.session?.close??'15:30')+':00+09:00');
  return at<close || run.endedAt ? live+' · 100%' : '실행기 종료 미확인';
}

function overview(box,items,amounts,open,{add,button},run,updates) {
  const active=items.filter(r=>r.enabled).length;
  if(amounts) balance(box,latestBalance(items),add,run,updates);
  else {
    const summary=add(box,'div',null,'balance-summary');
    const total=add(summary,'div',null,'balance-total');
    add(total,'span','평가금 조회 켜짐');
    add(total,'b',active+'종목');
    add(total,'small','예수금과 평가금은 로컬에서만 표시됩니다.');
    const split=add(summary,'div',null,'balance-split');
    for(const [label,count] of [['등록 종목',items.length],['정책 고정',items.filter(r=>r.policy && !r.changed).length]]) {
      const metric=add(split,'div');
      add(metric,'span',label);
      add(metric,'b',count+'종목');
    }
  }
  const flow=add(box,'div',null,'balance-flow');
  add(flow,'h3','총자산 추이');
  add(flow,'span','일별 잔고가 쌓이면 예산 증감과 종목별 기여도를 표시할 수 있습니다.');
  const title=add(box,'div',null,'live-line');
  add(title,'h3','종목별 운용 계획');
  add(title,'b','실행기 기준');
  for(const row of items) {
    const link=button(box,null,()=>open(row.ticker));
    link.className='plan-row';
    const company=add(link,'span');
    add(company,'b',row.name);
    add(company,'small',row.ticker);
    const detail=add(link,'span');
    const description=add(detail,'b',executionLabel(row.ticker,run));
    updates.push(next=>{description.textContent=executionLabel(row.ticker,next);});
    add(link,'span','›').setAttribute('aria-hidden','true');
  }
  add(box,'small','100%는 당일 운용금 기준이며 실제 보유 비중과 다릅니다. 종목별 평가금 조회 설정은 자동매매에 영향을 주지 않습니다.','plan-note');
}

const signed=n=>(n>0?'+':'')+pct(n);
// The saved result stays next to the policy name, losing or not.
function recordBox(box,row,id,add) {
  const r=row.record?.[id];
  const card=add(box,'div',null,'policy-record'+(r?.net<0?' is-loss':''));
  if(!r) return add(card,'p','이 정책의 과거 모의 결과를 확인할 수 없습니다.');
  add(card,'b','과거 모의 '+signed(r.net)+(r.net<0?' · 손실':''));
  add(card,'p',r.wins+'승 '+r.losses+'패 · 승률 '+pct(r.winRate)+' · 최대 낙폭 '+pct(r.drawdown)+
    '\n평균 이익 '+(r.avgWin===null?'없음':pct(r.avgWin))+' · 평균 손실 '+(r.avgLoss===null?'없음':pct(r.avgLoss))+
    ' · 손익비 '+(r.payoff===null?'계산 불가':value(r.payoff)));
  add(card,'p',holdText(r.net,r.hold));
  add(card,'small',r.from+' ~ '+r.to+' · '+policyNotice(id,row.ticker));
}

export function renderSelections(data,ui) {
  // The live run comes first and never depends on the selections or the account inquiry below it.
  const updates=[];
  const observer=data.view==='live-status'?renderRun(data.live.run,ui,updates):null;
  renderPlans(data,ui,updates);
  if(data.view==='live-status' && data.live.items.length) studyPanel(data.live.items,ui);
  return observer;
}

const trials={price:'가격 기준',pattern:'패턴 적용',fixed6:'고정 6%',fixed7:'고정 7%',fixed8:'고정 8%',fixed10:'고정 10%',
  volatility:'변동성',downtrend:'하락 추세',loss7:'손실 제한 7%',exposure60:'비중 60%',day3:'3일',staged:'단계별 매도',
  trailing:'추적 손절',overnight30:'이월 30%'};

function performance(box,row,add) {
  add(box,'b',signed(row.net)+' · 낙폭 '+pct(row.drawdown),row.net<0?'watch-loss':'');
  add(box,'span','청산 '+value(row.count,'건')+' · '+value(row.wins,'승')+' '+value(row.losses,'패')+' · 승률 '+pct(row.winRate));
  add(box,'small','평균 이익 '+pct(row.avgWin)+' · 평균 손실 '+pct(row.avgLoss)+' · 손익비 '+value(row.payoff));
}

export function studyPanel(items,{panel,add,symbol}) {
  const box=panel('정책별 검증 결과');
  box.className='study-panel';
  add(box,'p','최종 검증 기간은 잠겨 있습니다. 과거 모의 수익만으로 실전 합격을 판정하지 않습니다.');
  for(const row of items.filter(item=>!symbol || symbol===item.ticker)) {
    const {development:dev,forward:fwd}=row.study??{};
    const base=row.ticker==='005930'?'s1':'r4';
    const card=add(box,'article');
    const head=add(card,'div',null,'audit-heading');
    add(head,'h3',row.name+' · '+base.toUpperCase()+' 가격 기준');
    const hasData=dev?.results?.price || fwd?.results?.price;
    add(head,'strong',hasData?'합격 보류':'합격 미판정');
    const message=part=>({insufficient:'입력 자료 부족',invalid:'자료 검증 실패',
      missing:'기록 없음',unconfigured:'자료 경로 미설정'})[part?.state]??'성적 미확인';
    function pair(container,id) {
      const grid=add(container,'div',null,'study-pair');
      for(const [title,part] of [['이미 본 기간',dev],['처음 보는 기간',fwd]]) {
        const cell=add(grid,'div');
        add(cell,'span',title);
        const result=part?.results?.[id];
        if(result) {
          add(cell,'small',part.from+' ~ '+part.to);
          performance(cell,result,add);
          const issues=result.reasons;
          const notes=[['INSUFFICIENT_TRADES','거래 표본 부족'],['INCOMPLETE_MINUTES','분봉 누락'],
            ['PARTIAL_HISTORY','일봉 또는 준비 기간 자료가 일부 누락되었습니다.'],
            ['DRAWDOWN','낙폭 한도 초과'],['DOUBLE_COST','비용 2배에서 손실 또는 보합'],['NONPOSITIVE_NET','순수익 미달'],
            ['PATTERN_OFF','패턴 우위 미확인'],['FORWARD_WARMUP','초기 자료 부족']];
          const why=notes.filter(([key])=>issues.includes(key)).map(([,label])=>label);
          add(cell,'small','합격 보류 · '+(why.join(' · ')||'최종 검증 전'),'mi-warning');
        } else {
          add(cell,'b',message(part));
          if(part?.missingMinutes>0)add(cell,'small','분봉 '+value(part.missingMinutes,'개')+' 누락');
        }
      }
    }
    pair(card,'price');
    for(const id of ['r4','s1']) {
      const old=dev?.reference?.[id]??row.record?.[id];
      if(!old)continue;
      const detail=add(card,'details');
      add(detail,'summary',id.toUpperCase()+' 기존 모의 '+signed(old.net)+' · 합격 미판정');
      if(old.from && old.to)add(detail,'small',old.from+' ~ '+old.to);
      performance(detail,old,add);
      add(detail,'small','기존 자료의 결과이며 처음 보는 기간의 성적에 합산하지 않습니다.');
    }
    const extra=Object.keys(trials).filter(id=>id!=='price' && (dev?.results?.[id] || fwd?.results?.[id]));
    if(extra.length) {
      const detail=add(card,'details');
      add(detail,'summary','비교 정책 '+extra.length+'개 · 합격 보류');
      for(const id of extra) {
        add(detail,'h4',trials[id]);
        pair(detail,id);
      }
    }
  }
}

function renderPlans({live,view},{add,panel,button,refresh,symbol},updates) {
  const editing=view==='live-policy';
  const local=['localhost','127.0.0.1','[::1]'].includes(location.hostname);
  // The signed-in phone shows the same amounts. Changes stay on this PC.
  const amounts=local || live.mirror===true;
  const box=panel(editing?'실투 정책설정':'계좌 현황');
  box.className='live-board';
  const items=live.items;
  if(!items.length) {
    add(box,'p','등록된 실전투자 정책과 계좌 정보를 확인할 수 없습니다.');
    return;
  }
  const selected=items.find(r=>r.ticker===symbol);
  const open=ticker=>{location.hash='#/live-status'+(ticker?'/'+ticker:'');};
  if(!editing) {
    const nav=add(box,'div',null,'live-switch');
    nav.setAttribute('role','group');
    nav.setAttribute('aria-label','현황 선택');
    button(nav,'종합 현황',()=>open()).setAttribute('aria-pressed',String(!symbol));
    button(nav,'종목별 현황',()=>open(selected?.ticker??items.find(r=>r.ticker==='010060')?.ticker??items[0].ticker))
      .setAttribute('aria-pressed',String(!!symbol));
    if(symbol) {
      const tabs=add(box,'div',null,'live-symbols');
      for(const row of items) button(tabs,row.name,()=>open(row.ticker))
        .setAttribute('aria-pressed',String(row===selected));
    }
  }
  if(symbol && !selected) add(box,'p','실전투자에 등록되지 않은 종목입니다.','mi-warning');
  if(editing) add(box,'p','평가금 계산에 쓸 정책과 운용금 기준을 고정합니다. 이 선택은 자동매매 실행기에 전달되지 않습니다. 변경하려면 먼저 종목별 현황에서 평가금 조회를 끄십시오.');
  add(box,'strong','현금 전용 · 미수·신용 금지 · 이 화면은 주문하지 않음','live-notice');
  const now=Date.parse(live.run?.now)||Date.now();
  if(!editing && !symbol) return overview(box,items,amounts,open,{add,button},live.run,updates);
  if(!local) add(box,'p','조회 전용입니다. 정책 변경과 평가금 갱신은 PC의 로컬 대시보드에서 가능합니다.');
  const cards=add(box,'div',null,editing?'live-cards':'live-cards live-detail');
  for(const row of items) {
    if(!editing && row!==selected) continue;
    const {ticker,name,choices,policy,enabled,estimate:e}=row;
    const card=add(cards,'article',null,'live-card');
    card.dataset.symbol=ticker;
    if(editing && row===selected) {
      card.classList.add('live-selected');
    }
    const head=add(card,'div',null,'live-line');
    add(head,'h3',name);
    add(head,'small',ticker);
    if(!editing) {
      const label=add(head,'b',executionLabel(ticker,live.run));
      updates.push(next=>{label.textContent=executionLabel(ticker,next);});
    } else add(head,'b',enabled?'평가금 조회 켜짐':'평가금 조회 꺼짐',enabled?'is-enabled':'');
    const current=choices.find(c=>c.id===policy);
    const inquiry=row.changed?'버전 변경 · 다시 고정 필요':current?.name??'미지정';
    add(card,'strong','평가금 계산용 정책 · '+inquiry);
    const prefs=row.sizing;
    if(prefs) add(card,'small',(prefs.basis==='equity'?'총평가금':'고정금 '+won(prefs.fixed))+' × '+prefs.percent+'% · 수량 '+(prefs.rounding==='ceil'?'올림':'내림'));
    if(row.pinnedAt) add(card,'small',received(row.pinnedAt)+' 고정');
    const feedback=add(card,'div',null,'live-feedback');
    feedback.setAttribute('role','status');
    async function save(action,next=policy,sizing) {
      const controls=card.querySelectorAll('button,select');
      controls.forEach(el=>el.disabled=true);
      feedback.textContent=['on','refresh'].includes(action)?'계좌와 시세 조회 중입니다. 인증 갱신 시 최대 95초 걸립니다.':'저장 중입니다.';
      try {
        const response=await fetch('/api/gui/v1/live-policy',{method:'POST',redirect:'error',credentials:'same-origin',
          headers:{'content-type':'application/json','x-prism-policy':'inquiry-only'},
          body:JSON.stringify({ticker,action,policy:next,revision:row.revision,sizing})});
        if(!response.ok) throw Error();
        if(card.isConnected) await refresh();
      } catch {
        feedback.textContent='저장을 확인하지 못했습니다. 다시 조회해 상태를 확인하십시오.';
        controls.forEach(el=>el.disabled=false);
      }
    }
    const actions=add(card,'div',null,'live-actions');
    if(editing) {
      const select=add(actions,'select');
      select.setAttribute('aria-label',name+' 정책');
      add(select,'option','정책 선택').value='';
      for(const choice of choices.filter(c=>!c.archived)) add(select,'option',choice.name).value=choice.id;
      const past=choices.filter(c=>c.archived);
      if(past.length) {
        const history=add(card,'details',null,'trade-archive');
        add(history,'summary','과거 기록 · '+past.map(c=>c.name.split(' · ')[0]).join(' / '));
        for(const choice of past) {
          add(history,'strong',choice.name);
          recordBox(history,row,choice.id,add);
        }
        if(current?.archived) {
          const pinned=add(select,'option','과거 기록 · '+current.name);
          pinned.value=current.id;
          pinned.disabled=true;
        }
      }
      select.value=policy??'';
      select.disabled=enabled || !local;
      const fields=add(card,'div',null,'live-fields');
      function field(label,tag) {
        const group=add(fields,'label',label);
        const el=add(group,tag);
        el.setAttribute('aria-label',name+' '+label);
        el.disabled=enabled || !local;
        return el;
      }
      const basis=field('운용 기준','select');
      add(basis,'option','총평가금').value='equity';
      add(basis,'option','고정금').value='fixed';
      basis.value=prefs?.basis??'equity';
      const percent=field('적용 비율 (%)','input');
      const rounding=field('주문 수량','select');
      add(rounding,'option','내림').value='floor';
      add(rounding,'option','올림').value='ceil';
      rounding.value=prefs?.rounding??'floor';
      const fixed=field('고정금 (원)','input');
      for(const el of [percent,fixed]) {
        el.type='number';
        el.min='1';
        el.step='1';
        el.inputMode='numeric';
      }
      percent.max='100';
      percent.value=prefs?.percent??100;
      fixed.max='1000000000000';
      fixed.value=prefs?.fixed??'';
      const settings=()=>({basis:basis.value,percent:percent.valueAsNumber,
        fixed:basis.value==='fixed'?fixed.valueAsNumber:null,rounding:rounding.value});
      const pin=button(actions,'고정',()=>save('pin',select.value,settings()));
      const info=add(card,'p');
      const results=add(card,'div');
      select.onchange=basis.onchange=rounding.onchange=percent.oninput=fixed.oninput=()=>{
        fixed.parentElement.hidden=basis.value!=='fixed';
        const invalid=!percent.value || !percent.validity.valid ||
          basis.value==='fixed' && (!fixed.value || !fixed.validity.valid);
        const plan=choices.find(c=>c.id===select.value);
        pin.disabled=!local || enabled || !plan || plan.archived || invalid ||
          (plan.id===policy && !row.changed && JSON.stringify(settings())===JSON.stringify(prefs));
        info.textContent=plan?'첫 매수 '+plan.weight[0]+'% · 기본 하락률 '+plan.dip+'% · 간격 '+plan.gap+
          '%\n분할 '+plan.weight.filter(Boolean).join(' / ')+'%\n익절 '+plan.take.join(' / ')+'%'+
          (plan.hour?' · 장전 배수와 장중 패턴 반영':'')+
          (rounding.value==='ceil'?'\n올림 시 차수별 배정액을 초과할 수 있습니다. 운용금과 현금 한도는 유지됩니다.':''):'';
        results.replaceChildren();
        if(plan) recordBox(results,row,plan.id,add);
      };
      select.onchange();
      if(row.ticker==='005850' && !enabled) add(card,'small','OCI R4를 선택해도 에스엘의 기존 R3 모의 기록은 과거 기록에 남습니다.');
    } else {
      const toggle=button(actions,enabled?'평가금 조회 끄기':'평가금 조회 켜기',()=>save(enabled?'off':'on'));
      toggle.setAttribute('aria-label',name+' '+toggle.textContent);
      toggle.disabled=!local || !enabled && (!current || row.changed);
      if(enabled && !row.changed) button(actions,'평가금 갱신',()=>save('refresh')).disabled=!local;
      if(current && !row.changed) add(card,'p','첫 매수 · 운용금의 '+current.weight[0]+'%');
      if(current) recordBox(card,row,current.id,add);
      if(enabled && !e && !row.changed) add(card,'small',amounts?'저장된 평가금이 없습니다.':'계좌 금액은 로컬에서만 표시됩니다.');
      if(enabled && e && !row.changed) {
        const list=add(card,'dl');
        for(const [label,amount] of [['총평가금',won(e.equity)],['예수금',won(e.cash)],['주식 평가액',won(e.stock)],
          ['운용 기준액',won(e.capital)],['첫 매수 배정액',won(e.budget)],['조회 가격',won(e.price)],['미수 없는 한도',won(e.noMargin)+' · '+value(e.maxQty,'주')],
          ['예상 수량',value(e.quantity,'주')],['예상 매수액',won(e.amount)]]) {
          add(list,'dt',label);
          add(list,'dd',amount);
        }
        if(e.reconciled) add(card,'small','결제 전 예수금과 당일 거래·비용을 대조했습니다. 결제 예정액 '+won(e.settlement));
        if(e.excess>0) add(card,'strong','올림으로 첫 배정액보다 '+won(e.excess)+' 많습니다.','mi-warning');
        if(e.blocked) add(card,'strong',e.blocked==='DEBT'?'미수·신용 또는 대출 감지로 차단했습니다.':'계좌 자산이 일치하지 않습니다.','mi-warning');
        else if(!e.quantity) add(card,'strong',e.budget<e.price?'배정액이 1주 가격보다 적습니다.':'비용과 주문 한도 적용 후 1주 미만입니다.','mi-warning');
        add(card,'small',received(e.at)+' 조회 · 수량은 비용 반영, 매수액은 비용 제외');
        const age=now-Date.parse(e.at);
        if(age>=86400000) add(card,'strong','평가금이 하루 이상 지났습니다.','mi-warning');
        if(age>300000) add(card,'strong',ageText(age)+'에 저장한 값입니다. 지금 잔고와 수량은 평가금을 갱신해 확인하십시오.','mi-warning');
      }
    }
    const link=add(card,'a',editing?'모의 결과 보기 ↗':current?'고정 정책 보기 ↗':'정책 선택하기 ↗');
    link.href='#/'+(editing?'paper-policy':'live-policy')+'/'+ticker;
    if(editing && row===selected) card.scrollIntoView({block:'nearest'});
  }
}
