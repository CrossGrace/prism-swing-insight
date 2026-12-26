import {days,ranges} from './range-data.mjs';

// The live account beside the accounts of the finished tests. Words and picture only: every number comes from range-data.mjs or the server.
const known=Number.isFinite, clamp=(n,low,high)=>Math.min(high,Math.max(low,n)), last=days.at(-1), unknown='미확인';
const signed=(n,digits=2)=>{ const text=n.toFixed(digits); return (Number(text)>0?'+':'')+(Number(text)===0?text.replace('-',''):text)+'%'; };
const between=([a,b])=>a===b?a+'계좌':a+'~'+b+'계좌', from='와 ', noTest='지금 방식과 비중으로 치른 시험이 없어 견주지 않습니다.';
const small='시험은 2008~2019년과 2021~2026년의 코스피 종목으로 치렀습니다. OCI홀딩스와 에스엘의 기록이 아니며, 범위 안에 있다고 앞으로 번다는 뜻도 아닙니다. 100번에 10번은 정상이어도 범위를 벗어납니다.';

// Between two days of the table the value lies on a straight line. Null outside the test.
export function rangeAt(way,key,n) {
  if(!(n>=1 && n<=last)) return null;
  const i=days.findIndex(day=>day>=n), values=ranges[way][key];
  return days[i]===n?values[i]:values[i-1]+(values[i]-values[i-1])*(n-days[i-1])/(days[i]-days[i-1]);
}
const edges=(way,n)=>Object.fromEntries(['low','q1','q3','high'].map(key=>[key,Number(rangeAt(way,key,n).toFixed(2))]));

function trades(way,n,{ended,wins}) {
  if(!known(ended) || !known(wins)) return '끝난 매매는 '+unknown+'입니다.';
  if(!ended) {
    const [a,b]=['bought','boughtMost'].map(key=>Math.round(rangeAt(way,key,n)));
    return '끝난 매매는 아직 없습니다. 이날까지 한 번이라도 산 시험 계좌는 100개 가운데 '+(a===b?a:a+'~'+b)+'개였습니다.';
  }
  const table=ranges[way].wins[ended-1], pair=table?.[wins];
  const text='끝난 매매 '+ended+(wins?'번 가운데 '+wins+'번 이겼습니다. ':ended===1?'번이 손실이었습니다. ':'번이 모두 손실이었습니다. ');
  if(!pair) return text+'이만큼 매매한 시험 계좌가 적어 횟수는 견주지 않습니다.';
  const none='100개 가운데 1개도 되지 않았습니다.';
  if(wins && pair[0]>=50) {
    const [a,b]=table[wins-1].map(n=>100-n).sort((x,y)=>x-y);
    return text+'시험에서 이만큼이거나 이보다 많이 이긴 계좌는 '+(b?'100개 가운데 '+(a===b?a:a+'~'+b)+'개였습니다.':none);
  }
  const same=pair[1]?'시험에서도 100계좌 가운데 '+between(pair)+(wins?'는 이만큼이거나 이보다 적게 이겼습니다.':'가 그랬습니다.'):
    '시험에서 '+(wins?'이만큼이거나 이보다 적게 이긴':'그런')+' 계좌는 '+none;
  // Rare only when both tests say so.
  return text+same+(pair[1]<5?' 드문 일입니다. 주문이 제대로 나갔는지 확인할 때입니다.':'');
}

// What the card says. way: the test to draw, days: the live account on it. `lost`: the last answer of the server is too old.
export function rangeWords(sofar,lost=false) {
  const lookup={head:'지금 성적을 확인하지 못해 견주지 않았습니다.',lines:[],small};
  if(!known(sofar?.approved)) return lookup;
  if(!sofar.approved && sofar.revoked) return {head:'지금 승인된 종목이 없어 견주지 않습니다.',lines:[]};
  if(sofar.approved && !sofar.way) return {head:noTest,lines:[]};
  const way=sofar.way??'R7_TWO';
  if(sofar.started===false) {
    const [[first],,,,[five]]=ranges[way].wins, at=n=>n+'거래일째 '+signed(rangeAt(way,'low',n),1)+from+signed(rangeAt(way,'high',n),1)+' 사이';
    return {way,days:[],small,head:'아직 시작 전입니다. 시작하면 시험 계좌들과 나란히 보여 드립니다.',
      lines:['시험에서는 100계좌 가운데 90계좌가 '+at(20)+', '+at(60)+'에 있었습니다. 처음 끝난 매매는 100계좌 가운데 '+between(first)+'에서 손실이었고, 처음 다섯 번이 모두 손실인 계좌도 '+between(five)+'였습니다.']};
  }
  if(!sofar.started || !sofar.days?.length) return lookup;
  const n=sofar.days.length, raw=sofar.days.at(-1).percent, x=known(raw)?Number(raw.toFixed(2)):null;
  if(n>last) return {...lookup,head:(x===null||lost?'지금 성적을 확인하지 못했습니다.':n+'거래일째 '+signed(x)+'입니다.')+' 시험은 '+last+'거래일까지라 더는 견주지 않습니다.'};
  const {low,q1,q3,high}=edges(way,n), lines=['이날 시험 계좌 100개 가운데 90개는 '+signed(low)+from+signed(high)+' 사이에 있었습니다.',trades(way,n,sofar)];
  const view={way,days:sofar.days,small,lines};
  if(x===null || lost) return {...view,days:[...sofar.days.slice(0,-1),{...sofar.days.at(-1),percent:null}],head:lookup.head};
  return {...view,tone:x<low?'warn':'',head:n+'거래일째 '+signed(x)+'입니다. '+(x<low?'시험에서는 100계좌 가운데 5계좌도 되지 않던 낮은 값입니다. 주문이 제대로 나갔는지 확인할 때입니다.':
    x>high?'시험에서 드물던 높은 값입니다. 솜씨라고 보기에는 이릅니다.':x>=q1 && x<=q3?'시험에서 가장 흔하던 범위 안입니다.':'시험에서 볼 수 있던 범위 안입니다.')};
}

