import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Element,documentStub,globals,page,settle} from './fixtures/fake-dom.mjs';
import {exams} from '../dashboard/swing/gui/exam-data.mjs';
import {groups,headline,order,renderExams,summary,ways} from '../dashboard/swing/gui/exam-view.mjs';
import {title} from '../dashboard/swing/gui/lab-view.mjs';

const {scores}=exams, three=['R5','R6','R7'], difference=id=>exams.differences.find(row=>row.id===id), tickers=['010060','005850','005930'];
const forward=more=>({from:'2026-12-28',to:'2026-12-29',days:2,net:-.42,count:3,...more});
const policy=(id,more)=>({id,reference:id==='R5',forward:null,next:null,...more});
const lab=(ticker,policies)=>({ticker,name:ticker,state:'ok',today:'2026-12-29',policies});
const run={now:'2026-12-28T10:00:00+09:00',today:'2026-12-28',status:{state:'ok',date:'2026-12-24',mode:'LIVE',policy:'r5'},evidence:{consent:{state:'ok',event:'STANDING',policy:'r5'}},
  calendar:{day:'2026-12-28',trading:true},ran:['r5']};
const everywhere=Object.fromEntries(tickers.map(ticker=>[ticker,lab(ticker,[policy('R5F',{forward:forward()})])]));

async function draw(t,{books=everywhere,live=run}={}) {
  const asked=[], signals=[];
  globals(t,{document:documentStub(),fetch:async(url,options)=>{
    asked.push([url,options.method]);
    signals.push(options.signal);
    if(url.includes('snapshot')) return live?Response.json({view:'live-status',live:{run:live}}):new Response('{}',{status:503});
    const body=books[new URL(url,'http://x').searchParams.get('ticker')];
    return body?Response.json(body):new Response('{}',{status:503});
  }});
  const ui=page(), view=renderExams(ui,'010060'), before=ui.content.textContent;
  await settle();
  const all=()=>ui.content.all(), named=name=>all().filter(el=>el.className===name), rows=()=>named('ex-way');
  return {view,before,asked,signals,content:ui.content,all,named,rows,ids:()=>rows().map(row=>row.attrs['data-id']),row:id=>rows().find(row=>row.attrs['data-id']===id),
    group:name=>all().find(el=>el.tag==='button' && el.textContent===name).onclick(),
    section:name=>ui.content.children.find(el=>el.children[0].textContent===name),facts:id=>cells(rows().find(row=>row.attrs['data-id']===id).querySelector('table'))};
}
const cells=table=>Object.fromEntries(table.querySelector('tbody').children.map(row=>[row.children[0].textContent.trim(),row.children.slice(1).map(cell=>cell.textContent)]));

test('the two sentences at the top are what the numbers say',async t=>{
  const first=groups.filter(({id})=>order(id)[0].id==='R6');
  assert.deepEqual([groups.length,first.length],[5,4]);
  assert.ok(summary.endsWith(' R5·R6·R7 가운데 R6이 다섯 묶음 중 네 묶음에서 1등이지만, 처음 보는 해에 R6과 R7의 차이는 우연과 가릴 수 없었습니다.'));
  assert.equal(difference('C2').sure,false);
  assert.ok(difference('A1').sure===true && difference('A1').value>0 && difference('A1').lo>0);
  assert.deepEqual(exams.alone.filter(row=>row.sure===1),[]);
  assert.equal(headline,'R7은 처음 보는 2008~2019년에도 R5보다 덜 잃었습니다. 돈을 번다고 확인된 방식은 아직 없습니다.');
  const {content,named}=await draw(t);
  assert.match(content.children[0].textContent,/모의고사 성적표 · {2}12월 27일 기준/);
  assert.equal(named('rp-head ex-head')[0].querySelector('h2').textContent,headline);
  // The first of the limits.
  assert.ok(groups.every(({id})=>ways.every(way=>way.id==='R5' || scores[id][way.id].mean>scores[id].R5.mean)));
  assert.ok(content.textContent.includes('R5는 다섯 묶음 모두에서 가장 많이 잃었습니다. R6과 R7의 차이는 우연과 가릴 수 없습니다.'));
});

