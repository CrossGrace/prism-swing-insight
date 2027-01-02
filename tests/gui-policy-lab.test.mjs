import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,mkdir,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {documentStub,globals,page,settle} from './fixtures/fake-dom.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {labBooks,policyLab} from '../server/handlers/policy-lab.mjs';
import {headline,holdPlanLines,renderLab,winnersLine} from '../dashboard/swing/gui/lab-view.mjs';
import {calculate} from '../tools/selected_paper.mjs';

const now=Date.parse('2026-12-29T18:00:00+09:00'), at='2026-12-25T03:00:00.000000+00:00';
const ask=(root,ticker)=>policyLab(root,new URLSearchParams({ticker}),now);
const none={days:1,net:0,drawdown:0,count:0,wins:0,losses:0,winRate:null,avgWin:null,avgLoss:null,payoff:null,open:false,stopped:false};
const plan={reason:null,allow:true,width:5,first:5.635,last:17.105};

// The store as tools/swing_policy writes it, with made-up results.
async function store(t,policies,days) {
  const state=await mkdtemp(join(tmpdir(),'lab-')), root=join(state,'prism-watchlist'), folder=join(state,'prism-swing-policy');
  t.after(()=>rm(state,{recursive:true}));
  await mkdir(root);
  await writeFile(join(root,'symbols.json'),JSON.stringify({'010060':'OCI홀딩스','005850':'에스엘','005930':'삼성전자'}));
  if(!policies) return root;
  await mkdir(folder);
  const db=new DatabaseSync(join(folder,'policy.sqlite3'));
  db.exec(`CREATE TABLE policies(id,body);CREATE TABLE runs(id,at);
    CREATE TABLE lab(id,ticker,day,revision INTEGER,body);CREATE TABLE lab_runs(at,ticker,through,waiting,reason,added,revised)`);
  for(const [id,distances,tickers] of policies) {
    db.prepare('INSERT INTO policies VALUES(?,?)').run(id,JSON.stringify({contract:'swing-policy-v2',id,tickers,note:id+' 설명',rules:{distances}}));
    for(const time of [at,'2026-12-29T00:00:00.000000+00:00']) db.prepare('INSERT INTO runs VALUES(?,?)').run(id,time);
  }
  db.prepare('INSERT INTO policies VALUES(?,?)').run('OLD',JSON.stringify({contract:'swing-policy-v1',id:'OLD',ticker:'010060'}));
  for(const [id,ticker,day,revision,phase,total,next] of days)
    db.prepare('INSERT INTO lab VALUES(?,?,?,?,?)').run(id,ticker,day,revision,JSON.stringify({date:day,phase,plan,total:{...none,...total},next:next??null}));
  db.prepare('INSERT INTO lab_runs VALUES(?,?,?,?,?,?,?)').run('2026-12-29T08:50:00.000000+00:00','010060','2026-12-29',null,null,1,0);
  db.close();
  return root;
}
const next={...plan,date:'2026-12-30'}, all=['010060','005850','005930'];
const policies=[['R5F-5','range',all],['R5','ai',['010060']],['R5F','range',all]];
const days=['010060','005930'].flatMap(ticker=>[
  ['R5F',ticker,'2026-12-24',1,'lookback',{days:70,net:-4,drawdown:9,count:12,wins:7,losses:5,winRate:58.3,avgWin:1,avgLoss:-2,payoff:.5}],
  ['R5F',ticker,'2026-12-28',1,'forward',{net:9}],['R5F',ticker,'2026-12-28',2,'forward',{net:.4,open:true}],
  ['R5F',ticker,'2026-12-29',1,'forward',{days:2,net:-.5,drawdown:.9,count:1,wins:0,losses:1,winRate:0,avgLoss:-1.2},next]]);

// A real R5 book: bought on 24 December, sold at a loss after the sixth step on the 28th.
async function book(root) {
  const r5={levels:[3,5,7,9,11,13],weights:[10,10,10,10,10,10],targets:[],stop:2,stopFrom:6,hold:10,exitAt:'close'};
  const bar=(minute,price,low=price)=>({minute,open:price,high:price,low,close:price,volume:1});
  const rows=[['2026-12-24',[bar(540,200000),bar(600,195000,193000),bar(919,195000)]],['2026-12-28',[bar(540,195000),...[189000,185000,181000,177000,173000].map((low,i)=>bar(600+i,low)),bar(605,160000),bar(919,160000)]],
    ['2026-12-29',[bar(540,160000),bar(919,160000)]]].map(([date,bars],i)=>({date,bars,sessionStartMinute:540,continuousLast:919,gaps:0,allow:i<2,
    priorCompleteClose:[200000,195000,160000][i],r5}));
  const result=calculate('r5',rows,'010060'), dir=join(root,'010060/forward');
  await mkdir(dir,{recursive:true});
  const meta={ticker:'010060',policy:'r5',mode:'PAPER_ONLY',decisionEligible:false,revision:1,automatic:true,updated:'2025-01-02T03:00:00Z',status:'MARKED'};
  const put=(name,data)=>writeFile(join(dir,name+'.json'),JSON.stringify(data));
  await put('selection',meta);
  await put('r5-status',meta);
  await put('r5',{...meta,...result,startedOn:'2026-12-24',date:'2026-12-29',asOf:'2025-01-02T02:00:00Z',lastMinute:919,
    sources:rows.map(()=>'x'),gaps:0,missingHours:0,missingDecisions:[]});
  return result;
}

