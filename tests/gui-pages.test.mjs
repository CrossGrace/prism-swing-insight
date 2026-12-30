import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {Element,documentStub,globals,page,settle} from './fixtures/fake-dom.mjs';
import {movedTo} from '../dashboard/swing/gui/model.mjs';
import {renderStatus,spark} from '../dashboard/swing/gui/watch-view.mjs';
import {modelSnapshot} from '../tools/decision_model.mjs';
import {renderDecision} from '../dashboard/swing/gui/oci-view.mjs';
import {renderResearch} from '../dashboard/swing/gui/research-view.mjs';

const today='2026-12-22', kst=time=>today+'T'+time+'+09:00';
const answer=(change={})=>({state:'ok',name:'Astra high',action:'ALLOW',risk:'MEDIUM',firstDip:3,rationale:'시험용 이유',warning:'시험용 주의',...change});
const missing={state:'missing'};
const plan=(change={})=>({state:'ok',status:'ALLOW',at:kst('08:23:00'),anchor:200000,total:55,scale:2,
  stages:[[3,7],[5,7],[7.5,8],[10,11],[13,12],[16,10]].map(([level,weight],i)=>({stage:i+1,level,weight,price:200000*(1-level/100)})),
  targets:[],stop:6,stopFrom:6,hold:10,exitAt:'close',opinions:[answer({name:'Astra medium'}),answer({firstDip:4,risk:'HIGH'}),answer({name:'Astra low',firstDip:2.5})],...change});
const local={location:{hostname:'127.0.0.1',hash:''},document:documentStub()};

test('old addresses lead to the page that holds their content now',()=>{
  for(const [from,to] of [['#/live-policy','#/live-status'],['#/live-policy/005850','#/live-status'],
    ['#/live-status/005850','#/symbol/005850/live'],['#/paper-policy','#/symbol/010060/paper'],['#/paper-policy/005930','#/symbol/005930/paper'],
    ['#/paper-policy/010120','#/research/010120'],['#/market-intelligence/010060','#/market-intelligence']]) assert.equal(movedTo(from),to);
  for(const now of ['','#/live-status','#/market-intelligence','#/symbol/010060/paper','#/agentic-decision/005850','#/research/010060','#dashboard'])
    assert.equal(movedTo(now),null,now);
});

test('the first answer names every file of the first view, and the other pages are not waited for',()=>{
  const gui=new URL('../dashboard/swing/gui/',import.meta.url), read=name=>readFileSync(new URL(name,gui),'utf8');
  const listed=[...read('index.html').matchAll(/<link rel="modulepreload" href="\/gui\/([a-z-]+\.mjs)">/g)].map(m=>m[1]);
  const wanted=new Set(), follow=name=>{ for(const [,next] of read(name).matchAll(/from '\.\/([a-z-]+\.mjs)'/g)) if(!wanted.has(next)) { wanted.add(next); follow(next); } };
  follow('app.mjs');
  assert.deepEqual(listed.sort(),[...wanted].sort());
  const later=[...read('app.mjs').matchAll(/import\('\.\/([a-z-]+\.mjs)'\)/g)].map(m=>m[1]);
  assert.ok(later.length && later.every(name=>readdirSync(gui).includes(name) && !wanted.has(name)));
});

