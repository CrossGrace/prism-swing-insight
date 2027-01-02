export function monthsBefore(date, n) {
  if (!date) return null;
  const d = new Date(date);
  d.setUTCMonth(d.getUTCMonth()-n);
  return d.toISOString().slice(0,10);
}

export function weekStart(date) {
  const day = new Date(date);
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
  return day.toISOString().slice(0, 10);
}

export function candles(series) {
  const result = [];
  let previous = '';
  for (const [date, bars] of series) {
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || new Date(date).toJSON()?.slice(0, 10) !== date) return [];
    const week = weekStart(date);
    for (const [time, open, high, low, close] of bars) {
      const key = date + time;
      if (!/^(?:[01]\d|2[0-3])[0-5]\d00$/.test(time) || key <= previous
          || ![open, high, low, close].every(Number.isFinite) || low <= 0
          || low > Math.min(open, close) || high < Math.max(open, close)) return [];
      previous = key;
      result.push({key, date, week, open, high, low, close});
    }
  }
  return result;
}

export function groupBars(minutes, frame) {
  if (frame === 'key') return minutes;
  const groups = [];
  for (const bar of minutes) {
    const last = groups.at(-1);
    if (last?.[frame] !== bar[frame]) groups.push({...bar});
    else {
      last.high = Math.max(last.high, bar.high);
      last.low = Math.min(last.low, bar.low);
      last.close = bar.close;
      if ('volume' in last) last.volume += bar.volume;
    }
  }
  return groups;
}

const num = (v,unit='',signed=false) => Number.isFinite(v)
  ? (signed && v>0 ? '+' : '') + v.toLocaleString('ko-KR',{maximumFractionDigits:2}) + unit : '—';

