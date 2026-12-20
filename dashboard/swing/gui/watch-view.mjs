import {renderPaper} from './oci-view.mjs';
import {plot} from './mi-chart.mjs';

const value=(n,suffix='')=>Number.isFinite(n)?n.toLocaleString('ko-KR',{maximumFractionDigits:2})+suffix:'미확인';
const won=n=>value(n,'원'), pct=n=>value(n,'%');
const clock=t=>/^\d{6}$/.test(t)?t.slice(0,2)+':'+t.slice(2,4):'미확인';
const received=t=>Number.isFinite(Date.parse(t))
  ? new Date(Date.parse(t)+32400000).toISOString().slice(0,16).replace('T',' ')+' KST':'미확인';
const labels={'1m':'1분','5m':'5분','1d':'일봉','1w':'주봉'};
const signals={matched:'일치',no_match:'일치 없음',stale:'갱신 지연',insufficient:'표본 부족',
  no_data:'자료 없음',constant_query:'가격 변동 없음'};
const decision={ALLOW:'허용',WAIT:'대기',AVOID:'회피',INVALID:'검증 실패'};

export function renderWatch({watch:w,view,ticker},{add,panel,button}) {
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
    const tabs=add(card,'div',null,'controls'), graph=add(card,'div');
    let current;
    const show=interval=>{
      current?.disconnect();
      graph.replaceChildren();
      for(const entry of tabs.children) entry.setAttribute('aria-pressed',String(entry.value===interval));
      const chart=w.charts?.[interval];
      current=plot(add,graph,{series:interval,chart,date:chart?.[0]?.day},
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
  function companyView() {
    const c=w.company;
    if(!c) return add(panel('기업자료'),'p','확인된 기업자료가 없습니다. 종목별 승인 후 수집합니다.');
    const phase={reference:'공시 기준 자료',preopen:'장전 수집',late:'개장 후 수집'};
    const box=panel((phase[c.phase]??'기업자료')+' · '+(c.date??'일자 미확인'));
    add(box,'small','수신 '+received(c.received)+' · '+(c.status==='COMPLETE'?'수집 완료':'일부 자료 미확인'));
    const groups={company:'기업과 실적',markets:'시장과 위험',sector:'사업과 고객',policy:'정책과 공시'};
    for(const section of c.sections) {
      add(box,'h3',(groups[section.id]??'참고 자료')+(section.reference && c.phase!=='reference'?' · 기준 공시':''));
      add(box,'p',section.summary||'미확인');
      const refs=add(box,'div',null,'watch-refs');
      for(const ref of section.sources) {
        const el=add(refs,ref.link?'a':'span',(ref.title||ref.host)+(ref.date?' · '+ref.date:''));
        if(ref.link) { el.href=ref.link; el.target='_blank'; el.rel='noopener noreferrer'; }
      }
    }
  }
  if(view==='live-status') return priceView();
  if(view==='market-intelligence') {
    companyView();
    return priceView();
  }
  const s=w.simulation, d=w.diagnostic;
  add(hero,'p','관심종목 조회 전용입니다. 이 화면에서는 주문을 전송하지 않습니다.');
  if(view==='live-policy') {
    add(hero,'strong','등록된 실전투자 정책이 없습니다.');
    link(hero,'모의 결과 확인','paper-policy');
    return;
  }
  const candidate=s?.candidatePolicy==='R4'?'R4':'R3';
  if(s) {
    if(candidate==='R4') add(hero,'p','R4 · 장전에는 전날까지의 가격과 거래량만 사용했습니다. 장중에는 1분·5분 유사 패턴을 반영하고 현금과 보유 주식 평가액을 합쳐 주문 수량을 계산했습니다.');
    add(hero,'strong',(s.from??'—')+' ~ '+(s.to??'—')+' · 과거 장전 판단 '+s.completed+' / '+s.expected+'건');
    if(s.invalidDates?.length) add(hero,'p','장전 응답 '+s.completed+'건 중 유효 '+(s.completed-s.invalidDates.length)+'건 · 검증 실패일에는 신규 매수를 막았습니다. '+s.invalidDates.join(', '),'mi-warning');
    add(hero,'p','가격과 거래량으로 재구성한 과거 연구입니다. 당일 판단과 구분해 보십시오.');
    add(hero,'p',value(s.coverage.sessions,'거래일')+' · 관측된 분봉만 재생 · 공백 '+value(s.coverage.missingMinutes,'분'),'mi-warning');
  }
  if(view==='agentic-decision') {
    add(hero,'p','당일 자동 판단 자료는 없습니다.');
    if(s?.plans && candidate==='R4') {
      add(hero,'p','에이전트가 대기해도 R4는 지정가 주문을 허용합니다. 매수 회피와 고위험, 검증 실패 시에는 신규 매수를 막습니다.');
      table(panel('과거 장전 계획 · 최근 날짜순'),['거래일','의견','R4 매수','하락률'],
        s.plans.map(p=>[p.date,p.status==='INVALID'?'검증 실패':decision[p.action]??'—',p.status==='ALLOW'?'허용':'차단',
          p.status==='ALLOW'?pct(p.entryDip):'—']));
    } else if(s?.plans) table(panel('과거 장전 계획 · 최근 날짜순'),['거래일','진입 상태','진입 하락률'],
      s.plans.map(p=>[p.date,decision[p.status]??'미확인',pct(p.entryDip)]));
    return;
  }
  const names={'normal-fixed':'고정 Point B','normal-candidate':candidate+' 장중 비교',
    'stress-fixed':'Point B · 비용 상승','stress-candidate':candidate+' · 비용 상승',daily:'일봉 빠른 모의'};
  const runs=(w.runs??[]).map(run=>({...run,name:names[run.id],
    source:run.dailyOnly?
      run.prices[0].date+' ~ '+run.prices.at(-1).date+' · 일봉 '+run.observed+'개 중 30개 준비 · 1,000만 원, 1주 단위 복리. 시장은 상승장으로 가정하며 기업 필터는 적용하지 않습니다.':
      s.from+' ~ '+s.to+' · 저장 분봉 기준 · 공백 '+value(s.coverage.missingMinutes,'분')+
        ' · 마지막 관측가로 평가 · 체결가 차이 '+value(run.id.startsWith('stress-')?s.costs.stressSlipBps:s.costs.slipBps,'bp')}));
  if(w.archiveStatus==='UNVERIFIED') add(hero,'p','과거 원장 대조에 실패해 과거 성과를 숨겼습니다.','mi-warning');
  if(w.dailyStatus!=='COMPLETE') add(hero,'p',w.dailyStatus==='INSUFFICIENT'?
    '빠른 모의에 최소 일봉 32개가 필요합니다.':w.dailyStatus==='GAP'?
    '일봉 공백이 있어 빠른 모의를 보류했습니다.':'시세와 일치하는 빠른 모의 결과가 없습니다.','mi-warning');
  function results() {
    const box=panel(title+' · 모의투자');
    hero.before(box);
    box.dataset.watchPaper='1';
    const links=add(box,'div',null,'watch-jumps');
    for(const [label,target] of [['주가·체결','.trade-controls'],['누적 수익률','.trade-plot:last-child']])
      button(links,label+' ↓',()=>box.querySelector(target)?.scrollIntoView({block:'center'}));
    button(links,'모의 기준 ↓',()=>hero.scrollIntoView({block:'start'}));
    return box;
  }
  let journal;
  const observer=runs.length?renderPaper({add,button,panel:results,journalPanel:title=>journal=panel(title)},{ticker},null,runs):null;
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
      const grid=add(box,'div',null,'watch-pair');
      for(const [key,name] of [['fixed','고정 Point B'],['candidate',candidate+' 장중 비교']]) {
        const result=s[band][key];
        const item=add(grid,'div');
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