test('without a store every symbol says so and unknown symbols are refused',async t=>{
  const root=await store(t);
  assert.deepEqual(await ask(root,'005930'),{status:200,body:{ticker:'005930',name:'삼성전자',state:'missing',policies:[]}});
  assert.equal((await ask(root,'999999')).status,404);
  for(const query of ['','ticker=x','ticker=005930&all=1','ticker=005930&ticker=010060'])
    assert.equal((await policyLab(root,new URLSearchParams(query),now)).status,400);
});

test('the server answers GET only and hides the reason of a failure',async t=>{
  const root=await store(t,policies,days), saved=process.env.PRISM_WATCH_ROOT, server=createLocalDashboardServer();
  process.env.PRISM_WATCH_ROOT=root;
  t.after(()=>{ server.close(); if(saved===undefined) delete process.env.PRISM_WATCH_ROOT; else process.env.PRISM_WATCH_ROOT=saved; });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port+'/api/gui/v1/policy-lab?ticker=005930';
  assert.equal((await fetch(url)).status,200);
  assert.ok((await fetch(url,{method:'POST'})).status>=400);
  await writeFile(join(root,'../prism-swing-policy/policy.sqlite3'),'broken');
  const failed=await fetch(url);
  assert.equal(failed.status,503);
  assert.doesNotMatch(await failed.text(),/database|sqlite|\/tmp/);
});

test('both periods stay apart, the newest revision counts and the live policy comes from its own book',async t=>{
  const root=await store(t,policies,days), result=await book(root), {status,body}=await ask(root,'010060');
  assert.equal(status,200);
  assert.deepEqual(body.policies.map(p=>[p.id,p.reference,p.registered]),[['R5',true,at],['R5F',false,at],['R5F-5',false,at]]);
  const [live,fixed,five]=body.policies;
  assert.deepEqual([fixed.lookback.count,fixed.lookback.from,fixed.lookback.days],[12,'2026-12-24',70]);
  assert.deepEqual([fixed.forward.net,fixed.forward.from,fixed.forward.to,fixed.revised],[-.5,'2026-12-28','2026-12-29',1]);
  assert.deepEqual(fixed.next,next);
  assert.deepEqual([five.lookback,five.forward,five.next],[null,null,null]);
  assert.deepEqual([live.lookback,live.forward.from,live.forward.days,live.forward.net,live.forward.count,live.next],
    [null,'2026-12-24',3,result.net,1,{reason:'MORNING'}]);
  // R5 is measured over the same days as R5F: what it made on the 24th is left out.
  const start=1+result.days[0].net/100;
  assert.ok(result.days[0].net!==0 && result.net<0);
  assert.ok(Math.abs(body.gap.ai.net-100*((1+result.net/100)/start-1))<1e-9);
  assert.ok(Math.abs(body.gap.fixed.net+.5)<1e-9);
  assert.deepEqual({...body.gap,ai:body.gap.ai.count,fixed:body.gap.fixed.count},{from:'2026-12-28',through:'2026-12-29',days:2,ai:1,fixed:1});
  assert.deepEqual(body.compared,['R5','R5F']);
  assert.doesNotMatch(JSON.stringify(body),/cash|shares|equity/);
  const other=(await ask(root,'005930')).body;
  assert.deepEqual([other.policies.map(p=>p.id),other.compared,other.gap],[['R5F','R5F-5'],null,null]);
});

test('a formula book that is older than the live book counts from the first common day',async t=>{
  const early=[['R5F','010060','2026-12-23',1,'forward',{net:10,count:4}],['R5F','010060','2026-12-24',1,'forward',{net:21,count:5}]];
  const root=await store(t,policies,early), result=await book(root), {gap}=(await ask(root,'010060')).body;
  assert.deepEqual([gap.from,gap.through,gap.days,gap.fixed.count,gap.ai.count],['2026-12-24','2026-12-24',1,1,0]);
  assert.ok(Math.abs(gap.fixed.net-10)<1e-9);
  assert.ok(Math.abs(gap.ai.net-result.days[0].net)<1e-9);
});

test('a plan for a day that is over is not shown, and a missing live book stays unknown',async t=>{
  const root=await store(t,policies,days), late=Date.parse('2027-01-04T10:00:00+09:00');
  const {body}=await policyLab(root,new URLSearchParams({ticker:'010060'}),late);
  assert.equal(body.policies[1].next,null);
  assert.equal(body.policies[0].forward,null);
  assert.deepEqual(body.gap,{from:'2026-12-28',through:null});
});

async function draw(t,answer,{ticker,name}={ticker:'010060',name:'OCI홀딩스'}) {
  globals(t,{document:documentStub(),fetch:async url=>{ assert.ok(url.endsWith('policy-lab?ticker='+ticker)); return answer?Response.json(answer):new Response('{}',{status:503}); }});
  const ui=page(), view=renderLab(ui,{ticker,name});
  await settle();
  view.cancel();
  return ui.content;
}
const cells=table=>table.all().find(el=>el.tag==='tbody').children.map(row=>row.children.map(el=>el.textContent.trim()));