// Old addresses keep working. A saved bookmark or a link in an old message opens the page that replaced it.
export function movedTo(hash) {
  const [,page,code]=hash.match(/^#\/([a-z-]+)(?:\/([0-9]{6}))?$/)??[];
  if(page==='live-policy') return '#/live-status';
  if(page==='live-status' && code) return '#/symbol/'+code+'/live';
  if(page==='paper-policy') return code==='010120'?'#/research/'+code:'#/symbol/'+(code??'010060')+'/paper';
  if(page==='market-intelligence' && code) return '#/market-intelligence';
  return null;
}

export function selectionLoader(render, fail, request = fetch) {
  let current;
  const load = async params => {
    current?.abort();
    const controller = current = new AbortController();
    try {
      const response = await request('/api/gui/v1/snapshot?' + new URLSearchParams(params),
        {method: 'GET', signal: controller.signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store'});
      if ([401, 403].includes(response.status) || response.headers.get('content-type')?.includes('text/html'))
        throw Error('auth');
      if (!response.ok) throw Error('not-ready');
      const data = await response.json();
      if (data.ticker !== params.ticker || data.view !== params.view || params.run && data.selected !== params.run)
        throw Error('mismatch');
      if (controller === current) render(data);
    } catch (error) {
      if (controller === current) fail(error.message);
    }
  };
  load.cancel = () => { current?.abort(); current=undefined; };
  return load;
}

// A display record only. Orders, exits and planned quantities are never fills.
export function fillTotals(fills) {
  if (!Array.isArray(fills)) return null;
  const totals = {buy:{shares:0,amount:0},sell:{shares:0,amount:0}};
  for (const f of fills) {
    if (!Object.hasOwn(totals,f.side) || !Number.isSafeInteger(f.shares) || f.shares<=0 ||
        !Number.isFinite(f.price) || f.price<=0) return null;
    totals[f.side].shares += f.shares;
    totals[f.side].amount += Number.isFinite(f.amount) ? f.amount : f.price*f.shares;
  }
  return totals;
}

export const ruleLabel=name=>name+' | 규칙 기반';

export const R5_MODELS='아침 AI 3개 의견 평균';

export function policyModelLabel(policy, label, fallback) {
  if(policy==='r5') return 'R5 | '+R5_MODELS;     // three fixed sessions, not the per-symbol choice below
  const name={r4:'R4',r3:'R3',s1:'S1',trial:'Point B + Agentic'}[policy];
  const model=label?.replace(/ · ([a-z])/, (_,initial)=>' '+initial.toUpperCase()) ?? '모델 미확인';
  return name ? name+' | '+model : fallback ?? model;
}

// Prefer the matching policy and model without relabeling an older replay or replacing its inputs.
export function preferredPaperRuns(rows,{forward,decisionModel:setting}) {
  if(!forward)return rows;
  const name=setting?.models?.find(m=>m.id===setting.model)?.name;
  const exact=name&&policyModelLabel(forward.policy,name+' · '+setting.effort);
  function score(row) {
    if(row.policy!==forward.policy)return 10;
    const label=row.name?.replace(' · 비용 상승','');
    return (row.id.startsWith('stress-')?3:0)+
      (exact&&label===exact?0:name&&label?.includes('| '+name+' ')?1:2);
  }
  return [...rows].sort((a,b)=>score(a)-score(b));
}

export function paperRuns(data) {
  const {study,pattern,prices=[]} = data.oci ?? {};
  if (!study) {
    const minutes=candles(data.series ?? []);
    const daily=groupBars(minutes,'date');
    const curve=data.capital>0 ? (data.daily ?? []).map(({date,equity})=>({
      date,net:Number.isFinite(equity) ? (equity/data.capital-1)*100 : null,
    })) : [];
    return data.runs.map(run=>run.id!==data.selected ? run : {...run, prices:daily, minutes, fills:data.fills, exits:data.exits, curve,
      source:'저장 원장 · 누적 그래프는 일별 평가액, 목록 수익률은 저장된 요약 기준입니다.'});
  }
  const runs=[];
  for (const [id,name] of [['base',ruleLabel('고정 Point B')],['trial',policyModelLabel('trial',study.modelLabel)]]) {
    const fills=study.days.flatMap(d=>d[id==='base'?'baseFills':'fills'].map(f=>({
      date:d.date,time:/^\d\d:\d\d$/.test(f.time) ? f.time.replace(':','')+'00' : null,
      side:f.side,price:f.price,shares:f.qty,reason:f.reason??null,
    })));
    runs.push({id,name,...study.scenarios.normal[id],prices,fills,
      curve:[{date:study.from,net:0},...study.days.map(d=>({date:d.date,net:d[id]}))],
      source:'저장된 모의 체결 · 기본 비용 반영'});
  }
  if (pattern?.r4?.mode==='PAPER_ONLY' && pattern.r4.decisionEligible===false)
    runs.unshift({...pattern.r4,id:'r4',name:policyModelLabel('r4',pattern.r4.modelLabel),prices,
      source:'평가금 복리 · 가격대별 호가를 적용한 과거 395,920개 조합 중 1위입니다. 9일에 걸쳐 누락된 71분은 제외했습니다.'});
  if (pattern?.r3?.mode==='PAPER_ONLY' && pattern.r3.decisionEligible===false)
    runs.push({...pattern.r3,id:'r3',name:policyModelLabel('r3',study.modelLabel),prices,
      source:'과거 모의 체결 · 장전 진입 배수와 매시간 유사 패턴을 적용한 독립 비교입니다.'});
  if (pattern) for (const [id,name] of Object.entries(patternNames)) {
    if (id==='base') continue;
    runs.push({id,name:ruleLabel(name),...pattern.scenarios.normal[id],prices,...pattern.ledgers?.[id],
      source:'저장된 청산 내역과 대조한 재생 결과 · 기본 비용 반영'});
  }
  return runs.map(run=>({...run,policy:run.id,start:study.from,end:study.to}));
}

export const patternNames={base:'고정 포인트 B',drop:'급락 폭',pattern:'유사 패턴',rebound:'반등 확인',flow:'거래량·약세 회피'};

// Point B starts flat and has one position at a time. Match the entire sequence
// before attaching results. Imported runs may have parallel positions or gaps.
export function journalGroups(run) {
  const {fills,settlements,exits}=run;
  if (!fills?.length) return [];
  const byDate=()=>Array.from(Map.groupBy(fills,f=>f.date).values(),rows=>({rows,dayOnly:true})).reverse();
  if (!Array.isArray(settlements)) {
    if (fills.some(f=>f.campaignId==null || f.campaignId==='')) return byDate();
    const closed=Map.groupBy(exits??[],e=>e.id);
    return Array.from(Map.groupBy(fills,f=>f.campaignId),([id,rows])=>{
      const matches=closed.get(id);
      const exit=matches?.length===1 ? matches[0] : null;
      const sells=rows.filter(f=>f.side==='sell');
      const totals=fillTotals(rows);
      const last=rows.at(-1);
      const settled=exit && last.side==='sell' && exit.exitDate===last.date && exit.exit===last.time &&
        totals && totals.buy.shares===exit.shares && totals.sell.shares===exit.shares;
      return {rows,closed:Boolean(settled),net:settled?exit.net:null,
        pnl:settled && sells.every(f=>Number.isFinite(f.realizedPnl))
          ? sells.reduce((v,f)=>v+f.realizedPnl,0) : null};
    }).reverse();
  }
  const groups=[];
  let held=0,closed=0;
  for (const f of fills) {
    if (!Number.isSafeInteger(f.shares) || f.shares<=0 || !['buy','sell'].includes(f.side)) return byDate();
    if (!held) groups.push({rows:[],balances:[]});
    const group=groups.at(-1);
    held+=f.side==='buy'?f.shares:-f.shares;
    if (held<0) return byDate();
    group.rows.push(f);
    group.balances.push(held);
    if (!held) {
      const trade=settlements[closed++];
      if (!trade || trade.opened!==group.rows[0].date || trade.closed!==f.date) return byDate();
      Object.assign(group,{closed:true,pnl:trade.pnl,net:trade.net});
    }
  }
  return closed===settlements.length ? groups.reverse() : byDate();
}

// Trades from the first buy until nothing is held, newest first. Fills are oldest first and `cost` is their fee and tax.
// null when the fills do not start from an empty account, so no trade gets a wrong result.
// The shares that H1 never sells are one trade of their own (`kept`), beside those of R10. Only a sale by hand can reach them, after the others.
export function roundTrips(fills) {
  if(!fills.some(f=>f.reason==='CORE')) return tripsOf(fills);
  const own=[], core=[];
  let held=0;
  for(const f of fills) {
    const n=f.reason==='CORE'?0:f.side==='buy'?f.qty:Math.min(held,f.qty), part=qty=>({...f,qty,cost:f.cost===null?null:f.cost*qty/f.qty});
    if(n) own.push(part(n));
    if(n<f.qty) core.push(part(f.qty-n));
    held+=f.side==='buy'?n:-n;
  }
  const first=trip=>trip.rows[0].date+(trip.rows[0].time??''), kept=tripsOf(core)?.map(trip=>({...trip,kept:true}));
  return kept?[...tripsOf(own),...kept].sort((a,b)=>first(b).localeCompare(first(a))):null;
}
function tripsOf(fills) {
  const trips=[];
  let held=0, average=0;
  for (const f of fills) {
    if (!held) trips.push({rows:[],balances:[],paid:0,received:0});
    const trip=trips.at(-1), amount=f.price*f.qty;
    if (f.side==='buy') average=(average*held+amount)/(held+f.qty);
    held+=f.side==='buy'?f.qty:-f.qty;
    if (held<0) return null;
    if (f.side==='buy') trip.paid+=amount+(f.cost??NaN); else trip.received+=amount-(f.cost??NaN);
    trip.rows.push(f);
    trip.balances.push(held);
    trip.average=held?average:null;
    const known=!held && Number.isFinite(trip.received-trip.paid);
    Object.assign(trip,{closed:!held,pnl:known?trip.received-trip.paid:null,net:known?100*(trip.received/trip.paid-1):null});
  }
  return trips.reverse();
}

// Without the shares that a policy buys once and never sells (`keep` of swing-policy-v5). They are no trade of its ladder.
export const ladderFills=fills=>fills.filter(f=>f.reason!=='KEEP');

export function tripStats(trips) {
  const nets=trips.filter(t=>t.closed).map(t=>t.net);
  if (!nets.every(Number.isFinite)) return null;
  const wins=nets.filter(n=>n>0), losses=nets.filter(n=>n<0), mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
  const avgWin=mean(wins), avgLoss=mean(losses);
  return {count:nets.length,wins:wins.length,losses:losses.length,winRate:nets.length?100*wins.length/nets.length:null,
    avgWin,avgLoss,payoff:avgWin && avgLoss?avgWin/-avgLoss:null};
}

// The trade a policy without a stop still holds. Null means none, and a number nobody knows says so.
export function heldText(held) {
  if(held===null) return '들고 있는 거래 없음';
  const known=(n,text)=>Number.isFinite(n)?text:'미확인';
  return '들고 있는 거래 · 평가 손익 '+known(held?.net,num(held?.net,'%',true))+' · '+known(held?.days,held?.days+'거래일째')+' · 산 비율 '+
    known(held?.weight,(held?.keep?'늘 드는 몫을 뺀 돈의 ':'계좌의 ')+held?.weight+'%('+held?.places+'번 중 '+held?.bought+'번)');
}

// The two rules that swing-policy-v5 adds. `kept` comes from the server, and null means that no day has been calculated.
export function keptText(keep,kept) {
  const lead='처음 돈의 '+keep+'%는 늘 들고 있습니다', known=(n,text)=>Number.isFinite(n)?text:'미확인';
  if(!kept) return lead+'. 첫 거래일에 사서 끝까지 팔지 않습니다.';
  if(kept.state==='small') return '처음 돈의 '+keep+'%를 늘 들고 있으려 했지만, 한 주 값이 그보다 비싸 사지 않았습니다.';
  if(kept.state==='waiting') return '처음 돈의 '+keep+'%를 늘 들고 있을 주식을 아직 사지 않았습니다. 새로 살 수 있는 날에 삽니다.';
  return lead+' · 산 가격 '+known(kept.price,money(kept.price))+' · 지금 손익 '+known(kept.net,num(kept.net,'%',true))+' · '+known(kept.days,kept.days+'거래일째');
}
export const waitText=wait=>'첫 자리에 주문을 낸 거래일이 '+(wait-1)+'일 지나도록 사지 못하면, 그다음 살 수 있는 날에는 마감 직전(보통 15:15부터)의 가격에 첫 몫을 삽니다.';

// One line across policy changes: each earlier paper book until the next policy started, then the representative book.
// Returns are chained, and money is on the scale of the first book. The books themselves stay as they are.
// An earlier book that still held shares at the change, or whose days are unknown, is not joined and `stopped` says why.
export function paperLine(paper) {
  const books=(paper?.items??[]).filter(row=>row.book), main=books.find(row=>row.policy===paper.policy);
  if(!main) return null;
  const parts=[main];
  let stopped=null;
  while(main.book.days?.length) {
    const from=parts[0].book.start;
    const earlier=books.filter(row=>row.book.start<from).sort((a,b)=>b.book.start.localeCompare(a.book.start))[0];
    if(!earlier) break;
    const last=earlier.book.days?.findLast(d=>d.date<from);
    if(last?.shares!==0) { stopped={policy:earlier.policy,date:last?.date??null,shares:last?.shares??null}; break; }
    parts.unshift(earlier);
  }
  const both=(a,b,calc)=>Number.isFinite(a) && Number.isFinite(b)?calc(a,b):null;
  const days=[], fills=[], runs=[];
  for(const [i,{policy,book}] of parts.entries()) {
    const until=parts[i+1]?.book.start, inside=row=>!until || row.date<until, before=days.at(-1);
    const own=(book.days??[]).filter(inside);
    // What one won of this book is worth on the line.
    const scale=before?both(before.equity,both(own[0].equity,own[0].net,(equity,net)=>equity/(1+net/100)),(a,b)=>a/b):1;
    const money=(a,b)=>a*b;
    days.push(...(before?own.map(d=>({...d,net:both(before.net,d.net,(a,b)=>((1+a/100)*(1+b/100)-1)*100),
      equity:both(d.equity,scale,money),cash:both(d.cash,scale,money),count:both(before.count,d.count,(a,b)=>a+b)})):own).map(d=>({...d,policy})));
    fills.push(...book.fills.filter(inside).toReversed().map(f=>({...f,policy})));
    runs.push({policy,book,from:book.start,to:until?own.at(-1).date:book.date});
  }
  const {date,net}=parts.length>1?days.at(-1):main.book;
  return {policies:parts.map(row=>row.policy),runs,days,fills,start:parts[0].book.start,date,net,stopped};
}
export const lineName=policies=>policies.map(policy=>policy.toUpperCase()).join(' → ');

// First to last served close, without costs. This is what doing nothing would have returned.
export function holdReturn(prices) {
  const first=prices?.[0]?.close, last=prices?.at(-1)?.close;
  return prices?.length>1 && first>0 && last>0 ? 100*(last/first-1) : null;
}

export function holdText(net,hold) {
  if(!Number.isFinite(net) || !Number.isFinite(hold)) return '같은 기간 보유 수익률을 확인할 수 없습니다.';
  const gap=net-hold;
  if(gap===0) return '같은 기간 보유 수익률 '+num(hold,'%',true)+'(비용 제외)와 같습니다.';
  return '같은 기간 보유만 했다면 '+num(hold,'%',true)+'(비용 제외)입니다. 이 결과가 '+num(Math.abs(gap),'%p')+
    (gap<0?' 낮습니다.':' 높습니다.');
}

// Every saved result was measured on the period that was also used to choose the policy.
export function policyNotice(policy,ticker) {
  const own={r4:'R4는 바로 이 OCI홀딩스 기간에서 395,920개 조합을 두 번 비교해 고른 정책입니다.',
    r3:'R3는 바로 이 OCI홀딩스 기간의 자료로 고른 정책입니다.'}[policy];
  const text=policy==='s1'?'S1은 바로 이 삼성전자 기간의 자료로 고른 정책입니다.':
    own && ticker!=='010060'?policy.toUpperCase()+'는 겹치는 기간의 OCI홀딩스 자료로 고른 정책이며, 이 종목에 맞춰 검증한 정책이 아닙니다.':
    own??'과거 자료를 보고 만든 규칙을 같은 과거에 다시 적용한 결과입니다.';
  return text+' 앞으로의 수익을 뜻하지 않습니다.';
}

const archivedPolicies=new Set(['r3','base','trial','drop','pattern','rebound','flow','daily']);
export const isArchived=policy=>archivedPolicies.has(policy);

const kstTime=ms=>{
  const s=new Date(ms+32400000).toISOString();
  return {day:s.slice(0,10),clock:s.slice(11,16)};
};
const unknown='확인 안 됨';
const money=n=>Number.isFinite(n)?Math.round(n).toLocaleString('ko-KR')+'원':unknown;
const change=n=>Number.isFinite(n)&&n>0?'+'+money(n):money(n);

export function ageText(ms) {
  if(!(ms>=0)) return '시각 '+unknown;
  const minutes=Math.floor(ms/60000), hours=Math.floor(minutes/60);
  if(minutes<1) return '방금';
  if(hours<1) return minutes+'분 전';
  if(hours<24) return hours+'시간'+(minutes%60?' '+minutes%60+'분':'')+' 전';
  return Math.floor(hours/24)+'일 전';
}
// "12/21 15:20 · 19시간 전". The date is dropped only when it is today's.
export function stampText(at,now) {
  const t=Date.parse(at);
  if(!Number.isFinite(t)) return '시각 '+unknown;
  const {day,clock}=kstTime(t);
  return (day===kstTime(now).day?'':day.slice(5).replace('-','/')+' ')+clock+' · '+ageText(Math.max(0,now-t));
}

export function closingCall(feed,now) {
  const s=feed?.session;
  if(!s||s.date!==kstTime(now).day)return false;
  const time=hm=>Date.parse(s.date+'T'+hm+':00+09:00');
  return now>=time(s.continuousEnd)&&now<time(s.close);
}

export function waitingForClose(feed,now) {
  const fresh=(stamp,max)=>Number.isFinite(Date.parse(stamp))&&now-Date.parse(stamp)>=-2000&&now-Date.parse(stamp)<=max;
  return closingCall(feed,now)&&feed.connected===true&&feed.depth===true&&feed.halted===false
    &&feed.vi!==true&&fresh(feed.at,15000)&&fresh(feed.bookAt,15000);
}

// tradeAt is the exchange trade time. A stamp in the closing auction proves that the feed reached the close.
// Without an auction trade, the last continuous minute counts only if the feed had no outage after it.
export function closingTrade(feed,now) {
  const session=feed?.session, at=Date.parse(feed?.tradeAt);
  if(feed?.state!=='ok'||!feed.price||!Number.isFinite(at)||session?.date!==kstTime(now).day)return null;
  const bound=hm=>Date.parse(session.date+'T'+hm+':00+09:00');
  const close=bound(session.close);
  const auction=bound(session.continuousEnd);
  const reached=at>=auction || at>=auction-60000 && feed.unbroken===true && feed.halted!==true && feed.vi!==true;
  return now>=close && reached && at<=now && at<close+60000 ? feed.tradeAt : null;
}

export const dayText=day=>day.slice(5).replace('-','/')+'('+'일월화수목금토'[new Date(day).getUTCDay()]+')';

// False on a weekend and on a day that the saved exchange calendar calls closed. Null when a weekday is not confirmed.
const calendarOf=(run,today)=>run?.calendar?.day===today?run.calendar:null;
export function tradingDay(run,today) {
  return [0,6].includes(new Date(today).getUTCDay())?false:calendarOf(run,today)?.trading??null;
}

// The running collector knows the hours of today best. Before it starts the saved exchange calendar tells them.
const earlier=(clock,minutes)=>new Date(Date.parse('1970-01-01T'+clock+'Z')-minutes*60000).toISOString().slice(11,16);
export function hoursOf(run,day) {
  const own=run?.feed?.session?.date===day?run.feed.session:calendarOf(run,day);
  const open=own?.open??'09:00', close=own?.close??'15:30';
  return {open,close,auction:own?.continuousEnd??earlier(close,10)};
}

function quoteView(feed,now,inSession,resting,opens) {
  const silent={unconfigured:'시세 수집기 기록이 이 서버에 연결되지 않았습니다.',missing:'시세 수집기 기록이 없습니다.',
    invalid:'시세 기록을 읽을 수 없습니다.'}[feed?.state];
  if(feed?.state!=='ok') return {value:unknown,note:silent??'시세 기록을 받지 못했습니다.',tone:'warn',current:false};
  const {price,receivedAt,tradeAt,connected}=feed;
  const lastAt=receivedAt??tradeAt;
  const last=price && lastAt?'마지막 값 '+money(price)+' · '+stampText(lastAt,now):'받은 가격이 없습니다.';
  const rate=Number.isFinite(feed.changePct)?' · 전날 종가 대비 '+num(feed.changePct,'%',true):'';
  if(closingTrade(feed,now))return {value:money(price),price,tone:'',current:false,
    note:'장 마감 · 마지막 체결 '+kstTime(Date.parse(tradeAt)).clock+rate};
  if(waitingForClose(feed,now))return {value:'마감 동시호가',tone:'',current:false,idle:true,
    note:'호가 수신 '+stampText(feed.bookAt,now)+' · '+(feed.vi==null?'VI 미확인 · ':'')+last};
  if(inSession&&closingCall(feed,now))return {value:'마감 시세 확인 필요',tone:'warn',current:false,
    note:(feed.halted?'거래 정지 중':feed.vi?'VI 발동 중':'호가 또는 연결 확인 필요')+' · '+last};
  // Trades start with the opening. Before it a live connection without a price is how every morning looks.
  const session=feed.session, lagging=now-Date.parse(feed.at)>15000;
  if(connected===true && !price && !lagging && session?.date===kstTime(now).day && kstTime(now).clock<session.open)
    return {value:'개장 전',tone:'',current:false,idle:true,note:'시세 연결 정상 · 가격은 '+session.open+'에 장이 열리면 나옵니다.'};
  // No collector runs on a closed day or before the morning start. The last trade is the price to know then.
  const early=connected===false && kstTime(Date.parse(feed.at)).day<kstTime(now).day && beforeStart('feed',now,opens);
  if((resting || early) && price && lastAt) return {value:money(price),price,tone:'',current:false,
    note:kstTime(Date.parse(lastAt)).day.slice(5).replace('-','/')+' '+kstTime(Date.parse(lastAt)).clock+' 거래'+rate+
      (resting?'':' · 새 시세는 '+startOf('feed',opens)+'부터 받습니다')};
  if(!inSession && price && receivedAt) return {value:money(price),price,tone:'',current:false,
    note:stampText(receivedAt,now)+rate+' · 장 시간이 아닙니다'+(connected===true?'':' · 시세 연결 '+(connected===false?'끊김':unknown))};
  if(connected===false) return {value:'연결 끊김',note:last,tone:'bad',current:false};
  if(connected!==true || !price || !receivedAt || !tradeAt) return {value:unknown,note:last,tone:'warn',current:false};
  const lag=now-Math.min(Date.parse(receivedAt),Date.parse(tradeAt));
  if(lag>60000 || lagging) return {value:'오래된 시세',note:last,tone:'warn',current:false};
  const stop=feed.halted===true?'거래 정지 중':feed.vi===true?'VI 발동 중':
    feed.vi!==false || feed.halted!==false?'거래 정지·VI 확인 안 됨':'';
  return {value:money(price),price,note:(stop?stop+' · ':'')+stampText(receivedAt,now)+rate,tone:stop?'warn':'',current:!stop};
}

// The AI plans at a fixed time. The other jobs start this many minutes before the opening, as START in tools/swing_session.py,
// so all of them come an hour later on the first trading day of a year. They run on trading days only, so the wording never promises a start.
const planAt='08:20', lead={feed:15,preflight:14,executor:9};
const startOf=(job,opens)=>earlier(opens,lead[job]);
function beforeStart(job,now,opens) {
  const {day,clock}=kstTime(now);
  return ![0,6].includes(new Date(day).getUTCDay()) && clock<earlier(opens,lead[job]-3);
}

// Which policy is approved and which ones have run with real money. Names only, so a page without amounts can say it, too.
// next: null when nothing is approved. An approval without a name is an old one, and the run that followed it names it. sure: every past day could be read, so a policy that is not in ran never ran. The whole answer is null when nobody can tell.
export function livePolicy(run) {
  const now=Date.parse(run?.now), c=run?.evidence?.consent, s=run?.status, name=(id,h1)=>livePolicies.includes(id)?wayName(id,run.ticker,h1):null;
  const real=s?.state==='ok' && !s.synthetic && (s.mode==='LIVE' || s.mode==='HALTED' && !s.practiceHalt && !s.halt?.reason?.startsWith('[연습]'))?name(s.policy,s.way==='H1K20'):null;
  const revoked=c?.state==='ok' && c.event==='INVALIDATED', next=revoked?null:(c?.state==='ok' && name(c.policy,c.core))||name(run?.next,run?.nextWay)||(s?.date===run?.today || c?.state==='ok' && Date.parse(c.at)<=Date.parse(s?.at)?real:null);
  if(!Number.isFinite(now) || !revoked && !next) return null;
  return {next,sure:Array.isArray(run.ran),ran:[...new Set([...(run.ran??[]).map(id=>name(id)),real])].filter(Boolean),startsToday:beforeStart('executor',now,hoursOf(run,run.today).open) && tradingDay(run,kstTime(now).day)};
}

export const modes={DRY_RUN:'연습',LIVE:'실전',HALTED:'정지'};
const noStatus={
  unconfigured:'실행기 기록이 이 서버에 연결되지 않았습니다.',
  missing:'실행기 기록이 없습니다. 실행기가 아직 돌지 않았거나 기록을 남기지 못했습니다.',
  invalid:'실행기 기록을 읽을 수 없습니다. 내용이 정해진 형식과 다릅니다.',
};
const orderStates={INTENT:'전송 결과 확인 중',CANCELLING:'취소 확인 중',OPEN:'체결 대기',SENT:'전송함',ACCEPTED:'접수됨',PENDING:'접수 대기',PARTIAL:'일부 체결',
  PARTIALLY_FILLED:'일부 체결',FILLED:'전부 체결',CANCELLED:'취소됨',REJECTED:'거부됨',UNKNOWN:'상태 '+unknown};

// The ways that may trade real money, and those that trade the plan of the morning session: MORNING in tools/swing_live_a1.py.
export const livePolicies=['r4','r5','r6','r7','a1','r10'], morningPolicies=livePolicies.slice(1);
// OCI trades R10 with a larger first buy: OWN in tools/swing_live_r10.py. Commands and records keep the name of the policy.
// `h1`: an approval of R10 with shares that are never sold is called H1K20.
export const wayName=(policy,ticker,h1=false)=>policy==='r10' && h1?'H1K20':policy==='r10' && ticker==='010060'?'R10O1':policy.toUpperCase();

// What the rules of R10 look at under H1: the record without the shares that are never sold and without their money. Any other record as it is.
export function tradedSide(s) {
  const {core:c,turn:t,position:p}=s??{};
  if(!c) return s;
  return {...s,capitalCap:c.rest,position:!p.held || !c.qty?p:t?{...p,qty:t.qty,avg:t.avg,day:t.entry===s.date?1:p.day}:{held:false}};
}
const coreWhen='첫 거래일, 장 시작 10분 뒤에 이 종목 몫의 20%만큼 삽니다';
// The line about the shares that H1 never sells. Null when neither the approval nor the record knows any.
function coreText(run,s) {
  const c=s?.core, h1=s?.way==='H1K20' || run?.nextWay==='H1K20' || run?.evidence?.consent?.core;
  if(c?.qty) return {value:c.qty.toLocaleString('ko-KR')+'주',note:'산 가격 '+money(c.price)+' · 프로그램이 팔지 않습니다.'};
  if(c && c.qty===null) return {value:unknown,note:'기본 보유 기록을 읽을 수 없습니다.',tone:'warn'};
  return !h1?null:{value:'아직 없음',note:c?.off?'오늘은 가격이 상한가에 가까워 사지 않습니다. 다음 거래일에 다시 합니다.':coreWhen+'. 그 뒤로는 프로그램이 팔지 않습니다.'};
}

// Everything the phone needs to answer: is real trading on, what is held, what could be lost,
// and is it current. An unknown, old or contradictory record never becomes 0 or a normal state.
// `total`: the result of all stocks that share the total loss limit, for the card of one of them.
export function liveView(run,now,total=null) {
  const s=run?.status?.state==='ok'?run.status:null;
  const today=kstTime(now).day;
  const hours=hoursOf(run,today), time=clock=>Date.parse(today+'T'+clock+':00+09:00');
  const open=time(hours.open), close=time(hours.close);
  const closed=tradingDay(run,today)===false;
  const inSession=!closed && now>=open && now<close;
  const at=s?Date.parse(s.at):null;
  const older=!!s && s.date!==today;
  // The executor writes throughout the session, so three quiet minutes mean it may have stopped.
  const silent=!!s && !older && now>=open && Math.min(now,close)-at>180000;
  const fresh=!!s && !older && !silent;
  const practice=s?.mode==='DRY_RUN' || (s?.mode==='HALTED' && s.armed===false && (s.practiceHalt || s.halt?.reason?.startsWith('[연습]')));
  // A halt withdraws the approval. The day's approval or funding record still tells that the money was real.
  const approved=!!s && (!!run.funding || kstTime(Date.parse(run.evidence?.consent?.dailyAt)||0).day===s.date);
  const kind=s?practice?'practice':s.mode==='LIVE' || s.armed===true || approved?'real':'unknown':'unknown';
  const quote=quoteView(run?.feed,now,inSession,closed,hours.open);
  const warnings=[], policy=older?run.next??s.policy:s?.policy;
  // The part of the account that the approval allows. One given after the close counts from the next session, not for the one shown.
  const consent=run?.evidence?.consent, part=consent?.state==='ok' && consent.policy===policy && (older || consent.event!=='STANDING')?consent.share:null;
  const h1=older && run.next?run.nextWay==='H1K20':s?.way==='H1K20';
  const mode={key:fresh?s.mode:'UNKNOWN',label:fresh?modes[s.mode]:unknown,kind,
    tag:{practice:'가짜 주문 · 실제 돈 아님',real:'실제 돈'+(livePolicies.includes(policy)?' · '+wayName(policy,run.ticker,h1)+(part?' '+part+'%':''):''),unknown:'실제 돈인지 '+unknown}[kind]};
  if(!s) {
    mode.text=(noStatus[run?.status?.state]??'실행기 기록을 받지 못했습니다.')+' 실전 매매가 켜져 있는지 이 화면으로는 알 수 없습니다.';
    mode.stamp='';
  } else {
    mode.stamp='마지막 기록 '+stampText(s.at,now)+(fresh?'':' · 아래 보유, 손익, 한도, 주문은 그때 값입니다');
    mode.text=fresh?{DRY_RUN:'주문을 흉내만 냅니다. 실제 주문은 나가지 않습니다.',LIVE:s.armed===true && run.preflight?.decision==='GO'?
      now<open?'주문 프로그램이 시작했습니다. 장이 열리면 계획대로 주문합니다.':'실제 돈으로 주문할 수 있는 상태입니다.':'실전 실행 기록이 있지만 주문할 수 있는 상태인지 확인하지 못했습니다.',
      HALTED:'새 주문을 멈췄습니다.'}[s.mode]:
      (older?'오늘 기록이 없습니다.':'실행기 기록이 멈췄습니다.')+' 마지막 기록은 '+modes[s.mode]+' 상태였고, 지금 상태는 '+unknown+'.';
    const rest=stampText(s.at,now).split(' · ')[0]+' 기록입니다.';
    // Without shares and without a passed preflight the executor ends by itself and leaves no record of the day.
    const stood=older && !s.halt && !closed && s.position?.held===false && s.lastReconcile?.ok===true &&
      run.preflight?.state==='ok' && run.preflight.decision==='NO_GO' && kstTime(Date.parse(run.preflight.at)).day===today;
    if(older && !s.halt && closed) {
      mode.key='CLOSED';
      mode.label='휴장';
      mode.text='오늘은 장이 열리지 않아 주문 프로그램도 쉽니다.';
      mode.stamp='아래 숫자는 '+rest;
    } else if(older && closed) {
      mode.key='HALTED';
      mode.label=modes.HALTED;
      mode.text='마지막 거래일에 멈춘 상태입니다. 오늘은 장이 열리지 않습니다.';
    } else if(stood && (plannedRest(run.preflight) || !beforeStart('executor',now,hours.open))) {
      mode.key='WAITING';
      mode.label=plannedRest(run.preflight)?'쉬는 날':'쉬는 중';
      mode.text=(plannedRest(run.preflight)?'오늘은 새로 사지 않기로 정한 날입니다.':'장전 점검을 통과하지 못해 오늘은 새로 사지 않습니다.')+
        ' 가진 주식이 없어 주문 프로그램도 쉽니다.';
      mode.stamp='아래 숫자는 '+rest;
    } else if(older && !s.halt && beforeStart('executor',now,hours.open)) {
      mode.key='WAITING';
      mode.label='시작 전';
      mode.text=(run.next?'승인된 방식은 '+wayName(run.next,run.ticker,h1)+(part?'(계좌의 '+part+'%)':'')+'입니다. ':'')+(tradingDay(run,today)?'오늘 ':'거래일에는 ')+startOf('executor',hours.open)+'에 주문 프로그램이 시작합니다.';
      mode.stamp='아래 숫자는 '+rest;
    }
  }
  if(fresh && s.mode==='LIVE' && now>=close) {
    if(run.endedAt) {
      mode.label='종료';
      mode.text='장 마감으로 실행기 종료 · '+kstTime(Date.parse(run.endedAt)).clock;
    } else mode.text='장 마감 · 실행기 종료 기록 미확인';
  }
  if(s?.synthetic) {
    mode.tag='합성 화면 시험 · 실제 거래 없음';
    if(fresh && s.mode==='LIVE' && now<close)mode.text='합성 자료로 실전 화면을 점검하고 있습니다.';
  }
  const resting=['CLOSED','WAITING'].includes(mode.key);
  const preflight=preflightView(run?.preflight,now,closed,(closed && calendarOf(run,today)?.nextOpen) || hours.open);
  const view={mode,fresh,closed,stale:!!s && !fresh && !resting,warnings,notes:[],plan:closed?null:planView(run,now),quote,preflight,tiles:[],limits:[],orders:null,halt:null,reconcile:null,
    next:nextStep(run,now,s),reach:[],todo:null};
  // A calm "closed" must not cover a trading day without any record.
  const missed=calendarOf(run,today)?.previous;
  if(resting && missed>s.date) warnings.push('직전 거래일 '+dayText(missed)+'의 실행 기록이 없습니다. 마지막 기록은 '+dayText(s.date)+'입니다.');
  if(s?.policy==='one-share-test') warnings.push('OCI 1주 시험입니다.');
  // After the close every order of the day has ended, so a leftover order asks for nothing any more.
  const stop=fresh?buyStop(now<close?s:{...s,buyBlocks:s.buyBlocks?.filter(k=>k!=='FOREIGN_ORDER')??null}):buyStop(null);
  const buying=fresh && s.mode==='LIVE' && now<close;
  if(run?.restricted) {
    if(buying) mode.text=stop.loss??stop.text??mode.text;
    warnings.push(...stop.tasks.map(([what])=>what));
    view.notes.push('이 연결에서는 보유 내역, 손익과 상세 사유를 표시하지 않습니다. PC의 로컬 화면에서 확인하십시오.');
    if(s?.mode==='HALTED') view.halt={reason:'새 주문을 멈췄습니다.',stamp:s.halt?.at?stampText(s.halt.at,now):unknown};
    return view;
  }
  if(!s) {
    view.tiles=['보유','잃을 수 있는 돈','오늘 손익','누적 손익'].map(label=>({label,value:unknown,note:'',tone:'warn'}));
    view.todo=todoView(run,view);
    return view;
  }

  // The executor also runs without an approval or a passed preflight, to manage held shares. Only what it does not know itself is odd.
  if(s.mode==='LIVE') {
    if(s.armed!==true && !withdrawn(run)) warnings.push('실전 상태인데 당일 승인이 확인되지 않습니다.');
    if(!older && run.preflight?.decision!=='GO' && !s.buyBlocks?.includes('PREFLIGHT')) warnings.push('실전 상태인데 사전점검이 통과로 확인되지 않습니다.');
  }
  if(s.mode!=='HALTED' && s.halt) warnings.push('정지 기록이 있는데 상태는 '+modes[s.mode]+'으로 적혀 있습니다.');
  if(![...livePolicies,'one-share-test'].includes(s.policy)) warnings.push('정책이 R4, R5, R6, R7, A1, R10 중 하나로 확인되지 않습니다.');
  const {position:p,pnl,limits}=s, a1=p.a1;       // a1: shares bought under A1 or R10, whichever way is approved now
  // No trade for ten minutes is how every closing auction looks, and there is none before the opening. The executor values no share then.
  const idle=p.held && fresh && quote.idle===true, later=v=>idle && v===null;
  if(idle) view.notes.push((inSession?'마감 동시호가에는 체결이 없어 '+hours.close:'장이 열리기 전이라 '+hours.open)+'까지 평가손익을 계산하지 않습니다.');
  else if(p.held && inSession && !quote.current && quote.tone) warnings.push('현재 시세를 확인할 수 없어 평가손익이 지금과 다를 수 있습니다.');

  if(s.lastReconcile.ok===false) warnings.push('마지막 잔고 대조가 맞지 않습니다. 보유 수량이 실제와 다를 수 있습니다.');

  const prefix=kind==='practice'?'연습 ':'';
  if(a1?.rebased) warnings.push('산 뒤에 증자나 분할이 있어 수량, 평균과 손익이 실제와 다를 수 있습니다. 프로그램은 이 주식을 더 사지도, 목표 가격에 팔지도 않습니다. '+
    '증권사 앱에서 확인하고 직접 정하십시오.');
  else if(p.held && !older && s.buyBlocks?.includes('REBASED'))
    warnings.push('증자나 분할이면 가진 주식의 수량, 평균과 손익이 실제와 다르게 보일 수 있습니다. 증권사 앱에서 확인하십시오.');
  if(s.unsold) warnings.push((kind==='practice'?'연습: ':'')+'팔기로 한 주식이 마감까지 다 팔리지 않았습니다. 다음 거래일에 이어서 팝니다.');
  const tile=(label,value,note='',tone='')=>view.tiles.push({label:prefix+label,value,note,tone});
  if(p.held===null) {
    tile('보유',unknown,'보유 기록을 읽을 수 없습니다.','warn');
    tile('잃을 수 있는 돈',unknown,'보유 수량을 몰라 계산할 수 없습니다.','warn');
  } else if(!p.held) {
    tile('보유','없음');
  } else {
    const cost=p.avg?p.qty*p.avg:null;
    tile('보유',p.qty.toLocaleString('ko-KR')+'주',['평균 '+money(p.avg),s.core?.qty?'기본 보유 포함':p.stage?(a1?Math.max(a1.policy==='r10'?7:6,p.stage):run.plan?.held?.sellAll?5:6)+'회 중 '+p.stage+'회 매수':'매수 회차 '+unknown,
      p.day===null?'':'보유 '+p.day+'일째'].filter(Boolean).join(' · '));
    const risk=p.stopPrice && p.avg?(p.stopPrice-p.avg)*p.qty:null;
    if(risk!==null) tile('손절 때 예상 손실',change(risk),'손절가 '+money(p.stopPrice)+' · 매수 금액 '+money(cost)+' · 비용 제외',risk<0?'loss':'');
    else if(a1) tile('잃을 수 있는 돈',cost===null?unknown:'최대 '+money(cost),'손절 없음. 산 금액 전체입니다.');
    else {
      const later=p.stage && p.stage<6 && (s.policy==='r4' || run.plan?.held?.stopFrom===6);
      tile('잃을 수 있는 돈',cost===null?unknown:'최대 '+money(cost),p.stopPrice?'손절가 '+money(p.stopPrice):
        later?'산 금액 전체입니다. 손절가는 6차 매수 뒤에 생깁니다.':'손절가 기록이 없어 산 금액 전체로 표시합니다.',later?'':'warn');
    }
  }
  const core=coreText(run,s), own=s.turn;
  if(core) tile('기본 보유',core.value,core.note,core.tone);
  if(s.core?.qty) tile('나눠 산 주식',own?own.qty===null?unknown:own.qty.toLocaleString('ko-KR')+'주':'없음',own?['평균 '+money(own.avg),p.stage?Math.max(7,p.stage)+'회 중 '+p.stage+'회 매수':'매수 회차 '+unknown,
    a1?.target?'다음에 팔 가격 '+money(a1.target):''].filter(Boolean).join(' · '):'첫 매수를 기다립니다.',own?.qty===null?'warn':'');
  const sign=n=>n===null?'warn':n<0?'loss':n>0?'gain':'';
  const lastDay=dayText(s.date).slice(0,5);
  tile(resting?lastDay+' 손익':'오늘 손익',later(pnl.day)?'계산 전':change(pnl.day),'',later(pnl.day)?'':sign(pnl.day));
  // Without open shares the realized part is the whole, so it is not written twice.
  tile('누적 손익',later(pnl.total)?'계산 전':change(pnl.total),p.held===false && pnl.unrealized===0 && pnl.realized===pnl.total?'':
    '실현 '+change(pnl.realized)+(later(pnl.unrealized)?'':' · 평가 '+change(pnl.unrealized)),later(pnl.total)?'':sign(pnl.total));

  for(const [key,label,result] of [['day','하루 손실 한도','여기에 닿으면 그날은 새로 사지 않습니다.'],['total','누적 손실 한도',a1?.keeps?'여기에 닿으면 새로 사는 것만 멈추고, 가진 주식은 팔지 않습니다.':
      ['a1','r10'].includes(s.policy) && !p.held?'여기에 닿으면 새로 사지 않습니다.':'여기에 닿으면 가진 주식을 모두 파는 주문을 내고 멈춥니다.']]) {
    // The cumulative limit is based on the first approved capital, not today's cap.
    const saved=limits[key+'Loss'];
    if(key==='total' && total) {
      view.limits.push(sharedLimit(total,prefix+label));
      continue;
    }
    const limit=saved>0 && (key==='total' || s.capitalCap && Math.abs(saved-s.capitalCap*.05)<1)?saved:null;
    const used=pnl[key]===null?null:Math.max(0,-pnl[key]);
    const left=limit===null || used===null?null:Math.max(0,limit-used);
    const ratio=left===null?null:Math.min(1,used/limit);
    if(limit!==null && later(pnl[key])) {
      view.limits.push({label:prefix+label,ratio,tone:'wait',value:'계산 전',text:'한도 '+money(limit)+' ·',result});
      continue;
    }
    view.limits.push({label:prefix+label,left:money(left),ratio,tone:ratio===null?'warn':ratio>=1?'bad':ratio>=.7?'warn':'',
      // With nothing lost the limit and the rest are the same number, so it stands there once.
      value:left===null?'남은 금액 '+unknown:used===0?money(limit):money(left)+' 남음',
      text:left===null?(limit===null?'한도 '+unknown:'한도 '+money(limit)+' · 손익 '+unknown):
        used===0?(resting && key==='day'?lastDay+'에 잃은 돈이 없습니다.':'아직 잃은 돈이 없습니다.'):'한도 '+money(limit)+(resting && key==='day'?' · '+lastDay+' 기준':'')+' ·',result});
  }
  if(buying) {
    const rest=p.held && s.lastReconcile.ok===true && !stop.calm?' 가진 주식은 계속 관리합니다.':'';
    if(/total/i.test(limits.hit)) mode.text='더는 새로 사지 않습니다.'+(a1?.keeps?' 가진 주식은 팔지 않고 그대로 들고 있습니다.':p.held?' 가진 주식을 모두 파는 주문을 냅니다.':'');
    else if(limits.hit) mode.text='오늘은 새로 사지 않습니다.'+(p.held?' 가진 주식은 계속 관리합니다.':'');
    else if(stop.text) mode.text=stop.text+(stop.tasks.length?rest:'');
    else if(withdrawn(run)) mode.text='새로 사지 않습니다.'+rest;
    else if(s.buyBlocks?.includes('PREFLIGHT') && run.preflight?.decision==='NO_GO') mode.text='장전 점검을 통과하지 못해 오늘은 새로 사지 않습니다.'+rest;
  }
  view.stop=stop.tasks[0]?.[1]??null;
  if(run.sold && p.held===false) view.sold=soldText(run.sold,now);
  if(limits.hit) view.hit=/day/i.test(limits.hit)?(resting?lastDay+'에':'오늘')+' 하루 손실 한도에 닿았습니다.':/total/i.test(limits.hit)?'누적 손실 한도에 닿았습니다.':
    '손실 한도 도달 여부: '+limits.hit;
  // The auction price is one for everybody. The limit near the daily floor only makes sure that the sale takes part.
  const auction=!older && now>=time(hours.auction) && now<close;
  if(s.openOrders) view.orders=s.openOrders.map(o=>{
    if(!o.side) return {title:'주문 내용 '+unknown,progress:'',tone:'bad'};
    const state=o.state?.toUpperCase();
    const odd=!state || state==='UNKNOWN' || o.filled===null;
    return {title:(o.side==='buy'?'매수':'매도')+(o.core?' 기본 보유':o.stage?' '+o.stage+'차':'')+' · '+money(o.limit),
      progress:o.qty+'주 중 '+(o.filled===null?'체결 수량 '+unknown:o.filled+'주 체결'),
      state:orderStates[state]??(o.state?'상태 '+o.state:'상태 '+unknown),tone:odd?'bad':o.filled>0?'part':'',
      ...(auction && o.side==='sell'?{note:'마감 동시호가 주문입니다. 적힌 가격은 이보다 싸게는 팔지 않는다는 뜻이고, 실제로는 '+hours.close+'에 정해지는 한 가격에 팔립니다.'}:{}),
      // The plan table already shows an order that stands exactly where the plan puts it.
      planned:!odd && o.side==='buy' && !!view.plan?.rows.some(r=>r.stage===o.stage && r.price===money(o.limit) && r.shares)};
  });
  if(s.mode==='HALTED' || s.halt) view.halt={reason:s.halt?.reason??'정지 사유 '+unknown,
    stamp:s.halt?.at?stampText(s.halt.at,now):'정지 시각 '+unknown};
  const r=s.lastReconcile;
  view.reconcile={value:r.ok===true?'일치':r.ok===false?'불일치':unknown,note:r.at?stampText(r.at,now):'대조 시각 '+unknown,
    tone:r.ok===true && r.at?'':r.ok===false?'bad':'warn'};
  view.reach=reachView(view,tradedSide(s).position);
  view.todo=todoView(run,view);
  // The first task stands in the status box. A line below keeps its own task only when the box says something else.
  warnings.unshift(...stop.tasks.map(([what,task])=>what+(task===view.todo.text?'':' '+task)));
  return view;
}

// When R10 sells which part, and where its first price comes from.
export const saleText=sales=>sales.map(([gain,parts])=>'+'+gain+'%에 '+(parts===1?'나머지 모두':'가진 것의 1/'+parts)).join(', ');
export const firstPrice={THREE:'평균·분포·일목 세 갈래가 겹치는 자리입니다.',TWO:'평균·분포·일목 가운데 두 갈래가 겹치는 자리입니다.',AI:'가까운 곳에 겹치는 자리가 없어 AI의 첫 가격을 씁니다.',NONE:'오늘은 차트의 선을 계산하지 못해 AI의 첫 가격을 씁니다.',
  PRIVATE:'첫 가격은 PC나 로그인한 휴대폰에서 확인하십시오.'};
// The money of a place, short enough for a phone.
export const shortMoney=n=>n>=10000?Math.floor(n/10000).toLocaleString('ko-KR')+'만원':money(n);
// What a day without a plan means. The shares of A1 and R10 are added to by their own rules.
export const noPlan='계획이 없으면 새로 사지 않습니다. A1이나 R10으로 이미 산 주식만 계획이 없어도 더 삽니다.';
export const beforeFirst='첫 가격은 08:51에 정해집니다.';
const several=total=>({2:'두',3:'세'})[total.tickers.length]+' 종목';
function sharedLimit({complete,sum,limit,...total},label) {
  const all=several(total), result=total.keeps?'여기에 닿으면 모든 종목을 새로 사지 않습니다. A1 공격형, R10, H1K20으로 산 주식은 그대로 두고, 나머지 주식은 모두 파는 주문을 냅니다.':
    '여기에 닿으면 모든 종목의 주식을 파는 주문을 내고 멈춥니다.';
  if(!complete) return {label,ratio:null,tone:'wait',value:'확인 중',text:'한도 '+money(limit)+' · '+all+'의 합계를 확인하는 중입니다.',result};
  const used=Math.max(0,-sum), ratio=Math.min(1,used/limit);
  return {label,left:money(Math.max(0,limit-used)),ratio,tone:ratio>=1?'bad':ratio>=.7?'warn':'',
    value:used===0?money(limit):money(Math.max(0,limit-used))+' 남음',
    text:all+' 합계 '+change(sum)+' · 한도 '+money(limit)+' ·',result};
}

// The limit is a tenth of the shared base (total_loss_pct in tools/swing_live_policy.py), so it also gives the percent.
export function totalText(total) {
  const name=several(total)+' 합계', left=total.left.length?' (정리한 '+total.left.join(', ')+' 포함)':'';
  const percent=Math.round(100*total.sum/total.limit)/10+0, one=n=>n.toFixed(1);
  const result=(percent>0?' +':' ')+one(percent)+'% · 누적 한도 -10%';
  return name+(total.hit?'가 누적 한도 -10%에 닿았습니다':!total.complete?'를 확인하는 중입니다':
    total.sum<=-total.limit?result+'에 닿았습니다':result+'까지 '+one(10+percent)+'%p')+left;
}

// One stock on its button: a word, the result of the day, and whether it needs a look while another one is open.
export function stockBadge(run,now) {
  const v=liveView(run,now), s=run?.status?.state==='ok'?run.status:null, day=v.tiles.find(t=>/(오늘|\d) 손익$/.test(t.label));
  const order=!!s && !run.restricted && (!v.orders || v.orders.some(o=>o.tone==='bad'));
  // A price that is a minute old asks for nothing, so not every colour of the card counts here.
  const word=v.halt?modes.HALTED:s?.lastReconcile?.ok===false?'잔고 불일치':order?'주문 확인 필요':v.hit?'손실 한도 도달':
    v.mode.key==='UNKNOWN' || v.stop || (v.todo?v.todo.tone==='bad':v.warnings.length)?'확인 필요':v.preflight.tone==='bad'?'점검 미통과':'';
  const calm=s?.position?.held?'보유 중':['CLOSED','WAITING'].includes(v.mode.key) || run.endedAt?v.mode.label:
    s?.mode==='DRY_RUN'?modes.DRY_RUN:s?.buyBlocks?.includes('MA200')?'200일 평균 아래':run.restricted?'운용 중':doneBuying(s)?'매수 쉼':'주문 대기';
  return {word:word||calm,tone:v.halt?'bad':word?'warn':s?.position?.held?'held':'',day:day && day.label+' '+(v.stale?'확인 중':day.value),dayTone:v.stale?'':day?.tone};
}

// Why the last share went. An empty position alone explains nothing.
const soldWhy={TARGET:'목표 가격에 닿아',STOP:'손절 가격에 닿아',EMERGENCY_STOP:'비상 손절 가격에 닿아',TIME:'보유 기한이 끝나',TOTAL_LOSS:'누적 손실 한도에 닿아'};
const soldText=({at,reason},now)=>stampText(at,now).split(' · ')[0]+' '+(reason==='MANUAL'?'직접 파신 주식을 기록에 맞췄습니다.':
  (soldWhy[reason]??'이유는 확인되지 않지만')+' 가진 주식을 모두 팔았습니다.');

// Why the executor buys nothing. An entry with a task needs a look. One without it is a normal day and only changes the sentence.
// HOURS, PREFLIGHT and DECISION are left out: the clock, the preflight and the plan on the same card already tell them.
const buyStops={
  FOREIGN_ORDER:['프로그램이 내지 않은 주문이 증권사에 남아 있거나 읽을 수 없습니다. 체결되면 보유 수량이 달라져 매도까지 멈춥니다.','직접 내신 주문이 있으면 증권사 앱에서 취소하십시오.'],
  BUY_REJECTED:['매수 주문이 여러 번 거절되거나 증권사에 접수되지 않았습니다.','증권사 앱에서 오늘 주문 내역을 확인하십시오.'],
  EXECUTOR_ERROR:['주문 프로그램에 오류가 반복됐습니다. 잔고가 맞을 때 매도만 합니다.','PC에서 주문 프로그램의 오류 기록을 확인하십시오.'],
  UNTRACKED_FILES:['프로그램 폴더에 배포하지 않은 파일이 있습니다.','PC에서 배포 폴더를 확인하십시오.'],
  SYSTEM:['시스템 준비 확인이 통과되지 않았습니다.','PC에서 시스템 준비 기록을 확인하십시오.'],
  APPROVAL_ERROR:['승인 기록을 확인하는 중에 오류가 났습니다.','PC에서 승인 상태를 확인하십시오.'],
  NOT_ARMED:['오늘 승인이 주문 프로그램의 기록과 맞지 않습니다.','PC에서 승인 상태를 확인하십시오.'],
  PNL_UNKNOWN:['이전 거래일까지의 손익을 확인하지 못했습니다.','PC에서 지난 거래 기록을 확인하십시오.'],
  MISSING:['새 매수가 열려 있는지 기록이 없어 확인하지 못했습니다.','PC에서 주문 프로그램의 상태를 확인하십시오.'],
  UNKNOWN:['매수를 멈춘 이유 중에 이 화면이 모르는 것이 있습니다.','PC에서 주문 프로그램의 상태를 확인하십시오.'],
  OTHER_RECORD:['다른 종목의 거래 기록을 읽지 못해 새로 사지 않습니다. 가진 것을 파는 일은 그대로 합니다.','PC에서 다른 종목의 거래 기록을 확인하십시오.'],
  REBASED:['오늘 거래소 기준가가 어제 종가와 크게 다릅니다(증자·분할 가능). 새로 사지 않습니다.'],
  REVIEWED:['정지를 확인하고 푼 날이라 오늘은 새로 사지 않습니다.'],
  DATE:['오늘은 새로 사지 않기로 정한 날입니다.'],
  MA200:['전 거래일 종가가 200일 평균보다 높지 않아 오늘은 새로 사지 않습니다.'],
  MA200_UNKNOWN:['200일 평균을 계산할 자료가 모자라거나 오래돼 오늘은 새로 사지 않습니다.','PC에서 저장된 일봉을 확인하십시오.'],
  EXITED:['오늘 모두 팔아 더 사지 않습니다.'],
  SELLING:['가진 주식을 파는 중이라 새로 사지 않습니다.'],
  HOLD_ONLY:['산 지 열 번째 거래일이 되어 더 사지 않고, 가진 주식을 더 들고 갈지만 봅니다.'],
  PRIVATE:['지금은 새로 사지 않습니다. 이유는 PC의 로컬 화면에서 확인하십시오.'],
};
// The card with amounts reads these two from the limits. A reader without amounts has only the word.
const lossStops={TOTAL_LOSS:'누적 손실 한도에 닿아 더는 새로 사지 않습니다.',DAY_LOSS:'하루 손실 한도에 닿아 오늘은 새로 사지 않습니다.'};
// Reasons that end the buying of the whole day, as the executor wrote them. A buying step still to come is then not waiting.
const ends=new Set(['HOLD_ONLY','EXITED','SELLING','DAY_LOSS','TOTAL_LOSS','DATE','REVIEWED','REBASED','MA200','MA200_UNKNOWN','DECISION']);
export const doneBuying=s=>!!s?.buyBlocks?.some(k=>ends.has(k));
function buyStop(s) {
  if(s?.mode!=='LIVE' && s?.mode!=='DRY_RUN' || s.halt) return {tasks:[],calm:null,text:null,loss:null,any:false};
  // A live record without the list cannot tell that buying is open. After a failed preflight the program starts without the approval
  // of the day, only to manage held shares. That approval is fine, so the preflight alone is named.
  const own=s.armed===true && !s.buyBlocks?.includes('PREFLIGHT');
  const codes=s.buyBlocks?s.buyBlocks.filter(k=>k!=='NOT_ARMED' || own):s.mode==='LIVE'?['MISSING']:[];
  const found=Object.keys(buyStops).filter(k=>codes.includes(k)).map(k=>buyStops[k]);
  const before=s.position?.a1?.rebased==='BEFORE', first=found.find(row=>!row[1]);
  const tasks=found.filter(row=>row[1]), calm=before && first===buyStops.REBASED?'증자나 분할이 있었던 주식을 다 팔 때까지 새로 사지 않습니다.':first?.[0]??null;
  const loss=lossStops[Object.keys(lossStops).find(k=>codes.includes(k))]??null;
  return {tasks,calm,loss,any:found.length>0 || !!loss,
    text:codes[0]==='MISSING'?'새로 살 수 있는 상태인지 확인이 필요합니다.':tasks.length?'새 매수를 멈췄습니다.':calm};
}

const withdrawn=run=>run?.evidence?.consent?.state==='ok' && run.evidence.consent.event==='INVALIDATED';
const againFirst='다시 승인하시기 전에는 새로 사지 않습니다.';

// Why nothing new is bought today or on the next trading day, for the days fixed long before.
const noBuy=(run,today,day)=>calendarOf(run,today)?.noBuy?.[day];

// The fixed clock times of a trading day. A weekday that nobody confirmed keeps its "if".
function nextStep(run,now,s) {
  const {day,clock}=kstTime(now), calendar=calendarOf(run,day), trading=tradingDay(run,day), {open,auction,close}=hoursOf(run,day);
  const over=trading===false || clock>=close, opens=over?calendar?.nextOpen:open;
  const when=trading===null && s?.date!==day?'거래일이면 오늘 ':'오늘 ';
  const rest=noBuy(run,day,over?calendar?.next:day)??(!over && plannedRest(run?.preflight)?'':null);
  // A morning without an approval, after a stop or on such a day must not promise an order.
  const stopped=s?.mode==='HALTED' || s?.halt?'정지를 풀기 전에는 새로 사지 않습니다.':withdrawn(run)?againFirst:'';
  const quiet=stopped?(over?'장이 열리는 날입니다. ':'장이 열립니다. ')+stopped:rest===null?'':(rest+' 장은 열리지만 새로 사지 않습니다.').trim();
  const morningText='AI가 매수 가격을 정합니다. '+startOf('executor',opens??'09:00')+'에 주문 프로그램이 시작하고 '+(opens?opens+'에 ':'')+'장이 열리면 주문합니다.';
  if(over) return {when:(calendar?.next?dayText(calendar.next):'다음 거래일')+(quiet?'':' '+planAt),text:quiet||morningText};
  if(quiet) return {when:when+(clock<open?open:close),text:clock<open?quiet:'장이 끝납니다.'};
  if(clock<planAt) return {when:when+planAt,text:morningText};
  const start=startOf('executor',open);
  if(clock<start) return {when:when+start,text:'주문 프로그램이 시작합니다. 장은 '+open+'에 열립니다.'};
  const plan=run?.plan?.today, buying=plan?.state==='ok' && plan.status==='ALLOW' && run.plan.blocked!==true && run.preflight?.decision==='GO' && !buyStop(s).any;
  if(clock<open) return {when:when+open,text:'장이 열립니다. '+(buying?'계획한 가격에 매수 주문을 냅니다.':'')};
  if(clock<auction && s?.openOrders?.some(o=>o.side==='buy')) return {when:when+auction,text:'체결되지 않은 매수 주문을 거둡니다. 장은 '+close+'에 끝납니다.'};
  return {when:when+close,text:'장이 끝납니다.'};
}

// How far the price is from the next buy and from the stop. Only a price without a warning is compared.
function reachView({quote,plan,fresh,mode},p) {
  if(!quote.price || quote.tone || p.held===null || !fresh || mode.key==='HALTED') return [];
  const away=(label,target)=>{
    const gap=100*(1-target/quote.price);
    return label+(gap>0?'까지 '+gap.toFixed(1)+'% 남음':' 가격에 닿음');
  };
  const buy=plan?.buying && plan.rows.find(r=>!(p.held && p.stage>=r.stage) && !r.skipped);
  return [buy && away(buy.stage+'차 매수',buy.limit),p.held && p.stopPrice && away('손절',p.stopPrice)].filter(Boolean);
}

// "Nothing to do" needs every check on the page to be known and good.
function todoView(run,v) {
  const c=run?.evidence?.consent, approval=c?.state==='ok' && c.event!=='INVALIDATED';
  if(v.halt) return {text:'정지 사유를 읽고 PC에서 상태를 확인하십시오.',tone:'bad'};
  // During the session the status box already says that the shares are looked after.
  const s=run?.status, kept=!s?.position?.held || v.mode.text?.includes('가진 주식')?'':!s.core?.qty?' 가진 주식은 계속 관리하고 규칙대로 팝니다.':
    s.turn?' 나눠 산 주식은 규칙대로 팔고, 기본 보유는 그대로 들고 있습니다.':' 기본 보유는 팔지 않고 그대로 들고 있습니다.';
  if(withdrawn(run)) return c.reason==='REVOKED'?{text:'승인을 해제하셨습니다. '+againFirst+kept,tone:'warn'}:
    {text:c.reason==='TOTAL_LOSS'?'누적 손실 한도에 닿아 승인이 풀렸습니다. '+againFirst+(run.status.position?.a1?.keeps?' 가진 주식은 팔지 않고 그대로 들고 있습니다.':''):
      c.reason==='DAYS'?'새로 사지 않는 날이 바뀌어 승인이 끝났습니다. '+againFirst+kept:'승인이 풀렸습니다. PC에서 확인하십시오.',tone:'bad'};
  if(v.mode.key==='UNKNOWN') return {text:'PC에서 주문 프로그램의 상태를 확인하십시오.',tone:'warn'};
  if(v.stop) return {text:v.stop,tone:'warn'};
  if(v.hit) return {text:'따로 누르실 것은 없습니다. 아래 손익을 확인하십시오.',tone:'warn'};
  if(v.warnings.length || v.preflight.tone || v.quote.tone || v.reconcile?.tone!=='' || !approval || run.evidence.delivered===false)
    return {text:'아래에 색으로 표시한 항목을 확인하십시오.',tone:'warn'};
  return {text:'지금 하실 일은 없습니다.',tone:''};
}

export const actionNames={ALLOW:'매수 허용',WAIT:'매수 보류',AVOID:'매수 금지'};
export const riskNames={LOW:'낮음',MEDIUM:'보통',HIGH:'높음'};

// OCI's second look comes at 08:40 and searches the web. Another stock has the earlier answer of its own paper job.
export const checkName=oci=>oci?'08:40 추가 확인':'아침 추가 확인';

// The ladder of the day. While shares are held, the plan of the entry day stays in force.
export function planView(run,now) {
  const p=run?.plan, day=p?.today;
  if(!day) return null;
  const s=run.status?.state==='ok' && run.status.date===run.today?run.status:null;
  const morningPlan=morningPolicies.includes(p.policy), held=p.held, using=held?.state==='ok'?held:day.state==='ok'?day:null;
  const view={title:'오늘의 분할매수 계획',notes:[],rows:[],facts:[],opinions:[],tone:''};
  const said=o=>o.state!=='ok'?{invalid:'쓸 수 없는 답변',missing:'답변 없음'}[o.state]??'답변 '+unknown:
    [actionNames[o.action]??'의견 '+unknown,'위험 '+(riskNames[o.risk]??unknown),o.firstDip===null?'':'첫 매수 -'+num(o.firstDip,'%')].filter(Boolean).join(' · ');
  const check=checkName(!p.paperCheck), extra=p.extra && {...p.extra,name:check};
  const opinions=[...(day.opinions??[]),...(extra?.state==='ok'?[extra]:[])]
    .map(o=>({name:o.name,text:said(o),why:o.rationale,warning:o.warning}));
  if(!using) {
    if(p.policy==='r4') return null;
    const waiting=day.state==='missing' && kstTime(now).clock<'08:50';
    if(day.state==='missing' && !morningPlan) {
      if(!waiting) return null;
      view.notes.push('거래일에는 08:20부터 08:50 사이에 AI가 오늘의 계획을 정합니다. 아직 계획이 없습니다.');
    } else {
      view.tone='warn';
      view.notes.push(day.state==='missing'?'오늘의 AI 계획이 없습니다. '+noPlan:'오늘의 AI 계획을 읽을 수 없습니다. 오늘은 새로 사지 않습니다.');
    }
    if(held) view.notes.push('보유분에 적용 중인 계획도 확인하지 못했습니다.');
    return view;
  }
  if((p.policy??run.next)==='r4') view.notes.push('오늘 실전은 R4입니다. 아래 R5 계획은 실제 주문에 쓰지 않습니다.');
  const r10=using.a1?.policy==='r10';
  if(using.a1) view.heads=[r10 && using===held?'마지막 매수 대비':'1차 대비',using===held?'쓸 돈':'비중'];
  if(held?.a1) {
    view.title='보유분을 더 살 가격';
    view.notes.push(held.a1.rebased?'증자나 분할 뒤라 아래 가격은 쓰지 않습니다.':r10?'이미 산 자리는 산 평균 가격이고, 나머지는 오늘의 가격입니다. 아침마다 차트의 선으로 다시 정합니다.':'1차에 산 평균 가격에서 센 자리입니다. 다 팔 때까지 바뀌지 않습니다.');
    if(day.state==='missing' && p.blocked!==true && kstTime(now).clock>='08:50') view.notes.push('오늘은 AI 계획이 없습니다. 이미 산 주식은 그래도 아래 가격에 더 삽니다.');
  } else if(held?.state==='ok') {
    view.title='보유분에 적용 중인 분할매수 계획';
    if(held.date!==run.today || day.state==='ok' && held.anchor!==day.anchor)
      view.notes.push('처음 산 날의 계획을 끝까지 씁니다. 오늘 새로 만든 계획은 추가 매수를 막을 때만 반영합니다.');
  } else if(held) {
    view.tone='warn';
    view.notes.push('보유분에 적용 중인 계획을 확인하지 못했습니다. 아래는 오늘 새로 만든 계획입니다.');
  } else if(run.restricted) view.notes.push('보유 중일 때는 처음 산 날의 계획을 계속 씁니다. 아래는 오늘 만든 계획입니다.');
  if(day.state==='ok' && day.status==='WAIT') {
    view.tone='warn';
    view.notes.push('AI가 오늘은 새로 사지 않기로 했습니다.');
  } else if(p.blocked===true && morningPlan) {
    view.tone='warn';
    view.notes.push(day.state==='ok'?check+' 결과에 따라 오늘은 새로 사지 않습니다.':day.state!=='missing'?'오늘의 AI 계획을 읽을 수 없어 새로 사지 않습니다.':
      held?.a1?'오늘은 AI 계획이 없고, '+check+'이나 어제 가격을 확인한 결과에 따라 더 사지 않습니다.':'오늘 계획이 없어 새로 사지 않습니다.');
  }
  const failed=run.preflight?.state==='ok' && run.preflight.decision==='NO_GO' && kstTime(Date.parse(run.preflight.at)).day===run.today;
  const rests=failed && plannedRest(run.preflight) || !!noBuy(run,run.today,run.today), refused=failed || rests;
  if(refused) view.notes.push((rests?'오늘은 새로 사지 않기로 정한 날입니다.':'장전 점검을 통과하지 못했습니다.')+' 아래 가격에 새로 사지 않습니다.');
  const minus=v=>v===null?'':v?'-'+num(v,'%'):'기준';
  const consent=run.evidence?.consent, share=consent?.state==='ok'?consent.share:null;
  view.stamp=r10?using===held?'마지막으로 산 평균 '+money(using.anchor)+' 기준':using.a1.held?'첫 매수는 끝났습니다. 다음에 살 자리는 현황에 있습니다.':using.anchor?(firstPrice[using.a1.by]??'')+' 2차부터는 산 뒤 아침마다 다시 정합니다':firstPrice[using.a1.by]??beforeFirst:using.a1?using===held?'1차에 산 평균 '+money(using.anchor)+' 기준':
    'AI가 '+stampText(day.at,now).split(' · ')[0]+'에 1차 가격만 정함 · 2차부터는 실제로 산 평균 가격에서 다시 셉니다':(using===day?'AI가 '+stampText(day.at,now).split(' · ')[0]+'에 정함 · ':'')+'기준가 '+money(using.anchor)+
    (using===day?'(전 거래일 15:19 가격)':'(처음 산 날 기준)')+' · 모두 사면 '+(share?'쓰기로 정한 돈(계좌의 '+share+'%)의 ':'평가금의 ')+using.total+'%';
  // Stages and orders belong to the account. A restricted or old record leaves them out.
  const mine=s && !run.restricted && morningPlan && s.mode==='LIVE'?tradedSide(s):null;
  // Before the open and after the last order was withdrawn, "no order" would read as a fault.
  const {open,close}=hoursOf(run,run.today), {clock}=kstTime(now);
  const firstDay=!!using.a1 && mine?.position.held===true && mine.position.day===1;
  const idle=doneBuying(mine)?'더 사지 않음':firstDay?'다음 거래일부터':clock<open?'대기':clock>=close?'체결 안 됨':'주문 없음';
  // The executor leaves out a step whose money does not pay one share, and every deeper one. An order that is there all the same
  // shows that this sum differs from the executor's, and then nothing is said.
  const bought=mine?.position.held?mine.position.stage:0, buys=mine?.openOrders?.filter(o=>o.side==='buy');
  const short=buys && mine.capitalCap>0 && mine.position.held!==null && !doneBuying(mine) &&
    using.stages.find(x=>x.stage>bought && (x.money??mine.capitalCap*x.weight/100)<x.price)?.stage;
  const small=short && !buys.some(o=>o.stage>=short)?short:Infinity;
  view.buying=clock<close && !firstDay && !view.tone && !refused && s?.mode!=='HALTED' && !s?.halt && !s?.limits?.hit && !buyStop(s).any;
  view.rows=using.stages.map(x=>{
    const o=mine?.openOrders?.find(o=>o.side==='buy' && o.stage===x.stage);
    const done=mine?.position.held && mine.position.stage>=x.stage;
    const state=!mine?'':o?(o.filled>0?'일부 체결':'주문 중'):done?'체결':mine.openOrders===null || mine.position.held===null?unknown:
      x.stage>=small?'사지 않음':idle;
    return {stage:x.stage,limit:x.price,price:money(x.price),drop:minus(x.level),weight:x.weight===null?x.money==null?'':shortMoney(x.money):x.weight+'%',state,skipped:!done && x.stage>=small,
      shares:o && o.filled!==null?(o.filled>0?o.filled+'/':'')+o.qty+'주':'',tone:o?.filled>0?'part':o?'open':done?'done':''};
  });
  if(s?.mode==='HALTED') view.notes.push('지금은 멈춰 있어 아래 가격에 새로 사지 않습니다.');
  else if(small<Infinity && !refused) view.notes.push(small===1?'정한 돈이 한 주 값보다 적어 오늘은 사지 않습니다.':small+'차부터는 정한 돈이 한 주 값보다 적어 사지 않습니다.');
  // The average after all six buys decides whether the stop is already above the price of the last buy.
  const last=using.stages.at(-1), sum=of=>using.stages.reduce((n,x)=>n+of(x),0);
  const stop=sum(x=>x.weight)/sum(x=>x.weight/x.price)*(1-using.stop/100);
  const sellsAtOnce=using.stopFrom===6 && last.stage===6 && stop>=last.price && !(mine?.position.held && mine.position.stage>=6);
  view.facts=r10?[['손절','없습니다. 많이 떨어져도 팔지 않습니다.'],
    ['익절','비용을 넣은 평균보다 '+saleText(using.a1.sales)+'를 팝니다.'+(using.a1.target?' 다음에 팔 가격은 '+money(using.a1.target)+'입니다.':'')+' 다시 사면 처음부터 다시 셉니다.'],['보유 기한','없음'],
    ['추가 매수','1차를 산 다음 거래일부터 합니다. 마지막으로 산 가격보다 4~10% 낮은 곳의 선에서, 선이 없으면 7% 아래에서 삽니다. 2차부터는 내려갈수록 조금씩 더 삽니다. 일곱 자리를 다 산 뒤에도 이 종목의 현금이 남아 있으면(예: 입금하신 뒤) 세 번 더 삽니다.']]:
    using.a1?[['손절','없습니다. 많이 떨어져도 팔지 않습니다.'],
    ['익절','비용을 넣은 평균보다 +'+num(using.a1.gain)+'%'+(using.a1.target?'('+money(using.a1.target)+')':'')+' 오르면 모두 팝니다.'],['보유 기한','없음'],
    ['추가 매수','1차를 산 다음 거래일부터 합니다. 아침마다 남은 돈을 남은 자리 수로 똑같이 나눕니다. 여섯 자리를 다 산 뒤에도 이 종목의 현금이 남아 있으면(예: 입금하신 뒤) 더 아래 세 자리에서 삽니다. 어제 종가보다 30% 넘게 낮은 자리는 그날 주문하지 않습니다.']]:
    [['손절',using.sellAll?'여섯 번째 가격 '+money(using.sellAll)+'에 닿으면 사지 않고 모두 팝니다 · 1차 매수부터':'평균 매수가보다 '+num(using.stop,'%')+' 낮은 가격'+(using.stopFrom===6?' · 6차 매수가 체결된 뒤부터':' · 1차 매수부터')+
      (sellsAtOnce?'. 6차가 체결되면 바로 모두 팝니다. 그때 손절선(약 '+money(Math.round(stop))+')이 6차 매수가보다 높기 때문입니다.':'')],
    ['익절',using.targets.length?using.targets.map(t=>'+'+num(t,'%')).join(' · '):'목표가 없음'],
    ['보유 기한',using.winnersUntil?'산 날을 포함해 '+using.hold+'거래일째부터 날마다 마감 직전 가격을 봅니다. 비용을 빼고 이익이면 더 들고 가고, 아니면 마감 동시호가에 모두 팝니다 · '+
      using.winnersUntil+'거래일째에는 모두 팝니다':'산 날을 포함해 '+using.hold+'거래일 · 마지막 날 '+(using.exitAt==='open'?'장 시작':using.sellAll?'마감 동시호가(15:20~15:30)':'마감 무렵')+' 매도']];
  if(using.a1 && using!==held) {
    const n=mine?.firstBuy?.day, end=earlier(hoursOf(run,run.today).auction,5);
    view.facts.push(['첫 매수',(n?n+'일째입니다. ':'')+(r10 && using.anchor?'첫 가격은 '+money(using.anchor)+'입니다. ':'')+(n>=3?'오늘 '+end+'까지 첫 가격에 하나도 사지 못하면 그때부터 가장 싼 매도 가격에 삽니다. 가격이 올라 있어도 삽니다.':
      '첫 가격에 이틀 동안 사지 못하면 3일째 마감 무렵('+end+'부터)에 그때 가격으로 삽니다. 가격이 올라 있어도 삽니다.')+' AI가 쉬라고 한 날과 주문이 나가지 않은 날은 세지 않습니다.']);
  }
  const core=r10 && coreText(run,s);
  if(core) view.facts.unshift(['기본 보유',core.value+' · '+core.note+' 아래의 비중과 돈, 익절은 기본 보유를 빼고 셉니다.']);
  if(using.a1?.name==='R10O1') view.facts.push(['R10O1','R10과 같고 첫 매수만 '+using.a1.part+'%입니다.']);
  // The executor alone knows whether the later web-search check blocks new buys.
  if(morningPlan && day.state==='ok' && day.status==='ALLOW')
    view.facts.push(['추가 확인',(extra?check.split(' ')[0]+' 의견 '+said(extra)+' → ':'')+(p.blocked===null?'반영 여부 '+unknown:p.blocked?'새 매수를 막음':
      '막지 않음 (매수 금지나 고위험일 때만 막습니다)')]);
  view.opinions=opinions;
  if(using===day && day.scale!==null && day.opinions.length) view.rule=(r10?'AI의 ':'')+'첫 매수 폭'+(using.a1?'은':'과 간격은')+' 세 AI 의견 평균의 '+day.scale+'배로 정합니다. '+check+'은 계산에 넣지 않습니다.';
  return view;
}

// Parts of the morning reference that trading does not need: OPTIONAL in tools/pointb_local.py. The collection saves no FRED part.
const referenceNames={'GLOBAL/overnight':'해외 시장 요약','GLOBAL/events':'주요 일정','GLOBAL/domestic':'국내 경제 요약'};
export const referenceParts=ids=>Object.keys(referenceNames).filter(id=>Array.isArray(ids)&&ids.includes(id));
export const missingReference=ids=>{
  const names=referenceParts(ids).map(id=>referenceNames[id]);
  return names.length?'자료 '+['한','두','세'][names.length-1]+' 가지('+names.join(', ')+')가 빠졌습니다. 매매에는 영향이 없습니다.':'자료 일부가 빠졌습니다.';
};

const preflightNames=new Map(Object.entries({session:'개장 일정',events:'배당락·연말 일정',stock:'종목 거래 상태',daily_bar:'전일 일봉',
    preopen_data:'장전 자료',broker_login:'증권사 로그인',broker_balance:'잔고',broker_cash:'주문 가능 금액',
    broker_debt:'미수·융자',broker_orders:'미체결 주문',reconcile:'잔고 대조',ai_decision:'당일 판단',loss_limit:'손실 한도',
    kill_switch:'비상 정지',alert:'장애 알림',sleep:'절전 설정',disk:'디스크 여유',clock:'시계',approval:'당일 승인',system_ready:'시스템 정상 확인'}));
export const preflightName=id=>preflightNames.get(id);

// The calendar alone holds new buys back: an ex-dividend day or the last day of the year. Nothing failed.
const plannedRest=p=>p?.decision==='NO_GO' && p.failed?.length===1 && p.failed[0].id==='events' && p.failed[0].ok===false;

function preflightView(p,now,closed,opens) {
  const at=startOf('preflight',opens);
  if(closed && p?.state!=='ok') return {key:'CLOSED',value:'휴장',tone:'',checks:[],note:'거래일 '+at+'에 점검합니다.'};
  if(p?.state==='missing' && beforeStart('preflight',now,opens)) return {key:'WAITING',value:'점검 전',tone:'',checks:[],
    note:'거래일에는 '+at+'에 점검합니다.'};
  if(p?.state!=='ok') return {key:'UNKNOWN',value:unknown,tone:'warn',checks:[],
    note:{missing:'오늘 사전점검 기록이 없습니다.',invalid:'오늘 사전점검 기록을 읽을 수 없습니다.',
      unconfigured:'사전점검 기록이 이 서버에 연결되지 않았습니다.'}[p?.state]??'사전점검 기록을 받지 못했습니다.'};
  if(kstTime(Date.parse(p.at)).day!==kstTime(now).day)
    return {key:'UNKNOWN',value:unknown,tone:'warn',checks:[],note:'오늘 사전점검 기록이 없습니다.'};
  const checks=p.failed.map(c=>({name:preflightName(c.id)??c.id??'이름 없는 항목',text:c.reason??'사유 없음',
    state:c.ok===false?'실패':unknown,tone:c.ok===false?'bad':'warn'}));
  if(plannedRest(p)) return {key:p.decision,value:'새로 사지 않는 날',tone:'',checks:checks.map(c=>({...c,state:'쉬는 날',tone:''})),
    note:stampText(p.at,now)+' · 나머지 '+p.passed+'개 통과'};
  return {key:p.decision,value:p.decision==='GO'?'통과':'실행 금지',tone:p.decision==='GO'?'':'bad',checks,
    note:stampText(p.at,now)+' · '+p.total+'개 중 '+p.passed+'개 통과'+
      (p.conflict?' · 통과로 적혀 있지만 확인되지 않은 항목이 있어 실행 금지로 봅니다.':'')};
}
