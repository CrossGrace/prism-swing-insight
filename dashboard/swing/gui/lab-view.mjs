// The policies that run side by side on paper. Read only: this page never chooses or starts one.
import {heldText,keptText,waitText} from './model.mjs';

const unknown='미확인', ENOUGH=30;
const pct=n=>Number.isFinite(n)?n.toFixed(2)+'%':unknown, signed=n=>(n>0?'+':'')+pct(n);
const count=n=>Number.isFinite(n)?n.toLocaleString('ko-KR')+'건':unknown;
const short=day=>day?day.slice(2).replaceAll('-','.'):unknown;
const tone=n=>n>0?'is-up':n<0?'is-down':'';
const blocked={NO_RANGE:'최근 변동폭을 계산할 자료가 모자라 첫 매수 가격을 정하지 못했습니다',NO_MEAN:'200일 평균을 확인하지 못해 새로 사지 않습니다',
  BELOW_MEAN:'전날 종가가 200일 평균 아래라 새로 사지 않습니다',NO_BUY_DATE:'매수 금지일이라 새로 사지 않습니다',
  NO_PLAN:'아침 계획이 없어 사지 않습니다',AI_WAIT:'AI가 새 매수를 막았습니다'};

// What a policy does, never which one trades. Every approval changes that, and the first page shows it.
const names={R5:'AI 간격',R5F:'계산식 간격','R5F-MA200':'계산식 간격 · 200일 평균 위에서만','R5F-5':'계산식 간격 · 다섯 번만',
  R6F:'R6 · 계산식 간격',R6A:'R6 · AI 간격',
  R7F:'R7 · 계산식 간격','R7F-MA200':'R7 · 계산식 간격 · 200일 평균 위에서만',R7A:'R7 · AI 간격',
  R10F:'R10에 가까운 모의 · 손절 없이 나눠 사고팔기',H1K20:'R10F와 같고, 20%는 늘 들고 나머지로 나눠 사고팔기',
  R8F:'R8 · 손절 없이 나눠 사고팔기','R8F-LS':'R8 · 손절 없이 나눠 사고팔기','R8F-3X':'R8 길게 · 손절 없이 크게 오를 때까지'};
// A registered note never changes. These opened with who traded and what was undecided on 25 December.
const DATED=/^(?:지금 실전에 쓰는 정책입니다|(?:R6|강화한 분할매수) 후보이며 아직 정하지 않았습니다)\. /;

export const title=id=>names[id]?names[id]+' ('+id+')':id;

const nth=n=>({10:'열째',40:'마흔째'})[n]??n+'번째';
// What the note of a policy means by "이긴 거래는 마흔째 거래일까지". An AI plan can also set the first day.
export const winnersLine=({from,until})=>'‘이긴 거래는 '+nth(until)+' 거래일까지’는 '+(from?nth(from)+' 거래일':'보유 기간의 마지막 날')+
  '부터 날마다 마감 직전에 보아, 지금 팔면 비용을 빼고도 이익일 때는 들고 가고 아니면 모두 팔며, '+nth(until)+' 거래일에는 이익이어도 모두 판다는 뜻입니다.';

export function planLine(next,today) {
  if(next?.reason==='MORNING') return '오늘 매수 간격 · 거래일 아침에 AI가 정합니다.';
  if(!Number.isFinite(next?.first)) return '다음 매수 간격 · '+(blocked[next?.reason]??unknown)+'.';
  const day=next.date===today?'오늘':short(next.date);
  return day+' 매수 간격 · 전날 기준가에서 첫 매수 -'+pct(next.first)+', 마지막 매수 -'+pct(next.last)+
    (next.allow?'':' · '+(blocked[next.reason]??unknown));
}

// A policy without a stop (swing-policy-v4 and v5). With shares its places are fixed, so prices are shown instead of distances.
const won=n=>Number.isFinite(n)?n.toLocaleString('ko-KR')+'원':unknown;
export function holdPlanLines(next,today) {
  if(!next?.steps) return [Number.isFinite(next?.first)?(next.date===today?'오늘':short(next.date))+' 첫 매수 자리 · 전날 종가에서 -'+pct(next.first)+
    (next.allow?'':' · '+(blocked[next.reason]??unknown)):'다음 매수 자리 · '+(blocked[next?.reason]??unknown)+'.'];
  const day=next.date===today?'오늘':short(next.date), left=next.steps.findIndex(step=>!step.done), step=next.steps[left], {sell}=next;
  if(next.exit) return [day+' 시가에 모두 팝니다. 가장 높은 종가에서 정한 만큼 내렸습니다.'];
  return [(!step?'정한 자리를 모두 샀습니다':'다음 매수 자리 · '+(left+1)+'번째 '+(step.price===null?'처음 산 뒤 '+step.at+'번째 거래일 시가':won(step.price))+
      (next.allow?'':' · '+(blocked[next.reason]??unknown)))+
    ' · '+(sell?'다음 매도 가격 '+won(sell.price)+'(평균 단가 +'+sell.gain+'%, '+(sell.part===1?'모두':'남은 주식의 1/'+sell.part)+')':'정해 둔 매도 가격 없음'),
    ...(next.steps.some((step,i)=>i && step.price!==null)?['정한 자리 · '+next.steps.map((step,i)=>(i+1)+'번째 '+won(step.price)+(step.done?' 샀음':'')).join(', ')]:[])];
}

