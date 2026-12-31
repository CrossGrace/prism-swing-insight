import {falls,lessons,rechecks} from './research-overview.mjs';

// None of these means "passed". A study that passes for real money needs a new name here and a new line on the page.
export const verdicts=['실전 시험','신호만','방법 확정','탈락','진행 중'];
// '방법 확정' only fixes how something is done or how large a risk is. The page calls it a measurement, so that nobody reads it as a way to earn.
export const verdictName=name=>name==='방법 확정'?'측정 연구':name;
export const goal={cagr:20,mdd:15}, high=10;

const num=(n,unit='')=>n.toLocaleString('ko-KR',{maximumFractionDigits:2})+unit;
const signed=n=>(n>0?'+':'')+num(n,'%');
const short=day=>day.slice(2).replaceAll('-','.');

// One row per policy or trial. On a phone every row becomes a card, so each cell carries its own label.
export function resultTable(add,box,heads,rows,className='') {
  const table=add(box,'table',null,('result-table '+className).trim());
  const head=add(add(table,'thead'),'tr');
  for(const name of heads) add(head,'th',name).setAttribute('scope','col');
  const body=add(table,'tbody');
  for(const {name,tag,cells} of rows) {
    const line=add(body,'tr'), title=add(line,'th',name);
    title.setAttribute('scope','row');
    if(tag) add(title,'small',tag);
    cells.forEach(([text,cls],i)=>{ add(line,'td',text,cls).setAttribute('data-label',heads[i+1]); });
  }
}

// What a study counted when it did not count trades. `one` names a single one of them. A row or summary without `unit` counts trades.
// `result` is what cagrPct says about yearly accounts: the one in the middle, or the average of all.
const years={one:'해',count:n=>'1년 계좌 '+num(n,'개')};
export const units={year:{...years,result:'가운데 해'},month:{one:'달',count:n=>num(n,'달')},day:{one:'날',count:n=>num(n,'일')},yearMean:{...years,result:'1년 평균'}};
const sides=unit=>unit?['이익 난 '+unit.one,'이익 난 '+unit.one+' 평균','손실 난 '+unit.one+' 평균']:['승률','평균 이익','평균 손실'];

// Several rejected studies have a high yearly return, so the verdict and the conclusion always come before the numbers.
export function noteNumbers(n) {
  if(!n) return '';
  const unit=units[n.unit], [win,gain,loss]=sides(unit), count=unit?.count ?? (trades=>'거래 '+num(trades,'건'));
  return [[n.trades,count],...[[win,n.winPct,'%'],[gain,n.avgWinPct,'%'],[loss,n.avgLossPct,'%'],['손익비',n.payoff,''],
    [unit?.result??'연 수익률',n.cagrPct,'%'],['최대 낙폭',n.mddPct,'%']].map(([name,value,sign])=>[value,()=>name+' '+num(value,sign)])]
    .filter(([value])=>Number.isFinite(value)).map(([value,text])=>text(value)).join(' · ');
}

// When every row counts yearly accounts, the heads say so. In a mixed table each cell names what it counts.
export function columns(rows) {
  const yearly=rows.every(row=>row.unit===rows[0].unit) && units[rows[0].unit]?.result, [win,gain,loss]=sides(yearly && years);
  const count=row=>yearly || !row.unit?num(row.trades,yearly?'개':'건'):units[row.unit].count(row.trades);
  return [[win+(yearly?' · 계좌':' · 건수'),['winPct','trades'],row=>[row.winPct===null?null:num(row.winPct,'%'),row.trades===null?null:count(row)].filter(Boolean).join(' · ')],
    [gain,['avgWinPct'],row=>signed(row.avgWinPct)],[loss,['avgLossPct'],row=>signed(row.avgLossPct)],['손익비',['payoff'],row=>num(row.payoff)],
    [yearly||'연 수익',['cagrPct'],row=>signed(row.cagrPct)],['최대 낙폭',['mddPct'],row=>num(row.mddPct,'%')]];
}