test('five menu items open five pages, and an old bookmark ends at its new address',async t=>{
  const html=readFileSync(new URL('../dashboard/swing/gui/index.html',import.meta.url),'utf8');
  const ids=[...html.matchAll(/data-tab-id="([a-z-]+)"/g)].map(m=>m[1]);
  assert.deepEqual(ids,['live-status','symbol','agentic-decision','market-intelligence','research']);
  assert.deepEqual([...html.matchAll(/<\/svg>([^<]+)<\/a>/g)].map(m=>m[1]),['현황','종목','AI 판단','시황','연구']);
  const nodes=Object.fromEntries(['h1','#content','#symbol-tabs','#watch-state'].map(key=>[key,new Element(key)]));
  const tabs=ids.map(tabId=>Object.assign(new Element('a'),{dataset:{tabId}}));
  let change;
  const sent=[], replaced=[], location={hash:'#/live-policy',hostname:'127.0.0.1',replace:to=>replaced.push(to)};
  const items=[{ticker:'005850',name:'에스엘'},{ticker:'010060',name:'OCI홀딩스'},{ticker:'x',name:'잘못된 줄'}];
  let listed=true;
  globals(t,{location,history:{replaceState(_,__,to) { location.hash=to; }},window:{addEventListener(_,fn) { change=fn; }},
    ResizeObserver:class { observe() {} disconnect() {} },
    document:documentStub({querySelector:key=>nodes[key] ?? null,querySelectorAll:()=>tabs}),
    fetch:async url=>{
      sent.push(url);
      if(url.endsWith('/watchlist')) return await listed?Response.json({items}):new Response('{}',{status:503});
      if(!url.includes('/snapshot')) return new Response('{}',{status:503});
      const query=new URL(url,'http://localhost').searchParams, view=query.get('view'), ticker=query.get('ticker') ?? undefined;
      return Response.json({view,ticker,live:{items:[],run:{now:kst('10:00:00'),today,status:missing,preflight:missing,feed:missing}},items:[],
        watch:{decisionEligible:false},today,days:[]});
    }});
  for(const name of ['symbol-view','mi-view','research-view']) await import('../dashboard/swing/gui/'+name+'.mjs');
  await import('../dashboard/swing/gui/app.mjs');
  await settle();
  const current=()=>tabs.filter(tab=>tab.attrs['aria-current']==='page').map(tab=>tab.dataset.tabId);
  assert.equal(location.hash,'#/live-status');
  assert.deepEqual(current(),['live-status']);
  assert.equal(nodes['#symbol-tabs'].hidden,true);
  const go=async hash=>{ location.hash=hash; change(); await settle(); };
  for(const [hash,id,title] of [['#/agentic-decision/005850','agentic-decision','AI 판단'],['#/market-intelligence/005850','market-intelligence','시황'],
    ['#/research','research','연구']]) {
    await go(hash);
    assert.deepEqual(current(),[id]);
    assert.equal(nodes.h1.textContent,title);
    assert.equal(document.title,'PRISM · '+title);
  }
  assert.ok(sent.includes('/api/gui/v1/snapshot?view=market-intelligence'));
  // The chosen symbol stays chosen on the next page. The account symbol is always the first button.
  assert.deepEqual(nodes['#symbol-tabs'].children.map(el=>[el.textContent,el.attrs['aria-current']]),[['OCI홀딩스','false'],['에스엘','true']]);
  await go('#/live-status/005850');
  assert.equal(location.hash,'#/symbol/005850/live');
  assert.deepEqual(current(),['symbol']);
  assert.ok(sent.includes('/api/gui/v1/symbol-chart?ticker=005850'));
  await go('#/research/010120');
  assert.match(nodes['#content'].textContent,/LS ELECTRIC · 과거 기록.*더 이상 운용하지 않는 종목/s);
  for(const hash of ['#/agentic-decision/010120','#/symbol/999999']) {
    await go(hash);
    assert.match(nodes['#content'].textContent,/선택한 종목을 찾을 수 없습니다/);
  }
  // Once the list is known, a slow answer does not hold the next page back.
  let release;
  listed=new Promise(resolve=>{ release=resolve; });
  await go('#/agentic-decision/005850');
  assert.match(nodes['#content'].textContent,/지난 결정/);
  assert.equal(nodes['#symbol-tabs'].children.length,2);
  release(true);
  // A symbol that has left the list since then is not kept open.
  items.shift();
  await go('#/agentic-decision/005850');
  assert.match(nodes['#content'].textContent,/선택한 종목을 찾을 수 없습니다/);
  listed=false;
  await go('#/research/010060');
  assert.match(nodes['#watch-state'].textContent,/관심종목 목록을 읽지 못했습니다/);
  const legacy=['#dashboard','#results','#results/x','#editor','#research/v3','#paper-trading/history','#agentic-decision/point-b','#applied','#intelligence','#market-intelligence'];
  for(const hash of legacy) await go(hash);
  assert.deepEqual(replaced,legacy.map(hash=>'/index.html'+hash));
});