test('the section starts with R5 next to R5F and says what cannot be judged yet',async t=>{
  const root=await store(t,policies,days);
  await book(root);
  const content=await draw(t,(await ask(root,'010060')).body), tables=content.all().filter(el=>el.tag==='table');
  assert.match(content.shown,/^Policy Lab · 나란히 돌리는 정책 · OCI홀딩스\s+2거래일 동안 AI가 정한 간격\(R5\)은 -[\d.]+%, 변동폭으로 계산한 간격\(R5F\)은 -0\.50%입니다\. 끝난 거래가 R5 1건, R5F 1건뿐이라 어느 쪽이 나은지 아직 알 수 없습니다\./);
  assert.match(content.shown,/AI 간격과 고정 간격 비교.*같은 날끼리 비교합니다.*R5 · AI가 정함.*R5F · 고정 배수.*AI 간격과 고정 간격의 차이 -?\+?[\d.]+%p · 거래가 30건이 안 되어 아직 판단할 수 없습니다\./s);
  const [first,second]=cells(tables[0]);
  assert.deepEqual([first[2],first[3],first[4]],['1건','아침에 정함','2일 · 26.12.28 ~ 26.12.29']);
  assert.deepEqual(second.slice(1),['-0.50%','1건','-5.63% ~ -17.11%','2일 · 26.12.28 ~ 26.12.29']);
  const fixed=cells(tables[2]);
  assert.deepEqual(fixed[0],['되돌려 본 기간참고','-4.00%','58.3% · 12건','1.00%','-2.00%','0.50','9.00%','보유 없음','70일 · 26.12.24 ~ 26.12.24']);
  assert.deepEqual(fixed[1].slice(0,6),['등록 뒤근거','-0.50%','0.0% · 1건','없음','-1.20%','없음']);
  assert.match(content.shown,/자료나 계산이 바로잡혀 다시 계산한 날 1일/);
  const cards=content.all().filter(el=>el.className==='lab-policy');
  assert.deepEqual(cards.map(el=>[el.children[0].textContent.trim(),el.open]),[['AI 간격 (R5) 첫 실전일부터 '+cells(tables[1])[0][1]+' · 1건',true],
    ['계산식 간격 (R5F) 등록 뒤 -0.50% · 1건 · 참고 -4.00%',true],['계산식 간격 · 다섯 번만 (R5F-5) 등록 뒤 계산 전',false]]);
  assert.match(cards[2].textContent,/R5F-5 설명.*다음 매수 간격 · 미확인.*등록 뒤 · 아직 계산한 거래일이 없습니다/s);
  assert.equal(content.all().filter(el=>['button','input','select','form'].includes(el.tag)).length,0);
});

test('both R6 lines are named by their spacing and days without a plan are counted',async t=>{
  const ticker='010060', rows=['NO_PLAN','NO_PLAN','BELOW_MEAN'].map((reason,i)=>['2026-12-2'+(i+2),{date:'2026-12-2'+(i+2),phase:'lookback',
    plan:{...plan,reason},total:{...none,days:i+1},next:null}]);
  const root=await store(t,[['R5','ai',[ticker]],['R6F','range',all],['R6A','ai',[ticker]]],[]);
  const db=new DatabaseSync(join(root,'../prism-swing-policy/policy.sqlite3'));
  for(const [day,body] of rows) db.prepare("INSERT INTO lab VALUES('R6A',?,?,1,?)").run(ticker,day,JSON.stringify(body));
  db.close();
  const {body}=await ask(root,ticker), r6=body.policies.find(p=>p.id==='R6A');
  assert.deepEqual([r6.lookback.days,r6.lookback.idle,r6.next],[3,2,{reason:'MORNING'}]);
  const text=(await draw(t,body)).textContent;
  assert.match(text,/R6 · 계산식 간격 \(R6F\)/);
  assert.match(text,/R6 · AI 간격 \(R6A\)\s*등록 뒤 계산 전 · 참고 거래 없음.*3일 · 26\.12\.22 ~ 26\.12\.24 · 계획이나 자료가 없어 쉰 날 2일/s);
});

test('the three R7 lines are named by their spacing and explain how long a winner stays',async t=>{
  const root=await store(t,[['R5','ai',['010060']],['R5F','range',all]],[]), db=new DatabaseSync(join(root,'../prism-swing-policy/policy.sqlite3'));
  for(const id of ['R7F','R7F-MA200','R7A']) {
    const body=await readFile(new URL('../tools/swing_policy/candidates/'+id+'.json',import.meta.url),'utf8');
    db.prepare('INSERT INTO policies VALUES(?,?)').run(id,body);
    db.prepare('INSERT INTO runs VALUES(?,?)').run(id,at);
  }
  db.close();
  const {body}=await ask(root,'010060');
  assert.deepEqual(body.policies.map(p=>[p.id,p.winners]),[['R5',null],['R5F',null],...['R7F','R7F-MA200','R7A'].map(id=>[id,{from:10,until:40}])]);
  const content=await draw(t,body), cards=content.all().filter(el=>el.className==='lab-policy');
  assert.deepEqual(cards.slice(2).map(el=>[el.children[0].children[0].textContent,el.open]),[['R7 · 계산식 간격 (R7F)',false],
    ['R7 · 계산식 간격 · 200일 평균 위에서만 (R7F-MA200)',false],['R7 · AI 간격 (R7A)',false]]);
  const line='‘이긴 거래는 마흔째 거래일까지’는 열째 거래일부터 날마다 마감 직전에 보아, 지금 팔면 비용을 빼고도 이익일 때는 들고 가고 아니면 모두 팔며, 마흔째 거래일에는 이익이어도 모두 판다는 뜻입니다.';
  for(const [i,card] of cards.entries()) assert.equal(card.textContent.includes(line),i>1);
  for(const card of cards.slice(2)) assert.match(card.textContent,/처음에 계좌의 14%|R7F와 같습니다\./);
  assert.match(winnersLine({from:null,until:30}),/^‘이긴 거래는 30번째 거래일까지’는 보유 기간의 마지막 날부터/);
  assert.deepEqual((await ask(root,'005930')).body.policies.map(p=>p.id),['R5F','R7F','R7F-MA200']);
});

