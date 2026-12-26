import test from 'node:test';
import assert from 'node:assert/strict';
import {Element,documentStub,globals,page} from './fixtures/fake-dom.mjs';
import * as charts from '../dashboard/swing/gui/report-charts.mjs';
import {report} from '../dashboard/swing/gui/report-data.mjs';

const {hundred}=charts, main=['R5','R5_60','R6','R7'], none=n=>Array(n).fill(0);
const zeros={hit:0,median:0,win:0,loss:0,flat:0,trades:{n:0,win:0,avgWin:0,avgLoss:0,payoff:0,perYear:0},wait:{mid:0,p90:0,max:0},hist:none(26),hitByStart:none(55),yearByStart:none(55),
  bands:Object.fromEntries(['p10','p25','p50','p75','p90'].map(name=>[name,none(67)]))};

// Every chart with one set of numbers. S gives the numbers of a policy.
function drawAll(ui,S,group) {
  const box=ui.panel('그래프'), rows=main.map(id=>({id,name:'이름 '+id,s:S(id)})), {falls,stop,money}=report.ladder, made={};
  const put=(kind,...input)=>{ (made[kind]??=[]).push(charts[kind](ui,box,...input)); };
  for(const {id,name,s} of rows) {
    put('people',{id,name,line:s});
    for(const mini of [false,true]) put('ladder',{id,name,money:money[id],falls,stop,mini});
    put('paths',{id,name,months:report.months,bands:s.bands});
  }
  put('timeline',{rows});
  put('outcomes',{rows,...report.hist});
  put('riskMap',{points:Object.keys(report.lines).map(id=>({id,name:'이름 '+id,x:S(id).hit,y:S(id).median,main:main.includes(id),detail:[['11.5%','한 줄']]}))});
  put('sizeCurve',{curves:Object.entries(report.sizes[group]).map(([id,points])=>({id,name:id,points}))});
  put('startLines',{months:report.starts,rows:rows.map(row=>({...row,values:row.s.hitByStart})),title:'멈출 확률'});
  put('startLines',{months:report.starts,rows:rows.map(row=>({...row,values:row.s.yearByStart})),title:'1년 결과',zero:true});
  for(const gap of [false,true]) put('swings',{rows:['R5','R7','R7_50'].map(id=>({id,name:'이름 '+id,values:report.swing[group].hit[id].map((n,i)=>gap && i===2?null:S(id==='R5'?'R6':'R7')===zeros?0:n)})),
    bands:report.swing.bands,here:report.swing.here,label:'종목 하나 · 종목 둘'});
  put('trades',{rows});
  put('streaks',{rows:Object.entries(report.begin[group]).map(([id,{lost}])=>({id,name:'이름 '+id,lost:S(id)===zeros?none(6):lost}))});
  put('waits',{rows});
  put('pairs',{rows:report.three[group].map(({id,one,thirds})=>({id,name:id,a:one.hit,b:thirds.hit})),from:'한 종목',to:'세 종목',unit:'%'});
  put('pairs',{rows:report.idle[group].map(({id,without,interest})=>({id,name:id,a:without.median,b:interest.median})),from:'이자 없음',to:'이자 받음',label:'보통의 1년'});
  put('compare',{rows:report.sameMoney[group].map(row=>({...row,name:row.id})),value:row=>row.year,show:n=>n+'%',label:'1년 결과'});
  put('ranges',{name:'차이와 범위',rows:[{id:'R7',name:'이름',value:1.15,lo:.1,hi:2.15,sure:true,verdict:'확인'},{id:'R7',name:'빈 줄'}],low:-2,high:3,sides:['← 못함','나음 →'],unit:'%포인트',axis:'1년에 %포인트',heads:['견준 것','1년에 나은 만큼','95% 범위','판정']});
  put('tally',{rows:[{name:'주제 하나',parts:[{name:'탈락',count:7,kind:'탈락'},{name:'진행 중',count:0,kind:'진행 중'}]},{name:'빈 주제',parts:[]}]});
  return made;
}
const cases=[['new',id=>report.lines[id].new],['old',id=>report.lines[id].old],['zeros',id=>id==='R6'?zeros:report.lines[id].new]];

test('100 accounts are whole numbers that add up to 100 and stay within one of the exact share',t=>{
  assert.deepEqual(hundred([1,1,1]),[34,33,33]);
  assert.deepEqual(hundred([0,0]),[0,0]);
  globals(t,{document:documentStub()});
  for(const group of ['new','old']) for(const [id,line] of Object.entries(report.lines)) {
    const s=line[group], exact=[s.win,s.flat,s.loss-s.hit,s.hit], counts=hundred(exact);
    assert.equal(counts.reduce((a,b)=>a+b),100);
    counts.forEach((n,i)=>assert.ok(Number.isInteger(n) && Math.abs(n-exact[i])<1.01,id+' '+n+' '+exact[i]));
    const ui=page(), fig=charts.people(ui,ui.panel('사람'),{id,name:id,line:s}), marks=kind=>fig.all().filter(el=>el.tag==='circle' && el.attrs.class==='rc-'+kind).length;
    assert.deepEqual(['gain','flat','loss','stop'].map(marks),counts);
    assert.ok(fig.shown.includes(counts[3]+'개'));
  }
});

