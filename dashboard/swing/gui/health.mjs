import {missingReference,modes,preflightName,wayName} from './model.mjs';

const states = {ok:'정상',warn:'주의',error:'장애',unknown:'미확인',wait:'대기',info:'참고'};
const titles = {
  tailscale:'Tailscale · 조회 웹', mcp:'MCP · 인증 및 관심종목 조회', services:'WSL 서비스 및 예약', disk:'디스크 여유', storage:'DB 무결성 · 백업', gui:'대시보드 API',
  db1:'DB1 일봉', watch:'관심종목 시세', archive:'시황 보관소 · OCI 차트', schedule:'장전 작업 예약',
  firstAuth:'한투 인증', firstNxt:'이뮨온시아 · 424870', firstBalance:'실계좌 잔고 조회',
  nxt:'08:30 이뮨온시아 · 424870', auth:'한국투자증권 인증', account:'실계좌 잔고 조회',
  '034830':'한국토지신탁', '012800':'대창', '009270':'신원', '010060':'OCI홀딩스',
  close010060:'OCI 종가 대조', close005850:'에스엘 종가 대조',
  collect:'거시 · 기업 자료', company:'에스엘 기업 자료', verify:'원본 검증', decision:'AI 모의 판단',
  paper010060:'OCI 선택 모의', paper005850:'에스엘 선택 모의', paper005930:'삼성전자 선택 모의',
  early:'판단 전 사전 점검', r3:'R3 비교', r4:'R4 모의 정책', final:'장전 최종 대조', bars:'OCI 장중 분봉 수신', research:'연구 3종목 · 분봉, 일봉, 장전 제목',
};
const help = {
  checked:'검사를 통과했습니다.', timeout:'응답이 지연됐습니다. 서비스 연결을 확인하십시오.',
  invalid:'응답 형식 또는 필수 값이 맞지 않습니다. 원본을 확인하십시오.',
  offline:'연결에 실패했습니다. 서비스와 접근 권한을 확인하십시오.',
  identity:'종목이나 응답 대상이 다릅니다. 요청 코드를 대조하십시오.',
  restricted:'거래 제한 또는 시장 경고가 있습니다. 거래소 공지를 확인하십시오.',
  price:'가격 범위 또는 호가 단위가 다릅니다. 기준가를 확인하십시오.',
  emptyBook:'호가가 비어 있습니다. 거래 시간과 거래 상태를 확인하십시오.',
  staleBook:'호가 시각이 장전 검사 범위를 벗어났습니다. 수신 시각을 확인하십시오.',
  nxtQuote:'NXT 프리마켓 시세와 양방향 호가를 확인했습니다. 주문은 전송하지 않았습니다.',
  quote:'일봉과 호가를 조회하고 지정가 1주를 계산했습니다. 주문은 전송하지 않았습니다.',
  unconfigured:'조회 전용 계좌가 미설정입니다. WSL에서 ~/.local/bin/prism-health-account 를 실행하십시오.', incomplete:'필요한 자료가 부족합니다. 수집 내역을 확인하십시오.',
  balance:'잔고를 조회했습니다. 종목별 매수 가능 금액은 점검 대상에서 제외했습니다.',
  cash:'1주 매수 가능 금액 또는 수량이 부족합니다.', auth:'증권사 인증부터 확인하십시오.',
  service:'중지된 서비스 또는 예약이 있습니다. WSL 실행 상태를 확인하십시오.',
  integrity:'DB 무결성이나 거래일 달력을 점검하십시오.', backup:'백업 시각과 파일 검증 결과를 확인하십시오.',
  sync:'최근 시세가 없습니다. 동기화 종료 결과를 확인하십시오.',
  close:'일봉과 정규장 마감 체결이 다릅니다. 종가 기준 판단을 보류하십시오.',
  partial:'자료가 일부 빠져 있습니다. 조회 기준일과 수집 범위를 대조하십시오.',
  sessions:'정규장 마감 체결과 애프터마켓 마지막 분봉을 따로 확인했습니다. 일봉은 19:59 체결가와 일치합니다.',
  history:'최신 이동평균은 정상입니다. 이력 초반에는 계산에 필요한 거래일이 부족합니다.',
  closeWait:'시간외 거래 때문에 증권사 일봉의 종가가 아직 확정되지 않았습니다. 다음 거래일 07:18에 확인해 저장합니다.',
  settling:'장 마감 뒤 정리 중입니다. 종가는 시간외 거래가 끝난 뒤, 시황 보관소는 16:55 작업에서 채웁니다. 17:00이 지나도 끝나지 않으면 주의로 바뀝니다.',
  archiveChart:'연속매매 기준 차트는 최신입니다. 재구성 자료이며 시황 전체는 일부 미확인입니다.',
  earlyHold:'판단 전에 확인되지 않은 항목이 있습니다. 자동화는 그대로 유지됩니다.',
  warmup:'지표 계산에 필요한 과거 자료가 부족합니다.',
  schedule:'예약과 오늘 날짜를 확인하십시오.', missing:'당일 결과를 확인할 수 없습니다. 실행 기록을 확인하십시오.',
  hold:'장전 대조를 통과하지 못했습니다. 종가와 모의 원장을 확인하십시오.',
  waiting:'오늘 검사 시각까지 대기합니다.', closed:'휴장일입니다. 다음 거래일에 확인합니다.',
  space:'남은 공간이 적습니다. 5GB 아래로 내려가면 새로 사지 않습니다. C 드라이브에서 쓰지 않는 파일을 지우십시오.',
};
// A job that failed while every service and timer still runs needs no look at WSL.
const explain=r=>r.reason==='service'&&r.values?.failedJobs?.length&&r.values.count===r.values.total
  ?'예약 작업의 마지막 실행이 실패했습니다. 다음 실행이 성공하면 이 표시가 사라집니다.':help[r.reason];