test('no trades, no days, no store and a failed read are four different texts',async t=>{
  const base={ticker:'010060',name:'OCI홀딩스',state:'ok',today:'2026-12-28',checked:{at,through:'2026-12-24',waiting:'2026-12-28',reason:null},compared:['R5','R5F'],gap:{from:null,through:null}};
  const card=change=>({id:'R5F',note:'설명',distances:'range',reference:false,lookback:null,forward:null,next:null,revised:0,...change});
  const body={...base,policies:[card({id:'R5',reference:true,next:{reason:'MORNING'}}),
    card({forward:{from:'2026-12-28',to:'2026-12-28',...none},next:{...plan,date:'2026-12-28',allow:false,reason:'BELOW_MEAN'}})]};
  let shown=(await draw(t,body)).shown;
  assert.match(shown,/거래 없음/);
  assert.match(shown,/오늘 매수 간격 · 전날 기준가에서 첫 매수 -5\.63%, 마지막 매수 -17\.11% · 전날 종가가 200일 평균 아래라 새로 사지 않습니다/);
  assert.match(shown,/아직 비교할 날이 없습니다. 등록한 다음 거래일부터 셉니다/);
  assert.match(shown,/26\.12\.28 분봉이 아직 모자라 그 전날까지만 계산했습니다/);
  assert.match(shown,/모의 장부를 확인하지 못했습니다/);
  shown=(await draw(t,{...body,compared:null,gap:null,policies:[card()]})).shown;
  assert.match(shown,/이 종목은 AI가 간격을 정하지 않아 비교할 R5가 없습니다\.\s+여러 정책을/);
  assert.doesNotMatch(shown,/AI 간격과 고정 간격 비교/);
  shown=(await draw(t,{...base,state:'missing',policies:[]})).shown;
  assert.match(shown,/아직 등록한 정책이 없습니다/);
  assert.match((await draw(t,null)).shown,/자료를 읽지 못했습니다/);
});

test('the two sentences at the top use the numbers of the page and call a look back a reference value',()=>{
  const past={days:70,net:-4.297}, policies=[{id:'R5',reference:true},{id:'R5F',lookback:past,forward:null}], compared=['R5','R5F'];
  const gap=(a,b)=>({from:'2026-12-28',through:'2027-03-31',days:60,ai:{net:3,count:a},fixed:{net:1.5,count:b}});
  assert.equal(headline({policies,compared,gap:{from:null,through:null}}),'AI가 정한 간격(R5)과 변동폭으로 계산한 간격(R5F) 중 어느 쪽이 더 버는지 등록한 다음 거래일부터 잽니다. 지난 70거래일을 되돌려 계산한 R5F는 -4.30%이며 참고 값입니다.');
  const start='60거래일 동안 AI가 정한 간격(R5)은 +3.00%, 변동폭으로 계산한 간격(R5F)은 +1.50%입니다. ';
  assert.equal(headline({policies,compared,gap:gap(0,0)}),start+'두 쪽 모두 끝난 거래가 없어 어느 쪽이 나은지 아직 알 수 없습니다.');
  assert.equal(headline({policies,compared,gap:gap(31,29)}),start+'끝난 거래가 R5 31건, R5F 29건뿐이라 어느 쪽이 나은지 아직 알 수 없습니다.');
  assert.equal(headline({policies,compared,gap:gap(31,30)}),start+'끝난 거래가 R5 31건, R5F 30건입니다.');
  assert.equal(headline({policies,compared,gap:gap(null,30)}),start+'끝난 거래 수를 확인하지 못해 아직 판단할 수 없습니다.');
  assert.equal(headline({policies:[policies[1]],compared:null,gap:null}),'이 종목은 AI가 간격을 정하지 않아 비교할 R5가 없습니다. 지난 70거래일을 되돌려 계산한 R5F는 -4.30%이며 참고 값입니다.');
  assert.equal(headline({policies:[{id:'R5F',lookback:past,forward:{days:3,net:.2}}],compared:null}),'이 종목은 AI가 간격을 정하지 않아 비교할 R5가 없습니다. 변동폭으로 계산한 간격(R5F)은 등록 뒤 3거래일 동안 +0.20%입니다.');
  assert.equal(headline({policies:[policies[0]],compared:null,gap:null}),'계산한 간격(R5F)을 등록하면 AI가 정한 간격(R5)과 비교합니다.');
});

// Three accounts over three days. The averages are +1, -2 and -1, so the deepest fall is from 101 to 98.
const trio=(id='R5F')=>[['010060',[3,-3,6],{count:2,wins:2,avgWin:3}],
  ['005850',[0,-3,-10.5],{count:4,wins:1,losses:3,avgWin:6,avgLoss:-4,stopped:true}],['005930',[0,0,1.5],{count:1,losses:1,avgLoss:-2,open:true}]]
  .flatMap(([ticker,nets,total])=>nets.map((net,i)=>[id,ticker,['2026-12-28','2026-12-29','2026-12-30'][i],1,'forward',{...total,net}]));
