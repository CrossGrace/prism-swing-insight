// Several live stocks at once: each from its own folder, one common total limit. With OCI alone nothing may differ.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {chmodSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {attachLive,decisionDays,events} from '../server/handlers/live-run.mjs';
import {symbolChart} from '../server/handlers/symbol-chart.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {liveView,stockBadge,totalText} from '../dashboard/swing/gui/model.mjs';
import {days as testDays,ranges} from '../dashboard/swing/gui/range-data.mjs';
import {rangeAt,rangeCard,rangeWords} from '../dashboard/swing/gui/live-range.mjs';
import {executionLabel,renderStatus} from '../dashboard/swing/gui/watch-view.mjs';
import {renderDecision} from '../dashboard/swing/gui/oci-view.mjs';
import {documentStub,globals,page,settle} from './fixtures/fake-dom.mjs';
import {at,before,day,folder,liveStocks,names} from './fixtures/live-stocks.mjs';

const OCI='010060', SL='005850', SEC='005930';
const observers=[];
let answer, wake;        // what the server says at the next refresh (null: no connection), and the start of one
function setup(t,clock='10:30') {
  t.after(()=>observers.splice(0).forEach(observer=>observer.disconnect()));
  const list=Object.entries(names).toReversed().map(([ticker,name])=>({ticker,name,line:[],change:null,paper:null}));
  globals(t,{document:documentStub({addEventListener:(name,fn)=>{ wake=fn; }}),location:{hostname:'127.0.0.1',hash:''}});
  const real=fetch;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(String(url).startsWith('http')) return real(url,options);
    if(String(url).includes('watchlist')) return Response.json({view:'watchlist',items:list});
    if(!answer) throw Error('offline');
    return Response.json({live:answer});
  });
  const root=mkdtempSync(join(tmpdir(),'several-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const files=liveStocks(root), now=t.mock.method(Date,'now',()=>Date.parse(at(clock)));
  const load=async(trusted=true)=>{
    const body={view:'live-status',live:{}};
    await attachLive(body,files.env,trusted);
    return JSON.parse(JSON.stringify(body.live));
  };
  return {...files,load,clock:v=>now.mock.mockImplementation(()=>Date.parse(at(v)))};
}
// The page with its refresh: next() answers with other data as the server would five seconds later.
function open(live) {
  answer=live;
  const ui=page();
  observers.push(renderStatus({live},ui));
  const find=name=>ui.content.children.find(el=>el.className===name && !el.removed);
  const buttons=()=>find('run-stocks')?.all().filter(el=>el.tag==='button' && !el.removed)??[];
  const button=name=>buttons().find(el=>el.textContent.startsWith(name));
  button('OCI홀딩스')?.onclick();     // the choice outlives a page, so every test begins with OCI
  return {ui,buttons,button,card:()=>find('run-panel'),head:()=>find('run-stocks')?.children[0],list:()=>find('symbol-list'),
    next:async data=>{ answer=data; wake(); await settle(); }};
}

test('OCI alone gives the answer and the page of one stock, also beside a folder that does not trade',async t=>{
  const {load,waiting,approval,put,root,remove}=setup(t);
  waiting(OCI);
  const alone=await load(), other=await load(false);
  assert.deepEqual([Object.keys(alone),Object.keys(other)],[['sofar','run'],['run']]);
  const p=open(alone);
  assert.equal(p.ui.content.children[0].className,'run-panel');
  assert.equal(p.buttons().length,0);
  assert.match(p.card().textContent,/OCI홀딩스 자동매매.*아직 잃은 돈이 없습니다\. 여기에 닿으면 가진 주식을 모두 파는/s);
  assert.match(p.card().textContent,/prism-swing live revoke/);
  assert.doesNotMatch(p.card().textContent,/종목 합계|revoke (OCI|에스엘)/);
  mkdirSync(join(root,folder(SL)));
  assert.deepEqual([await load(),await load(false)],[alone,other]);
  // Approved once and taken back before it ever traded.
  approval(SL,{event:'INVALIDATED',at:at('09:00'),revokedAt:at('09:00'),reason:'REVOKED'});
  assert.deepEqual([await load(),await load(false)],[alone,other]);
  // Only the stocks of the fixed list.
  remove(folder(SL));
  put('prism-live-000660/'+day+'/status.json',{});
  assert.deepEqual(await load(),alone);
});

test('each stock shows its own numbers and its own reason, and the choice survives the refresh',async t=>{
  const {load,waiting,holding}=setup(t);
  waiting(OCI);
  waiting(SL);
  const live=await load(), p=open(live);
  assert.deepEqual(live.others.map(row=>[row.ticker,row.name,row.run.status.policy,row.run.evidence.consent.share,row.run.feed.price]),[[SL,'에스엘','r6',50,49500]]);
  assert.deepEqual(p.buttons().map(el=>el.textContent),['OCI홀딩스 200일 평균 아래 오늘 손익 0원','에스엘 200일 평균 아래 오늘 손익 0원']);
  assert.match(p.card().textContent,/OCI홀딩스 자동매매.*200일 평균보다 높지 않아 오늘은 새로 사지 않습니다.*99,000원.*기준가 100,000원/s);
  const kept=p.button('에스엘');
  kept.onclick();
  assert.match(p.card().textContent,/에스엘 자동매매.*200일 평균보다 높지 않아 오늘은 새로 사지 않습니다.*49,500원.*기준가 50,000원/s);
  assert.match(p.card().textContent,/prism-swing live revoke 에스엘/);
  assert.doesNotMatch(p.card().textContent,/99,000|100,000원/);
  assert.ok(p.card().all().filter(el=>el.tag==='a').every(el=>el.href==='#/agentic-decision/'+SL));
  holding(OCI);
  holding(SL,{gain:-150000});
  await p.next(await load());
  assert.equal(p.button('에스엘'),kept);
  assert.deepEqual(p.buttons().map(el=>[el.textContent,el.attrs['aria-pressed'],el.attrs['data-tone']]),
    [['OCI홀딩스 보유 중 오늘 손익 +40,000원','false','held'],['에스엘 보유 중 오늘 손익 -130,000원','true','held']]);
  assert.match(p.card().textContent,/에스엘 자동매매.*20주.*평균 48,500원.*-130,000원/s);
  // An answer without the chosen stock falls back to OCI and comes back with it.
  await p.next({run:(await load()).run});
  assert.match(p.card().textContent,/OCI홀딩스 자동매매/);
  assert.equal(p.buttons().length,0);
  await p.next(await load());
  assert.match(p.card().textContent,/에스엘 자동매매/);
  await settle();
  assert.match(p.list().textContent,/^관심종목 OCI홀딩스 실전 R6 · 운용 중.*에스엘 실전 R6 · 운용 중.*삼성전자 모의투자만/s);
});

test('under an approved R10 the common limit names the shares that stay, also before the first buy',async t=>{
  const {load,holding,waiting}=setup(t);
  holding(OCI);
  waiting(SL,{policy:'r10'});
  const live=await load(), p=open(live);
  assert.equal(live.total.keeps,true);
  assert.match(p.card().textContent,/A1 공격형, R10, H1K20으로 산 주식은 그대로 두고/);
  waiting(SL);
  assert.equal((await load()).total.keeps,undefined);
});

test('the common limit is the sum of all, the own result stays a number',async t=>{
  const {load,holding,waiting}=setup(t);
  holding(OCI);
  holding(SL,{gain:-150000});
  const live=await load(), p=open(live);
  assert.deepEqual(live.total,{tickers:[OCI,SL],left:[],complete:true,sum:-90000,limit:1000000,hit:false});
  assert.equal(p.head().textContent,'두 종목 합계 -0.9% · 누적 한도 -10%까지 9.1%p');
  assert.match(p.card().textContent,/누적 손익 \+40,000원/);
  assert.match(p.card().textContent,/누적 손실 한도 910,000원 남음.*두 종목 합계 -90,000원 · 한도 1,000,000원 · 여기에 닿으면 모든 종목/s);
  waiting(SEC,{pnl:{realized:-300000,unrealized:0,day:0,total:-300000}});
  await p.next(await load());
  assert.equal(p.head().textContent,'세 종목 합계 -3.9% · 누적 한도 -10%까지 6.1%p');
  // Another base has its own limit: Samsung keeps its own meter, and the sum leaves it out.
  waiting(SEC,{limits:{dayLoss:1,totalLoss:2000000,hit:null}});
  await p.next(await load());
  assert.equal(p.head().textContent,'두 종목 합계 -0.9% · 누적 한도 -10%까지 9.1%p');
  p.button('삼성전자').onclick();
  assert.match(p.card().textContent,/누적 손실 한도 2,000,000원/);
  assert.doesNotMatch(p.card().textContent,/종목 합계/);
  const text=change=>totalText({tickers:[OCI,SL],left:[],complete:true,limit:1000000,hit:false,...change});
  assert.equal(text({sum:120000}),'두 종목 합계 +1.2% · 누적 한도 -10%까지 11.2%p');
  assert.equal(text({sum:-300}),'두 종목 합계 0.0% · 누적 한도 -10%까지 10.0%p');
  assert.equal(text({sum:-1000000}),'두 종목 합계 -10.0% · 누적 한도 -10%에 닿았습니다');
  assert.equal(text({sum:-900000,hit:true}),'두 종목 합계가 누적 한도 -10%에 닿았습니다');
});

test('a part of the sum that is missing, old or doubtful makes the sum unknown and never 0',async t=>{
  const {load,holding,waiting,remove,put,clock,status}=setup(t), file=folder(SL)+'/'+day+'/status.json';
  holding(OCI);
  const unknown=async why=>{
    const live=await load();
    assert.deepEqual([live.total.complete,live.total.sum],[false,null],why);
    const p=open(live);
    assert.equal(p.head().textContent,'두 종목 합계를 확인하는 중입니다',why);
    assert.match(p.card().textContent,/누적 손실 한도 확인 중.*두 종목의 합계를 확인하는 중입니다/s,why);
  };
  holding(SL,{status:{pnl:{realized:0,unrealized:null,day:null,total:null}}});
  await unknown('no price');
  holding(SL,{status:{at:at('10:26')}});
  await unknown('four minutes old');
  holding(SL,{status:{lastReconcile:{at:at('10:29'),ok:false}}});
  await unknown('mismatch');
  holding(SL,{status:{limits:{dayLoss:null,totalLoss:null,hit:null},pnl:{}}});
  await unknown('failing');
  put(file,'{');
  await unknown('damaged');
  remove(file);
  await unknown('no status');
  // Before the open: yesterday's last price counts, an older or an earlier one does not.
  clock('08:30');
  remove(folder(SL)+'/'+day);
  remove(folder(OCI)+'/'+day);
  const old=(ticker,date,time,change)=>put(folder(ticker)+'/'+date+'/status.json',{...status(ticker,change),date,at:date+'T'+time+':00+09:00'});
  const held={position:{qty:1,avg:1000,stage:1,stopPrice:null,day:1},pnl:{realized:0,unrealized:-1000,day:-1000,total:-1000}};
  old(OCI,before,'15:32');
  old(SL,before,'15:32',held);
  assert.equal((await load()).total.sum,-1000);
  old(SL,before,'13:00',held);
  assert.equal((await load()).total.complete,false);
  remove(folder(SL)+'/'+before);
  old(SL,'2027-01-08','15:32',held);
  assert.equal((await load()).total.complete,false);
  // Without shares an old number is final, but on an open day only for a stock that did not start.
  old(SL,'2027-01-08','15:32',{pnl:{realized:-5000,unrealized:0,day:0,total:-5000}});
  assert.equal((await load()).total.sum,-5000);
  clock('10:30');
  waiting(OCI);
  assert.equal((await load()).total.complete,false);
  put(folder(SL)+'/'+day+'/preflight.json',{version:1,date:day,at:at('08:50'),decision:'NO_GO',checks:[{id:'stock',ok:false,reason:'거래 정지'}]});
  assert.equal((await load()).total.sum,-5000);
});

test('a stock that has left still counts in the common limit, without a card of its own',async t=>{
  const {load,waiting,approval,put,status}=setup(t);
  waiting(OCI);
  put(folder(SL)+'/2027-01-08/status.json',{...status(SL,{pnl:{realized:-200000,unrealized:0,day:0,total:-200000}}),date:'2027-01-08',at:'2027-01-08T15:32:00+09:00'});
  approval(SL,{event:'INVALIDATED',at:at('08:00'),revokedAt:at('08:00'),dailyAt:null,verifiedAt:null,reason:'REVOKED'});
  const live=await load(), p=open(live);
  assert.equal(live.others,undefined);
  assert.equal(p.head().textContent,'두 종목 합계 -2.0% · 누적 한도 -10%까지 8.0%p (정리한 에스엘 포함)');
  assert.match(p.card().textContent,/누적 손실 한도 800,000원 남음/);
  // Ended by the loss limit it stays in sight until the owner decides.
  approval(SL,{event:'INVALIDATED',at:at('08:00'),revokedAt:at('08:00'),dailyAt:null,verifiedAt:null,reason:'TOTAL_LOSS'});
  assert.deepEqual((await load()).others.map(row=>row.ticker),[SL]);
});

test('a connection that is lost for minutes makes the sum unknown on the page',async t=>{
  const {load,waiting,clock}=setup(t);
  waiting(OCI);
  waiting(SL);
  const p=open(await load());
  assert.match(p.head().textContent,/^두 종목 합계 0\.0%/);
  clock('10:34');
  await p.next(null);
  assert.equal(p.head().textContent,'두 종목 합계를 확인하는 중입니다');
  assert.ok(p.buttons().every(el=>/확인 필요 오늘 손익 확인 중/.test(el.textContent)));
});

test('an untrusted reader gets no amount, quantity or result of any stock',async t=>{
  const {load,holding,approval,put,status}=setup(t), order={side:'buy',stage:3,limit:47000,qty:7,filled:0,state:'open'};
  holding(OCI);
  holding(SL,{gain:-150000,status:{openOrders:[order],halt:{reason:'20주가 남았습니다.',at:at('10:12')},mode:'HALTED',armed:false}});
  const live=await load(false), [{run}]=live.others;
  assert.equal('total' in live,false);
  assert.deepEqual(Object.keys(run.status).sort(),Object.keys(live.run.status).sort());
  for(const one of [live.run,run]) {
    assert.equal(one.restricted,true);
    for(const key of ['position','openOrders','pnl','limits','capitalCap','lastReconcile','unsold']) assert.equal(key in one.status,false,key);
    for(const key of ['funding','sold','record']) assert.equal(key in one,false,key);
    assert.equal('held' in one.plan,false);
  }
  assert.doesNotMatch(JSON.stringify(live),/130000|40000|5000000|1000000|48500|20주|47000,"qty"/);
  const p=open(live);
  assert.deepEqual(p.buttons().map(el=>el.textContent),['OCI홀딩스 운용 중','에스엘 정지']);
  p.button('에스엘').onclick();
  assert.match(p.card().textContent,/보유 내역, 손익과 상세 사유를 표시하지 않습니다/);
  assert.doesNotMatch(p.ui.content.textContent,/누적 손익|주식을 파는 주문|합계|20주/);
  // A stock that is listed only for its shares would tell of them.
  const root=folder(SEC);
  put(root+'/'+before+'/status.json',{...status(SEC,{position:{qty:3,avg:80000,stage:1,stopPrice:null,day:1}}),date:before,at:before+'T15:32:00+09:00'});
  approval(SEC,{event:'INVALIDATED',at:at('08:00'),revokedAt:at('08:00'),dailyAt:null,verifiedAt:null,reason:'REVOKED'});
  assert.deepEqual((await load(false)).others.map(row=>row.ticker),[SL]);
  assert.deepEqual((await load()).others.map(row=>row.ticker),[SL,SEC]);
});

test('a damaged, linked or foreign folder of one stock is refused and leaves the card of OCI alone',async t=>{
  const {load,waiting,put,remove,root}=setup(t), file=folder(SL)+'/'+day+'/status.json';
  waiting(OCI);
  const {run}=await load();
  const refused=async why=>{
    const live=await load();
    assert.deepEqual(live.run,run,why);
    assert.deepEqual(live.others.map(row=>[row.ticker,row.run.status.state]),[[SL,'invalid']],why);
    const p=open(live);
    assert.match(p.button('에스엘').textContent,/확인 필요 오늘 손익 확인 안 됨/,why);
    assert.match(p.card().textContent,/OCI홀딩스 자동매매.*지금 하실 일은 없습니다/s,why);
  };
  for(const [why,value] of [['text','{'],['ticker',{version:1,date:day,at:at('10:30'),mode:'LIVE',ticker:OCI}]]) {
    waiting(SL);
    put(file,value);
    await refused(why);
  }
  waiting(SL);
  chmodSync(join(root,file),0o644);
  await refused('open to others');
  remove(file);
  symlinkSync(join(root,folder(OCI),day,'status.json'),join(root,file));
  await refused('linked file');
  remove(folder(SL));
  symlinkSync(join(root,folder(OCI)),join(root,folder(SL)));
  await refused('linked folder');
  remove(folder(SL));
  put(folder(SL),'a file');
  await refused('no folder');
  // The folder of another user.
  remove(folder(SL));
  waiting(SL);
  const uid=process.getuid();
  t.mock.method(process,'getuid',()=>uid+1);
  const own=(await load()).others[0].run;
  assert.deepEqual([own.status.state,own.preflight.state,own.evidence.consent.state],['invalid','invalid','invalid']);
});

test('a stock that needs a look is marked on its button while another one is open',async t=>{
  const {load,holding,waiting}=setup(t);
  waiting(OCI);
  for(const [change,word,tone] of [[{mode:'HALTED',armed:false,halt:{reason:'주문 결과를 모릅니다.',at:at('10:12')}},'정지','bad'],
    [{lastReconcile:{at:at('10:29'),ok:false}},'잔고 불일치','warn'],[{openOrders:[{side:'buy',stage:3,limit:1000,qty:2,filled:0,state:'unknown'}]},'주문 확인 필요','warn'],
    [{openOrders:null},'주문 확인 필요','warn'],[{at:at('10:20')},'확인 필요','warn'],[{buyBlocks:['OTHER_RECORD']},'확인 필요','warn'],
    [{limits:{dayLoss:250000,totalLoss:1000000,hit:'DAY'}},'손실 한도 도달','warn'],[{},'보유 중','held']]) {
    holding(SL,{status:change});
    const p=open(await load()), el=p.button('에스엘');
    assert.match(p.card().textContent,/OCI홀딩스 자동매매/);
    assert.match(el.textContent,new RegExp('^에스엘 '+word));
    assert.equal(el.attrs['data-tone'],tone,word);
  }
  const word=async change=>{ waiting(SL,change); return stockBadge((await load()).others[0].run,Date.now()).word; };
  assert.equal(await word({buyBlocks:[]}),'주문 대기');
  assert.equal(await word({buyBlocks:['DECISION']}),'매수 쉼');
});

test('an unread record of another stock is told in words',async t=>{
  const {load,holding}=setup(t);
  holding(OCI,{status:{buyBlocks:['OTHER_RECORD']}});
  for(const trusted of [true,false]) {
    const {run}=await load(trusted), view=liveView(run,Date.now());
    assert.deepEqual(run.status.buyBlocks,['OTHER_RECORD']);
    assert.match(view.warnings.join(),/다른 종목의 거래 기록을 읽지 못해 새로 사지 않습니다\. 가진 것을 파는 일은 그대로 합니다\./);
    assert.match(view.mode.text,/^새 매수를 멈췄습니다/);
  }
});

test('a day without buying of one stock is told on its card, a common one on every card',async t=>{
  const {load,waiting,clock}=setup(t), next='2027-01-13', keep={...events};
  t.after(()=>Object.assign(events,keep));
  waiting(OCI);
  waiting(SL);
  const cards=async()=>{
    const live=await load(), p=open(live), oci=p.card().textContent;
    p.button('에스엘').onclick();
    return [[live.run.calendar.noBuy,oci],[live.others[0].run.calendar.noBuy,p.card().textContent]];
  };
  clock('15:40');
  Object.assign(events,{noBuyDates:{},stocks:{[SL]:{noBuyDates:{[next]:'배당락일입니다. 더 긴 설명.'}}}});
  let [[oci,ociText],[sl,slText]]=await cards();
  assert.deepEqual([oci,sl],[{},{[next]:'배당락일입니다.'}]);
  assert.match(ociText,/다음 일정 01\/13\(수\) 08:20 AI가 매수 가격을 정합니다\./);
  assert.match(slText,/다음 일정 01\/13\(수\) 배당락일입니다\. 장은 열리지만 새로 사지 않습니다\./);
  // The reason of the common day is the one that the pre-open check and the message give, too.
  events.noBuyDates={[next]:'연말입니다. 더 긴 설명.'};
  [[oci],[sl]]=await cards();
  assert.deepEqual([oci,sl],[{[next]:'연말입니다.'},{[next]:'연말입니다.'}]);
  // A day that was decided after the approval is told in the same way. noBuyDates comes first when both have it.
  const own={noBuyDates:{},laterNoBuyDates:{[next]:'나중에 정한 날입니다. 더 긴 설명.'}};
  Object.assign(events,{noBuyDates:{},laterNoBuyDates:{},stocks:{[SL]:own}});
  [[oci,ociText],[sl,slText]]=await cards();
  assert.deepEqual([oci,sl],[{},{[next]:'나중에 정한 날입니다.'}]);
  assert.match(ociText,/다음 일정 01\/13\(수\) 08:20 AI가 매수 가격을 정합니다\./);
  assert.match(slText,/다음 일정 01\/13\(수\) 나중에 정한 날입니다\. 장은 열리지만 새로 사지 않습니다\./);
  events.laterNoBuyDates={[next]:'모두 쉬는 날입니다. 더 긴 설명.'};
  [[oci],[sl]]=await cards();
  assert.deepEqual([oci,sl],[{[next]:'모두 쉬는 날입니다.'},{[next]:'모두 쉬는 날입니다.'}]);
  own.noBuyDates={[next]:'배당락일입니다.'};
  [[oci],[sl]]=await cards();
  assert.deepEqual([oci,sl],[{[next]:'모두 쉬는 날입니다.'},{[next]:'배당락일입니다.'}]);
  // Without a list the page still opens.
  for(const name of ['stocks','noBuyDates','laterNoBuyDates']) delete events[name];
  [[oci],[sl]]=await cards();
  assert.deepEqual([oci,sl],[{},{}]);
});

test('the label of a stock comes from its own run',async t=>{
  const {load,waiting,holding}=setup(t);
  waiting(OCI);
  holding(SL,{status:{mode:'HALTED',armed:false,halt:{reason:'멈춤',at:at('10:12')}}});
  const {run,others}=await load();
  assert.deepEqual([OCI,SL,SEC].map(ticker=>executionLabel(ticker,run,others)),['실전 R6 · 운용 중','실행기 정지','모의투자만']);
});

test('the decision page of a live stock shows its own plans and its own second answer',async t=>{
  const {env,waiting,put}=setup(t);
  waiting(OCI);
  waiting(SL);
  const file='prism-watchlist/'+SL+'/forward/morning/'+day+'/plan.json', extra={date:day,ticker:SL,mode:'PAPER_ONLY',decisionEligible:false,
    completed:at('08:12'),decisionModel:{model:'gpt-6.3-astra',effort:'low'},answer:{action:'AVOID',risk:'HIGH',rationale:'에스엘만의 이유',warning:'주의'}};
  put(file,extra);
  const days=await decisionDays(env,Date.now(),SL);
  assert.deepEqual([days[0].date,days[0].plan.anchor,days[0].plan.stages.length,days[0].extra.action],[day,50000,5,'AVOID']);
  assert.equal((await decisionDays(env,Date.now()))[0].extra.state,'missing');
  const ui=page();
  renderDecision({view:'agentic-decision',ticker:SL,today:day,traded:true,days},ui);
  assert.match(ui.content.textContent,/새 매수 막음 아침 추가 확인이 매수 금지라서.*49,000원.*에스엘 시험용 이유입니다.*가격만 본 다른 AI/s);
  assert.doesNotMatch(ui.content.textContent,/08:40|실전 주문을 하지 않습니다|장전 작업 상태/);
  put(file,{...extra,ticker:SEC});
  assert.equal((await decisionDays(env,Date.now(),SL))[0].extra.state,'invalid');
});

test('the symbol page and the routes read the folder of the asked stock',async t=>{
  const {env,root,waiting,holding,put,remove}=setup(t);
  put('prism-watchlist/symbols.json',names);
  waiting(OCI);
  holding(SL);
  const ask=async(ticker,trusted=true)=>(await symbolChart(env.PRISM_WATCH_ROOT,new URLSearchParams({ticker}),{env,trusted,now:Date.now()})).body.live;
  const own=await ask(SL);
  assert.deepEqual([own.book.fills.map(f=>f.price),own.position.qty,own.plan.anchor,own.plan.held],[[49000,48000],20,50000,true]);
  assert.deepEqual((await ask(OCI)).book.fills,[]);
  assert.equal(await ask(SEC),null);
  const other=await ask(SL,false);
  assert.equal(other.restricted,true);
  for(const key of ['position','pnl','book','days']) assert.equal(key in other,false,key);

  const keep={...process.env}, server=createLocalDashboardServer().listen(0,'127.0.0.1');
  t.after(()=>{ server.close(); for(const key of Object.keys(env)) if(keep[key]===undefined) delete process.env[key]; else process.env[key]=keep[key]; });
  Object.assign(process.env,env);
  await once(server,'listening');
  const get=async(query,headers={'sec-fetch-site':'same-origin'})=>
    (await fetch('http://127.0.0.1:'+server.address().port+'/api/gui/v1/snapshot?view='+query,{headers})).json();
  const {live}=await get('live-status');
  assert.deepEqual([live.run.record.from,live.others[0].run.record.from],[null,day]);
  assert.equal('record' in (await get('live-status',{})).live.others[0].run,false);
  const decision=await get('agentic-decision&ticker='+SL), paper=await get('agentic-decision&ticker='+SEC);
  assert.deepEqual([decision.traded,decision.days[0].plan.anchor],[true,50000]);
  assert.deepEqual(['traded' in paper,'days' in paper],[false,false]);
  remove(folder(SL));
  symlinkSync(join(root,folder(OCI)),join(root,folder(SL)));
  assert.deepEqual(await ask(SL),{state:'invalid'});
});

// ---- the live account beside the finished tests ----
const eve='2027-01-08', stamp=(date,time)=>date+'T'+time+':00+09:00';
// One evening record of a stock: the total and the result of that day.
const evening=({put,status},ticker,date,total,dayGain,change={})=>put(folder(ticker)+'/'+date+'/status.json',status(ticker,{date,at:stamp(date,'15:32'),policy:'r7',
  lastReconcile:{at:stamp(date,'15:31'),ok:true},pnl:{realized:total,unrealized:0,day:dayGain,total},...change}));
const allow=({approval},ticker,change)=>approval(ticker,{policy:'r7',standingAt:stamp('2027-01-07','19:30'),...change});
const percents=sofar=>sofar.days.map(row=>[row.date,row.percent===null?null:Math.round(row.percent*1e6)/1e6]);

test('the way is one of the four tests only when every approval fits it exactly',async t=>{
  const s=setup(t), way=async()=>{ const {sofar}=await s.load(); return [sofar.approved,sofar.way]; };
  s.feed();
  allow(s,OCI);
  allow(s,SL);
  assert.deepEqual(await way(),[2,'R7_TWO']);
  for(const [change,want] of [[{share:40},[2,null]],[{policy:'r6'},[2,null]],[{share:null},[2,null]],[{event:'INVALIDATED',reason:'REVOKED',at:at('09:00'),revokedAt:at('09:00')},[1,'R7_HALF']],
    [{policy:'r9'},[null,null]],[{version:2},[null,null]]]) {
    allow(s,SL,change);
    assert.deepEqual(await way(),want,JSON.stringify(change));
  }
  allow(s,SL,{policy:'r6'});
  allow(s,OCI,{policy:'r6'});
  assert.deepEqual(await way(),[2,'R6_TWO']);
  allow(s,SEC,{policy:'r6'});
  assert.deepEqual(await way(),[3,null]);
  for(const ticker of [SL,SEC]) s.remove(folder(ticker));
  for(const [change,want] of [[{share:50},'R7_HALF'],[{share:null},null],[{share:75},null],[{policy:'r5',share:null},'R5_ALL'],[{policy:'r5',share:50},null],[{policy:'r6',share:50},null]]) {
    allow(s,OCI,change);
    assert.deepEqual(await way(),[1,want],JSON.stringify(change));
  }
  allow(s,OCI,{event:'INVALIDATED',reason:'TOTAL_LOSS',at:at('09:00'),revokedAt:at('09:00')});
  const {sofar}=await s.load();
  assert.deepEqual([sofar.approved,sofar.revoked,sofar.way,sofar.from],[0,true,null,null]);
  assert.equal((await s.load(false)).sofar,undefined);
});

test('the account counts from the first session of the approval, and its zero is the result before that session',async t=>{
  const s=setup(t,'16:30');
  allow(s,OCI);
  allow(s,SL,{standingAt:stamp(eve,'17:00')});
  // Another policy, a practice day, a day without a session and the evening before the approval are not its first day.
  evening(s,OCI,'2027-01-06',-300000,-300000,{policy:'r5'});
  evening(s,OCI,'2027-01-07',-400000,-100000);
  evening(s,SL,eve,90000,90000);
  evening(s,OCI,eve,0,0,{pnl:{realized:null,unrealized:null,day:null,total:null},limits:{dayLoss:null,totalLoss:null,hit:null},armed:false});
  assert.deepEqual([(await s.load()).sofar.started,(await s.load()).sofar.from],[false,null]);
  // OCI starts one day earlier. The new approval began its total again at 0, so the old -400000 is no part of it.
  evening(s,OCI,eve,50000,50000);
  evening(s,OCI,before,70000,20000);
  evening(s,SL,before,-40000,-40000,{mode:'DRY_RUN'});
  assert.equal((await s.load()).sofar.started,false);
  evening(s,SL,before,-40000,-40000);
  evening(s,OCI,day,30000,-40000);
  evening(s,SL,day,-60000,-20000);
  let {sofar}=await s.load();
  // The account is ten times the limit: 10000000. 11 Jan: +20000-40000, 12 Jan: -20000-60000.
  assert.deepEqual([sofar.started,sofar.from,sofar.sessions,percents(sofar),sofar.ended,sofar.wins],[true,before,2,[[before,-.2],[day,-.8]],0,0]);

  // What cannot be trusted is null, and only on its own day.
  const last=async()=>percents((await s.load()).sofar);
  evening(s,SL,day,-60000,-20000,{lastReconcile:{at:stamp(day,'15:31'),ok:false}});
  assert.deepEqual(await last(),[[before,-.2],[day,null]]);
  evening(s,SL,day,-60000,-20000,{limits:{dayLoss:1,totalLoss:900000,hit:null}});
  assert.deepEqual(await last(),[[before,-.2],[day,null]]);
  s.put(folder(SL)+'/'+day+'/status.json','{broken');
  assert.deepEqual(await last(),[[before,-.2],[day,null]]);
  // No record at all: nothing ran. Without shares the result stays, with shares nobody knows.
  s.remove(folder(SL)+'/'+day);
  assert.deepEqual(await last(),[[before,-.2],[day,-.6]]);
  const held={position:{qty:10,avg:1000,stage:1,stopPrice:900,day:1}};
  evening(s,SL,before,-40000,-40000,held);
  assert.deepEqual(await last(),[[before,-.2],[day,null]]);
  // A record that ended in the middle of a day says nothing about the close.
  evening(s,SL,before,-40000,-40000,{...held,at:stamp(before,'11:00'),lastReconcile:{at:stamp(before,'10:59'),ok:true}});
  evening(s,SL,day,-60000,-20000);
  assert.deepEqual(await last(),[[before,null],[day,-.8]]);
  // Without the zero nothing can be compared. An unreadable day before the first one leaves the start unknown.
  evening(s,SL,before,-40000,null);
  assert.deepEqual(await last(),[[before,null],[day,null]]);
  s.put(folder(SL)+'/'+before+'/status.json','{broken');
  ({sofar}=await s.load());
  assert.deepEqual([sofar.started,sofar.from,sofar.days],[null,null,null]);
});

test('an old record of today is unknown while the market is open, and a folder made before the opening is no session yet',async t=>{
  const s=setup(t,'08:40');
  s.approval(OCI,{event:'STANDING',at:stamp('2027-01-07','19:30'),policy:'r7',share:50,standingAt:stamp('2027-01-07','19:30'),dailyAt:null,verifiedAt:null});
  evening(s,OCI,before,-20000,-20000);
  s.put(folder(OCI)+'/'+day+'/preflight.json','{}');
  const now=async()=>percents((await s.load()).sofar);
  assert.deepEqual(await now(),[[before,-.2]]);
  s.clock('09:01');
  assert.deepEqual(await now(),[[before,-.2],[day,-.2]]);
  s.put(folder(OCI)+'/'+day+'/status.json',s.status(OCI,{policy:'r7',pnl:{realized:0,unrealized:-50000,day:-30000,total:-50000}}));
  s.clock('10:31');
  assert.deepEqual(await now(),[[before,-.2],[day,-.5]]);
  s.clock('10:40');
  assert.deepEqual(await now(),[[before,-.2],[day,null]]);
});

test('finished trades are counted from the same ledger after the start, and a past day is read once',async t=>{
  const s=setup(t,'16:30');
  allow(s,OCI);
  const trade=(date,sell,more=[])=>s.put(folder(OCI)+'/'+date+'/events.jsonl',[{type:'session',at:stamp(date,'08:52'),date,policy:'r7',fee:.001,tax:0,position:null},
    {type:'intent',at:stamp(date,'09:05'),id:'b',side:'buy',stage:1,limit:1000,qty:10},{type:'fill',at:stamp(date,'09:06'),id:'b',filled:10,amount:10000},
    {type:'intent',at:stamp(date,'10:05'),id:'s',side:'sell',limit:sell,qty:10,reason:'TARGET'},{type:'fill',at:stamp(date,'10:06'),id:'s',filled:10,amount:sell*10},...more]
    .map((e,i)=>({seq:i+1,book:'LIVE/r5',...e})));
  for(const date of ['2027-01-07',eve,before,day]) evening(s,OCI,date,0,0);
  trade('2027-01-07',1200);
  trade(eve,1100);
  trade(before,1001);       // a gain before the costs only
  const count=async()=>{ const {sofar}=await s.load(); return [sofar.from,sofar.ended,sofar.wins]; };
  assert.deepEqual(await count(),[eve,2,1]);
  // Shares of the time before: their trade ends after the start and is left out, also when it gains.
  const kept=(date,rows)=>s.put(folder(OCI)+'/'+date+'/events.jsonl',[{type:'session',date,policy:'r7',fee:.001,tax:0,position:null},...rows].map((e,i)=>({seq:i+1,book:'LIVE/r5',at:stamp(date,'09:0'+i),...e})));
  const buy=[{type:'intent',id:'o',side:'buy',stage:1,limit:1000,qty:10},{type:'fill',id:'o',filled:10,amount:10000}], sell=[{type:'intent',id:'p',side:'sell',limit:1200,qty:10,reason:'TARGET'},{type:'fill',id:'p',filled:10,amount:12000}];
  kept('2027-01-07',buy);
  kept(eve,sell);
  assert.deepEqual(await count(),[eve,1,0]);
  kept(eve,[...sell,...buy.map(e=>({...e,id:'q'}))]);      // a new trade after it counts when it ends
  kept(before,sell);
  assert.deepEqual(await count(),[eve,1,1]);
  s.put(folder(OCI)+'/'+day+'/events.jsonl','broken\n');
  assert.deepEqual(await count(),[eve,null,null]);
  s.remove(folder(OCI)+'/'+day+'/events.jsonl');

  // The same time and size: the saved value counts, whatever the file holds. Another time: it is read again.
  const file=join(s.root,folder(OCI),eve,'status.json'), body=JSON.stringify(s.status(OCI,{date:eve,at:stamp(eve,'15:32'),policy:'r7',lastReconcile:{at:stamp(eve,'15:31'),ok:true}}));
  writeFileSync(file,body);
  utimesSync(file,1e9,1e9);
  assert.equal((await s.load()).sofar.from,eve);
  writeFileSync(file,'x'.repeat(body.length));
  utimesSync(file,1e9,1e9);
  assert.equal((await s.load()).sofar.from,eve);
  utimesSync(file,1e9,1e9+1);
  assert.equal((await s.load()).sofar.started,null);
});

test('more than 120 folders lose no finished trade',async t=>{
  const s=setup(t,'16:30'), dates=Array.from({length:130},(_,i)=>new Date(Date.parse('2026-08-20')+i*86400000).toISOString().slice(0,10));
  allow(s,OCI,{standingAt:stamp('2026-08-19','19:30')});
  dates.forEach((date,i)=>{
    evening(s,OCI,date,0,0);
    if(i<2) s.put(folder(OCI)+'/'+date+'/events.jsonl',[{type:'session',fee:0,tax:0,policy:'r7',position:null},{type:'intent',id:'a'+i,side:i?'sell':'buy',limit:1000,qty:1},
      {type:'fill',id:'a'+i,filled:1,amount:i?1100:1000}].map((e,n)=>({seq:n+1,book:'LIVE/r5',at:stamp(date,'09:0'+n),...e})));
  });
  const {sofar}=await s.load();
  assert.deepEqual([sofar.from,sofar.sessions,sofar.ended,sofar.wins],[dates[0],130,1,1]);
});

const sessions=(n,percent)=>Array.from({length:n},(_,i)=>({date:new Date(Date.parse('2026-12-28')+i*86400000).toISOString().slice(0,10),percent:i===n-1?percent:0}));
const running=(n,percent,more)=>({approved:2,revoked:false,way:'R7_TWO',started:true,from:'2026-12-28',sessions:n,days:sessions(n,percent),ended:0,wins:0,...more});

test('the words follow the place of the account in the test, up to the very edge',()=>{
  const head=(n,x,more,lost)=>rangeWords(running(n,x,more),lost).head, i=testDays.indexOf(20), {low,q1,q3,high}=ranges.R7_TWO, e=[low,q1,q3,high].map(list=>list[i]);
  const calm=' 시험에서 가장 흔하던 범위 안입니다.', seen=' 시험에서 볼 수 있던 범위 안입니다.', under=' 시험에서는 100계좌 가운데 5계좌도 되지 않던 낮은 값입니다. 주문이 제대로 나갔는지 확인할 때입니다.',
    over=' 시험에서 드물던 높은 값입니다. 솜씨라고 보기에는 이릅니다.', near=(x,step)=>Number((x+step).toFixed(2));
  for(const [x,text] of [[near(e[0],-.01),under],[e[0],seen],[near(e[1],-.01),seen],[e[1],calm],[e[2],calm],[near(e[2],.01),seen],[e[3],seen],[near(e[3],.01),over]])
    assert.equal(head(20,x),'20거래일째 '+(x>0?'+':'')+x.toFixed(2)+'%입니다.'+text);
  assert.equal(rangeWords(running(20,near(e[0],-.01))).tone,'warn');
  assert.equal(rangeWords(running(20,e[0])).tone,'');
  assert.equal(head(1,-.001),'1거래일째 0.00%입니다.'+calm);
  const unsure='지금 성적을 확인하지 못해 견주지 않았습니다.';
  for(const text of [head(20,null),head(20,0,{},true),head(20,0,{started:null}),rangeWords({approved:null}).head,rangeWords(undefined).head]) assert.equal(text,unsure);
  assert.match(head(246,0),/^246거래일째 0\.00%입니다\. 시험에서 가장 흔하던/);
  assert.equal(head(247,1),'247거래일째 +1.00%입니다. 시험은 246거래일까지라 더는 견주지 않습니다.');
  assert.equal(rangeWords(running(247,1)).way,undefined);
  assert.equal(head(247,null),'지금 성적을 확인하지 못했습니다. 시험은 246거래일까지라 더는 견주지 않습니다.');
  assert.deepEqual(rangeWords({approved:1,way:null}),{head:'지금 방식과 비중으로 치른 시험이 없어 견주지 않습니다.',lines:[]});
  assert.equal(rangeWords({approved:0,revoked:true,way:null,started:false}).head,'지금 승인된 종목이 없어 견주지 않습니다.');

  const start='시험에서는 100계좌 가운데 90계좌가 20거래일째 -1.9%와 +2.3% 사이, 60거래일째 -3.6%와 +4.4% 사이에 있었습니다. 처음 끝난 매매는 100계좌 가운데 88~90계좌에서 손실이었고, 처음 다섯 번이 모두 손실인 계좌도 38~43계좌였습니다.';
  for(const sofar of [{approved:0,way:null,started:false},{approved:2,way:'R7_TWO',started:false}]) {
    const view=rangeWords(sofar);
    assert.deepEqual([view.head,view.lines,view.days],['아직 시작 전입니다. 시작하면 시험 계좌들과 나란히 보여 드립니다.',[start],[]]);
    assert.match(view.small,/^시험은 2008~2019년과 .*범위를 벗어납니다\.$/);
  }
  // Straight between two days of the table.
  assert.ok(Math.abs(rangeAt('R7_TWO','low',22)-(low[i]+(low[i+1]-low[i])*2/5))<1e-9);
  assert.deepEqual([rangeAt('R7_TWO','low',0),rangeAt('R7_TWO','low',247),rangeAt('R7_TWO','low',246)],[null,null,low.at(-1)]);
});

test('the trades that ended are compared with the same number of trades of the tests',()=>{
  const line=(more,n=20)=>rangeWords(running(n,0,more)).lines[1], {wins}=ranges.R7_TWO;
  assert.equal(rangeWords(running(20,0)).lines[0],'이날 시험 계좌 100개 가운데 90개는 -1.94%와 +2.28% 사이에 있었습니다.');
  // Both tests are told, and one number when they agree.
  for(const [n,way,text] of [[1,'R7_TWO','9~19'],[20,'R7_TWO','89~96'],[60,'R7_TWO','100'],[1,'R6_TWO','7']])
    assert.equal(line({way},n),'끝난 매매는 아직 없습니다. 이날까지 한 번이라도 산 시험 계좌는 100개 가운데 '+text+'개였습니다.');
  assert.equal(line({ended:5,wins:0}),'끝난 매매 5번이 모두 손실이었습니다. 시험에서도 100계좌 가운데 38~43계좌가 그랬습니다.');
  assert.equal(line({ended:1,wins:0}),'끝난 매매 1번이 손실이었습니다. 시험에서도 100계좌 가운데 88~90계좌가 그랬습니다.');
  assert.equal(line({ended:15,wins:2}),'끝난 매매 15번 가운데 2번 이겼습니다. 시험에서도 100계좌 가운데 41~53계좌는 이만큼이거나 이보다 적게 이겼습니다.');
  // From half of the accounts on, the other side is told.
  assert.equal(line({ended:15,wins:3}),'끝난 매매 15번 가운데 3번 이겼습니다. 시험에서 이만큼이거나 이보다 많이 이긴 계좌는 100개 가운데 47~59개였습니다.');
  assert.equal(line({ended:1,wins:1}),'끝난 매매 1번 가운데 1번 이겼습니다. 시험에서 이만큼이거나 이보다 많이 이긴 계좌는 100개 가운데 10~12개였습니다.');
  assert.equal(line({ended:5,wins:3}),'끝난 매매 5번 가운데 3번 이겼습니다. 시험에서 이만큼이거나 이보다 많이 이긴 계좌는 100개 가운데 5개였습니다.');
  assert.equal(line({ended:5,wins:5}),'끝난 매매 5번 가운데 5번 이겼습니다. 시험에서 이만큼이거나 이보다 많이 이긴 계좌는 100개 가운데 1개도 되지 않았습니다.');
  // No account of the other way did so badly.
  const r6=wins=>rangeWords(running(20,0,{way:'R6_TWO',ended:15,wins})).lines[1], rare=' 드문 일입니다. 주문이 제대로 나갔는지 확인할 때입니다.';
  assert.equal(r6(0),'끝난 매매 15번이 모두 손실이었습니다. 시험에서 그런 계좌는 100개 가운데 1개도 되지 않았습니다.'+rare);
  assert.equal(r6(1),'끝난 매매 15번 가운데 1번 이겼습니다. 시험에서 이만큼이거나 이보다 적게 이긴 계좌는 100개 가운데 1개도 되지 않았습니다.'+rare);
  assert.equal(r6(4),'끝난 매매 15번 가운데 4번 이겼습니다. 시험에서도 100계좌 가운데 1~2계좌는 이만큼이거나 이보다 적게 이겼습니다.'+rare);
  assert.deepEqual([wins[14][0],wins[13][0]],[[4,4],[5,6]]);
  assert.equal(line({ended:15,wins:0}),'끝난 매매 15번이 모두 손실이었습니다. 시험에서도 100계좌 가운데 4계좌가 그랬습니다. 드문 일입니다. 주문이 제대로 나갔는지 확인할 때입니다.');
  assert.doesNotMatch(line({ended:14,wins:0}),/드문/);
  assert.equal(line({ended:wins.length+1,wins:3}),'끝난 매매 '+(wins.length+1)+'번 가운데 3번 이겼습니다. 이만큼 매매한 시험 계좌가 적어 횟수는 견주지 않습니다.');
  assert.equal(line({ended:null,wins:null}),'끝난 매매는 미확인입니다.');
});

test('the card: one for all stocks, a refresh keeps the open table and the finger, and an unknown day is a gap',async t=>{
  const s=setup(t);
  for(const ticker of [OCI,SL]) { s.waiting(ticker); allow(s,ticker); }
  const live=await s.load(), show=sofar=>({...live,sofar}), p=open(show(running(3,-.2)));
  await settle();
  const card=()=>p.ui.content.children.filter(el=>el.className==='range-panel' && !el.removed), find=name=>card()[0].all().find(el=>el.className===name || el.attrs.class===name);
  const names=p.ui.content.children.filter(el=>!el.removed).map(el=>el.className);
  assert.deepEqual(names,['run-stocks','run-panel','range-panel','symbol-list']);
  assert.match(card()[0].shown,/^시험과 견주기\s+3거래일째 -0\.20%입니다\. 시험에서/);
  p.button('에스엘').onclick();
  assert.equal(card().length,1);
  const svg=card()[0].querySelector('svg'), details=find('range-numbers'), tip=find('range-tip');
  details.open=true;
  svg.getBoundingClientRect=()=>({left:0,top:0,width:340,height:236});
  svg.onpointerdown({clientX:42});
  assert.match(tip.shown,/^1거래일째 · 12\/28/);
  svg.onkeydown({key:'ArrowRight',preventDefault(){}});
  assert.match(tip.shown,/^2거래일째 · 12\/29.*0\.00%.*내 계좌/s);
  await p.next(show(running(3,-.3)));
  assert.match(find('range-head').textContent,/-0\.30%/);
  assert.ok(card()[0].querySelector('svg')===svg && find('range-numbers')===details && details.open && !tip.hidden);
  assert.match(tip.shown,/^2거래일째/);
  assert.equal(find('range-point').attrs.r,'6');

  // No value today: no dot, no word that compares, and the line stops before.
  await p.next(show(running(3,null)));
  assert.equal(find('range-point'),undefined);
  assert.match(card()[0].shown,/^시험과 견주기\s+지금 성적을 확인하지 못해/);
  assert.match(details.textContent,/3일\s+\S+ ~ \S+\s+\S+ ~ \S+\s+미확인/);
  await p.next(show({...running(3,.1),days:[{date:'2026-12-28',percent:.1},{date:'2026-12-29',percent:null},{date:'2026-12-30',percent:.1}]}));
  assert.equal(card()[0].all().filter(el=>el.attrs.class==='range-one').length,2);
  assert.doesNotMatch(JSON.stringify(card()[0].all().map(el=>[el.attrs,el.text])),/NaN|undefined|Infinity/);
  await p.next(show({approved:2,way:null}));
  assert.match(card()[0].shown,/^시험과 견주기\s+지금 방식과 비중으로 치른 시험이 없어 견주지 않습니다\.\s*$/);
  // The axis grows with the account.
  for(const [n,label] of [[60,'60일'],[61,'120일'],[121,'240일'],[246,'240일']]) {
    await p.next(show(running(n,0)));
    assert.ok(card()[0].all().some(el=>el.tag==='text' && el.textContent===label),label);
  }
  // A lost connection makes the value unknown after three minutes.
  answer=null;
  s.clock('10:29');
  wake();
  await settle();
  s.clock('10:34');
  wake();
  await settle();
  assert.match(card()[0].shown,/지금 성적을 확인하지 못해/);
  assert.equal(open(await s.load(false)).ui.content.children.some(el=>el.className==='range-panel'),false);
});

test('every way of the tests can be drawn before and after the start',t=>{
  setup(t);
  for(const way of Object.keys(ranges)) for(const n of [0,1,45,246]) {
    const ui=page(), box=ui.panel('시험');
    rangeCard(box,ui.add)(n?{...running(n,-1),way}:{approved:1,way,started:false},false);
    assert.ok(box.querySelector('path') && box.all().filter(el=>el.attrs.class==='range-point').length===(n?1:0));
    assert.doesNotMatch(JSON.stringify(box.all().map(el=>[el.attrs,el.text])),/NaN|undefined|Infinity/);
  }
});