const unseen='처음 보는 해로 치른 시험', of=(box,kind)=>box.all().filter(el=>new RegExp('^'+kind+'( |$)').test(el.attrs.class??''));
test('the unseen years: three pictures on one axis, the confirmed rows marked, and the same values in the tables',async t=>{
  const p=await draw(t), box=p.section(unseen), figures=box.all().filter(el=>el.tag==='figure'), [a,b,c]=figures;
  assert.equal(p.content.children[1],box);
  assert.ok(box.textContent.includes('그때 거래가 많던 129종목이고, 그 뒤'));
  assert.deepEqual(figures.map(el=>el.attrs['aria-label']),['R7은 다른 방식보다 1년에 얼마나 나았나','R7을 이렇게 바꾸면','방식 하나하나는 1년에 벌었나']);
  const names=el=>of(el,'rc-name').map(one=>one.textContent), values=el=>of(el,'rc-value').map(one=>one.textContent);
  assert.deepEqual(figures.map(names),[['R5보다','R6보다','늘 들고 있기보다'],['200일 평균 위에서만 사면','거기에 80일까지 들면','절반만 쓰고 5%는 늘 들면'],[...ways.map(way=>way.name),'늘 들고 있기']]);
  assert.deepEqual(figures.map(values),[['+1.15 확인','-0.12','-0.71'],['+0.44','+0.94','+0.23'],['-1.40 확인','-0.13','-0.25','+0.19','+0.69','-0.02','+0.46']]);
  // A filled mark and the word go together.
  assert.deepEqual(figures.map(el=>of(el,'rc-mark').map(one=>!one.attrs.class.includes('is-hollow'))),[[true,false,false],[false,false,false],[true,...Array(6).fill(false)]]);
  assert.deepEqual([a,b].flatMap(el=>of(el,'rc-mark').map(one=>one.attrs['data-id'])),Array(6).fill('R7'));
  assert.deepEqual(of(c,'rc-mark').map(one=>one.attrs['data-id']),exams.alone.map(row=>row.id));
  // One axis: the zero lines stand at the same place, and every range is inside.
  assert.equal(new Set(figures.map(el=>of(el,'rc-zero')[0].attrs.x1)).size,1);
  for(const el of figures) {
    const texts=el.all().filter(one=>one.tag==='text').map(one=>one.textContent);
    for(const n of ['-2','-1','0','+1','+2']) assert.ok(texts.includes(n),n);
    for(const line of of(el,'rc-line')) assert.ok(Number(line.attrs.x1)>=0 && Number(line.attrs.x2)<=340 && Number(line.attrs.x1)<Number(line.attrs.x2));
  }
  assert.deepEqual(cells(a.querySelector('table')),{'R5보다':['+1.15%포인트','+0.10 ~ +2.15','+0.42%포인트','확인'],'R6보다':['-0.12%포인트','-1.42 ~ +1.11','-0.42%포인트','우연과 가릴 수 없음'],
    '늘 들고 있기보다':['-0.71%포인트','-1.76 ~ +0.25','+0.01%포인트','우연과 가릴 수 없음']});
  assert.deepEqual([cells(c.querySelector('table')).R5,cells(c.querySelector('table'))['늘 들고 있기']],[['-1.40%','-2.37 ~ -0.42','잃었습니다'],['+0.46%','-1.80 ~ +2.62','모릅니다']]);
  assert.equal(box.all().filter(el=>el.className==='rc-legend').length,1);
  assert.ok(box.textContent.includes('R7이 R5보다 1년에 1.15%포인트 덜 잃었습니다. 그 가운데 0.73%포인트는 덜 사고팔아 아낀 비용이라, 살 때를 더 잘 맞혔다는 뜻은 아닙니다. 나머지 다섯 가지 차이는 우연과 가릴 수 없었습니다.'));
});

