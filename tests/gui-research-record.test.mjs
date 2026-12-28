import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {documentStub,globals,page,settle} from './fixtures/fake-dom.mjs';
import {goal,noteNumbers,picturePoints,reached,renderRecord,studyDetail,verdictName,verdicts} from '../dashboard/swing/gui/research-record.mjs';
import {falls,lessons,rechecks} from '../dashboard/swing/gui/research-overview.mjs';
import {studies} from '../dashboard/swing/gui/research-notes.mjs';
import {details} from '../dashboard/swing/gui/research-details.mjs';
import {check} from '../tools/research_notes.mjs';

const none={trades:null,winPct:null,avgWinPct:null,avgLossPct:null,payoff:null,cagrPct:null,mddPct:null};
const numbers={trades:120,winPct:55.5,avgWinPct:3.1,avgLossPct:-2.9,payoff:1.07,cagrPct:4.2,mddPct:18};
const note=(change={},more={})=>({id:'N1299-1',date:'2026-12-25',topic:'계좌 운용',verdict:'탈락',question:'시험용 질문입니까?',conclusion:'시험용 결론입니다.',numbers,
  detail:{tried:'시험해 봤습니다.',data:'시험용 자료입니다.',period:'2021-01 ~ 2026-07-10',why:'기준에 못 미쳤습니다.',meaning:'쓰지 않습니다.',
    rows:[{name:'지금 방식(비교)',...none,cagrPct:1},{name:'시험한 방법',...numbers}],...more},...change});
const running=note({id:'N1299-2',verdict:'진행 중',conclusion:null,numbers:none},{data:null,period:null,why:null,meaning:null,rows:[]});

function draw(t,rows=studies) {
  globals(t,{document:documentStub()});
  const ui=page(), box=ui.panel('연구 기록');
  renderRecord(ui,box,rows);
  const all=tag=>box.all().filter(el=>el.tag===tag), press=text=>all('button').find(el=>el.textContent.startsWith(text));
  return {box,all,press,cards:()=>all('article'),search:box.all().find(el=>el.tag==='input')};
}

test('every stored study passes the checker and has its details',()=>{
  assert.equal(new Set(studies.map(row=>row.id)).size,studies.length);
  assert.deepEqual(Object.keys(details).sort(),studies.map(row=>row.id).sort());
  for(const row of studies) assert.deepEqual(check({...row,detail:details[row.id]}),[],row.id);
  // Newest first, and no badge may say that something passed.
  assert.ok(studies.every((row,i)=>!i || row.date<=studies[i-1].date));
  assert.equal(verdicts.some(name=>/채택|합격|통과/.test(name)),false);
});

test('the checker names every fault of a note and accepts gaps',()=>{
  assert.deepEqual(check(note()),[]);
  assert.deepEqual(check(running),[]);
  assert.deepEqual(check(note({numbers:none},{rows:[]})),[]);
  const bad=(value,pattern)=>assert.match(check(value).join('\n'),pattern);
  bad(note({verdict:'합격'}),/verdict: 다음 가운데 하나/);
  bad(note({extra:1}),/note\.extra: 모르는 항목/);
  bad(note({numbers:{...numbers,avgLossPct:2.9}}),/numbers\.avgLossPct: .*음수/);
  bad(note({numbers:{...numbers,mddPct:-18}}),/numbers\.mddPct: .*양수/);
  bad(note({numbers:{...numbers,winPct:'55.5'}}),/numbers\.winPct: 숫자나 null/);
  bad(note({numbers:{...numbers,trades:12.5}}),/numbers\.trades: 건수는 정수/);
  bad(note({question:'Does it work?'}),/question: .*한국어/);
  bad(note({conclusion:null}),/conclusion/);
  bad(note({date:'2026-13-40'}),/date/);
  bad(note({},{why:undefined}),/detail\.why/);
  bad(note({},{rows:[{name:'시험한 방법',...numbers,sharpe:1}]}),/detail\.rows\[0\]\.sharpe: 모르는 항목/);
  bad({...running,conclusion:'아직 모릅니다.'},/진행 중인 연구에는 결론/);
  bad({...running,numbers},/진행 중인 연구에는 숫자/);
  // What was counted: absent means trades, and only the known names may stand there.
  for(const unit of ['year','yearMean','month','day']) assert.deepEqual(check(note({numbers:{...numbers,unit}},{rows:[{name:'시험한 방법',...numbers,unit}]})),[]);
  bad(note({numbers:{...numbers,unit:'week'}}),/numbers\.unit: .*year, month, day/);
  bad(note({numbers:{...numbers,unit:null}}),/numbers\.unit/);
  bad(note({},{rows:[{name:'시험한 방법',...numbers,unit:'toString'}]}),/detail\.rows\[0\]\.unit: .*다음 가운데 하나/);
  bad(null,/note/);
  const {detail,...open}=note();
  bad(open,/note\.detail: 항목이 없습니다/);
});

