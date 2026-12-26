// Pictures of the policy report. Every function draws one figure into `box` and returns it.
// Rows: outcomes, trades and waits take [{id,name,s}] with s = one policy of report-data.mjs; timeline takes [{id,name}];
// streaks takes [{id,name,lost}] with lost = the chance in % that the first 1, 2, 3 … trades all lose;
// pairs takes [{id,name,a,b}] (from and to are the names of a and b, which may be below zero); compare takes any [{id,name,…}] with value(row) and show(number).
// ranges takes [{id,name,value,lo,hi,sure,verdict,more}]: a value with the range it may lie in; low and high are the ends of the axis, more the extra cells of the table, foot the place for the one legend of several figures.
// swings takes [{id,name,values}] with one chance in % per band; `here` is the band with `label` above it.
// Colours come from report.css by data-id. Missing numbers read 미확인.
const known=Number.isFinite, clamp=(n,low,high)=>Math.min(high,Math.max(low,n)), sum=list=>list.reduce((a,b)=>a+b,0);
const num=(n,unit='',digits=1)=>known(n)?n.toLocaleString('ko-KR',{maximumFractionDigits:digits})+unit:'미확인';
const pct=n=>num(n,'%'), signed=n=>(n>0?'+':'')+pct(n), day=n=>num(n,'거래일');
const month=text=>text.slice(0,4)+'년 '+Number(text.slice(5))+'월';
const highest=(rows,value,least=0)=>Math.max(least,...rows.map(value).filter(known));
// Room a text needs in an 11 px label: Korean letters are about twice as wide as digits.
const wide=text=>sum([...text].map(c=>c>'\u1100'?12:7));

function draw(parent,tag,attrs={},text) {
  const el=document.createElementNS('http://www.w3.org/2000/svg',tag);
  for(const [name,value] of Object.entries(attrs)) if(value!=null) el.setAttribute(name,value);
  if(text!=null) el.textContent=text;
  parent.append(el);
  return el;
}

// The picture is drawn at the width it gets, so that its letters keep their size on a phone and on a desktop.
function figure(ui,box,kind,name,height,{id,width,title=name}={}) {
  const el=ui.add(box,'figure',null,'rc rc-'+kind);
  el.setAttribute('aria-label',name);
  if(title) {
    const head=ui.add(el,'figcaption');
    if(id) key(ui,head,id);
    ui.add(head,'span',title);
  }
  const w=width??clamp(Math.round(el.clientWidth||340),260,720), plot=ui.add(el,'div',null,'rc-plot');
  const svg=draw(plot,'svg',{viewBox:`0 0 ${w} ${height}`,role:'img','aria-label':name});
  plot.style.maxWidth=Math.round(w*1.25)+'px';
  return {el,plot,svg,w,h:height,name};
}

function key(ui,parent,id,shape='dot') { ui.add(parent,'i',null,'rc-key is-'+shape).setAttribute('data-id',id??''); }

function legend(ui,{el},items) {
  const list=ui.add(el,'p',null,'rc-legend');
  for(const [id,name,shape] of items) {
    const item=ui.add(list,'span');
    key(ui,item,id,shape);
    ui.add(item,'span',name);
  }
}

function numbers(ui,{el,name},heads,rows) {
  const more=ui.add(el,'details',null,'rc-numbers');
  ui.add(more,'summary','숫자로 보기');
  const area=ui.add(more,'div'), table=ui.add(area,'table');
  area.tabIndex=0;
  area.setAttribute('role','region');
  area.setAttribute('aria-label',name+' 표');
  const head=ui.add(ui.add(table,'thead'),'tr'), body=ui.add(table,'tbody');
  for(const text of heads) ui.add(head,'th',text).setAttribute('scope','col');
  for(const cells of rows) {
    const line=ui.add(body,'tr');
    cells.forEach((text,i)=>{ const cell=ui.add(line,i?'td':'th',text); if(!i) cell.setAttribute('scope','row'); });
  }
}

// Tooltip and keyboard for every chart. items: {x,y,title,lines:[[value,name,id]],box:[x,y,w,h]}. The nearest item answers, so nobody has to hit a small mark.
// cross: [top,bottom] of a vertical line instead of a ring. weight: how much a sideways and an up-and-down distance count.
function explore(ui,{plot,svg,w,h,name},items,{cross,weight=[1,1]}={}) {
  if(!items.length) return;
  const mark=draw(svg,'g',{class:'rc-now'}), tip=ui.add(plot,'div',null,'rc-tip');
  let now=null;
  tip.hidden=true;
  tip.setAttribute('role','status');
  svg.setAttribute('tabindex',0);
  svg.setAttribute('role','group');
  svg.setAttribute('aria-label',name+'. 왼쪽과 오른쪽 화살표 키로 값을 하나씩 봅니다.');
  function choose(i) {
    if(i===now) return;
    now=i;
    mark.replaceChildren();
    tip.replaceChildren();
    tip.hidden=i===null;
    if(i===null) return;
    const {x,y,title,lines,box}=items[i];
    if(cross) draw(mark,'line',{x1:x,x2:x,y1:cross[0],y2:cross[1]});
    else if(box) draw(mark,'rect',{x:box[0]-1,y:box[1]-1,width:box[2]+2,height:box[3]+2,rx:3});
    else draw(mark,'circle',{cx:x,cy:y,r:10});
    ui.add(tip,'b',title);
    for(const [value,text,id] of lines) {
      const line=ui.add(tip,'span');
      if(id) key(ui,line,id,'line');
      ui.add(line,'strong',value);
      if(text) ui.add(line,'span',text);
    }
    // Beside the mark, and never past an edge of the picture: near the middle of a phone neither side has room for a long line.
    const low=!cross && y>h/2, room=plot.clientWidth||w, at=x/w*room, size=tip.offsetWidth||0;
    Object.assign(tip.style,{left:clamp(x>w/2?at-12-size:at+12,0,Math.max(0,room-size))+'px',
      top:low?'auto':(cross?cross[0]:y)/h*100+'%',bottom:low?(h-y)/h*100+'%':'auto'});
  }
  function nearest(event) {
    const area=svg.getBoundingClientRect(), x=(event.clientX-area.left)*w/area.width, y=(event.clientY-area.top)*h/area.height;
    const far=({box,...p})=>{
      const dx=box?Math.max(box[0]-x,0,x-box[0]-box[2]):p.x-x, dy=box?Math.max(box[1]-y,0,y-box[1]-box[3]):p.y-y;
      return Math.hypot(dx*weight[0],dy*weight[1]);
    };
    choose(items.reduce((best,p,i)=>far(p)<far(items[best])?i:best,0));
  }
  svg.onpointerdown=svg.onpointermove=nearest;
  svg.onpointerleave=event=>{ if(event.pointerType==='mouse') choose(null); };
  svg.onfocus=()=>{ if(now===null) choose(0); };
  svg.onblur=()=>choose(null);
  svg.onkeydown=event=>{
    const last=items.length-1, at=now??-1;
    const to={ArrowRight:Math.min(last,at+1),ArrowDown:Math.min(last,at+1),ArrowLeft:Math.max(0,at-1),ArrowUp:Math.max(0,at-1),Home:0,End:last,Escape:null}[event.key];
    if(to===undefined) return;
    event.preventDefault();
    choose(to);
  };
}