for(const [group,S] of cases) test('every chart has a name, a table and no broken number: '+group,t=>{
  globals(t,{document:documentStub()});
  const made=drawAll(page(),S,group==='old'?'old':'new');
  assert.deepEqual(Object.keys(made).sort(),Object.keys(charts).filter(name=>name!=='hundred').sort());
  for(const [kind,figures] of Object.entries(made)) for(const fig of figures) {
    assert.equal(fig.tag,'figure');
    assert.ok(fig.getAttribute('aria-label'),kind);
    if(!fig.className.includes('rc-mini')) assert.ok(fig.all().filter(el=>el.tag==='td').length,kind+' table');
    const svg=fig.querySelector('svg');
    if(svg.onfocus) for(const [act,...more] of [['onfocus'],...['ArrowRight','End','ArrowLeft','Home'].map(key=>['onkeydown',{key,preventDefault(){}}])]) {
      svg[act](...more);
      assert.ok(fig.all().find(el=>el.className==='rc-tip').shown.trim(),kind+' tooltip');
      clean(fig,kind);
    }
    clean(fig,kind);
  }
});
function clean(fig,kind) {
  for(const el of fig.all()) {
    for(const [name,value] of Object.entries({...el.attrs,...el.style})) {
      assert.doesNotMatch(String(value),/NaN|undefined|Infinity|null/,kind+' '+el.tag+' '+name);
      if(['width','height','r'].includes(name)) assert.ok(Number(value)>=0,kind+' '+el.tag+' '+name+' '+value);
    }
    assert.doesNotMatch(el.text??'',/NaN|undefined|Infinity|null/,kind);
  }
}

test('a missing number reads 미확인, never 0',t=>{
  globals(t,{document:documentStub()});
  const ui=page(), s={...report.lines.R7.new,wait:{mid:null,p90:null,max:null}}, fig=charts.waits(ui,ui.panel('기다림'),{rows:[{id:'R7',name:'R7',s}]});
  assert.match(fig.textContent,/미확인/);
  assert.doesNotMatch(fig.textContent,/null|NaN/);
});

test('a band without a number leaves a gap in the line and reads 미확인',t=>{
  globals(t,{document:documentStub()});
  const ui=page(), fig=charts.swings(ui,ui.panel('흔들림'),{rows:[{id:'R7',name:'R7',values:[4,8,null,16,21]}],bands:report.swing.bands,here:3,label:'OCI홀딩스'}), of=kind=>fig.all().filter(el=>el.attrs.class===kind);
  assert.deepEqual([of('rc-line').length,of('rc-mark').length,of('rc-here').length],[2,4,1]);
  assert.deepEqual(fig.all().filter(el=>el.tag==='td').map(el=>el.textContent),['4%','8%','미확인','16%','21%']);
});

test('the results show the stopped accounts apart from the others, and the last bin is open ended',t=>{
  globals(t,{document:documentStub()});
  const ui=page(), fig=charts.outcomes(ui,ui.panel('결과'),{rows:[{id:'R7',name:'R7',s:report.lines.R7.old}],...report.hist});
  const names=fig.all().filter(el=>el.tag==='th' && el.attrs.scope==='row').map(el=>el.textContent);
  assert.deepEqual([names[0],names[1],names[26],names.length],['10%를 잃고 멈춤','-10% ~ -8%','+40% 이상',28]);
  assert.ok(fig.all().some(el=>el.tag==='text' && el.textContent==='+40% 이상'));
  // The stopped ones and the rest are all accounts: the same number as in the text and in the picture of 100 accounts.
  for(const [id,line] of Object.entries(report.lines)) for(const s of Object.values(line)) {
    assert.equal(s.hist.length,26,id);
    assert.ok(Math.abs(s.hist.reduce((a,b)=>a+b)/report.accounts*100+s.hit-100)<.06,id);
  }
});

