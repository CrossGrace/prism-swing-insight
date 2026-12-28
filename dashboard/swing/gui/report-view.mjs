import {report} from './report-data.mjs';
import {exams} from './exam-data.mjs';
import {answers,asOf,choiceMeasures,choiceMoney,choices,choiceSteps,days,doing,headline,limits,measures,nextChoice,picks,policies,scored,scoreMeasures,standing,summary,variants} from './report-text.mjs';
import {livePolicy,selectionLoader} from './model.mjs';
import * as charts from './report-charts.mjs';
import {studies} from './research-notes.mjs';
import {verdictName,verdicts} from './research-record.mjs';

// This page only composes. Claims come from report-text.mjs, numbers from report-data.mjs and exam-data.mjs, studies from research-notes.mjs.
// The one thing it reads is which policy is approved. Everything is drawn before that answer, and stays without it.
const unknown='미확인', main=policies.map(policy=>policy.id), hollow=['R5_60'];
const known=n=>Number.isFinite(n), one=n=>n.toLocaleString('ko-KR',{maximumFractionDigits:1});
const pct=n=>known(n)?one(n)+'%':unknown, share=n=>known(n)?Math.round(n)+'%':unknown, signed=n=>known(n)?(n>0?'+':'')+one(n)+'%':unknown;
const day=text=>Number(text.slice(5,7))+'월 '+Number(text.slice(8))+'일';
const nameOf=id=>[...policies,...picks].find(row=>row.id===id)?.name??variants[id]??id;
const safe=(value,s,run)=>{ try { const text=String(value(s,run)); return /undefined|NaN|null/.test(text)?unknown:text; } catch { return unknown; } };

// The page is drawn once its styles are there. Without them it is still readable, so a failure does not stop it.
export function loadStyle() {
  return new Promise(done=>{
    if(document.querySelector('link[href="/gui/report.css"]')) return done();
    const link=document.createElement('link');
    link.rel='stylesheet';
    link.href='/gui/report.css';
    link.onload=link.onerror=()=>done();
    document.head.append(link);
  });
}

// Best and worst as the reader sees them: two cells with the same text get the same mark.
export function ranks(measure,rows) {
  if(!measure.better) return rows.map(()=>null);
  const values=rows.map(measure.value), seen=values.map(n=>known(n)?measure.show(n):null), real=values.filter(known);
  if(new Set(seen.filter(Boolean)).size<2) return rows.map(()=>null);
  const low=measure.show(Math.min(...real)), high=measure.show(Math.max(...real)), [best,worst]=measure.better==='low'?[low,high]:[high,low];
  return seen.map(text=>text===best?'best':text===worst?'worst':null);
}

// The same for values that are a list of cases, in the same order for every way. One way beats another only when it is better
// and reads differently in every case. Best: nobody beats it and it beats somebody. Worst: the other way round.
export function caseRanks(measure,rows) {
  const lists=rows.map(measure.value).map(list=>list?.length && list.every(known)?list:null), length=Math.max(0,...lists.map(list=>list?.length??0));
  const real=lists.filter(list=>list?.length===length), better=(a,b)=>measure.better==='low'?a<b:a>b;
  const beats=(one,other)=>one.every((n,i)=>better(n,other[i]) && measure.show([n])!==measure.show([other[i]]));
  const marks=lists.map(list=>{
    if(!measure.better || !real.includes(list)) return null;
    const wins=real.some(other=>beats(list,other)), loses=real.some(other=>beats(other,list));
    return wins===loses?null:wins?'best':'worst';
  });
  // A mark that more than half would get says nothing.
  return marks.map(mark=>marks.filter(other=>other===mark).length*2>real.length?null:mark);
}

// Studies per topic in the order of the answers. A topic nobody has answered yet still gets a row, so every study is counted.
export function topicRows(notes=studies) {
  const rows=answers.map(answer=>({...answer,studies:notes.filter(study=>study.topic===answer.topic)}));
  for(const topic of new Set(notes.map(study=>study.topic))) if(!answers.some(answer=>answer.topic===topic))
    rows.push({topic,question:topic,state:unknown,answer:'아직 답을 정리하지 않은 주제입니다.',studies:notes.filter(study=>study.topic===topic)});
  return rows;
}