function ticks(low,high,count=5) {
  const rough=(high-low)/count || 1, size=10**Math.floor(Math.log10(rough)), step=[1,2,5,10].find(n=>n*size>=rough)*size, list=[];
  for(let n=Math.ceil(low/step-1e-9);n*step<=high+1e-9;n++) list.push(Number((n*step).toFixed(6)));
  return list;
}
const path=points=>points.map(([x,y],i)=>(i?'L':'M')+x.toFixed(1)+' '+y.toFixed(1)).join('');
const cross=(x,y,r)=>`M${x-r} ${y-r}L${x+r} ${y+r}M${x-r} ${y+r}L${x+r} ${y-r}`;
function grid(svg,values,Y,x1,x2,show,strong) {
  for(const n of values) {
    draw(svg,'line',{x1,x2,y1:Y(n),y2:Y(n),class:n===strong?'rc-zero':'rc-grid'});
    draw(svg,'text',{x:x1-6,y:Y(n)+4,'text-anchor':'end'},show(n));
  }
}
function years(svg,months,X,y) {
  months.forEach((text,i)=>{ if(text.endsWith('-01') && X(i)<X(months.length-1)-14) draw(svg,'text',{x:X(i),y,'text-anchor':i?'middle':'start'},text.slice(2,4)+'년'); });
}

// Whole numbers that add up to 100: the largest remainders are rounded up.
export function hundred(parts) {
  const all=sum(parts.map(n=>n||0));
  if(!all) return parts.map(()=>0);
  const exact=parts.map(n=>(n||0)/all*100), whole=exact.map(Math.floor);
  const order=exact.map((n,i)=>[n-whole[i],i]).sort((a,b)=>b[0]-a[0]);
  for(let i=0,left=100-sum(whole);i<left;i++) whole[order[i][1]]++;
  return whole;
}

export function people(ui,box,{id,name,line}) {
  const parts=[['gain','이익으로 끝남',line.win],['flat','한 번도 못 삼',line.flat],['loss','손실로 끝남',line.loss-line.hit],['stop','10% 잃고 멈춤',line.hit]];
  const counts=hundred(parts.map(part=>part[2])), fig=figure(ui,box,'people',name+': 계좌 100개로 1년을 시작하면 '+parts.map(([,text],i)=>text+' '+counts[i]+'개').join(', '),160,{id,width:160,title:name});
  counts.flatMap((n,i)=>Array(n).fill(parts[i][0])).forEach((kind,i)=>{
    const x=8+i%10*16, y=8+Math.floor(i/10)*16;
    draw(fig.svg,'circle',{cx:x,cy:y,r:kind==='flat'?5.5:6.5,class:'rc-'+kind});
    if(kind==='stop') draw(fig.svg,'path',{d:cross(x,y,2.5),class:'rc-x'});
  });
  if(!sum(counts)) draw(fig.svg,'text',{x:80,y:84,'text-anchor':'middle'},'미확인');
  const list=ui.add(fig.el,'ul',null,'rc-counts');
  parts.forEach(([kind,text],i)=>{
    const item=ui.add(list,'li');
    ui.add(item,'i',null,'rc-dot is-'+kind);
    ui.add(item,'span',text);
    ui.add(item,'b',counts[i]+'개');
  });
  numbers(ui,fig,['1년 뒤','비율'],parts.map(([,text,value])=>[text,pct(value)]));
  return fig.el;
}

