// A stock that left the watchlist: on no list, without a warning, and its records still open.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {systemReport} from '../server/handlers/system-health.mjs';
import {titleSummary} from '../dashboard/swing/gui/health.mjs';
import {holdPlanLines,renderLab} from '../dashboard/swing/gui/lab-view.mjs';
import {renderStatus} from '../dashboard/swing/gui/watch-view.mjs';
import {Element,documentStub,globals,page,settle} from './fixtures/fake-dom.mjs';

const GONE={ticker:'005930',name:'삼성전자',left:'2026-12-31'}, NOTE='삼성전자 · 2026-12-31에 관심종목에서 뺐습니다. 기록은 그날까지입니다.';

async function state(t,role) {
  const base=await mkdtemp(join(tmpdir(),'left-')), root=join(base,'prism-watchlist'), db1=join(base,'prism-agent-db1');
  t.after(()=>rm(base,{recursive:true}));
  for(const folder of [join(root,'005930'),db1,join(base,'prism-swing-policy')]) await mkdir(folder,{recursive:true});
  await writeFile(join(db1,'unified.json'),JSON.stringify({version:1,stores:{'prism-watchlist/market':'stores/watch'}}));
  const watch=name=>({name,role:'watch',sealed:[]});
  await writeFile(join(db1,'registry.json'),JSON.stringify({version:1,symbols:{'005850':watch('에스엘'),
    '005930':role==='left'?{name:'삼성전자',role,left:GONE.left,sealed:[]}:watch('삼성전자'),'010060':watch('OCI홀딩스'),
    '000660':{name:'SK하이닉스',role:'research',sealed:[]}}}));
  const db=new DatabaseSync(join(base,'prism-swing-policy/policy.sqlite3')), all=['010060','005850','005930'];
  db.exec(`CREATE TABLE policies(id,body);CREATE TABLE runs(id,at);
    CREATE TABLE lab(id,ticker,day,revision INTEGER,body);CREATE TABLE lab_runs(at,ticker,through,waiting,reason,added,revised)`);
  db.prepare('INSERT INTO policies VALUES(?,?)').run('R5F',JSON.stringify({contract:'swing-policy-v2',id:'R5F',tickers:all,note:'설명',rules:{distances:'range'}}));
  db.prepare('INSERT INTO runs VALUES(?,?)').run('R5F','2026-12-25T03:00:00.000000+00:00');
  for(const ticker of all) db.prepare('INSERT INTO lab VALUES(?,?,?,?,?)').run('R5F',ticker,'2026-12-28',1,JSON.stringify({date:'2026-12-28',phase:'forward',
    plan:{reason:null,allow:true},total:{days:1,net:1,drawdown:0,count:0,wins:0,losses:0,winRate:null,avgWin:null,avgLoss:null,payoff:null,open:false,stopped:false},next:null}));
  db.close();
  return root;
}