export function renderReport(ui,ticker) {
  const {add,button,panel,content}=ui, redraws=[];
  const told=new Map();
  let group=report.groups[0].id, path=main[0], approved;
  // Texts that depend on the approval. Only these change when the answer arrives, so an open picture stays as it is.
  const tell=(key,fill)=>{ told.set(key,fill); fill(approved); };
  const say=(key,el,text)=>tell(key,run=>{ const now=text(run); el.textContent=now??''; el.hidden=!now; });
  const lines=()=>Object.fromEntries(Object.entries(report.lines).map(([id,line])=>[id,line[group]]));
  const mark=(box,id)=>{ const el=add(box,'i',null,'rp-mark'); el.setAttribute('data-policy',id); el.setAttribute('aria-hidden','true'); };
  const title=(box,tag,id)=>{ const el=add(box,tag,null,'rp-name'); mark(el,id); add(el,'span',nameOf(id)); return el; };
  // What depends on the stock group registers here and is drawn again by the switch.
  function live(box,draw) {
    const run=()=>{ box.replaceChildren(); draw(box,lines()); };
    redraws.push(run);
    run();
  }
  const tiles=(box,rows)=>{
    const list=add(box,'dl',null,'rp-tiles');
    for(const [name,value,note] of rows) {
      const tile=add(list,'div');
      add(tile,'dt',name);
      const box=add(tile,'dd');
      if(typeof value==='function') say(name,box,value); else box.textContent=value;
      if(note) add(tile,'small',note);
    }
  };

  const done=studies.filter(study=>study.verdict!=='진행 중'), running=studies.filter(study=>study.verdict==='진행 중');
  const count=name=>done.filter(study=>study.verdict===name).length;
  // No verdict means "passed" (see research-record.mjs), so this counts to zero until one is added there.
  const passed=done.filter(study=>/통과|합격|채택/.test(study.verdict)).length;

  const head=add(content,'section',null,'rp-head'), top=add(head,'div',null,'rp-top'), back=add(top,'a','‹ 연구로 돌아가기');
  back.href='#/research/'+ticker;
  const when=add(top,'small');
  // The heading of the page is hidden on a phone.
  add(when,'span','정책 비교 리포트 · ','rp-phone');
  add(when,'span',day(asOf)+' 기준');
  add(head,'h2',headline);
  live(add(head,'div'),(box,d)=>{
    const {swing,choices:{rows}}=report, {name,range}=swing.now[0], times=range/swing.typical, both=nameOf('R5')+' → '+nameOf('R7');
    const [R5,R7]=['R5','R7'].map(id=>choiceMeasures[0].show(rows.find(row=>row.id===id)?.hit));
    add(box,'p',summary(d));
    add(box,'p','이 숫자는 코스피 종목 평균입니다. '+name+'는 하루에 보통 '+pct(range)+' 움직여 평균 종목('+pct(swing.typical)+')의 '+(times>=1.75 && times<=2.25?'두 배쯤':one(times)+'배')+
      ' 흔들립니다. 지난 1년 내내 그만큼 흔들린 종목만 재면 멈출 확률은 R5 '+R5+', R7 '+R7+'입니다. 매수 간격을 어떻게 정하느냐에 따라 크게 달라지고, 돈을 줄이면 낮아집니다. 아래 ‘고르실 수 있는 방식’에서 견주어 보십시오.');
    tiles(box,[['1년 안에 10%를 잃고 멈출 확률',share(d.R5.hit)+' → '+share(d.R7.hit),both+' · 종목 평균'],
      ['OCI처럼 흔들려 온 종목이면',R5+' → '+R7,both],
      ['끝난 연구',done.length+'건','돈을 번다고 확인된 것 '+passed+'건'],['다음 결정',nextChoice,'']]);
  });

  const bar=add(content,'div',null,'rp-bar'), jumps=add(bar,'nav',null,'rp-jumps');
  jumps.setAttribute('aria-label','리포트 안에서 이동');
  function block(name,label) {
    const box=panel(name);
    box.className='rp-block';
    button(jumps,label,()=>box.scrollIntoView?.({block:'start'}));
    return box;
  }
  const choice=add(bar,'div',null,'rp-groups');
  choice.setAttribute('role','group');
  choice.setAttribute('aria-label','어떤 종목으로 잰 결과인지');
  const groupButtons=report.groups.map(row=>[row.id,button(choice,row.name,()=>choose(row.id))]);
  const note=add(content,'small',null,'rp-group-note');
  note.setAttribute('role','status');
  function press() {
    for(const [id,el] of groupButtons) el.setAttribute('aria-pressed',String(id===group));
    const row=report.groups.find(row=>row.id===group);
    note.textContent=row.name+'로 잰 결과입니다. '+row.note;
  }
  function choose(id) {
    if(id===group) return;
    group=id;
    press();
    // Keep what the reader is looking at in place: the pictures of the other group can be a little taller or shorter.
    const spots=content.querySelectorAll?.('[data-spot]')??[], limit=bar.getBoundingClientRect?.().bottom??0;
    const spot=[...spots].filter(el=>el.getBoundingClientRect().top<=limit+8).at(-1), before=spot?.getBoundingClientRect().top;
    if(spot) content.style.minHeight=content.offsetHeight+'px';
    for(const draw of redraws) draw();
    if(!spot) return;
    window.scrollBy({top:spot.getBoundingClientRect().top-before,behavior:'instant'});
    content.style.minHeight='';
  }
  press();

  const lead=(box,text)=>add(box,'p',text,'rp-lead'), each=(ids,text)=>ids.map(id=>nameOf(id)+'('+text(id)+')').join(', ');
  const rowsOf=(ids,more)=>ids.map(id=>({id,name:nameOf(id),...more(id)}));
  const least=(ids,value)=>ids.reduce((a,b)=>value(b)<value(a)?b:a);
  function signs(box) {
    const key=add(box,'p',null,'rp-key');
    for(const [kind,sign,text] of [['best','●','가장 좋음'],['worst','○','가장 나쁨']]) {
      const item=add(key,'span',null,'rp-key-'+kind);
      add(item,'b',sign);
      add(item,'span',' '+text);
    }
    add(key,'span','항목을 누르면 뜻이 나옵니다.');
  }
  // One column per id, one row per measure. of(id): the values of a column; open: the measures whose note is shown.
  function matrix(box,ids,measures,of,rankOf,read,open) {
    const table=add(box,'table',null,'rp-matrix'), first=add(add(table,'thead'),'tr');
    add(first,'td','','rp-corner');
    for(const id of ids) title(first,'th',id).setAttribute('scope','col');
    const body=add(table,'tbody');
    for(const measure of measures) {
      const row=add(body,'tr'), name=add(row,'th',null), rank=rankOf(measure,ids.map(of));
      name.setAttribute('scope','row');
      const more=button(name,measure.name,()=>{ const show=text.hidden; text.hidden=!show; more.setAttribute('aria-expanded',String(show)); open[show?'add':'delete'](measure.name); });
      const text=add(name,'small',measure.note);
      text.hidden=!open.has(measure.name);
      more.setAttribute('aria-expanded',String(!text.hidden));
      ids.forEach((id,i)=>{
        const cell=add(row,'td',null,rank[i]?'is-'+rank[i]:'');
        if(rank[i]) {
          add(cell,'b',rank[i]==='best'?'●':'○').setAttribute('aria-hidden','true');
          add(cell,'span',rank[i]==='best'?'가장 좋음':'가장 나쁨','rp-hear');
        }
        add(cell,'span',read(measure,of(id)));
      });
    }
  }

  // 1. One table
  const glance=block('한눈에 비교','한눈에');
  glance.setAttribute('data-spot','');
  signs(glance);
  const open=new Set();
  live(add(glance,'div'),(box,d)=>{
    matrix(box,main,measures,id=>d[id],ranks,(measure,row)=>measure.text?safe(measure.text,row):known(measure.value(row))?measure.show(measure.value(row)):unknown,open);
  });

  // The same four ways without (a) and with (b) the rule that buys one step at the close after ten days of waiting.
  const hurry=report.choices.hurry??{}, hurried=rowsOf(choices.map(choice=>choice.id),id=>hurry.rows?.find(row=>row.id===id)), riskier=hurried.filter(({a,b})=>known(a) && b>a).length;

  // 1b. The ways to trade 010060. One group of stocks, so the switch does not change it.
  const pick=block('고르실 수 있는 방식','고르기');
  pick.setAttribute('data-spot','');
  {
    // What a year brought on average comes first, in whole shares.
    const box=add(pick,'div',null,'rp-question'), of=id=>{ const [,way,part]=scored.find(row=>row[0]===id); return exams.sizes.find(row=>row.id===way && row.share===part)??{}; };
    const ids=scored.map(([id])=>id), [year]=scoreMeasures, read=ids.map(id=>year.value(of(id))), best=ids.find((_,i)=>known(read[i]) && read[i]===Math.max(...read.filter(known)));
    const ready=['R5','R6','R7'], groups=Object.values(exams.scores), first=groups.filter(row=>ready.every(id=>known(row[id]?.mean)) && ready.every(id=>row.R6.mean>=row[id].mean)).length;
    add(box,'h3','1년 평균으로 견주면');
    if(best) lead(box,'1년 평균이 가장 나은 것은 ‘'+nameOf(best)+'’('+year.show(year.value(of(best)))+')입니다.'+(read.every(n=>known(n) && n<0)?' 그래도 '+ids.length+'가지 모두 평균은 손실입니다. 돈을 번다고 확인된 방식은 없습니다.':''));
    const [six,five]=['R6_50','R5_50'].map(id=>year.value(of(id)));
    const more=lead(box,(six>five?'돈의 크기만 다른 것이 아닙니다. 똑같이 절반을 써도 R5는 '+year.show(five)+', R6은 '+year.show(six)+'입니다. ':'')+
      '위험을 똑같이 맞추어도 R5·R6·R7 가운데 R6이 묶음 '+groups.length+'개 중 '+first+'개에서 1등이었습니다. ');
    add(more,'a','모의고사 성적표 보기','ex-link').href='#/policy-exams';
    const [seven,close]=['A1','C2'].map(id=>exams.differences.find(row=>row.id===id));
    if(seven?.sure && known(seven.value)) lead(box,'규칙을 고를 때 쓰지 않은 2008~2019년에도 R7이 R5보다 1년에 '+seven.value.toFixed(2)+'%포인트 덜 잃었고, 이 차이는 확인됐습니다.'+(close?.sure===false?' R6과 R7의 차이는 우연과 가릴 수 없었습니다.':''));
    signs(box);
    matrix(box,ids,scoreMeasures,of,ranks,(measure,row)=>known(measure.value(row))?measure.show(measure.value(row)):unknown,new Set());
    lead(box,'R6이 덜 잃는 가장 큰 까닭은 거래가 적기 때문입니다. 주가가 200일 평균 아래면 사지 않고 기다립니다.');
    const [,risk]=scoreMeasures, pairs=['R6','R7'].map(id=>exams.pairs.find(row=>row.id===id && row.parts.join()==='50,50')).filter(row=>known(row?.mean) && known(row.hit));
    if(pairs.length) lead(box,'두 종목에 50%씩 쓰면 1년 평균과 10%를 잃고 멈출 확률은 '+pairs.map(row=>row.id+'이 '+year.show(row.mean)+'와 '+risk.show(row.hit)).join(', ')+'였습니다. 한 종목에 절반만 쓸 때보다 돈을 두 배 넣은 값입니다. 나누면 덜 흔들릴 뿐 더 벌지는 않았습니다.');
    add(box,'small',report.swing.now[0].name+'처럼 1년 내내 크게 흔들려 온 종목을 계산식 간격으로, 한 주 값을 계좌의 '+report.choices.lot+'%로 놓고 살 수 있는 주식 수만큼 사고판 값입니다.');
  }
  {
    const box=add(pick,'div',null,'rp-question');
    add(box,'h3','하실 일');
    const list=add(box,'ul',null,'rp-todo');
    for(const {id,todo,command,then} of picks) {
      const item=add(list,'li');
      title(item,'b',id);
      add(item,'span',todo);
      add(item,'code',command);
      if(then) add(item,'code',then);
    }
    add(box,'small','명령은 이 PC의 Ubuntu 창에 입력합니다. 화면에 나온 문구를 직접 입력하셔야 승인됩니다. 이 화면에서는 승인할 수 없습니다.');
    say('approvedNow',add(box,'p'),run=>run?.next && '지금 승인된 방식은 '+run.next+'입니다. 그대로 쓰시려면 다시 승인하지 않으셔도 됩니다. 비중을 새로 정하실 때는 다시 승인하셔야 합니다.');
    add(box,'small',choiceMoney(report.choices.money));
    add(box,'small','비중을 정해 승인하시면 나머지 돈은 쓰지 않고 계좌에 남깁니다. 비중은 날마다 계좌 전체로 다시 계산합니다. 남는 돈을 이자 받는 곳에 두시려면 옮기셔야 합니다.');
    add(box,'small','돈은 장이 쉬는 날에 옮기시는 편이 좋습니다. 옮긴 돈은 손실로 세지 않습니다. 비중을 줄이든 돈을 옮기든, 10%를 잃고 멈추는 기준은 처음 시작한 날의 금액 그대로입니다.');
  }
  {
    const box=add(pick,'div',null,'rp-question'), {rows,gain,lot,accounts,stocks,trades,answers,wait}=report.choices, ids=choices.map(choice=>choice.id);
    const of=id=>rows.find(row=>row.id===id)??{}, [risk]=choiceMeasures, marks=caseRanks(risk,ids.map(of));
    add(box,'h3','R5와 R7, AI가 간격을 정하면 얼마나 위험할까?');
    // The words name the same ways as the marks of the table.
    const marked=(kind,word)=>choices.filter((_,i)=>marks[i]===kind).map(({id,phrase})=>phrase+'('+word+risk.show(of(id).hit)+')').join('과 ');
    const {mean,low,high}=gain;
    const worst=marked('worst','멈출 확률 '), best=marked('best',''), ends=[worst && '가장 위험한 것은 '+worst,best && '가장 덜 위험한 것은 '+best].filter(Boolean).join('이고, ');
    lead(box,report.swing.now[0].name+'처럼 1년 내내 크게 흔들려 온 종목으로 잰 값입니다.'+(ends?' '+ends+'입니다.':'')+
      (marks.filter(kind=>kind==='best').length===2?' 이 둘은 매수 간격에 따라 순서가 바뀌어, 어느 쪽이 덜 위험한지 가를 수 없습니다.':''));
    lead(box,'R5와 R7의 차이는 성격입니다. R5는 작은 이익이 자주 나고, R7은 작은 손실이 길게 이어지다가 드물게 크게 법니다. 첫 매수까지 기다리는 날은 어느 것이나 보통 '+days(wait.middle)+'거래일이고, 간격이 넓으면 열 번에 한 번은 '+wait.late+'거래일이 넘었습니다.'+
      (riskier===hurried.length?' 기다리다 못 사면 먼저 사는 규칙은 더 위험해져 넣지 않았습니다.':''));
    signs(box);
    matrix(box,ids,choiceMeasures,of,caseRanks,(measure,row)=>measure.show(measure.value(row)),new Set());
    add(box,'small','매수 간격과 사는 방법을 바꾸어 가며 여러 번 재었습니다. 늘 앞서면 ‘가장 좋음’, 늘 뒤지면 ‘가장 나쁨’으로 표시했고, 순서가 바뀌면 같은 것으로 보았습니다.');
    charts.pairs(ui,box,{rows:rowsOf(ids,id=>{ const {hit}=of(id); return hit?{a:Math.min(...hit),b:Math.max(...hit)}:{}; }),from:'가장 낮게 재면',to:'가장 높게 재면',label:'10%를 잃고 멈출 확률'});
    lead(box,'같은 방식도 매수 간격에 따라 멈출 확률이 달라집니다. 한 주 값을 계좌의 '+lot+'%로 놓고 잰 값입니다.');
    // Two cases per kind of steps: fractions of a share, then whole shares.
    const steps=choiceSteps.map(({name,note},i)=>({name,note:note(wait.middle[i],answers),value:row=>row.hit?.[2*i+1],show:share,better:'low'}));
    matrix(box,ids,steps,of,ranks,(measure,row)=>measure.show(measure.value(row)),new Set());
    lead(box,'거래 한 건은 첫 매수부터 모두 팔 때까지입니다. 돈을 줄여도 이 모습은 거의 같고 금액만 작아집니다. 계산식 간격으로 잰 값입니다.');
    charts.trades(ui,box,{rows:rowsOf(['R5','R7'],id=>({s:{trades:trades[id]}}))});
    add(box,'small','위험을 똑같이 맞추어 견주면 R7의 1년 평균이 R5보다 '+one(Math.abs(mean))+'%포인트 '+(mean>0?'높았습니다':'낮았습니다')+'. 시작한 달을 달리 뽑으면 '+one(low)+'~'+one(high)+'%포인트'+
      (low*high>0?'였습니다.':'로 0을 지나므로, 이런 종목에서 어느 쪽이 더 번다고 말할 수 없습니다.'));
    add(box,'small','범위에는 매수 간격 세 가지(계산식, AI가 12월 24일에 정한 것, 날마다 바뀌는 AI의 것)와 사는 방법 두 가지(소수점까지 사는 경우, 한 주 값을 계좌의 '+lot+'%로 놓은 경우)를 모두 넣었습니다. 앞으로의 결과는 이 범위를 벗어날 수 있습니다. 계좌 '+
      one(accounts)+'개, 종목 '+one(stocks)+'개를 재었고 위의 종목 묶음 단추와 상관없습니다.');
  }

  // 2. For and against
  const cards=block('장단점','장단점');
  cards.setAttribute('data-spot','');
  const ladder=(box,id,mini)=>charts.ladder(ui,box,{id,name:nameOf(id),money:report.ladder.money[id],falls:report.ladder.falls,stop:report.ladder.stop,mini});
  live(add(cards,'div',null,'rp-cards'),(box,d)=>{
    for(const policy of policies) {
      const card=add(box,'article'), line=add(card,'div',null,'rp-card-head');
      card.setAttribute('data-policy',policy.id);
      title(line,'h3',policy.id);
      const badge=add(line,'small',null,'rp-chip');
      tell(policy.id,run=>{ badge.textContent=standing(policy,run).state; badge.setAttribute('data-state',badge.textContent); });
      const how=add(card,'div',null,'rp-how');
      add(how,'p',policy.how);
      ladder(how,policy.id,true);
      for(const [name,sign,rows] of [['장점','✓',policy.pros],['단점','✕',policy.cons]]) {
        const side=add(card,'div',null,name==='장점'?'rp-pros':'rp-cons');
        add(side,'h4',name);
        const list=add(side,'ul');
        rows.forEach((text,i)=>{
          const item=add(list,'li');
          add(item,'b',sign).setAttribute('aria-hidden','true');
          say(policy.id+name+i,add(item,'span'),run=>safe(text,d,run));
        });
      }
      say(policy.id+'now',add(card,'p',null,'rp-now'),run=>{ const {now}=standing(policy,run); return now && '지금 고르면: '+now; });
    }
  });

  // 3. Pictures under the question they answer. The sentence above each picture is built from the numbers in it.
  const pictures=block('그래프','그래프');
  function question(name,draw) {
    const box=add(pictures,'div',null,'rp-question');
    box.setAttribute('data-spot','');
    add(box,'h3',name);
    live(add(box,'div'),draw);
  }
  const three=main.filter(id=>!hollow.includes(id));

  question('1년을 하면 어떻게 끝날까?',(box,d)=>{
    // Rounded the way the picture rounds, so that both say the same number.
    const stopped=({win,flat,loss,hit})=>charts.hundred([win,flat,loss-hit,hit])[3];
    lead(box,'계좌 100개로 1년을 시작하면 10%를 잃고 멈추는 계좌는 '+each(main,id=>stopped(d[id])+'개')+'입니다.');
    const grid=add(box,'div',null,'rp-people');
    for(const id of main) charts.people(ui,grid,{id,name:nameOf(id),line:d[id]});
    add(box,'small','네 갈래를 더해 100개가 되도록 맞추어, 표의 비율과 하나쯤 다를 수 있습니다.');
    const negative=main.filter(id=>d[id].median<0).length;
    lead(box,'한가운데 해가 손실인 방식은 '+main.length+'개 가운데 '+negative+'개입니다. 오른쪽으로 길게 뻗은 꼬리가 크게 번 해입니다.');
    charts.outcomes(ui,box,{rows:rowsOf(main,id=>({s:d[id]})),first:report.hist.first,step:report.hist.step});
  });

  question('얼마나 위험할까?',(box,d)=>{
    const all=[...main,...Object.keys(variants)].filter(id=>d[id]), safest=least(all,id=>d[id].hit), risky=least(all,id=>-d[id].hit);
    lead(box,'왼쪽 위일수록 덜 위험하고 보통의 1년이 낫습니다. 멈출 확률은 '+nameOf(safest)+'('+pct(d[safest].hit)+')부터 '+nameOf(risky)+'('+pct(d[risky].hit)+')까지입니다.');
    charts.riskMap(ui,box,{points:all.map(id=>({id,name:nameOf(id),x:d[id].hit,y:d[id].median,main:main.includes(id),
      detail:[[pct(d[id].money),'주식에 들어간 돈']]}))});
    const sizes=report.sizes[group], points=[...sizes.R5].sort((a,b)=>a.k-b.k), small=points[0], full=points.find(p=>p.k===1), other=sizes.R7.find(p=>p.k===1);
    if(small && full && other) lead(box,'R5는 돈을 '+share(small.k*100)+'만 쓰면 멈출 확률이 '+pct(small.hit)+', 모두 쓰면 '+pct(full.hit)+'입니다. 비슷한 돈이 들어가는 R7은 '+pct(other.hit)+'입니다.');
    charts.sizeCurve(ui,box,{curves:Object.entries(sizes).map(([id,points])=>({id,name:nameOf(id),points}))});
  });

  question('많이 흔들리는 종목이면?',box=>{
    const {swing,steady}=report, {bands,here,now,fullStop}=swing, {hit,stopCost,accounts,stocks}=swing[group], {always,lately,unused,lot,year}=steady, oci=now[0].name;
    lead(box,'매수 간격은 종목이 하루에 움직이는 폭에 맞춰 넓어지는데, 넣는 돈은 그대로입니다. 그래서 많이 흔들리는 종목일수록 손절 한 번이 아픕니다. R7이 다섯 번을 모두 산 뒤 여섯째 가격에서 팔면 계좌에서 잃는 돈은 보통 종목이 '+
      pct(fullStop.typical)+', '+oci+'의 지금 흔들림이면 '+pct(fullStop.here)+'쯤입니다.');
    charts.swings(ui,box,{rows:[['R5','R5'],['R7','R7'],['R7_50','R7 절반']].map(([id,name])=>({id,name,values:hit[id]})),bands,here,label:now.slice(0,2).map(row=>row.name).join(' · ')});
    lead(box,'지금 똑같이 흔들려도 지난 1년 내내 그래 온 종목이 더 위험했습니다. R7이 멈출 확률은 1년 내내 흔들린 종목이 '+pct(always.R7[0])+', 요즘에만 흔들리는 종목이 '+pct(lately.R7[0])+'입니다. '+oci+'는 '+day(steady.oci.until)+'까지 1년 동안 하루 평균 '+pct(steady.oci.range)+' 움직여 1년 내내 흔들린 쪽입니다.');
    charts.compare(ui,box,{rows:[[always,'1년 내내 흔들린 종목'],[lately,'요즘에만 흔들리는 종목']].flatMap(([row,name])=>['R5','R7'].map(id=>({id,name:nameOf(id)+' · '+name,hit:row[id][0]}))),value:row=>row.hit,show:pct,label:'10%를 잃고 멈출 확률'});
    const sizes=[['R7','정한 돈 모두'],['R7_75','4분의 3만'],['R7_50','절반만']].map(([key,name])=>({id:'R7',name,a:always[key][0],b:always[key][1]}));
    lead(box,oci+' 같은 종목이라면 돈의 크기가 중요합니다. R7의 멈출 확률은 정한 돈을 모두 쓰면 '+pct(always.R7[0])+', 4분의 3만 쓰면 '+pct(always.R7_75[0])+', 절반만 쓰면 '+pct(always.R7_50[0])+'입니다. 주식은 한 주 단위로만 살 수 있어 실제로 들어가는 돈은 조금 더 적습니다. 예를 들어 한 주 값이 계좌의 '+lot+'%라면 차례로 '+sizes.map(row=>pct(row.b)).join(', ')+'입니다.');
    charts.pairs(ui,box,{rows:sizes,from:'소수점까지 사는 계산',to:'한 주 값이 계좌의 '+lot+'%일 때',label:'R7이 10%를 잃고 멈출 확률'});
    lead(box,'덜 넣어서 덜 위험한 것이지 더 버는 방법은 아닙니다. 이런 종목에서 보통의 1년은 차례로 '+year.map(signed).join(', ')+'였습니다.');
    add(box,'small','1년 내내 흔들린 종목은 시작하기 전 246거래일의 평균 변동폭이 '+steady.limit+'% 이상인 종목으로, 계좌 '+one(always.accounts)+'개와 종목 '+one(always.stocks)+
      '개입니다. 큰 회사부터 작은 회사까지 세 묶음을 합쳤습니다. 확인에만 쓴 작은 회사들만 보아도 '+pct(unused.always.R7[0])+'와 '+pct(unused.lately.R7[0])+'로 같은 모습이었습니다.');
    add(box,'small','변동폭은 (고가-저가)를 종가로 나눈 값의 최근 14거래일 평균이고, '+day(swing.asOf)+' 기준입니다. 삼성전자는 '+pct(now.find(row=>row.name==='삼성전자')?.range)+
      '입니다. 1년 동안에는 흔들림이 줄어드는 때가 많아, 여섯째 가격에서 실제로 잃은 돈의 평균은 '+pct(stopCost.typical)+'와 '+pct(stopCost.here)+'였습니다. 여기는 모두 계산식 간격으로 잰 값입니다. AI가 정한 간격으로 잰 값은 ‘고르실 수 있는 방식’에 있습니다. 첫 그림에서 '+oci+'가 있는 칸의 계좌는 '+one(accounts[here])+'개, 종목은 '+one(stocks[here])+'개라 다른 그림보다 적습니다.');
  });

  question('잃을 위험을 똑같이 맞추면?',(box,d)=>{
    const names={R7_HOLD:'R7 절반 + 늘 들고 있기',HOLD:'한 종목을 늘 들고 있기',R7_3:'R7을 세 종목에',HOLD_3:'세 종목을 늘 들고 있기',ETF:'코스피200 ETF 들고 있기'};
    const {target}=report.sameRisk, rows=[...report.sameRisk[group]].sort((a,b)=>b.year-a.year).map(row=>({...row,name:names[row.id]??nameOf(row.id)}));
    const best=rows[0], worst=rows.at(-1), early=least(rows,row=>row.first), late=least(rows,row=>-row.later), lost=rows.filter(row=>row.first<0).length;
    // Only a policy has a colour of its own.
    const drawn=rows.map(row=>({...row,id:main.includes(row.id)?row.id:null}));
    lead(box,'돈을 적게 넣으면 어떤 방식이든 덜 위험합니다. R5도 돈을 60%만 쓰면 멈출 확률이 '+pct(d.R5_60.hit)+'로 R7('+pct(d.R7.hit)+')과 비슷해집니다. 그래서 1년 안에 10%를 잃고 멈출 확률이 모두 '+target+'%가 되도록 돈의 크기를 맞춰 견주었습니다. 보통의 1년이 가장 나은 것은 ‘'+best.name+'’('+signed(best.year)+'), 가장 나쁜 것은 ‘'+worst.name+'’('+signed(worst.year)+')입니다.');
    charts.compare(ui,box,{rows:drawn,value:row=>row.year,show:signed,label:'보통의 1년'});
    const {mean,low,high,first,later}=report.sameRisk.gain[group];
    lead(box,'고르실 수 있는 둘만 견주면 1년 평균은 R7이 R5보다 '+one(Math.abs(mean))+'%포인트 '+(mean>0?'높았습니다':'낮았습니다')+'. '+
      (low*high>0?'시작한 달을 달리 뽑아 보아도 '+one(low)+'~'+one(high)+'%포인트였습니다.':'시작한 달을 달리 뽑으면 방향이 바뀌므로 뚜렷한 차이는 아닙니다.')+
      (first*mean>0 && later*mean>0?' 2021~2023년에 끝난 해와 2024년부터 시작한 해 모두 같은 방향입니다.':''));
    const {small}=report.sameRisk;
    lead(box,'규칙을 고를 때 한 번도 쓰지 않은 작은 회사 '+one(small.stocks)+'종목에서는 그 차이가 '+one(small.mean)+'%포인트('+one(small.low)+'~'+one(small.high)+')'+(small.low*small.high>0?'였습니다.':'에 그쳐, 더 낫다고 말할 수 없습니다.')+
      ' 정해진 크기로 견주면 작은 회사에서도 R7이 덜 위험했습니다(멈출 확률 '+['R5','R7'].map(id=>nameOf(id)+' '+pct(small.hit[id])).join(', ')+').');
    lead(box,'일곱 가지의 순서는 시기에 따라 바뀝니다. 2021~2023년에 끝난 해만 보면 '+rows.length+'가지 '+(lost===rows.length?'모두 손실이고':'가운데 '+lost+'가지가 손실이고')+' 가장 나쁜 것은 ‘'+early.name+'’입니다.'+
      (['HOLD','HOLD_3','ETF'].includes(late.id)?' 2024년 뒤의 상승에서는 오래 들고 있는 쪽이 앞섰습니다.':''));
    // The unit is in the title: with a % sign the longest number does not fit on a phone.
    charts.pairs(ui,box,{rows:drawn.map(row=>({id:row.id,name:row.name,a:row.first,b:row.later})),from:'2021~2023년에 끝난 해',to:'2024년부터 시작한 해',unit:'',label:'보통의 1년(%)'});
    const some=text=>rows.filter(row=>['R5','R7','ETF'].includes(row.id)).map(row=>(row.id==='ETF'?'코스피200 ETF':row.name)+' '+text(row)).join(', ');
    lead(box,'가장 많이 샀을 때 계좌에서 주식이 차지하는 몫은 '+some(row=>share(row.top))+'입니다. 남는 돈에 지금 금리의 이자를 더하면 보통의 1년은 '+some(row=>signed(row.interest))+'가 됩니다.');
    add(box,'small','지금 승인하실 수 있는 것은 R5와 R7뿐입니다. 나머지는 재어 보기만 했고 주문 프로그램에 없습니다. 이웃한 방법끼리는 차이가 작아 순위 하나하나에는 뜻이 없습니다. ETF는 가격이 하나뿐이라 운이 크게 섞인 값입니다.');
  });

  question('언제 시작하느냐에 따라 다를까?',(box,d)=>{
    const span=(id,key)=>{ const values=d[id][key].filter(known); return [Math.min(...values),Math.max(...values)]; };
    lead(box,'크게 다릅니다. 시작한 달에 따라 멈출 확률의 가장 낮은 값과 가장 높은 값은 '+each(three,id=>span(id,'hitByStart').map(share).join('~'))+'입니다.');
    charts.startLines(ui,box,{months:report.starts,rows:rowsOf(three,id=>({values:d[id].hitByStart})),title:'시작한 달마다 멈출 확률',zero:false});
    lead(box,'1년 평균 결과가 이익이었던 시작 달은 '+report.starts.length+'달 가운데 '+each(three,id=>d[id].yearByStart.filter(n=>n>0).length+'달')+'입니다.');
    charts.startLines(ui,box,{months:report.starts,rows:rowsOf(three,id=>({values:d[id].yearByStart})),title:'시작한 달마다 1년 평균 결과',zero:true});
    const text=lead(box,''), chips=add(box,'div',null,'chips rp-pick'), out=add(box,'div');
    chips.setAttribute('role','group');
    chips.setAttribute('aria-label','볼 방식');
    const buttons=main.map(id=>{ const el=button(chips,'',()=>{ path=id; show(); }); mark(el,id); add(el,'span',nameOf(id)); return [id,el]; });
    function show() {
      const bands=d[path].bands;
      for(const [id,el] of buttons) el.setAttribute('aria-pressed',String(id===path));
      text.textContent=nameOf(path)+' 방식으로 100을 넣고 '+report.months.length+'달을 이어 가면 한가운데 계좌는 '+(known(bands.p50.at(-1))?Math.round(bands.p50.at(-1)):unknown)+'이 됩니다. 진한 띠 안에 계좌의 절반이 있습니다.';
      out.replaceChildren();
      charts.paths(ui,out,{id:path,name:nameOf(path),months:report.months,bands});
    }
    show();
  });

  question('어떻게 사고 언제 팔까?',box=>{
    const total=id=>report.ladder.money[id].reduce((a,b)=>a+b,0);
    lead(box,'하루에 보통 '+report.ladder.range+'% 움직이는 종목의 예입니다. 기준은 처음 산 날의 전날 종가입니다. 끝까지 내려가면 계좌에서 주식이 차지하는 몫은 '+each(main,id=>total(id)+'%')+'입니다.');
    const grid=add(box,'div',null,'rp-ladders');
    for(const id of three) ladder(grid,id,false);
    for(const id of hollow) add(box,'small',nameOf(id)+'는 R5와 같은 모양이고 넣는 돈만 '+total(id)+'%까지입니다.');
    lead(box,'파는 날은 산 날부터 거래일로 셉니다. 그 전에 맨 아래 선에 닿으면 바로 모두 팝니다.');
    charts.timeline(ui,box,{rows:rowsOf(main,()=>({}))});
  });

  question('거래 한 건은 어떻게 끝날까?',(box,d)=>{
    const often=least(three,id=>-d[id].trades.win), big=least(three,id=>-d[id].trades.avgWin);
    lead(box,'가장 자주 이기는 것은 '+nameOf(often)+'('+share(d[often].trades.win)+'), 이길 때 가장 크게 버는 것은 '+nameOf(big)+'('+signed(d[big].trades.avgWin)+')입니다.');
    charts.trades(ui,box,{rows:rowsOf(main,id=>({s:d[id]}))});
  });

  question('처음 몇 번은 어떤 모습일까?',box=>{
    const start=report.begin[group], often=least(three,id=>-start[id].lost[4]), light=least(three,id=>-start[id].then), slow=least(three,id=>-(start[id].win??Infinity));
    lead(box,'처음 다섯 번이 모두 손실로 끝날 확률은 '+each(three,id=>share(start[id].lost[4]))+'입니다. '+nameOf(often)+'에서 작은 손실이 잇따르는 것은 고장이 아니라 보통의 모습입니다.');
    charts.streaks(ui,box,{rows:rowsOf(three,id=>({lost:start[id].lost}))});
    lead(box,'처음 다섯 번을 모두 졌을 때 계좌가 가장 덜 줄어드는 것은 '+nameOf(light)+'('+signed(start[light].then)+')입니다.');
    charts.compare(ui,box,{rows:rowsOf(three,id=>({then:start[id].then})),value:row=>row.then,show:signed,label:'처음 다섯 번을 모두 졌을 때의 계좌'});
    lead(box,'1년에 가장 길게 이어진 손실은 보통 '+each(three,id=>start[id].longest+'번')+'입니다. 열 계좌 가운데 아홉은 '+each(three,id=>start[id].most+'번')+'을 넘지 않았습니다. 그보다 길어지면 방식을 다시 살펴볼 때입니다.');
    charts.pairs(ui,box,{rows:three.map(id=>({id,name:nameOf(id),a:start[id].longest,b:start[id].most})),from:'보통',to:'열 계좌 가운데 아홉은 이 안',unit:'번',label:'가장 길게 이어진 손실'});
    lead(box,'절반의 계좌가 첫 이익을 손에 쥐기까지 걸린 날은 '+each(three,id=>known(start[id].win)?start[id].win+'거래일':'1년 넘게')+'입니다. 가장 오래 걸리는 것은 '+nameOf(slow)+'입니다. 1년 안에 한 번도 이익이 없던 계좌는 '+each(three,id=>share(start[id].never))+'입니다.');
    add(box,'small','끝난 거래만 셉니다. R5 · 돈 60%는 R5와 같은 모양이고 잃는 돈만 적습니다.');
  });

  question('첫 매수까지 얼마나 기다릴까?',(box,d)=>{
    const slow=least(main,id=>-d[id].wait.p90);
    lead(box,'절반은 '+[...new Set(main.map(id=>d[id].wait.mid))].sort((a,b)=>a-b).filter((n,i,all)=>!i || i===all.length-1).join('~')+'거래일 안에 삽니다. 가장 오래 기다리는 것은 '+nameOf(slow)+'입니다.');
    charts.waits(ui,box,{rows:rowsOf(main,id=>({s:d[id]}))});
  });

  question('오래 못 사면 먼저 사는 것은?',box=>{
    const {accounts,stocks,lot}=report.choices, ways=['R5_50','R7_75'], of=(key,id)=>hurry[key]?.find(row=>row.id===id)??{}, two=n=>Math.abs(n).toLocaleString('ko-KR',{maximumFractionDigits:2});
    const wins=ways.map(id=>of('wins',id)), costs=ways.map(id=>of('cost',id)), range=({low,high})=>known(low) && known(high)?two(high)+'~'+two(low)+'%포인트':unknown;
    lead(box,report.swing.now[0].name+'처럼 1년 내내 크게 흔들려 온 종목에서 날마다 바뀌는 AI의 간격으로 재면 첫 매수까지 보통 '+days([hurry.wait])+'거래일을 기다렸고, 열 번에 한 번은 '+days([hurry.late])+
      '거래일이 넘었습니다. 열 거래일이 되도록 못 사면 그날 종가에 첫 단계만 사는 규칙을 더하면 거의 모두 '+days([hurry.days])+'거래일 안에 삽니다.');
    lead(box,hurried.every(({a,b})=>known(a) && known(b))?'그 대신 1년 안에 10%를 잃고 멈출 확률이 네 가지 '+(riskier===hurried.length?'모두':'가운데 '+riskier+'가지에서')+' 높아졌습니다.':'1년 안에 10%를 잃고 멈출 확률이 네 가지 모두에서 높아졌는지는 '+unknown+'입니다.');
    charts.pairs(ui,box,{rows:hurried,from:'규칙 없이',to:'열흘 규칙',label:'10%를 잃고 멈출 확률'});
    lead(box,(wins.every(row=>known(row.hurried) && row.hurried<row.usual)?'서둘러 산 거래는 더 자주 졌습니다. ':'')+'이긴 비율은 '+ways.map((id,i)=>nameOf(id)+' '+share(wins[i].hurried)+'(보통 거래 '+share(wins[i].usual)+')').join(', ')+'입니다.'+
      (costs.every(row=>known(row.mean) && row.mean<0)?' 위험이 비슷해지도록 돈을 줄여 견주면 1년 평균은 '+ways.map((id,i)=>nameOf(id)+'이 '+one(-costs[i].mean)+'%포인트').join(', ')+' 낮았습니다. 그래서 이 규칙을 넣지 않았습니다.':''));
    lead(box,'며칠씩 못 사는 것은 고장이 아닙니다. 기다리는 동안 계좌의 돈은 줄지 않습니다.');
    // A range that reaches zero is no "how much lower".
    add(box,'small','한 주 값을 계좌의 '+lot+'%로 놓고 잰 값입니다(1년 평균의 견줌은 소수점까지 사는 계산). 계좌 '+one(accounts)+'개, 종목 '+one(stocks)+'개를 재었고 위의 종목 묶음 단추와 상관없습니다.'+
      (costs.some(row=>[row.mean,row.high].some(n=>known(n) && n>=0))?'':' 1년 평균이 낮아진 폭은 '+ways.map((id,i)=>nameOf(id)+' '+range(costs[i])).join(', ')+'이며(90% 범위), 주로 작은 회사와 2021~2023년에서 나와 크기는 확실하지 않습니다.'));
  });

  question('세 종목에 나누면?',box=>{
    const rows=report.three[group], kinds={'R5형':['R5','R5와 같은 방식'],'처음 30%·그 뒤 5%':['R7_30','처음 30%, 그 뒤 5%씩']};
    const less=rows.filter(row=>row.thirds.hit<row.one.hit).length;
    lead(box,'같은 돈을 세 종목에 1/3씩 나누면 '+rows.length+'가지 방식 가운데 '+less+'가지에서 멈출 확률이 줄었습니다.');
    charts.pairs(ui,box,{rows:rows.map(row=>({id:kinds[row.id]?.[0],name:kinds[row.id]?.[1]??row.id,a:row.one.hit,b:row.thirds.hit})),from:'한 종목',to:'세 종목에 1/3씩',unit:'%'});
    add(box,'small','하루가 끝난 값으로 잰 확률이라 위의 다른 그림과 조금 다릅니다.');
  });

  question('사고팔지 않고 그냥 들고 있으면?',box=>{
    const names={HOLD:'처음 사서 들고만 있기',R7_HOLD:'R7 옆에 일부를 늘 들고 있기'};
    const rows=report.sameMoney[group].map(row=>({...row,name:names[row.id]??nameOf(row.id)})), calm=rows.reduce((a,b)=>b.hit<a.hit?b:a);
    lead(box,'주식에 들어간 돈을 평균 '+pct(rows[0]?.money)+'로 똑같이 맞추면 멈출 확률이 가장 낮은 것은 ‘'+calm.name+'’입니다.');
    charts.compare(ui,box,{rows,value:row=>row.hit,show:pct,label:'10%를 잃고 멈출 확률'});
    charts.compare(ui,box,{rows,value:row=>row.year,show:signed,label:'연 수익률'});
    add(box,'small','하루가 끝난 값으로 재고 돈도 다시 맞추었으므로 위의 다른 그림과 확률이 다릅니다.');
    const hold=rows.find(row=>row.id==='HOLD');
    if(hold) lead(box,'다만 들고만 있기에는 손절이 없습니다. 진 거래는 평균 '+signed(hold.avgLoss)+', 가장 나쁜 거래는 '+signed(hold.worst)+'였습니다. 이 연구(N1225-42)는 기준을 아슬아슬하게 넘었습니다.');
  });

  question('남는 돈에 이자를 받으면?',box=>{
    const {rate}=report.idle, rows=report.idle[group], best=least(rows.map(row=>row.id),id=>-rows.find(row=>row.id===id).share), row=rows.find(row=>row.id===best), both={from:'이자 없음',to:'이자 받음'};
    lead(box,'늘 쓰지 않는 돈을 CD금리 상품에 한 번 사 두고 건드리지 않은 경우입니다. 돈을 가장 적게 쓰는 '+nameOf(best)+'이 가장 많이('+row.share+'%) 맡길 수 있어 보통의 1년이 '+signed(row.without.median)+'에서 '+signed(row.interest.median)+'로 올라갑니다.');
    charts.pairs(ui,box,{...both,label:'보통의 1년',rows:rows.map(row=>({id:row.id,name:nameOf(row.id)+' ('+row.share+'% 맡김)',a:row.without.median,b:row.interest.median}))});
    charts.pairs(ui,box,{...both,label:'이익으로 끝난 해',rows:rows.map(row=>({id:row.id,name:nameOf(row.id),a:row.without.win,b:row.interest.win}))});
    add(box,'small','지금 금리(연 '+one(rate)+'%)가 이어진다고 보고 비용과 세금을 뺐습니다. 멈출 확률은 그대로입니다. 매매를 더 잘한 것이 아니라 놀던 돈이 이자를 받은 것입니다.');
    lead(box,'아직 쓸 수 없습니다. 주문 프로그램은 현금과 OCI홀딩스만 계좌의 돈으로 셉니다. 같은 계좌에서 미리 사시면 매수 금액이 줄어듭니다.');
  });

  // 4. What has been studied and what comes next
  const state=block('연구 현황','연구 현황');
  state.setAttribute('data-spot','');
  tiles(state,[['끝난 연구',done.length+'건',''],['탈락',count('탈락')+'건',''],['측정 연구',count('방법 확정')+'건','위험을 재거나 덜 잃는 방법을 찾은 연구'],['돈을 번다고 확인된 것',passed+'건','']]);
  const chip=(box,text)=>add(box,'small',text,'rp-chip').setAttribute('data-state',text);
  add(state,'h3','지금 하고 있는 일과 다음에 정할 일');
  const next=add(state,'div',null,'rp-doing');
  tell('doing',run=>{
    next.replaceChildren();
    for(const row of [...doing(run),...running.map(row=>({state:row.verdict,name:row.question,text:row.topic+' · '+row.id+' · 아직 결론이 없습니다.'}))]) {
      const item=add(next,'article'), line=add(item,'div',null,'rp-card-head');
      add(line,'h4',row.name);
      chip(line,row.state);
      add(item,'p',row.text);
    }
  });
  add(state,'h3','질문마다 지금까지의 답');
  const topics=topicRows();
  charts.tally(ui,state,{rows:topics.map(row=>({name:row.topic,parts:verdicts.map(name=>({name:verdictName(name),count:row.studies.filter(study=>study.verdict===name).length,kind:name})).filter(part=>part.count)}))});
  const list=add(state,'div',null,'rp-answers');
  function study(box,row) {
    const el=add(box,'article'), line=add(el,'div',null,'note-head');
    el.setAttribute('data-verdict',row.verdict);
    add(line,'b',verdictName(row.verdict),'note-badge');
    add(line,'small',row.id);
    add(el,'b',row.question);
    add(el,'p',row.conclusion??'아직 결론이 없습니다.');
  }
  for(const row of topics) {
    const item=add(list,'article'), line=add(item,'div',null,'rp-card-head');
    add(line,'h4',row.question);
    chip(line,row.state);
    add(item,'p',row.answer);
    const more=add(item,'details');
    add(more,'summary',row.topic+' 연구 '+row.studies.length+'건 보기');
    more.ontoggle=()=>{ more.ontoggle=null; const box=add(more,'div',null,'note-list'); for(const each of row.studies) study(box,each); };
  }

  const read=panel('읽는 법과 한계');
  read.setAttribute('data-spot','');
  const rules=add(read,'ul',null,'rp-limits');
  for(const text of limits) add(rules,'li',text);
  add(read,'small','계산한 기간 '+report.period.join(' ~ ')+' · 1년 계좌 '+one(report.accounts)+'개 · 이어 간 계좌 '+one(report.paths)+'개');

  // A phone keeps the page open for days, so it asks again. Without an answer the approval reads as unknown.
  const settle=run=>{
    if(JSON.stringify(run)===JSON.stringify(approved)) return;
    approved=run;
    for(const fill of told.values()) fill(run);
  };
  const load=selectionLoader(({live})=>{
    const now=livePolicy(live?.run);
    settle(now && {...now,others:(live.others??[]).filter(row=>livePolicy(row.run)?.next).map(row=>row.name)});
  },()=>settle(null));
  const ask=()=>{ if(!document.hidden) load({view:'live-status'}); };
  const timer=setInterval(ask,60000);
  timer.unref?.();
  document.addEventListener?.('visibilitychange',ask);
  ask();
  return {disconnect() {
    clearInterval(timer);
    document.removeEventListener?.('visibilitychange',ask);
    load.cancel();
  }};
}