export function ladder(ui,box,{id,name,money,falls,stop,mini}) {
  const all=money.map((_,i)=>sum(money.slice(0,i+1))), last=money.length-1, buysAll=money.length===falls.length, top=Math.max(60,all[last]);
  // With every step bought, R5 sells `stop`% below the average price. The last buy itself is already lower than that, so it is followed by selling everything.
  const average=100*(1-all[last]/sum(money.map((n,i)=>n/(1-falls[i]/100)))), limit=100-(100-average)*(1-stop/100), atOnce=falls[last]>=limit;
  const sold=!buysAll?'더 사지 않고 모두 팜':atOnce?(last+1)+'번째까지 사면 바로 모두 팜':'다 산 뒤 평균보다 '+pct(stop)+' 아래면 모두 팜';
  const rule=buysAll?sold+'(평균 매수가보다 '+pct(stop)+' 아래면 팔기 때문)':pct(-falls[last+1])+'에 닿으면 모두 팝니다';
  const label=name+' 사는 방법: '+money.map((n,i)=>pct(-falls[i])+'에 '+pct(n)).join(', ')+'. '+rule;
  if(mini) {
    const fig=figure(ui,box,'mini',label,70,{width:150,title:''}), Y=fall=>6+(fall-falls[0])/(falls.at(-1)-falls[0])*50, X=n=>8+n/top*138;
    draw(fig.svg,'path',{d:`M3 2V62M0.5 59L3 63L5.5 59`,class:'rc-axis'});
    money.forEach((n,i)=>{
      if(i) draw(fig.svg,'rect',{x:8,y:Y(falls[i])-2.5,width:X(all[i-1])-9,height:5,class:'rc-before','data-id':id});
      draw(fig.svg,'rect',{x:X(all[i]-n),y:Y(falls[i])-2.5,width:X(n)-8,height:5,rx:1,class:'rc-bar','data-id':id});
    });
    const y=buysAll?66:Y(falls.at(-1));
    draw(fig.svg,'line',{x1:3,x2:148,y1:y,y2:y,class:'rc-limit'});
    return fig.el;
  }
  const foot=30+(falls.at(-1)-falls[0])*25, sellY=buysAll?foot+26:foot, fig=figure(ui,box,'ladder',label,sellY+24,{id,title:name}), {svg,w}=fig;
  const Y=fall=>30+(fall-falls[0])*25, X=n=>58+n/top*(w-58-78);
  draw(svg,'text',{x:0,y:10},'기준보다');
  draw(svg,'text',{x:58,y:10},'넣는 돈(계좌의 %)');
  draw(svg,'text',{x:w,y:10,'text-anchor':'end'},'지금까지');
  draw(svg,'path',{d:`M50 18V${sellY}M46.5 ${sellY-5}L50 ${sellY}L53.5 ${sellY-5}`,class:'rc-axis'});
  money.forEach((n,i)=>{
    const y=Y(falls[i]);
    draw(svg,'text',{x:42,y:y+4,'text-anchor':'end'},pct(-falls[i]));
    draw(svg,'circle',{cx:50,cy:y,r:2.5,class:'rc-step'});
    if(i) draw(svg,'rect',{x:58,y:y-6,width:X(all[i-1])-60,height:12,class:'rc-before','data-id':id});
    draw(svg,'rect',{x:X(all[i]-n),y:y-6,width:X(n)-58,height:12,rx:2,class:'rc-bar','data-id':id});
    draw(svg,'text',{x:X(all[i])+5,y:y+4,class:'rc-value'},'+'+pct(n));
    draw(svg,'text',{x:w,y:y+4,'text-anchor':'end'},pct(all[i]));
  });
  draw(svg,'line',{x1:46,x2:w,y1:sellY,y2:sellY,class:'rc-limit'});
  if(!buysAll) draw(svg,'text',{x:42,y:sellY+4,'text-anchor':'end'},pct(-falls[last+1]));
  draw(svg,'text',{x:58,y:sellY+15,class:'rc-value'},sold);
  explore(ui,fig,money.map((n,i)=>({x:X(all[i]),y:Y(falls[i]),box:[58,Y(falls[i])-6,X(all[i])-58,12],title:(i+1)+'번째 매수',
    lines:[[pct(-falls[i]),'처음 가격보다'],[pct(n),'이번에 넣는 돈',id],[pct(all[i]),'지금까지 넣은 돈']]})));
  numbers(ui,fig,['단계','기준보다','넣는 돈','지금까지'],[...money.map((n,i)=>[(i+1)+'번째 매수',pct(-falls[i]),pct(n),pct(all[i])]),
    ['모두 팜',buysAll && atOnce?(last+1)+'번째를 산 직후':pct(buysAll?-limit:-falls[last+1]),'–','–']]);
  return fig.el;
}

export function timeline(ui,box,{rows}) {
  const row=52, bottom=rows.length*row+4, fig=figure(ui,box,'timeline','산 날부터 언제까지 들고 있나',bottom+30), {svg,w}=fig, X=n=>8+(n-1)/39*(w-22);
  for(const n of [1,10,20,30,40]) {
    draw(svg,'line',{x1:X(n),x2:X(n),y1:20,y2:bottom,class:'rc-grid'});
    draw(svg,'text',{x:X(n),y:bottom+14,'text-anchor':n===1?'start':n===40?'end':'middle'},n+'일');
  }
  draw(svg,'text',{x:w/2,y:bottom+28,'text-anchor':'middle'},'산 날부터 센 거래일');
  const items=[], told=[];
  rows.forEach(({id,name},i)=>{
    const y=i*row, long=id.startsWith('R7'), rule=long?'10일째부터 마감마다 확인, 이익이면 40일째까지':'10일째 마감에 모두 팜';
    draw(svg,'text',{x:0,y:y+15,class:'rc-name'},name);
    draw(svg,'text',{x:wide(name)+10,y:y+15,class:'rc-back'},rule);
    if(long) draw(svg,'rect',{x:X(10),y:y+26,width:X(40)-X(10),height:12,rx:3,class:'rc-before','data-id':id});
    draw(svg,'rect',{x:X(1),y:y+26,width:X(10)-X(1),height:12,rx:3,class:'rc-bar','data-id':id});
    if(long) for(let n=11;n<40;n++) draw(svg,'circle',{cx:X(n),cy:y+32,r:1.3,class:'rc-step'});
    for(const n of long?[10,40]:[10]) draw(svg,'circle',{cx:X(n),cy:y+32,r:6,class:'rc-mark is-end','data-id':id});
    items.push({x:X(10),y:y+32,box:[X(1),y+24,X(long?40:10)-X(1),16],title:name,lines:long?[['10일째','손실이면 팜',id],['11~39일째','마감에 손실이 되면 팜'],['40일째','남은 것을 모두 팜']]:[['10일째','마감에 모두 팜',id]]});
    told.push([name,'10일째',long?'손실이면 팔고 이익이면 듦':'모두 팜',long?'40일째':'10일째']);
  });
  explore(ui,fig,items);
  numbers(ui,fig,['방식','첫 확인','하는 일','늦어도 파는 날'],told);
  return fig.el;
}

