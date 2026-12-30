import {exams} from './exam-data.mjs';
import {title as policyName} from './lab-view.mjs';
import {livePolicy,selectionLoader} from './model.mjs';
import * as charts from './report-charts.mjs';
import {policies,standing} from './report-text.mjs';
import {resultTable} from './research-record.mjs';
export {loadStyle} from './report-view.mjs';

// Every way on the same tests. Results come from exam-data.mjs and the paper books, never from this file.
export const headline='R7은 처음 보는 2008~2019년에도 R5보다 덜 잃었습니다. 돈을 번다고 확인된 방식은 아직 없습니다.';
export const summary='모든 방식에 같은 시험을 치렀습니다. 1년 안에 계좌의 10%를 잃을 확률이 똑같이 10%가 되도록 돈의 크기를 맞춘 뒤 1년 평균을 견줍니다. R5·R6·R7 가운데 R6이 다섯 묶음 중 네 묶음에서 1등이지만, 처음 보는 해에 R6과 R7의 차이는 우연과 가릴 수 없었습니다.';
export const groups=[
  {id:'new',name:'가운데 회사',note:'OCI홀딩스와 에스엘이 든 묶음입니다.'},
  {id:'oci',name:'OCI처럼 흔들리는 종목',note:'시작할 때까지 1년 내내 OCI홀딩스만큼 크게 흔들린 종목입니다. OCI홀딩스 자신의 성적은 아닙니다.'},
  {id:'old',name:'큰 회사',note:'삼성전자가 든 묶음입니다. 규칙을 고를 때 쓴 종목이라 실제보다 좋게 나올 수 있습니다.'},
  {id:'third',name:'작은 회사',note:'규칙을 고를 때 한 번도 쓰지 않은 종목입니다.'},
  {id:'past',name:'처음 보는 2008~2019년',note:'규칙을 고를 때 쓰지 않은 해입니다. 그때 거래가 많던 종목이고, 그 뒤 상장 폐지된 종목도 들어 있습니다. 1년 평균이 0보다 커도 번다고 확인된 것은 아닙니다.',halves:'2008~2013년 · 2014~2019년'},
];
export const ways=[
  {id:'R5',name:'R5',ready:true,rule:'언제나 삽니다. 내려갈 때마다 여섯 번 나누어 사고 늦어도 열째 거래일에 모두 팝니다.'},
  {id:'R6',name:'R6',ready:true,rule:'주가가 200일 평균 위일 때만 다섯 번 나누어 사고 늦어도 열째 거래일에 모두 팝니다.'},
  {id:'R7',name:'R7',ready:true,rule:'언제나 삽니다. 처음에 많이 사고 조금씩 네 번 더 삽니다. 이기는 거래는 마흔째 거래일까지 듭니다.'},
  {id:'R7_200',name:'R7 · 200일 평균 위에서만',rule:'R7과 같고, 살 때마다 200일 평균 위인지 봅니다. 모의투자로만 돌리고 있습니다.'},
  {id:'R7_200_80',name:'R7 · 200일 평균 위 · 80일까지',rule:'위와 같고, 이기는 거래를 여든째 거래일까지 듭니다. 과거 시험만 치렀습니다.'},
  {id:'R7_HOLD',name:'R7 절반 + 늘 들고 있기',rule:'R7을 절반만 쓰고 계좌의 5%는 늘 들고 있습니다. 과거 시험만 치렀습니다.'},
];
const words=['본전이 되는 승률은 이길 때와 질 때의 크기로 셈한, 잃지 않으려면 넘어야 하는 승률입니다.','본전이 되는 종목 적중률은 고른 종목이 1년 뒤 올라 있을 확률이 얼마여야 본전인지입니다.'];
const limits=['과거 가격으로 한 계산이며 앞날의 약속이 아닙니다. 네 묶음은 이미 여러 번 본 2021년 1월부터 2026년 7월까지, 다섯째 묶음은 규칙을 고를 때 쓰지 않은 2008~2019년입니다. 그 가운데 2016~2019년은 큰 회사 40종목으로 한 번 본 적이 있습니다.',
  'R5는 다섯 묶음 모두에서 가장 많이 잃었습니다. R6과 R7의 차이는 우연과 가릴 수 없습니다.',
  '매수 간격은 계산식입니다. 실전에서는 AI가 아침마다 정합니다.',
  '시작한 달이 서로 겹쳐, 따로 떨어진 해로 치면 2021~2026년은 대여섯 해, 2008~2019년은 열두 해뿐입니다.',
  '살 때 0.10%, 팔 때 0.30%의 비용을 뺐습니다. 쉬는 돈에 붙는 이자는 넣지 않았습니다.',
  '별도의 계산기로 처음부터 다시 세어 같은 답을 얻었습니다. 자세한 내용은 연구 기록의 N1226-9와 N1226-10(2021~2026년), N1226-12, N1226-13, N1226-14(2008~2019년)에 있습니다.'];