const rows=[{ticker:'005930',name:'삼성전자',close:110,change:10,basis:'regular',date:'2026-12-21',error:null,line:[90,100,110],paper:{policy:'s1',policies:['r4','s1'],status:'COMPLETE',noPlan:false,net:-11,date:'2026-12-21',start:'2026-07-09'}},
  {ticker:'005850',name:'에스엘',close:null,change:null,date:null,error:'missing',line:[],paper:null},
  {ticker:'010060',name:'OCI홀딩스',close:90,regular:91,change:-10,basis:'bars',date:'2026-12-21',error:'collect',line:[120,100,90],paper:{policy:'r5',status:'MISSING',noPlan:true,net:null,date:null,start:null}}];
const evidence=(change={})=>({success:{},delivered:true,consent:{state:'ok',event:'PREPARED',at:kst('08:04:00'),standingAt:kst('08:01:00'),dailyAt:kst('08:04:00'),verifiedAt:kst('08:04:00')},...change});
const run=(change={})=>({today,now:kst('10:30:20'),preflight:missing,feed:missing,funding:{amount:7000000,at:kst('08:51:00'),confirmed:true},evidence:evidence(),
  status:{state:'ok',date:today,at:kst('10:30:00'),mode:'LIVE',armed:true,policy:'r5',buyBlocks:[],position:{held:false},openOrders:[],
    pnl:{realized:0,unrealized:0,day:0,total:0},limits:{dayLoss:350000,totalLoss:700000,hit:null},halt:null,lastReconcile:{at:kst('10:29:00'),ok:true}},...change});

test('the status page lists every symbol with its line and paper result, and names what is missing',async t=>{
  const read=[];
  globals(t,{...local,fetch:async url=>{ read.push(url); return Response.json({view:'watchlist',items:rows}); }});
  const ui=page(), view=renderStatus({live:{run:run()}},ui);
  await settle();
  view.disconnect();
  assert.equal(read[0],'/api/gui/v1/snapshot?view=watchlist');
  const links=ui.content.all().filter(el=>el.className==='symbol-row');
  assert.deepEqual(links.map(el=>el.href),['#/symbol/010060','#/symbol/005930','#/symbol/005850']);
  assert.match(links[0].textContent,/OCI홀딩스.*실전 R5.*91원.*-10\.00%.*모의 R5 수익률 미확인.*최근 시세 수집에 실패했습니다.*장전 판단 누락/s);
  assert.match(links[0].textContent,/12\/21 정규장 종가.*시간외 포함 마지막 가격 90원 · 전날 정규장 종가가 없어 앞 일봉과 비교/s);
  assert.doesNotMatch(links[1].textContent,/비교|시간외/);
  assert.match(links[1].textContent,/삼성전자.*모의투자만.*110원.*\+10\.00%.*모의 R4 → S1 -11\.00%.*12\/21 종가 · 모의 07\/09 시작/s);
  // Nothing saved reads as unknown, never as zero.
  assert.match(links[2].textContent,/미확인.*등락 미확인.*모의투자 기록 없음.*종가 미확인.*저장된 시세를 읽지 못했습니다/s);
  assert.doesNotMatch(links[2].textContent,/0원|0\.00%/);
  assert.deepEqual(links.map(el=>el.all().filter(x=>x.tag==='svg').length),[1,1,0]);
  assert.equal(ui.content.all().filter(el=>['button','input','select','form'].includes(el.tag)).length,0);
});

test('a failed list keeps the live card and the values read before',async t=>{
  let ok=true, tick;
  t.mock.method(globalThis,'setInterval',(fn,ms)=>{ if(ms===300000) tick=fn; return 0; });
  globals(t,{...local,fetch:async()=>ok?Response.json({view:'watchlist',items:rows}):new Response('{}',{status:503})});
  const ui=page(), view=renderStatus({live:{run:run()}},ui);
  await settle();
  ok=false;
  tick();
  await settle();
  assert.match(ui.content.textContent,/실제 돈 · R5.*삼성전자.*관심종목 자료를 읽지 못했습니다\. 이전에 읽은 값을 유지합니다/s);
  view.disconnect();
});

test('the sixty-day line stays inside its box, also for a flat price',t=>{
  globals(t,{document:documentStub()});
  for(const line of [Array(60).fill(100),Array.from({length:60},(_,i)=>50+i%7*13),[1,2]]) {
    const path=spark(line).children[0].attrs.d, points=[...path.matchAll(/[ML]([\d.]+) ([\d.]+)/g)];
    assert.equal(points.length,line.length);
    for(const [,x,y] of points) assert.ok(+x>=0 && +x<=120 && +y>=0 && +y<=34);
  }
});