export function gapLine(gap) {
  if(!gap?.through) return '아직 비교할 날이 없습니다. '+(gap?.from?short(gap.from)+'부터 셉니다.':'등록한 다음 거래일부터 셉니다.');
  const {ai,fixed}=gap, known=[ai.count,fixed.count].every(Number.isFinite);
  return 'AI 간격과 고정 간격의 차이 '+(Number.isFinite(ai.net-fixed.net)?signed(ai.net-fixed.net)+'p':unknown)+' · '+
    (!known?'거래 수를 확인하지 못했습니다.':Math.min(ai.count,fixed.count)<ENOUGH?'거래가 '+ENOUGH+'건이 안 되어 아직 판단할 수 없습니다.':
      '거래가 '+ENOUGH+'건을 넘었습니다. 수익률 차이만으로 정하지 말고 손익비와 낙폭을 함께 보십시오.');
}

// Two short sentences for a reader who sees nothing else. A look back is only ever called 참고.
export function headline({policies,compared,gap}) {
  const fixed=policies.find(p=>p.id==='R5F'), past=fixed?.lookback, live=policies.some(p=>p.reference);
  const before=past?' 지난 '+past.days+'거래일을 되돌려 계산한 R5F는 '+signed(past.net)+'이며 참고 값입니다.':'';
  if(!compared) return live?'계산한 간격(R5F)을 등록하면 AI가 정한 간격(R5)과 비교합니다.':'이 종목은 AI가 간격을 정하지 않아 비교할 R5가 없습니다.'+
    (fixed?.forward?' 변동폭으로 계산한 간격(R5F)은 등록 뒤 '+fixed.forward.days+'거래일 동안 '+signed(fixed.forward.net)+'입니다.':before);
  if(!gap?.through) return 'AI가 정한 간격(R5)과 변동폭으로 계산한 간격(R5F) 중 어느 쪽이 더 버는지 '+
    (gap?.from?short(gap.from):'등록한 다음 거래일')+'부터 잽니다.'+before;
  const {ai,fixed:{net,count:trades}}=gap;
  return gap.days+'거래일 동안 AI가 정한 간격(R5)은 '+signed(ai.net)+', 변동폭으로 계산한 간격(R5F)은 '+signed(net)+'입니다. '+
    (![ai.count,trades].every(Number.isFinite)?'끝난 거래 수를 확인하지 못해 아직 판단할 수 없습니다.':
      ai.count+trades===0?'두 쪽 모두 끝난 거래가 없어 어느 쪽이 나은지 아직 알 수 없습니다.':
      '끝난 거래가 R5 '+count(ai.count)+', R5F '+count(trades)+(Math.min(ai.count,trades)<ENOUGH?'뿐이라 어느 쪽이 나은지 아직 알 수 없습니다.':'입니다.'));
}

// The live policy next to the formula, over the same days. This is what the whole section is for.
function versus(add,box,data) {
  if(!data.compared) return;
  add(box,'h3','AI 간격과 고정 간격 비교');
  add(box,'p','AI가 아침마다 정한 간격으로 산 결과(R5)와, 최근 변동폭에 정해진 배수를 곱한 간격으로 산 결과(R5F)를 같은 날끼리 비교합니다.');
  const {gap}=data, plans=data.compared.map(id=>data.policies.find(p=>p.id===id).next);
  const depth=next=>Number.isFinite(next?.first)?'-'+pct(next.first)+' ~ -'+pct(next.last):next?.reason==='MORNING'?'아침에 정함':unknown;
  grid(add,box,['정책','수익률','끝난 거래','매수 간격','비교한 날'],[['R5 · AI가 정함',gap?.ai],['R5F · 고정 배수',gap?.fixed]].map(([name,r],i)=>[name,'',
    gap?.through?[signed(r.net),tone(r.net)]:['아직 없음'],[gap?.through?r.count===0?'거래 없음':count(r.count):'아직 없음'],[depth(plans[i])],
    [gap?.through?gap.days+'일 · '+short(gap.from)+' ~ '+short(gap.through):'아직 없음']]));
  add(box,'p',gapLine(gap),'research-now');
  add(box,'small','R5는 비중과 손절 폭도 AI가 정합니다. 그래서 차이가 모두 간격에서 나온 것은 아닙니다.');
}

