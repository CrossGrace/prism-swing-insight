// How often the next session's low reaches a price below the last regular close. A trial for the reader: no order, plan or paper rule reads it.
import {dailyRange} from './indicators.mjs';

// Share of evenings after which the next session's low was at least 0.1, 0.2 ... 5.0 mean 14-day ranges below the regular close.
// The 300 largest KOSPI stocks of each year, evenings of 2021-01 to 2026-07-10 without the three year-end ones, 390,667 rows, study N1228-16.
export const shares=[.7958,.7086,.6092,.5099,.4171,.3363,.2684,.2121,.1674,.1312,.1032,.0812,.0642,.0506,.0402,.032,.0257,
  .0207,.0169,.0138,.0114,.0095,.0079,.0068,.0057,.0049,.0042,.0037,.0032,.0028,.0025,.0022,.002,.0018,
  .0016,.0014,.0013,.0012,.0011,.001,.0009,.0008,.0007,.0007,.0006,.0006,.0005,.0004,.0004,.0004];
export const touchFrom='2027-01-05';      // the first session that the record counts: nothing is said on the evening before 01-04

// The study said far too little on these evenings (ex-dividend day and holidays).
export const yearEnd=date=>/-12-(2[6-9]|3[01])$/.test(date??'');
export const yearEndText='연말 사흘은 배당락과 연휴 때문에 이 숫자가 맞지 않아 적지 않습니다.';

// 0..1, or null when anything is unknown. date: the evening of the close, range: the mean daily range up to it in %.
export function touchChance({price,close,range,date}) {
  if(shares.length!==50 || !date || yearEnd(date) || ![price,close,range].every(n=>Number.isFinite(n) && n>0)) return null;
  if(price>=close) return 1;
  // Many lows equal the close, so the share jumps at 0 and nothing is read below the first point.
  const at=1000*(1-price/close)/range-1, i=Math.max(0,Math.floor(at));
  if(at<-1e-9) return null;
  if(at>49) return 0;
  return shares[i]+Math.max(0,at-i)*((shares[i+1]??shares[i])-shares[i]);
}
export const wideText='하루 5% 넘게 흔들리는 종목은 1차 가격쯤에 실제로 닿은 비율이 해마다 5~11%로 차이가 컸습니다.';
export const touchText=n=>!Number.isFinite(n)?'미확인':n<.01?'1% 미만':Math.round(100*n)+'%';

// The chances of the first session after the last daily bar, for every reader of the page's own data.
// Null when two later sessions are already known: a bar is missing, and the chance would belong to neither.
export function touchView({daily,last,live,paper}) {
  const bar=daily.at(-1), plan=live?.plan;
  if(!bar) return null;
  const seen=[...(paper?.items??[]).flatMap(row=>row.book?.days??[]),...(live?.days??[])].map(d=>d.date);
  if(live?.date===live?.today) seen.push(live?.today);
  if(plan && !plan.held) seen.push(plan.date);
  const later=[...new Set(seen)].filter(date=>date>bar.date);
  if(later.length>1) return null;
  const [date=null]=later, close=last?.regular??null, range=dailyRange(daily), rest=yearEnd(bar.date);
  return {date,rest,wide:range>=5,head:(date===null?'다음 거래일에':date===live?.today?'오늘':date.slice(5).replace('-','/')+'에')+' 닿을 확률',
    // A plan on another base (dividend, split, old bars) has prices that this close says nothing about.
    fits:plan=>!plan.held && plan.date===date && plan.anchor===close,
    chance:price=>touchChance({price,close,range,date:bar.date}),
    text(price) { return rest?'적지 않음':touchText(this.chance(price)); }};
}

// Said against actual, session by session. closes: regular closes by date, because a daily bar may end with a later trade.
// steps: distances in multiples of the range. A session without a said chance or without trading does not count.
export function touchRecord(daily,steps,closes,from=touchFrom) {
  const sessions=[];
  for(let i=1;i<daily.length;i++) {
    const {date,low,volume}=daily[i], evening=daily[i-1], close=closes.get(evening.date);
    if(date<from || !(volume>0)) continue;
    const range=dailyRange(daily.slice(Math.max(0,i-14),i));
    const rows=steps.map(x=>{ const price=close*(1-x*range/100); return {said:touchChance({price,close,range,date:evening.date}),touched:low<=price}; });
    if(rows.every(r=>r.said!==null)) sessions.push({date,rows});
  }
  const sum=rows=>({count:rows.length,touched:rows.filter(r=>r.touched).length,
    said:rows.length?rows.reduce((s,r)=>s+r.said,0)/rows.length:null,share:rows.length?rows.filter(r=>r.touched).length/rows.length:null});
  return {sessions,first:sum(sessions.map(s=>s.rows[0])),all:sum(sessions.flatMap(s=>s.rows))};
}
const spoken=date=>Number(date.slice(5,7))+'월 '+Number(date.slice(8))+'일';
export function recordText({sessions,first},from=touchFrom) {
  if(sessions.length<5) return '기록은 '+spoken(from)+' 거래부터 셉니다.';
  return spoken(sessions[0].date)+'부터 '+sessions.length+'거래일: 1차 가격에 닿는다고 평균 '+touchText(first.said)+'라고 했고, 실제로 '+
    first.touched+'번('+Math.round(100*first.share)+'%) 닿았습니다.';
}