const severity=['error','warn','unknown'];
export function healthTally(data) {
  if (data?.system) {
    const {state,counts}=data.system;
    const parts=severity.filter(key=>counts[key]>0).map(key=>states[key]+' '+counts[key]+'건');
    if(state==='unknown'&&parts.length>1)return {state,text:'시스템 미확인',note:'아래에 저장된 점검 결과를 표시합니다.'};
    return {state,text:'시스템 '+(parts.join(' · ')||states[state]||'미확인'),note:''};
  }
  // Compatibility for older snapshots without a shared verdict.
  if (!data?.rows || data.stale) return {state:'unknown',text:'시스템 미확인',note:''};
  const rows = Object.entries(data.rows).filter(([,row]) => !row.recoveredAt);
  const count = state => rows.filter(([,row]) => row.state === state).length;
  const faults = count('error'), warnings = count('warn');
  const empty = rows.filter(([,row]) => row.reason === 'emptyBook');
  // The server also reports a fault when too few penny quotes passed. Empty books alone are not one.
  const quotes = ['034830','012800','009270'].map(id => data.rows[id]).filter(row => row && row.state !== 'ok');
  const expected = !faults && quotes.length > 0 && quotes.every(row => row.reason === 'emptyBook');
  const state = data.state === 'error' && expected ? 'warn' : data.state;
  const parts = [state === 'error' ? '장애'+(faults ? ' '+faults+'건' : '') : '', warnings ? '주의 '+warnings+'건' : ''].filter(Boolean);
  return {state, text:'시스템 '+(parts.join(' · ') || states[state] || '미확인'),
    note:empty.length ? '장 시작 전 빈 호가 '+empty.length+'건은 거래가 없으면 생길 수 있는 상태이며 장애로 세지 않습니다.' : ''};
}

function clock(s) {
  const ms=Date.parse(s);
  if(!Number.isFinite(ms))return '미확인';
  return new Date(ms+32400000).toISOString().slice(5,19).replace('T',' ');
}
const won = n => Number.isFinite(n) ? n.toLocaleString('ko-KR')+'원' : '미확인';

function summary(id, {values:v, state, reason, recoveredAt}) {
  if (recoveredAt) return recoveredAt.slice(11,16)+' 복구';
  if (reason === 'unconfigured') return '조회 미설정';
  if (reason === 'sessions') return '시간대 확인';
  if (reason === 'close') return won(v.price)+' / '+won(v.regular);
  if ((id === 'nxt' || id === 'firstNxt') && state === 'ok') return won(v.price);
  if (v.limit) return won(v.limit);
  if (v.total) return v.count+'/'+v.total+(v.labWaiting?' · 대기 1':'');
  if (v.free != null) return v.free+' GB';
  if (reason === 'closed') return '휴장';
  if (v.day) return v.day.slice(5);
  return states[state];
}