function grid(add,box,heads,rows) {
  const table=add(box,'table',null,'result-table'), head=add(add(table,'thead'),'tr');
  for(const name of heads) add(head,'th',name).setAttribute('scope','col');
  const body=add(table,'tbody');
  for(const [name,tag,...cells] of rows) {
    const line=add(body,'tr'), side=add(line,'th',name);
    side.setAttribute('scope','row');
    if(tag) add(side,'small',tag);
    cells.forEach(([text,cls],i)=>{
      const lines=Array.isArray(text), cell=add(line,'td',lines?null:text,cls);
      cell.setAttribute('data-label',heads[i+1]);
      if(lines) for(const part of text) add(cell,'div',part);
    });
  }
}

// The return, the trades and the deepest fall, in the order of RESULT. Trades on a side without an average are unknown, not absent.
const RESULT=['승률 · 건수','평균 이익','평균 손실','손익비','최대 낙폭'];
function result(r,hold) {
  const none=(n,text,...sides)=>n===null && Number.isFinite(r.count) && sides.some(side=>[0,undefined].includes(r[side]))?'없음':text(n);
  return [[signed(r.net),tone(r.net)],[r.count===0?(hold?'끝난 거래 없음':'거래 없음'):(Number.isFinite(r.winRate)?r.winRate.toFixed(1)+'%':unknown)+' · '+count(r.count)+(hold?' (끝난 거래만)':'')],
    [none(r.avgWin,pct,'wins')],[none(r.avgLoss,pct,'losses')],[none(r.payoff,n=>Number.isFinite(n)?n.toFixed(2):unknown,'wins','losses')],[pct(r.drawdown)]];
}

function results(add,box,rows,hold) {
  grid(add,box,['기간','수익률',...RESULT,'지금','계산한 날'],rows.map(([name,tag,r])=>[name,tag,...result(r,hold),
    [r.stopped?'누적 -10%로 멈춤':r.open?'보유 중':r.kept?.state==='bought'?'늘 드는 몫만 보유':'보유 없음'],[r.days+'일 · '+short(r.from)+' ~ '+short(r.to)+(r.idle?' · 계획이나 자료가 없어 쉰 날 '+r.idle+'일':'')]]));
  if(hold) for(const [name,,r] of rows) {
    add(box,'p',name+' · '+heldText(r.held),'research-now');
    if(r.kept) add(box,'p',name+' · '+keptText(hold.keep,r.kept),'research-now');
  }
}

// 받침 decides between 이 and 가. A name that does not end in Hangul gets both.
const subject=name=>{ const c=name.charCodeAt(name.length-1)-0xac00; return name+(c>=0 && c<11172?c%28?'이':'가':'이(가)'); };

// The same formula on every stock, each with its own equal share of the money.
function shares(add,box,data) {
  if(!data) return;
  const {tickers,rows}=data, n=tickers.length, many=({2:'두',3:'세'}[n]??n+'개')+' 종목', done=rows.filter(r=>r.days), wait=rows.filter(r=>!r.days);
  add(box,'h3',many+'에 1/'+n+'씩 나누면');
  add(box,'p',subject(tickers.map(row=>row.name).join(', '))+' 각자 돈의 1/'+n+'만 쓴다고 보고 더한 모의 성적입니다. 실전의 종목과 비중은 현황에 있습니다.');
  if(!done.length) return add(box,'p','등록한 다음 거래일부터 셉니다. 첫 결과는 그날 저녁 계산 뒤에 나옵니다.');
  const now=r=>[r.held===null?'보유 '+unknown:r.held?many+' 가운데 '+r.held+'개 보유 중':'보유 없음',
    ...(r.stopped===null?['멈춤 '+unknown]:r.stopped?[r.stopped+'개 종목은 누적 -10%로 멈춤']:[])];
  grid(add,box,['정책','등록 뒤',...RESULT,'종목별','지금'],done.map(r=>[title(r.id),r.days+'일 · '+short(r.from)+' ~ '+short(r.through),...result(r),
    [r.each.map(row=>row.name+' '+signed(row.net))],[now(r)]]));
  if(wait.length) add(box,'p','아직 첫 결과가 없는 정책 · '+wait.map(r=>title(r.id)).join(', '));
  if(!done.some(r=>r.count>=ENOUGH)) add(box,'p','거래가 '+ENOUGH+'건이 쌓이기 전에는 판단하지 않습니다.','research-now');
}