// s.hist holds the accounts that finished their year. The stopped ones (s.hit) get a bar of their own, left of everything.
export function outcomes(ui,box,{rows,first,step}) {
  const row=92, bins=rows[0]?.s.hist.length??0, end=first+(bins-1)*step, bottom=22+rows.length*row;
  const fig=figure(ui,box,'outcomes','1년 결과가 퍼진 모양',bottom+32), {svg,w}=fig, low=first-3*step, X=n=>6+(n-low)/(end+step-low)*(w-14);
  const share=rows.map(({s})=>{ const all=sum(s.hist)||1; return s.hist.map(n=>n/all*(100-(s.hit||0))); }), top=Math.max(1,...share.flat(),...rows.map(({s})=>s.hit||0));
  const range=i=>i===bins-1?signed(end)+' 이상':signed(first+i*step)+' ~ '+signed(first+(i+1)*step), part=n=>n>0 && n<.05?'0.1% 미만':pct(n);
  draw(svg,'line',{x1:X(0),x2:X(0),y1:20,y2:bottom,class:'rc-zero'});
  const stopped='10% 잃고 멈춤';
  draw(svg,'text',{x:0,y:12,class:'rc-value'},stopped);
  draw(svg,'text',{x:Math.max(X(0),wide(stopped))+4,y:12},'이익으로 끝남 →');
  const items=[];
  rows.forEach(({id,name,s},r)=>{
    const base=22+(r+1)*row-4, Y=n=>base-n/top*56, x=X(clamp(s.median,first,end+step)), left=X(low), width=X(low+2*step)-left;
    draw(svg,'text',{x:w-2,y:base-52,'text-anchor':'end',class:'rc-name rc-back'},name);
    draw(svg,'text',{x:w-2,y:base-36,'text-anchor':'end',class:'rc-back'},'가운데 '+signed(s.median));
    draw(svg,'line',{x1:left,x2:X(end+step),y1:base,y2:base,class:'rc-grid'});
    draw(svg,'rect',{x:left,y:Y(s.hit||0),width,height:base-Y(s.hit||0),class:'rc-stop'});
    draw(svg,'text',{x:Math.max(left+width/2,wide(pct(s.hit))/2),y:Y(s.hit||0)-4,'text-anchor':'middle',class:'rc-value rc-back'},pct(s.hit));
    items.push({x:left+width/2,y:base-30,box:[left,Y(s.hit||0),width,base-Y(s.hit||0)],title:name+' · 10%를 잃고 멈춤',lines:[[pct(s.hit),'의 계좌가 해를 마치기 전에 멈춤',id]]});
    share[r].forEach((n,i)=>{
      const from=X(first+i*step), size=X(first+(i+1)*step)-from;
      if(n) draw(svg,'rect',{x:from+.5,y:Y(n),width:size-1,height:base-Y(n),class:'rc-bar','data-id':id});
      items.push({x:from+size/2,y:base-30,box:[from,Y(n),size,base-Y(n)],title:name+' · '+range(i),lines:[[part(n),'의 계좌가 이 칸에서 끝남',id]]});
    });
    draw(svg,'path',{d:`M${x-5} ${base+9}L${x+5} ${base+9}L${x} ${base+1}Z`,class:'rc-middle'});
  });
  // The last label is long: on a small phone it needs the room of the number before it.
  const last=signed(end)+' 이상', room=w-2-wide(last);
  for(const n of [-10,0,10,20,30]) if(n>=first && n<end && X(n)+wide('+'+n)/2<=room) draw(svg,'text',{x:X(n),y:bottom+17,'text-anchor':'middle'},(n>0?'+':'')+n);
  draw(svg,'text',{x:w-2,y:bottom+17,'text-anchor':'end'},last);
  draw(svg,'text',{x:w/2,y:bottom+31,'text-anchor':'middle'},'1년 결과(%) · ▲는 한가운데 계좌');
  explore(ui,fig,items,{weight:[1,50]});
  numbers(ui,fig,['1년 결과',...rows.map(row=>row.name)],[['10%를 잃고 멈춤',...rows.map(({s})=>pct(s.hit))],...share[0]?.map((_,i)=>[range(i),...share.map(list=>part(list[i]))])??[],['한가운데 계좌',...rows.map(({s})=>signed(s.median))]]);
  return fig.el;
}

export function riskMap(ui,box,{points}) {
  const fig=figure(ui,box,'risk','멈출 확률과 보통의 1년',330), {svg,w}=fig, left=40, right=w-10, top=30, bottom=284;
  const maxX=highest(points,p=>p.x,10)*1.08, low=Math.min(-1,...points.map(p=>p.y).filter(known))*1.12, high=highest(points,p=>p.y)+.3;
  const X=n=>left+8+n/maxX*(right-left-8), Y=n=>top+(high-n)/(high-low)*(bottom-top);
  grid(svg,ticks(low,high),Y,left,right,signed,0);
  for(const n of ticks(0,maxX)) draw(svg,'text',{x:X(n),y:bottom+16,'text-anchor':'middle'},n+'%');
  draw(svg,'text',{x:(left+right)/2,y:bottom+34,'text-anchor':'middle'},'1년 안에 10%를 잃고 멈출 확률');
  draw(svg,'text',{x:0,y:12},'보통의 1년');
  draw(svg,'text',{x:right,y:12,'text-anchor':'end',class:'rc-value'},'↖ 왼쪽 위일수록 낫습니다');
  const spots=points.filter(p=>known(p.x) && known(p.y)).sort((a,b)=>!!b.main-!!a.main).map(p=>({...p,px:X(p.x),py:Y(p.y)})), dots=spots.map(p=>[p.px-14,p.py-8,28,16]), taken=[];
  const free=([x,y,width,height],own)=>x>=left+2 && x+width<=right && y>=top-4 && y+height<=bottom && ![...taken,...dots.filter((_,i)=>i!==own)].some(b=>x<b[0]+b[2] && b[0]<x+width && y<b[1]+b[3] && b[1]<y+height);
  // Names go beside their mark. Where marks crowd together they step away and a thin line leads back.
  spots.forEach((p,own)=>{
    const width=wide(p.name)+4, tries=[];
    for(let r=11;r<150;r+=9) for(const a of [0,180,-45,45,-90,90,-135,135,-20,20]) {
      const cx=p.px+r*Math.cos(a*Math.PI/180), cy=p.py+r*Math.sin(a*Math.PI/180), c=Math.cos(a*Math.PI/180);
      tries.push([c>.1?cx:c<-.1?cx-width:cx-width/2,cy-7,width,14,cx,cy,r]);
    }
    const spot=tries.find(spot=>free(spot,own))??tries[0];
    taken.push(spot);
    if(spot[6]>14) draw(svg,'line',{x1:p.px,y1:p.py,x2:spot[4],y2:spot[5],class:'rc-lead'});
    draw(svg,'text',{x:spot[0]+2,y:spot[1]+11,class:p.main?'rc-name':'rc-small'},p.name);
  });
  for(const p of [...spots].reverse()) draw(svg,'circle',{cx:p.px,cy:p.py,r:p.main?6:5,class:'rc-mark'+(p.main?'':' is-hollow'),'data-id':p.id});
  explore(ui,fig,spots.map(p=>({x:p.px,y:p.py,title:p.name,lines:[[pct(p.x),'멈출 확률',p.id],[signed(p.y),'보통의 1년'],...p.detail??[]]})));
  numbers(ui,fig,['방식','멈출 확률','보통의 1년'],points.map(p=>[p.name,pct(p.x),signed(p.y)]));
  return fig.el;
}