test('operating records open by themselves when something is wrong, and alerts never hide in them',t=>{
  globals(t,{...local,document:documentStub({hidden:true}),fetch:async()=>{ throw Error('offline'); }});
  const draw=value=>{ const ui=page(); renderStatus({live:{run:value}},ui).disconnect(); return ui.content.children[0]; };
  const fold=box=>box.all().find(el=>el.className==='run-records');
  const calm=draw(run());
  assert.equal(fold(calm).open,false);
  assert.match(calm.shown,/운영 기록과 승인.*상시 승인 기록 · 당일 금액 확정/s);
  assert.doesNotMatch(calm.shown,/prism-swing live revoke/);
  assert.match(calm.textContent,/prism-swing live revoke/);
  assert.match(calm.textContent,/당일 확정 운용금 .*주식을 판 돈은 두 거래일 뒤에 들어옵니다\./s);
  const consent=change=>evidence({consent:{...evidence().consent,...change}});
  for(const [change,text] of [[{evidence:consent({event:'INVALIDATED',reason:'REVOKED'})},/승인 무효 · 사용자 해제/],
    [{evidence:consent({event:'INVALIDATED',reason:'TOTAL_LOSS'})},/승인 무효 · 누적 손실 도달/],[{evidence:evidence({consent:missing})},/승인 기록 미확인/],
    [{evidence:undefined},/승인 기록 미확인/],[{funding:undefined},/당일 확정 운용금 모름/],[{evidence:evidence({delivered:false})},/최근 알림 전송에 실패했습니다/]]) {
    const box=draw(run(change));
    assert.equal(fold(box).open,true,String(text));
    assert.match(box.shown,text);
    assert.equal(/두 거래일 뒤/.test(box.shown),!('funding' in change),String(text));
  }
  // The red lines stand outside every fold.
  const status=run().status, bad=draw(run({evidence:evidence({delivered:false}),
    preflight:{state:'ok',at:kst('08:50:00'),decision:'NO_GO',total:20,passed:19,conflict:false,failed:[{id:'broker_cash',ok:false,reason:'시험용 사유'}]},
    feed:{state:'ok',at:kst('10:30:15'),connected:false,price:190000,changePct:-2,receivedAt:kst('10:12:00'),tradeAt:kst('10:12:00'),gaps:[]},
    status:{...status,mode:'HALTED',armed:false,halt:{reason:'주문 상태 불명',at:kst('10:20:00')},position:{held:true,qty:20,avg:192000,stage:2,stopPrice:null,day:1},
      limits:{...status.limits,hit:'day'},lastReconcile:{at:kst('10:29:00'),ok:false},buyBlocks:['DECISION']}}));
  for(const details of bad.all().filter(el=>el.tag==='details')) details.open=false;
  for(const text of ['정지','주문 상태 불명','오늘 하루 손실 한도에 닿았습니다','보유 수량이 실제와 다를 수 있습니다','평가손익이 지금과 다를 수 있습니다','연결 끊김','불일치','실행 금지','최근 알림 전송에 실패했습니다'])
    assert.ok(bad.shown.includes(text),text);
  assert.ok(bad.all().filter(el=>el.tag==='details').every(el=>!el.all().some(x=>x.className==='run-alert')));
});

function decide(t,data) {
  globals(t,local);
  const ui=page();
  renderDecision({view:'agentic-decision',ticker:'010060',today,days:[],paperDecision:{policy:'r5',results:{}},...data},ui);
  return ui.content;
}

test('today shows the decision, the six prices and three opinions side by side',t=>{
  const content=decide(t,{days:[{date:today,plan:plan(),extra:answer({name:'Luna 6 · max',action:'WAIT'})}]});
  const box=content.children[0];
  assert.match(box.shown,/오늘의 결정 · 12\/22.*매수 허용.*여섯 가격/s);
  assert.deepEqual(box.all().filter(el=>el.tag==='tbody')[0].children.map(row=>row.children[1].textContent),
    ['194,000원','190,000원','185,000원','180,000원','174,000원','168,000원']);
  const cards=box.all().find(el=>el.className==='opinions').children.map(el=>el.textContent);
  assert.equal(cards.length,3);
  assert.match(cards[1],/Astra high 매수 허용 위험 높음 첫 매수 -4%/);
  assert.match(box.shown,/08:40 추가 확인.*매수 보류 · 위험 보통 → 새 매수를 막지 않습니다/s);
  // The old page said the 08:40 answer never reaches an order. For R5 it can stop new buys.
  assert.match(box.shown,/매수 금지나 고위험이라고 하면 실전과 모의 모두 그날은 새로 사지 않습니다/);
  assert.doesNotMatch(content.textContent,/undefined|NaN|null/);
});

