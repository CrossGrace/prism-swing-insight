import {actionNames,holdReturn,holdText,isArchived,lineName,paperLine,paperRuns,policyModelLabel,policyNotice,preferredPaperRuns,riskNames,selectionLoader} from './model.mjs';
import {renderLab} from './lab-view.mjs';
import {studies} from './research-notes.mjs';

const unknown='미확인';
const num=(n,unit='')=>Number.isFinite(n)?n.toLocaleString('ko-KR',{maximumFractionDigits:2})+unit:unknown;
const pct=n=>Number.isFinite(n)?n.toFixed(2)+'%':unknown, signed=n=>(n>0?'+':'')+pct(n);
const won=n=>num(n,'원'), short=day=>day?day.slice(2).replaceAll('-','.'):unknown;
const tone=n=>n>0?'is-up':n<0?'is-down':'';

// Win rate, average win, average loss and payoff stay apart. Zero trades have none of them.
function resultTable(add,box,rows,last) {
  const heads=['정책','수익률','승률 · 건수','평균 이익','평균 손실','손익비','최대 낙폭',last,'기간'];
  const table=add(box,'table',null,'result-table');
  const head=add(add(table,'thead'),'tr');
  for(const name of heads) add(head,'th',name).setAttribute('scope','col');
  const body=add(table,'tbody');
  for(const r of rows) {
    const line=add(body,'tr'), none=n=>n===null && Number.isFinite(r.count)?'없음':null;
    const name=add(line,'th',r.name);
    name.setAttribute('scope','row');
    if(r.tag) add(name,'small',r.tag);
    const cells=[[signed(r.net),tone(r.net)],[r.count===0?'0건':(Number.isFinite(r.winRate)?r.winRate.toFixed(1)+'%':unknown)+' · '+num(r.count,'건')],[none(r.avgWin)??pct(r.avgWin)],
      [none(r.avgLoss)??pct(r.avgLoss)],[none(r.payoff)??num(r.payoff)],[pct(r.drawdown)],r.last,[short(r.from)+' ~ '+short(r.to)]];
    cells.forEach(([text,cls],i)=>{ add(line,'td',text,cls).setAttribute('data-label',heads[i+1]); });
  }
}

// One line per policy at the base cost. The same policy at the higher cost is a column of that line.
export function policyRows(data) {
  if(data.oci) {
    const {study,pattern}=data.oci;
    if(!study) return [];
    return paperRuns(data).map(run=>({...run,stress:(study.scenarios.stress?.[run.id]??pattern?.scenarios?.stress?.[run.id])?.net}));
  }
  const w=data.watch, s=w?.simulation;
  const saved={candidate:s,additional:w?.additional,r4:w?.r4,...Object.fromEntries((w?.s1??[]).map((row,i)=>['s1-'+i,row]))};
  return (w?.runs??[]).filter(run=>!run.id.startsWith('stress-')).map(run=>{
    const key=run.id.replace('normal-',''), row=saved[key];
    const policy=({fixed:'base',daily:'daily',r4:'r4'})[key]??(row?.candidatePolicy??s?.candidatePolicy??'r3').toLowerCase();
    const name=({fixed:'고정 Point B',daily:'일봉 빠른 모의'})[key]??policyModelLabel(policy,row?.modelLabel);
    return {...run,policy,name,stress:w.runs.find(other=>other.id==='stress-'+key)?.net};
  });
}

function comparison({add},box,data) {
  const rows=preferredPaperRuns(policyRows(data),data).map(run=>({...run,from:run.prices?.[0]?.date,to:run.prices?.at(-1)?.date,
    last:[Number.isFinite(run.stress)?signed(run.stress):'계산 안 함',tone(run.stress)],tag:isArchived(run.policy)?'과거 기록':''}));
  const forward=data.forward, line=paperLine(forward);
  if(forward) add(box,'p','지금 모의로 운용 중: '+forward.policy.toUpperCase()+(line?' · '+(line.runs.length>1?lineName(line.policies)+' 이어서 ':'')+short(line.start)+'부터 '+signed(line.net):' · 결과 '+unknown),'research-now');
  const w=data.watch;
  for(const [bad,text] of [[w?.s1Status==='UNVERIFIED','S1 원장이 일치하지 않아 S1 결과를 숨겼습니다.'],
    [w?.comparisonStatus==='UNVERIFIED','모델별 비교 자료가 일치하지 않아 추가 결과를 숨겼습니다.'],
    [w?.archiveStatus==='UNVERIFIED','과거 원장 대조에 실패해 과거 성과를 숨겼습니다.']]) if(bad) add(box,'p',text,'mi-warning');
  if(!rows.length) return add(box,'p',data.oci || w?'저장된 비교 결과를 확인하지 못했습니다.':'저장된 비교 결과가 없습니다.');
  const now=rows.filter(row=>!isArchived(row.policy)), past=rows.filter(row=>isArchived(row.policy));
  const first=now[0]??past[0];
  resultTable(add,box,now.length?now:past,'비용 상승 때');
  if(now.length && past.length) {
    const more=add(box,'details');
    add(more,'summary','지난 정책 '+past.length+'개 비교');
    resultTable(add,more,past,'비용 상승 때');
  }
  if(first.prices) add(box,'p',holdText(first.net,holdReturn(first.prices)));
  add(box,'small',policyNotice(first.policy,data.ticker));
}