test('the sizes that were chosen, and a value that is missing in the unseen years',async t=>{
  const real={differences:exams.differences,alone:exams.alone,chosen:exams.chosen}, clean=text=>text.replaceAll('\u00a0',' ');
  t.after(()=>Object.assign(exams,real));
  let box=(await draw(t)).section(unseen);
  const [open,folded]=box.all().filter(el=>el.tag==='table').slice(-2).map(cells);
  assert.deepEqual(Object.keys(open).map(clean),['R7 · 50% + 50%','R5 · 한 종목 100%']);
  assert.deepEqual(Object.values(open),[['6.8%','-0.39%','41.7%','+4.27%','-3.71%','20.8%'],['34.1%','-2.66%','32.0%','+7.13%','-7.26%','46.9%']]);
  assert.equal(Object.keys(folded).length,3);
  assert.match(box.shown,/다른 방식 3개 보기/);
  assert.ok(box.textContent.includes('금융위기가 든 2008~2010년만 보면 R7도 10%를 잃을 확률이 20.8%였습니다. 시장이 크게 무너지는 해에는'));

  const hole=rows=>rows.map((row,i)=>i?row:{...row,value:undefined,lo:undefined,hi:undefined,free:undefined});
  Object.assign(exams,{differences:hole(real.differences),alone:hole(real.alone),chosen:hole(real.chosen).map((row,i)=>i?row:{...row,crash:undefined})});
  box=(await draw(t)).section(unseen);
  const [a,,c]=box.all().filter(el=>el.tag==='figure');
  assert.deepEqual([a,c].map(el=>[of(el,'rc-value')[0].textContent,of(el,'rc-mark').length,of(el,'rc-line').length]),[['미확인',2,2],['미확인',6,6]]);
  assert.deepEqual(cells(a.querySelector('table'))['R5보다'],Array(4).fill('미확인'));
  assert.doesNotMatch(box.textContent,/NaN|undefined|null|Infinity|덜 잃었습니다|금융위기/);
});

test('the numbers are complete, and the winning rate that breaks even follows from the average win and loss',()=>{
  assert.deepEqual(Object.keys(scores),groups.map(row=>row.id));
  for(const group of Object.values(scores)) {
    assert.deepEqual(Object.keys(group),ways.map(way=>way.id));
    for(const [id,row] of Object.entries(group)) {
      if(id==='R7_HOLD') { assert.deepEqual([row.win,row.avgWin,row.avgLoss,row.payoff,row.count,row.perYear,row.even,row.below],Array(8).fill(null)); continue; }
      // The bounds of what the two rounded averages can stand for.
      const even=(win,loss)=>100*loss/(win+loss), loss=-row.avgLoss;
      assert.ok(row.even>=even(row.avgWin+.005,loss-.005)-.051 && row.even<=even(row.avgWin-.005,loss+.005)+.051,id);
    }
  }
  assert.deepEqual([exams.sizes.length,exams.pairs.length],[15,24]);
  assert.ok(readFileSync(new URL('../dashboard/swing/gui/exam-data.mjs',import.meta.url)).length<18*1024);
});