test('a plan that sells at the sixth price is told as five buys, and only R7 sets its own money',t=>{
  const five=plan({sellAll:168000,stages:plan().stages.slice(0,5)});
  const show=p=>decide(t,{days:[{date:today,plan:p,extra:missing}]}).children[0].shown;
  const r6=show(five), r7=show({...five,winnersUntil:40});
  for(const text of [r6,r7]) {
    assert.match(text,/아래 다섯 가격에 나누어 사고, 여섯 번째 가격에 닿으면 모두 파는 계획입니다\. 실제 주문과 정지 여부는 현황에서 확인하십시오\./);
    assert.match(text,/다섯 번 매수 계획/);
    assert.doesNotMatch(text,/여섯 단계/);
  }
  assert.match(r7,/비중은 AI가 아니라 R7 규칙이 정합니다/);
  assert.doesNotMatch(r6,/비중은 AI가 아니라/);
});

test('the 08:40 check blocks only on a ban or a high risk, and its absence blocks nothing',t=>{
  for(const [extra,blocked] of [[answer({action:'AVOID'}),true],[answer({risk:'HIGH'}),true],[answer({action:'WAIT'}),false],[missing,false],[{state:'invalid'},false]]) {
    const box=decide(t,{days:[{date:today,plan:plan(),extra}]}).children[0];
    assert.equal(box.shown.includes('새 매수 막음'),blocked);
    assert.equal(box.all().some(el=>el.className==='run-alert'),blocked);
    assert.equal(box.shown.includes('막지 않습니다'),!blocked);
  }
});

test('a missing, damaged or waiting plan never shows prices as orders',t=>{
  for(const [value,text] of [[missing,/계획이 아직 없습니다.*새로 사지 않습니다/],[{state:'invalid'},/읽을 수 없습니다.*새로 사지 않습니다/]]) {
    const box=decide(t,{days:[{date:today,plan:value,extra:missing}]}).children[0];
    assert.match(box.shown,text);
    assert.equal(box.all().filter(el=>el.tag==='table').length,0);
  }
  assert.match(decide(t,{days:[{date:today,plan:plan({status:'WAIT'}),extra:missing}]}).children[0].shown,/매수 보류.*새로 사지 않기로/s);
  assert.match(decide(t,{days:[{date:today,plan:plan({opinions:[answer(),missing,{state:'invalid'}]}),extra:missing}]}).children[0].shown,/답변 없음.*쓸 수 없는 답변/s);
  assert.match(decide(t,{oci:{schedule:{rows:[{time:'08:40',name:'AI 모의 판단',status:'FAILED'}],history:[]}}}).children[0].shown,/08:40 AI 모의 판단 실패/);
  const partial=decide(t,{oci:{schedule:{rows:[{time:'08:10',name:'거시·기업 수집',status:'PARTIAL',missing:['GLOBAL/domestic']},
    {time:'08:35',name:'조회 확인',status:'PARTIAL'}],history:[]}}}).children[0].shown;
  assert.match(partial,/08:10 거시·기업 수집 · 자료 한 가지\(국내 경제 요약\)가 빠졌습니다\. 매매에는 영향이 없습니다\..*08:40 확인 준비 · 08:35 조회 확인 요약 일부 확인/s);
});

test('a closed day names the next decision instead of a missing answer',t=>{
  const calendar={day:today,trading:false,previous:'2026-12-21',next:'2026-12-23'}, days=[{date:today,plan:missing,extra:missing}];
  const closed=decide(t,{calendar,days}).children[0];
  assert.match(closed.shown,/오늘은 장이 열리지 않습니다\. 다음 결정은 12\/23\(수\) 08:20입니다/);
  assert.doesNotMatch(closed.shown,/답변 없음|추가 확인|휴장 ·/);
  // A calendar of another day proves nothing, and an unreadable plan is never hidden.
  assert.match(decide(t,{calendar:{...calendar,day:'2026-12-21'},days}).children[0].shown,/계획이 아직 없습니다/);
  assert.match(decide(t,{calendar,days:[{date:today,plan:{state:'invalid'},extra:missing}]}).children[0].shown,/읽을 수 없습니다/);
});