// The line of a closed card.
const brief=({reference,forward,lookback})=>(reference?'첫 실전일부터 ':'등록 뒤 ')+
  (forward?signed(forward.net)+' · '+(forward.count===0?'거래 없음':count(forward.count)):reference?unknown:'계산 전')+
  (lookback?' · 참고 '+(lookback.count===0?'거래 없음':signed(lookback.net)):'');
const holdBrief=({forward,lookback})=>[['등록 뒤',forward],['참고',lookback]].map(([name,r])=>name+' '+(r?signed(r.net)+(r.held?' (들고 있는 거래 '+signed(r.held.net)+')':''):'계산 전')).join(' · ');

export function drawLab({add},box,data) {
  if(data.state==='missing') return add(box,'p','아직 등록한 정책이 없습니다. 등록하면 다음 계산 뒤에 표시합니다.');
  add(box,'p',headline(data),'research-now');
  add(box,'p','여러 정책을 같은 시세로 매일 장 마감 뒤 계산하는 모의투자입니다. 주문을 내지 않습니다.');
  add(box,'p','‘등록 뒤’만 근거로 씁니다. ‘되돌려 본 기간’은 이미 지난 시세로 계산한 참고 값입니다.');
  const {checked}=data;
  if(!checked) add(box,'p','등록만 했고 아직 계산하지 않았습니다.','mi-warning');
  else if(checked.reason) add(box,'p','마지막 계산에 실패했습니다. 아래는 그 전 결과입니다.','mi-warning');
  else if(checked.waiting) add(box,'p',short(checked.waiting)+' 분봉이 아직 모자라 그 전날까지만 계산했습니다.','mi-warning');
  versus(add,box,data);
  shares(add,box,data.thirds);
  for(const policy of data.policies) {
    const card=add(box,'details'), top=add(card,'summary');
    card.className='lab-policy';
    // The two sides of the comparison stay open. The others open on a tap, so the page stays short on a phone.
    card.open=['R5','R5F'].includes(policy.id);
    add(top,'b',title(policy.id));
    add(top,'small',policy.hold?holdBrief(policy):brief(policy));
    add(card,'p',policy.note.replace(DATED,''));
    if(policy.winners) add(card,'p',winnersLine(policy.winners));
    if(policy.hold) {
      add(card,'p','손절이 없어 손실 중인 거래는 팔지 않고 남습니다. 승률은 끝난 거래만 센 값이므로 들고 있는 거래를 꼭 함께 보십시오.'+
        (policy.hold.keep?' 늘 드는 몫은 수익률과 낙폭에만 들어가고 승률에는 들어가지 않습니다.':''));
      if(policy.hold.keep && !policy.lookback && !policy.forward) add(card,'p',keptText(policy.hold.keep,null));
      if(policy.hold.wait) add(card,'p',waitText(policy.hold.wait));
      if(!data.left) for(const text of holdPlanLines(policy.next,data.today)) add(card,'p',text);
    } else if(!data.left) add(card,'p',planLine(policy.next,data.today));
    const rows=[['되돌려 본 기간','참고',policy.lookback],[policy.reference?'첫 실전일부터':'등록 뒤','근거',policy.forward]].filter(row=>row[2]);
    if(rows.length) results(add,card,rows,policy.hold);
    if(!policy.forward) add(card,'p',policy.reference?'모의 장부를 확인하지 못했습니다.':'등록 뒤 · 아직 계산한 거래일이 없습니다.');
    if(policy.revised) add(card,'small','자료나 계산이 바로잡혀 다시 계산한 날 '+policy.revised+'일. 처음 결과도 남아 있습니다.');
  }
  add(box,'small','수수료·세금과 밀리는 값을 뺀 결과입니다. 최대 낙폭은 하루 끝 평가액으로 잽니다.'+
    (checked?' 마지막 계산 '+new Date(checked.at).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}):''));
}

export function renderLab(ui,{ticker,name}) {
  const box=ui.panel('Policy Lab · 나란히 돌리는 정책 · '+name), stop=new AbortController();
  const wait=ui.add(box,'p','읽고 있습니다.');
  fetch('/api/gui/v1/policy-lab?'+new URLSearchParams({ticker}),
    {method:'GET',signal:stop.signal,credentials:'same-origin',redirect:'error',cache:'no-store'}).then(async response=>{
    if(!response.ok) throw Error('not-ready');
    const data=await response.json();
    if(data.ticker!==ticker) throw Error('mismatch');
    if(stop.signal.aborted) return;
    wait.remove();
    drawLab(ui,box,data);
  }).catch(()=>{
    if(stop.signal.aborted) return;
    wait.className='mi-warning';
    wait.textContent='자료를 읽지 못했습니다. 잠시 후 다시 여십시오.';
  });
  return {cancel() { stop.abort(); }};
}