test('places follow the average of the group, and an opened row stays open when the group changes',async t=>{
  const p=await draw(t);
  assert.ok(p.rows().every(row=>!row.open));
  for(const id of ['R6','R7_HOLD']) { p.row(id).open=true; p.row(id).ontoggle(); }
  for(const {id,name,note} of [...groups].reverse()) {
    p.group(name);
    const ids=p.ids(), values=ids.map(way=>scores[id][way].mean), down=list=>list.every((n,i)=>!i || n<=list[i-1]);
    assert.deepEqual([...ids.slice(0,3)].sort(),three);
    assert.ok(down(values.slice(0,3)) && down(values.slice(3)));
    assert.deepEqual(p.named('ex-place').map(el=>el.textContent),['1등','2등','3등']);
    p.rows().forEach((row,i)=>assert.ok(row.children[0].textContent.includes((values[i]>0?'+':'')+values[i].toFixed(2)+'%')));
    assert.deepEqual(Object.keys(p.facts('R5')).filter(text=>/^20.*년.* · /.test(text)),[id==='past'?'2008~2013년 · 2014~2019년':'2023년까지 · 2024년부터']);
    assert.equal(ids[0],id==='old'?'R7':'R6');
    assert.deepEqual(p.rows().filter(row=>row.open).map(row=>row.attrs['data-id']).sort(),['R6','R7_HOLD']);
    const {stocks,accounts}=scores[id].R5;
    assert.ok(ways.every(way=>scores[id][way.id].stocks===stocks && scores[id][way.id].accounts===accounts));
    assert.equal(p.named('ex-note')[0].textContent,note+' '+stocks+'종목으로 1년짜리 시험을 '+accounts.toLocaleString('ko-KR')+'번 치렀습니다.');
    assert.deepEqual(p.all().filter(el=>el.tag==='button' && el.attrs['aria-pressed']==='true').map(el=>el.textContent),[name]);
    assert.doesNotMatch(p.content.textContent,/undefined|NaN|null|미확인|Infinity/);
  }
  p.row('R6').open=false;
  p.row('R6').ontoggle();
  p.group(groups[2].name);
  assert.deepEqual(p.rows().filter(row=>row.open).map(row=>row.attrs['data-id']),['R7_HOLD']);
});

test('an opened row shows the values of the study, and what was not measured says so',async t=>{
  const p=await draw(t);
  assert.match(p.row('R6').children[0].textContent,/1년 평균\s+-0\.77%/);
  p.group('OCI처럼 흔들리는 종목');
  const r6=p.facts('R6'), hold=p.facts('R7_HOLD');
  assert.deepEqual([r6['승률 · 건수'],r6['본전이 되는 승률'],r6['평균 이익'],r6['평균 손실'],r6['손익비']],[['47.1% · 4,827건'],['51.3%'],['+2.60%'],['-2.74%'],['0.95']]);
  assert.deepEqual([r6['돈을 번 해'],r6['200일 평균 아래에서 시작한 해'],r6['본전이 되는 종목 적중률']],
    [['100개 가운데 27개'],['-0.59% · 첫 매수까지 보통 152거래일 · 한 번도 못 산 해 37.3%'],['46.4% (실제로 오른 비율 26.7%)']]);
  assert.deepEqual(Object.entries(hold).filter(([,[text]])=>text==='재지 않음').map(([name])=>name),
    ['승률 · 건수','본전이 되는 승률','평균 이익','평균 손실','손익비','200일 평균 아래에서 시작한 해']);
  assert.equal(hold['본전이 되는 종목 적중률'][0],'38.6% (실제로 오른 비율 26.7%)');
  // A hole in the file is not the same as a test nobody made.
  const real=scores.oci.R6;
  t.after(()=>{ scores.oci.R6=real; });
  scores.oci.R6={...real,win:undefined,below:undefined,payoff:undefined,mean:undefined};
  p.group('OCI처럼 흔들리는 종목');
  assert.deepEqual([p.facts('R6')['승률 · 건수'],p.facts('R6')['손익비'],p.facts('R6')['200일 평균 아래에서 시작한 해']],[['미확인 · 4,827건'],['미확인'],['미확인']]);
  assert.deepEqual([p.ids()[2],p.ids().length],['R6',6]);
  assert.doesNotMatch(p.content.textContent,/undefined|NaN|null/);
});