const labels={OK:'정상',UNKNOWN:'미확인',FAILED:'실패',WAIT:'예정',RUNNING:'진행 중',INCOMPLETE:'원본 불완전',
  NO_PLAN:'계획 없음',UNVERIFIED:'검증 보류',PREOPEN:'장전',INTRADAY:'장중',MARKED:'마감',CLOSED:'휴장',
  STALE:'지연',CLOSE:'종가 미확인',PARTIAL:'일부 누락',WARN:'주의',HOLD:'보류',ERROR:'오류',PRICE_ONLY:'가격만 사용',
  COLLECTED:'수집 완료',VERIFIED:'검증 완료',PAPER_READY:'계획 작성',ALREADY_SAVED:'저장됨',PAPER_CHECKED:'통과'};
const names={'010060':'OCI홀딩스','005850':'에스엘','005930':'삼성전자','010120':'LS ELECTRIC'};
const firstStep={price:'시세',collect:'수집',verify:'검증',plan:'장전 판단',book:'정기 원장'};
const pipeline=(code,step)=>'/gui/pipelines.html#'+({price:'sync',collect:'collect',verify:'verify',book:'selected',
  plan:({'010060':'decision','005850':'slPlan','005930':'samsungPlan'})[code]}[step]||'health');
const tone=s=>['OK','PREOPEN','INTRADAY','MARKED'].includes(s)?'ok':s==='FAILED'?'error':
  ['UNKNOWN','CLOSED','WAIT','RUNNING'].includes(s)?'unknown':'warn';
const orders={SCHEDULED:'실주문 예약',UNKNOWN:'실주문 예약 미확인',RUNNING:'실주문 확인 중',REVIEW:'실주문 잔량 확인 필요',
  ROUND_TRIP_CONFIRMED:'왕복 체결 확인 기록',ROUND_TRIP_EARLY_FILL:'조기 체결 · 정정 확인 필요',BUY_UNFILLED:'매수 미체결'};
