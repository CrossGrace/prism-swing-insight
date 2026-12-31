import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Element,documentStub,globals,page,settle} from './fixtures/fake-dom.mjs';
import {caseRanks,ranks,renderReport,topicRows} from '../dashboard/swing/gui/report-view.mjs';
import {report} from '../dashboard/swing/gui/report-data.mjs';
import {exams} from '../dashboard/swing/gui/exam-data.mjs';
import {livePolicy} from '../dashboard/swing/gui/model.mjs';
import {answers,choiceMeasures,choiceMoney,choices,choiceSteps,doing,limits,measures,picks,policies,scored,scoreMeasures,standing} from '../dashboard/swing/gui/report-text.mjs';
import {studies} from '../dashboard/swing/gui/research-notes.mjs';

const ids=policies.map(policy=>policy.id);
// What 현황 reads, too: the approval on display and the last day the executor wrote. No amounts.
const live=({next='r5',event='STANDING',last='r5',ran=[last],at='2026-12-28T10:00:00',date='2026-12-24',...run}={})=>({now:at+'+09:00',today:at.slice(0,10),
  status:{state:'ok',date,mode:'LIVE',policy:last},evidence:{consent:next==='?'?{state:'missing'}:{state:'ok',event,policy:event==='INVALIDATED'?null:next}},
  calendar:{day:at.slice(0,10),trading:true},ran,...run});
const R5=live();
async function draw(t,run=R5) {
  const asked=[], view={run};
  globals(t,{document:documentStub(),setInterval:fn=>{ view.again=async next=>{ view.run=next; fn(); await settle(); }; return {}; },clearInterval(){},
    fetch:async url=>{ asked.push(url); return view.run?Response.json({view:'live-status',live:{run:view.run,others:view.others}}):new Response('{}',{status:503}); }});
  const ui=page();
  renderReport(ui,'010060');
  view.before=ui.content.textContent;
  await settle();
  const all=tag=>ui.content.all().filter(el=>el.tag===tag), press=text=>all('button').find(el=>el.textContent.trim()===text).onclick();
  return {view,asked,content:ui.content,all,press,group:row=>press(row.name),named:name=>ui.content.all().filter(el=>el.className===name)};
}
const lines=group=>Object.fromEntries(Object.entries(report.lines).map(([id,line])=>[id,line[group]]));