const thirds=async(t,list,rows)=>(await ask(await store(t,list,rows),'005930')).body.thirds;

test('a third for each stock is the average of the three accounts',async t=>{
  const early=all.map(ticker=>['R5F',ticker,'2026-12-24',1,'lookback',{net:50,count:9}]);
  const {tickers,rows}=await thirds(t,[...policies,['R6A','ai',all]],[...early,...trio()]);
  assert.deepEqual(tickers.map(row=>row.name),['OCI홀딩스','에스엘','삼성전자']);
  assert.deepEqual(rows.map(row=>row.id),['R5F','R5F-5']);      // neither an AI policy nor a policy of one stock
  assert.deepEqual(rows[1],{id:'R5F-5',from:null,through:null,days:0});
  const {drawdown,winRate,payoff,...rest}=rows[0], near=(a,b)=>assert.ok(Math.abs(a-b)<1e-9,a+' '+b);
  near(drawdown,300/101); near(winRate,300/7); near(payoff,4/3.5);
  assert.deepEqual(rest,{id:'R5F',from:'2026-12-28',through:'2026-12-30',days:3,net:-1,count:7,wins:3,losses:4,avgWin:4,avgLoss:-3.5,held:1,stopped:1,
    each:[{ticker:'010060',name:'OCI홀딩스',net:6},{ticker:'005850',name:'에스엘',net:-10.5},{ticker:'005930',name:'삼성전자',net:1.5}]});
});

test('thirds stop before a hole, use the newest revision and need every stock',async t=>{
  const rows=trio(), without=(ticker,day)=>rows.filter(row=>row[1]!==ticker || row[2]!==day);
  const [hole]=(await thirds(t,policies,without('005850','2026-12-29'))).rows;
  assert.deepEqual([hole.from,hole.through,hole.days,hole.net],['2026-12-28','2026-12-28',1,1]);
  const [late]=(await thirds(t,policies,without('005850','2026-12-30'))).rows;
  assert.deepEqual([late.through,late.days,late.net],['2026-12-29',2,-2]);
  const [revised]=(await thirds(t,policies,[...rows,['R5F','010060','2026-12-30',2,'forward',{net:12}]])).rows;
  assert.deepEqual([revised.net,revised.each[0].net,revised.count],[1,12,5]);
  assert.equal((await thirds(t,policies,rows.filter(row=>row[1]!=='005850'))).rows[0].days,0);
  assert.equal((await thirds(t,policies,days.filter(row=>row[4]==='lookback'))).rows[0].days,0);
  assert.equal(await thirds(t,[['R5F','range',['005930']],['R6A','ai',all]],[]),null);
});

test('no line of the lab says which policy trades or what is undecided',async t=>{
  // The registered notes keep the words of 25 December for ever. Only the rules after them are shown.
  const folder=new URL('../tools/swing_policy/candidates/',import.meta.url), bodies=[];
  for(const file of await readdir(folder)) if(file!=='R8F-LS.json') bodies.push(await readFile(new URL(file,folder),'utf8'));     // of another stock
  const root=await store(t,[],[]), db=new DatabaseSync(join(root,'../prism-swing-policy/policy.sqlite3'));
  for(const body of bodies) {
    db.prepare('INSERT INTO policies VALUES(?,?)').run(JSON.parse(body).id,body);
    db.prepare('INSERT INTO runs VALUES(?,?)').run(JSON.parse(body).id,at);
  }
  db.close();
  const content=await draw(t,(await ask(root,'010060')).body), cards=content.all().filter(el=>el.className==='lab-policy');
  assert.equal(cards.length,bodies.length);
  assert.ok(bodies.filter(body=>/지금 실전|아직 정하지 않았/.test(body)).length>=6);
  assert.doesNotMatch(content.textContent,/지금 실전|아직 정하지|후보이며|한 종목만/);
  // Nothing else of a note is lost.
  for(const body of bodies) {
    const {note}=JSON.parse(body), rest=note.slice(note.match(/^(?:지금 실전에 쓰는|R6 후보이며|강화한 분할매수 후보이며)/)?note.indexOf('. ')+2:0);
    assert.ok(rest.length>30 && cards.some(card=>card.textContent.includes(rest)),rest);
  }
});

test('a broken number stays unknown in thirds, on the server and on the screen',async t=>{
  const broken=change=>trio().map((row,i)=>i===8?[...row.slice(0,5),{...row[5],...change}]:row);
  const body=(await ask(await store(t,policies,broken({net:null,avgLoss:null,open:null})),'010060')).body, [row]=body.thirds.rows;
  assert.deepEqual([row.net,row.drawdown,row.avgLoss,row.payoff,row.held,row.each[2].net],[null,null,null,null,null,null]);
  assert.deepEqual([row.count,row.avgWin,row.stopped],[7,4,1]);
  const line=cells((await draw(t,body)).all().find(el=>el.tag==='table' && el.textContent.includes('종목별')))[0];
  assert.deepEqual(line.slice(1),['미확인','42.9% · 7건','4.00%','미확인','미확인','미확인','OCI홀딩스 +6.00% 에스엘 -10.50% 삼성전자 미확인',
    '보유 미확인 1개 종목은 누적 -10%로 멈춤']);
  const [none]=(await thirds(t,policies,broken({count:null,wins:'x',stopped:undefined}))).rows;
  assert.deepEqual([none.count,none.wins,none.winRate,none.avgWin,none.payoff,none.stopped],[null,null,null,null,null,null]);
});