for(const role of ['watch','left']) test('the server with a stock that is '+role,async t=>{
  const root=await state(t,role), saved=process.env.PRISM_WATCH_ROOT, server=createLocalDashboardServer(), gone=role==='left';
  process.env.PRISM_WATCH_ROOT=root;
  t.after(()=>{ server.closeAllConnections(); server.close(); if(saved===undefined) delete process.env.PRISM_WATCH_ROOT; else process.env.PRISM_WATCH_ROOT=saved; });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const get=async path=>{ const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/gui/v1/'+path); return [r.status,await r.json()]; };
  const codes=gone?['005850','010060']:['005850','005930','010060'];
  for(const path of ['watchlist','snapshot?view=watchlist']) {
    const [status,body]=await get(path);
    assert.deepEqual([status,body.items.map(row=>row.ticker).sort(),body.left],[200,codes,gone?[GONE]:[]]);
  }
  for(const path of ['symbol-chart?','symbol-days?','policy-lab?']) {
    const [status,body]=await get(path+'ticker=005930');
    assert.deepEqual([status,body.ticker,body.name,body.left],[200,'005930','삼성전자',gone?GONE.left:undefined],path);
    for(const other of ['000660','999999']) assert.equal((await get(path+'ticker='+other))[0],404);
  }
  assert.equal((await get('snapshot?view=paper-policy&ticker=005930'))[1].watch.name,'삼성전자');
  // The stock itself keeps its result. The table of all stocks goes on without it.
  assert.equal((await get('policy-lab?ticker=005930'))[1].policies[0].forward.net,1);
  assert.equal((await get('policy-lab?ticker=005930'))[1].thirds===null,gone);
  assert.deepEqual((await get('policy-lab?ticker=010060'))[1].thirds.tickers.map(row=>row.ticker).sort(),codes);

  const day='2026-12-31', at=day+'T09:30:00+09:00';
  const body={at,session:true,calendar:{day,previous:'2026-12-30',open:'09:00',close:'15:30'},stale:false,rows:{},symbols:{},oci:{}};
  const env={PRISM_LIVE_OCI_ROOT:root,PRISM_KIS_TITLES_ROOT:root,PRISM_WATCH_ROOT:root}, report=await systemReport(body,env,Date.parse(at));
  assert.deepEqual(Object.keys(report.kisTitles).sort(),codes);
  assert.equal(titleSummary(report.kisTitles).some(line=>line.startsWith('삼성전자')),!gone);
  // LS ELECTRIC takes the place of the stock that left. Beside three others it gets no titles.
  const file=join(root,'../prism-agent-db1/registry.json'), written=JSON.parse(await readFile(file,'utf8'));
  written.symbols['010120']={name:'LS ELECTRIC',role:'watch',sealed:[]};
  await writeFile(file,JSON.stringify(written));
  const {kisTitles}=await systemReport(body,env,Date.parse(at));
  assert.deepEqual(Object.keys(kisTitles).sort(),gone?['005850','010060','010120']:codes);
  assert.equal(titleSummary(kisTitles).some(line=>line.startsWith('LS ELECTRIC')),gone);
});

test('the pages of a stock that left say so once and ask for nothing new',async t=>{
  const nodes=Object.fromEntries(['h1','#content','#symbol-tabs','#watch-state'].map(key=>[key,new Element(key)])), sent=[];
  const location={hash:'#/agentic-decision/005930',hostname:'127.0.0.1',replace(){}};
  const items=[{ticker:'005850',name:'에스엘'},{ticker:'010060',name:'OCI홀딩스'}], tab=Object.assign(new Element('a'),{dataset:{tabId:'symbol'}});
  let change;
  globals(t,{location,history:{replaceState(){}},window:{addEventListener(_,fn){ change=fn; }},ResizeObserver:class { observe(){} disconnect(){} },
    document:documentStub({querySelector:key=>nodes[key]??null,querySelectorAll:()=>[tab]}),
    fetch:async url=>{
      sent.push(url);
      if(url.endsWith('/watchlist')) return Response.json({items,left:[GONE]});
      if(!url.includes('/snapshot')) return new Response('{}',{status:503});
      const query=new URL(url,'http://x').searchParams;
      return Response.json({view:query.get('view'),ticker:query.get('ticker'),today:'2027-01-04',days:[],watch:{decisionEligible:false},live:{items:[]},
        paperDecision:{policy:'s1',scheduled:{noPlan:true},history:[{date:'2026-12-30',action:'ALLOW',risk:'LOW',rationale:'이유'}]}});
    }});
  for(const name of ['symbol-view','research-view']) await import('../dashboard/swing/gui/'+name+'.mjs');
  await import('../dashboard/swing/gui/app.mjs');
  await settle();
  const shown=()=>nodes['#content'].textContent, notes=()=>nodes['#content'].all().filter(el=>el.className==='left-note').map(el=>el.textContent);
  assert.deepEqual(notes(),[NOTE]);
  assert.match(shown(),/지난 결정/);
  assert.doesNotMatch(shown(),/오늘의 결정|장전 판단이 없어|회사 공시|판단 모델/);
  for(const [hash,path] of [['#/symbol/005930/paper','symbol-chart?ticker=005930'],['#/research/005930','view=paper-policy&ticker=005930']]) {
    location.hash=hash;
    change();
    await settle();
    assert.deepEqual(notes(),[NOTE],hash);
    assert.ok(sent.some(url=>url.includes(path)),hash);
  }
  // The buttons and the menu stay with the watchlist.
  assert.deepEqual(nodes['#symbol-tabs'].children.map(el=>el.textContent),['OCI홀딩스','에스엘']);
  assert.equal(tab.href,'#/symbol/010060');
  location.hash='#/symbol/999999';
  change();
  await settle();
  assert.match(shown(),/선택한 종목을 찾을 수 없습니다/);
  // LS ELECTRIC is a retired stock until it is on the watchlist.
  const go=async hash=>{ location.hash=hash; change(); await settle(); };
  await go('#/research/010120');
  assert.match(shown(),/LS ELECTRIC · 과거 기록.*더 이상 운용하지 않는 종목/s);
  items.push({ticker:'010120',name:'LS ELECTRIC'});
  await go('#/symbol/010120');
  assert.doesNotMatch(shown(),/찾을 수 없습니다/);
  await go('#/research/010120');
  assert.match(shown(),/정책 비교 · LS ELECTRIC/);
  assert.doesNotMatch(shown(),/더 이상 운용하지 않는/);
});

test('the first page has one small link to it, and only when there is one',async t=>{
  const none={state:'missing'};
  for(const left of [[GONE],[]]) {
    globals(t,{document:documentStub(),fetch:async()=>Response.json({view:'watchlist',items:[],left})});
    const ui=page(), view=renderStatus({live:{run:{now:'2026-12-31T10:00:00+09:00',today:'2026-12-31',status:none,preflight:none,feed:none}}},ui);
    await settle();
    view.disconnect();
    const link=ui.content.all().find(el=>el.href==='#/symbol/005930');
    assert.equal(link?.textContent,left.length?'삼성전자':undefined);
    assert.equal(ui.content.textContent.includes('뺀 종목'),left.length>0);
  }
});

test('its policies show results and no next step',async t=>{
  const policy={id:'R8F',note:'설명',hold:{},distances:'range',reference:false,lookback:null,forward:null,next:null,revised:0};
  const data={ticker:'005930',name:'삼성전자',state:'ok',today:'2027-01-04',checked:null,policies:[policy,{...policy,id:'R7F',hold:undefined}],thirds:null,compared:null,gap:null};
  const [next]=holdPlanLines(null,data.today);
  for(const left of [GONE.left,undefined]) {
    globals(t,{fetch:async()=>Response.json({...data,left})});
    const ui=page();
    renderLab(ui,GONE);
    await settle();
    assert.equal(ui.content.textContent.includes(next),!left);
    assert.equal(ui.content.textContent.includes('다음 매수 간격'),!left);
  }
});