// Names of what R7 is measured against, and of the ways R7 was changed.
const against={R5:'R5보다',R6:'R6보다',HELD:'늘 들고 있기보다'}, changed={R7_200:'200일 평균 위에서만 사면',R7_200_80:'거기에 80일까지 들면',R7_HOLD:'절반만 쓰고 5%는 늘 들면'};
const papers=[['010060','OCI홀딩스'],['005850','에스엘'],['005930','삼성전자']];

// null: this test was not made. Anything else that is no number could not be read.
const known=Number.isFinite, none=n=>n===null?'재지 않음':'미확인', nameOf=id=>ways.find(way=>way.id===id).name, share=parts=>parts.map(n=>n+'%').join(' + ');
const fixed=(n,digits,unit='')=>known(n)?n.toFixed(digits)+unit:none(n), pct=n=>fixed(n,1,'%'), count=(n,unit)=>known(n)?n.toLocaleString('ko-KR')+unit:none(n);
const signed=(n,digits=2)=>known(n)?(Number(n.toFixed(digits))>0?'+':'')+fixed(n,digits,'%'):none(n);
const tone=n=>n>0?'is-up':n<0?'is-down':'', number=n=>[signed(n),tone(n)], day=text=>Number(text.slice(5,7))+'월 '+Number(text.slice(8,10))+'일';
const both=(a,b,text)=>a===null && b===null?none(null):text(a)+' · '+text(b), many=n=>['','한','두','세','네','다섯','여섯'][n]??String(n);
const best=(a,b)=>(known(b.mean)?b.mean:-Infinity)-(known(a.mean)?a.mean:-Infinity);

// The three that can be approved, best first, then the others.
export function order(group,scores=exams.scores) {
  const rows=ways.map(way=>({...way,...scores[group]?.[way.id]})), sorted=ready=>rows.filter(row=>!!row.ready===ready).sort(best);
  return [...sorted(true),...sorted(false)];
}

// Every way took the test with the same stocks and the same years.
const taken=group=>{
  const row=exams.scores[group]?.R5;
  return count(row?.stocks,'종목')+'으로 1년짜리 시험을 '+count(row?.accounts,'번')+' 치렀습니다.';
};
const facts=(row,halves='2023년까지 · 2024년부터')=>[
  ['승률 · 건수',both(row.win,row.count,n=>n===row.win?pct(n):count(n,'건'))],
  ['본전이 되는 승률',pct(row.even)],
  ['평균 이익',...number(row.avgWin)],
  ['평균 손실',...number(row.avgLoss)],
  ['손익비',fixed(row.payoff,2)],
  ['돈을 번 해',known(row.yearWin)?'100개 가운데 '+Math.round(row.yearWin)+'개':none(row.yearWin)],
  ['번 해 평균 · 잃은 해 평균',both(row.yearUp,row.yearDown,signed)],
  [halves,both(row.first,row.second,signed)],
  ['비용이 두 배면',...number(row.double)],
  ['한 번도 못 산 해',pct(row.never)],
  ['200일 평균 아래에서 시작한 해',row.below?signed(row.below.mean)+' · 첫 매수까지 보통 '+count(row.below.wait,'거래일')+' · 한 번도 못 산 해 '+pct(row.below.never):none(row.below)],
  ['본전이 되는 종목 적중률',pct(row.need)+(known(row.need)?' (실제로 오른 비율 '+pct(row.rose)+')':'')],
];

