// Several live stocks at once: each from its own folder, one common total limit. With OCI alone nothing may differ.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {chmodSync,mkdirSync,mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {attachLive,decisionDays,events} from '../server/handlers/live-run.mjs';
import {symbolChart} from '../server/handlers/symbol-chart.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {liveView,stockBadge,totalText} from '../dashboard/swing/gui/model.mjs';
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
  assert.deepEqual([Object.keys(alone),Object.keys(other)],[['run'],['run']]);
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
  // Without a list the page still opens.
  delete events.stocks;
  delete events.noBuyDates;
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