test('the casino sentence counts the ways that beat their break-even rate in every group',async t=>{
  const p=await draw(t), counts=[];
  for(const {id,name} of groups) {
    p.group(name);
    const measured=ways.filter(way=>scores[id][way.id].even!==null), over=measured.filter(way=>scores[id][way.id].win>scores[id][way.id].even).length, text=p.section('카지노 셈').textContent;
    assert.equal(measured.length,5);
    counts.push(over);
    assert.ok(text.includes('실제 승률이 본전이 되는 승률을 넘어야 돈을 법니다. 이 묶음에서는 재어 본 다섯 방식 가운데 '+(over?over+'개가 넘었습니다.':'넘은 방식이 없습니다.')),name);
    const names=p.section('카지노 셈').all().filter(el=>/^rc-name/.test(el.attrs.class??'')).map(el=>el.textContent);
    assert.deepEqual(names,p.ids().filter(way=>way!=='R7_HOLD').map(way=>ways.find(row=>row.id===way).name));
  }
  assert.deepEqual(counts,[0,0,2,0,0]);
});

test('sizes and pairs: the chosen rows stand open, the others behind a tap',async t=>{
  const p=await draw(t), of=name=>p.section(name).all().filter(el=>el.tag==='table').map(cells), clean=text=>text.replaceAll('\u00a0',' ');
  const [size,other]=of('실제 크기로 치른 시험');
  assert.deepEqual(Object.keys(size),['R5 · 전액','R5 · 절반','R6 · 전액','R6 · 절반','R7 · 4분의 3','R7 · 절반']);
  assert.deepEqual(size['R5 · 전액'],['40.0%','-2.65%','30.6%','+8.73%','-7.67%','0.1%']);
  assert.equal(Object.keys(other).length,9);
  assert.match(p.section('실제 크기로 치른 시험').shown,/다른 크기와 방식 9개 보기/);
  const [pair,more]=of('두 종목으로 나눈 시험');
  assert.deepEqual(Object.keys(pair).map(clean),['R6 · 50% + 50%','R6 · 25% + 25%','R6 · 100% + 100%','R7 · 50% + 50%','R7 · 75% + 25%']);
  assert.deepEqual(Object.values(pair)[0],['1.3%','-0.62%','31.8%','+3.93%','-2.96%','93거래일 (못 산 해 15.1%)','최대 -7.3%']);
  assert.equal(Object.keys(more).length,19);
  assert.ok(p.section('두 종목으로 나눈 시험').textContent.includes('짝을 40번 다르게 뽑아 다시 세면 R6 50% + 50%의 확률은 1.3~2.4%, 1년 평균은 -0.9~-0.5%, 첫 매수까지는 65~100거래일이었습니다.'));
});

