import {drawPlan} from './oci-view.mjs';
import {ageText,lineName,livePolicies,liveView,selectionLoader,stockBadge,totalText,wayName} from './model.mjs';

const value=(n,suffix='')=>Number.isFinite(n)?n.toLocaleString('ko-KR',{maximumFractionDigits:2})+suffix:'미확인';
const won=n=>value(n,'원'), signed=n=>Number.isFinite(n)?(n>0?'+':'')+n.toFixed(2)+'%':'미확인';
const received=t=>Number.isFinite(Date.parse(t))
  ? new Date(Date.parse(t)+32400000).toISOString().slice(0,16).replace('T',' ')+' KST':'미확인';

export function renderStatus(data,ui) {
  // The live run comes first and never depends on the list of symbols below it.
  let update=()=>{};
  const run=renderRun(data.live,ui,next=>update(next));
  const range=renderRange(ui,data.live.sofar);
  const list=renderSymbols(ui,data.live);
  update=next=>{ range.update(next); list.update(next); };
  return {disconnect() { run.disconnect(); range.disconnect(); list.disconnect(); }};
}

// The account beside the finished tests: one card for all stocks. A reader without amounts gets none.
// Its numbers are loaded only here, and nothing else on the page waits for them.
function renderRange({add,panel},sofar) {
  if(!sofar) return {update(){},disconnect(){}};
  const box=panel('시험과 견주기');
  box.className='range-panel';
  const body=add(box,'div'), wait=add(body,'p','시험 자료를 읽고 있습니다.');
  let now={sofar}, card, closed=false;
  import('./live-range.mjs').then(({rangeCard})=>{
    if(closed) return;
    wait.remove();
    card=rangeCard(body,add);
    card(now.sofar,now.lost);
  }).catch(()=>{ wait.textContent='시험 자료를 읽지 못했습니다. 잠시 후 다시 여십시오.'; });
  return {update(next) { now=next; card?.(now.sofar,now.lost); },disconnect() { closed=true; }};
}

const OCI={ticker:'010060',name:'OCI홀딩스'};
let chosen=OCI.ticker;      // stays while the page is open, also after a look at another page