export function studyDetail(add,box,study,detail) {
  const part=(title,text)=>{ if(text) { add(box,'h4',title); add(box,'p',text); } };
  part('해 본 것',detail.tried);
  part('자료',detail.data);
  part('기간',detail.period);
  if(detail.rows.length) {
    // A column nobody has a value for says nothing. A single gap stays visible.
    const known=(row,names)=>names.some(name=>row[name]!==null), shown=columns(detail.rows).filter(([,names])=>detail.rows.some(row=>known(row,names)));
    const same=row=>row.unit===study.numbers.unit && Object.keys(study.numbers).every(name=>row[name]===study.numbers[name]);
    let gap=false;
    add(box,'h4','결과');
    resultTable(add,box,['방법',...shown.map(([name])=>name)],detail.rows.map(row=>({name:row.name,tag:same(row)?'위 요약의 숫자':'',
      cells:shown.map(([,names,text])=>{ if(known(row,names)) return [text(row)]; gap=true; return ['–','is-none']; })})),'study-table');
    if(gap) add(box,'small','–: 결과 파일에 없거나 해당하지 않는 값입니다.');
  }
  if(rechecks[study.id]) add(box,'p','별도의 계산으로 다시 센 결과: '+rechecks[study.id]);
  part(study.verdict==='탈락'?'탈락한 까닭':'이렇게 판단한 까닭',detail.why);
  part('지금 운용에 주는 뜻',detail.meaning);
}

// Read only when somebody opens a study.
async function fill(add,item,study) {
  const wait=add(item,'p','읽고 있습니다.');
  try {
    const {details}=await import('./research-details.mjs');
    wait.remove();
    if(details[study.id]) studyDetail(add,item,study,details[study.id]);
    else add(item,'p','자세한 기록이 없습니다.');
  } catch {
    wait.className='mi-warning';
    wait.textContent='자세한 내용을 읽지 못했습니다. 화면을 새로 고쳐 주십시오.';
  }
}
// The same card on every page that shows a study.
export function studyCard(add,list,study) {
  const el=add(list,'article'), head=add(el,'div',null,'note-head');
  el.setAttribute('data-verdict',study.verdict);
  add(head,'b',verdictName(study.verdict),'note-badge');
  add(head,'small',study.topic+' · '+short(study.date)+' · '+study.id);
  add(el,'h3',study.question);
  add(el,'p',study.conclusion);
  if(study.verdict==='방법 확정') add(el,'small','실행 방법, 위험, 시험 방법 가운데 하나를 잰 연구입니다. 이익을 내는 방법이 아닙니다.');
  const numbers=noteNumbers(study.numbers);
  if(numbers) add(el,'small',numbers);
  const more=add(el,'details');
  add(more,'summary','자세히 보기');
  more.ontoggle=()=>{ more.ontoggle=null; fill(add,more,study); };
  return {el,more};
}

// Studies with both a yearly return and a deepest fall. `to` is what was left after a harder check.
// A high return of a study that did not pass never stands there as if it held, even before somebody writes down its fall.
const doubtful=(study,cagr)=>['탈락','신호만'].includes(study.verdict) && cagr>=high;
export function picturePoints(rows,shaken=falls) {
  return rows.flatMap(study=>{
    const fall=shaken[study.id], [mdd,cagr]=fall?.point??[study.numbers.mddPct,study.numbers.cagrPct];
    return Number.isFinite(mdd) && Number.isFinite(cagr)?[{study,mdd,cagr,to:fall?.to??null,
      why:fall?.why??(doubtful(study,cagr)?'그러나 기준을 넘지 못했습니다.':''),shaken:!!fall || doubtful(study,cagr)}]:[];
  }).sort((a,b)=>a.mdd-b.mdd || b.cagr-a.cagr);
}
export const reached=points=>points.filter(p=>!p.shaken && p.cagr>=goal.cagr && p.mdd<=goal.mdd);