function summaryText(s) {
  if(!s||s.phase==='UNKNOWN')return '모의 미확인';
  if(s.phase==='CLOSED')return '휴장';
  const title=s.phase==='PLAN'?'장전 계획':labels[s.phase]+' 원장';
  if(s.waiting===s.total)return title+' 예정';
  const info=s.unknown?'미확인 '+s.unknown:s.running?'진행 중 '+s.running:s.waiting?'예정 '+s.waiting:'';
  return title+' '+(s.ready==null?'미확인':s.ready+'/'+s.total+(info?' · '+info:''));
}
const orderText=r=>(orders[r?.state]||orders.UNKNOWN)+(r?.state==='SCHEDULED'?' '+clock(r.scheduledAt):'');
// Keep the requirements aligned with projectHealth in swing-health.mjs.
function readinessIssues(d){
  const rows=d.rows??{},selected=!!rows.paper010060;
  const required=['010060','auth','034830','012800','009270','services','disk','storage','gui','watch',
    'schedule','close010060','collect','verify','decision',...(selected?['paper010060']:['r3','r4']),'final'];
  return [...required.filter(id=>rows[id]?.state!=='ok'),
    ...(rows.bars&&['ok','wait'].includes(rows.bars.state)?[]:['bars'])]
    .map(id=>({id,row:rows[id]}));
}
export function readiness(d){
  return '모의 '+paperState(d);
}
function paperState(d){
  if(d.stale||d.calendarUnknown)return '미확인';
  if(!d.session)return '휴장';
  if(d.paperReady)return '통과';
  const issues=readinessIssues(d);
  if(!issues.length)return '보류 · 점검 결과 미확인';
  const waiting=d.rows?.final?.state==='wait'&&issues.every(({row})=>row?.state==='wait');
  const empty=issues.filter(({row})=>row?.reason==='emptyBook');
  const labels=(empty.length>1?issues.filter(i=>!empty.includes(i)):issues)
    .map(({id,row})=>row?.reason==='emptyBook'?(titles[id]||'종목')+' 장전 호가 없음':titles[id]||'점검');
  if(empty.length>1)labels.push('개장 전 빈 호가 '+empty.length+'건');
  return (waiting?'대기':'보류')+' · '+labels.slice(0,2).join(' · ')
    +(labels.length>2?' 외 '+(labels.length-2)+'건':'');
}
// A closed day that the calendar confirmed. Nothing runs, so its empty records are no news.
const resting=d=>!!d&&!d.stale&&!d.calendarUnknown&&d.session===false;
// The morning check says nothing new once every paper book of the day has been written.
export function headline(d){
  if(resting(d))return '휴장';
  const s=d?.paperSummary,done=['INTRADAY','MARKED'].includes(s?.phase)&&s.total>0&&s.ready===s.total;
  return summaryText(s)+(d&&!done?' · OCI '+readiness(d):'');
}
function showSystem(add,body,{groups,oci,indicators},opened,closed){
  function details(key,label,value,state,lines){
    const item=add(body,'details');
    const head=add(item,'summary');
    head.dataset.check=key;
    head.dataset.state=state;
    add(head,'span',label);
    add(head,'b',value);
    add(item,'p',lines.join('\n'));
    item.open=opened.has(key);
    item.ontoggle=()=>{if(item.isConnected)item.open?opened.add(key):opened.delete(key);};
  }
  const active=groups.filter(g=>g.state!=='info');
  if(active.length)add(body,'h3','원인별 점검 결과');
  for(const g of active){
    const rowNames=g.rows.map(id=>titles[id]).filter(t=>t&&!g.label.includes(t));
    const line=add(body,'div',null,'health-cause');
    line.dataset.state=g.state;
    add(line,'b',states[g.state]);
    add(line,'span',g.label);
    if(rowNames.length||g.at)add(line,'small',[...rowNames,g.at&&clock(g.at)].filter(Boolean).join(' · '));
  }
  const history=groups.filter(g=>g.state==='info');
  if(history.length)details('history','참고 기록',history.length+'건','info',
    history.map(g=>g.label+(g.at?' · '+clock(g.at):'')));
  if(indicators){
    const entries=Object.entries(indicators);
    const names={NASDAQCOM:'나스닥',SP500:'S&P 500',VIXCLS:'VIX',DEXKOUS:'원달러',DGS2:'미 국채 2년',
      DGS10:'미 국채 10년',CPIAUCSL:'소비자물가',UNRATE:'실업률',DFEDTARU:'미 기준금리 상단'};
    const issue=groups.find(g=>g.id==='fred');
    details('fred','시장 지표 · 출처와 수신 시각','미국 관측일 기준',issue?.state||'info',
      ['지수는 미국 일별 종가입니다. 발표 대기는 직전 미국 평일 기준이며 휴장일은 반영하지 않습니다.',
      ...entries.map(([id,r])=>[names[id.slice(5)]||id,r.latest||'관측일 미확인',
        r.source?r.source+(r.fallback?' 대체 자료':''):r.latest?'FRED':null,
        r.received?'수신 '+clock(r.received)+' KST':'수신 미확인',
        r.error?'수집 실패':r.delayed?'수집 지연':r.awaiting?'발표 대기':null].filter(Boolean).join(' · '))]);
  }
  if(!oci)return;
  const {feed:f,executor:e,preflight:p,ledger:l,alert:a}=oci;
  add(body,'h3','OCI홀딩스 · 실시간 시세와 실주문 준비');
  // The records of a closed day are empty on purpose. One that is not still gets its rows.
  if(closed&&f.state==='wait'&&e.state==='wait'&&!e.at&&!p.at)
    return add(body,'p','휴장일이라 실시간 시세, 주문 실행기, 사전점검은 쉽니다.','health-note');
  const status=(value,yes,no)=>value==null?'미확인':value?yes:no;
  details('oci-feed','실시간 시세',states[f.state],f.state,[
    '연결 '+status(f.connected,'정상','끊김')+' · 호가 '+status(f.depth,'확인','없음'),
    '시세 수신 '+clock(f.receivedAt)+' · 마지막 체결 '+clock(f.tradeAt),
    '변동성 완화장치 '+status(f.vi,'발동','미발동')+' · 거래 정지 '+status(f.halted,'해당','없음')]);
  details('oci-executor','주문 실행기',states[e.state]+' · '+(modes[e.mode]||'모드 미확인'),e.state,[
    '기록 '+clock(e.at)+' · '+({r4:'R4',r5:'R5',r6:'R6',r7:'R7',a1:'A1',r10:wayName('r10','010060'),'one-share-test':'1주 시험'}[e.policy]||'정책 미확인'),
    '잔고 대조 '+status(e.reconciled,'일치','불일치')+' · 당일 승인 '+status(e.armed,'확인','없음'),
    '원장 오류 '+(l.errors==null?'미확인':l.errors+'건')+' · 미해결 '+status(l.unresolved,'있음','없음'),
    ...(l.lastErrorAt?['최근 오류 '+clock(l.lastErrorAt)]:[]),
    '시험 알림 전송 '+status(a.delivered,'확인','실패')+(a.at?' · '+clock(a.at):'')]);
  const checks=ids=>ids.map(id=>preflightName(id)||'기타 항목').join(', ');
  details('oci-preflight','실주문 사전점검',({GO:'통과 기록',NO_GO:'실행 금지'}[p.decision]||'미확인'),
    p.decision==='NO_GO'?'warn':'unknown',[
      '기록 '+clock(p.at)+(p.passed!=null?' · '+p.passed+'/'+p.total+' 통과':''),
      ...(p.failed.length?['실패 · '+checks(p.failed)]:[]),
      ...(p.unknown.length?[p.unknown.length===p.total?'전체 '+p.total+'개 항목 미확인':'미확인 · '+checks(p.unknown)]:[]),
      '저장된 점검 결과입니다. 현재 주문 가능 여부는 별도로 확인해야 합니다.']);
}