test('the builder adds, replaces and keeps the newest first, and writes nothing when a note is wrong',t=>{
  const root=mkdtempSync(join(tmpdir(),'research-notes-')), gui='dashboard/swing/gui';
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,gui),{recursive:true});
  mkdirSync(join(root,'tools'));
  cpSync('tools/research_notes.mjs',join(root,'tools/research_notes.mjs'));
  for(const name of readdirSync(gui).filter(name=>/^research-(notes|details|overview|record)\.mjs$/.test(name))) cpSync(join(gui,name),join(root,gui,name));
  const run=(command,...notes)=>spawnSync(process.execPath,['tools/research_notes.mjs',command,...notes.map((value,i)=>{
    writeFileSync(join(root,i+'.json'),JSON.stringify(value));
    return i+'.json';
  })],{cwd:root,encoding:'utf8'});
  const read=name=>readFileSync(join(root,gui,name),'utf8'), before=read('research-notes.mjs');
  // Nothing changes when the stored notes are written again.
  assert.equal(run('add',{...studies[0],detail:details[studies[0].id]}).status,0);
  assert.equal(read('research-notes.mjs'),before);
  assert.equal(read('research-details.mjs'),readFileSync(join(gui,'research-details.mjs'),'utf8'));

  const wrong=run('add',note(),{...running,numbers});
  assert.equal(wrong.status,1);
  assert.match(wrong.stderr,/아무것도 쓰지 않았습니다/);
  assert.equal(read('research-notes.mjs'),before);

  const added=run('add',{...running,date:'2027-01-02'});
  assert.match(added.stdout,/넣음 N1299-2 · 진행 중/);
  assert.ok(read('research-notes.mjs').indexOf('N1299-2')<read('research-notes.mjs').indexOf(studies[0].id));
  const replaced=run('add',note({id:'N1299-2',date:'2027-01-02',topic:'새로운 주제'}));
  assert.match(replaced.stdout,/바꿈 N1299-2 · 탈락/);
  assert.match(replaced.stderr,/새 주제입니다/);
  assert.equal(read('research-notes.mjs').split('N1299-2').length,2);
  assert.match(run('check').stdout,new RegExp((studies.length+1)+'건'));

  // The unit is kept where it was given and never written where it was not.
  const yearly={rows:[{name:'지금 방식(비교)',...none,cagrPct:1},{name:'시험한 방법',...numbers,unit:'year'}],why:'1년 계좌를 세었습니다.'};
  const kept=run('add',note({id:'N1299-3',numbers:{...numbers,unit:'year'}},yearly));
  assert.equal(kept.status,0,kept.stderr);
  assert.doesNotMatch(kept.stderr,/같은 줄이 표에 없습니다|unit/);
  const units=name=>read(name).split('"unit"').length, stock=name=>readFileSync(join(gui,name),'utf8').split('"unit"').length;
  for(const name of ['research-notes.mjs','research-details.mjs']) assert.equal(units(name),stock(name)+1,name);
  // Slips: the text speaks of yearly accounts but the table does not, and a summary that counts something else than its row.
  assert.match(run('check',note({},{why:yearly.why})).stderr,/글에 1년 계좌가 나오지만/);
  assert.match(run('check',note({},yearly)).stderr,/같은 줄이 표에 없습니다/);
  assert.doesNotMatch(run('check',note({numbers:{...none,unit:'year'}},yearly)).stderr,/같은 줄이 표에 없습니다/);
});