// The executor's own files, re-read every 15 seconds. This panel has no control that changes anything.
function renderRun(first,{add,panel,button,content},onRun) {
  const box=panel(OCI.name+' 자동매매');
  box.className='run-panel';
  box.setAttribute('aria-live','off');
  const body=add(box,'div');
  let live=first, run, stock, received=Date.now(), painted, closed=false, busy=false;
  const opened={}, picker=stockPicker({add,button,content},ticker=>{ chosen=ticker; paint(); });
  function paint() {
    const stocks=[{...OCI,run:live.run},...live.others??[]];
    stock=stocks.find(row=>row.ticker===chosen)??stocks[0];
    run=stock.run;
    // Elapsed time is added to the server clock, so a wrong phone clock cannot make old data look new.
    const gap=Math.max(0,Date.now()-received), base=Date.parse(run?.now);
    // Labels age with the panel, so a lost connection cannot keep an old one.
    const aged=row=>({...row,now:new Date(Date.parse(row.now)+gap).toISOString()});
    if(!closed && Number.isFinite(base)) onRun({run:aged(live.run),others:live.others?.map(row=>({...row,run:aged(row.run)})),sofar:live.sofar,lost:gap>180000});
    const now=(Number.isFinite(base)?base:received)+gap;
    // The sum has the age of its oldest part, so a lost connection makes it unknown.
    const total=live.total && {...live.total,complete:live.total.complete && gap<=180000};
    const view=liveView(Number.isFinite(base)?run:null,now,total?.tickers.includes(stock.ticker)?total:null);
    if(!closed) picker(stocks,stock,total,now);
    const lost=gap>15000?(gap<60000?Math.floor(gap/1000)+'초 전':ageText(gap)):'';
    const signature=JSON.stringify([stock.ticker,stocks.length,view,lost,run?.evidence,run?.funding,run?.record]);
    if(closed || signature===painted) return;
    painted=signature;
    draw(view,lost,stocks.length>1);
  }
  function draw(v,lost,several) {
    const saved=opened[stock.ticker]??={checks:false,record:{trouble:null,choice:null}};
    body.replaceChildren();
    box.querySelector('h2').textContent=stock.name+' 자동매매';
    box.setAttribute('data-mode',v.mode.key);
    box.setAttribute('data-money',v.mode.kind);
    if(lost) add(body,'p','화면 갱신이 끊겼습니다. 마지막 확인은 '+lost+'입니다. 연결과 로그인을 확인하십시오.','run-alert');
    const head=add(body,'div',null,'run-mode');
    add(head,'b',v.mode.label,'run-badge');
    add(head,'span',v.mode.tag,'run-money');
    if(v.mode.stamp) add(head,'small',v.mode.stamp);
    add(head,'p',v.mode.text);
    if(v.todo) add(head,'strong',v.todo.text).setAttribute('data-tone',v.todo.tone);
    const next=add(head,'p',null,'run-next');
    add(next,'span','다음 일정');
    add(next,'b',v.next.when);
    add(next,'span',v.next.text);
    if(v.halt) {
      const halt=add(body,'div',null,'run-alert');
      add(halt,'b','정지 사유');
      add(halt,'p',v.halt.reason);
      add(halt,'small',v.halt.stamp);
    }
    if(v.sold) add(body,'p',v.sold,'run-info');
    if(v.hit && !(v.halt?.reason??v.todo?.text)?.includes('손실 한도')) add(body,'p',v.hit,'run-alert');
    for(const line of v.warnings) add(body,'p',line,'run-alert');
    for(const line of v.notes) add(body,'p',line,'run-info');
    const old=v.stale?' is-old':'';
    const price=add(body,'div',null,'run-price');
    price.setAttribute('data-tone',v.quote.tone);
    add(price,'span',v.quote.current || v.quote.tone?'현재가':'마지막 가격');
    add(price,'b',v.quote.value);
    add(price,'small',v.quote.note);
    if(v.reach.length) add(price,'em',v.reach.join(' · '));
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
        add(row,'b',l.value);
        const track=add(row,'div',null,'run-meter');
        track.setAttribute('role','img');
        track.setAttribute('aria-label',l.text);
        if(l.ratio!==null) add(track,'i').style.width=100*l.ratio+'%';
        add(row,'small',l.text+' '+l.result);
      }
      if(run.record) add(body,'p',recordText(run.record),'run-record');
    }
    // Orders that stand exactly on the plan are in the table below. Only the others need their own line.
    const loose=v.orders?.filter(o=>!o.planned);
    if(v.tiles.length && (!loose || loose.length || !v.closed && !v.plan?.rows.length)) {
      const orders=add(body,'div',null,'run-orders'+old);
      add(orders,'h3',(loose && v.plan?.rows.length?'계획표 밖의 미체결 주문':'미체결 주문')+(loose?.length?' · '+loose.length+'건':''));
      if(!loose) add(orders,'p','주문 기록을 읽을 수 없어 미체결 주문이 있는지 확인하지 못했습니다.','run-alert');
      else if(!loose.length) add(orders,'p','없음');
      for(const o of loose??[]) {
        const row=add(orders,'div',null,'run-order');
        row.setAttribute('data-tone',o.tone);
        add(row,'b',o.title);
        add(row,'span',o.progress);
        if(o.state) add(row,'small',o.state);
        if(o.note) add(row,'small',o.note);
      }
    }
    if(v.plan) {
      const plan=add(body,'section',null,'run-plan');
      drawPlan(add,plan,v.plan);
      if(v.plan.opinions.length) add(plan,'a','AI 의견 '+v.plan.opinions.length+'개와 이유 보기 ›').href='#/agentic-decision/'+stock.ticker;
    }
    const facts=add(body,'div',null,'run-facts');
    const fact=(label,{value,note,tone})=>{
      const cell=add(facts,'div');
      cell.setAttribute('data-tone',tone);
      add(cell,'span',label);
      add(cell,'b',value);
      add(cell,'small',note);
    };
    if(v.reconcile) fact('증권사 잔고와 비교',v.reconcile);
    fact('아침 사전점검',v.preflight);
    const {checks}=v.preflight;
    if(checks.length) {
      const list=add(body,'details',null,'run-checks');
      list.open=saved.checks;
      list.ontoggle=()=>{if(list.isConnected) saved.checks=list.open;};
      add(list,'summary',v.preflight.tone?'통과하지 못한 점검 '+checks.length+'개':'오늘 새로 사지 않는 이유');
      for(const c of checks) {
        const row=add(list,'p');
        row.setAttribute('data-tone',c.tone);
        add(row,'b',c.state);
        add(row,'span',c.name+' · '+c.text);
      }
    }
    if(run?.evidence?.delivered===false) add(body,'p','최근 알림 전송에 실패했습니다. 시험 발송 성공을 다시 확인해야 합니다.','run-alert');
    records(body,run,v,saved.record,add,several?revokeCommand+' '+stock.name:revokeCommand);
    add(body,'small','보기 전용 · 현금만 사용 · 주문, 취소, 당일 승인은 이 화면에서 할 수 없습니다.','run-note');
  }
  async function poll() {
    if(closed || busy || document.hidden) return;
    busy=true;
    try {
      const response=await fetch('/api/gui/v1/snapshot?view=live-status',{method:'GET',cache:'no-store',
        credentials:'same-origin',redirect:'error',signal:AbortSignal.timeout(10000)});
      if(!response.ok) throw Error('not-ready');
      const next=(await response.json()).live;
      if(!Number.isFinite(Date.parse(next.run.now))) throw Error('invalid');
      live=next;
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

// With several stocks: their common result and one button for each. The buttons stay the same elements, so that a refresh
// takes neither the focus nor a tap that is under way.
function stockPicker({add,button,content},choose) {
  let box, sum, row, buttons=new Map();
  return (stocks,chosen,total,now)=>{
    if(stocks.length<2 && !total) { box?.remove(); box=null; return; }
    if(!box) {
      box=add(content,'div',null,'run-stocks');
      box.setAttribute('aria-live','off');
      content.prepend(box);
      sum=add(box,'p');
      row=add(box,'div');
      row.setAttribute('role','group');
      row.setAttribute('aria-label','실전 종목');
      buttons=new Map();
    }
    const text=total?totalText(total):'';
    if(sum.textContent!==text) sum.textContent=text;
    sum.hidden=!total;
    row.hidden=stocks.length<2;
    for(const [ticker,{el}] of buttons) if(!stocks.some(s=>s.ticker===ticker)) { el.remove(); buttons.delete(ticker); }
    for(const {ticker,name,run} of stocks) {
      if(!buttons.has(ticker)) buttons.set(ticker,{el:button(row,'',()=>choose(ticker))});
      const saved=buttons.get(ticker), badge=stockBadge(run,now), key=JSON.stringify(badge);
      saved.el.setAttribute('aria-pressed',String(ticker===chosen.ticker));
      if(saved.key===key) continue;
      saved.key=key;
      saved.el.setAttribute('data-tone',badge.tone);
      saved.el.replaceChildren();
      add(saved.el,'b',name);
      add(saved.el,'span',badge.word);
      if(badge.day) add(saved.el,'small',badge.day).setAttribute('data-tone',badge.dayTone);
    }
  };
}

const wholeDay=day=>day.slice(5).replace('-','/');
// Wins and losses stay apart, as one average would hide both.
function recordText(r) {
  if(r.state!=='ok') return '실전 거래 성적 미확인';
  const since='실전 거래 성적'+(r.from?'('+wholeDay(r.from)+'부터'+(r.trial?', 1주 시험 제외':'')+(r.manual?', 직접 매매 포함':'')+')':'');
  if(!r.count) return since+' · 끝난 거래 없음';
  return since+' · 승률 '+value(r.winRate,'%')+' · '+r.count+'건\n평균 이익 '+(r.wins?signed(r.avgWin):'없음')+' · 평균 손실 '+(r.losses?signed(r.avgLoss):'없음')+
    ' · 손익비 '+(r.payoff===null?'계산 전':value(r.payoff));
}

const shortStamp=at=>received(at).replace(/^\d{4}-/,'').replace(' KST','');

export const revokeCommand='prism-swing live revoke';

// Times, approval and the revoke command. Closed on a normal day, open by itself when one of them needs a look.
function records(parent,run,view,saved,add,command) {
  const {success={},consent:c,delivered}=run?.evidence??{};
  const labels={REVOKED:'사용자 해제',TOTAL_LOSS:'누적 손실 도달',KILL_SWITCH:'비상 정지',MISMATCH:'수량 불일치',
    ACCOUNT:'계좌 변경',CONFIG:'설정 변경',DAYS:'새로 사지 않는 날이 바뀜',REVIEWED:'정지 확인 후 재승인 대기'};
  const name=(c?.policy?wayName(c.policy,run.ticker,c.core)+' ':'')+(c?.share?(c.policy?'· ':'')+'계좌의 '+c.share+'% ':'');
  const state=c?.state!=='ok'?'승인 기록 미확인':c.event==='INVALIDATED'?'승인 무효 · '+(labels[c.reason]??'재승인 필요'):
    c.event==='STANDING'?name+'상시 승인 기록 · 당일 금액 미확정':
    c.event==='PREPARED'?name+'상시 승인 기록 · 당일 금액 확정':name+'당일 승인 기록';
  const f=run?.funding, trouble=c?.state!=='ok' || c.event==='INVALIDATED' || delivered===false ||
    view.fresh && run.status.mode==='LIVE' && !run.restricted && !f;
  if(trouble!==saved.trouble) Object.assign(saved,{trouble,choice:null});
  const box=add(parent,'details',null,'run-records');
  box.open=saved.choice??trouble;
  const summary=add(box,'summary','운영 기록과 승인');
  summary.onclick=()=>{saved.choice=!box.open;};
  add(summary,'small',state,trouble?'mi-warning':'');
  add(box,'h3','마지막 성공 시각');
  const grid=add(box,'div',null,'audit-times');
  for(const [key,label] of [['feed','시세 체결'],['preflight','장전 통과'],['consent','승인·확정'],['executor','실행기 대조'],['alert','알림 전송']]) {
    const item=add(grid,'div');
    add(item,'span',label);
    add(item,'b',shortStamp(success[key]));
  }
  const rest=view.mode.key==='CLOSED';
  if(!run?.restricted && !rest) add(box,'p','당일 확정 운용금 '+(f?won(f.amount)+' · '+received(f.at)+(f.confirmed?' 확정':' 실행기 시작 기준'):'모름 · 확정 기록을 확인할 수 없습니다.'));
  if(!run?.restricted && !rest && f) add(box,'small','주식을 판 돈은 두 거래일 뒤에 들어옵니다. 그때까지는 그 돈을 빼고 계산하므로 운용금이 작게 보입니다.');
  const active=c?.state==='ok' && c.event!=='INVALIDATED';
  const sameDay=at=>at&&received(at).startsWith(run.today);
  const current=active && sameDay(c.dailyAt) && c.event!=='STANDING';
  const confirmed=current && run.status?.armed===true && run.status.date===run.today && run.status.mode==='LIVE'
    && Date.parse(run.status.at)>=Date.parse(c.dailyAt) && Date.parse(run.now)-Date.parse(run.status.at)<180000;
  const line=add(box,'div',null,'audit-consent');
  if(c?.state==='ok')add(line,'small',received(c.at)+' 기준');
  add(line,'p',rest?'휴장일입니다. 금액은 거래일 아침에 확정합니다.':run.endedAt?'장 마감으로 실행기 종료':confirmed?'오늘 실행기가 승인 기록을 확인했습니다. 매수 가능 여부는 점검과 한도를 함께 확인하십시오.':
    current?'오늘 승인 기록이 있습니다. 실행기의 승인 확인은 미확인입니다.':
    active && c.dailyAt && !sameDay(c.dailyAt)?'이전 거래일 승인은 만료됐습니다. 오늘 금액 확정은 미확인입니다.':'오늘 매수 승인을 확인하지 못했습니다.');
  add(line,'small','상시 승인 '+shortStamp(c?.standingAt)+' · 당일 승인·확정 '+shortStamp(c?.dailyAt));
  add(line,'small','승인 시 계좌 대조 '+shortStamp(c?.verifiedAt)+' · 현재 상태는 잔고 대조를 확인하십시오.');
  if(run?.status?.synthetic || c?.event==='INVALIDATED')return;
  // The panel is drawn again every few seconds, so an opened command must stay open.
  const revoke=add(line,'details');
  revoke.open=!!saved.revoke;
  revoke.ontoggle=()=>{if(revoke.isConnected) saved.revoke=revoke.open;};
  add(revoke,'summary','승인을 해제하는 방법');
  add(revoke,'small','PC의 WSL 터미널에서 다음 명령을 직접 실행합니다. 가진 주식은 계속 관리합니다.');
  add(revoke,'code',command);
}

// Every live stock from its own run. Any other symbol is paper.
export function executionLabel(ticker,run,others=[]) {
  if(ticker!==OCI.ticker) {
    run=others.find(row=>row.ticker===ticker)?.run;
    if(!run) return '모의투자만';
  }
  const s=run?.status;
  if(s?.synthetic) return '합성 화면 시험';
  if(run?.restricted) return '로컬 화면에서 확인';
  const at=Date.parse(run?.now), view=Number.isFinite(at)?liveView(run,at):null, policy=run?.next??s?.policy;
  if(['CLOSED','WAITING'].includes(view?.mode.key) && livePolicies.includes(policy)) return '실전 '+wayName(policy,ticker,(run.next?run.nextWay:s.way)==='H1K20')+' · '+view.mode.label;
  if(s?.state!=='ok' || !run.today || s.date!==run.today) return '오늘 운용 기록 미확인';
  if(s.mode==='HALTED') return '실행기 정지';
  // Use the same freshness as the panel above. A crashed executor leaves its last LIVE status behind.
  if(!view?.fresh) return '실행기 상태 미확인';
  if(s.mode==='DRY_RUN') return '실행기 연습';
  if(s.mode!=='LIVE') return '운용 방식 미확인';
  if(s.policy==='one-share-test') return '실전 1주 시험';
  if(!livePolicies.includes(s.policy)) return '실전 정책 미확인';
  const live='실전 '+wayName(s.policy,ticker,s.way==='H1K20');
  if(s.armed!==true) return live+' · 승인 미확인';
  const close=Date.parse(run.today+'T'+(run.feed?.session?.close??'15:30')+':00+09:00');
  return run.endedAt?live+' · 오늘 종료':at<close?live+' · 운용 중':'실행기 종료 미확인';
}

// Sixty daily closes without axes. The numbers next to it carry the values.
export function spark(line) {
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  const low=Math.min(...line), high=Math.max(...line), last=line.length-1;
  const x=i=>(2+(last?i/last:.5)*114).toFixed(1), y=n=>(high===low?17:31-(n-low)/(high-low)*28).toFixed(1);
  const shape=(tag,attrs)=>{
    const el=document.createElementNS(svg.namespaceURI,tag);
    for(const [k,v] of Object.entries(attrs)) el.setAttribute(k,v);
    svg.append(el);
  };
  svg.setAttribute('viewBox','0 0 120 34');
  svg.setAttribute('role','img');
  svg.setAttribute('aria-label','최근 '+line.length+'거래일 종가 흐름');
  shape('path',{d:line.map((n,i)=>(i?'L':'M')+x(i)+' '+y(n)).join(''),fill:'none',stroke:'currentColor','stroke-width':1.6,'stroke-linejoin':'round'});
  shape('circle',{cx:x(last),cy:y(line[last]),r:2.4,fill:'currentColor'});
  return svg;
}

const paperStates={MISSING:'갱신 보류',UNKNOWN:'갱신 미확인'};

// One row per symbol. The whole row opens the symbol page.
function renderSymbols({add,panel},first) {
  const box=panel('관심종목');
  box.className='symbol-list';
  const body=add(box,'div'), note=add(box,'small','등락은 전날 정규장 종가와 비교한 값입니다. 그림은 최근 60거래일 일봉이고 시간외 거래가 섞일 수 있습니다. 모의는 누적 수익률이며, →는 정책을 바꾼 뒤에도 이어 계산했다는 뜻입니다.');
  let live=first, labels=[];
  const label=ticker=>executionLabel(ticker,live.run,live.others);
  const update=next=>{ live=next; for(const [el,ticker] of labels) el.textContent=label(ticker); };
  function draw({items,left=[]}) {
    body.replaceChildren();
    labels=[];
    if(!items.length) add(body,'p','등록된 관심종목을 확인할 수 없습니다.');
    // The symbols with real money come first.
    const real=[OCI,...live.others??[]].map(row=>row.ticker).reverse();
    for(const row of items.toSorted((a,b)=>real.indexOf(b.ticker)-real.indexOf(a.ticker))) {
      const link=add(body,'a',null,'symbol-row');
      link.href='#/symbol/'+row.ticker;
      const name=add(link,'span',null,'symbol-name');
      add(name,'b',row.name);
      labels.push([add(name,'small',label(row.ticker)),row.ticker]);
      const price=add(link,'span',null,'symbol-price');
      add(price,'b',won(row.regular??row.close));
      const tone=row.change>0?'is-up':row.change<0?'is-down':'';
      add(price,'small',row.change===null?'등락 미확인':signed(row.change),tone);
      const chart=add(link,'span',null,'symbol-line');
      if(row.line.length>1) {
        chart.className+=row.close>row.line[0]?' is-up':row.close<row.line[0]?' is-down':'';
        chart.append(spark(row.line));
      }
      const paper=add(link,'span',null,'symbol-paper'), p=row.paper;
      add(paper,'b',p?'모의 '+lineName(p.policies??[p.policy])+' '+(p.net===null?'수익률 미확인':signed(p.net)):'모의투자 기록 없음');
      add(paper,'small',[row.date?row.date.slice(5).replace('-','/')+(row.regular?' 정규장 종가':' 종가'):'종가 미확인',
        p?.start && '모의 '+p.start.slice(5).replace('-','/')+' 시작'].filter(Boolean).join(' · '));
      const notes=[row.regular && '시간외 포함 마지막 가격 '+won(row.close),row.basis==='bars' && '전날 정규장 종가가 없어 앞 일봉과 비교'].filter(Boolean);
      if(notes.length) add(link,'small',notes.join(' · '),'symbol-note');
      const issues=[{collect:'최근 시세 수집에 실패했습니다. 이전 저장값입니다.',missing:'저장된 시세를 읽지 못했습니다.'}[row.error],
        p?.noPlan?'모의: 장전 판단 누락':p && paperStates[p.status] && '모의: '+paperStates[p.status]].filter(Boolean);
      if(issues.length) add(link,'small',issues.join(' · '),'mi-warning');
    }
    if(left.length) {
      const gone=add(body,'p','뺀 종목: ','left-note');
      for(const row of left) add(gone,'a',row.name).href='#/symbol/'+row.ticker;
    }
  }
  body.textContent='관심종목을 읽고 있습니다.';
  let shown=false;
  const load=selectionLoader(data=>{ shown=true; note.className=''; draw(data); },()=>{
    if(!shown) body.textContent='';
    note.className='mi-warning';
    note.textContent='관심종목 자료를 읽지 못했습니다.'+(shown?' 이전에 읽은 값을 유지합니다.':' 잠시 후 다시 여십시오.');
  });
  const read=()=>{ if(!document.hidden) load({view:'watchlist'}); };
  const timer=setInterval(read,300000);
  timer.unref?.();
  load({view:'watchlist'});
  return {update,disconnect() { clearInterval(timer); load.cancel(); }};
}