export function sizeCurve(ui,box,{curves}) {
  const all=curves.flatMap(c=>c.points.map(p=>({...p,id:c.id,name:c.name}))).filter(p=>known(p.money) && known(p.hit));
  const fig=figure(ui,box,'size','넣은 돈과 멈출 확률',270), {svg,w}=fig, left=40, right=w-14, top=26, bottom=222;
  const maxX=highest(all,p=>p.money,5)*1.15, maxY=highest(all,p=>p.hit,5)*1.15, X=n=>left+n/maxX*(right-left), Y=n=>bottom-n/maxY*(bottom-top);
  grid(svg,ticks(0,maxY),Y,left,right,pct,0);
  for(const n of ticks(0,maxX)) draw(svg,'text',{x:X(n),y:bottom+16,'text-anchor':'middle'},n+'%');
  draw(svg,'text',{x:(left+right)/2,y:bottom+34,'text-anchor':'middle'},'평균으로 주식에 들어가 있는 돈(계좌의 %)');
  draw(svg,'text',{x:0,y:12},'10%를 잃고 멈출 확률');
  for(const {id,name} of curves) {
    const points=all.filter(p=>p.id===id).sort((a,b)=>a.money-b.money), last=points.at(-1);
    if(!last) continue;
    draw(svg,'path',{d:path(points.map(p=>[X(p.money),Y(p.hit)])),class:'rc-line','data-id':id});
    for(const p of points) draw(svg,'circle',{cx:X(p.money),cy:Y(p.hit),r:p.k===1?6.5:4,class:'rc-mark'+(p.k===1?'':' is-hollow'),'data-id':id});
    draw(svg,'text',{x:X(last.money)-9,y:Y(last.hit)-9,'text-anchor':'end',class:'rc-name rc-back'},name);
  }
  explore(ui,fig,all.map(p=>({x:X(p.money),y:Y(p.hit),title:p.name+' · 정한 돈의 '+num(p.k*100,'%',0),lines:[[pct(p.hit),'멈출 확률',p.id],[pct(p.money),'평균으로 들어간 돈']]})));
  legend(ui,fig,[...curves.map(c=>[c.id,c.name,'line']),['','큰 점: 정한 돈 그대로','dot']]);
  numbers(ui,fig,['방식','정한 돈의','들어간 돈','멈출 확률'],all.map(p=>[p.name,num(p.k*100,'%',0),pct(p.money),pct(p.hit)]));
  return fig.el;
}

export function swings(ui,box,{rows,bands,here,label}) {
  const fig=figure(ui,box,'swings','하루에 움직이는 폭과 10%를 잃고 멈출 확률',274), {svg,w}=fig, left=40, right=w-4, top=22, bottom=208, one=(right-left)/bands.length;
  const high=highest(rows.flatMap(row=>row.values),n=>n,5)*1.08, X=i=>left+(i+.5)*one, Y=n=>bottom-n/high*(bottom-top), half=wide(label)/2;
  draw(svg,'rect',{x:left+here*one,y:top-4,width:one,height:bottom-top+4,class:'rc-here'});
  draw(svg,'text',{x:clamp(X(here),left+half,w-half),y:12,'text-anchor':'middle',class:'rc-value'},label);
  draw(svg,'text',{x:0,y:12},'멈출 확률');
  grid(svg,ticks(0,high),Y,left,right,pct,0);
  bands.forEach((text,i)=>(wide(text)>one-4?text.split(' '):[text]).forEach((part,k)=>draw(svg,'text',{x:X(i),y:bottom+16+k*14,'text-anchor':'middle'},part)));
  draw(svg,'text',{x:(left+right)/2,y:bottom+50,'text-anchor':'middle'},'종목이 하루에 움직이는 폭(고가와 저가의 차이)');
  for(const {id,values} of rows) {
    // A missing value leaves a gap.
    values.forEach((n,i)=>{ if(i && known(n) && known(values[i-1])) draw(svg,'path',{d:path([[X(i-1),Y(values[i-1])],[X(i),Y(n)]]),class:'rc-line','data-id':id}); });
    values.forEach((n,i)=>{ if(known(n)) draw(svg,'circle',{cx:X(i),cy:Y(n),r:5,class:'rc-mark','data-id':id}); });
  }
  explore(ui,fig,bands.map((text,i)=>({x:X(i),y:top,title:'하루에 '+text,lines:rows.map(row=>[pct(row.values[i]),row.name,row.id])})),{cross:[top,bottom],weight:[1,0]});
  legend(ui,fig,rows.map(row=>[row.id,row.name,'line']));
  numbers(ui,fig,['하루에 움직이는 폭',...rows.map(row=>row.name)],bands.map((text,i)=>[text,...rows.map(row=>pct(row.values[i]))]));
  return fig.el;
}