test('the overview counts the studies and every lesson names its source',t=>{
  const {box,press,cards}=draw(t), done=studies.filter(row=>row.verdict!=='진행 중');
  const tiles=box.all().find(el=>el.tag==='dl').textContent;
  assert.match(tiles,new RegExp('끝난 연구 '+done.length+'건.*통과 0건.*실전 시험 1건 R5.*지금 연구 중 '+(studies.length-done.length)+'건','s'));
  assert.ok(lessons.length<=6);
  for(const lesson of lessons) for(const id of lesson.ids) assert.ok(done.some(row=>row.id===id),id);
  // A source opens its study, even when another filter was on.
  press('신호만 ').onclick();
  press('N1224-5').onclick();
  assert.equal(cards().length,done.length);
  const open=cards().filter(card=>card.querySelector('details').open);
  assert.equal(open.length,1);
  assert.match(open[0].textContent,/N1224-5/);
});

test('topic, verdict and words narrow the list together',t=>{
  const {box,cards,press,search}=draw(t), done=studies.filter(row=>row.verdict!=='진행 중');
  assert.equal(cards().length,5);
  press('나머지 '+(done.length-5)+'건 보기').onclick();
  assert.equal(cards().length,done.length);
  cards().forEach((card,i)=>{
    const [head,question,conclusion]=card.children;
    assert.equal(head.children[0].textContent,verdictName(done[i].verdict));
    // A measurement never reads as a way to earn.
    assert.equal(/이익을 내는 방법이 아닙니다/.test(card.textContent),done[i].verdict==='방법 확정');
    assert.doesNotMatch(card.textContent,/방법 확정/);
    assert.equal(question.textContent,done[i].question);
    assert.equal(conclusion.textContent,done[i].conclusion);
    // A high yearly return of a rejected study gets no colour of success.
    assert.ok(card.all().every(el=>!/is-up/.test(el.className)));
  });
  const topic='AI 판단', rows=done.filter(row=>row.topic===topic), rejected=rows.filter(row=>row.verdict==='탈락');
  const tile=box.all().find(el=>el.tag==='button' && el.children[0]?.textContent===topic+' '+rows.length);
  assert.match(tile.textContent,new RegExp('탈락 '+rejected.length));
  tile.onclick();
  assert.equal(tile.attrs['aria-pressed'],'true');
  press('탈락 '+rejected.length).onclick();
  assert.equal(cards().length,Math.min(5,rejected.length));
  assert.ok(cards().every(card=>card.attrs['data-verdict']==='탈락' && card.textContent.includes(topic)));
  search.value='최저가';
  search.oninput();
  assert.ok(cards().length && cards().every(card=>card.textContent.includes('최저가')));
  search.value='없는낱말';
  search.oninput();
  assert.equal(cards().length,0);
  assert.match(box.textContent,/맞는 연구가 없습니다/);
});

test('details are read when a study is opened, with the comparison first and gaps left open',async t=>{
  // The newest study with a table: some have text only.
  const full=studies.find(row=>details[row.id].rows.length>1), {cards,box}=draw(t,[note(),running,...studies]);
  const more=cards().find(card=>card.textContent.includes(full.question)).querySelector('details');
  assert.equal(more.children.length,1);
  more.ontoggle();
  await settle();
  assert.match(more.textContent,/해 본 것.*자료.*기간.*결과.*비교.*까닭.*지금 운용에 주는 뜻/s);
  // Studies that run today have no conclusion and no number.
  const now=box.all().find(el=>el.className==='record-running').children;
  assert.equal(now.length,1+studies.filter(row=>row.verdict==='진행 중').length);
  for(const item of now) assert.match(item.textContent,/아직 결론이 없습니다/);
  assert.doesNotMatch(now.map(item=>item.textContent).join(),/%/);
  assert.doesNotMatch(box.textContent,/undefined|NaN|null/);

  const ui=page(), study=note(), empty=page();
  studyDetail(ui.add,ui.content,study,study.detail);
  const heads=ui.content.all().filter(el=>el.tag==='th').map(el=>el.textContent), cells=ui.content.all().filter(el=>el.tag==='td').map(el=>el.textContent);
  assert.deepEqual(heads.slice(0,7),['방법','승률 · 건수','평균 이익','평균 손실','손익비','연 수익','최대 낙폭']);
  assert.deepEqual(cells,['–','–','–','–','+1%','–','55.5% · 120건','+3.1%','-2.9%','1.07','+4.2%','18%']);
  assert.match(ui.content.textContent,/–: 결과 파일에 없거나/);
  // A column without a single value is left out. A study without a table has text only.
  studyDetail(empty.add,empty.content,study,{...study.detail,rows:study.detail.rows.map(row=>({...row,cagrPct:null,mddPct:null}))});
  assert.doesNotMatch(empty.content.textContent,/연 수익|최대 낙폭/);
  const text=page();
  studyDetail(text.add,text.content,study,{...study.detail,rows:[]});
  assert.equal(text.content.all().some(el=>el.tag==='table'),false);
  // Only a study that somebody counted again says so.
  assert.doesNotMatch(text.content.textContent,/다시 센 결과/);
  for(const [id,result] of Object.entries(rechecks)) {
    const again=page();
    studyDetail(again.add,again.content,studies.find(row=>row.id===id),details[id]);
    assert.ok(again.content.textContent.includes('별도의 계산으로 다시 센 결과: '+result),id);
  }
});