export function renderExams(ui,ticker) {
  const {add,button,panel,content}=ui, opened=new Set(), stop=new AbortController();
  let group=groups[0].id, approved, badges=[];
  const lead=(box,text)=>add(box,'p',text,'rp-lead');

  const head=add(content,'section',null,'rp-head ex-head'), top=add(head,'div',null,'rp-top'), back=add(top,'a','‹ 연구로 돌아가기'), when=add(top,'small');
  back.href='#/research/'+ticker;
  // The heading of the page is hidden on a phone.
  add(when,'span','모의고사 성적표 · ','rp-phone');
  add(when,'span',day(exams.asOf)+' 기준');
  add(head,'h2',headline);
  add(head,'p',summary);

  // The rows that matter first, the others behind a tap.
  function chosen(box,heads,rows,keys,cells,more,look='ex-table') {
    const line=row=>({name:row.name,cells:cells(row)}), shown=keys.map(key=>rows.find(row=>row.key===key)).filter(Boolean), rest=rows.filter(row=>!keys.includes(row.key));
    resultTable(add,box,heads,shown.map(line),look);
    const folded=add(box,'details');
    add(folded,'summary',more(rest.length));
    resultTable(add,folded,heads,rest.map(line),look);
  }
  const year=row=>[[pct(row.hit)],number(row.mean),[pct(row.yearWin)],number(row.yearUp),number(row.yearDown)], yearHeads=['10%를 잃을 확률','1년 평균','돈을 번 해','번 해 평균','잃은 해 평균'];

  // 1. The years that no rule was chosen on
  const unseen=panel('처음 보는 해로 치른 시험'), {differences,alone}=exams;
  lead(unseen,'규칙을 고를 때 쓰지 않은 2008~2019년으로 다시 치렀습니다. 그때 거래가 많던 '+count(exams.scores.past?.R5?.stocks,'종목')+'이고, 그 뒤 상장 폐지된 종목도 들어 있습니다.');
  {
    // One axis for the three pictures.
    const ends=[...differences,...alone].flatMap(row=>[row.lo,row.hi]).filter(known), axis={low:Math.min(0,...ends),high:Math.max(0,...ends)};
    const box=add(unseen,'div',null,'ex-ranges'), left=add(box,'div'), right=add(box,'div');
    const compared=(name,rows)=>charts.ranges(ui,left,{...axis,name,sides:['← 못함','나음 →'],unit:'%포인트',axis:'1년에 %포인트',heads:['견준 것','1년에 나은 만큼','95% 범위','비용이 없었다면','판정'],
      rows:rows.map(row=>({...row,id:'R7',more:[row.free],verdict:row.sure?'확인':'우연과 가릴 수 없음'}))});
    compared('R7은 다른 방식보다 1년에 얼마나 나았나',differences.filter(row=>row.a==='R7').map(row=>({...row,name:against[row.b]})));
    compared('R7을 이렇게 바꾸면',differences.filter(row=>row.b==='R7').map(row=>({...row,name:changed[row.a]})));
    charts.ranges(ui,right,{...axis,name:'방식 하나하나는 1년에 벌었나',foot:add(unseen,'div',null,'rc'),sides:['← 잃음','벎 →'],unit:'%',axis:'1년에 %',heads:['방식','1년에 번 것','95% 범위','판정'],
      rows:alone.map(row=>({...row,name:row.id==='HELD'?'늘 들고 있기':nameOf(row.id),verdict:row.sure>0?'벌었습니다':row.sure<0?'잃었습니다':'모릅니다'}))});
    const main=differences.find(row=>row.id==='A1');
    if(main?.sure && known(main.value) && known(main.free)) add(unseen,'p','R7이 R5보다 1년에 '+main.value.toFixed(2)+'%포인트 덜 잃었습니다. 그 가운데 '+(main.value-main.free).toFixed(2)+'%포인트는 덜 사고팔아 아낀 비용이라, 살 때를 더 잘 맞혔다는 뜻은 아닙니다. 나머지 '+many(differences.filter(row=>!row.sure).length)+' 가지 차이는 우연과 가릴 수 없었습니다.');
    add(unseen,'small','이 그림은 3년을 이어서 돌린 계좌의 값이라 아래 1년짜리 시험의 성적과 조금 다릅니다.');
  }
  add(unseen,'h3','두 종목에 절반씩 나누면');
  lead(unseen,'두 종목은 같은 '+count(exams.scores.past?.R5?.stocks,'종목')+'에서 무작위로 짝지었고 한 주 단위로 샀습니다. 견주려고 R5로 한 종목에 모두 넣은 것도 적었습니다.');
  chosen(unseen,['방식 · 비중',...yearHeads,'2008~2010년만 보면'],exams.chosen.map(row=>({...row,key:row.id+' '+row.parts.join('+'),name:nameOf(row.id)+' · '+(row.parts.length>1?'':'한 종목 ')+share(row.parts).replaceAll(' ','\u00a0')})),
    ['R7 50+50','R5 100'],row=>[...year(row),[pct(row.crash)]],n=>'다른 방식 '+n+'개 보기');
  const crash=exams.chosen.find(row=>row.id==='R7' && row.parts.length>1)?.crash;
  if(known(crash)) add(unseen,'p','금융위기가 든 2008~2010년만 보면 R7도 10%를 잃을 확률이 '+pct(crash)+'였습니다. 시장이 크게 무너지는 해에는 두 종목으로 나누어도 크게 잃을 수 있습니다.');

  // 2. The same risk for every way
  const past=panel('과거 시험 성적표'), choice=add(past,'div',null,'ex-groups');
  choice.setAttribute('role','group');
  choice.setAttribute('aria-label','어떤 종목으로 치른 시험인지');
  const buttons=groups.map(({id,name})=>[id,button(choice,name,()=>{ group=id; draw(); })]), note=add(past,'p',null,'ex-note');
  note.setAttribute('role','status');
  const table=add(past,'div',null,'ex-ways'), casino=add(panel('카지노 셈'),'div',null,'ex-casino');
  const widest=Math.max(...Object.values(exams.scores).flatMap(rows=>Object.values(rows).map(row=>Math.abs(row.mean))).filter(known));

  function way(box,row,place) {
    const el=add(box,'details',null,'ex-way'), line=add(el,'summary');
    if(place) add(line,'b',place+'등','ex-place');
    const name=add(line,'span',null,'ex-name'), value=add(line,'span',null,'ex-value');
    el.setAttribute('data-id',row.id);
    el.open=opened.has(row.id);
    el.ontoggle=()=>opened[el.open?'add':'delete'](row.id);
    add(name,'b',row.name);
    if(row.ready) badges.push([row.id,add(name,'small',null,'rp-chip')]);
    add(value,'small','1년 평균');
    add(value,'b',...number(row.mean));
    const bar=add(value,'i',null,'ex-bar');
    bar.setAttribute('aria-hidden','true');
    if(known(row.mean)) {
      const size=Math.abs(row.mean)/widest*50, fill=add(bar,'i');
      fill.style.left=(row.mean<0?50-size:50)+'%';
      fill.style.width=size+'%';
    }
    const more=add(el,'div',null,'ex-more');
    add(more,'p',row.rule);
    resultTable(add,more,['항목','값'],facts(row,groups.find(({id})=>id===group).halves).map(([name,...cell])=>({name,cells:[cell]})),'ex-facts');
    add(more,'small','승률부터 손익비까지는 거래 한 번의 값이고, 이익과 손실은 계좌 전체의 %입니다. 그 아래는 1년의 값입니다.');
    for(const text of words) add(more,'small',text);
  }
  function badge() {
    for(const [id,el] of badges) {
      el.textContent=standing(policies.find(policy=>policy.id===id),approved).state;
      el.setAttribute('data-state',el.textContent);
    }
  }
  function draw() {
    const now=groups.find(row=>row.id===group), rows=order(group);
    for(const [id,el] of buttons) el.setAttribute('aria-pressed',String(id===group));
    note.textContent=now.note+' '+taken(group);
    table.replaceChildren();
    badges=[];
    const ready=add(table,'div'), others=add(table,'div');
    add(ready,'h3','지금 고를 수 있는 방식');
    add(others,'h3','아직 고를 수 없는 방식');
    rows.forEach((row,i)=>way(row.ready?ready:others,row,row.ready && i+1));
    badge();

    casino.replaceChildren();
    // Only the ways whose single trades were counted.
    const counted=rows.filter(row=>known(row.even) && known(row.win)), over=counted.filter(row=>row.win>row.even).length;
    lead(casino,'실제 승률이 본전이 되는 승률을 넘어야 돈을 법니다. 이 묶음에서는 재어 본 '+many(counted.length)+' 방식 가운데 '+(over?over+'개가 넘었습니다.':'넘은 방식이 없습니다.'));
    charts.pairs(ui,casino,{rows:counted.map(row=>({id:row.id,name:row.name,a:row.even,b:row.win})),from:'본전이 되는 승률',to:'실제 승률',label:now.name});
    add(casino,'small','1년이 끝날 때 아직 들고 있던 거래는 승률에 넣지 못했습니다. 그래서 이긴 거래를 오래 드는 R7 계열은 1년 평균이 이 그림보다 좋습니다.');
  }
  draw();

  // 3. Whole shares
  const real=panel('실제 크기로 치른 시험'), part={100:'전액',75:'4분의 3',50:'절반'};
  lead(real,'한 주 값을 계좌의 2%로 놓고, 살 수 있는 주식 수만큼만 사는 것으로 다시 세었습니다. OCI처럼 흔들리는 종목의 1년입니다.');
  chosen(real,['방식 · 크기',...yearHeads,'한 번도 못 산 해'],exams.sizes.map(row=>({...row,key:row.id+' '+row.share,name:nameOf(row.id)+' · '+(part[row.share]??row.share+'%')})),
    ['R5 100','R5 50','R6 100','R6 50','R7 75','R7 50'],row=>[...year(row),[pct(row.never)]],n=>'다른 크기와 방식 '+n+'개 보기');

  // 4. Two stocks in one account
  const two=panel('두 종목으로 나눈 시험'), {draws,hit,mean,wait}=exams.redraw;
  lead(two,'OCI홀딩스처럼 흔들리는 종목 둘을 짝지어 한 계좌로 돌렸습니다. 두 종목은 무작위로 뽑았습니다.');
  chosen(two,['방식 · 비중',...yearHeads,'첫 매수까지','한 종목이 하한가면'],exams.pairs.map(row=>({...row,key:row.id+' '+row.parts.join('+'),name:nameOf(row.id)+' · '+share(row.parts).replaceAll(' ','\u00a0')})),
    ['R6 50+50','R6 25+25','R6 100+100','R7 50+50','R7 75+25'],row=>[...year(row),[count(row.wait,'거래일')+' (못 산 해 '+pct(row.never)+')'],[known(row.drop)?'최대 -'+pct(row.drop):none(row.drop)]],n=>'다른 비중과 방식 '+n+'개 보기','ex-table ex-pairs');
  add(two,'p','짝을 '+draws+'번 다르게 뽑아 다시 세면 R6 '+share([50,50])+'의 확률은 '+hit.join('~')+'%, 1년 평균은 '+mean.map(n=>n.toFixed(1)).join('~')+'%, 첫 매수까지는 '+wait.join('~')+'거래일이었습니다.');
  add(two,'small','첫 매수까지는 두 종목이 모두 200일 평균 아래에서 시작할 때 한가운데 계좌가 기다린 거래일입니다. 못 산 해는 그렇게 시작해 1년 내내 한 번도 사지 못한 비율입니다. 하한가 칸은 큰 쪽 종목을 정한 만큼 다 산 뒤 하루에 29% 내렸을 때 계좌에서 잃는 돈입니다.');

  // 5. The test that is still going on
  const paper=panel('지금 치르는 시험 · 모의투자'), books=add(paper,'div');
  add(books,'p','읽고 있습니다.');
  Promise.all(papers.map(([code])=>fetch('/api/gui/v1/policy-lab?'+new URLSearchParams({ticker:code}),
    {method:'GET',signal:stop.signal,credentials:'same-origin',redirect:'error',cache:'no-store'}).then(async response=>{
    if(!response.ok) throw Error('not-ready');
    const data=await response.json();
    if(data.ticker!==code || !Array.isArray(data.policies)) throw Error('mismatch');
    return data;
  }).catch(()=>null))).then(answers=>{ if(!stop.signal.aborted) drawPaper(answers); });

  function drawPaper(loaded) {
    books.replaceChildren();
    // A stock that left the watchlist takes no part any more.
    const kept=papers.map(([,name],i)=>[name,loaded[i]]).filter(([,data])=>!data?.left), answers=kept.map(([,data])=>data);
    if(!answers.some(Boolean)) return add(books,'p','모의투자 성적을 읽지 못했습니다. 잠시 후 다시 여십시오.','mi-warning');
    lead(books,'아래 정책을 모두 거래일마다 저녁에 같은 가격으로 돌립니다. 아직 아무도 보지 못한 가격으로 치르는 시험이라 과거 시험보다 믿을 만합니다. 거래가 30건 쌓이기 전에는 판단하지 않습니다.');
    const all=answers.flatMap(data=>data?.policies??[]), list=all.filter((policy,i)=>all.findIndex(other=>other.id===policy.id)===i), waiting='아직 없음';
    const cell=(data,id)=>{
      if(!data) return ['미확인'];
      const policy=data.policies.find(row=>row.id===id), now=policy?.forward;
      if(!policy) return ['해당 없음'];
      // The live policy already has a book, so an empty one was not read.
      if(!now) return [policy.reference?'미확인':waiting];
      const net=known(now.net)?(Number(now.net.toFixed(2))>=0?'+':'')+(Number(now.net.toFixed(2))+0).toFixed(2)+'%':'미확인';
      return [net+' · '+(now.count===0?'거래 없음':known(now.count)?count(now.count,'건'):'건수 미확인'),tone(now.net)];
    };
    const rows=list.map(({id,reference})=>({name:policyName(id),tag:reference?'첫 실전일부터':'',cells:answers.map(data=>cell(data,id))})), seen=rows.flatMap(row=>row.cells.map(([text])=>text));
    const starts=all.filter(policy=>!policy.forward).map(policy=>policy.next?.date).filter(Boolean).sort()[0], from=(starts?day(starts):'다음 거래일')+' 저녁부터 쌓입니다.';
    if(seen.every(text=>[waiting,'해당 없음'].includes(text))) return add(books,'p','아직 성적이 없습니다. '+from);
    resultTable(add,books,['정책',...kept.map(([name])=>name)],rows,'ex-table ex-paper');
    const last=all.map(policy=>policy.forward?.to).filter(Boolean).sort().at(-1);
    add(books,'small',[last && day(last)+'까지 계산한 값입니다.',seen.includes(waiting) && '‘'+waiting+'’은 '+from,'승률과 손익비는 연구 화면의 종목별 정책 비교에서 보실 수 있습니다.'].filter(Boolean).join(' '));
  }

  const rules=add(panel('읽는 법과 한계'),'ul',null,'rp-limits');
  for(const text of limits) add(rules,'li',text);

  // The scores do not wait for the approval and stay without it.
  const load=selectionLoader(data=>{ approved=livePolicy(data.live?.run); badge(); },()=>{ approved=null; badge(); });
  const ask=()=>{ if(!document.hidden) load({view:'live-status'}); };
  document.addEventListener?.('visibilitychange',ask);
  ask();
  return {disconnect() {
    document.removeEventListener?.('visibilitychange',ask);
    load.cancel();
    stop.abort();
  }};
}