const trials={price:'가격 기준',pattern:'패턴 적용',fixed6:'고정 6%',fixed7:'고정 7%',fixed8:'고정 8%',fixed10:'고정 10%',
  volatility:'변동성',downtrend:'하락 추세',loss7:'손실 제한 7%',exposure60:'비중 60%',day3:'3일',staged:'단계별 매도',
  trailing:'추적 손절',overnight30:'이월 30%'};
const reasons=[['INSUFFICIENT_TRADES','거래 표본 부족'],['INCOMPLETE_MINUTES','분봉 누락'],['PARTIAL_HISTORY','일봉 일부 누락'],
  ['DRAWDOWN','낙폭 한도 초과'],['DOUBLE_COST','비용 2배에서 손실 또는 보합'],['NONPOSITIVE_NET','순수익 미달'],
  ['PATTERN_OFF','패턴 우위 미확인'],['FORWARD_WARMUP','초기 자료 부족']];

// The sealed period stays locked, so nothing on this page can read as a pass.
export function validation({add},box,row) {
  if(!row) return add(box,'p','이 종목은 아직 검증 대상이 아닙니다.');
  const parts=[['이미 본 기간',row.study?.development],['처음 보는 기간',row.study?.forward]];
  const lines=id=>parts.filter(([,part])=>part?.results?.[id]).map(([title,part])=>{
    const r=part.results[id];
    return {...r,name:trials[id],tag:title,from:part.from,to:part.to,
      last:['보류 · '+(reasons.filter(([key])=>r.reasons.includes(key)).map(([,text])=>text).join(', ')||'최종 검증 전')]};
  });
  add(box,'b',lines('price').length?'합격 보류':'합격 미판정','research-verdict');
  for(const [title,part] of parts) if(!part?.results?.price)
    add(box,'p',title+' · '+(({insufficient:'입력 자료 부족',invalid:'자료 검증 실패',missing:'기록 없음',unconfigured:'자료 경로 미설정'})[part?.state]??'성적 '+unknown)+
      (part?.missingMinutes>0?' · 분봉 '+num(part.missingMinutes,'개')+' 누락':''),'mi-warning');
  if(lines('price').length) resultTable(add,box,lines('price'),'판정');
  const others=Object.keys(trials).filter(id=>id!=='price' && lines(id).length);
  if(others.length) {
    const more=add(box,'details');
    add(more,'summary','비교 정책 '+others.length+'개 · 모두 합격 보류');
    resultTable(add,more,others.flatMap(lines),'판정');
  }
  add(box,'small','최종 검증 기간은 잠겨 있습니다. 과거 모의 수익만으로 실전 합격을 판정하지 않습니다.');
}

// Several rejected studies have a high yearly return, so the verdict and the conclusion always come before the numbers.
export function noteNumbers(n) {
  return n?[['거래',n.trades,'건'],['승률',n.winPct,'%'],['평균 이익',n.avgWinPct,'%'],['평균 손실',n.avgLossPct,'%'],['손익비',n.payoff,''],
    ['연 수익률',n.cagrPct,'%'],['최대 낙폭',n.mddPct,'%']].filter(([,value])=>Number.isFinite(value))
    .map(([name,value,unit])=>name+' '+num(value,unit)).join(' · '):'';
}
export const verdicts=['실전 시험','신호만','방법 확정','탈락','진행 중'];

function notes({add,button},box) {
  const filters=add(box,'div',null,'chips'), list=add(box,'div',null,'note-list');
  const choices=[['전체',studies],...verdicts.map(name=>[name,studies.filter(row=>row.verdict===name)])].filter(([,rows])=>rows.length);
  const buttons=choices.map(([name,rows])=>button(filters,name+' '+rows.length,()=>show(name,rows,5)));
  function show(name,rows,limit) {
    buttons.forEach((el,i)=>el.setAttribute('aria-pressed',String(choices[i][0]===name)));
    list.replaceChildren();
    for(const row of rows.slice(0,limit)) {
      const card=add(list,'article');
      card.setAttribute('data-verdict',row.verdict);
      const head=add(card,'div',null,'note-head');
      add(head,'b',row.verdict,'note-badge');
      add(head,'small',row.topic+' · '+short(row.date)+' · '+row.id);
      add(card,'h3',row.question);
      add(card,'p',row.conclusion??'아직 결론이 없습니다.');
      const numbers=noteNumbers(row.numbers);
      if(numbers) add(card,'small',numbers);
    }
    if(rows.length>limit) button(list,'나머지 '+(rows.length-limit)+'건 보기',()=>show(name,rows,Infinity));
  }
  show(...choices[0],5);
}