const view={w:360,h:330,left:42,right:16,top:12,bottom:36};

function picture({add,button},box,studies,open) {
  const points=picturePoints(studies), inside=reached(points), pressed=points.map(()=>null);
  const returns=points.flatMap(p=>[p.cagr,p.to??p.cagr]), top=Math.max(38,...returns.map(n=>n+7)), low=Math.min(-26,...returns.map(n=>n-3)), widest=Math.max(80,...points.map(p=>p.mdd+2));
  const X=mdd=>view.left+mdd/widest*(view.w-view.left-view.right), Y=cagr=>view.top+(top-cagr)/(top-low)*(view.h-view.top-view.bottom);
  add(box,'h3','수익과 위험을 한눈에');
  add(box,'p',(inside.length?inside.map(p=>p.study.id).join(', ')+'만 목표 칸 안에 있습니다.':'목표 칸 안에 들어온 연구가 아직 없습니다.')+
    ' 위로 갈수록 연 수익이 높고, 왼쪽일수록 계좌가 덜 줄어든 방법입니다. 표시를 누르면 어떤 연구인지 보여 줍니다.');
  const wrap=add(box,'div',null,'study-plot'), svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  function draw(parent,tag,attrs,text) {
    const el=document.createElementNS('http://www.w3.org/2000/svg',tag);
    for(const [name,value] of Object.entries(attrs)) el.setAttribute(name,value);
    if(text) el.textContent=text;
    parent.append(el);
    return el;
  }
  svg.setAttribute('viewBox','0 0 '+view.w+' '+view.h);
  svg.setAttribute('role','group');
  svg.setAttribute('aria-label','연구 '+points.length+'건의 연 수익과 최대 낙폭');
  wrap.append(svg);
  draw(svg,'rect',{x:X(0),y:Y(top),width:X(goal.mdd)-X(0),height:Y(goal.cagr)-Y(top),class:'plot-goal'});
  draw(svg,'text',{x:X(goal.mdd)+5,y:Y(top)+10,class:'plot-goal-name'},'◀ 목표 칸'+(inside.length?'':' (비어 있음)'));
  for(let cagr=Math.ceil(low/10)*10;cagr<=top;cagr+=10) {
    draw(svg,'line',{x1:X(0),x2:view.w-view.right,y1:Y(cagr),y2:Y(cagr),class:cagr?'plot-grid':'plot-zero'});
    draw(svg,'text',{x:X(0)-5,y:Y(cagr)+4,'text-anchor':'end'},(cagr>0?'+':'')+cagr+'%');
  }
  for(const mdd of [0,20,40,60,80]) draw(svg,'text',{x:X(mdd),y:view.h-view.bottom+15,'text-anchor':'middle'},mdd+'%');
  draw(svg,'text',{x:X(40),y:view.h-5,'text-anchor':'middle'},'계좌가 가장 많이 줄어든 폭(최대 낙폭)');
  const cross=(x,y,r)=>`M${x-r} ${y-r}L${x+r} ${y+r}M${x-r} ${y+r}L${x+r} ${y-r}`;
  points.forEach((p,i)=>{
    const x=X(p.mdd), y=Y(p.cagr), g=draw(svg,'g',{class:'plot-point'+(p.shaken?' is-shaken':''),'data-verdict':p.study.verdict,tabindex:0,role:'button',
      'aria-label':p.study.id+' '+p.study.verdict+'. '+p.study.question+' 연 '+signed(p.cagr)+', 최대 낙폭 '+num(p.mdd,'%')+'. '+p.why});
    draw(g,'circle',{cx:x,cy:y,r:9,class:'plot-ring'});
    if(p.to!==null) {
      const end=Y(p.to);
      draw(g,'line',{x1:x,x2:x,y1:y+5,y2:end-5,class:'plot-fall'});
      draw(g,'path',{d:cross(x,end,3.5),class:'plot-end'});
    }
    if(p.study.verdict==='탈락') draw(g,'path',{d:cross(x,y,4),class:'plot-mark'});
    else draw(g,'circle',{cx:x,cy:y,r:4,class:'plot-mark'});
    g.onfocus=()=>choose(i);
    pressed[i]=g;
  });
  // The marks crowd together near zero, so a tap takes the nearest one instead of asking for a precise hit.
  svg.onclick=event=>{
    const area=svg.getBoundingClientRect(), x=(event.clientX-area.left)*view.w/area.width, y=(event.clientY-area.top)*view.h/area.height;
    const far=p=>Math.min(Math.hypot(X(p.mdd)-x,Y(p.cagr)-y),p.to===null?Infinity:Math.hypot(X(p.mdd)-x,Y(p.to)-y));
    choose(points.reduce((best,p,i)=>far(p)<far(points[best])?i:best,0));
  };
  const legend=add(wrap,'p',null,'plot-legend');
  for(const [mark,text] of [['✕','탈락'],['○','신호만'],['흐린 표시','높아 보였지만 기준을 넘지 못한 연구(점선 끝 ✕는 다시 확인한 수익)']]) {
    const item=add(legend,'span');
    add(item,'b',mark);
    add(item,'span',' '+text);
  }
  const card=add(wrap,'div',null,'plot-card'), steps=add(card,'div',null,'chips'), out=add(card,'div');
  let now=0;
  button(steps,'‹ 이전',()=>choose((now+points.length-1)%points.length));
  button(steps,'다음 ›',()=>choose((now+1)%points.length));
  out.setAttribute('aria-live','polite');
  function choose(i) {
    now=i;
    const p=points[i];
    pressed.forEach((g,at)=>g.setAttribute('aria-pressed',String(at===i)));
    out.replaceChildren();
    out.setAttribute('data-verdict',p.study.verdict);
    const head=add(out,'div',null,'note-head');
    add(head,'b',verdictName(p.study.verdict),'note-badge');
    add(head,'small',p.study.id);
    add(out,'b',p.study.question);
    add(out,'p','연 '+signed(p.cagr)+' · 최대 낙폭 '+num(p.mdd,'%')+(p.why?'\n'+p.why:''));
    button(out,'이 연구 자세히 보기',()=>open(p.study.id));
  }
  // Starts at the highest claim, which is also the best example of how to read the picture.
  if(points.length) choose(points.reduce((best,p,i)=>p.cagr>points[best].cagr?i:best,0));
  const trial=studies.filter(study=>study.verdict==='실전 시험' && !points.some(p=>p.study===study));
  add(box,'small','연 수익과 최대 낙폭이 모두 있는 연구 '+points.length+'건입니다. 연구마다 기간과 종목이 달라 자리는 어림으로만 봅니다.'+
    (trial.length?' 실전 시험 연구 '+trial.map(study=>study.id).join(', ')+'은 시험 기간이 짧아 연 수익이 없으므로 그림에 없습니다.':''));
}