export function startLines(ui,box,{months,rows,title,zero}) {
  const fig=figure(ui,box,'starts',title,230), {svg,w}=fig, left=40, right=w-8, top=10, bottom=196, show=zero?signed:pct;
  const values=rows.flatMap(row=>row.values).filter(known), low=Math.min(0,...values)*1.08, high=Math.max(zero?0:5,...values)*1.08+.01;
  const X=i=>left+6+i/Math.max(1,months.length-1)*(right-left-6), Y=n=>top+(high-n)/(high-low)*(bottom-top);
  grid(svg,ticks(low,high),Y,left,right,show,0);
  years(svg,months,X,bottom+16);
  draw(svg,'text',{x:(left+right)/2,y:bottom+32,'text-anchor':'middle'},'계좌를 시작한 달');
  for(const {id,values} of rows) draw(svg,'path',{d:path(values.flatMap((n,i)=>known(n)?[[X(i),Y(n)]]:[])),class:'rc-line','data-id':id});
  explore(ui,fig,months.map((text,i)=>({x:X(i),y:top,title:month(text)+' 시작',lines:rows.map(row=>[show(row.values[i]),row.name,row.id])})),{cross:[top,bottom],weight:[1,0]});
  legend(ui,fig,rows.map(row=>[row.id,row.name,'line']));
  numbers(ui,fig,['시작한 달',...rows.map(row=>row.name)],months.map((text,i)=>[month(text),...rows.map(row=>show(row.values[i]))]));
  return fig.el;
}

export function paths(ui,box,{id,name,months,bands}) {
  const fig=figure(ui,box,'paths',name+': 100으로 시작한 계좌들이 지나온 길',250,{id}), {svg,w}=fig, left=34, right=w-8, top=10, bottom=216;
  // The same scale for every policy, unless one leaves it, so that switching between them compares.
  const low=Math.min(60,...bands.p10), high=Math.max(145,...bands.p90), X=i=>left+4+i/Math.max(1,months.length-1)*(right-left-4), Y=n=>top+(high-n)/(high-low)*(bottom-top);
  grid(svg,ticks(low,high),Y,left,right,n=>num(n),100);
  years(svg,months,X,bottom+16);
  const area=(a,b)=>path([...bands[b].map((n,i)=>[X(i),Y(n)]),...bands[a].map((n,i)=>[X(i),Y(n)]).reverse()])+'Z';
  draw(svg,'path',{d:area('p10','p90'),class:'rc-area is-outer','data-id':id});
  draw(svg,'path',{d:area('p25','p75'),class:'rc-area is-inner','data-id':id});
  draw(svg,'path',{d:path(bands.p50.map((n,i)=>[X(i),Y(n)])),class:'rc-line','data-id':id});
  draw(svg,'text',{x:(left+right)/2,y:bottom+32,'text-anchor':'middle'},'시작할 때 = 100');
  const between=(a,b,i)=>num(bands[a][i])+' ~ '+num(bands[b][i]);
  explore(ui,fig,months.map((text,i)=>({x:X(i),y:top,title:month(text),lines:[[num(bands.p50[i]),'한가운데 계좌',id],[between('p25','p75',i),'열 계좌 가운데 다섯은 이 사이'],[between('p10','p90',i),'열 계좌 가운데 여덟은 이 사이']]})),{cross:[top,bottom],weight:[1,0]});
  legend(ui,fig,[[id,'한가운데 계좌','line'],[id,'열 가운데 다섯','inner'],[id,'열 가운데 여덟','outer']]);
  numbers(ui,fig,['달','한가운데','열 가운데 다섯','열 가운데 여덟'],months.map((text,i)=>[month(text),num(bands.p50[i]),between('p25','p75',i),between('p10','p90',i)]));
  return fig.el;
}

export function trades(ui,box,{rows}) {
  const row=68, fig=figure(ui,box,'trades','거래 열 번 가운데 이기는 횟수와 평균 이익·손실',rows.length*row+4), {svg,w}=fig;
  const loss=highest(rows,({s})=>-s.trades.avgLoss,1), win=highest(rows,({s})=>s.trades.avgWin,1), one=(w-108)/(loss+win), mid=50+loss*one;
  const items=[];
  rows.forEach(({id,name,s:{trades:t}},i)=>{
    const y=i*row, wins=clamp(Math.round((t.win||0)/10),0,10), down=Math.max(0,-t.avgLoss||0)*one, up=Math.max(0,t.avgWin||0)*one;
    draw(svg,'text',{x:0,y:y+16,class:'rc-name'},name);
    for(let k=0;k<10;k++) draw(svg,'circle',{cx:92+k*13,cy:y+12,r:4.5,class:k<wins?'rc-gain':'rc-flat'});
    draw(svg,'text',{x:224,y:y+16},'열 번에 '+wins+'번 이익');
    draw(svg,'rect',{x:mid-1-down,y:y+28,width:down,height:14,rx:3,class:'rc-down'});
    draw(svg,'rect',{x:mid+1,y:y+28,width:up,height:14,rx:3,class:'rc-gain'});
    draw(svg,'text',{x:mid-down-6,y:y+39,'text-anchor':'end',class:'rc-value'},signed(t.avgLoss));
    draw(svg,'text',{x:mid+up+6,y:y+39,class:'rc-value'},signed(t.avgWin));
    draw(svg,'line',{x1:mid,x2:mid,y1:y+24,y2:y+46,class:'rc-zero'});
    items.push({x:mid,y:y+35,box:[mid-1-down,y+26,down+up+2,18],title:name,lines:[[pct(t.win),'이긴 거래의 비율',id],[signed(t.avgWin),'이긴 거래의 평균'],[signed(t.avgLoss),'진 거래의 평균'],[num(t.payoff),'손익비(평균 이익 ÷ 평균 손실)']]});
  });
  explore(ui,fig,items,{weight:[0,1]});
  const yearly=rows.some(({s})=>known(s.trades.perYear));
  numbers(ui,fig,['방식','승률','건수','평균 이익','평균 손실','손익비',...(yearly?['한 해에']:[])],rows.map(({name,s:{trades:t}})=>[name,pct(t.win),num(t.n,'건'),signed(t.avgWin),signed(t.avgLoss),num(t.payoff),...(yearly?[num(t.perYear,'번')]:[])]));
  return fig.el;
}