function draw(parent,tag,attrs={},text) {
  const el=document.createElementNS('http://www.w3.org/2000/svg',tag);
  for(const [name,value] of Object.entries(attrs)) el.setAttribute(name,value);
  if(text!=null) el.textContent=text;
  parent.append(el);
  return el;
}

// The elements stay for as long as the page is open. A refresh changes only what they hold, so an open table, the focus and a finger on the picture stay.
export function rangeCard(box,add) {
  const head=add(box,'p',null,'range-head'), figure=add(box,'figure',null,'range-figure'), plot=add(figure,'div',null,'range-plot');
  const svg=draw(plot,'svg',{role:'group',tabindex:0}), scene=draw(svg,'g'), mark=draw(svg,'g',{class:'range-now'}), tip=add(plot,'div',null,'range-tip');
  const legend=add(figure,'p',null,'range-legend'), keys={}, more=add(figure,'details',null,'range-numbers');
  for(const [kind,name] of [['outer','시험 계좌 100개 가운데 90개'],['inner','시험 계좌 100개 가운데 50개'],['mine','내 계좌']]) {
    keys[kind]=add(legend,'span');
    add(keys[kind],'i',null,'is-'+kind);
    add(keys[kind],'span',name);
  }
  add(more,'summary','숫자로 보기');
  const area=add(more,'div'), table=add(area,'table'), names=add(add(table,'thead'),'tr'), body=add(table,'tbody'), lines=add(box,'div'), note=add(box,'small');
  area.tabIndex=0;
  area.setAttribute('role','region');
  area.setAttribute('aria-label','시험과 견주기 표');
  for(const name of ['거래일','시험 90개','시험 50개','내 계좌']) add(names,'th',name).setAttribute('scope','col');
  tip.setAttribute('role','status');
  tip.hidden=true;
  let chosen=null, view, scale, shown;

  const pair=(low,high)=>signed(low)+' ~ '+signed(high), mine=n=>n>view.days.length?null:known(view.days[n-1].percent)?signed(view.days[n-1].percent):unknown;
  function choose(n) {
    chosen=n;
    mark.replaceChildren();
    tip.replaceChildren();
    tip.hidden=n===null;
    if(n===null) return;
    chosen=n=clamp(n,1,scale.end);
    const {X,top,bottom,w}=scale, e=edges(view.way,n), x=X(n), day=view.days[n-1]?.date;
    draw(mark,'line',{x1:x,x2:x,y1:top,y2:bottom});
    add(tip,'b',n+'거래일째'+(day?' · '+day.slice(5).replace('-','/'):''));
    for(const [value,name] of [[mine(n),'내 계좌'],[pair(e.low,e.high),'90개'],[pair(e.q1,e.q3),'50개']]) if(value) {
      const line=add(tip,'span');
      add(line,'strong',value);
      add(line,'span',name);
    }
    const room=plot.clientWidth||w, at=x/w*room, size=tip.offsetWidth||0;
    Object.assign(tip.style,{left:clamp(x>w/2?at-12-size:at+12,0,Math.max(0,room-size))+'px',top:top/scale.h*100+'%'});
  }
  const nearest=event=>{ const area=svg.getBoundingClientRect(), {w,left,right,end}=scale; choose(Math.round(1+((event.clientX-area.left)*w/area.width-left)/(right-left)*(end-1))); };
  svg.onpointerdown=svg.onpointermove=nearest;
  svg.onpointerleave=event=>{ if(event.pointerType==='mouse') choose(null); };
  svg.onfocus=()=>{ if(chosen===null) choose(view.days.length||1); };
  svg.onblur=()=>choose(null);
  svg.onkeydown=event=>{
    const at=chosen??0, to={ArrowRight:at+1,ArrowUp:at+1,ArrowLeft:at-1,ArrowDown:at-1,Home:1,End:scale.end,Escape:null}[event.key];
    if(to===undefined) return;
    event.preventDefault();
    choose(to);
  };

  function picture() {
    const {way}=view, n=view.days.length, end=[60,120,last].find(end=>n<=end), w=clamp(Math.round(plot.clientWidth||340),260,720), h=236, left=42, right=w-8, top=22, bottom=196;
    const at=days.filter(day=>day<=end), side=key=>at.map(day=>rangeAt(way,key,day)), own=view.days.map(day=>day.percent), values=[...side('low'),...side('high'),...own.filter(known)];
    const low=Math.min(...values)*1.06, high=Math.max(...values)*1.06, X=n=>left+(n-1)/(end-1)*(right-left), Y=v=>top+(high-v)/(high-low)*(bottom-top);
    scale={X,w,h,left,right,top,bottom,end};
    svg.setAttribute('viewBox',`0 0 ${w} ${h}`);
    svg.setAttribute('aria-label','시험 계좌들의 범위'+(n?'와 내 계좌':'')+', '+end+'거래일까지. 왼쪽과 오른쪽 화살표 키로 하루씩 봅니다.');
    plot.style.maxWidth=Math.round(w*1.25)+'px';
    scene.replaceChildren();
    const step=[1,2,5,10,20].find(step=>(high-low)/step<=6)??50;
    draw(scene,'text',{x:0,y:11},'계좌의 %');
    const path=points=>points.map(([x,y],i)=>(i?'L':'M')+x.toFixed(1)+' '+y.toFixed(1)).join(''), line=key=>side(key).map((v,i)=>[X(at[i]),Y(v)]);
    for(const [a,b,kind] of [['low','high','outer'],['q1','q3','inner']]) draw(scene,'path',{d:path([...line(b),...line(a).reverse()])+'Z',class:'range-'+kind});
    for(let v=Math.ceil(low/step)*step;v<=high;v+=step) {
      draw(scene,'line',{x1:left,x2:right,y1:Y(v),y2:Y(v),class:v?'range-grid':'range-zero'});
      draw(scene,'text',{x:left-6,y:Y(v)+4,'text-anchor':'end'},(v>0?'+':'')+(v||0)+'%');
    }
    for(const day of [1,...[1,2,3].map(k=>k*(end===60?20:end===120?40:80))]) draw(scene,'text',{x:X(day),y:bottom+16,'text-anchor':day===1?'start':X(day)>right-16?'end':'middle'},day+'일');
    draw(scene,'text',{x:(left+right)/2,y:bottom+34,'text-anchor':'middle'},'시작한 뒤 거래일');
    // An unknown day leaves a gap. A known day without neighbours is a small dot.
    let part=[];
    const flush=()=>{ if(part.length>1) draw(scene,'path',{d:path(part),class:'range-mine'}); else if(part.length) draw(scene,'circle',{cx:part[0][0],cy:part[0][1],r:2,class:'range-one'}); part=[]; };
    own.forEach((v,i)=>{ if(known(v)) part.push([X(i+1),Y(v)]); else flush(); });
    flush();
    if(n && known(own.at(-1))) draw(scene,'circle',{cx:X(n),cy:Y(own.at(-1)),r:6,class:'range-point'});
    keys.mine.hidden=!n;
    body.replaceChildren();
    for(const day of [...new Set([...at,...own.map((_,i)=>i+1)])].sort((a,b)=>a-b)) {
      const row=add(body,'tr'), e=edges(way,day);
      add(row,'th',day+'일').setAttribute('scope','row');
      for(const text of [pair(e.low,e.high),pair(e.q1,e.q3),mine(day)??'–']) add(row,'td',text);
    }
    if(chosen!==null) choose(chosen);
  }

  return (sofar,lost)=>{
    const next=rangeWords(sofar,lost), key=JSON.stringify(next);
    if(key===shown) return;
    const drawn=shown && JSON.stringify([view.way,view.days]);
    shown=key;
    view=next;
    head.textContent=view.head;
    head.setAttribute('data-tone',view.tone??'');
    figure.hidden=!view.way;
    if(view.way && drawn!==JSON.stringify([view.way,view.days])) picture();
    if(!view.way) choose(null);
    lines.replaceChildren();
    for(const text of view.lines) add(lines,'p',text);
    note.textContent=view.small??'';
    note.hidden=!view.small;
  };
}
