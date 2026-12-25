// The policies that run side by side on paper. Read only: this page never chooses or starts one.
const unknown='미확인', ENOUGH=30;
const pct=n=>Number.isFinite(n)?n.toFixed(2)+'%':unknown, signed=n=>(n>0?'+':'')+pct(n);
const count=n=>Number.isFinite(n)?n.toLocaleString('ko-KR')+'건':unknown;
const short=day=>day?day.slice(2).replaceAll('-','.'):unknown;
const tone=n=>n>0?'is-up':n<0?'is-down':'';
const blocked={NO_RANGE:'최근 변동폭을 계산할 자료가 모자라 사지 않습니다',NO_MEAN:'200일 평균을 확인하지 못해 새로 사지 않습니다',
  BELOW_MEAN:'전날 종가가 200일 평균 아래라 새로 사지 않습니다',NO_BUY_DATE:'매수 금지일이라 새로 사지 않습니다',
  NO_PLAN:'아침 계획이 없어 사지 않습니다',AI_WAIT:'AI가 새 매수를 막았습니다'};

export function planLine(next,today) {
  if(next?.reason==='MORNING') return '오늘 매수 간격 · 거래일 아침에 AI가 정합니다.';
  if(!Number.isFinite(next?.first)) return '다음 매수 간격 · '+(blocked[next?.reason]??unknown)+'.';
  const day=next.date===today?'오늘':short(next.date);
  return day+' 매수 간격 · 전날 기준가에서 첫 매수 -'+pct(next.first)+', 마지막 매수 -'+pct(next.last)+
    (next.allow?'':' · '+(blocked[next.reason]??unknown));
}

export function gapLine(gap) {
  if(!gap) return '이 종목은 AI가 매수 간격을 정하지 않아 비교할 값이 없습니다.';
  if(!gap.through) return '아직 비교할 날이 없습니다. '+(gap.from?short(gap.from)+'부터 셉니다.':'등록한 다음 거래일부터 셉니다.');
  const {ai,fixed}=gap, trades='끝난 거래 AI '+count(ai.count)+', 고정 '+count(fixed.count);
  const known=[ai.count,fixed.count].every(Number.isFinite);
  return short(gap.from)+' ~ '+short(gap.through)+' · AI '+signed(ai.net)+', 고정 '+signed(fixed.net)+' · 차이 '+
    (Number.isFinite(ai.net-fixed.net)?signed(ai.net-fixed.net)+'p':unknown)+' ('+trades+'). '+
    (!known?'거래 수를 확인하지 못했습니다.':Math.min(ai.count,fixed.count)<ENOUGH?'거래가 '+ENOUGH+'건이 안 되어 아직 판단할 수 없습니다.':
      '거래가 '+ENOUGH+'건을 넘었습니다. 수익률 차이만으로 정하지 말고 손익비와 낙폭을 함께 보십시오.');
}

function results(add,box,rows) {
  const heads=['기간','수익률','승률 · 건수','평균 이익','평균 손실','손익비','최대 낙폭','지금','계산한 날'];
  const table=add(box,'table',null,'result-table'), head=add(add(table,'thead'),'tr');
  for(const name of heads) add(head,'th',name).setAttribute('scope','col');
  const body=add(table,'tbody');
  for(const [name,tag,r] of rows) {
    const line=add(body,'tr'), title=add(line,'th',name);
    title.setAttribute('scope','row');
    add(title,'small',tag);
    const none=(n,text)=>n===null && Number.isFinite(r.count)?'없음':text(n);
    const cells=[[signed(r.net),tone(r.net)],[r.count===0?'거래 없음':pct(r.winRate)+' · '+count(r.count)],[none(r.avgWin,pct)],[none(r.avgLoss,pct)],
      [none(r.payoff,n=>Number.isFinite(n)?n.toFixed(2):unknown)],[pct(r.drawdown)],
      [r.stopped?'누적 -10%로 멈춤':r.open?'보유 중':'보유 없음'],[r.days+'일 · '+short(r.from)+' ~ '+short(r.to)]];
    cells.forEach(([text,cls],i)=>{ add(line,'td',text,cls).setAttribute('data-label',heads[i+1]); });
  }
}

export function drawLab({add},box,data) {
  if(data.state==='missing') return add(box,'p','아직 등록한 정책이 없습니다. 등록하면 다음 계산 뒤에 표시합니다.');
  add(box,'p','여러 정책을 같은 시세로 매일 장 마감 뒤 계산하는 모의투자입니다. 주문을 내지 않습니다.');
  add(box,'p','‘등록 뒤’만 근거로 씁니다. ‘되돌려 본 기간’은 이미 지난 시세로 계산한 참고 값입니다.');
  const {checked}=data;
  if(!checked) add(box,'p','등록만 했고 아직 계산하지 않았습니다.','mi-warning');
  else if(checked.reason) add(box,'p','마지막 계산에 실패했습니다. 아래는 그 전 결과입니다.','mi-warning');
  else if(checked.waiting) add(box,'p',short(checked.waiting)+' 분봉이 아직 모자라 그 전날까지만 계산했습니다.','mi-warning');
  add(box,'h3','AI 간격과 고정 간격의 차이');
  add(box,'p',gapLine(data.gap),'research-now');
  for(const policy of data.policies) {
    const card=add(box,'article');
    card.className='lab-policy';
    add(card,'h3',policy.id+(policy.reference?' · 지금 실전 정책':''));
    add(card,'p',policy.note);
    add(card,'p',planLine(policy.next,data.today));
    const rows=[['되돌려 본 기간','참고',policy.lookback],[policy.reference?'첫 실전일부터':'등록 뒤','근거',policy.forward]].filter(row=>row[2]);
    if(rows.length) results(add,card,rows);
    if(!policy.forward) add(card,'p',policy.reference?'모의 장부를 확인하지 못했습니다.':'등록 뒤 · 아직 계산한 거래일이 없습니다.');
    if(policy.revised) add(card,'small','시세가 바로잡혀 다시 계산한 날 '+policy.revised+'일. 처음 결과도 남아 있습니다.');
  }
  add(box,'small','수수료·세금과 밀리는 값을 뺀 결과입니다. 최대 낙폭은 하루 끝 평가액으로 잽니다.'+
    (checked?' 마지막 계산 '+new Date(checked.at).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}):''));
}

export function renderLab(ui,{ticker,name}) {
  const box=ui.panel('Policy Lab · 나란히 돌리는 정책 · '+name), stop=new AbortController();
  const wait=ui.add(box,'p','읽고 있습니다.');
  fetch('/api/gui/v1/policy-lab?'+new URLSearchParams({ticker}),
    {method:'GET',signal:stop.signal,credentials:'same-origin',redirect:'error',cache:'no-store'}).then(async response=>{
    if(!response.ok) throw Error('not-ready');
    const data=await response.json();
    if(data.ticker!==ticker) throw Error('mismatch');
    if(stop.signal.aborted) return;
    wait.remove();
    drawLab(ui,box,data);
  }).catch(()=>{
    if(stop.signal.aborted) return;
    wait.className='mi-warning';
    wait.textContent='자료를 읽지 못했습니다. 잠시 후 다시 여십시오.';
  });
  return {cancel() { stop.abort(); }};
}
