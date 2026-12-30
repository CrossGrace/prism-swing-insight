// The public projection is shared by the local browser, private proxy, MCP and incident skill.
const codes=['010060','005850','005930'];
// The books that go on. A report without the list is from an older version, which ran all of them.
export const papers=data=>Array.isArray(data.papers)?codes.filter(code=>data.papers.includes(code)):codes;
const states=new Set(('OK UNKNOWN FAILED WAIT RUNNING INCOMPLETE NO_PLAN UNVERIFIED PREOPEN INTRADAY MARKED '+
  'CLOSED STALE CLOSE PARTIAL WARN HOLD ERROR').split(' '));
const status=value=>states.has(value)?value:'UNKNOWN';
const day=v=>typeof v==='string' && /^\d{4}-\d\d-\d\d$/.test(v) && new Date(v).toJSON()?.slice(0,10)===v?v:null;
const time=v=>typeof v==='string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v)?v:null;
const number=v=>Number.isSafeInteger(v)&&v>=0&&v<=1e8?v:null;
const bool=v=>typeof v==='boolean'?v:null;
const stamp=v=>typeof v==='string' && day(v.slice(0,10)) && /^.{10}T\d\d:\d\d:\d\d\+09:00$/.test(v) && Number.isFinite(Date.parse(v))?v:null;
const one=(v,list)=>list.includes(v)?v:null;
const allowed=['WAIT','RUNNING','FAILED','COLLECTED','VERIFIED','PRICE_ONLY','PARTIAL','PAPER_READY','ALREADY_SAVED','PAPER_CHECKED','HOLD','CLOSED'];
const finalKeys='integrity daily regular_close minute fresh patterns collect verified paper inventory selected r3'.split(' ');

function reservation(input,now) {
  const target='2026-12-22T08:58:45+09:00';
  const today=new Date(now+32400000).toISOString().slice(0,10);
  const checkedAt=stamp(input?.checkedAt);
  const valid=input?.scheduledAt===target;
  if(today>'2026-12-22')return {state:'EXPIRED'};
  const row={state:'UNKNOWN',checkedAt};
  if(!valid)return row;
  row.scheduledAt=target;
  if(input.ticker==='034830'&&input.quantity===1)Object.assign(row,{ticker:input.ticker,quantity:1});
  const elapsed=now-Date.parse(checkedAt);
  if(!checkedAt || checkedAt.slice(0,10)!==today || elapsed<0 || elapsed>420000)return row;
  if(input.state==='SCHEDULED' && now<Date.parse(target) && row.ticker)row.state='SCHEDULED';
  if(today==='2026-12-22' && now>=Date.parse(target)){
    if(input.state==='REVIEW')row.state='REVIEW';
    if(stamp(input.startedAt)&&stamp(input.eventAt)&&input.startedAt>=target&&input.startedAt<=input.eventAt&&input.eventAt<=checkedAt){
      row.startedAt=input.startedAt;
      row.eventAt=input.eventAt;
      row.state=one(input.state,['RUNNING','REVIEW','ROUND_TRIP_CONFIRMED','ROUND_TRIP_EARLY_FILL','BUY_UNFILLED'])||'REVIEW';
      if(row.state==='RUNNING' && now-Date.parse(target)>=300000)row.state='REVIEW';
    }
  }
  return row;
}

export function observation(data,now,stale) {
  const o=data.observation, cal=o?.calendar, current=cal?.day===data.date && day(cal?.day) && !data.calendarUnknown;
  const phase=current && !stale ? one(o.phase,['PLAN','PREOPEN','INTRADAY','MARKED','CLOSED'])||'UNKNOWN':'UNKNOWN';
  const observed=v=>stamp(v)&&v.slice(0,10)===data.date&&Date.parse(v)<=now?v:null;
  const calendar=current?{day:cal.day,previous:day(cal.previous),next:day(cal.next),open:time(cal.open),close:time(cal.close)}:null;
  const symbols={};
  for(const code of papers(data)){
    const r=o?.symbols?.[code], b=r?.book, p=r?.plan, q=r?.price;
    const policy=one(b?.policy,['r4','r3','base','trial','drop','pattern','rebound','flow',...(code==='005930'?['s1']:code==='010060'?['r5']:[])]);
    const book={state:status(b?.state),policy,revision:number(b?.revision),attemptAt:observed(b?.attemptAt),asOf:observed(b?.asOf)};
    const plan={state:status(p?.state),completed:observed(p?.completed)};
    const price={state:status(q?.state),daily:day(q?.daily),minuteDay:day(q?.minuteDay),
      last:typeof q?.last==='string'&&/^\d{6}$/.test(q.last)?q.last:null,
      asOf:stamp(q?.asOf)&&Date.parse(q.asOf)<=now?q.asOf:null,closeVerified:bool(q?.closeVerified),
      gaps:number(q?.gaps),dayGaps:number(q?.dayGaps),dueGaps:number(q?.dueGaps)};
    let state=phase==='UNKNOWN'?'UNKNOWN':status(r?.state);
    if(state==='OK' && !(phase==='PLAN'?plan.state==='OK'&&plan.completed:
      book.state===phase&&policy&&book.revision&&book.asOf&&book.attemptAt&&book.asOf<=book.attemptAt))state='UNKNOWN';
    symbols[code]={state,book,plan,price,first:one(r?.first,['price','plan','book','collect','verify']),lastOk:observed(r?.lastOk)};
  }
  const total=Object.keys(symbols).length, tally=s=>Object.values(symbols).filter(r=>r.state===s).length;
  const ready=['UNKNOWN','CLOSED'].includes(phase)||tally('UNKNOWN')+tally('WAIT')===total?null:tally('OK');
  const paperSummary={phase,slot:time(o?.slot),ready,total,unknown:tally('UNKNOWN'),running:tally('RUNNING'),waiting:tally('WAIT')};
  const checkpoints={};
  for(const k of ['prices','plans','account','early','preopen','final','intraday','close']){
    const r=o?.checkpoints?.[k];
    if(!observed(r?.at))continue;
    checkpoints[k]={at:r.at,state:status(r.state),count:number(r.count),total:number(r.total),recoveredAt:observed(r.recoveredAt)};
  }
  const x=o?.oci;
  const oci={today:number(x?.today)<=7?number(x?.today):null,fred:bool(x?.fred),match:bool(x?.match),
    failed:finalKeys.filter(k=>Array.isArray(x?.failed)&&x.failed.includes(k))};
  for(const k of ['collect','verify','decision','final'])oci[k]=one(x?.[k],allowed)||'UNKNOWN';
  return {calendar,calendarUnknown:data.calendarUnknown===true,paperSummary,symbols,oci,checkpoints,
    nextCheck:!stale&&stamp(o?.nextCheck)&&Date.parse(o.nextCheck)>now?o.nextCheck:null,
    orderSchedule:reservation(data.orderSchedule,now)};
}