test('the picture says whether anything reached the goal and what was left of the high returns',t=>{
  const points=picturePoints(studies);
  for(const id of Object.keys(falls)) assert.ok(points.some(p=>p.study.id===id),id);
  // No study that did not pass may stand there with a high return as if it held, not even one that has no line in falls yet.
  for(const p of points) if(p.cagr>=10 && ['탈락','신호만'].includes(p.study.verdict)) assert.ok(p.shaken && p.why && (p.to===null || p.to<p.cagr),p.study.id);
  assert.equal(picturePoints([note({numbers:{...numbers,cagrPct:95,mddPct:12}})],{})[0].shaken,true);
  const good={study:note(),cagr:goal.cagr,mdd:goal.mdd,shaken:false};
  assert.deepEqual(reached([good,{...good,shaken:true},{...good,cagr:19.9},{...good,mdd:15.1}]),[good]);
  assert.deepEqual(picturePoints([note({numbers:{...numbers,cagrPct:null}}),running],{}),[]);

  const {box,press}=draw(t), marks=box.all().filter(el=>el.tag==='g'), chosen=()=>marks.filter(el=>el.attrs['aria-pressed']==='true');
  assert.equal(marks.length,points.length);
  // Every mark lies inside the picture, however far a new study falls.
  const far=draw(t,[note({numbers:{...numbers,cagrPct:120,mddPct:97}}),...studies]).box.all().filter(el=>el.tag==='circle');
  assert.ok(far.length>marks.length && far.every(el=>el.attrs.cx>=42 && el.attrs.cx<=344 && el.attrs.cy>=12 && el.attrs.cy<=294));
  assert.equal(/목표 칸 안에 들어온 연구가 아직 없습니다/.test(box.textContent),reached(points).length===0);
  const at=points.findIndex(p=>p.study.id==='N1224-C1');
  assert.match(marks[at].attrs['aria-label'],/N1224-C1 탈락.*하루 늦게 사면 연 15\.9% 손실/);
  marks[at].onfocus();
  assert.deepEqual(chosen(),[marks[at]]);
  press('다음').onclick();
  assert.deepEqual(chosen(),[marks[at+1]]);
  assert.equal(box.all().filter(el=>el.textContent==='이 연구 자세히 보기').length,1);
});

test('the short line of numbers leaves gaps out',()=>{
  assert.equal(noteNumbers(null),'');
  assert.equal(noteNumbers(none),'');
  assert.equal(noteNumbers({...none,trades:86,winPct:38.4,avgLossPct:-10.7,cagrPct:0,mddPct:49}),'거래 86건 · 승률 38.4% · 평균 손실 -10.7% · 연 수익률 0% · 최대 낙폭 49%');
});

