// The page of one symbol: one chart, and below it what the chosen filter needs. It reads only and has no order control.
import {drawDays} from './live-days.mjs';
import {chartView, lineChart, mountChart} from './chart.mjs';
import {dailyRange, linesBelow} from './indicators.mjs';
import {recordText, touchFrom, touchRecord, touchText, touchView, wideText, yearEndText} from './touch-chance.mjs';
import {R5_MODELS, beforeFirst, firstPrice, holdReturn, holdText, journalGroups, keptText, ladderFills, lineName, monthsBefore, noPlan, paperLine, paperRuns, policyModelLabel, policyNotice, roundTrips, ruleLabel, saleText, shortMoney, tripStats, waitText, wayName} from './model.mjs';

const modes={price:'시세',paper:'모의투자',live:'실전투자'};
const directions={buy:'매수',sell:'매도'};
const reasons={MANUAL:'직접 매매',CORE:'기본 보유',STOP_GAP:'시가 하락 손절',TAKE_GAP_CAPPED:'시가 상승 목표가',STOP_FIRST_OR_COLLISION:'손절 우선',TAKE:'목표가 도달',TARGET:'목표가 도달',
  STOP:'손절',TIME:'보유 기한 종료',TRAIL:'최고 종가에서 내려 매도',TIME_EXIT:'보유 기한 종료',POLICY_SIGNAL:'매수 신호',PYRAMID_ADD:'추가 매수',TEST:'1주 시험'};
const missing='미확인';
const text=(n,unit='')=>Number.isFinite(n)?n.toLocaleString('ko-KR',{maximumFractionDigits:2})+unit:missing;
const won=n=>Number.isFinite(n)?Math.round(n).toLocaleString('ko-KR')+'원':missing;
const gain=n=>Number.isFinite(n) && Math.round(n)>0?'+'+won(n):won(n);
const pct=n=>Number.isFinite(n)?n.toFixed(2)+'%':missing;
const signed=n=>Number.isFinite(n) && n>0?'+'+pct(n):pct(n);
const tone=n=>n>0?'buy':n<0?'sell':'';
const short=date=>date.slice(5).replace('-','/');
const kst=at=>Number.isFinite(Date.parse(at))?new Date(Date.parse(at)+32400000).toISOString().slice(0,16).replace('T',' '):null;
const stamp=at=>kst(at)?short(kst(at).slice(0,10))+' '+kst(at).slice(11):'시각 '+missing;
const clock=minute=>String(Math.floor(minute/60)).padStart(2,'0')+':'+String(minute%60).padStart(2,'0');
const hhmm=time=>/^\d{6}$/.test(time??'')?time.slice(0,2)+':'+time.slice(2,4):null;

// What the reader chose stays while the page is open: zoom per symbol, indicators for all of them.
const memory=new Map(), answers=new Map(), indicators=chartView().shown;
const remembered=ticker=>{
  if(!memory.has(ticker)) memory.set(ticker,{chart:{...chartView(),shown:indicators},policy:null,period:null,run:null,trade:null,day:null,past:false,entry:null});
  return memory.get(ticker);
};