test('paper trading: a result, no trade, not yet, not registered and not read are five different texts',async t=>{
  const next={date:'2026-12-30'}, books={
    '010060':lab('010060',[policy('R5',{forward:forward({net:0,count:0,from:'2026-12-24'})}),policy('R5F',{forward:forward()}),policy('R6F',{next})]),
    '005850':lab('005850',[policy('R5F',{forward:forward({net:1.239,count:1200})}),policy('R6F',{forward:forward({net:-.001,count:null})})]),
    '005930':lab('005930',[policy('R5F',{forward:forward({net:null,count:0})}),policy('R6F',{next:{date:'2026-12-31'}})])};
  const name='지금 치르는 시험 · 모의투자', table=p=>cells(p.section(name).querySelector('table'));
  let p=await draw(t,{books});
  assert.deepEqual(table(p),{[title('R5')+'첫 실전일부터']:['+0.00% · 거래 없음','해당 없음','해당 없음'],[title('R5F')]:['-0.42% · 3건','+1.24% · 1,200건','미확인 · 거래 없음'],
    [title('R6F')]:['아직 없음','+0.00% · 건수 미확인','아직 없음']});
  assert.match(p.section(name).textContent,/아래 정책을 모두 .*30건 쌓이기 전에는 판단하지 않습니다\..*12월 29일까지 계산한 값입니다\. ‘아직 없음’은 12월 30일 저녁부터 쌓입니다\. 승률과 손익비는/s);
  assert.deepEqual(p.asked.map(([url,method])=>method+' '+url).sort(),['GET /api/gui/v1/policy-lab?ticker=005850','GET /api/gui/v1/policy-lab?ticker=005930','GET /api/gui/v1/policy-lab?ticker=010060','GET /api/gui/v1/snapshot?view=live-status']);

  // One symbol cannot be read, or answers for another one: only its own column is unknown.
  for(const broken of [undefined,books['010060'],{ticker:'005850'}]) {
    p=await draw(t,{books:{...books,'005850':broken}});
    assert.deepEqual(Object.values(table(p)),[['+0.00% · 거래 없음','미확인','해당 없음'],['-0.42% · 3건','미확인','미확인 · 거래 없음'],['아직 없음','미확인','아직 없음']]);
  }
  // A stock that left the watchlist takes no part any more.
  p=await draw(t,{books:{...books,'005930':{...books['005930'],left:'2026-12-31'}}});
  assert.deepEqual(Object.values(table(p))[0],['+0.00% · 거래 없음','해당 없음']);
  p=await draw(t,{books:{}});
  assert.match(p.section(name).textContent,/모의투자 성적을 읽지 못했습니다\. 잠시 후 다시 여십시오\.$/);
  assert.equal(p.section(name).querySelector('table'),undefined);

  const early=date=>Object.fromEntries(tickers.map(ticker=>[ticker,lab(ticker,[policy('R5F',{next:date && {date}}),policy('R6A',{next:{reason:'MORNING'}})])]));
  p=await draw(t,{books:early('2026-12-28')});
  assert.match(p.section(name).textContent,/아직 성적이 없습니다\. 12월 28일 저녁부터 쌓입니다\.$/);
  assert.equal(p.section(name).querySelector('table'),undefined);
  assert.match((await draw(t,{books:early(null)})).section(name).textContent,/아직 성적이 없습니다\. 다음 거래일 저녁부터 쌓입니다\.$/);
  // A live book that could not be read, or a symbol without an answer, is not "nothing yet".
  p=await draw(t,{books:{...early('2026-12-28'),'010060':lab('010060',[policy('R5')])}});
  assert.equal(table(p)[title('R5')+'첫 실전일부터'][0],'미확인');
  p=await draw(t,{books:{...early('2026-12-28'),'010060':undefined}});
  assert.deepEqual(table(p)[title('R5F')],['미확인','아직 없음','아직 없음']);
});

test('leaving the page stops every read, and a late answer changes nothing',async t=>{
  const signals=[], answers=[];
  globals(t,{document:documentStub(),fetch:(url,{signal})=>{ signals.push(signal); return new Promise(done=>answers.push(()=>done(Response.json(everywhere[url.slice(-6)]??{})))); }});
  const ui=page(), view=renderExams(ui,'010060'), before=ui.content.textContent;
  assert.equal(signals.length,4);
  view.disconnect();
  assert.ok(signals.every(signal=>signal.aborted));
  for(const answer of answers) answer();
  await settle();
  assert.equal(ui.content.textContent,before);
});

test('the scores stand there before the approval is known, and without it',async t=>{
  const chips=p=>p.named('rp-chip').map(el=>el.textContent);
  let p=await draw(t);
  assert.match(p.before,/상태 확인 중.*-0\.77%/s);
  assert.deepEqual(chips(p),['준비됨 · 승인 전','준비됨 · 승인 전','지금 실전']);
  p.group('큰 회사');
  assert.deepEqual([p.ids()[2],chips(p)[2]],['R5','지금 실전']);
  p=await draw(t,{live:null});
  assert.deepEqual(chips(p),['상태 미확인','상태 미확인','상태 미확인']);
  assert.match(p.content.textContent,/1등.*-0\.77%.*2등.*-1\.07%.*3등.*-2\.03%/s);
  assert.equal(p.rows().length,6);
  p=await draw(t,{live:{...run,evidence:{consent:{state:'ok',event:'STANDING',policy:'r6'}}}});
  assert.deepEqual(chips(p),['승인됨 · 첫 매매 전','준비됨 · 승인 전','앞서 실전에 쓴 방식']);
});