test('the screen shows thirds between the comparison and the cards',async t=>{
  let body=(await ask(await store(t,policies,trio()),'010060')).body, content=await draw(t,body);
  assert.match(content.shown,/AI 간격과 고정 간격 비교.*세 종목에 1\/3씩 나누면\s+OCI홀딩스, 에스엘, 삼성전자가 각자 돈의 1\/3만 쓴다고 보고 더한 모의 성적입니다\. 실전의 종목과 비중은 현황에 있습니다\..*아직 첫 결과가 없는 정책 · 계산식 간격 · 다섯 번만 \(R5F-5\)\s+거래가 30건이 쌓이기 전에는 판단하지 않습니다\..*AI 간격 \(R5\)/s);
  assert.deepEqual(cells(content.all().filter(el=>el.tag==='table')[1]),[['계산식 간격 (R5F)3일 · 26.12.28 ~ 26.12.30','-1.00%','42.9% · 7건','4.00%','-3.50%','1.14','2.97%',
    'OCI홀딩스 +6.00% 에스엘 -10.50% 삼성전자 +1.50%','세 종목 가운데 1개 보유 중 1개 종목은 누적 -10%로 멈춤']]);
  const [row]=body.thirds.rows, change=more=>({...body,thirds:{...body.thirds,rows:[{...row,...more}]}});
  assert.doesNotMatch((await draw(t,change({count:30}))).shown,/쌓이기 전에는/);
  assert.match((await draw(t,change({count:0,wins:0,losses:0,winRate:null,avgWin:null,avgLoss:null,payoff:null,held:0,stopped:0}))).shown,/거래 없음\s+없음\s+없음\s+없음\s+2\.97%.*보유 없음\s+거래가 30건/s);
  body=(await ask(await store(t,policies,[]),'010060')).body;
  content=await draw(t,body);
  assert.match(content.shown,/등록한 다음 거래일부터 셉니다\. 첫 결과는 그날 저녁 계산 뒤에 나옵니다\./);
  assert.doesNotMatch(content.textContent,/종목별|쌓이기 전에는/);
  const two=await store(t,[['R5F','range',['010060','005850']]],trio().filter(row=>row[1]!=='005930'));
  content=await draw(t,(await ask(two,'010060')).body);
  assert.match(content.shown,/두 종목에 1\/2씩 나누면\s+OCI홀딩스, 에스엘이 각자 돈의 1\/2만.*보유 없음/s);
  assert.doesNotMatch((await draw(t,{...body,thirds:null})).shown,/씩 나누면/);
});

// ---- the policy without a stop (swing-policy-v4) ----
const eight=JSON.parse(await readFile(new URL('../tools/swing_policy/candidates/R8F.json',import.meta.url),'utf8'));
const buy=(price,qty)=>({minute:600,side:'buy',price,qty,cost:price*qty*.003}), sale=(price,qty)=>({minute:601,side:'sell',price,qty,cost:price*qty*.005,reason:'TARGET'});
const steps=(done,prices=[95400,88700,82000,75300,68600,62000])=>eight.rules.buys.map(({at,weight},i)=>({at,weight,price:prices[i],done:i<done}));
const h1=JSON.parse(await readFile(new URL('../tools/swing_policy/candidates/H1K20.json',import.meta.url),'utf8'));
async function eightStore(t,rows,policy=eight) {
  const root=await store(t,[['R5F','range',all]],[]), db=new DatabaseSync(join(root,'../prism-swing-policy/policy.sqlite3'));
  db.prepare('INSERT INTO policies VALUES(?,?)').run(policy.id,JSON.stringify(policy));
  db.prepare('INSERT INTO runs VALUES(?,?)').run(policy.id,at);
  for(const [day,phase,fills,mark,over,next,more] of rows) db.prepare("INSERT INTO lab VALUES(?,'010060',?,1,?)").run(policy.id,day,
    JSON.stringify({date:day,phase,plan,fills,mark,total:{...none,...over},next:next??null,...more}));
  db.close();
  return root;
}