test('past days take one line each and keep an unknown result unknown',t=>{
  const day=(n,more)=>({date:'2026-12-'+n,plan:missing,extra:missing,...more});
  const content=decide(t,{days:[day('22'),day('21',{plan:plan(),extra:answer({action:'AVOID'})}),day('18',{extra:answer({action:'WAIT',name:'Luna 6 · max'})}),day('17')],
    paperDecision:{policy:'r5',results:{'2026-12-21':{date:'2026-12-21',policy:'r4',change:-1.234,fills:2}}},
    oci:{schedule:{rows:[],history:[{date:'2026-12-17',status:'FAILED',reason:'VERIFY_FAILED'}]}}});
  const lines=content.all().filter(el=>el.tag==='details' && el.children[0].children[0]?.tag==='time');
  assert.deepEqual(lines.map(el=>el.shown.replace(/\s+/g,' ')),['12/21 새 매수 막음 위험 보통·높음 체결 2건 -1.23%','12/18 매수 보류 위험 보통 체결 미확인 미확인',
    '12/17 판단 없음 위험 미확인 체결 미확인 미확인']);
  assert.match(lines[2].textContent,/자료 검증에 실패해 판단하지 않았습니다/);
  // The page names what a change is compared with, and the days that still have another base.
  assert.match(content.textContent,/등락은 정규장 종가를 전날 정규장 종가와 비교한 값입니다\. 12\/21은 정규장 종가 기록이 없어 전 거래일 15:19 가격과/);
});

test('filings since the last trading day stand between today and the past, and unknown is never none',t=>{
  const row=(kind,title)=>({date:'2026-12-22',title,filer:'시험 회사',link:'https://dart.fss.or.kr/x',kind});
  const calendar={day:today,trading:true,previous:'2026-12-21',next:'2026-12-23'}, warning=/0\.8%포인트 나빴습니다\. 참고만 하며/;
  const show=(rows,checked=kst('07:48:00'),more={})=>decide(t,{calendar,filings:{since:'2026-12-21',checked,rows},...more});
  const page=show([]), box=page.children[1];
  assert.deepEqual(page.children.slice(0,3).map(el=>el.children[0].textContent),['오늘의 결정 · 12/22','지난 거래일 뒤 회사 공시','지난 결정']);
  assert.match(box.shown,/12월 21일부터 지금까지 새 공시가 없습니다\./);
  assert.match(box.shown,/DART · 마지막 확인 12\/22 07:48 · 임원과 대주주의 지분 보고는 뺐습니다\./);
  assert.doesNotMatch(box.shown,/확인 전입니다|0\.8%/);
  const news=show([row('news','가나 계약'),row('bad','다라 소송'),row('routine','마바 보고')]).children[1];
  assert.match(news.shown,/가나 계약.*12\/22 · 회사 소식.*다라 소송.*12\/22 · 회사 소식 · 주의할 내용.*마바 보고.*12\/22 · 일상 공시/s);
  assert.match(news.shown,warning);
  assert.equal(news.all().find(el=>el.tag==='a').href,'https://dart.fss.or.kr/x');
  assert.match(show([row('bad','다라 소송')]).children[1].shown,warning);
  assert.doesNotMatch(show([row('routine','마바 보고')]).children[1].shown,/0\.8%/);
  // Ten are listed. The rest is counted, and still decides whether the sentence about news is shown.
  const many=show([...Array.from({length:12},(_,i)=>row('routine','보고 '+(i+1))),row('news','가나 계약')]).children[1];
  assert.deepEqual([many.all().filter(el=>el.tag==='li').length,/이 밖에 3건이 더 있습니다\./.test(many.shown),warning.test(many.shown),/가나 계약/.test(many.shown)],[10,true,true,false]);
  // A check from before today: said on a trading day, and an empty list is told up to that check only.
  const late='2026-12-21T19:08:00+09:00';
  assert.match(show([],late).children[1].shown,/마지막 확인까지 새 공시가 없습니다\..*오늘 아침 확인 전입니다\. 금융감독원/s);
  assert.doesNotMatch(show([],late,{calendar:{...calendar,trading:false}}).children[1].shown,/확인 전입니다|지금까지/);
  for(const content of [decide(t,{filings:null}),decide(t,{}),show([],'2026-12-18T19:08:00+09:00')]) {
    assert.match(content.children[1].shown,/회사 공시를 확인하지 못했습니다/);
    assert.doesNotMatch(content.children[1].shown,/없습니다/);
  }
});