export function titleSummary(rows,alternate){
  const label=alternate?'대체 참고 자료':'참고 자료';
  return ['08:33 한투(KIS) 뉴스 제목 · '+label,...Object.entries(names).filter(([code])=>code in rows).map(([code,name])=>{
    const row=rows[code];
    if(!row)return name+' · 수집 미확인';
    const n=row.count+'건';
    const quality={OK:'양호',THIN:'부족',MISSING:'없음'}[row.quality];
    return name+' · '+n+' · '+quality+' ('+row.quality+') · 자료 수신 '+clock(row.receivedAt);
  })];
}

function showEvidence(add,body,data,panel,opened){
  const {orderSchedule:r,paperSummary:s,calendar,oci}=data;
  if(r?.state!=='EXPIRED'){
    const alert=add(body,'section',null,'order-alert');
    add(alert,'a',orderText(r)+' ↗').href='/gui/pipelines.html#penny';
    add(alert,'p',(r?.ticker?'한국토지신탁 · '+r.ticker+' · '+r.quantity+'주\n':'')+
      (r?.scheduledAt&&r.state!=='SCHEDULED'?'등록 시각 '+clock(r.scheduledAt)+'\n':'')+
      '예약 조회 '+clock(r?.checkedAt)+(r?.startedAt?' · 시작 '+clock(r.startedAt):'')+(r?.eventAt?' · 기록 '+clock(r.eventAt):'')+
      '\n모의 보류와 별개로 실행될 수 있습니다.');
  }
  if(data.system)showSystem(add,body,data.system,opened,resting(data));
  if(data.system?.kisTitles){
    const [heading,...rows]=titleSummary(data.system.kisTitles,!data.stale&&['FAILED','PARTIAL'].includes(oci?.collect));
    add(body,'h3',heading);
    const none=resting(data)&&!Object.values(data.system.kisTitles).some(Boolean);
    for(const row of none?['휴장일에는 받지 않습니다.']:rows)add(body,'p',row,'health-note');
    if(!none)add(body,'p','한국 시간 기준입니다. 모의 판단과 매매에는 사용하지 않습니다.','health-note');
  }
  if(!s)return;
  add(body,'h3',resting(data)?'종목별 자료 · 휴장':summaryText(s)+' · OCI '+readiness(data));
  const table=add(body,'section',null,'evidence');
  const keys=Object.keys(names).filter(code=>data.symbols[code]);
  const header=add(table,'div',null,'evidence-row');
  for(const t of ['종목','시세','계획','원장'])add(header,'small',t);
  for(const code of keys){
    const a=data.symbols[code], {plan:p,book:b,price:q}=a;
    const item=add(table,'details');
    const head=add(item,'summary',null,'evidence-row');
    const key='symbol'+code;
    head.dataset.check=key;
    add(head,'strong',names[code]);
    for(const st of data.stale?['UNKNOWN','UNKNOWN','UNKNOWN']:[q.state,p.state,b.state]){
      const el=add(head,'span',labels[st]);el.dataset.state=tone(st);
    }
    const line=(k,v)=>k+' '+(v??'미확인');
    const yn=v=>v==null?'미확인':v?'확인':'미통과';
    const lines=[code+' · '+(b.policy?b.policy.toUpperCase()+' · 변경 '+b.revision:'정책 미확인'),
      '판단 완료 '+clock(p.completed),'정기 시도 '+clock(b.attemptAt)+' · 최근 정상 '+clock(a.lastOk),
      '원장 시세 '+clock(b.asOf),'시세 수신 '+clock(q.asOf)+' · 종가 '+yn(q.closeVerified),
      line('일봉',q.daily)+' · 마지막 분봉 '+(q.minuteDay&&q.last?q.minuteDay+' '+q.last.slice(0,2)+':'+q.last.slice(2,4):'미확인'),
      line('기준일 공백',q.dueGaps)+' · '+line('당일 공백',q.dayGaps)+' · '+line('누적',q.gaps)];
    if(code==='010060')lines.push('수집 '+labels[oci.collect]+' · 검증 '+labels[oci.verify]+' · 판단 '+labels[oci.decision],
      '당일 자료 '+(oci.today==null?'미확인':oci.today+'/7')+' · FRED '+yn(oci.fred)+' · 자료 일치 '+yn(oci.match),
      '최종 '+labels[oci.final]+(oci.failed.length?' · 미통과 '+oci.failed.map(k=>({collect:'수집',verified:'검증',paper:'판단',selected:'선택 원장',inventory:'잔고 대조',minute:'분봉',daily:'일봉',regular_close:'종가',fresh:'수신',integrity:'무결성',patterns:'패턴'})[k]||k).join(', '):''));
    add(item,'p',lines.join('\n'));
    const ai=add(item,'a','판단 내역 ↗');
    ai.href='#/agentic-decision/'+code;
    ai.onclick=()=>panel.close();
    add(item,'a','실행 기록 ↗').href=pipeline(code,a.first||'book');
    item.open=opened.has(key);
    item.ontoggle=()=>{if(item.isConnected)item.open?opened.add(key):opened.delete(key);};
  }
  for(const code of keys){
    const a=data.symbols[code];
    if(!a.first||data.stale||!data.session)continue;
    const msg=a.first==='plan'&&a.book.state==='NO_PLAN'?'계획 없음':
      labels[({price:a.price.state,book:a.state,plan:a.plan.state})[a.first]||oci[a.first]];
    add(body,'a',names[code]+' · '+firstStep[a.first]+' '+msg+' ↗','evidence-link').href=pipeline(code,a.first);
  }
  add(body,'p','다음 확인 '+clock(data.nextCheck)+' KST'+(calendar?.next?'\n다음 거래일 '+calendar.next:''),'health-note');
  const checkpoints=Object.entries(data.checkpoints);
  if(checkpoints.length){
    const box=add(body,'details');
    const title=add(box,'summary','오늘의 첫 점검 기록');
    title.dataset.check='points';
    const names={prices:'시세',plans:'장전 판단',account:'계좌 조회',early:'사전 검사',preopen:'장전 원장',final:'최종 검사',intraday:'장중 원장',close:'마감 원장'};
    add(box,'p',checkpoints.map(([k,v])=>v.at.slice(11,19)+' '+names[k]+' · '+labels[v.state]+
      (v.total&&v.count!=null?' '+v.count+'/'+v.total:'')+(v.recoveredAt?' → '+v.recoveredAt.slice(11,19)+' 복구':'')).join('\n'));
    box.open=opened.has('points');
    box.ontoggle=()=>{if(box.isConnected)box.open?opened.add('points'):opened.delete('points');};
  }
}