async function read(path,signal) {
  const response=await fetch('/api/gui/v1/'+path,{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',signal});
  if([401,403].includes(response.status) || response.headers.get('content-type')?.includes('text/html')) throw Error('auth');
  if(!response.ok) throw Error('not-ready');
  return response.json();
}
const bar=([date,open,high,low,close,volume])=>({date,open,high,low,close,volume});

// ---- accounts: one shape for the current books, the saved replays and the live record ----

function bookNotes({policy,book:b,from,to},joined) {
  const own=dates=>(dates??[]).filter(d=>d>=from && d<=to), notes=[];
  const [missed,invalid,rebuilt]=[b.missingDecisions,b.invalidDates,b.historyThrough && b.reconstructedDecisions].map(own);
  if(missed.length) notes.push('장전 판단 누락 '+missed.length+'일: '+missed.join(', ')+'. 이날은 새로 사지 않고 보유분만 관리했습니다.');
  if(b.missingBeforeStart?.length) notes.push('시작 전 판단 누락: '+b.missingBeforeStart.join(', '));
  if(invalid.length) notes.push('장전 판단 검증 실패로 매수를 막은 날: '+invalid.join(', '));
  if(rebuilt.length) notes.push('나중에 재구성한 판단이 실적에 들어 있는 날: '+rebuilt.join(', '));
  if(b.gaps || b.missingHours) notes.push('분봉 공백 '+b.gaps+'개, 시간별 신호 누락 '+b.missingHours+'건이 있습니다.');
  return joined?notes.map(note=>policy.toUpperCase()+': '+note):notes;
}

// One paper book, or several that follow each other. The joined line keeps the policy of every day and fill.
function bookAccount(line,ticker) {
  const {runs,days}=line, {policy,book}=runs.at(-1), joined=runs.length>1;
  const fills=line.fills.map(f=>({...f,time:clock(f.minute)})), trips=roundTrips(fills);
  const label=policy==='r5'?R5_MODELS:days.findLast(d=>d.modelLabel)?.modelLabel.replace(/ · (\w+)$/,(_,level)=>' '+level.toUpperCase());
  const replayed=runs.findLast(r=>r.book.historyThrough), split=replayed && days.find(d=>d.date>replayed.book.historyThrough);
  const notes=runs.flatMap(r=>bookNotes(r,joined));
  if((joined?days.at(-1).count:book.count)!==fills.length) notes.push('전체 체결 내역을 확인하지 못했습니다.');
  const changes=runs.slice(1).map((r,i)=>({date:r.from,text:lineName([runs[i].policy,r.policy]),change:true}));
  return {name:joined?lineName(line.policies)+' | 이어서':policy.toUpperCase()+(label?' | '+label:''),joined,runs,
    start:line.start,end:line.date,fills,trips,stats:trips && tripStats(trips),days,net:line.net,book,
    curve:days.map(d=>({date:d.date,value:d.net})),hold:holdReturn(days.filter(d=>d.close)),notes,
    average:trips?.[0]?.average??null,
    splits:[{date:line.start,text:runs[0].policy.toUpperCase()+' 모의 시작'},...(split?[{date:split.date,text:'여기부터 당일 자료'}]:[]),...changes],
    lead:split?short(replayed.book.historyThrough)+'까지는 지난 가격으로 재생한 기록이고, '+short(split.date)+'부터는 날마다 이어 간 기록입니다. '+policyNotice(replayed.policy,ticker):
      '모의투자는 '+line.start+'에 가상 자금 1,000만 원으로 시작했습니다.'};
}

function runAccount(run,ticker) {
  const fills=(run.fills??[]).map(f=>({...f,time:hhmm(f.time),qty:f.shares}));
  const trips=run.fills && journalGroups(run).map(group=>{
    const rows=group.rows.map(f=>fills[run.fills.indexOf(f)]);
    return {...group,rows,closed:group.closed===true};
  });
  return {name:run.name??missing,start:run.prices?.[0]?.date??run.start,end:run.prices?.at(-1)?.date??run.end,fills,trips,
    stats:Number.isSafeInteger(run.count)?run:null,days:[],net:run.net,run,
    curve:(run.curve??[]).map(d=>({date:d.date,value:d.net})),hold:holdReturn(run.prices),notes:[],average:null,splits:[],
    lead:run.source,warning:policyNotice(run.policy,ticker)};
}

// What a policy without a stop does (swing-policy-v4 and v5 in docs/SWING_POLICY_CLI_ko.md).
function holdRule({first,buys,ladder,sells,trail,keep,wait}) {
  const list=values=>values.join('·'), at=list(buys.slice(1).map(step=>step.at));
  return (keep?'처음 돈의 '+keep+'%는 첫날 사서 늘 들고 있고, 나머지로 나눠 사고팝니다. ':'')+'전날 종가에서 최근 하루 변동폭의 '+first+'배 내린 가격에 처음 삽니다. 그다음 자리는 '+
    {below:'처음 산 가격에서 '+at+'% 내린 가격',range:'첫 매수 전날 종가에서 그날 변동폭의 '+at+'배 내린 가격',days:'처음 산 뒤 '+at+'번째 거래일의 시가'}[ladder]+
    '이며, 모두 팔 때까지 바꾸지 않습니다. '+buys.length+'번까지 나누어 삽니다('+(keep?'나머지 돈의 ':'계좌의 ')+list(buys.map(step=>step.weight))+'%).'+(wait?' '+waitText(wait):'')+
    (sells.length?' 평균 단가보다 '+list(sells.map(step=>step.gain))+'% 오르면 '+(sells.length>1?'나누어 ':'모두 ')+'팝니다.':'')+
    (trail?' 가장 높은 종가가 평균 단가보다 '+trail.arm+'% 넘게 오른 뒤 거기서 '+trail.drop+'% 넘게 내리면, 이익일 때만 다음 거래일 시가에 모두 팝니다.':'')+
    ' 손절과 보유 기한이 없어 손실 중인 거래는 팔지 않고 남습니다.';
}

// R10F, H1K20, R8, R7 and R6 of the policy lab. A program calculates them once a day after the close, each with an account of its own.
const labName=({id,distances,hold})=>hold?{R10F:'R10형',H1K20:'H1 20% 늘 보유',R8F:'R8','R8F-LS':'R8','R8F-3X':'R8 길게'}[id]??id:id.slice(0,2)+' · '+(distances==='ai'?'AI 간격':'계산식 간격');
function labAccount(item,period) {
  const {distances,weights,ma200,hold}=item, past=period==='lookback', b=item[period], name=labName(item);
  const how=(hold?holdRule(hold):(distances==='ai'?'매수 간격은 아침마다 AI가 정한 값':'매수 간격은 AI가 정한 값이 아니라 최근 하루 변동폭으로 계산한 값')+'입니다.'+
    ' 다섯 번까지 나누어 사고'+(weights?'(계좌의 '+weights.join('·')+'%)':'')+', 여섯 번째 가격에 닿으면 모두 팝니다.'+
    (ma200?' 전날 종가가 200일 평균 아래면 새로 사지 않습니다.':''))+
    ' 하루 한 번 장 마감 뒤에 계산하므로 장중에는 바뀌지 않습니다.';
  if(!b) return {name,how};
  const fills=b.fills.map(f=>({...f,time:clock(f.minute)})), trips=roundTrips(ladderFills(fills)), {days,total}=b;
  return {name:name+(past?' | 지난 기간 모의':' | 이어 가는 모의'),how,past,...(hold && {held:b.held,kept:b.kept && keptText(hold.keep,b.kept)}),start:days[0].date,end:days.at(-1).date,fills,trips,
    stats:Number.isSafeInteger(total.count)?total:null,days:[],net:total.net,run:{net:total.net,drawdown:total.drawdown,fills,held:b.shares},
    curve:days.map(d=>({date:d.date,value:d.net})),hold:holdReturn(days),notes:b.idle?['아침 계획이나 변동폭 자료가 없어 새로 사지 않은 날이 '+b.idle+'일 있습니다.']:[],
    average:trips?.[0]?.average??null,splits:[{date:days[0].date,text:(hold?name:item.id.slice(0,2))+(past?' 지난 기간 모의':' 모의 시작')}],
    lead:'가상 자금 1,000만 원으로 계산합니다. '+how};
}

// Saved replays of a watchlist symbol, with the names and the cost note of each.
export function watchRuns(w) {
  const s=w.simulation, candidate=s?.candidatePolicy==='R4'?'R4':'R3';
  const models=[...(w.s1??[]),w.r4,s,w.additional].filter(Boolean), fixed=ruleLabel('고정 Point B');
  const names={'normal-fixed':fixed,'stress-fixed':fixed+' · 비용 상승',daily:ruleLabel('일봉 빠른 모의')};
  const policies={'normal-fixed':'base','stress-fixed':'base',daily:'daily'};
  for(const study of models) {
    const key=study===s?'candidate':study===w.additional?'additional':study===w.r4?'r4':'s1-'+w.s1.indexOf(study);
    const policy=(study.candidatePolicy??candidate).toLowerCase(), name=policyModelLabel(policy,study.modelLabel);
    Object.assign(names,{['normal-'+key]:name,['stress-'+key]:name+' · 비용 상승'});
    policies['normal-'+key]=policies['stress-'+key]=policy;
  }
  return (w.runs??[]).map(run=>({...run,name:names[run.id],policy:policies[run.id],source:run.dailyOnly?
    '일봉 '+run.observed+'개 중 30개는 준비에 씁니다. RSI(14) 45 이하에서 되돌리면 다음 날 시가에 사고, 손절 3%, 목표 5%, 3거래일 뒤 팝니다. 같은 봉에서는 손절이 먼저입니다. 1,000만 원, 비용 포함.':
    '저장된 분봉을 다시 재생한 기록입니다. 분봉 공백 '+text(s.coverage.missingMinutes,'분')+', 체결가 차이 '+
      text(run.id.startsWith('stress-')?s.costs.stressSlipBps:s.costs.slipBps,'bp')+', 수수료 '+text(s.costs.feeBps,'bp')+', 매도세 '+text(s.costs.sellTaxBps,'bp')+' 반영.'}));
}

const unavailable={s1Status:'S1 원장이 일치하지 않아 S1 결과를 숨겼습니다.',comparisonStatus:'모델별 비교 자료가 일치하지 않아 추가 결과를 숨겼습니다.',
  archiveStatus:'과거 원장 대조에 실패해 과거 성과를 숨겼습니다.'};
function pastRuns(data) {
  if(!data.watch) return {runs:data.oci?.study?paperRuns(data):[],notes:data.oci?.study?[]:['과거 재생 자료를 읽지 못했습니다.']};
  const w=data.watch, notes=Object.keys(unavailable).filter(key=>w[key]==='UNVERIFIED').map(key=>unavailable[key]);
  if(w.dailyStatus!=='COMPLETE') notes.push({INSUFFICIENT:'빠른 모의에는 일봉이 32개 이상 필요합니다.',GAP:'일봉 공백이 있어 빠른 모의를 보류했습니다.'}[w.dailyStatus]??
    '시세와 일치하는 빠른 모의 결과가 없습니다.');
  if(w.dailyFrozen) notes.push('일봉 빠른 모의는 이전 기준일의 저장본입니다.');
  const s=w.simulation, d=w.diagnostic;
  if(s?.plans===undefined && s && s.status!=='COMPLETE') notes.push('과거 재생 결과가 아직 확정되지 않았습니다.');
  for(const study of [...(w.s1??[]),w.r4,s,w.additional]) if(study?.invalidDates?.length)
    notes.push(policyModelLabel((study.candidatePolicy??'R3').toLowerCase(),study.modelLabel)+': 장전 응답 검증 실패로 매수를 막은 날 '+study.invalidDates.join(', '));
  if(d) notes.push('분봉 진단 '+(d.dates??[]).join(' ~ ')+': '+(d.status==='INSUFFICIENT'?'분봉 자료가 부족합니다.':'신호 '+text(d.signals,'건')+', 청산 '+text(d.count,'건')));
  return {runs:watchRuns(w),notes};
}

// ---- how far the price is from the next buying step and from the chart lines. Display only, no buying rule reads it. ----
// The fixed gaps of the policy R5F in docs/SWING_POLICY_CLI_ko.md, five steps, as multiples of the mean daily range.
const FORMULA=[1.127,1.405,1.743,2.18,2.735];
export function entryView({daily,last,live,paper}) {
  const bar=daily.at(-1);
  if(!bar) return null;
  const regular=last?.regular??null, anchor=regular??bar.close;
  let price=anchor, when=short(bar.date)+(regular?' 정규장 종가':' 마지막 가격(시간외 포함)');
  // During a session only the paper books know a newer price.
  for(const d of (paper?.items??[]).map(row=>row.book?.days?.at(-1))) if(d?.date>bar.date && d.close>0 && Number.isFinite(d.lastMinute)) {
    price=d.close;
    when=short(d.date)+' '+clock(d.lastMinute);
  }
  const far=rows=>rows.map(row=>({...row,distance:100*(row.price/price-1)}));
  const plan=live?.plan, held=live?.position?.held, notes=[];
  // The chance of each step in the first session after the last bar. A plan of the morning must stand on the same close.
  const touch=touchView({daily,last,live,paper});
  let title, steps=[], pause='', ours=touch!==null;
  if(held===true && !plan?.held) {
    title='남은 매수 단계';
    notes.push('보유 중이지만 산 날의 계획을 읽지 못해 남은 단계는 '+missing+'입니다.');
    pause='남은 단계 '+missing;
  } else if(plan && (plan.held || plan.date===live.today && plan.date>bar.date)) {
    title=plan.held?'보유분의 남은 매수 단계':short(plan.date)+' 계획의 매수 단계';
    if(ours && !plan.held) ours=touch.fits(plan);
    const done=held===true?live.position.stage:0;
    steps=plan.stages.filter(s=>s.price>0 && s.state!=='FILLED' && !(s.stage<=done)).map(s=>({name:s.stage+'차',price:s.price}));
    if(!steps.length) { notes.push('남은 매수 단계가 없습니다.'); pause='남은 매수 단계 없음'; }
    if(held!==true && held!==false) notes.push('이미 산 단계가 있는지 이 화면에서는 확인하지 못했습니다.');
    if(plan.status==='WAIT') { notes.push('AI가 오늘은 새로 사지 않기로 했습니다. 가격은 참고입니다.'); pause='오늘은 새로 사지 않음'; }
    else if(plan.stages.some(s=>s.state==='DONE')) { notes.push('오늘은 더 사지 않습니다. 가격은 참고입니다.'); pause='오늘은 더 사지 않음'; }
    else if(!plan.held) notes.push('장전 점검 결과로 오늘 사지 않을 수도 있습니다. 현황에서 확인하십시오.');
  } else {
    title='다음 거래일의 매수 단계';
    const range=dailyRange(daily);
    if(range===null) { notes.push('하루 변동폭을 계산할 일봉 14개가 없어 '+missing+'입니다.'); pause='매수 단계 '+missing; }
    else {
      steps=FORMULA.map((x,i)=>({name:i+1+'차',price:anchor*(1-x*range/100)}));
      notes.push('공식 간격 기준 예상, 실제 값은 매일 아침 정해집니다. '+short(bar.date)+' 종가에서 최근 14일 하루 변동폭 평균('+pct(range)+')의 '+FORMULA[0]+'~'+FORMULA.at(-1)+'배 내린 가격입니다.');
      if(live?.date && live.date===live.today && live.today>bar.date) notes.push('오늘은 계획이 없어 새로 사지 않습니다.');
      if(live && held!==false) notes.push('보유 중인지는 이 화면에서 확인하지 못했습니다.');
      const book=paper?.items?.find(row=>row.policy===paper.policy)?.book;
      if(!live && book) notes.push('이 종목의 모의투자('+paper.policy.toUpperCase()+')는 매수 간격이 이와 다릅니다.'+
        (book.shares>0?' 지금 '+text(book.shares,'주')+'를 보유하고 있어 이 단계대로 새로 사지 않습니다.':''));
    }
  }
  if(live?.mode==='HALTED') { notes.push('실전이 정지되어 있어 이 가격에 닿아도 사지 않습니다.'); pause='실전 정지 중'; }
  steps=far(steps);
  steps=steps.map(s=>({...s,chance:ours?touch.text(s.price):missing}));
  const reached=steps.findLast(s=>s.distance>=0), recent=daily.filter(b=>b.date>=monthsBefore(bar.date,6)), lines=linesBelow(daily,recent,price);
  return {price,when,title,steps,notes,touch,lines:far(lines.rows),none:lines.none,
    head:pause || (reached?reached.name+' 이미 닿음':steps[0].name+' '+pct(steps[0].distance))};
}
const waited='지난 기록에서 공식 간격으로는 주식이 없는 날 100일 중 8~9일에 첫 매수가 나왔습니다. 보통 7~8거래일, 열 번 중 아홉 번은 26거래일 안이었습니다(코스피 398종목, 2021년~2026-07-10).';

export function renderSymbol({add,button},root,{ticker,mode,symbols,navigate}) {
  const my=remembered(ticker), stop=new AbortController(), {signal}=stop;
  const page=add(root,'section',null,'sym');
  page.dataset.mode=mode;
  const pressed=(el,on)=>{ el.setAttribute('aria-pressed',String(on)); return el; };
  const group=(parent,className,label)=>{ const el=add(parent,'div',null,className); el.setAttribute('role','group'); el.setAttribute('aria-label',label); return el; };
  const tabs=group(page,'sym-tabs','종목');
  for(const row of symbols) pressed(button(tabs,row.name,()=>navigate(row.ticker,mode)),row.ticker===ticker);
  const head=add(page,'div',null,'sym-head'), quote=add(head,'div',null,'sym-quote');
  const filters=group(head,'sym-modes','보기');
  for(const [key,name] of Object.entries(modes)) pressed(button(filters,name,()=>navigate(ticker,key)),key===mode);
  const notice=add(page,'p',null,'sym-warning');
  notice.setAttribute('role','status');
  const graph=add(page,'div',null,'sym-chart'), panel=add(page,'div',null,'sym-panel');
  let body, account, chart, curve, extra, summary, pastData;

  chart=mountChart({add,button},graph,my.chart,{
    loadDay:async day=>{
      const data=await read('symbol-chart?'+new URLSearchParams({ticker,day}),signal);
      if(data.ticker!==ticker || data.day!==day) throw Error('mismatch');
      return data.rows.map(([time,...values])=>({...bar([day,...values]),time}));
    },
    onPick:fill=>{ const trip=account?.trips?.find(t=>t.rows.includes(fill)); if(trip) openTrip(trip,false); }});

  // ---- small parts ----
  function facts(parent,rows,className='sym-facts') {
    const box=add(parent,'div',null,className);
    for(const [name,value,note,cls] of rows) {
      const cell=add(box,'div');
      add(cell,'span',name);
      add(cell,'b',value,cls);
      if(note) add(cell,'small',note);
    }
    return box;
  }
  function table(parent,label,columns,rows,cls) {
    const el=add(add(parent,'div',null,'sym-table'),'table');
    el.setAttribute('aria-label',label);
    if(cls) el.className=cls;
    const top=add(add(el,'thead'),'tr'), lines=add(el,'tbody');
    for(const name of columns) add(top,'th',name).setAttribute('scope','col');
    for(const [first,...cells] of rows) {
      const line=add(lines,'tr');
      add(line,'th',first).setAttribute('scope','row');
      for(const cell of cells) { const [value,cls]=Array.isArray(cell)?cell:[cell]; add(line,'td',value??missing,cls); }
    }
    return el;
  }
  function fold(parent,title,open=false) {
    const el=add(parent,'details',null,'sym-fold');
    el.open=open;
    add(el,'summary',title);
    return el;
  }

  // ---- trades ----
  const tripKey=trip=>account.name+'/'+trip.rows[0].date+(trip.rows[0].time??'')+'/'+trip.rows.length+(trip.kept?'/kept':'');
  const average=rows=>{ const qty=rows.reduce((s,f)=>s+f.qty,0); return qty?rows.reduce((s,f)=>s+f.price*f.qty,0)/qty:null; };
  let tripRows=new Map();
  function tradeOf(trip) {
    const buys=trip.rows.filter(f=>f.side==='buy'), sells=trip.rows.filter(f=>f.side==='sell');
    return trip.closed && buys.length && sells.length?{from:buys[0].date,to:sells.at(-1).date,buy:average(buys),sell:average(sells)}:null;
  }
  function openTrip(trip,move=true) {
    const key=tripKey(trip), same=my.trade===key && move;
    my.trade=same?null:key;
    for(const [other,{row,detail}] of tripRows) {
      const on=tripKey(other)===my.trade;
      row.setAttribute('aria-expanded',String(on));
      detail.hidden=!on;
    }
    chart.update({trade:same?null:tradeOf(trip)});
    if(!move) return tripRows.get(trip)?.row.scrollIntoView?.({block:'nearest'});
    if(same) return;
    chart.show(trip.rows[0].date,trip.rows.at(-1).date);
    graph.scrollIntoView?.({block:'nearest'});
  }
  function tradeList(parent,empty) {
    tripRows=new Map();
    const {trips,fills}=account;
    add(parent,'h3','거래 목록'+(trips?.length?' · '+trips.length+'건':''));
    if(!fills.length || trips?.length===0) return add(parent,'p',empty);
    if(!trips) {
      add(parent,'p','보유 수량이 이어지지 않아 거래로 묶지 못했습니다. 체결만 표시합니다.','sym-warning');
      return fillTable(parent,fills.toReversed());
    }
    add(parent,'small','▲ 매수, ▼ 매도 횟수와 평균 가격입니다. 누르면 차트가 그 구간으로 갑니다.'+(account.joined?' 수량과 금액은 정책마다 1,000만 원으로 시작한 원장 그대로입니다.':''));
    const list=add(parent,'div',null,'sym-trades');
    let left=trips.length;
    const show=count=>{
      for(const trip of trips.slice(trips.length-left,trips.length-left+count)) {
        const buys=trip.rows.filter(f=>f.side==='buy'), sells=trip.rows.filter(f=>f.side==='sell');
        const from=trip.rows[0].date, to=trip.rows.at(-1).date;
        const row=button(list,'',()=>openTrip(trip));
        row.className='sym-trade';
        add(row,'span',short(from)+(to===from?'':' ~ '+short(to))+(account.joined?' · '+trip.rows[0].policy.toUpperCase():''));
        add(row,'b',trip.closed?signed(trip.net):trip.dayOnly?'하루 체결':trip.kept?'기본 보유':'보유 중',tone(trip.net));
        add(row,'small',[buys.length?'▲ '+buys.length+'회 '+won(average(buys)):'',sells.length?'▼ '+sells.length+'회 '+won(average(sells)):''].filter(Boolean).join('   '));
        add(row,'small',trip.closed?gain(trip.pnl):'',tone(trip.pnl));
        const detail=add(list,'div',null,'sym-detail');
        fillTable(detail,trip.rows,trip.balances);
        tripRows.set(trip,{row,detail});
        const on=tripKey(trip)===my.trade;
        row.setAttribute('aria-expanded',String(on));
        detail.hidden=!on;
      }
      left=Math.max(0,left-count);
      more.hidden=!left;
      more.textContent='이전 거래 '+left+'건 더 보기';
    };
    const more=button(parent,'',()=>show(trips.length));
    // An open trade further down must be on the page.
    show(Math.max(12,trips.findIndex(t=>tripKey(t)===my.trade)+1));
  }
  function fillTable(parent,rows,balances) {
    let step=0;
    table(parent,'체결 내역',['일시','구분','가격','수량',...(balances?['남은 수량']:[]),'사유'],rows.map((f,i)=>{
      if(f.side==='buy') step+=1;
      return [short(f.date)+(f.time?' '+f.time:''),[directions[f.side],f.side],won(f.price),text(f.qty,'주'),...(balances?[text(balances[i],'주')]:[]),
        reasons[f.reason]??f.reason??(f.side==='buy' && balances?(f.stage??step)+'차 매수':'기록 없음')];
    }));
  }
  function results(parent,stats,label='승률') {
    if(!stats) return add(parent,'p','거래별 손익을 확인할 수 없어 승률을 계산하지 않았습니다.');
    if(!stats.count) return add(parent,'p',label==='승률'?'끝난 거래가 없어 승률을 계산하지 않았습니다.':'끝난 거래 없음 · 승률을 계산하지 않았습니다.');
    facts(parent,[[label,pct(stats.winRate),stats.count+'건 중 '+stats.wins+'건 이익'],['평균 이익',signed(stats.wins?stats.avgWin:NaN)],
      ['평균 손실',pct(stats.losses?stats.avgLoss:NaN)],['손익비',stats.payoff?stats.payoff.toFixed(2):missing]].map(([name,value,note])=>
        [name,value===missing?'없음':value,note]),'sym-facts sym-results');
  }

  // ---- the chance that a step is reached (touch-chance.mjs) ----
  const chanceHead=touch=>(touch?.head??'닿을 확률')+'\n'+(touch?.date?'장 전 기준 · ':'')+'시험 중';
  function chanceNotes(parent,touch) {
    if(touch?.rest) add(parent,'small',yearEndText);
    add(parent,'small','닿을 확률은 정규장 종가에서 이만큼 내린 가격에 다음 거래일 저가가 닿은 비율이며, 코스피 큰 종목의 지난 기록에서 셌습니다. '+
      '시험 중이라 주문에는 쓰지 않고, 닿아도 체결되지 않을 수 있습니다.');
    if(touch?.wide) add(parent,'small',wideText);
  }
  function record() {
    if(summary===null && body.daily.at(-1).date>=touchFrom) return '말한 확률과 실제를 견준 기록은 '+missing+'입니다. 하루 요약을 읽지 못했습니다.';
    const closes=new Map((summary?.days??[]).map(d=>[d.date,d.price?.close]));
    return recordText(touchRecord(body.daily,FORMULA,closes));
  }

  // ---- 시세 ----
  function entry() {
    const v=body.left?null:entryView(body);       // No next step for a stock that left the watchlist.
    if(!v) return;
    // Folded on a phone, where the first line already answers. What the reader chose stays.
    const box=fold(panel,'진입까지 얼마나 남았나 · '+v.head,my.entry??globalThis.matchMedia?.('(min-width:701px)').matches??false);
    box.ontoggle=()=>{ my.entry=box.open; };
    add(box,'p','마지막 가격 '+won(v.price)+' · '+v.when);
    const columns=add(box,'div',null,'sym-entry'), steps=add(columns,'div'), lines=add(columns,'div');
    const rows=list=>list.map(r=>[r.name,won(r.price),r.distance>=0?'이미 닿음':pct(r.distance)]);
    add(steps,'h3',v.title);
    if(v.steps.length) {
      table(steps,v.title,['단계','가격','남은 거리',chanceHead(v.touch)],rows(v.steps).map((row,i)=>[...row,v.steps[i].chance]),'sym-chance');
      chanceNotes(steps,v.touch);
      add(steps,'small',record());
    }
    for(const note of v.notes) add(steps,'small',note);
    add(lines,'h3','바로 아래의 차트 선');
    if(v.lines.length) table(lines,'바로 아래의 차트 선',['선','가격','남은 거리'],rows(v.lines));
    for(const [why,all] of Map.groupBy(v.none,n=>n.why)) add(lines,'small',why+': '+all.map(n=>n.name).join(', '));
    add(lines,'small','선은 차트를 읽는 참고이며 매수에는 쓰지 않습니다. 추세선과 지지 가격대는 최근 6개월 일봉으로 그린 값입니다.');
    add(box,'small',waited);
  }
  function pricePanel() {
    chart.update({fills:[],levels:[],splits:[],trade:null});
    entry();
    add(panel,'h3','최근 거래일');
    dayTable(add(panel,'div'));
    const w=extra?.watch;
    if(extra===undefined) return;
    if(!w) return add(panel,'p','수급, 실적, 공시를 읽지 못했습니다. 잠시 후 다시 여십시오.','sym-warning');
    const p=w.prices;
    if(p) {
      if(p.status==='ERROR') add(panel,'p','최근 시세 수집에 실패했습니다. 이전 저장값입니다.','sym-warning');
      if(Number.isFinite(p.daily.regularClose) && Number.isFinite(p.daily.afterClose)) add(panel,'p',short(p.daily.through)+' 정규장 마감 '+won(p.daily.regularClose)+
        ' · 시간외 '+(hhmm(p.daily.afterMinute)??'')+' '+won(p.daily.afterClose)+(p.daily.closeVerified?'':' · 두 가격 대조가 끝나지 않았습니다.'));
    }
    flowNow(w.flow);
    if(w.filings) filings(w.filings);
    company();
    if(p) {
      add(panel,'h3','유사 패턴');
      const said={matched:'일치',no_match:'일치 없음',stale:'갱신 지연',insufficient:'표본 부족',no_data:'자료 없음',constant_query:'가격 변동 없음'};
      facts(panel,[['1m','1분봉'],['5m','5분봉'],['1d','일봉'],['1w','주봉']].map(([key,name])=>{
        const r=p.patterns[key];
        return [name,said[r.status]??missing,r.status==='matched'?text(r.matches,'건'):''];
      }));
    }
  }
  // One row per collected trading day, newest first. A part nobody knows says so.
  function dayTable(box,count=10) {
    box.replaceChildren();
    if(!summary) return add(box,'p',summary===null?'하루 요약을 읽지 못했습니다.':'읽고 있습니다.',summary===null?'sym-warning':'');
    const rows=summary.days.toReversed();
    if(!rows.length) return add(box,'p','아직 모으기 전입니다.');
    const move=n=>[signed(n??NaN),tone(n)], shares=n=>Number.isFinite(n)?[(n>0?'+':'')+n.toLocaleString('ko-KR'),tone(n)]:missing;
    table(box,'최근 거래일',['날짜','종가','등락','거래량','외국인','기관','코스피','공시'],rows.slice(0,count).map(d=>
      [short(d.date),text(d.price?.close),move(d.price?.change),text(d.price?.volume),shares(d.flow?.foreign),shares(d.flow?.institution),
        move(d.kospi?.change),text(d.filings?.count,'건')]),'day-pairs');
    if(rows.length>count) button(box,'이전 거래일 더 보기',()=>dayTable(box,count+20));
    add(box,'small','종가는 정규장 기준입니다. 위 차트의 등락은 일봉끼리 비교한 값이라 시간외 거래가 섞일 수 있습니다. 외국인과 기관은 순매수 수량(주)이며 나중에 정정될 수 있습니다.'+
      (summary.sealed.length?' 연구 검증용으로 따로 둔 '+summary.sealed.map(r=>r.join('~')).join(', ')+' 기간은 이 표에 없습니다.':''));
  }
  function flowNow(f) {
    if(f?.state!=='ok') return add(panel,'p',{unconfigured:'수급 저장소가 이 서버에 연결되지 않았습니다.',missing:'수급 저장소가 아직 없습니다.',
      invalid:'수급 저장소를 읽을 수 없습니다.'}[f?.state]??'수급 자료를 받지 못했습니다.','sym-warning');
    if(!f.estimates.length && !f.program) return;
    const date=f.estimates[0]?.date??f.program.date, box=fold(panel,'장중 추정 수급 · '+short(date)+(date===f.today?'':' 기록'));
    const shares=n=>Number.isSafeInteger(n)?[(n>0?'+':'')+n.toLocaleString('ko-KR'),tone(n)]:missing;
    if(f.estimates.length) table(box,'장중 추정 순매수',['발표','외국인','기관'],f.estimates.toReversed().map(r=>[r.time,shares(r.foreign),shares(r.institution)]));
    if(f.program) add(box,'p','프로그램 장중 누적 '+text(f.program.net,'주')+' · '+short(f.program.date)+' '+f.program.time);
    add(box,'small','증권사 직원이 입력하는 추정치라 확정값과 다를 수 있습니다. 기관은 10:00부터 집계합니다.');
  }
  function filings(f) {
    add(panel,'h3','분기 실적');
    const amount=n=>Number.isSafeInteger(n)?Math.round(n/1e8).toLocaleString('ko-KR'):missing;
    if(f.quarters.length) {
      table(panel,'분기 실적',['분기','매출','영업이익','전년 영업','순이익'],f.quarters.map(q=>
        [String(q.year).slice(2)+'년 '+q.quarter+'분기',amount(q.revenue),amount(q.operating),amount(q.operatingBefore),amount(q.net)]));
      add(panel,'small','단위 억원 · '+(f.quarters.some(q=>q.scope!=='CFS')?'연결이 없는 분기는 별도':'연결')+' 기준 · 4분기는 연간에서 1~9월을 뺀 값입니다.');
    } else add(panel,'p','저장된 분기 실적이 없습니다.');
    if(f.filings.length) {
      const list=add(fold(panel,'최근 공시 '+f.filings.length+'건'),'ul',null,'sym-list');
      for(const r of f.filings) {
        const item=add(list,'li');
        link(item,r.title,r.link);
        add(item,'small',r.date+' · '+r.filer);
      }
    }
    add(panel,'small','금융감독원 DART · 마지막 확인 '+stamp(f.checked)+' · 임원과 대주주의 지분 보고는 뺐습니다.');
  }
  function link(parent,label,href) {
    const el=add(parent,href?'a':'span',label);
    if(href) Object.assign(el,{href,target:'_blank',rel:'noopener noreferrer'});
  }
  function company() {
    const w=extra.watch, reports=new Map();
    for(const r of [w.company,...(w.history??[])]) if(r?.date && !reports.has(r.date))
      reports.set(r.date,{...r,label:{reference:'공시 기준',preopen:'장전 수집',late:'개장 후 수집'}[r.phase]??'저장 자료'});
    if(ticker==='010060') for(const b of extra.oci?.reference??[]) if(b.scope==='KR.010060')
      reports.set(b.market_date,{date:b.market_date,received:b.inserted_at,label:b.origin==='reconstructed'?'사후 복원':'참고용',sections:b.items.map(i=>({id:i.section,summary:i.text}))});
    const rows=[...reports.values()].sort((a,b)=>b.date.localeCompare(a.date));
    add(panel,'h3','기업 자료');
    if(!rows.length) return add(panel,'p',w.history===null || ticker==='010060' && extra.oci?.reference==null?'기업 자료를 조회하지 못했습니다.':'이 종목에 저장된 기업자료가 없습니다.');
    const select=add(panel,'select'), box=add(panel,'div');
    select.setAttribute('aria-label','기업 자료 기준일');
    for(const r of rows) add(select,'option',r.date+' · '+r.label).value=r.date;
    select.onchange=()=>{
      box.replaceChildren();
      const report=rows.find(r=>r.date===select.value);
      for(const [id,name] of Object.entries({company:'기업·실적',markets:'시장·위험',sector:'업종·공급망',policy:'정책·공시'})) {
        const parts=report.sections.filter(s=>s.id===id && s.summary), part=fold(box,name+(parts.length?'':' · 수집된 내용 없음'));
        for(const s of parts) {
          // Source marks like [web:3] point to the list below the text.
          add(part,'p',(s.reference?'기준 공시: ':'')+s.summary.replace(/\s*\[web:\d+\]/g,''));
          for(const source of s.sources??[]) link(add(part,'div',null,'sym-source'),(source.title||source.host)+(source.date?' · '+source.date:''),source.link);
        }
      }
      add(box,'small','저장 '+stamp(report.received));
    };
    select.onchange();
  }

  // ---- 모의투자 ----
  function choosePaper(policy,run,period=null) {
    Object.assign(my,{policy,run,period,trade:null,day:null});
    draw();
    // A saved replay fills the chart exactly, so its return line covers the same days.
    if(account) chart.show(account.start,account.end,run || account.past?0:20);
  }
  function paperPanel() {
    const main=body.paper?.policy, items=(body.paper?.items??[]).filter(row=>row.book).sort((a,b)=>(b.policy===main)-(a.policy===main));
    const picker=group(panel,'sym-picker','모의투자 정책');
    const run=my.run && pastData?.runs.find(r=>r.id===my.run);
    // The representative policy follows on from the earlier ones unless the reader picks one policy alone.
    const line=paperLine(body.paper), joined=line?.runs.length>1, alone=items.find(r=>r.policy===my.policy);
    // A stock that never had a paper book opens with the first policy of the lab.
    const none=body.missing?.some(row=>row.part==='paper' && row.reason==='NONE');
    const tested=run?null:body.lab?.find(r=>r.id===my.policy)??(none?body.lab?.[0]:null);
    // The days after the registration come first as soon as there are any. The look back stays one press away.
    const period=tested && (tested[my.period]?my.period:tested.forward || !tested.lookback?'forward':'lookback');
    const row=run || tested?null:alone??items.find(r=>r.policy===main)??items[0], whole=joined && !run && !tested && !alone;
    account=run?runAccount(run,ticker):tested?labAccount(tested,period):row?bookAccount(whole?line:paperLine({policy:row.policy,items:[row]}),ticker):null;
    const choice=(policy,name,net,on,state='')=>{
      const b=pressed(button(picker,'',()=>choosePaper(policy,null)),on);
      add(b,'b',name);
      if(!on) add(b,'span',state==='기록 대기'?state:state+signed(net),state==='기록 대기'?'':tone(net));
    };
    if(joined) choice(null,'이어서 '+lineName(line.policies),line.net,whole);
    for(const item of items) choice(item.policy,item.policy.toUpperCase()+(joined?'만':'')+(item.policy===main?' · 대표':''),item.book.net,item===row && !whole);
    // The number of a look back always says so.
    for(const item of body.lab??[]) choice(item.id,labName(item),(item.forward??item.lookback)?.total.net,item===tested,item.forward?'':item.lookback?'지난 기간 ':'기록 대기');
    if(body.lab===null) add(panel,'p','R6와 R7의 모의 기록을 읽지 못했습니다.','sym-warning');
    past(items.length || body.lab?.length);
    if(tested && !tested[period]) {
      chart.update({fills:[],levels:[],splits:[],trade:null});
      add(panel,'h3',account.name);
      add(panel,'p','아직 기록이 없습니다. 등록한 뒤 첫 거래일의 저녁(17:48)부터 날마다 쌓입니다.'+(tested.distances==='ai'?' 지난 날에는 AI가 정해 둔 간격이 없어 매수와 매도 위치를 그릴 수 없습니다.':''),'sym-state');
      const formula=body.lab.find(r=>r.id===tested.id.slice(0,2)+'F' && r.lookback);
      if(formula) button(panel,labName(formula)+'으로 지난 매매 보기',()=>choosePaper(formula.id,null,'lookback'));
      add(panel,'small',account.how);
      account=null;
      return;
    }
    if(!account) {
      chart.update({fills:[],levels:[],splits:[],trade:null});
      const selected=body.paper?.items.find(r=>r.policy===main);
      return add(panel,'p',selected?'선택한 정책의 모의 원장을 읽지 못했습니다.':'날마다 이어 가는 모의투자가 없는 종목입니다. 위의 과거 재생에서 저장된 결과를 볼 수 있습니다.',selected?'sym-warning':'');
    }
    const open=account.trips?.find(t=>tripKey(t)===my.trade);
    chart.update({fills:account.fills,trade:open?tradeOf(open):null,splits:account.splits,
      levels:account.average?[{name:'모의 평균가',price:account.average,color:'#1c2924',strong:true}]:[]});
    add(panel,'h3',account.name);
    if(row) state(row);
    if(tested?.lookback && tested.forward) {
      const periods=group(panel,'sym-picker','모의 기간');
      for(const [key,name] of [['forward','이어 가는 모의'],['lookback','지난 기간 모의']]) pressed(button(periods,name,()=>choosePaper(tested.id,null,key)),key===period);
    }
    if(account.past) add(panel,'p','지난 가격에서 날마다 그날 아침까지의 자료만 보고 사고판 것으로 계산했습니다. 규칙은 그 뒤에 정했으므로 참고 값입니다.'+
      (tested.forward?'':' 규칙을 등록한 뒤의 기록은 첫 거래일의 저녁(17:48)부터 새 계좌로 쌓입니다.'),'sym-warning');
    else if(tested) add(panel,'p','마감 평가 · '+short(account.end)+' 장 마감까지','sym-state');
    if(whole) add(panel,'p',account.runs.map(r=>short(r.from)+'부터 '+(r.policy===main?'':short(r.to)+'까지 ')+r.policy.toUpperCase()).join(', ')+
      ' 기록입니다. 바꿀 때 보유한 주식이 없어 평가금을 그대로 이어 계산했습니다.');
    if(line?.stopped && row?.policy===main) add(panel,'p',line.stopped.policy.toUpperCase()+' 기록은 '+(line.stopped.shares?
      '바꾸기 전 거래일('+short(line.stopped.date)+')에 '+text(line.stopped.shares,'주')+'를 들고 있어':'날짜별 자료를 확인하지 못해')+' 잇지 않았습니다.','sym-state');
    const tiles=add(panel,'div');
    tiles.setAttribute('aria-live','polite');
    const {run:saved,book:b,days}=account;
    if(saved) facts(tiles,[['수익률',signed(saved.net),short(account.start)+' ~ '+short(account.end),tone(saved.net)],['최대 낙폭',pct(saved.drawdown)],
      ['체결',saved.fills?saved.fills.length+'건':missing],['마지막 날 보유',saved.held===undefined?missing:text(saved.held,'주')]]);
    results(panel,account.stats,account.held===undefined?'승률':'승률(끝난 거래만)');
    if(account.held===null) add(panel,'p',account.kept?'나눠 사고파는 몫은 지금 들고 있지 않습니다.':'들고 있는 거래가 없습니다.');
    else if(account.held) {
      const {net,days:age,bought,places,weight,keep}=account.held;
      facts(panel,[['들고 있는 거래',signed(net),'평가 손익, 비용 반영',tone(net)],['들고 있는 기간',text(age,'거래일째')],[keep?'산 비율(늘 드는 몫 빼고)':'산 비율',text(weight,'%'),text(places,'번')+' 중 '+text(bought,'번')]],'sym-facts sym-results');
    }
    if(account.kept) add(panel,'p',account.kept);
    if(Number.isFinite(account.net) && Number.isFinite(account.hold)) add(panel,'p',holdText(account.net,account.hold));
    add(panel,'small',account.lead+(account.warning?' '+account.warning:''));
    // The return line and the day picker move together. The tiles show the account at the end of that day.
    if(days.length || account.curve.length) {
      const title=add(panel,'div',null,'sym-row');
      add(title,'h3','누적 수익률');
      let select=()=>{};
      if(b && days.length) {
        const dates=group(title,'sym-days','평가일');
        const prev=button(dates,'‹',()=>pick(days[days.indexOf(day)-1])), picker=add(dates,'select'), next=button(dates,'›',()=>pick(days[days.indexOf(day)+1]));
        prev.setAttribute('aria-label','이전 평가일');
        next.setAttribute('aria-label','다음 평가일');
        picker.setAttribute('aria-label','평가일 선택');
        for(const d of days.toReversed()) add(picker,'option',d.date).value=d.date;
        picker.onchange=()=>pick(days.find(d=>d.date===picker.value));
        let day=days.find(d=>d.date===my.day)??days.at(-1);
        const pick=(next1,quiet)=>{
          day=next1;
          my.day=day===days.at(-1)?null:day.date;
          picker.value=day.date;
          prev.disabled=day===days[0];
          next.disabled=day===days.at(-1);
          tiles.replaceChildren();
          facts(tiles,[['수익률',signed(day.net),'매도 비용 반영',tone(day.net)],['평가금',won(day.equity),'현금 '+won(day.cash)],
            ['체결',text(day.count,'건'),short(account.start)+'부터 '+short(day.date)+'까지'],['보유',text(day.shares,'주'),(account.joined && day.shares?day.policy.toUpperCase()+' 원장 · ':'')+'평가 기준가 '+won(day.mark)]]);
          const model=day.modelLabel?.replace(/ · (\w+)$/,(_,level)=>' '+level.toUpperCase());
          add(tiles,'p',short(day.date)+(account.joined?' '+day.policy.toUpperCase():'')+' 장전 판단: '+(day.decisionStatus==='MISSING'?'장전 판단 누락':
            {RECONSTRUCTED:'사후 재구성, ',PRICE_ONLY:'가격·거래량 보완, '}[day.decisionStatus]??'')+(day.decisionStatus==='MISSING'?'':model??'모델 '+missing)+
            (day.lastMinute===null?' · 당일 시세를 기다립니다.':' · '+clock(day.lastMinute)+' 가격으로 평가'));
          if(!quiet) curve?.select(day.date);
        };
        select=pick;
        pick(day,true);
      }
      if(account.curve.length>1) {
        const box=add(panel,'div',null,'sym-curve');
        // The tiles already show the chosen day.
        if(days.length) box.dataset.day='1';
        curve=lineChart(add,box,account.curve,{label:'일별 누적 수익률',format:signed,zero:true,splits:account.splits.slice(1).map(({date,text,change})=>({date,text:change?text:null})),
          onSelect:r=>{ const d=days.find(d=>d.date===r.date); if(d) select(d,true); }});
        if(my.day) curve.select(my.day);
      } else add(panel,'p','수익률 선은 두 번째 거래일부터 그립니다.');
    } else {
      if(b) facts(tiles,[['수익률',signed(b.net),'매도 비용 반영',tone(b.net)],['평가금',won(b.equity),'현금 '+won(b.cash)],['체결',b.count+'건'],['보유',text(b.shares,'주')]]);
      add(panel,'p','날짜별 시세와 평가 기록을 확인하지 못했습니다.','sym-warning');
    }
    tradeList(panel,account.fills.length?'나눠 사고판 거래는 아직 없습니다.':'아직 체결이 없습니다.');
    if(account.notes.length) {
      const box=fold(panel,'기록에서 확인할 점 '+account.notes.length+'건');
      for(const note of account.notes) add(box,'p',note);
    }
  }
  function state(row) {
    const pending=row.revision!=null && row.policy===body.paper.policy && row.revision!==body.paper.revision;
    const held=pending || ['MISSING','UNKNOWN'].includes(row.status);
    const name=pending?'선택 뒤 첫 갱신 대기':{MARKED:'마감 평가',PREOPEN:'장전',INTRADAY:'장중',MISSING:'갱신 보류',UNKNOWN:'갱신 미확인'}[row.status]??missing;
    add(panel,'p',name+' · '+(held?'갱신 시도 ':'갱신 ')+stamp(row.at)+(row.noPlan?' · 장전 판단 누락':'')+(held?' · 마지막 정상 원장을 표시합니다.':' · 시세 '+stamp(row.book.asOf)),held?'sym-warning':'sym-state');
  }
  // Replays of the past are read only when the reader opens them. They take up to a second.
  function past(current) {
    const box=fold(panel,'과거 재생',my.past || !current), list=add(box,'div');
    list.replaceChildren();
    const fill=()=>{
      list.replaceChildren();
      if(pastData===undefined) return add(list,'p','저장된 과거 재생을 읽고 있습니다.');
      if(pastData===null) return add(list,'p','과거 재생을 읽지 못했습니다. 접었다가 다시 펼치십시오.','sym-warning');
      if(pastData.runs.length) {
        const menu=add(list,'select');
        menu.setAttribute('aria-label','과거 재생 고르기');
        if(!pastData.runs.some(run=>run.id===my.run)) add(menu,'option','재생 '+pastData.runs.length+'개 중에서 고르십시오').value='';
        for(const run of pastData.runs) add(menu,'option',(run.name??missing)+' · '+signed(run.net)).value=run.id;
        menu.value=my.run??'';
        menu.onchange=()=>{ if(menu.value) choosePaper(null,menu.value); };
      } else add(list,'p','저장된 과거 재생이 없습니다.');
      add(list,'small','지난 가격에 규칙을 다시 적용한 연구 기록이며, 실제로 운용한 결과가 아닙니다.');
      for(const note of pastData.notes) add(list,'small',note);
    };
    const open=async()=>{
      if(!box.open) { my.past=false; return; }
      my.past=true;
      if(pastData) return;
      pastData=undefined;
      fill();
      try {
        const data=await read('snapshot?'+new URLSearchParams({ticker,view:'paper-policy'}),signal);
        if(data.ticker!==ticker || data.view!=='paper-policy') throw Error('mismatch');
        pastData=pastRuns(data);
      } catch { if(signal.aborted) return; pastData=null; }
      if(my.run) return draw();
      fill();
    };
    box.ontoggle=open;
    if(box.open) { if(pastData!==undefined) fill(); else open(); }
  }

  // ---- 실전투자 ----
  function livePanel() {
    const l=body.live;
    account=null;
    if(!l) {
      chart.update({fills:[],levels:[],splits:[],trade:null});
      const box=add(panel,'div',null,'sym-empty');
      add(box,'p','실전 대상이 아닙니다.');
      return button(box,'모의투자 보기',()=>navigate(ticker,'paper'));
    }
    const plan=l.plan, p=l.position, fills=l.book?.fills??[], levels=[], held=p?.held===true;
    const states={OPEN:'주문됨',FILLED:'체결',WAIT:'대기',DONE:'더 사지 않음'};
    if(held && p.avg) levels.push({name:'평균가',price:p.avg,color:'#1c2924',strong:true});
    if(held && p.stopPrice) levels.push({name:'손절',price:p.stopPrice,color:'#8a2be2',strong:true});
    for(const s of plan?.stages??[]) if(s.price) levels.push({name:s.stage+'차',price:s.price,color:s.state==='FILLED'?'#657871':'#0b6b8a',note:states[s.state]});
    const trips=fills.length?roundTrips(fills):[];
    account={name:'실전',fills,trips,start:l.book?.from};
    const open=trips?.find(t=>tripKey(t)===my.trade);
    chart.update({fills,levels,trade:open?tradeOf(open):null,splits:l.book?.from?[{date:l.book.from,text:'실전 시작'}]:[]});
    if(l.state!=='ok') add(panel,'p',{unconfigured:'실행기 기록이 이 서버에 연결되지 않았습니다.',missing:'실행기 기록이 없습니다.'}[l.state]??'실행기 기록을 읽을 수 없습니다.','sym-warning');
    if(l.synthetic) add(panel,'p','합성 화면 시험입니다. 실제 거래가 아닙니다.','sym-warning');
    if(l.state==='ok') {
      const now={LIVE:'실전',HALTED:'정지',DRY_RUN:'연습(가짜 주문)'}[l.mode]??missing;
      const policy={r4:'R4',r5:'R5',r6:'R6',r7:'R7',a1:'A1',r10:wayName('r10',body.ticker,l.way==='H1'),'one-share-test':'1주 시험'}[l.policy]??'정책 '+missing;
      add(panel,'p',policy+' · '+now+' · 마지막 기록 '+stamp(l.at)+(l.date===l.today?'':' · 오늘 기록은 없습니다.')+
        (l.next && (l.next!==l.policy || l.nextWay!==l.way)?' 승인된 방식은 '+wayName(l.next,body.ticker,l.nextWay==='H1')+'입니다.':''),l.mode==='HALTED'?'sym-warning':'sym-state');
    }
    if(l.restricted) add(panel,'p','이 연결에서는 보유, 손익, 체결을 표시하지 않습니다. PC나 로그인한 휴대폰에서 확인하십시오.','sym-warning');
    else if(l.state==='ok') facts(panel,[['보유',held?text(p.qty,'주'):p?.held===false?'없음':missing,held?'평균 '+won(p.avg):''],
      ...(l.core?[['기본 보유',l.core.qty?text(l.core.qty,'주'):l.core.qty===0?'없음':missing,l.core.qty?'산 가격 '+won(l.core.price)+' · 프로그램이 팔지 않습니다':'']]:[]),
      ...(l.core?.qty?[['나눠 산 주식',l.turn?text(l.turn.qty,'주'):'없음',l.turn?'평균 '+won(l.turn.avg):'']]:[]),
      ['평가 손익',held?gain(l.pnl?.unrealized):p?.held===false?'없음':missing,'',tone(held?l.pnl?.unrealized:0)],
      ['누적 손익',gain(l.pnl?.total),'실현 '+gain(l.pnl?.realized),tone(l.pnl?.total)],
      ['손절',held && !p.a1?p.stopPrice?won(p.stopPrice):plan?.stopFrom===6?'아직 없음':missing:'없음',held && p.a1?'손절하지 않는 방식':held && !p.stopPrice && plan?.stopFrom===6?'6차 매수 뒤부터 적용':'']]);
    add(panel,'h3',plan?.held?'보유분의 매수 예정 가격':'오늘 매수 예정 가격');
    if(!plan) add(panel,'p','오늘 계획이 없습니다. 거래일에는 08:20부터 08:50 사이에 정합니다. '+noPlan);
    else {
      const known=plan.stages.some(s=>'state' in s);
      if(plan.status==='WAIT') add(panel,'p','AI가 오늘은 새로 사지 않기로 했습니다.','sym-warning');
      const view=touchView(body), touch=view?.fits(plan)?view:null, all=touch?.chance(plan.sellAll)??null;
      // Six columns leave a phone no room for the whole heading.
      if(touch) add(panel,'small',chanceHead(touch).replace('\n',': '));
      table(panel,'매수 예정 가격',['단계','가격',...(plan.a1?[plan.held && plan.a1.policy==='r10'?'마지막 매수 대비':'1차 대비',plan.held?'쓸 돈':'비중']:['기준가 대비','비중']),...(known?['상태']:[]),...(touch?['닿을\n확률']:[])],plan.stages.map(s=>
        [s.stage+'차',won(s.price),s.level?'-'+text(s.level,'%'):s.level===null?'':'기준',s.weight===null?s.money==null?'':shortMoney(s.money):s.weight+'%',...(known?[states[s.state]??missing]:[]),...(touch?[touch.text(s.price)]:[])]),touch?'sym-chance':'');
      if(plan.a1?.policy==='r10') add(panel,'small',(plan.held?'마지막으로 산 평균 '+won(plan.anchor)+' 기준':plan.anchor?firstPrice[plan.a1.by]??'':firstPrice[plan.a1.by]??beforeFirst)+
        ' · 평균보다 '+saleText(plan.a1.sales)+'를 팝니다'+(plan.a1.target?' · 다음에 팔 가격 '+won(plan.a1.target):'')+' · 손절과 보유 기한은 없습니다.');
      else if(plan.a1) add(panel,'small',(plan.held?'1차에 산 평균 ':'1차 가격 ')+won(plan.anchor)+' 기준 · 평균보다 '+text(plan.a1.gain,'%')+' 오르면'+(plan.a1.target?'('+won(plan.a1.target)+')':'')+' 모두 팝니다 · 손절과 보유 기한은 없습니다.');
      else add(panel,'small','기준가 '+won(plan.anchor)+' · '+(plan.sellAll?won(plan.sellAll)+'에 닿으면 모두 팝니다'+(all===null?'':'('+touch.head+' '+touchText(all)+')'):'손절은 평균가보다 '+text(plan.stop,'%')+' 아래')+(plan.stopFrom===6?'(6차 매수 뒤부터)':'')+' · 산 날을 포함해 '+plan.hold+'거래일까지 보유'+(plan.winnersUntil?', 그때 이익이면 최대 '+plan.winnersUntil+'거래일':''));
      if(touch) chanceNotes(panel,touch);
    }
    if(l.restricted) return;
    if('days' in l) drawDays({add,button},panel,l.days,my);
    if(!l.book) return add(panel,'p','실전 체결 기록을 읽지 못했습니다.','sym-warning');
    if(trips?.length) results(panel,tripStats(trips));
    tradeList(panel,'아직 실전 체결이 없습니다.');
    if(fills.length) add(panel,'small','손익은 기록된 수수료와 세금을 뺀 금액입니다.');
    if(l.book.unread.length) add(panel,'p','읽지 못한 날의 기록이 있습니다: '+l.book.unread.join(', '),'sym-warning');
    const orders=l.book.orders.toReversed();
    if(!orders.length) return;
    const said={SENDING:'전송 확인 중',OPEN:'주문됨',PARTIAL:'일부 체결',FILLED:'체결',CANCELLED:'취소',REJECTED:'거부'};
    table(fold(panel,'주문 기록 '+orders.length+'건'),'주문 기록',['일시','구분','가격','수량','체결','상태'],orders.map(o=>
      [short(o.date)+' '+o.time,[(o.reason==='CORE'?'기본 보유 ':o.stage?o.stage+'차 ':'')+(directions[o.side]??missing),o.side],won(o.price),text(o.qty,'주'),text(o.filled,'주'),said[o.state]??missing]));
  }

  // ---- the page ----
  function draw() {
    curve?.disconnect();
    curve=null;
    account=null;
    const folds=new Set([...panel.querySelectorAll?.('details[open] > summary')??[]].map(el=>el.textContent));
    panel.replaceChildren();
    const last=body.daily.at(-1), {regular=null,change=null,basis=null}=body.last??{};
    quote.replaceChildren();
    add(quote,'strong',last?won(regular??last.close):'시세 '+missing);
    if(change!==null) add(quote,'b',signed(change),tone(change));
    if(last) add(quote,'small',short(last.date)+(regular?' 정규장 종가':' 마지막 가격(시간외 포함)')+
      (basis==='regular'?' · 전날 정규장 종가 대비':basis?' · 앞 일봉 대비':'')+(regular && regular!==last.close?' · 시간외 포함 '+won(last.close):'')+' · '+(kst(body.asOf)?.slice(0,10)===last.date?kst(body.asOf).slice(11):stamp(body.asOf))+' 저장');
    ({price:pricePanel,paper:paperPanel,live:livePanel})[mode]();
    for(const el of panel.querySelectorAll?.('details')??[]) if(folds.has(el.querySelector('summary').textContent)) el.open=true;
  }
  const told={'daily/EMPTY':'저장된 일봉이 없습니다.','daily/UNREADABLE':'일봉을 읽지 못했습니다.','daily/SPLIT':'주식 분할이나 증자로 가격 기준이 바뀌어 그 뒤의 일봉만 표시합니다.',
    'minutes/EMPTY':'저장된 분봉이 없어 1분 차트를 볼 수 없습니다.'};
  function accept(data) {
    if(data.ticker!==ticker) throw Error('mismatch');
    body={...data,asOf:data.daily?.asOf??null,daily:(data.daily?.rows??[]).map(bar)};
    notice.textContent=data.missing.map(m=>told[m.part+'/'+m.reason]).filter(Boolean).join(' ');
    chart.update({name:data.name,daily:body.daily,minutesFrom:data.minutesFrom});
    draw();
  }
  let last;
  async function load() {
    try {
      const data=await read('symbol-chart?'+new URLSearchParams({ticker}),signal), text=JSON.stringify(data);
      if(signal.aborted || text===last) return;
      last=text;
      answers.set(ticker,data);
      accept(data);
    } catch(error) {
      if(signal.aborted) return;
      notice.textContent=error.message==='auth'?'접근 권한과 로그인을 확인하십시오.':body?'최근 조회에 실패했습니다. 이전에 확인한 자료를 유지합니다.':'자료를 읽지 못했습니다. 저장 자료와 연결 상태를 확인하십시오.';
      last=null;
    }
  }
  // Switching the filter draws at once from the last answer and then checks it.
  if(answers.has(ticker)) { last=JSON.stringify(answers.get(ticker)); accept(answers.get(ticker)); } else notice.textContent='저장 자료를 읽고 있습니다.';
  const ready=load();
  const also=(path,keep)=>read(path+new URLSearchParams({ticker}),signal).then(data=>{ if(data.ticker!==ticker) throw Error('mismatch'); keep(data); })
    .catch(()=>keep(null)).then(()=>ready).then(()=>{ if(!signal.aborted && body) draw(); });
  if(mode==='price') {
    also('symbol-days?limit=250&',data=>{ summary=data; });
    also('snapshot?view=market-intelligence&',data=>{ extra=data; });
  }
  const timer=setInterval(()=>{ if(!globalThis.document?.hidden) load(); },60000);
  return {disconnect(){ stop.abort(); clearInterval(timer); chart.disconnect(); curve?.disconnect(); }};
}