export function renderRecord(ui,box,studies) {
  const {add,button}=ui, done=studies.filter(study=>study.verdict!=='진행 중'), running=studies.filter(study=>study.verdict==='진행 중');
  const count=name=>done.filter(study=>study.verdict===name).length;
  const tiles=add(box,'dl',null,'record-tiles');
  for(const [name,value,note] of [['끝난 연구',done.length+'건','탈락 '+count('탈락')+'건'],['실전에 쓰기로 통과','0건','아직 없습니다'],
    ['실전 시험',count('실전 시험')+'건','R5를 정한 연구 · 증명된 방법 아님'],['지금 연구 중',running.length+'건','결론 없음']]) {
    const tile=add(tiles,'div');
    add(tile,'dt',name);
    add(tile,'dd',value);
    add(tile,'small',note);
  }

  add(box,'h3','지금까지 알게 된 것');
  const learned=add(box,'ol',null,'record-lessons');
  for(const lesson of lessons) {
    const item=add(learned,'li');
    add(item,'b',lesson.text);
    add(item,'p',lesson.why);
    const from=add(item,'div',null,'lesson-from');
    add(from,'small','근거');
    for(const id of lesson.ids) button(from,id,()=>open(id)).setAttribute('aria-label',id+' 연구 보기');
  }

  if(running.length) {
    add(box,'h3','지금 연구 중');
    const now=add(box,'div',null,'record-running');
    for(const study of running) {
      const item=add(now,'details');
      add(item,'summary',study.question);
      add(item,'small',study.topic+' · '+short(study.date)+' 시작 · '+study.id+' · 아직 결론이 없습니다.');
      item.ontoggle=()=>{ item.ontoggle=null; fill(add,item,study); };
    }
  }

  picture(ui,box,studies,open);

  add(box,'h3','주제별로 찾기');
  const topics=[...new Set(done.map(study=>study.topic))].map(name=>[name,done.filter(study=>study.topic===name)]).sort((a,b)=>b[1].length-a[1].length);
  const pick={topic:null,verdict:null,words:'',limit:5};
  const topicBox=add(box,'div',null,'record-topics');
  const breakdown=rows=>verdicts.map(name=>[name,rows.filter(study=>study.verdict===name).length]).filter(([,n])=>n).map(([name,n])=>verdictName(name)+' '+n).join(' · ');
  const topicButtons=[[null,done],...topics].map(([name,rows])=>{
    const el=button(topicBox,'',()=>{ pick.topic=name; pick.limit=5; refresh(); });
    add(el,'b',(name??'모든 주제')+' '+rows.length);
    add(el,'small',breakdown(rows));
    return [name,el];
  });
  const chips=add(box,'div',null,'chips');
  const verdictButtons=[null,...verdicts.filter(count)].map(name=>[name,button(chips,'',()=>{ pick.verdict=name; pick.limit=5; refresh(); })]);
  const search=add(box,'input',null,'record-search');
  search.type='search';
  search.placeholder='낱말로 찾기 (예: 손절, ETF, AI)';
  search.setAttribute('aria-label','연구 기록에서 낱말로 찾기');
  search.oninput=()=>{ pick.words=search.value; pick.limit=5; refresh(); };
  const found=add(box,'p',null,'record-found'), list=add(box,'div',null,'note-list');
  found.setAttribute('aria-live','polite');

  const matches=({topic,verdict,words})=>done.filter(study=>(!topic || study.topic===topic) && (!verdict || study.verdict===verdict) &&
    words.toLowerCase().split(/\s+/).every(word=>[study.id,study.topic,verdictName(study.verdict),study.question,study.conclusion].join(' ').toLowerCase().includes(word)));

  function refresh() {
    const rows=matches(pick);
    for(const [name,el] of topicButtons) el.setAttribute('aria-pressed',String(name===pick.topic));
    for(const [name,el] of verdictButtons) {
      const n=matches({...pick,verdict:name}).length;
      el.textContent=(name?verdictName(name):'모든 판정')+' '+n;
      el.setAttribute('aria-pressed',String(name===pick.verdict));
      el.disabled=!n && name!==pick.verdict;
    }
    found.textContent=rows.length?rows.length+'건을 찾았습니다.':'맞는 연구가 없습니다. 낱말이나 주제를 바꿔 보십시오.';
    list.replaceChildren();
    const cards=new Map(rows.slice(0,pick.limit).map(study=>[study.id,studyCard(add,list,study)]));
    if(rows.length>pick.limit) button(list,'나머지 '+(rows.length-pick.limit)+'건 보기',()=>{ pick.limit=Infinity; refresh(); });
    return cards;
  }
  // From a lesson or a mark in the picture to the study itself.
  function open(id) {
    Object.assign(pick,{topic:null,verdict:null,words:'',limit:Infinity});
    search.value='';
    const {el,more}=refresh().get(id);
    more.open=true;
    el.scrollIntoView?.({block:'start'});
  }
  refresh();
}