test('on a small phone the numbers of the results stay inside the picture and apart from each other',t=>{
  globals(t,{document:documentStub()});
  t.after(()=>{ delete Element.prototype.clientWidth; });
  const drawn=width=>{
    Object.defineProperty(Element.prototype,'clientWidth',{configurable:true,get:()=>width});
    const ui=page(), fig=charts.outcomes(ui,ui.panel('결과'),{rows:main.map(id=>({id,name:id,s:report.lines[id].new})),...report.hist}), lines=new Map();
    assert.ok(fig.querySelector('svg').attrs.viewBox.startsWith('0 0 '+width+' '));
    // Digits need 7 and Korean letters 12, as in the charts.
    for(const {attrs,textContent:text} of fig.all().filter(el=>el.tag==='text')) {
      const size=[...text].reduce((n,c)=>n+(c>'\u1100'?12:7),0), from=Number(attrs.x)-size*({middle:.5,end:1}[attrs['text-anchor']]??0);
      lines.set(attrs.y,[...lines.get(attrs.y)??[],[from,from+size,text]]);
    }
    for(const line of lines.values()) line.sort((a,b)=>a[0]-b[0]).forEach(([from,to,text],i)=>{
      assert.ok(from>=(line[i-1]?.[1]??0) && to<=width,width+' '+text);
    });
    return fig.all().some(el=>el.tag==='text' && el.textContent==='+30');
  };
  assert.deepEqual([270,310,340,600].map(drawn),[false,false,true,true]);
});

test('the ladder shows the running total and where everything is sold',t=>{
  globals(t,{document:documentStub()});
  const ui=page(), box=ui.panel('사는 방법'), {falls,stop,money}=report.ladder, text=id=>charts.ladder(ui,box,{id,name:id,money:money[id],falls,stop}).textContent;
  assert.match(text('R5'),/60%.*6번째까지 사면 바로 모두 팜.*모두 팜 6번째를 산 직후/s);
  assert.match(text('R7'),/-10\.9%.*더 사지 않고 모두 팜/);
  assert.match(text('R7'),/26%/);
});

test('the box with the numbers of a mark stays inside the picture on a phone',t=>{
  globals(t,{document:documentStub()});
  const ui=page(), fig=charts.outcomes(ui,ui.panel('결과'),{rows:[{id:'R7',name:'R7',s:report.lines.R7.new}],...report.hist});
  const svg=fig.querySelector('svg'), tip=fig.all().find(el=>el.className==='rc-tip'), plot=fig.all().find(el=>el.className==='rc-plot');
  Object.assign(plot,{clientWidth:340});
  Object.assign(tip,{offsetWidth:214});
  svg.onfocus();
  for(let i=0;i<report.lines.R7.new.hist.length+1;i++) {
    const left=parseFloat(tip.style.left);
    assert.ok(left>=0 && left+214<=340,tip.shown+' '+left);
    svg.onkeydown({key:'ArrowRight',preventDefault(){}});
  }
});

test('a share that rounds to nothing is not called 0%',t=>{
  globals(t,{document:documentStub()});
  const ui=page(), few={...report.lines.R5_60.new,hist:report.lines.R5_60.new.hist.map((n,i)=>i===20?3:i===21?0:n)};
  const row=charts.outcomes(ui,ui.panel('결과'),{rows:[{id:'R5_60',name:'R5 · 돈 60%',s:few}],...report.hist}).all().filter(el=>el.tag==='td').map(el=>el.textContent);
  assert.deepEqual([row[21],row[22]],['0.1% 미만','0%']);
});

test('pairs below zero start at the left of the zero line and carry their sign',t=>{
  globals(t,{document:documentStub()});
  const ui=page(), fig=charts.pairs(ui,ui.panel('이자'),{rows:[{id:'R7',name:'R7',a:-1.9,b:.6}],from:'이자 없음',to:'이자 받음',label:'보통의 1년'});
  const [a,b]=fig.all().filter(el=>el.tag==='circle').map(el=>Number(el.attrs.cx)), zero=Number(fig.all().find(el=>el.attrs.class==='rc-zero').attrs.x1);
  assert.ok(a<zero && zero<b);
  assert.equal(fig.getAttribute('aria-label'),'보통의 1년: 이자 없음 → 이자 받음');
  assert.deepEqual(fig.all().filter(el=>el.tag==='td').map(el=>el.textContent),['-1.9%','+0.6%']);
});

test('a pair close to zero has room for its number on the left',t=>{
  globals(t,{document:documentStub()});
  const ui=page(), draw=rows=>charts.pairs(ui,ui.panel('크기'),{rows:rows.map(([a,b])=>({id:'R7',name:'R7',a,b})),from:'앞',to:'뒤',label:'확률'});
  const lefts=fig=>fig.all().filter(el=>el.tag==='text' && el.attrs['text-anchor']==='end').map(el=>Number(el.attrs.x)-7*el.textContent.length), zero=fig=>Number(fig.all().find(el=>el.attrs.class==='rc-grid').attrs.x1);
  const close=draw([[23.2,16.1],[1.9,.6]]), far=draw([[23.2,16.1],[11.5,6.2]]);
  assert.ok(lefts(close).every(x=>x>=0) && lefts(far).every(x=>x>=0));
  assert.ok(zero(close)>zero(far),'the room is only taken where it is needed');
});