// The 66 replayed mornings and the late answers. None of them was a scheduled decision.
function pastDecisions({add},box,data) {
  const days=data.oci?.study?.days, extra=data.paperDecision?.supplements??[];
  if(days?.length) {
    add(box,'h3','포인트 B 과거 재현 · 판단 '+days.length+'일');
    add(box,'p','가격과 거래량만으로 나중에 다시 만든 모의 판단입니다. 실제 수익이 아닙니다.');
    const select=add(box,'select'), out=add(box,'div');
    select.setAttribute('aria-label','과거 재현 날짜');
    days.map((d,i)=>[i,d.date+' · '+(actionNames[d.action]??unknown)]).reverse().forEach(([i,name])=>{ add(select,'option',name).value=i; });
    select.onchange=()=>{
      const d=days[select.value];
      out.replaceChildren();
      add(out,'p',(actionNames[d.action]??unknown)+' · 위험 '+(riskNames[d.risk]??unknown)+' · 전일 기준가 '+won(d.priorClose));
      add(out,'p',d.why);
      add(out,'p','주의: '+d.warning);
      add(out,'p','매수 호가 '+(d.buy.map(b=>won(b.price)+' ('+b.weight+'% · '+({EXPIRED:'만료',FILLED:'체결',CANCELLED_EXIT:'청산 취소'}[b.status]??unknown)+')').join(' / ')||'없음'));
      for(const [name,fills,net] of [['고정 Point B',d.baseFills,d.base],['Point B + AI',d.fills,d.trial]])
        add(out,'p',name+' · 누적 '+signed(net)+' · '+(fills.map(f=>f.time+' '+({buy:'매수',sell:'매도'}[f.side]??unknown)+' '+won(f.price)+' × '+f.qty+'주').join(', ')||'체결 없음'));
    };
    select.value=days.length-1;
    select.onchange();
  }
  if(extra.length) add(box,'h3','보완 판단 · 모의 전용');
  for(const row of extra) {
    const item=add(box,'details');
    add(item,'summary',short(row.date)+' · '+({RECONSTRUCTED:'사후 재구성',PRICE_ONLY:'장전 가격·거래량 보완'}[row.kind]??unknown)+' · '+(actionNames[row.action]??unknown)+
      ' · '+(row.applied===true?'모의 원장 반영':row.applied===false?'모의 원장 미반영':'반영 여부 '+unknown));
    add(item,'p','정기 장전 판단 원본이 아닙니다. 실계좌 주문에는 쓰지 않았습니다. '+(row.modelLabel??'모델 '+unknown)+' · '+row.through+'까지의 가격과 거래량만 사용했습니다.');
    if(row.rationale) add(item,'p',row.rationale);
    if(row.warning) add(item,'p','주의: '+row.warning);
  }
  if(!days?.length && !extra.length) add(box,'p','저장된 과거 판단이 없습니다.');
}

// Runs saved by the older program. LS ELECTRIC has only these.
function savedRuns({add},box,runs) {
  if(!runs?.length) return add(box,'p','이전 방식으로 저장한 모의 실행이 없습니다.');
  for(const run of runs) add(box,'p',(run.name??'이름 '+unknown)+' · '+short(run.start)+' ~ '+short(run.end)+' · '+signed(run.net)+' · 완료 '+num(run.count,'건'));
}

export function renderResearch(ui,{ticker,name}) {
  const {add,panel}=ui, loaders=[], retired=ticker==='010120';
  function read(box,params,draw) {
    const wait=add(box,'p','읽고 있습니다.');
    const load=selectionLoader(data=>{ wait.remove(); draw(data); },()=>{
      wait.className='mi-warning';
      wait.textContent='자료를 읽지 못했습니다. 잠시 후 다시 여십시오.';
    });
    loaders.push(load);
    load(params);
  }
  const main=panel(retired?name+' · 과거 기록':'정책 비교 · '+name);
  main.className='research-policies';
  if(retired) add(main,'p','더 이상 운용하지 않는 종목입니다. 저장된 결과만 봅니다.');
  read(main,{view:'paper-policy',ticker},data=>retired?savedRuns(ui,main,data.runs):comparison(ui,main,data));
  if(!retired) loaders.push(renderLab(ui,{ticker,name}));
  if(!retired) {
    const check=panel('검증 결과 · '+name);
    read(check,{view:'live-policy'},data=>validation(ui,check,data.live.items.find(row=>row.ticker===ticker)));
  }
  const log=panel('연구 기록');
  add(log,'p','실전에 쓰기로 통과한 방법은 아직 없습니다. 탈락한 연구의 숫자는 이익의 근거가 아닙니다.');
  notes(ui,log);
  if(!retired) {
    const past=add(panel('과거 기록'),'details');
    add(past,'summary','과거 재현과 보완 판단 보기');
    // Read only when somebody asks for it.
    past.ontoggle=()=>{ past.ontoggle=null; read(past,{view:'agentic-decision',ticker},data=>pastDecisions(ui,past,data)); };
  }
  return {disconnect() { loaders.forEach(load=>load.cancel()); }};
}