test('a paper symbol shows its one answer and never reads as a live decision',t=>{
  globals(t,local);
  const draw=paperDecision=>{ const ui=page(); renderDecision({view:'agentic-decision',ticker:'005930',today,paperDecision},ui); return ui.content; };
  const seen=draw({policy:'s1',results:{},scheduled:{noPlan:false},history:[{date:today,completed:kst('08:43:00'),modelLabel:'Astra 6.3 · low',action:'WAIT',risk:'LOW',rationale:'이유',warning:'주의점'}]});
  assert.match(seen.shown,/Astra 6\.3 · low · 08:43 완료.*매수 보류.*위험 낮음.*S1은 매수 보류 의견에도.*모의투자에만 쓰는 판단/s);
  assert.match(draw({policy:'s1',results:{},scheduled:{noPlan:true},history:[]}).shown,/오늘 저장된 장전 판단이 없습니다.*오늘 모의 매수를 하지 않았습니다/s);
  assert.match(draw(undefined).shown,/정기 모의 판단을 확인할 수 없습니다/);
});

test('a stock without a morning answer says so, and an unreadable one keeps its own sentence',t=>{
  globals(t,local);
  const draw=(ticker,decisionModel)=>{ const ui=page(); renderDecision({view:'agentic-decision',ticker,today,decisionModel},ui); return ui.content.shown; };
  const seen=draw('010120',modelSnapshot('/none',false,'010120'));
  assert.match(seen,/이 종목은 아침 AI 판단을 하지 않습니다\. .*이 종목은 실전 주문을 하지 않습니다/s);
  assert.doesNotMatch(seen,/정기 모의 판단|모의투자에만 쓰는|판단 모델/);
  for(const ticker of ['005850','005930']) {
    const lost=draw(ticker,modelSnapshot('/none',false,ticker));
    assert.match(lost,/정기 모의 판단을 확인할 수 없습니다/);
    assert.doesNotMatch(lost,/판단을 하지 않습니다/);
  }
});

async function research(t,ticker,answers) {
  const asked=[];
  globals(t,{...local,fetch:async url=>{
    if(url.includes('/policy-lab')) return new Response('{}',{status:503});     // tests/gui-policy-lab.test.mjs
    const query=Object.fromEntries(new URL(url,'http://localhost').searchParams);
    asked.push(query.view);
    return answers[query.view]?Response.json({...query,...answers[query.view]}):new Response('{}',{status:503});
  }});
  const ui=page(), view=renderResearch(ui,{ticker,name:'시험 종목',retired:ticker==='010120'});
  await settle();
  return {ui,view,asked,content:ui.content};
}