test('a policy without a stop always shows the trade it still holds next to the finished ones',async t=>{
  const done={days:3,net:-1.5,count:1,wins:1,winRate:100,avgWin:9.5,open:true};
  const root=await eightStore(t,[['2026-12-23','lookback',[buy(100000,10)],100000,{open:true}],['2026-12-24','lookback',[],90000,{days:2,net:-1.5,open:true}],
    ['2026-12-28','forward',[buy(100000,10),sale(110000,10)],110000,{count:1}],['2026-12-29','forward',[buy(95400,16),buy(88700,17)],80000,done,
      {date:'2026-12-30',reason:null,allow:true,first:null,last:null,width:5,exit:false,steps:steps(2),sell:{gain:10,part:3,price:101500}}]]);
  const {body}=await ask(root,'010060'), policy=body.policies.find(p=>p.id==='R8F'), paid=(95400*16+88700*17)*1.003;
  assert.deepEqual({...policy.forward.held,net:null},{net:null,days:1,bought:2,places:6,weight:34});
  assert.ok(Math.abs(policy.forward.held.net-100*(80000*33*.995/paid-1))<1e-9);
  assert.deepEqual([policy.lookback.held.days,policy.lookback.held.weight],[2,17]);
  assert.ok(Math.abs(policy.lookback.held.net-100*(90000*.995/100300-1))<1e-9);
  assert.equal('held' in body.policies.find(p=>p.id==='R5F'),false);
  assert.deepEqual(body.thirds.rows.map(row=>row.id),['R5F']);          // that table has no room for the open trade
  assert.doesNotMatch(JSON.stringify(body),/cash|shares|equity/);
  const content=await draw(t,body), card=content.all().filter(el=>el.className==='lab-policy').at(-1);
  assert.match(card.children[0].textContent,/^\s*R8 · 손절 없이 나눠 사고팔기 \(R8F\) 등록 뒤 -1\.50% \(들고 있는 거래 -13\.69%\) · 참고 -1\.50% \(들고 있는 거래 -10\.72%\)$/);
  assert.match(card.textContent,/손실 중인 거래는 팔지 않고 남습니다.*들고 있는 거래를 꼭 함께 보십시오/);
  assert.match(card.textContent,/다음 매수 자리 · 3번째 82,000원 · 다음 매도 가격 101,500원\(평균 단가 \+10%, 남은 주식의 1\/3\).*정한 자리 · 1번째 95,400원 샀음, 2번째 88,700원 샀음, 3번째 82,000원,/s);
  assert.match(card.textContent,/100\.0% · 1건 \(끝난 거래만\).*등록 뒤 · 들고 있는 거래 · 평가 손익 -13\.69% · 1거래일째 · 산 비율 계좌의 34%\(6번 중 2번\)/s);
  assert.match(card.textContent,/끝난 거래 없음.*되돌려 본 기간 · 들고 있는 거래 · 평가 손익 -10\.72% · 2거래일째 · 산 비율 계좌의 17%\(6번 중 1번\)/s);
  // The other cards keep their words.
  assert.doesNotMatch(content.all().filter(el=>el.className==='lab-policy')[0].textContent,/들고 있는|끝난 거래만/);
});

// ---- swing-policy-v5: a part that is kept for good ----
const keep=(price,qty)=>({...buy(price,qty),minute:540,reason:'KEEP'}), lastCard=content=>content.all().filter(el=>el.className==='lab-policy').at(-1).textContent;
test('the kept part stands on a line of its own and is no trade',async t=>{
  const root=await eightStore(t,[['2026-12-23','lookback',[keep(100000,19)],90000,{net:-2}],
    ['2026-12-28','forward',[keep(100000,19),buy(95400,25)],100000,{open:true}],['2026-12-29','forward',[],80000,{days:2,net:-7,open:true}]],h1);
  const {body}=await ask(root,'010060'), policy=body.policies.find(p=>p.id==='H1K20'), {held,kept}=policy.forward;
  // One list of places for this stock, in the same shape as before.
  assert.deepEqual([policy.hold.buys,policy.hold.keep,policy.hold.wait],[h1.rules.buys['010060'],20,3]);
  assert.deepEqual({...held,net:null},{net:null,days:2,bought:1,places:7,weight:30,keep:true});
  assert.ok(Math.abs(held.net-100*(80000*.995/(95400*1.003)-1))<1e-9);
  assert.deepEqual({...kept,net:null},{state:'bought',price:100000,days:2,net:null});
  assert.ok(Math.abs(kept.net-100*(80000*.995/100300-1))<1e-9);
  assert.deepEqual([policy.lookback.held,policy.lookback.open,policy.lookback.kept.days],[null,false,1]);
  assert.deepEqual(body.thirds.rows.map(row=>row.id),['R5F']);
  assert.doesNotMatch(JSON.stringify(body),/cash|shares|equity/);
  const shown=lastCard(await draw(t,body));
  assert.match(shown,/R10F와 같고, 20%는 늘 들고 나머지로 나눠 사고팔기 \(H1K20\)/);
  assert.match(shown,/늘 드는 몫은 수익률과 낙폭에만 들어가고 승률에는 들어가지 않습니다\./);
  assert.match(shown,/첫 자리에 주문을 낸 거래일이 2일 지나도록 사지 못하면, 그다음 살 수 있는 날에는 마감 직전\(보통 15:15부터\)의 가격에 첫 몫을 삽니다\./);
  assert.match(shown,/등록 뒤 · 들고 있는 거래 · 평가 손익 -16\.81% · 2거래일째 · 산 비율 늘 드는 몫을 뺀 돈의 30%\(7번 중 1번\).*처음 돈의 20%는 늘 들고 있습니다 · 산 가격 100,000원 · 지금 손익 -20\.64% · 2거래일째/s);
  // The look back holds the kept part alone: no open trade, and not "보유 없음" either.
  assert.match(shown,/늘 드는 몫만 보유.*되돌려 본 기간 · 들고 있는 거래 없음/s);
  assert.doesNotMatch(shown,/보유 없음/);
});

test('the kept part that was not bought, or whose price nobody knows, says so',async t=>{
  const say=async(rows)=>lastCard(await draw(t,(await ask(await eightStore(t,rows,h1),'010060')).body));
  assert.match(await say([]),/처음 돈의 20%는 늘 들고 있습니다\. 첫 거래일에 사서 끝까지 팔지 않습니다\./);
  const waiting=await say([['2026-12-28','forward',[],100000,{}]]);
  assert.match(waiting,/보유 없음.*아직 사지 않았습니다\. 새로 살 수 있는 날에 삽니다/s);
  assert.match(await say([['2026-12-28','forward',[],3e6,{},null,{unkept:true}],['2026-12-29','forward',[],100000,{}]]),/한 주 값이 그보다 비싸 사지 않았습니다/);
  assert.match(await say([['2026-12-28','forward',[{...keep(100000,19),cost:null}],100000,{}]]),/산 가격 100,000원 · 지금 손익 미확인 · 1거래일째/);
  // Without a kept part nothing of it is said.
  const ten=JSON.parse(await readFile(new URL('../tools/swing_policy/candidates/R10F.json',import.meta.url),'utf8'));
  const body=(await ask(await eightStore(t,[['2026-12-28','forward',[buy(95400,31)],100000,{open:true}]],ten),'010060')).body, policy=body.policies.at(-1);
  assert.equal('kept' in policy.forward,false);
  assert.match(lastCard(await draw(t,body)),/R10에 가까운 모의 · 손절 없이 나눠 사고팔기 \(R10F\).*계좌의 30%\(7번 중 1번\)/s);
  assert.doesNotMatch(lastCard(await draw(t,body)),/늘 드/);
});