export function mountHealth(add) {
  const $ = selector => document.querySelector(selector);
  const toggle = $('#health-toggle');
  if (!toggle) return;
  const panel = $('#health'), body = $('#health-body'), refresh = $('#health-refresh');
  const opened = new Set(), choices = new Map();
  let pending = false;

  function paint(data) {
    const {state,text,note} = healthTally(data);
    toggle.dataset.state = state;
    const accountOnly = !data?.system && !data?.stale && state === 'unknown' && data?.rows?.account.reason === 'unconfigured'
      && Object.entries(data.rows).every(([id,row]) => id === 'account' || ['ok','wait'].includes(row.state));
    const label = accountOnly ? '계좌 미설정' : text;
    const title=$('#stage-status');
    title.replaceChildren();
    const mcp=data?.stale?'unknown':data?.rows?.mcp?.state??'unknown';
    const web=data?.rows?.tailscale?.state??'unknown';
    const checkedAt=data?.system?.at??data?.at;
    add(title,'span',label);
    add(title,'small',(checkedAt?checkedAt.slice(11,16)+' KST · ':'')+headline(data));
    // Both rows are always in the dialog. They come up here only when one of them needs a look.
    if([web,mcp].some(state=>state!=='ok'))add(title,'small','웹 '+states[web]+' · 내부 MCP '+states[mcp]);
    if(data?.orderSchedule?.state!=='EXPIRED')add(title,'span',orderText(data?.orderSchedule),'order-line');
    const scroll=panel.scrollTop;
    const focused = document.activeElement?.dataset?.check;
    body.replaceChildren();
    if (!data) {
      add(body,'p','점검 결과가 없습니다. 점검 서비스와 연결을 확인하십시오.','health-note');
      return;
    }
    const banner = add(body,'div',null,'health-banner');
    banner.dataset.state = state;
    add(banner,'strong',label);
    add(banner,'span',clock(checkedAt)+' KST');
    if(data.stale)add(body,'p','저장된 검사 결과가 오래됐습니다.','health-note');
    if(note) add(body,'p',note,'health-note');
    add(body,'p',(data.calendarUnknown||data.stale?'거래일 미확인':data.session?'거래일':'휴장일')+(state==='ok'?' · 확인하실 문제가 없습니다':'')+' · 이 화면은 조회 전용입니다.','health-note');
    showEvidence(add,body,data,panel,opened);
    const references=new Set(data.system?.groups.filter(g=>g.state==='info').flatMap(g=>g.rows));
    function group(label, ids) {
      if (data.rows.paper010060 && ids.includes('r3')) {
        ids=ids.flatMap(id=>id==='r3'?['paper010060','paper005850','paper005930']:id==='r4'?[]:[id]);
      }
      // A group without a fault stays one line. A fault opens it, and a choice of the reader stays.
      const rows=ids.map(id=>data.rows[id]).filter(Boolean), calm=rows.every(r=>r.recoveredAt||['ok','wait'].includes(r.state));
      const key='group:'+ids[0], fold=add(body,'details',null,'health-group'), top=add(fold,'summary');
      const waiting=rows.filter(r=>!r.recoveredAt&&r.state==='wait').length;
      top.dataset.check=key;
      top.dataset.state=calm?waiting===rows.length?'wait':'ok':data.stale?'unknown':['error','warn','unknown'].find(s=>rows.some(r=>!r.recoveredAt&&r.state===s))??'unknown';
      add(top,'span',label);
      add(top,'b',!calm?'확인 필요':waiting===rows.length?resting(data)?'휴장':'대기 '+waiting:'정상 '+(rows.length-waiting)+(waiting?' · '+(resting(data)?'휴장 ':'대기 ')+waiting:''));
      fold.open=choices.get(key)??!calm;
      fold.ontoggle=()=>{if(fold.isConnected&&fold.open!==(choices.get(key)??!calm))choices.set(key,fold.open);};
      if (focused === key) top.focus({preventScroll:true});
      for (const id of ids) {
        const r = data.rows[id];
        if (!r) continue;
        const v = r.values;
        const item = add(fold,'details');
        const head = add(item,'summary');
        head.dataset.state = r.recoveredAt ? 'ok' : references.has(id) ? 'info' : r.state;
        head.dataset.check = id;
        const pennyAccount = id === 'account' && v.total === 3;
        add(head,'span',pennyAccount ? '실계좌 · 동전주 1주 매수 가능' : titles[id]);
        add(head,'b',references.has(id) ? '참고' : summary(id,r));
        const actual=data.oci?.[id];
        const lines = [actual && actual!=='UNKNOWN' ? labels[actual]+' · 저장된 작업 결과입니다.' : states[r.state]+' · '+explain(r)];
        if(actual && actual!=='UNKNOWN')head.lastElementChild.textContent=labels[actual];
        if (id === 'collect' && r.reason === 'partial') lines.push(missingReference(v.missing));
        if (r.recoveredAt) lines.push(r.recoveredAt.slice(11,16)+' 재검사에서 정상으로 확인했습니다.');
        if (id === 'mcp') lines.push('로컬 HTTPS 인증과 조회 전용 도구 4개, 관심종목 응답을 점검합니다. 외부 연결과 증권사 조회는 검사하지 않습니다.');
        if ((id === 'nxt' || id === 'firstNxt') && r.state === 'ok') lines.push('매수 1호가 '+won(v.bid)+' · 매도 1호가 '+won(v.ask));
        if (v.labWaiting) lines.push('매매 방법 모의 비교는 모자란 분봉을 기다립니다. 다음 실행에서 이어 계산합니다.');
        if (pennyAccount) lines.push('한국토지신탁 · 대창 · 신원 각 1주 기준입니다. OCI홀딩스는 시세와 모의 판단만 확인합니다.');
        if (v.continuous) lines.push('15:19 연속매매 '+won(v.continuous));
        if (r.reason === 'sessions' || r.reason === 'close')
          lines.push('정규장 종가 '+won(v.regular)+(r.reason === 'sessions' ? ' · 19:59 체결 및 일봉 ' : ' · 일봉 ')+won(v.price));
        if (v.limit) lines.push(id+' · '+v.day+' 일봉 · 호가 단위 '+won(v.unit));
        if (v.day && !v.limit) lines.push('자료 기준 '+v.day+(v.minute ? ' '+String(v.minute).padStart(6,'0').slice(0,4).replace(/(..)(..)/,'$1:$2') : ''));
        if (id === 'tailscale') lines.push('웹 인증 요구와 MCP 차단을 HTTPS로 점검합니다. 휴대폰 연결은 별도로 확인합니다.');
        lines.push('확인 '+clock(r.at)+(Number.isFinite(r.ms)?' · '+r.ms+'ms':''), '최근 정상 '+clock(r.lastOk));
        add(item,'p',lines.join('\n'));
        if (id === 'tailscale' && v.host) {
          const url = 'https://'+v.host+'/';
          const field = add(item,'input');
          field.readOnly = true;
          field.setAttribute('aria-label','웹 주소');
          field.value = url;
          field.style.cssText = 'width:65%;font-size:12px;margin:5px';
          const copy = add(item,'button','웹 주소 복사');
          copy.onclick = async () => {
            try { await navigator.clipboard.writeText(url); copy.textContent='복사 완료'; }
            catch { field.select(); copy.textContent='선택한 주소 복사'; }
          };
        }
        item.open = opened.has(id);
        item.ontoggle = () => {
          if (item.isConnected) item.open ? opened.add(id) : opened.delete(id);
        };
        if (focused === id) head.focus({preventScroll:true});
      }
    }
    group('OCI 모의 준비'+(resting(data)?'':' · '+paperState(data)), ['close010060','010060']);
    if(!data.stale&&data.session&&!data.paperReady){
      const issues=readinessIssues(data);
      if(issues.length){
        add(body,'p','보류 항목','health-note');
        const list=add(body,'ul');
        for(const {id,row} of issues)add(list,'li',(titles[id]||'점검')+' · '+(states[row?.state]||'미확인')
          +(row?.reason==='emptyBook'?' · 장전 호가 없음':row&&help[row.reason]?' · '+explain(row):''));
      }
    }
    if (data.rows.firstNxt) group('08:05 1차 점검 · 조회 전용', ['firstAuth','firstNxt','firstBalance']);
    if (data.rows.nxt) group('NXT 장전 시세 · 조회 전용', ['nxt']);
    group('동전주 시세'+(resting(data) ? '' : data.sampled ? ' · '+data.count+'/3 통과' : ' · 미검증'), ['034830','012800','009270','auth','account']);
    group('프로그램 및 데이터', ['tailscale','services','mcp','disk','storage','gui','db1','watch','archive','close005850']);
    group('자동화 및 판단', ['schedule','collect','company','verify','early','decision',...(data.calendar?[]:['r3','r4']),'final','bars']);
    add(body,'p','화면은 1분마다 갱신됩니다. 새로고침은 저장된 결과만 읽습니다.','health-note');
    if(focused)body.querySelector('[data-check="'+focused+'"]')?.focus({preventScroll:true});
    panel.scrollTop=scroll;
  }

  async function load() {
    if (pending) return;
    pending = refresh.disabled = true;
    try {
      const res = await fetch('/api/gui/v1/health', {cache:'no-store',signal:AbortSignal.timeout(5000)});
      paint(res.ok ? await res.json() : null);
    } catch { paint(null); }
    finally { pending = refresh.disabled = false; }
  }
  toggle.onclick = () => { panel.showModal(); load(); };
  $('#health-close').onclick = () => panel.close();
  refresh.onclick = load;
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
  setInterval(() => { if (!document.hidden) load(); }, 60000);
  load();
}