test('a study that counted years, months or days never speaks of trades',()=>{
  const year={trades:27500,winPct:36.7,avgWinPct:5.9,avgLossPct:-4.9,payoff:1.2,cagrPct:-1.9,mddPct:18.5,unit:'year'};
  assert.equal(noteNumbers(year),'1년 계좌 27,500개 · 이익 난 해 36.7% · 이익 난 해 평균 5.9% · 손실 난 해 평균 -4.9% · 손익비 1.2 · 가운데 해 -1.9% · 최대 낙폭 18.5%');
  assert.equal(noteNumbers({...none,unit:'year'}),'');
  assert.equal(noteNumbers({...none,trades:130,winPct:58.5,cagrPct:15.5,unit:'month'}),'130달 · 이익 난 달 58.5% · 연 수익률 15.5%');
  assert.equal(noteNumbers({...none,trades:35253,winPct:66.1,avgLossPct:-.27,unit:'day'}),'35,253일 · 이익 난 날 66.1% · 손실 난 날 평균 -0.27%');

  const table=(numbers,rows)=>{
    const ui=page(), study=note({numbers},{rows});
    studyDetail(ui.add,ui.content,study,study.detail);
    const all=ui.content.all(), text=tag=>all.filter(el=>el.tag===tag).map(el=>el.textContent);
    return {heads:text('th').slice(0,7),first:all.filter(el=>el.tag==='tr').slice(1).map(el=>el.children[1].textContent),
      marked:all.filter(el=>el.tag==='tr').flatMap((el,i)=>el.textContent.includes('위 요약의 숫자')?[i]:[])};
  };
  const yearly=table(year,[{name:'비교',...year,winPct:30.1},{name:'시험한 방법',...year}]);
  assert.deepEqual(yearly.heads,['방법','이익 난 해 · 계좌','이익 난 해 평균','손실 난 해 평균','손익비','가운데 해','최대 낙폭']);
  assert.deepEqual(yearly.first,['30.1% · 27,500개','36.7% · 27,500개']);
  assert.deepEqual(yearly.marked,[2]);

  // The same accounts, told by their average instead of the one in the middle.
  const mean={...year,unit:'yearMean'}, average=table(mean,[{name:'비교',...mean,winPct:30.1},{name:'시험한 방법',...mean}]);
  assert.equal(noteNumbers(mean),noteNumbers(year).replace('가운데 해','1년 평균'));
  assert.deepEqual([average.heads,average.first,average.marked],[yearly.heads.map(head=>head==='가운데 해'?'1년 평균':head),yearly.first,yearly.marked]);

  // The same numbers with another unit are not the row of the summary.
  const {unit,...trade}=year, mixed=table(trade,[{name:'비교',...year},{name:'달',...year,trades:130,unit:'month'},{name:'날',...year,trades:35253,unit:'day'},{name:'거래',...trade}]);
  assert.deepEqual(mixed.heads,['방법','승률 · 건수','평균 이익','평균 손실','손익비','연 수익','최대 낙폭']);
  assert.deepEqual(mixed.first,['36.7% · 1년 계좌 27,500개','36.7% · 130달','36.7% · 35,253일','36.7% · 27,500건']);
  assert.deepEqual(mixed.marked,[4]);
  assert.deepEqual(table(year,[{name:'비교',...trade},{name:'해',...year}]).marked,[2]);
});

test('the stored studies that did not count trades say what they counted',()=>{
  const all=Array(6).fill('year'), no=undefined, mean=n=>['yearMean',Array(n).fill('yearMean')];
  const known={...Object.fromEntries([20,25,43,44,45,48,49].map(n=>['N1225-'+n,['year',all]])),
    'N1226-9':mean(6),'N1226-10':mean(6),'N1226-12':mean(5),'N1226-13':mean(4),'N1226-14':mean(3),
    'N1225-9':[no,[no,no,no,'month','month',no]],'N1225-17':[no,[no,no,no,no,'month','month']],
    'N1225-22':['month',[no,'month','month','month','month']],'N1225-23':[no,['year','year','day','day','day']]};
  for(const [id,units] of Object.entries(known)) {
    const ui=page(), study=studies.find(row=>row.id===id);
    assert.deepEqual([study.numbers.unit,details[id].rows.map(row=>row.unit)],units,id);
    // The mark for the row of the summary still finds its row.
    studyDetail(ui.add,ui.content,study,details[id]);
    assert.equal(ui.content.textContent.includes('위 요약의 숫자'),study.numbers.trades!==null,id);
  }
});