test('the comparison uses one table, one line per policy, with the higher cost as a column',async t=>{
  const prices=[{date:'2026-07-09',close:200},{date:'2026-12-18',close:150}];
  const result={count:3,winRate:66.67,avgWin:3.4,avgLoss:-4.1,payoff:.83,drawdown:5.4,prices};
  const runs=[{id:'normal-r4',net:-8,...result},{id:'stress-r4',net:-9.5,...result},{id:'normal-s1-0',net:15.09,...result},{id:'stress-s1-0',net:12.6,...result},
    {id:'normal-fixed',net:0,...result,count:0,winRate:null,avgWin:null,avgLoss:null,payoff:null}];
  const {content,asked}=await research(t,'005930',{'paper-policy':{forward:{policy:'s1',items:[{policy:'s1',book:{start:'2026-07-09',net:15.09,fills:[]}}]},
    watch:{runs,s1:[{candidatePolicy:'S1',modelLabel:'Astra 6.3 Low'}],r4:{candidatePolicy:'R4',modelLabel:'Luna 6 Max'}}}});
  const box=content.children[0], [now,past]=box.all().filter(el=>el.tag==='table');
  assert.match(box.shown,/지금 모의로 운용 중: S1 · 26\.07\.09부터 \+15\.09%/);
  // After a change of policy the number is the joined one of the symbol page.
  const day=(date,net,shares=0)=>({date,net,shares,equity:1e7*(1+net/100),cash:1e7*(1+net/100),count:0});
  const changed={policy:'s1',items:[{policy:'r4',book:{start:'2026-07-09',date:'2026-12-22',net:30,fills:[],days:[day('2026-07-09',0),day('2026-12-21',20),day('2026-12-22',30)]}},
    {policy:'s1',book:{start:'2026-12-22',date:'2026-12-22',net:10,fills:[],days:[day('2026-12-22',10)]}}]};
  const joined=await research(t,'005930',{'paper-policy':{forward:changed,watch:{runs,s1:[]}}});
  assert.match(joined.content.shown,/지금 모의로 운용 중: S1 · R4 → S1 이어서 26\.07\.09부터 \+32\.00%/);
  const cells=table=>table.all().find(el=>el.tag==='tbody').children.map(row=>row.children.map(el=>el.textContent.trim()));
  assert.deepEqual(now.all().find(el=>el.tag==='tr').children.map(el=>el.textContent),['정책','수익률','승률 · 건수','평균 이익','평균 손실','손익비','최대 낙폭','비용 상승 때','기간']);
  assert.deepEqual(cells(now)[0].slice(1),['+15.09%','66.7% · 3건','3.40%','-4.10%','0.83','5.40%','+12.60%','26.07.09 ~ 26.12.18']);
  assert.equal(cells(now).length,2);
  // No trades means there is no win rate, not a win rate of zero.
  assert.deepEqual(cells(past)[0].slice(1,7),['0.00%','0건','없음','없음','없음','5.40%']);
  assert.match(box.shown,/지난 정책 1개 비교/);
  assert.match(content.shown,/자료를 읽지 못했습니다/);
  assert.deepEqual(asked,['paper-policy','live-policy']);
});

test('unverified comparison data is named and past decisions are read only on request',async t=>{
  const supplements=[{date:'2026-12-21',through:'2026-12-18',kind:'RECONSTRUCTED',modelLabel:'Luna 6 · max',action:'WAIT',applied:true,rationale:'판단 근거',warning:'위험 안내',private:'hidden'},
    {date:'2026-12-23',through:'2026-12-22',kind:'PRICE_ONLY',modelLabel:'Astra 6.3 · low',action:'ALLOW',applied:false}];
  const {content,asked}=await research(t,'005930',{'paper-policy':{watch:{runs:[],s1Status:'UNVERIFIED',comparisonStatus:'UNVERIFIED',archiveStatus:'UNVERIFIED'}},
    'live-policy':{live:{items:[]}},'agentic-decision':{paperDecision:{supplements}}});
  assert.match(content.shown,/S1 결과를 숨겼습니다.*추가 결과를 숨겼습니다.*과거 성과를 숨겼습니다/s);
  assert.match(content.shown,/아직 검증 대상이 아닙니다/);
  assert.equal(asked.includes('agentic-decision'),false);
  const past=content.children.at(-1).all().find(el=>el.tag==='details');
  past.ontoggle();
  await settle();
  assert.match(past.textContent,/보완 판단 · 모의 전용.*26\.12\.21 · 사후 재구성 · 매수 보류 · 모의 원장 반영.*정기 장전 판단 원본이 아닙니다.*Luna 6 · max · 2026-12-18까지의 가격과 거래량만.*판단 근거.*위험 안내.*26\.12\.23 · 장전 가격·거래량 보완 · 매수 허용 · 모의 원장 미반영/s);
  assert.doesNotMatch(past.textContent,/hidden|undefined/);
});

test('saved runs of a retired symbol keep an unknown count unknown',async t=>{
  const {content,asked}=await research(t,'010120',{'paper-policy':{runs:[{name:'요약',start:'2026-11-01',end:'2026-11-26',net:3,count:5},{name:'옛 실행',start:null,end:null,net:null,count:null}]}});
  assert.match(content.shown,/요약 · 26\.11\.01 ~ 26\.11\.26 · \+3\.00% · 완료 5건.*옛 실행 · 미확인 ~ 미확인 · 미확인 · 완료 미확인/s);
  assert.deepEqual(asked,['paper-policy']);
});