test('the page types no result, offers nothing to approve, and the first view does not import it',async t=>{
  const read=name=>readFileSync(new URL('../dashboard/swing/gui/'+name,import.meta.url),'utf8'), view=read('exam-view.mjs');
  const results=[...Object.values(scores).flatMap(rows=>Object.values(rows)),...exams.sizes,...exams.pairs,...exams.differences,...exams.alone,...exams.chosen].flatMap(row=>[row.value,row.lo,row.hi,row.free,row.mean,row.double,row.avgWin,row.avgLoss,row.yearUp,row.yearDown]).filter(Number.isFinite);
  for(const n of results) if(Math.abs(n)>.3) assert.ok(!view.includes(Math.abs(n).toFixed(2)),String(n));
  assert.deepEqual(view.match(/\d\.\d+/g),['0.10','0.30']);     // the costs
  assert.match(read('app.mjs'),/import\('\.\/exam-view\.mjs'\)/);
  for(const name of ['app.mjs','index.html','research-view.mjs','watch-view.mjs']) assert.doesNotMatch(read(name),/from '\.\/exam-|src="[^"]*exam-/);
  const p=await draw(t);
  assert.deepEqual(p.all().filter(el=>el.tag==='button').map(el=>el.textContent),groups.map(row=>row.name));
  assert.equal(p.all().filter(el=>['form','input','select'].includes(el.tag)).length,0);
  assert.doesNotMatch(p.content.textContent,/approve|\.sh\b|승인하시면/);
});

test('the address opens the page under 연구, and the 연구 page leads to it',async t=>{
  const nodes=Object.fromEntries(['h1','#content','#symbol-tabs','#watch-state'].map(key=>[key,new Element(key)]));
  const tabs=['live-status','symbol','agentic-decision','market-intelligence','research'].map(tabId=>Object.assign(new Element('a'),{dataset:{tabId}}));
  const styles=[], location={hash:'#/policy-exams',hostname:'127.0.0.1',replace(){}};
  let change;
  globals(t,{location,history:{replaceState(){}},window:{addEventListener(_,fn) { change=fn; }},
    document:documentStub({querySelector:key=>nodes[key]??(styles.length && key.includes('report.css')?styles[0]:null),querySelectorAll:()=>tabs,
      head:{append(link) { styles.push(link); link.onload(); }}}),
    fetch:async url=>url.endsWith('/watchlist')?Response.json({items:[]}):new Response('{}',{status:503})});
  await import('../dashboard/swing/gui/app.mjs');
  await settle();
  await settle();
  const opened=()=>{
    assert.deepEqual([nodes.h1.textContent,document.title,nodes['#symbol-tabs'].hidden],['모의고사 성적표','PRISM · 모의고사 성적표',true]);
    assert.deepEqual(tabs.filter(tab=>tab.attrs['aria-current']==='page').map(tab=>tab.dataset.tabId),['research']);
    assert.match(nodes['#content'].textContent,/처음 보는 해로 치른 시험.*과거 시험 성적표.*카지노 셈.*실제 크기로 치른 시험.*두 종목으로 나눈 시험.*지금 치르는 시험 · 모의투자.*읽는 법과 한계/s);
  };
  opened();
  const go=async hash=>{ location.hash=hash; change(); await settle(); };
  await go(nodes['#content'].querySelector('a').href);
  assert.equal(nodes.h1.textContent,'연구');
  const link=nodes['#content'].all().find(el=>el.className==='report-link' && el.href==='#/policy-exams');
  assert.match(link.textContent,/^모의고사 성적표\s+방식마다 과거 시험의 성적과 지금 모의투자의 성적을 한 화면에서 봅니다\.$/);
  await go(link.href);
  opened();
  assert.equal(styles.length,1);
});