// A strip per policy, darker where a losing start is more likely.
export function streaks(ui,box,{rows}) {
  const row=38, top=20, count=Math.max(...rows.map(r=>r.lost.length)), fig=figure(ui,box,'streaks','처음부터 잇달아 손실로 끝날 확률',top+rows.length*row), {svg,w}=fig;
  const left=Math.max(...rows.map(r=>wide(r.name)))+8, one=(w-left)/count, share=n=>n>0 && n<.5?'<1%':num(n,'%',0), items=[];
  for(let k=0;k<count;k++) draw(svg,'text',{x:left+(k+.5)*one,y:12,'text-anchor':'middle'},k+1+'번');
  rows.forEach(({id,name,lost},i)=>{
    const y=top+i*row;
    draw(svg,'text',{x:0,y:y+21,class:'rc-name'},name);
    lost.forEach((n,k)=>{
      const x=left+k*one+1, box=[x,y+1,one-2,row-4];
      draw(svg,'rect',{x,y:box[1],width:box[2],height:box[3],rx:4,class:'rc-heat','fill-opacity':known(n)?(n*.008).toFixed(3):0});
      draw(svg,'text',{x:x+box[2]/2,y:y+21,'text-anchor':'middle',class:'rc-value'},share(n));
      items.push({x:x+box[2]/2,y:y+17,box,title:name+' · '+(k?'처음 '+(k+1)+'번이 모두 손실':'첫 거래가 손실'),lines:[[share(n),'1년 안에 이렇게 시작한 계좌',id]]});
    });
  });
  explore(ui,fig,items);
  numbers(ui,fig,['방식',...rows[0].lost.map((_,k)=>k+1+'번')],rows.map(({name,lost})=>[name,...lost.map(share)]));
  return fig.el;
}

export function waits(ui,box,{rows}) {
  const row=58, bottom=rows.length*row+2, fig=figure(ui,box,'waits','첫 매수까지 기다리는 거래일',bottom+18), {svg,w}=fig, most=highest(rows,({s})=>s.wait.p90,10), X=n=>2+n/most*(w-60);
  for(const n of ticks(0,most)) {
    draw(svg,'line',{x1:X(n),x2:X(n),y1:22,y2:bottom,class:'rc-grid'});
    draw(svg,'text',{x:X(n),y:bottom+14,'text-anchor':n?'middle':'start'},n+'일');
  }
  const items=rows.map(({id,name,s:{wait}},i)=>{
    const y=i*row, middle=X(wait.mid||0), end=X(wait.p90||0);
    draw(svg,'text',{x:0,y:y+15,class:'rc-name rc-back'},name);
    draw(svg,'text',{x:w,y:y+15,'text-anchor':'end',class:'rc-back'},'절반은 '+num(wait.mid,'일')+' 안 · 가장 길게 '+num(wait.max,'일'));
    draw(svg,'rect',{x:X(0),y:y+26,width:end-X(0),height:12,rx:3,class:'rc-before','data-id':id});
    draw(svg,'circle',{cx:middle,cy:y+32,r:6,class:'rc-mark is-end','data-id':id});
    draw(svg,'text',{x:end+6,y:y+36,class:'rc-value rc-back'},num(wait.p90,'일'));
    return {x:middle,y:y+32,box:[X(0),y+24,end-X(0),16],title:name,lines:[[day(wait.mid),'절반은 이 안에 삼',id],[day(wait.p90),'열 번에 아홉 번은 이 안에 삼'],[day(wait.max),'가장 오래 기다린 때']]};
  });
  explore(ui,fig,items,{weight:[0,1]});
  ui.add(fig.el,'p','둥근 표시까지 절반, 막대 끝까지 열 번에 아홉 번은 첫 매수를 합니다.','rc-note');
  numbers(ui,fig,['방식','절반','열에 아홉','가장 길게'],rows.map(({name,s:{wait}})=>[name,day(wait.mid),day(wait.p90),day(wait.max)]));
  return fig.el;
}

export function pairs(ui,box,{rows,from,to,unit='%',label}) {
  const row=56, bottom=rows.length*row, fig=figure(ui,box,'pairs',(label?label+': ':'')+from+' → '+to,bottom+18), {svg,w}=fig, ends=rows.flatMap(r=>[r.a,r.b]).filter(known);
  const most=Math.max(1,...ends), least=Math.min(0,...ends), show=n=>(least && n>0?'+':'')+num(n,unit), from0=start=>n=>start+((n||0)-least)/(most-least)*(w-start-52);
  // A number next to a mark close to zero needs room on its left.
  const tight=rows.some(({a,b})=>known(a) && known(b) && from0(10)(Math.min(a,b))-15<wide(show(Math.min(a,b)))), X=from0(least || tight?54:10);
  for(const n of ticks(least,most)) {
    draw(svg,'line',{x1:X(n),x2:X(n),y1:22,y2:bottom,class:least && !n?'rc-zero':'rc-grid'});
    draw(svg,'text',{x:X(n),y:bottom+14,'text-anchor':'middle'},show(n));
  }
  const items=rows.map(({id,name,a,b},i)=>{
    const y=i*row, right=X(a)>=X(b)?1:-1;
    draw(svg,'text',{x:0,y:y+15,class:'rc-name rc-back'},name);
    draw(svg,'line',{x1:X(a),x2:X(b),y1:y+36,y2:y+36,class:'rc-line','data-id':id});
    draw(svg,'circle',{cx:X(a),cy:y+36,r:6,class:'rc-mark is-hollow','data-id':id});
    draw(svg,'circle',{cx:X(b),cy:y+36,r:6,class:'rc-mark is-end','data-id':id});
    draw(svg,'text',{x:X(a)+right*11,y:y+40,'text-anchor':right>0?'start':'end',class:'rc-back'},show(a));
    draw(svg,'text',{x:X(b)-right*11,y:y+40,'text-anchor':right>0?'end':'start',class:'rc-value rc-back'},show(b));
    return {x:(X(a)+X(b))/2,y:y+36,box:[Math.min(X(a),X(b))-8,y+27,Math.abs(X(a)-X(b))+16,18],title:name,lines:[[show(a),from],[show(b),to,id]]};
  });
  explore(ui,fig,items,{weight:[0,1]});
  legend(ui,fig,[['',from,'ring'],['',to,'dot']]);
  numbers(ui,fig,['방식',from,to],rows.map(({name,a,b})=>[name,show(a),show(b)]));
  return fig.el;
}