test('the first view does not import the files of the report, and the page has no reader of its own',()=>{
  const read=name=>readFileSync(new URL('../dashboard/swing/gui/'+name,import.meta.url),'utf8');
  assert.match(read('app.mjs'),/import\('\.\/report-view\.mjs'\)/);
  for(const name of ['index.html','research-view.mjs','watch-view.mjs']) assert.doesNotMatch(read(name),/report-(?:view|charts|data|text)|report\.css/);
  assert.doesNotMatch(read('app.mjs'),/from '\.\/report-|report\.css/);
  assert.doesNotMatch(read('report-view.mjs'),/\bfetch\(/);
});

test('the address opens the report under 연구, and the 연구 page leads to it',async t=>{
  const nodes=Object.fromEntries(['h1','#content','#symbol-tabs','#watch-state'].map(key=>[key,new Element(key)]));
  const tabs=['live-status','symbol','agentic-decision','market-intelligence','research'].map(tabId=>Object.assign(new Element('a'),{dataset:{tabId}}));
  const styles=[], sent=[], location={hash:'#/policy-report',hostname:'127.0.0.1',replace(){}};
  let change;
  globals(t,{location,history:{replaceState(){}},window:{addEventListener(_,fn) { change=fn; }},
    document:documentStub({querySelector:key=>nodes[key]??(styles.length && key.includes('report.css')?styles[0]:null),querySelectorAll:()=>tabs,
      head:{append(link) { styles.push(link); link.onload(); }}}),
    fetch:async url=>{ sent.push(url); return url.endsWith('/watchlist')?Response.json({items:[]}):new Response('{}',{status:503}); }});
  await import('../dashboard/swing/gui/app.mjs');
  await settle();
  await settle();
  const current=()=>tabs.filter(tab=>tab.attrs['aria-current']==='page').map(tab=>tab.dataset.tabId);
  // Straight from a bookmark.
  assert.equal(nodes.h1.textContent,'정책 비교 리포트');
  assert.equal(document.title,'PRISM · 정책 비교 리포트');
  assert.deepEqual(current(),['research']);
  assert.equal(nodes['#symbol-tabs'].hidden,true);
  assert.match(nodes['#content'].textContent,/한눈에 비교.*장단점.*그래프.*연구 현황.*읽는 법과 한계/s);
  assert.deepEqual(sent.filter(url=>/snapshot|watchlist/.test(url)),['/api/gui/v1/snapshot?view=live-status']);
  assert.match(nodes['#content'].textContent,/상태 미확인/);
  const links=()=>nodes['#content'].all().filter(el=>el.className==='report-link'), link=()=>links().find(el=>el.href==='#/policy-report');
  const go=async hash=>{ location.hash=hash; change(); await settle(); };
  await go(nodes['#content'].all().find(el=>el.tag==='a').href);
  assert.equal(nodes.h1.textContent,'연구');
  assert.deepEqual(links().map(el=>el.href),['#/hybrid','#/policy-exams','#/policy-report']);
  await go(link().href);
  assert.equal(nodes.h1.textContent,'정책 비교 리포트');
  assert.equal(styles.length,1);
  await go('#/research/010120');
  assert.deepEqual(links(),[]);
});

test('both groups show all four policies with what speaks for and against them, and no broken value',async t=>{
  const {content,group,named,all}=await draw(t), run=livePolicy(R5);
  for(const row of [...report.groups].reverse()) {
    group(row);
    const d=lines(row.id), cards=named('rp-cards')[0].children;
    assert.deepEqual(cards.map(card=>card.attrs['data-policy']),ids);
    policies.forEach((policy,i)=>{
      const text=cards[i].textContent;
      for(const line of [...policy.pros,...policy.cons]) assert.ok(text.includes(line(d,run)),policy.id);
      assert.ok(policy.pros.length && policy.cons.length && text.includes(policy.name) && text.includes('지금 고르면: '+standing(policy,run).now));
    });
    assert.ok(content.textContent.includes(row.note));
    assert.doesNotMatch(content.textContent,/undefined|NaN|null|미확인|Infinity/);
    assert.deepEqual(all('button').filter(el=>report.groups.some(one=>one.name===el.textContent) && el.attrs['aria-pressed']==='true').map(el=>el.textContent),[row.name]);
  }
  for(const text of [...limits,...doing(run).flatMap(row=>[row.name,row.text])]) assert.ok(content.textContent.includes(text));
});

test('best and worst agree with the data, and what reads the same is marked the same',async t=>{
  const {group,named}=await draw(t);
  for(const {id} of report.groups) {
    group(report.groups.find(row=>row.id===id));
    const d=lines(id), rows=named('rp-matrix')[0].children[1].children;
    assert.equal(rows.length,measures.length);
    measures.forEach((measure,at)=>{
      const cells=rows[at].children.slice(1), marked=kind=>ids.filter((_,i)=>cells[i].className==='is-'+kind);
      if(measure.text) return assert.deepEqual([...marked('best'),...marked('worst')],[]);
      const values=ids.map(policy=>measure.value(d[policy])), low=measure.show(Math.min(...values)), high=measure.show(Math.max(...values));
      const same=text=>ids.filter((_,i)=>measure.show(values[i])===text);
      assert.deepEqual(marked('best'),same(measure.better==='low'?low:high),measure.name);
      assert.deepEqual(marked('worst'),same(measure.better==='low'?high:low),measure.name);
      for(const cell of cells) assert.equal(/가장 (좋|나)/.test(cell.textContent),!!cell.className);
    });
  }
  const measure={value:s=>s.n,show:n=>Math.round(n)+'%',better:'low'}, of=(...list)=>ranks(measure,list.map(n=>({n})));
  assert.deepEqual(of(1.1,0.9,5,3),['best','best','worst',null]);
  assert.deepEqual(of(2,undefined,5,3),['best',null,'worst',null]);
  assert.deepEqual(of(2,2,2),[null,null,null]);
});

test('the ways to choose from are compared by what a year brought on average, and the best of them is the first to do',async t=>{
  const real=exams.sizes, scores=exams.scores, draws=async(sizes=real)=>{ exams.sizes=sizes; const p=await draw(t); return p.named('rp-question').find(el=>el.children[0].textContent==='1년 평균으로 견주면'); };
  t.after(()=>{ exams.sizes=real; exams.scores=scores; });
  const table=box=>box.all().find(el=>el.className==='rp-matrix').children[1].children.map(row=>row.children.slice(1).map(cell=>cell.children.at(-1).textContent));
  const size=(id,share,change)=>real.map(row=>row.id===id && row.share===share?{...row,...change}:row);
  const box=await draws(), text=box.textContent;
  // The way of the table is the way of the study: the policy and the share of its command.
  for(const [id,way,part] of scored) {
    assert.ok(real.some(row=>row.id===way && row.share===part),id);
    assert.equal(picks.find(row=>row.id===id).command,'prism-swing live approve '+way.toLowerCase()+(part===100?'':' '+part));
  }
  assert.deepEqual(table(box),[['-0.3%','-2.7%','-1.5%','-1.2%'],['0.3%','40%','7.2%','6.2%'],['29%','31%','35%','32%'],['+2.6%','+8.7%','+3.9%','+5.4%'],['-2%','-7.7%','-4.3%','-4.3%'],['19%','0%','0%','0%']]);
  assert.equal(table(box).length,scoreMeasures.length);
  assert.match(text,/1년 평균이 가장 나은 것은 ‘R6 · 절반’\(-0\.3%\)입니다\. 그래도 4가지 모두 평균은 손실입니다\. 돈을 번다고 확인된 방식은 없습니다\./);
  assert.match(text,/똑같이 절반을 써도 R5는 -1\.5%, R6은 -0\.3%입니다\. 위험을 똑같이 맞추어도 R5·R6·R7 가운데 R6이 묶음 5개 중 4개에서 1등이었습니다\.\s+모의고사 성적표 보기/);
  assert.equal(box.querySelector('a').href,'#/policy-exams');
  assert.equal(picks[0].id,'R6_50');
  // Two stocks come from the other test, with their own share of the account.
  assert.match(text,/두 종목에 50%씩 쓰면 1년 평균과 10%를 잃고 멈출 확률은 R6이 -0\.6%와 1\.3%, R7이 -1\.5%와 7\.9%였습니다\. 한 종목에 절반만 쓸 때보다 돈을 두 배 넣은 값입니다\./);
  const {pairs}=exams;
  t.after(()=>{ exams.pairs=pairs; });
  exams.pairs=pairs.filter(row=>row.id!=='R6');
  assert.match((await draws()).textContent,/멈출 확률은 R7이 -1\.5%와 7\.9%였습니다/);
  exams.pairs=[];
  assert.doesNotMatch((await draws()).textContent,/두 종목에 50%씩|undefined|NaN/);
  exams.pairs=pairs;
  // Made up: another best way, one that gained, one that was not measured, and other places in the four groups.
  assert.match((await draws(size('R7',75,{mean:-.1}))).textContent,/가장 나은 것은 ‘R7 · 4분의 3’\(-0\.1%\)입니다\. 그래도/);
  const gained=(await draws(size('R6',50,{mean:.4}))).textContent;
  assert.match(gained,/가장 나은 것은 ‘R6 · 절반’\(\+0\.4%\)입니다\./);
  assert.doesNotMatch(gained,/모두 평균은 손실|확인된 방식은 없습니다/);
  assert.doesNotMatch((await draws(size('R6',50,{mean:-1.6}))).textContent,/똑같이 절반을 써도/);
  const hole=await draws(size('R6',50,{mean:undefined,hit:undefined}));
  assert.deepEqual(table(hole).map(row=>row[0]).slice(0,2),['미확인','미확인']);
  assert.match(hole.textContent,/가장 나은 것은 ‘R7 · 4분의 3’/);
  assert.doesNotMatch(hole.textContent,/undefined|NaN|null|Infinity|모두 평균은 손실|똑같이 절반을 써도/);
  exams.scores={...scores,new:{...scores.new,R7:{...scores.new.R7,mean:0}}};
  assert.match((await draws()).textContent,/5개 중 3개에서 1등/);
  exams.scores=scores;
  // The years no rule was chosen on: only a confirmed difference is told, and the other verdict is read, too.
  const {differences}=exams, unseen=/규칙을 고를 때 쓰지 않은 2008~2019년에도 R7이 R5보다 1년에 1\.15%포인트 덜 잃었고, 이 차이는 확인됐습니다\./, change=(id,more)=>{ exams.differences=differences.map(row=>row.id===id?{...row,...more}:row); };
  t.after(()=>{ exams.differences=differences; });
  assert.match(text,new RegExp(unseen.source+' R6과 R7의 차이는 우연과 가릴 수 없었습니다\\.'));
  for(const more of [{sure:false},{value:undefined}]) {
    change('A1',more);
    assert.doesNotMatch((await draws()).textContent,/2008~2019년|undefined|NaN/);
  }
  change('C2',{sure:true});
  const both=(await draws()).textContent;
  assert.match(both,unseen);
  assert.doesNotMatch(both,/R6과 R7의 차이는/);
});

test('the four choices stand side by side, and the words follow the numbers and the approval',async t=>{
  const real=report.choices, draws=async(change={},run=R5)=>{ report.choices={...real,...change}; const p=await draw(t,run), box=name=>p.named('rp-question').find(el=>el.children[0].textContent===name); return {...p,box:box('R5와 R7, AI가 간격을 정하면 얼마나 위험할까?'),todo:box('하실 일')}; };
  t.after(()=>{ report.choices=real; });
  const body=(box,at)=>box.all().filter(el=>el.className==='rp-matrix')[at].children[1].children;
  const table=(box,at=0)=>body(box,at).map(row=>row.children.slice(1).map(cell=>cell.children.at(-1).textContent));
  const marks=(box,at=0)=>body(box,at).map(row=>row.children.slice(1).map(cell=>({'is-best':'+','is-worst':'-'})[cell.className]??'.').join(''));
  const p=await draws(), text=p.box.textContent;
  assert.deepEqual(real.rows.map(row=>row.id),choices.map(choice=>choice.id));
  assert.deepEqual(table(p.box),[['22~46%','2~11%','7~28%','2~14%'],['-7~-2%','-2~0%','-4~-1%','-3~-1%'],['29~42%','33~45%','30~36%','31~36%'],['+6~+10%','+3~+5%','+6~+9%','+4~+7%'],
    ['31~64','31~63','102~192','102~188'],['5~12%','1~6%','17~39%','14~38%'],['3~5번','3~5번','5~9번','6~9번']]);
  assert.deepEqual(marks(p.box),['-+.+','-+-+','.+..','+-+.','++--','.+-.','++--']);
  const both=/ 이 둘은 매수 간격에 따라 순서가 바뀌어, 어느 쪽이 덜 위험한지 가를 수 없습니다\./;
  assert.match(text,/가장 위험한 것은 R5에 돈을 모두 쓰는 것\(멈출 확률 22~46%\)이고, 가장 덜 위험한 것은 R5에 절반만 쓰는 것\(2~11%\)과 R7에 4분의 3만 쓰는 것\(2~14%\)입니다\. 이 둘은/);
  assert.match(text,both);
  assert.match(text,/보통 11~27거래일이고, 간격이 넓으면 열 번에 한 번은 93거래일이 넘었습니다\./);
  // One row per kind of steps, and the order of the two reduced ways changes from row to row.
  assert.deepEqual(table(p.box,1),[['40%','7%','16%','6%'],['34%','4%','21%','9%'],['22%','2%','7%','2%']]);
  assert.deepEqual(marks(p.box,1),['-..+','-+..','-+.+']);
  const notes=body(p.box,1).map(row=>row.children[0].children);
  assert.deepEqual(notes.map(([name])=>name.textContent),choiceSteps.map(step=>step.name));
  assert.deepEqual(notes.map(([,note])=>[note.hidden,note.textContent.match(/보통 (\d+)거래일/)[1]]),[[true,'14'],[true,'11'],[true,'27']]);
  assert.match(notes[2][1].textContent,/앞서 낸 답 482개/);
  notes[2][0].onclick();
  assert.equal(notes[2][1].hidden,false);
  notes[2][0].onclick();
  assert.match(text,/0\.4%포인트 높았습니다\. 시작한 달을 달리 뽑으면 -0\.2~1%포인트로 0을 지나므로.*말할 수 없습니다/);
  const told=p.todo.textContent;
  for(const {name,todo} of picks) assert.ok(told.includes(name) && told.includes(todo));
  const typed=p.todo.all().find(el=>el.className==='rp-todo').children.flatMap(item=>item.children.filter(el=>el.tag==='code'));
  assert.deepEqual(typed.map(el=>[el.tag,el.textContent]),['r6 50','r6 50','r6 50 에스엘','r7 50','r7 50 에스엘','r5','r5 50','r7','r7 75'].map(way=>['code','prism-swing live approve '+way]));
  assert.match(told,/직접 입력하셔야 승인됩니다\. 이 화면에서는 승인할 수 없습니다\./);
  assert.deepEqual(p.box.all().filter(el=>el.tag==='figure').map(el=>el.className),['rc rc-pairs','rc rc-trades']);
  // 13.847%: the picture says what the study says.
  assert.match(p.box.all().find(el=>el.className==='rc rc-pairs').textContent,/13\.8%/);
  assert.doesNotMatch(text+told,/undefined|NaN|null|미확인|한 해에/);
  // The group of stocks does not change it, the approval changes one line.
  p.group(report.groups[1]);
  assert.equal(p.box.textContent,text);
  const line=()=>{ const el=p.todo.all().find(el=>el.tag==='p' && (el.hidden || /^지금 승인된/.test(el.textContent))); return el.hidden?null:el.textContent; };
  assert.match(line(),/^지금 승인된 방식은 R5입니다\. 그대로 쓰시려면 다시 승인하지 않으셔도 됩니다\. 비중을 새로 정하실 때는 다시 승인하셔야 합니다\.$/);
  await p.view.again(live({next:'r7'}));
  assert.match(line(),/^지금 승인된 방식은 R7입니다\./);
  await p.view.again(null);
  assert.equal(line(),null);
  // Made up: a gain that is one in every month, a loss, and a way that was not measured.
  assert.match((await draws({gain:{mean:.6,low:.2,high:1.1}})).box.textContent,/0\.6%포인트 높았습니다\. 시작한 달을 달리 뽑으면 0\.2~1\.1%포인트였습니다\./);
  assert.match((await draws({gain:{mean:-.6,low:-1.1,high:-.2}})).box.textContent,/0\.6%포인트 낮았습니다\. 시작한 달을 달리 뽑으면 -1\.1~-0\.2%포인트였습니다\./);
  const less=(await draws({rows:real.rows.filter(row=>row.id!=='R5')})).box;
  assert.deepEqual([0,1].map(at=>table(less,at).map(row=>row[0])),[choiceMeasures,choiceSteps].map(rows=>rows.map(()=>'미확인')));
  assert.match(less.textContent,/가장 위험한 것은 R7에 돈을 모두 쓰는 것/);
  assert.doesNotMatch(less.textContent,/undefined|NaN|null|Infinity/);
  // Made up: only one way is best, so there is no pair to tell apart.
  const single=(await draws({rows:real.rows.map(row=>row.id==='R7_75'?{...row,hit:real.rows.find(other=>other.id==='R7').hit}:row)})).box;
  assert.equal(marks(single)[0],'-+..');
  assert.match(single.textContent,/가장 덜 위험한 것은 R5에 절반만 쓰는 것\(2~11%\)입니다\./);
  assert.doesNotMatch(single.textContent,both);
  // Made up: three are equally bad, which says nothing about them.
  const alone=(await draws({rows:real.rows.map(row=>row.id==='R5_50'?row:{...row,hit:real.rows[0].hit})})).box;
  assert.equal(marks(alone)[0],'.+..');
  assert.match(alone.textContent,/잰 값입니다\. 가장 덜 위험한 것은 R5에 절반만 쓰는 것\(2~11%\)입니다\./);
});

test('buying after ten days of waiting: the question says what it costs, and the words follow the numbers',async t=>{
  const real=report.choices, {hurry}=real, name='오래 못 사면 먼저 사는 것은?', refused=/ 기다리다 못 사면 먼저 사는 규칙은 더 위험해져 넣지 않았습니다\./;
  t.after(()=>{ report.choices=real; });
  const draws=async next=>{ report.choices={...real,hurry:next}; const p=await draw(t), all=p.named('rp-question'); return {...p,box:()=>p.named('rp-question').find(el=>el.children[0].textContent===name),four:all.find(el=>el.children[0].textContent==='R5와 R7, AI가 간격을 정하면 얼마나 위험할까?')}; };
  const p=await draws(hurry), text=p.box().textContent;
  // The rule is written out as '열 거래일' and '열흘'.
  assert.equal(hurry.days,10);
  const names=p.named('rp-question').map(el=>el.children[0].textContent);
  assert.equal(names[names.indexOf('첫 매수까지 얼마나 기다릴까?')+1],name);
  for(const part of ['OCI홀딩스처럼 1년 내내 크게 흔들려 온 종목에서 날마다 바뀌는 AI의 간격으로 재면 첫 매수까지 보통 27거래일을 기다렸고, 열 번에 한 번은 93거래일이 넘었습니다. 열 거래일이 되도록 못 사면 그날 종가에 첫 단계만 사는 규칙을 더하면 거의 모두 10거래일 안에 삽니다.',
    '그 대신 1년 안에 10%를 잃고 멈출 확률이 네 가지 모두 높아졌습니다.',
    '서둘러 산 거래는 더 자주 졌습니다. 이긴 비율은 R5 · 절반 45%(보통 거래 55%), R7 · 4분의 3 16%(보통 거래 21%)입니다. 위험이 비슷해지도록 돈을 줄여 견주면 1년 평균은 R5 · 절반이 0.3%포인트, R7 · 4분의 3이 0.4%포인트 낮았습니다. 그래서 이 규칙을 넣지 않았습니다.',
    '며칠씩 못 사는 것은 고장이 아닙니다. 기다리는 동안 계좌의 돈은 줄지 않습니다.',
    '계좌의 2%로 놓고 잰 값입니다(1년 평균의 견줌은 소수점까지 사는 계산). 계좌 1,271개, 종목 304개를 재었고 위의 종목 묶음 단추와 상관없습니다. 1년 평균이 낮아진 폭은 R5 · 절반 0.09~0.49%포인트, R7 · 4분의 3 0.05~0.66%포인트이며(90% 범위), 주로 작은 회사와 2021~2023년에서 나와 크기는 확실하지 않습니다.'])
    assert.ok(text.includes(part),part);
  const figures=box=>box.all().filter(el=>el.tag==='figure'), shown=box=>figures(box)[0].all().filter(el=>el.tag==='tr').slice(1).map(row=>row.children.map(cell=>cell.textContent));
  assert.deepEqual(figures(p.box()).map(el=>[el.className,el.attrs['aria-label']]),[['rc rc-pairs','10%를 잃고 멈출 확률: 규칙 없이 → 열흘 규칙']]);
  assert.deepEqual(shown(p.box()),[['R5','21.9%','25%'],['R5 · 절반','2.2%','3.4%'],['R7','7.1%','14.2%'],['R7 · 4분의 3','2.5%','5.3%']]);
  assert.match(p.four.textContent,refused);
  p.group(report.groups[1]);
  assert.equal(p.box().textContent,text);
  // Made up: the rule helps in one way, one year is better with it, and its trades win as often.
  const helps=await draws({...hurry,rows:hurry.rows.map(row=>row.id==='R7'?{...row,b:row.a-1}:row),cost:hurry.cost.map((row,i)=>i?{...row,mean:.1,high:.4}:row),wins:hurry.wins.map((row,i)=>i?{...row,hurried:row.usual}:row)}), other=helps.box().textContent;
  assert.match(other,/멈출 확률이 네 가지 가운데 3가지에서 높아졌습니다\./);
  assert.match(other,/이긴 비율은 R5 · 절반 45%/);
  assert.doesNotMatch(other,/네 가지 모두|더 자주 졌습니다|그래서 이 규칙을 넣지 않았습니다|돈을 줄여 견주면|낮아진 폭/);
  assert.doesNotMatch(helps.four.textContent,refused);
  // Made up: a hole in every list, and a data file without the study.
  const hole=(rows,key)=>rows.map((row,i)=>i===1?{...row,[key]:null}:row);
  const holes=await draws({...hurry,late:undefined,rows:hole(hurry.rows,'b'),cost:hole(hurry.cost,'low'),wins:hole(hurry.wins,'usual')});
  assert.deepEqual(shown(holes.box())[1],['R5 · 절반','2.2%','미확인']);
  assert.match(holes.box().textContent,/열 번에 한 번은 미확인거래일.*높아졌는지는 미확인입니다.*R7 · 4분의 3 16%\(보통 거래 미확인\).*R7 · 4분의 3 미확인이며/s);
  // A missing first number is not a zero that everything beats.
  const start=await draws({...hurry,rows:hole(hurry.rows,'a'),cost:hole(hurry.cost,'mean'),wins:hole(hurry.wins,'hurried')});
  assert.doesNotMatch(start.box().textContent,/그래서 이 규칙을/);
  const none=await draws(undefined);
  assert.deepEqual(shown(none.box()),choices.map(choice=>[choice.name,'미확인','미확인']));
  for(const {box,four} of [holes,start,none]) {
    assert.doesNotMatch(box().textContent,/undefined|NaN|null|Infinity|네 가지 모두 높아졌습니다|더 자주 졌습니다/);
    assert.doesNotMatch(four.textContent,refused);
  }
});

test('the sentence about the money says what the programs allow',()=>{
  const source=name=>readFileSync(new URL('../tools/'+name,import.meta.url),'utf8');
  const [,low,high]=source('r5_session.py').match(/not (\d+) <= sum\(a\['weights'\]\) <= (\d+)/), steps=source('swing_live_r7.py').match(/^MONEY = \(([\d, ]+)\)/m)[1].split(',').map(Number);
  const text=choiceMoney(report.choices.money);
  assert.ok(text.includes('쓰기로 정하신 돈의 '+low+'~'+high+'%') && text.includes('늘 '+steps.reduce((a,b)=>a+b)+'%까지만'));
  assert.ok(text.includes('열 번에 여덟 번이 55~69%였습니다'));
  assert.ok(text.includes('다섯째까지만') && /last = 5 if .* in SIXTH else 6/.test(source('swing_live_r6.py')));
  // An approval takes the shares that the page names, and its phrase names the policy and the share.
  const [first,end,step]=source('swing_live_approval.py').match(/^SHARES = range\((\d+), (\d+), (\d+)\)/m).slice(1).map(Number);
  const named=picks.flatMap(({name,todo})=>[...todo.matchAll(/^(R\d)[을를] “계좌의 (\d+)%”로 승인합니다\./g)].map(([,policy,share])=>[name,policy,+share]));
  assert.deepEqual(named,[['R6 · 절반','R6',50],['R5 · 절반','R5',50],['R7 · 4분의 3','R7',75]]);
  for(const {id,command,then} of picks) {
    const [way,part]=id.toLowerCase().split('_'), line='prism-swing live approve '+way;
    assert.deepEqual([command,then],part==='two'?[line+' 50',line+' 50 에스엘']:[line+(part?' '+part:''),undefined]);
  }
  for(const [,,share] of named) assert.ok(share>=first && share<end && (share-first)%step===0);
});

test('one way is better than another only when it is so in every case',()=>{
  const of=(better,...list)=>caseRanks({value:row=>row.v,show:([n])=>Math.round(n)+'%',better},list.map(v=>({v})));
  // The ranges overlap, but the first is lower in both cases.
  assert.deepEqual(of('low',[1,5],[3,8],[2,9]),['best',null,null]);
  assert.deepEqual(of('low',[1,5],[3,8],[4,9]),['best',null,'worst']);
  assert.deepEqual(of('high',[1,5],[3,8],[4,9]),['worst',null,'best']);
  // What reads the same in one case is no better, and neither is an order that changes.
  assert.deepEqual(of('low',[1,5.1],[3,5.4]),[null,null]);
  assert.deepEqual(of('low',[1,5],[2,4],[6,7]),[null,null,'worst']);
  assert.deepEqual(of('low',[1,5],[2,4],[6,7],[7,6]),['best','best','worst','worst']);
  // A mark that more than half would get says nothing.
  assert.deepEqual(of('low',[1,1],[5,6],[6,5],[5,5]),['best',null,null,null]);
  // A way without a list, with a hole in it or with fewer cases has no mark and is not counted.
  assert.deepEqual(of('low',[1,2],undefined,[4,null],[0],[],[6,7]),['best',null,null,null,null,'worst']);
  assert.deepEqual(of('low',undefined,undefined),[null,null]);
  assert.deepEqual(of('low',[1,2],[1,2]),[null,null]);
  assert.deepEqual(of(undefined,[1,2],[6,7]),[null,null]);
});

test('at the same risk all seven ways are drawn, and the words follow the numbers',async t=>{
  const {group,named}=await draw(t);
  const box=()=>named('rp-question').find(el=>el.children[0].textContent==='잃을 위험을 똑같이 맞추면?');
  const names=()=>box().all().filter(el=>/^rc-name/.test(el.attrs.class??'')).map(el=>el.textContent);
  const held=/오래 들고 있는 쪽이 앞섰습니다/, [first,second]=report.groups;
  for(const row of [second,first]) {
    group(row);
    const seen=names(), text=box().textContent;
    assert.equal(seen.length,14);
    assert.equal(new Set(seen).size,7);
    assert.deepEqual(seen.slice(0,7),seen.slice(7));
    assert.deepEqual([seen[0],seen[6]],['코스피200 ETF 들고 있기','R5']);
    assert.match(text,/모두 10%가 되도록.*가장 나은 것은 ‘코스피200 ETF 들고 있기’\(\+3%\), 가장 나쁜 것은 ‘R5’\(-2\.\d%\)/);
    assert.match(text,/7가지 모두 손실이고 가장 나쁜 것은 ‘코스피200 ETF 들고 있기’입니다/);
    assert.match(text,held);
    assert.match(text,row===first?/R7이 R5보다 1%포인트 높았습니다\. 시작한 달을 달리 뽑아 보아도 0\.5~1\.5%포인트였습니다\..*모두 같은 방향입니다/:/R7이 R5보다 2\.1%포인트 높았습니다\./);
    assert.match(text,/작은 회사 348종목에서는 그 차이가 0\.\d%포인트\(-0\.\d~0\.\d\)에 그쳐, 더 낫다고 말할 수 없습니다\. .*R7이 덜 위험했습니다\(멈출 확률 R5 3\d\.\d%, R7 1\d\.\d%\)/);
    assert.match(text,/몫은 코스피200 ETF 38%, R7 2\d%, R5 \d\d%입니다.*보통의 1년은 코스피200 ETF \+4\.4%, R7 [+-]0\.\d%, R5 -(1|0\.9)%가 됩니다/);
    assert.doesNotMatch(text,/undefined|NaN|null|미확인/);
    assert.deepEqual([...new Set(box().all().map(el=>el.attrs['data-id']).filter(Boolean))].sort(),['R5','R7']);
  }
  // Made up: R7 is the best of the later years, and one way did not lose in the early ones.
  const real=report.sameRisk[second.id];
  t.after(()=>{ report.sameRisk[second.id]=real; });
  report.sameRisk[second.id]=real.map(row=>row.id==='R7'?{...row,first:1,later:50}:row);
  group(second);
  assert.match(box().textContent,/7가지 가운데 6가지가 손실/);
  assert.doesNotMatch(box().textContent,held);
  const gain=report.sameRisk.gain[second.id];
  t.after(()=>{ report.sameRisk.gain[second.id]=gain; });
  report.sameRisk.gain[second.id]={mean:-.4,low:-1.2,high:.3,first:.2,later:-.6};
  group(first);
  group(second);
  assert.match(box().textContent,/R7이 R5보다 0\.4%포인트 낮았습니다\. 시작한 달을 달리 뽑으면 방향이 바뀌므로 뚜렷한 차이는 아닙니다\./);
  assert.doesNotMatch(box().textContent,/모두 같은 방향/);
});

test('a stock that has swung as much as OCI all year: the head and the question say its numbers, whichever group is chosen',async t=>{
  const {content,group,named}=await draw(t), {steady,swing}=report, {always,lately,unused}=steady, each=(rows,at)=>rows.map(row=>row[at]+'%');
  const box=()=>named('rp-question').find(el=>el.children[0].textContent==='많이 흔들리는 종목이면?');
  // More money is more risk, whole shares are less, and the stocks that always swung are the riskier ones: also in the stocks used only to check it.
  for(const at of [0,1]) assert.ok(always.R7[at]>always.R7_75[at] && always.R7_75[at]>always.R7_50[at] && always.R7[at]>lately.R7[at] && unused.always.R7[at]>unused.lately.R7[at]);
  assert.ok(steady.oci.range>=steady.limit && steady.year.every((n,i,all)=>n<0 && (!i || n>all[i-1])));
  for(const row of [always,lately]) for(const id of ['R5','R7']) assert.ok(row[id][0]>row[id][1]);
  for(const row of [...report.groups].reverse()) {
    group(row);
    const d=swing[row.id], head=content.children[0].textContent, text=box().textContent, sizes=[always.R7,always.R7_75,always.R7_50];
    assert.match(head,/두 배쯤 흔들립니다/);
    // The head says the same range as the four choices below it.
    assert.ok(head.includes('멈출 확률은 R5 22~46%, R7 7~28%입니다.') && /22~46% → 7~28%\s*R5 → R7/.test(head));
    for(const part of [swing.fullStop.here+'%쯤입니다','1년 내내 흔들린 종목이 '+always.R7[0]+'%, 요즘에만 흔들리는 종목이 '+lately.R7[0]+'%입니다','7월 10일까지 1년 동안 하루 평균 '+steady.oci.range+'% 움직여','정한 돈을 모두 쓰면 '+always.R7[0]+'%, 4분의 3만 쓰면 '+always.R7_75[0]+'%, 절반만 쓰면 '+always.R7_50[0]+'%입니다',
      '계좌의 '+steady.lot+'%라면 차례로 '+each(sizes,1).join(', ')+'입니다','보통의 1년은 차례로 '+steady.year.map(n=>n+'%').join(', ')+'였습니다','확인에만 쓴 작은 회사들만 보아도 '+unused.always.R7[0]+'%와 '+unused.lately.R7[0]+'%로',d.stopCost.typical+'%와 '+d.stopCost.here+'%였습니다','계좌는 '+d.accounts[swing.here]+'개, 종목은 '+d.stocks[swing.here]+'개라'])
      assert.ok(text.includes(part),part);
    assert.deepEqual(box().all().filter(el=>el.tag==='figure').map(el=>el.className),['rc rc-swings','rc rc-compare','rc rc-pairs']);
    assert.doesNotMatch(text,/undefined|NaN|null|미확인/);
  }
  const real=swing.now;
  t.after(()=>{ swing.now=real; });
  swing.now=[{...real[0],range:4.96},...real.slice(1)];
  group(report.groups[1]);
  assert.match(content.children[0].textContent,/의 1\.6배 흔들립니다/);
});

test('how an account begins: the strip shows the numbers, and a year without a winner is said as one',async t=>{
  const {group,named}=await draw(t), kinds=['R5','R6','R7'], pct=n=>n<.5?'<1%':Math.round(n)+'%';
  const box=()=>named('rp-question').find(el=>el.children[0].textContent==='처음 몇 번은 어떤 모습일까?');
  const [first,second]=report.groups;
  for(const row of [second,first]) {
    group(row);
    const d=report.begin[row.id], text=box().textContent, strip=box().all().find(el=>el.className==='rc rc-streaks');
    const cells=strip.all().filter(el=>/^rc-value/.test(el.attrs.class??''));
    assert.deepEqual(cells.map(el=>el.textContent),kinds.flatMap(id=>d[id].lost.map(pct)));
    for(const id of kinds) {
      assert.ok(d[id].lost.every((n,i,all)=>n>=0 && (!i || n<=all[i-1])) && d[id].then<0 && d[id].most>=d[id].longest,id);
      for(const part of [id+'('+pct(d[id].lost[4])+')',id+'('+d[id].win+'거래일)',id+'('+pct(d[id].never)+')',id+'('+d[id].longest+'번)',id+'('+d[id].most+'번)']) assert.ok(text.includes(part),part);
    }
    assert.match(text,/R7에서 작은 손실이 잇따르는 것은 고장이 아니라.*가장 덜 줄어드는 것은 R7\(-4\.\d%\)/);
    assert.doesNotMatch(text,/undefined|NaN|null|미확인|Infinity/);
  }
  // Half of the accounts without a winner within the year: no number of days is claimed.
  const real=report.begin[second.id];
  t.after(()=>{ report.begin[second.id]=real; });
  report.begin[second.id]={...real,R6:{...real.R6,win:null}};
  group(second);
  assert.match(box().textContent,/R6\(1년 넘게\).*가장 오래 걸리는 것은 R6입니다/);
});

test('a measure explains itself on a tap and stays open when the group changes',async t=>{
  const {all,press,group}=await draw(t), note=()=>all('small').find(el=>el.textContent===measures[0].note);
  assert.equal(note().hidden,true);
  press(measures[0].name);
  assert.equal(note().hidden,false);
  group(report.groups[1]);
  assert.equal(note().hidden,false);
  press(measures[0].name);
  assert.equal(note().hidden,true);
});

test('every topic of the notes has an answer, and the counts add up to all studies',async t=>{
  const topics=new Set(studies.map(study=>study.topic));
  assert.deepEqual([...topics].filter(topic=>!answers.some(row=>row.topic===topic)),[]);
  const {named}=await draw(t), items=named('rp-answers')[0].children;
  assert.equal(items.length,answers.length);
  // The numbers of the unseen years are typed in these texts: they are the ones of the study.
  const text=topic=>answers.find(row=>row.topic===topic).answer, {value,free,sure}=exams.differences.find(row=>row.id==='A1');
  assert.ok(sure && text('계좌 운용').includes('2008~2019년에서도 R7이 1년에 '+value.toFixed(2)+'%포인트 덜 잃었고 이 차이는 확인됐습니다. 그 가운데 '+(value-free).toFixed(2)+'%포인트는 덜 사고팔아 아낀 비용입니다.'));
  assert.ok(exams.differences.every(row=>row.id==='A1' || !row.sure));
  assert.match(text('매수 기준'),/나아 보였지만, 2008~2019년에서도 확인되지 않았습니다\./);
  assert.match(text('손절·매도'),/오히려 나빴고, 2008~2019년에는 나아 보였지만 우연과 가릴 수 없었습니다\./);
  assert.match(text('종목 고르기'),/외국인·기관·연기금이 많이 산 종목을 골라도 뚜렷이 낫지 않았습니다\. 임원이 자기 회사 주식을 산 종목도 확인되지 않았습니다\./);
  assert.match(text('검증 방법'),/처음 보는 종목과 처음 보는 해에서 다시 재고,/);
  let sum=0;
  items.forEach((item,i)=>{
    const more=item.children.find(el=>el.tag==='details'), n=Number(more.textContent.match(/(\d+)건 보기/)[1]);
    more.ontoggle();
    const list=more.children[1].children;
    assert.equal(list.length,n);
    assert.ok(item.textContent.includes(answers[i].answer) && list.every(el=>el.className==='' && el.attrs['data-verdict']));
    assert.doesNotMatch(item.textContent,/방법 확정/);
    sum+=n;
  });
  assert.equal(sum,studies.length);
  // A topic that is new in the notes is not lost.
  const rows=topicRows([...studies,{...studies[0],topic:'새 주제'}]);
  assert.equal(rows.at(-1).topic,'새 주제');
  assert.equal(rows.reduce((n,row)=>n+row.studies.length,0),studies.length+1);
});

test('the report says which policy is approved and which one has traded, and follows a change while it stays open',async t=>{
  const p=await draw(t);
  const cards=()=>Object.fromEntries(p.named('rp-cards')[0].children.map(card=>{
    const own=name=>card.all().find(el=>el.className===name);
    return [card.attrs['data-policy'],[own('rp-chip').textContent,own('rp-now').hidden?null:own('rp-now').textContent.replace('지금 고르면: ','')]];
  }));
  const choice=()=>{ const tile=p.all('div').find(el=>el.children[0]?.tag==='dt' && el.children[0].textContent==='다음 결정'); return tile.children[1].textContent; };
  const r7=()=>p.named('rp-doing')[0].children.map(el=>el.textContent).find(text=>/^\s*(?:R[67]|다음 정책)/.test(text));
  const idle={R5:['앞서 실전에 쓴 방식','다시 승인하시면 이 방식으로 돌아갑니다'],R5_60:['R5와 같은 규칙','돈만 줄이면 됩니다'],
    R6:['준비됨 · 승인 전','당분간 사지 않습니다'],R7:['준비됨 · 승인 전','승인하시면 시작합니다']}, on=['지금 실전','지금 이 방식입니다'], best=/R7로 OCI홀딩스 50%와 에스엘 50%를 매매할 준비가 끝났습니다\. 아직 승인 전입니다\. R6과 R7은 직접 승인하시면 시작합니다\./;
  // Everything but the state was there before the answer.
  assert.match(p.view.before,/상태 확인 중.*여섯 번 나누어 사고/s);
  assert.doesNotMatch(p.view.before,/지금 실전|승인 전/);
  assert.deepEqual([cards(),choice()],[{...idle,R5:on},'다음 정책 정하기']);
  assert.match(r7(),best);
  assert.match(r7(),/결정 대기.*08:10~08:40에 승인하시면 그날부터, 장이 끝난 뒤 15:45부터나 쉬는 날에 승인하시면 다음 거래일부터.*R5가 그대로 이어집니다/);
  assert.doesNotMatch(p.content.textContent,/12월 24일부터 실전|확률은 지금/);
  assert.match(p.content.textContent,/아직 돌려 보지 않았습니다/);

  // Approved, but the executor has not started with it. The morning of the approval says today.
  for(const [at,day] of [['2026-12-28T08:15:00','오늘'],['2026-12-28T17:00:00','다음 거래일']]) {
    await p.view.again(live({next:'r7',at}));
    assert.deepEqual(cards(),{...idle,R7:['승인됨 · 첫 매매 전',day+'부터 이 방식으로 매매합니다']});
    assert.equal(choice(),'두 종목을 함께 매매하기');
    assert.match(r7(),new RegExp('R7 실전 기록 쌓기.*진행 중.*'+day+'부터 실제 돈으로.*먼저 팔리지 않으면'));
  }
  await p.view.again(live({next:'r7',at:'2026-12-28T08:15:00',calendar:null}));
  assert.match(cards().R7[1],/^가장 가까운 거래일부터/);
  // The first day with it.
  await p.view.again(live({next:'r7',last:'r7',date:'2026-12-28',ran:['r5','r7']}));
  assert.deepEqual(cards(),{...idle,R7:on});
  assert.match(r7(),/승인하신 뒤로 실제 돈으로 매매합니다/);
  assert.match(p.content.textContent,/기록이 아직 짧습니다/);
  p.group(report.groups[1]);
  assert.deepEqual(cards(),{...idle,R7:on});
  // R6 says the same two things about itself, and that it waits for the average.
  for(const [at,day] of [['2026-12-28T08:15:00','오늘'],['2026-12-28T17:00:00','다음 거래일']]) {
    await p.view.again(live({next:'r6',at}));
    assert.deepEqual([cards(),choice()],[{...idle,R6:['승인됨 · 첫 매매 전',day+'부터 이 방식으로 매매합니다']},'두 종목을 함께 매매하기']);
    assert.match(r7(),new RegExp('^\\s*R6 실전 기록 쌓기\\s+진행 중\\s+승인하셨습니다\\. '+day+'부터 이 방식으로 매매합니다\\. 주가가 200일 평균 위로 올라오기 전에는 사지 않습니다\\.$'));
  }
  await p.view.again(live({next:'r6',last:'r6',date:'2026-12-28',ran:['r5','r6']}));
  assert.deepEqual(cards(),{...idle,R6:on});
  assert.match(r7(),/진행 중\s+승인하신 뒤로 실제 돈으로 매매합니다\. 주가가 200일 평균 위로 올라오기 전에는 사지 않습니다\.$/);
  // Back to R5: R7 has traded, so it is not "before the approval" any more.
  await p.view.again(live({next:'r5',ran:['r5','r7'],date:'2026-12-29',at:'2026-12-29T10:00:00'}));
  assert.deepEqual(cards(),{...idle,R5:on,R7:idle.R5});
  assert.doesNotMatch(r7(),/아직 승인 전/);
  // A withdrawn approval leaves nobody in charge.
  await p.view.again(live({event:'INVALIDATED'}));
  assert.deepEqual(cards(),idle);
  assert.doesNotMatch(r7(),/그대로 이어집니다/);

  // No answer, an answer without the approval, and a reader who may not see the account.
  for(const run of [null,live({next:'?'})]) {
    await p.view.again(run);
    assert.deepEqual(cards(),{...idle,...Object.fromEntries(['R5','R6','R7'].map(id=>[id,['상태 미확인',null]]))});
    assert.equal(choice(),'미확인');
    assert.match(p.content.textContent,/여섯 번 나누어 사고.*1년을 하면 어떻게 끝날까/s);
  }
  await p.view.again({...live({next:'r7',ran:['r5']}),restricted:true});
  assert.equal(cards().R7[0],'승인됨 · 첫 매매 전');
  assert.ok(p.asked.every(url=>url==='/api/gui/v1/snapshot?view=live-status'));
});

test('the second stock is to be decided until it is approved, and what cannot be read is not taken for an approval',async t=>{
  const p=await draw(t,live({next:'r6'})), row=()=>p.named('rp-doing')[0].children.map(el=>el.textContent).find(text=>/종목을 함께 매매하기/.test(text));
  const waits=/^\s*두 종목을 함께 매매하기\s+결정 대기\s+.*준비되었습니다\. 종목마다 직접 승인하셔야 시작합니다\. 명령은 ‘고르실 수 있는 방식’에 있습니다\.$/;
  assert.match(row(),waits);
  for(const run of [{},live({next:'?',last:'?'}),live({next:'r6',event:'INVALIDATED'})]) {
    p.view.others=[{ticker:'005850',name:'에스엘',run}];
    await p.view.again(live({next:'r6'}));
    assert.match(row(),waits);
  }
  p.view.others=[{ticker:'005850',name:'에스엘',run:live({next:'r6',ran:[]})}];
  await p.view.again(live({next:'r6'}));
  assert.match(row(),/^\s*여러 종목을 함께 매매하기\s+진행 중\s+OCI홀딩스와 함께 에스엘도 승인하셨습니다\..*누적 손실 한도 -10%는 모든 종목을 합쳐서 셉니다\.$/);
  await p.view.again(null);
  assert.match(row(),/^\s*두 종목을 함께 매매하기\s+미확인\s/);
});

test('a policy whose past cannot be read is neither new nor used, and a practice run is no real one',()=>{
  const of=run=>Object.fromEntries(policies.map(policy=>[policy.id,standing(policy,livePolicy(run)).state]));
  assert.deepEqual([of(live({next:'r7',ran:null})).R7,of(live({next:'r7',ran:null})).R6],['승인됨','상태 미확인']);
  for(const change of [{mode:'DRY_RUN'},{mode:'HALTED',practiceHalt:true},{synthetic:true}]) {
    const run=live({next:'r7',last:'r7',ran:[]});
    assert.equal(of({...run,status:{...run.status,...change}}).R7,'승인됨 · 첫 매매 전');
  }
  // Without the copy of the approval, the executor of today still knows. An older day does not.
  assert.equal(livePolicy(live({next:'?',last:'r7',date:'2026-12-28'})).next,'R7');
  assert.equal(livePolicy(live({next:'?',last:'r7'})),null);
  assert.equal(livePolicy(live({next:'a1',last:'r7'})).next,'A1');
  assert.equal(livePolicy(live({next:'r10',last:'r7'})).next,'R10');
  assert.equal(livePolicy({...live({next:'r10',last:'r7'}),ticker:'010060'}).next,'R10O1');
  // The approval of 12/24 was saved without a name. The run after it tells, a run before it does not.
  const unnamed=at=>{ const run=live({next:null}); run.evidence.consent.at=at; run.status.at='2026-12-24T06:30:00.000Z'; return livePolicy(run)?.next; };
  assert.deepEqual([unnamed('2026-12-23T23:46:02.000Z'),unnamed('2026-12-27T23:12:00.000Z')],['R5',undefined]);
});