test('a form that this release does not know is left out and the others stay',async t=>{
  const root=await eightStore(t,[['2026-12-28','forward',[],100000,{}]],{...h1,contract:'swing-policy-v6'});
  assert.deepEqual((await ask(root,'010060')).body.policies.map(p=>p.id),['R5F']);
  assert.deepEqual(await labBooks(root,'010060'),[]);
});

test('without shares the policy says so, and what nobody knows is not a zero',async t=>{
  const empty=await ask(await eightStore(t,[['2026-12-28','forward',[],100000,{},{...plan,date:'2026-12-30',last:null}]]),'010060');
  assert.equal(empty.body.policies[1].forward.held,null);
  assert.match((await draw(t,empty.body)).textContent,/26\.12\.30 첫 매수 자리 · 전날 종가에서 -5\.63%.*등록 뒤 · 들고 있는 거래 없음/s);
  const broken=await ask(await eightStore(t,[['2026-12-28','forward',[{...buy(100000,10),cost:null}],null,{open:true}]]),'010060');
  assert.deepEqual(broken.body.policies[1].forward.held,{net:null,days:1,bought:1,places:6,weight:17});
  assert.match((await draw(t,broken.body)).textContent,/들고 있는 거래 · 평가 손익 미확인 · 1거래일째/);
  const lost=await ask(await eightStore(t,[['2026-12-28','forward',[],100000,{open:true}]]),'010060');
  assert.match((await draw(t,lost.body)).textContent,/평가 손익 미확인 · 미확인 · 산 비율 미확인/);
});

test('the lines about the next day name the place, the price or the reason',()=>{
  const day='2026-12-30', base={date:day,allow:true,reason:null,first:null,exit:false,sell:{gain:30,part:1,price:120000}};
  assert.deepEqual(holdPlanLines(null,day),['다음 매수 자리 · 미확인.']);
  assert.deepEqual(holdPlanLines({...plan,date:day,first:null,allow:false,reason:'NO_RANGE'},day),['다음 매수 자리 · 최근 변동폭을 계산할 자료가 모자라 첫 매수 가격을 정하지 못했습니다.']);
  assert.match(holdPlanLines({...base,steps:steps(6)},day)[0],/^정한 자리를 모두 샀습니다 · 다음 매도 가격 120,000원\(평균 단가 \+30%, 모두\)$/);
  assert.match(holdPlanLines({...base,allow:false,reason:'NO_BUY_DATE',steps:steps(1)},day)[0],/^다음 매수 자리 · 2번째 88,700원 · 매수 금지일이라 새로 사지 않습니다 · /);
  assert.deepEqual(holdPlanLines({...base,sell:null,steps:steps(1,[95400,null,null,null,null,null])},day),['다음 매수 자리 · 2번째 처음 산 뒤 7번째 거래일 시가 · 정해 둔 매도 가격 없음']);
  assert.deepEqual(holdPlanLines({...base,exit:true,sell:null,steps:steps(1)},day),['오늘 시가에 모두 팝니다. 가장 높은 종가에서 정한 만큼 내렸습니다.']);
});

test('a policy of one later stock changes nothing for the others and has a page of its own',async t=>{
  const root=await store(t,policies,trio()), before=(await ask(root,'010060')).body;
  await writeFile(join(root,'symbols.json'),JSON.stringify({'010060':'OCI홀딩스','005850':'에스엘','005930':'삼성전자','010120':'LS ELECTRIC'}));
  const db=new DatabaseSync(join(root,'../prism-swing-policy/policy.sqlite3'));
  db.prepare('INSERT INTO policies VALUES(?,?)').run('R8F-LS',await readFile(new URL('../tools/swing_policy/candidates/R8F-LS.json',import.meta.url),'utf8'));
  db.prepare('INSERT INTO runs VALUES(?,?)').run('R8F-LS',at);
  db.close();
  assert.ok(before.thirds.rows.length);
  assert.deepEqual((await ask(root,'010060')).body,before);
  const {status,body}=await ask(root,'010120');
  assert.deepEqual([status,body.name,body.policies.map(p=>p.id),body.compared??null],[200,'LS ELECTRIC',['R8F-LS'],null]);
  const {shown}=await draw(t,body,body);
  assert.match(shown,/R8 · 손절 없이 나눠 사고팔기 \(R8F-LS\)/);
  assert.match(shown,/등록만 했고 아직 계산하지 않았습니다/);
  assert.doesNotMatch(shown,/나누면|에스엘/);       // the table of the others stays on their pages
  assert.deepEqual((await labBooks(root,'010120')).map(({id,forward})=>[id,forward]),[['R8F-LS',null]]);
});