export function ranges(ui,box,{name,rows,low,high,sides,unit,axis,heads,foot}) {
  const row=44, top=20, bottom=top+rows.length*row, fig=figure(ui,box,'ranges',name,bottom+32), {svg,w}=fig, X=n=>8+(n-low)/((high-low)||1)*(w-16);
  const show=n=>known(n)?(n>0?'+':'')+n.toFixed(2):'미확인', full=n=>show(n)+(known(n)?unit:''), range=({lo,hi})=>known(lo) && known(hi)?show(lo)+' ~ '+show(hi):'미확인';
  for(const n of ticks(low,high,6)) {
    draw(svg,'line',{x1:X(n),x2:X(n),y1:n?top:0,y2:bottom,class:n?'rc-grid':'rc-zero'});
    draw(svg,'text',{x:X(n),y:bottom+14,'text-anchor':'middle'},(n>0?'+':'')+n);
  }
  draw(svg,'text',{x:X(0)-7,y:11,'text-anchor':'end'},sides[0]);
  draw(svg,'text',{x:X(0)+7,y:11},sides[1]);
  draw(svg,'text',{x:w/2,y:bottom+29,'text-anchor':'middle'},axis);
  const items=rows.map(r=>({...r,verdict:known(r.value)?r.verdict:'미확인'})).map((r,i)=>{
    const {id,value,lo,hi,sure}=r, y=top+i*row+32, there=known(value), wide=there && known(lo) && known(hi);
    draw(svg,'text',{x:0,y:y-16,class:'rc-name rc-back'},r.name);
    draw(svg,'text',{x:w,y:y-16,'text-anchor':'end',class:'rc-value rc-back'},show(value)+(there && sure?' 확인':''));
    if(wide) draw(svg,'line',{x1:X(lo),x2:X(hi),y1:y,y2:y,class:'rc-line','data-id':id});
    if(there) draw(svg,'circle',{cx:X(value),cy:y,r:6,class:'rc-mark'+(sure?'':' is-hollow'),'data-id':id});
    const from=wide?X(lo):X(there?value:0)-8;
    return {r,x:X(there?value:0),y,box:[from,y-9,wide?X(hi)-from:16,18],title:r.name,lines:there?[[full(value),heads[1],id],[range(r),heads[2]],[r.verdict]]:[['미확인']]};
  });
  explore(ui,fig,items,{weight:[0,1]});
  numbers(ui,fig,heads,items.map(({r})=>[r.name,full(r.value),known(r.value)?range(r):'미확인',...(r.more??[]).map(full),r.verdict]));
  if(foot) legend(ui,{el:foot},[['','확인됨','dot'],['','우연과 가릴 수 없음','ring'],['','참값이 있을 만한 범위(95%)','line']]);
  return fig.el;
}

export function compare(ui,box,{rows,value,show=signed,label}) {
  const row=46, fig=figure(ui,box,'compare',label,rows.length*row+4), {svg,w}=fig, text=n=>known(n)?show(n):'미확인';
  const low=Math.min(0,...rows.map(value).filter(known)), high=highest(rows,value), start=low?56:2, one=(w-start-56)/((high-low)||1), zero=start-low*one;
  const items=rows.map((r,i)=>{
    const n=value(r), y=i*row, size=Math.abs(n||0)*one, x=n<0?zero-1-size:zero+1;
    draw(svg,'text',{x:0,y:y+15,class:'rc-name'},r.name);
    draw(svg,'rect',{x,y:y+23,width:size,height:14,rx:3,class:'rc-bar','data-id':r.id});
    draw(svg,'text',{x:n<0?x-6:x+size+6,y:y+34,'text-anchor':n<0?'end':'start',class:'rc-value'},text(n));
    draw(svg,'line',{x1:zero,x2:zero,y1:y+20,y2:y+40,class:'rc-zero'});
    return {x:x+size/2,y:y+30,box:[x,y+21,size,18],title:r.name,lines:[[text(n),label,r.id]]};
  });
  explore(ui,fig,items,{weight:[0,1]});
  numbers(ui,fig,['방식',label],rows.map(r=>[r.name,text(value(r))]));
  return fig.el;
}

export function tally(ui,box,{rows}) {
  const row=42, fig=figure(ui,box,'tally','주제마다 연구의 수와 판정',rows.length*row), {svg,w}=fig, total=r=>sum(r.parts.map(p=>p.count)), one=(w-4)/highest(rows,total,1), items=[];
  const kinds=[...new Set(rows.flatMap(r=>r.parts.filter(p=>p.count).map(p=>p.name)))], order=['실전 시험','측정 연구','신호만','탈락','진행 중'], place=name=>(order.indexOf(name)+1)||99;
  kinds.sort((a,b)=>place(a)-place(b));
  rows.forEach((r,i)=>{
    const y=i*row;
    draw(svg,'text',{x:0,y:y+15,class:'rc-name'},r.name);
    draw(svg,'text',{x:wide(r.name)+10,y:y+15},total(r)+'건');
    let x=0;
    for(const part of [...r.parts].sort((a,b)=>place(a.name)-place(b.name))) {
      if(!part.count) continue;
      const width=part.count*one-2, count=String(part.count);
      draw(svg,'rect',{x,y:y+21,width,height:16,rx:3,class:'rc-part','data-verdict':part.name});
      if(width>wide(count)+6) draw(svg,'text',{x:x+width/2,y:y+33,'text-anchor':'middle',class:'rc-inside','data-verdict':part.name},count);
      items.push({x:x+width/2,y:y+29,box:[x,y+21,width,16],title:r.name,lines:[[count+'건',part.name]]});
      x+=width+2;
    }
  });
  explore(ui,fig,items,{weight:[1,20]});
  const list=ui.add(fig.el,'p',null,'rc-legend');
  for(const name of kinds) { const item=ui.add(list,'span'); ui.add(item,'i',null,'rc-key is-dot').setAttribute('data-verdict',name); ui.add(item,'span',name); }
  numbers(ui,fig,['주제',...kinds,'모두'],rows.map(r=>[r.name,...kinds.map(name=>String(sum(r.parts.filter(p=>p.name===name).map(p=>p.count)))),String(total(r))]));
  return fig.el;
}
