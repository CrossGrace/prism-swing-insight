// One trading day after the close: what the program did by itself, and how the real day differs from the paper book.
// tools/swing_daily.py decides both. This file only shows them, and an unknown value stays "미확인".
const missing='미확인';
const known=n=>Number.isFinite(n);
const times=n=>known(n)?n+'번':missing;
const won=n=>known(n)?Math.round(n).toLocaleString('ko-KR')+'원':missing;
const clock=m=>known(m)?String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0'):missing;

function shareView(s) {
  if(!s) return null;
  const done=s.orders+s.cancels, starts=[['실행기 재시작 ',s.restarts],['장이 열린 뒤 시작 ',s.lateStarts]].flatMap(([name,n])=>n===0?[]:[name+times(n)]);
  return {tiles:[['프로그램이 한 비율',s.percent!==null?s.percent+'%':s.orders===0 && s.otherOrders===0?'주문 없음':missing,
      s.percent!==null?(done+s.otherOrders+s.hand.length)+'번 중 '+done+'번':''],
    ['프로그램 주문',known(s.orders)?s.orders+'건':missing,known(s.cancels)?'취소 '+s.cancels+'건':'취소 '+missing],
    ['다른 주문',s.otherOrders===0?'없음':known(s.otherOrders)?s.otherOrders+'건':missing,''],
    ['사람이 한 일',s.hand.length?s.hand.length+'번':'없음','기록에 있는 것만']],
  lines:[s.hand.length?'사람이 한 일: '+s.hand.map(h=>(h.time??'')+' '+(h.step??missing)).join(', ')+'.':'',
    starts.length?starts.join(', ')+'. 누가 했는지는 기록에 없어 비율에 넣지 않았습니다.':'',
    '프로그램의 주문·취소를 다른 주문, 사람이 한 일과 합쳐 센 비율입니다.'+(s.unseen.length?' 기록이 없어 세지 못한 일: '+s.unseen.filter(Boolean).join(', ')+'.':'')].filter(Boolean)};
}

function sideText(side,order) {
  if(side.price!==null) return won(side.price)+' '+clock(side.minute)+' 체결, 계좌의 '+(known(side.share)?side.share+'%':missing)+(side.partial?' (일부만 체결)':'');
  const why=' ('+(side.note??'이유 '+missing)+')';
  return side.note==='이전에 매수'?side.note:(!order?'':side.ordered===null?'주문 없음, ':clock(side.ordered)+' 주문, ')+'미체결'+why;
}

const later=n=>!known(n)?'시각 '+missing:n===0?'같은 시각':'실제가 '+Math.abs(n)+'분 '+(n>0?'늦음':'빠름');
const dearer=n=>n===0?'같은 가격':'가격 '+(n>0?'+':'')+n+'%';
function stepLines(r) {
  const {live,paper}=r, same=live.planned===paper.planned;
  return {name:r.step??missing,
    plan:[live.planned===null?'':'계획 '+won(live.planned)+(same?'':' (모의 '+won(paper.planned)+')'),known(r.weight)?'비중 '+r.weight+'%':''].filter(Boolean).join(' · '),
    lines:['모의: '+sideText(paper,false),'실제: '+sideText(live,true),
      ...(!known(r.gapPct)?[]:['차이: '+dearer(r.gapPct)+', '+later(r.gapMinutes)])]};
}

export function drawDays({add,button},root,days,my) {
  const head=add(root,'div',null,'sym-row'), box=add(root,'div');
  add(head,'h3','마감 기록');
  if(!days?.length) return add(box,'p',days?'아직 마감 기록이 없습니다. 거래일 15:42에 만듭니다.':'마감 기록을 읽지 못했습니다.');
  const dates=add(head,'div',null,'sym-days');
  dates.setAttribute('role','group');
  dates.setAttribute('aria-label','마감 기록');
  let at=Math.max(0,days.findIndex(d=>d.date===my.liveDay));
  const prev=button(dates,'‹',()=>show(at+1)), picker=add(dates,'select'), next=button(dates,'›',()=>show(at-1));
  prev.setAttribute('aria-label','이전 마감 기록');
  next.setAttribute('aria-label','다음 마감 기록');
  picker.setAttribute('aria-label','마감 기록 날짜');
  for(const d of days) add(picker,'option',d.date).value=d.date;
  picker.onchange=()=>show(days.findIndex(d=>d.date===picker.value));
  function show(i) {
    at=i;
    const {date,late,share,diff}=days[i], view=shareView(share);
    my.liveDay=i?date:null;         // the newest day stays the newest one tomorrow
    picker.value=date;
    prev.disabled=i===days.length-1;
    next.disabled=i===0;
    box.replaceChildren();
    if(late) add(box,'small','다음 거래일에 만든 보고입니다.');
    if(view) {
      const tiles=add(box,'div',null,'sym-facts');
      for(const [name,value,note] of view.tiles) {
        const cell=add(tiles,'div');
        add(cell,'span',name);
        add(cell,'b',value);
        if(note) add(cell,'small',note);
      }
      if(share.summary) add(box,'p',share.summary+'.');
      for(const line of view.lines) add(box,'small',line);
    } else add(box,'p','프로그램이 한 비율: '+missing+'. 그날의 주문 기록을 읽지 못했습니다.');
    add(box,'h3','모의와 실제의 차이');
    add(box,'p',(diff?.summary??'이날의 비교는 '+missing+'입니다')+'.',diff?.attention?'sym-warning':'');
    if(!diff) return;
    if(diff.opening) add(box,'p',diff.opening+'.');
    if(!diff.steps.length) return;
    const fold=add(box,'details',null,'sym-fold');
    add(fold,'summary','단계별 비교 '+diff.steps.length+'건');
    fold.open=diff.attention;
    const list=add(fold,'ul',null,'sym-list');
    for(const row of diff.steps.map(stepLines)) {
      const item=add(list,'li');
      add(item,'b',row.name+' ');
      add(item,'span',row.plan);
      for(const line of row.lines) add(item,'small',line);
    }
    add(fold,'small','비중은 각 계좌의 장 시작 평가금에서 차지한 몫입니다. 시각은 모의는 1분봉, 실제는 프로그램이 체결을 확인한 때입니다.');
  }
  show(at);
}
