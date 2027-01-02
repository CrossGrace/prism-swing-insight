import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {watchSnapshot} from '../server/handlers/watch-summary.mjs';
import {liveBook,liveRecord,ranPolicies,symbolChart} from '../server/handlers/symbol-chart.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {paperLine,roundTrips,tripStats} from '../dashboard/swing/gui/model.mjs';
import {chartView,lineChart,mountChart} from '../dashboard/swing/gui/chart.mjs';
import {entryView,renderSymbol} from '../dashboard/swing/gui/symbol-view.mjs';
import {liveDays} from '../server/handlers/live-days.mjs';

// ---- the stores ----
const stamp=(day,time='00:00')=>new Date(day+'T'+time+':00+09:00').toISOString().replace('Z','000+00:00');
const dayOf=i=>new Date(Date.UTC(2023,0,2)+i*86400000).toISOString().slice(0,10);
async function store(folder) {
  await mkdir(folder,{recursive:true});
  const db=new DatabaseSync(join(folder,'mi.sqlite3'));
  db.exec(`CREATE TABLE db1_raw(id TEXT PRIMARY KEY,seen TEXT);
    CREATE TABLE db1_bars(id TEXT,symbol TEXT,interval TEXT,origin TEXT,basis TEXT,start TEXT,end TEXT,ohlcv TEXT,confirmed INT,written TEXT,available TEXT)`);
  let id=0;
  return {close:()=>db.close(),save(day,close,at,{time,confirmed=1,ticker='005930',origin='receipt',basis='unadjusted',...values}={}) {
    db.prepare('INSERT INTO db1_raw VALUES(?,?)').run(String(++id),stamp(at));
    const start=stamp(day,time);
    db.prepare('INSERT INTO db1_bars VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(String(id),ticker,time?'1m':'1d',origin,basis,start,
      new Date(Date.parse(start)+(time?60000:86400000)).toISOString(),
      JSON.stringify({open:String(close),high:String(close+1),low:String(close-1),close:String(close),volume:'5',...values}),confirmed,stamp(at),stamp(at));
  }};
}
async function setup(t,names={'005930':'삼성전자','010060':'OCI홀딩스'}) {
  const state=await mkdtemp(join(tmpdir(),'symbol-chart-')), root=join(state,'prism-watchlist');
  t.after(()=>rm(state,{recursive:true,force:true}));
  await mkdir(root);
  await writeFile(join(root,'symbols.json'),JSON.stringify(names));
  return {state,root,ask:(query,options)=>symbolChart(root,new URLSearchParams(query),{env:{},...options})};
}

test('daily bars come from both stores, newest receipt first, at most 750 and with their time',async t=>{
  const {state,root,ask}=await setup(t);
  const archive=await store(join(state,'prism-minute-archive/market')), watch=await store(join(root,'market'));
  for(let i=0;i<760;i++) archive.save(dayOf(i),1000+i%7,dayOf(i+1));
  // A later correction, a withdrawn bar, an adjusted copy and a malformed bar.
  archive.save(dayOf(700),1111,dayOf(705));
  watch.save(dayOf(759),1040,dayOf(761));
  watch.save(dayOf(758),0,dayOf(761),{confirmed:0});
  watch.save(dayOf(757),900,dayOf(762),{basis:'adjusted'});
  watch.save(dayOf(760),1010,dayOf(761),{high:'1'});
  archive.save(dayOf(759),1005,dayOf(760),{time:'09:00'});
  archive.save(dayOf(759),1006,dayOf(760),{time:'09:02'});
  watch.save(dayOf(759),1007,dayOf(761),{time:'09:02'});
  archive.close(); watch.close();
  const {status,body}=await ask({ticker:'005930'}), {rows,asOf}=body.daily, close=day=>rows.find(r=>r[0]===day)?.[4];
  assert.equal(status,200);
  assert.equal(rows.length,750);
  assert.equal(rows.at(-1)[0],dayOf(759));
  assert.ok(rows.every((r,i)=>!i || r[0]>rows[i-1][0]));
  assert.equal(close(dayOf(700)),1111);
  assert.equal(close(dayOf(759)),1040);
  assert.equal(close(dayOf(757)),1000+757%7);
  assert.equal(asOf,stamp(dayOf(761)));
  assert.equal(body.minutesFrom,dayOf(759));
  assert.equal(body.live,null);
  assert.deepEqual(body.missing,[{part:'paper',reason:'EMPTY'}]);
  const day=await ask({ticker:'005930',day:dayOf(759)});
  assert.deepEqual(day.body.rows.map(r=>[r[0],r[4]]),[['09:00',1005],['09:02',1007]]);
  assert.deepEqual((await ask({ticker:'005930',day:dayOf(3)})).body.rows,[]);
  for(const query of [{},{ticker:'5930'},{ticker:'005930',day:'2026-02-30'},{ticker:'005930',day:''},{ticker:'005930',view:'x'}])
    assert.equal((await ask(query)).status,400);
  assert.equal((await ask({ticker:'000660'})).status,404);
});

test('the large and the small form of a store give the same chart, day and summary',async t=>{
  const hash=text=>createHash('sha256').update(text).digest('hex'), answers=[];
  for(const form of ['schema.sql','compact.sql']) {
    const {root,ask}=await setup(t);
    await mkdir(join(root,'market'));
    const db=new DatabaseSync(join(root,'market/mi.sqlite3'));
    db.exec(await readFile(new URL('../mi_service/dbv1/'+form,import.meta.url),'utf8'));
    if(form==='compact.sql') db.exec('CREATE TABLE db1_config(calendar)');
    db.prepare(`INSERT INTO db1_config VALUES(?${form==='compact.sql'?'':",'','fixture'"})`)
      .run(JSON.stringify({watch_prices:1,symbols:['005930']}));
    const save=(day,time,close,at,confirmed=1)=>{
      const start=stamp(day,time||'09:00'), minutes=time?1:390, seen=stamp(at);
      const end=new Date(Date.parse(start)+minutes*60000).toISOString().replace('Z','000+00:00'), interval=time?'1m':'1d';
      const natural=JSON.stringify(['005930',interval,start,end,'unadjusted']), [open,high,low]=[close-1,close+2,close-3];
      const body=JSON.stringify(time?[time.replace(':','')+'00',open,high,low,close,7]:{stck_clpr:String(close)});
      const revision=hash(natural+body+seen), id=hash('kis'+revision);
      db.prepare("INSERT INTO db1_raw VALUES(?,'kis',?,?,?,?,NULL,?,?,'receipt')").run(id,natural,revision,hash(body),body,seen,seen);
      db.prepare("INSERT INTO db1_bars VALUES(?,'005930',?,?,?,'unadjusted',?,?,?,?,'receipt',?)").run(id,interval,start,end,revision,
        confirmed?JSON.stringify({close:String(close),high:String(high),low:String(low),open:String(open),volume:'7'}):null,confirmed,seen,seen);
    };
    for(let i=0;i<9;i++) save(dayOf(i),null,1000+i,dayOf(i+1));
    save(dayOf(4),null,1100,dayOf(8)); save(dayOf(5),null,1005,dayOf(8),0);        // Corrected and withdrawn.
    for(const time of ['09:00','09:01','15:19']) save(dayOf(8),time,1010,dayOf(9));
    save(dayOf(8),'09:01',1020,dayOf(10)); save(dayOf(7),'15:19',900,dayOf(8));
    db.close();
    const row={ticker:'005930',decisionEligible:false,as_of:stamp(dayOf(11)),daily:{through:dayOf(8)},minute:{through:dayOf(8)}};
    await mkdir(join(root,'005930'));
    await writeFile(join(root,'005930/prices.json'),JSON.stringify(row));
    const chart=await ask({ticker:'005930'}), day=await ask({ticker:'005930',day:dayOf(8)});
    assert.deepEqual(chart.body.daily.rows.map(r=>r[4]),[1000,1001,1002,1003,1100,1006,1007,1008]);
    assert.equal(chart.body.minutesFrom,dayOf(7));
    assert.deepEqual(day.body.rows.map(r=>[r[0],r[4]]),[['09:00',1010],['09:01',1020],['15:19',1010]]);
    const summary=await watchSnapshot(root,new URLSearchParams({ticker:'005930',view:'live-status'}));
    assert.match(JSON.stringify(summary),/1100/);
    answers.push(JSON.stringify([chart,day,summary]));
  }
  assert.equal(answers[0],answers[1]);
});

test('a split cuts the older scale, and an empty store says what is missing',async t=>{
  const {root,ask}=await setup(t);
  assert.deepEqual((await ask({ticker:'005930'})).body.missing.map(m=>m.part+' '+m.reason),['daily EMPTY','minutes EMPTY','paper EMPTY']);
  const watch=await store(join(root,'market'));
  for(const [i,close] of [5000,5010,1000,1010].entries()) watch.save(dayOf(i),close,dayOf(9));
  watch.close();
  const {body}=await ask({ticker:'005930'});
  assert.deepEqual(body.daily.rows.map(r=>r[4]),[1000,1010]);
  assert.deepEqual(body.missing[0],{part:'daily',reason:'SPLIT',day:dayOf(2)});
});

test('real fills and orders keep no broker number, practice and unsent orders stay out',async t=>{
  const root=await mkdtemp(join(tmpdir(),'live-book-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const write=async(day,events,mode=0o600)=>{
    await mkdir(join(root,day),{mode:0o700});
    await writeFile(join(root,day,'events.jsonl'),events.map(e=>typeof e==='string'?e:JSON.stringify(e)).join('\n')+'\n',{mode});
  };
  const at=time=>'2026-01-05T'+time+':00+09:00', live={book:'LIVE/r5'};
  await write('2026-01-05',[{...live,type:'session',at:at('08:55'),fee:0.001,tax:0.002},
    {...live,type:'intent',at:at('09:01'),id:'secret-1',side:'buy',stage:1,limit:1000,qty:3,reason:null},
    {...live,type:'accepted',at:at('09:01'),id:'secret-1',broker:'0000012345'},
    {...live,type:'fill',at:at('09:02'),id:'secret-1',filled:1,amount:1000},
    {...live,type:'fill',at:at('09:03'),id:'secret-1',filled:3,amount:2990},
    {book:'DRY_RUN/r5',type:'intent',at:at('09:01'),id:'practice',side:'buy',stage:1,limit:1000,qty:9},
    {...live,type:'intent',at:at('09:04'),id:'a',side:'buy',stage:2,limit:900,qty:1},{...live,type:'closed',at:at('09:05'),id:'a',state:'not_submitted'},
    {...live,type:'intent',at:at('09:04'),id:'b',side:'buy',stage:2,limit:900,qty:1},{...live,type:'closed',at:at('09:05'),id:'b',state:'cancelled'},
    {...live,type:'intent',at:at('10:00'),id:'c',side:'sell',stage:1,limit:1100,qty:3,reason:'TAKE'},
    {...live,type:'fill',at:at('10:01'),id:'c',filled:3,amount:3300},'{"torn":\x18']);
  await write('2026-01-08',[{...live,type:'session',policy:'r6',at:at('08:55'),fee:0,tax:0},      // R6 writes into the same book
    {...live,type:'intent',at:at('09:01'),id:'d',side:'buy',stage:1,limit:1000,qty:3},{...live,type:'fill',at:at('09:02'),id:'d',filled:3,amount:3000}]);
  await write('2026-01-06',[],0o644);
  await write('2026-01-07',[]);
  const book=await liveBook(root,'2026-01-06');
  assert.doesNotMatch(JSON.stringify(book),/secret|12345|practice/);
  assert.equal(book.from,'2026-01-05');
  assert.deepEqual(book.unread,['2026-01-06']);
  assert.deepEqual(book.fills.map(f=>[f.time,f.side,f.qty,f.price]),[['09:02','buy',1,1000],['09:03','buy',2,995],['10:01','sell',3,1100]]);
  assert.ok(Math.abs(book.fills[2].cost-3300*0.003)<1e-9);
  assert.deepEqual((await liveBook(root,'2026-01-08')).fills.map(f=>f.policy),['r5','r5','r5','r6']);
  assert.deepEqual(book.orders.map(o=>[o.stage,o.side,o.state,o.filled]),[[1,'buy','FILLED',3],[2,'buy','CANCELLED',0],[1,'sell','FILLED',3]]);
});

test('account figures leave the server for the owner only',async t=>{
  const {state,root}=await setup(t), at='2026-12-23T10:00:00+09:00';
  const live=await mkdtemp('/tmp/symbol-live-');
  t.after(()=>rm(live,{recursive:true,force:true}));
  execFileSync('python3',['-B','-m','tools.swing_stage_fixtures','--scenario','holding','--at',at,live],
    {cwd:fileURLToPath(new URL('../',import.meta.url)),env:{PATH:process.env.PATH,PRISM_DISABLE_SIGNAL_PUBLISH:'1',PYTHONDONTWRITEBYTECODE:'1'}});
  const env={PRISM_LIVE_OCI_ROOT:join(live,'practice'),PRISM_FEED_ROOT:join(live,'feed')}, now=Date.parse(at);
  const ask=(ticker,trusted)=>symbolChart(root,new URLSearchParams({ticker}),{env,trusted,now}).then(r=>r.body.live);
  const own=await ask('010060',true), other=await ask('010060',false);
  assert.equal(own.position.held,true);
  assert.equal(own.book.fills.length,1);
  assert.equal(own.synthetic,true);
  assert.equal(other.restricted,true);
  for(const key of ['position','pnl','book','days']) assert.equal(key in other,false,key);
  assert.equal(await ask('005930',true),null);
  // The next morning has no record yet, so the approval names the policy.
  const early=Date.parse('2026-12-24T08:30:00+09:00'), approved='2026-12-24T08:12:00+09:00';
  await writeFile(join(env.PRISM_LIVE_OCI_ROOT,'approval-status.json'),JSON.stringify({version:1,ticker:'010060',event:'STANDING',
    at:approved,standingAt:approved,policy:'r7'}),{mode:0o600});
  const morning=join(live,'prism-r5','010060','2026-12-24');
  await mkdir(morning,{recursive:true});
  await writeFile(join(morning,'plan.json'),JSON.stringify({version:1,policy:'r5',ticker:'010060',date:'2026-12-24',completed:'2026-12-24T08:21:00+09:00',
    priorClose:181100,status:'ALLOW',recipe:'mhl/2/2/own/none/c10/six/both',levels:[7,9,11,15,19,24],weights:[7,7,8,11,12,10],targets:[],
    stop:6,stopFrom:6,hold:10,exitAt:'close'}),{mode:0o600});
  const next=(await symbolChart(root,new URLSearchParams({ticker:'010060'}),{env,trusted:false,now:early})).body.live;
  assert.deepEqual([next.next,next.plan.stages.map(s=>s.weight)],['r7',[14,3,3,3,3]]);
  assert.equal('next' in await ask('010060',true),false);

  // The route decides trust as the live status page does.
  const keep={...process.env}, server=createLocalDashboardServer().listen(0,'127.0.0.1');
  t.after(()=>{ server.close(); for(const key of ['PRISM_WATCH_ROOT','PRISM_LIVE_OCI_ROOT','PRISM_FEED_ROOT']) if(keep[key]===undefined) delete process.env[key]; else process.env[key]=keep[key]; });
  Object.assign(process.env,{PRISM_WATCH_ROOT:root,...env});
  await once(server,'listening');
  const get=async(headers,method='GET')=>{ const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/gui/v1/symbol-chart?ticker=010060',{method,headers}); return [r.status,await r.json()]; };
  assert.equal((await get({},'POST'))[0],405);
  assert.equal((await get({}))[1].live.restricted,true);
  assert.equal((await get({'sec-fetch-site':'cross-site'}))[1].live.restricted,true);
  for(const headers of [{'sec-fetch-site':'same-origin'},{'x-prism-owner':'1'}]) assert.equal('restricted' in (await get(headers))[1].live,false);
  assert.ok(state);
});

// ---- trades ----
const fill=(date,side,price,qty,cost=0,time='09:10')=>({date,time,side,price,qty,cost});
test('split buys and sells become one round trip with costs, and a broken chain stays unknown',()=>{
  const trips=roundTrips([fill('2026-01-05','buy',100,2,1),fill('2026-01-06','buy',90,2,1),fill('2026-01-07','sell',110,3,2),fill('2026-01-08','sell',110,1,1),
    fill('2026-01-09','buy',100,1,0),fill('2026-01-09','sell',90,1,0),fill('2026-01-12','buy',50,4,0)]);
  assert.deepEqual(trips.map(t=>[t.rows.length,t.closed]),[[1,false],[2,true],[4,true]]);
  assert.deepEqual(trips[2].balances,[2,4,1,0]);
  assert.equal(trips[2].pnl,440-3-(380+2));
  assert.equal(trips[0].average,50);
  assert.equal(trips[0].net,null);
  const stats=tripStats(trips);
  assert.deepEqual([stats.count,stats.wins,stats.losses,stats.winRate],[2,1,1,50]);
  assert.ok(Math.abs(stats.avgLoss+10)<1e-9 && Math.abs(stats.payoff-stats.avgWin/10)<1e-9);
  assert.equal(roundTrips([fill('2026-01-05','sell',100,1)]),null);
  // A fill without a known cost gives no result instead of a better one.
  assert.equal(tripStats(roundTrips([fill('2026-01-05','buy',100,1,null),fill('2026-01-06','sell',110,1)])),null);
  assert.equal(tripStats([]).winRate,null);
});

// ---- the page ----
class Element {
  constructor(tag) { this.tag=tag; }
  children=[]; attrs={}; dataset={}; own=''; hidden=false; clientWidth=354;
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children=items; this.own=''; }
  set textContent(v) { this.children=[]; this.own=String(v); }
  get textContent() { return this.own+this.children.map(c=>c.textContent).join(' '); }
  setAttribute(k,v) { this.attrs[k]=String(v); }
  getBoundingClientRect() { return {left:0,top:0,width:this.clientWidth}; }
  all() { return [this,...this.children.flatMap(c=>c.all())]; }
  scrollIntoView() {}
}
const kit={add(parent,tag,text,name) { const el=new Element(tag); if(text!=null) el.textContent=text; if(name) el.className=name; parent.append(el); return el; },
  button(parent,label,click) { const el=kit.add(parent,'button',label); el.onclick=click; return el; }};
function browser(t,answers={}) {
  const saved=['document','ResizeObserver','fetch'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]);
  t.after(()=>saved.forEach(([key,old])=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]));
  globalThis.document={createElementNS:(_,tag)=>new Element(tag),hidden:true};
  globalThis.ResizeObserver=class { observe() {} disconnect() {} };
  const asked=[];
  globalThis.fetch=async(url,options)=>{
    asked.push([url,options.method]);
    const found=Object.entries(answers).find(([part])=>url.includes(part))?.[1];
    return {ok:!!found,status:found?200:503,headers:{get:()=>'application/json'},json:async()=>structuredClone(found)};
  };
  return asked;
}
const rows=Array.from({length:300},(_,i)=>{ const close=1190+Math.round(120*Math.sin(i/6)+20*Math.sin(i)); return [dayOf(i),close-5,close+20,close-20,close,1000+i%50]; });
const bars=rows.map(([date,open,high,low,close,volume])=>({date,open,high,low,close,volume}));
function chart(t,source,width=354) {
  browser(t);
  const box=new Element('div'), view=chartView(), picked=[];
  box.clientWidth=width;
  const own={...kit,add:(...a)=>Object.assign(kit.add(...a),{clientWidth:width})};
  const ui=mountChart(own,box,view,{loadDay:async()=>[],onPick:f=>picked.push(f)});
  ui.update({name:'시험',daily:bars,minutesFrom:null,fills:[],levels:[],splits:[],...source});
  const all=test=>box.all().filter(test);
  return {ui,view,box,picked,svg:()=>all(e=>e.tag==='svg')[0],over:name=>all(e=>e.attrs['data-overlay']===name),
    at:key=>all(e=>key in e.attrs),button:name=>all(e=>e.tag==='button' && e.textContent===name)[0],
    text:name=>all(e=>e.className===name)[0].textContent};
}

test('only the picker of the current frame shows, also before any bar has arrived',t=>{
  browser(t);
  for(const frame of ['day','minute']) {
    const box=new Element('div'), view=Object.assign(chartView(),{frame});
    mountChart(kit,box,view,{loadDay:async()=>[]});
    const [,range,day]=box.all().filter(e=>e.className==='chart-set');
    assert.deepEqual([range.hidden,day.hidden],[frame==='minute',frame!=='minute']);
  }
});

for(const width of [354,1150]) test('every overlay stays inside the picture and follows its button at '+width,t=>{
  const c=chart(t,{levels:[{name:'손절',price:1050,color:'#000'}]},width);
  assert.equal(c.over('ma').length,4);
  assert.equal(c.over('rsi').length,0);
  assert.match(c.text('chart-legend'),/120일 +[\d,]+/);
  for(const [name,key] of [['구름대','cloud'],['추세선','trend'],['지지·저항','zone'],['거래 많은 가격','profile'],['RSI','rsi']]) {
    assert.equal(c.button(name).attrs['aria-pressed'],'false');
    c.button(name).onclick();
    assert.equal(c.button(name).attrs['aria-pressed'],'true');
    assert.ok(c.over(key).length,key);
  }
  // One panel below the volume at a time.
  c.button('MACD').onclick();
  assert.equal(c.button('RSI').attrs['aria-pressed'],'false');
  assert.equal(c.over('rsi').length,0);
  assert.equal(c.over('macd').length,2);
  const height=+c.svg().attrs.height;
  for(const el of [...c.over('macd'),...c.over('ma'),...c.over('cloud')]) for(const [,x,y] of el.attrs.d.matchAll(/[ML]([\d.-]+) ([\d.-]+)/g)) {
    assert.ok(+x>=0 && +x<=width);
    if(el.attrs['data-overlay']==='macd') assert.ok(+y>=0 && +y<=height);
    else assert.match(el.attrs['clip-path'],/^url\(#chart-clip-\d+\)$/);
  }
  assert.doesNotMatch(JSON.stringify(c.box.all().map(e=>e.attrs)),/NaN|undefined|null/);
  // Names of lines and zones never cover each other.
  const heights=c.box.all().filter(e=>e.attrs.class==='chart-label' && e.attrs['data-overlay']).map(e=>+e.attrs.y).sort((a,b)=>a-b);
  assert.ok(heights.length>2);
  heights.slice(1).forEach((y,i)=>assert.ok(y-heights[i]>=13,heights.join()));
  for(const name of ['이동평균','구름대','추세선','지지·저항','거래 많은 가격','MACD']) c.button(name).onclick();
  assert.equal(c.box.all().filter(e=>['ma','cloud','trend','zone','profile','rsi','macd'].includes(e.attrs['data-overlay'])).length,0);
});

test('an indicator without enough bars is switched off and says why',t=>{
  const c=chart(t,{daily:bars.slice(0,40)});
  for(const name of ['구름대','MACD']) assert.equal(c.button(name).disabled,true);
  assert.equal(c.button('RSI').disabled,false);
  assert.match(c.text('chart-reason'),/구름대\(봉 52개 이상 필요\).*MACD\(봉 61개 이상 필요\).*40개/);
  assert.match(c.text('chart-legend'),/60일 자료 부족/);
  assert.equal(c.over('ma').length,2);
});

test('buys point up below the bar, sells point down above it, one mark per bar and side',t=>{
  const fills=[fill(bars[290].date,'buy',1300,1),fill(bars[290].date,'buy',1290,3),fill(bars[295].date,'sell',1350,4),fill(bars[10].date,'buy',1,1)];
  const c=chart(t,{fills,trade:{from:bars[290].date,to:bars[295].date,buy:1292.5,sell:1350}}), marks=c.at('data-side');
  assert.deepEqual(marks.map(m=>m.attrs['data-side']),['buy','sell']);
  const start=+c.svg().attrs['data-bars'], y=el=>+el.attrs.d.match(/^M[\d.]+ ([\d.]+)/)[1], tip=el=>+el.attrs.d.match(/l-?[\d.]+ (-?[\d.]+)/)[1];
  assert.ok(start<300);
  assert.ok(tip(marks[0])>0 && tip(marks[1])<0);
  const [lowBar,highBar]=[290,295].map(i=>c.at('data-point').find(p=>+p.attrs['data-point']===i-(300-start)));
  assert.ok(y(marks[0])>+lowBar.attrs.y+ +lowBar.attrs.height);
  assert.ok(y(marks[1])<+highBar.attrs.y);
  assert.match(marks[0].textContent,/매수 2건 · 4주 · 평균 1,293원/);
  assert.equal(c.at('data-trade').length,1);
  // In a week or month the marks move to the bar that holds the day.
  c.button('주').onclick();
  assert.equal(c.at('data-side').length,2);
  assert.equal(c.svg().attrs['data-frame'],'week');
});

test('levels and the start line are drawn, a far level is counted at the edge',t=>{
  const c=chart(t,{levels:[{name:'평균가',price:1300,color:'#111',strong:true},{name:'먼 값',price:99000,color:'#222'}],splits:[{date:bars[280].date,text:'시작'}]});
  assert.deepEqual(c.at('data-level').map(e=>e.attrs['data-level']),['평균가']);
  assert.equal(c.at('data-beyond')[0].attrs['data-beyond'],'1');
  assert.match(c.at('data-beyond')[0].textContent,/화면 밖 1개 · 99,000원/);
  assert.equal(c.at('data-split').length,1);
});

test('range, zoom, keys and drag share one window that survives a new filter',t=>{
  const c=chart(t,{}), count=()=>+c.svg().attrs['data-bars'], key=k=>c.svg().onkeydown({key:k,preventDefault(){}});
  c.button('전체').onclick();
  assert.equal(count(),300);
  c.button('3개월').onclick();
  const three=count();
  assert.ok(three>85 && three<95);
  key('+');
  assert.ok(count()<three);
  const zoomed={...c.view};
  c.ui.update({fills:[fill(bars[299].date,'buy',1300,1)],levels:[]});
  assert.deepEqual([c.view.from,c.view.to],[zoomed.from,zoomed.to]);
  key('Home');
  assert.equal(c.view.from,bars[0].date);
  c.ui.show(bars[100].date,bars[110].date);
  assert.ok(c.view.from<=bars[100].date && c.view.to>=bars[110].date);
  const before=c.view.from, event=x=>({pointerId:1,clientX:x,clientY:80,button:0});
  c.svg().onpointerdown(event(100)); c.svg().onpointermove(event(200)); c.svg().onpointerup(event(200));
  assert.ok(c.view.from<before);
});

test('one plain series draws zero, refuses bad rows and answers the reader',t=>{
  browser(t);
  const box=new Element('div'), seen=[], data=[1,-2,3].map((value,i)=>({date:dayOf(i),value}));
  const line=lineChart(kit.add,box,data,{label:'수익률',zero:true,format:v=>v+'%',onSelect:r=>seen.push(r.date)});
  assert.match(box.textContent,/3%.*2023-01-04/);
  line.select(dayOf(1));
  assert.match(box.textContent,/-2%/);
  box.all().find(e=>e.tag==='svg').onkeydown({key:'Home',preventDefault(){}});
  assert.deepEqual(seen,[dayOf(0)]);
  const empty=new Element('div');
  lineChart(kit.add,empty,[...data].reverse(),{label:'x'});
  assert.equal(empty.textContent.trim(),'일별 기록 미확인');
});

const day=(date,net,extra)=>({date,close:1000,open:1000,high:1010,low:990,lastMinute:919,status:'MARKED',net,equity:1e7*(1+net/100),cash:9e6,shares:1,mark:1000,count:2,modelLabel:null,...extra});
const book={start:dayOf(290),date:dayOf(292),asOf:stamp(dayOf(292)),cash:9e6,shares:1,equity:10100000,mark:1000,net:1,gaps:0,missingHours:0,count:3,
  fills:[{date:dayOf(292),minute:600,side:'buy',price:1300,qty:1,cost:1},{date:dayOf(291),minute:600,side:'sell',price:1320,qty:2,cost:2},{date:dayOf(290),minute:545,side:'buy',price:1300,qty:2,cost:1}],
  days:[day(dayOf(290),0.2),day(dayOf(291),0.5),day(dayOf(292),1)],missingDecisions:[],invalidDates:[]};
const answer={ticker:'005930',name:'삼성전자',daily:{rows,asOf:stamp(dayOf(299),'20:00')},minutesFrom:null,live:null,missing:[{part:'minutes',reason:'EMPTY'}],
  paper:{policy:'s1',revision:1,items:[{policy:'s1',status:'MARKED',at:stamp(dayOf(292)),revision:1,automatic:true,book},{policy:'r4',status:'MARKED',at:stamp(dayOf(292)),revision:1,book:{...book,net:-3,days:[...book.days.slice(0,2),{...book.days[2],net:-3}]}}]}};
async function open(t,mode,answers,ticker='005930') {
  const asked=browser(t,answers), root=new Element('div'), moves=[];
  const view=renderSymbol(kit,root,{ticker,mode,symbols:[{ticker:'010060',name:'OCI홀딩스'},{ticker:'005930',name:'삼성전자'}],navigate:(...a)=>moves.push(a)});
  t.after(()=>view.disconnect());
  await new Promise(done=>setTimeout(done,20));
  const find=(test)=>root.all().filter(test);
  return {root,asked,moves,find,text:()=>root.textContent,button:name=>find(e=>e.tag==='button' && e.textContent.replace(/ +/g,' ')===name)[0]};
}

test('the page asks with GET only, keeps the filter in the address and shows the source time',async t=>{
  const days={ticker:'005930',name:'삼성전자',days:[{date:dayOf(298),price:{close:1300,change:-1,volume:5},flow:{foreign:-10,institution:null},kospi:null,filings:{count:2}}],missing:[],sealed:[]};
  const p=await open(t,'price',{'symbol-chart':answer,'symbol-days':days});
  assert.ok(p.asked.every(([url,method])=>method==='GET' && url.startsWith('/api/gui/v1/')));
  assert.match(p.text(),/마지막 가격\(시간외 포함\) · 20:00 저장/);
  assert.match(p.text(),/최근 거래일.*-1\.00%.*-10.*미확인.*2건/s);
  const closed=await open(t,'price',{'symbol-chart':{...answer,last:{regular:1290,change:-1.5,basis:'regular'}},'symbol-days':days});
  assert.match(closed.text(),/1,290원.*-1\.50%.*정규장 종가 · 전날 정규장 종가 대비 · 시간외 포함 [\d,]+원 · 20:00 저장/s);
  assert.match(p.text(),/수급, 실적, 공시를 읽지 못했습니다/);
  assert.match(p.text(),/저장된 분봉이 없어/);
  p.button('모의투자').onclick();
  p.button('OCI홀딩스').onclick();
  assert.deepEqual(p.moves,[['005930','paper'],['010060','price']]);
  assert.equal(p.find(e=>'data-side' in e.attrs).length,0);
});

test('an empty summary store says that nothing was collected yet',async t=>{
  const p=await open(t,'price',{'symbol-chart':answer,'symbol-days':{ticker:'005930',days:[],missing:['days'],sealed:[]}});
  assert.match(p.text(),/아직 모으기 전입니다/);
});

test('paper shows the leading book, its trades by round trip and the other books',async t=>{
  const p=await open(t,'paper',{'symbol-chart':answer});
  assert.match(p.text(),/S1 · 대표/);
  assert.match(p.text(),/수익률 +\+1\.00%/);
  assert.match(p.text(),/승률 +100\.00%.*1건 중 1건/s);
  assert.match(p.text(),/평균 손실 +없음/);
  assert.deepEqual(p.find(e=>'data-side' in e.attrs).map(e=>e.attrs['data-side']).sort(),['buy','buy','sell']);
  const trips=p.find(e=>e.className==='sym-trade');
  assert.equal(trips.length,2);
  assert.match(trips[0].textContent,/보유 중/);
  assert.match(trips[1].textContent,/\+1\.42%.*▲ 1회 1,300원.*▼ 1회 1,320원.*\+37원/s);
  trips[1].onclick();
  assert.equal(trips[1].attrs['aria-expanded'],'true');
  assert.equal(p.find(e=>'data-trade' in e.attrs).length,1);
  assert.equal(p.asked.length,1);                       // The replays of the past wait for the reader.
  p.find(e=>e.tag==='button' && /^ ?R4/.test(e.textContent))[0].onclick();
  assert.match(p.text(),/수익률.*-3\.00%/s);
});

// Three policies in a row under made-up names. x1 kept running after the change, as the comparison book does.
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-6,a+' '+b);
const buy=(i,price,qty)=>({date:dayOf(i),minute:600,side:'buy',price,qty,cost:10}), sell=(i,price,qty)=>({...buy(i,price,qty),side:'sell'});
const flat=(i,net,count)=>day(dayOf(i),net,{shares:0,cash:1e7*(1+net/100),count});
const paper=(policy,days,fills,extra)=>({policy,status:'MARKED',at:stamp(days.at(-1).date),revision:1,book:{start:days[0].date,date:days.at(-1).date,asOf:stamp(days.at(-1).date),
  cash:days.at(-1).cash,shares:days.at(-1).shares,equity:days.at(-1).equity,mark:1000,net:days.at(-1).net,gaps:0,missingHours:0,count:fills.length,fills:fills.toReversed(),days,...extra}});
const x1=paper('x1',[flat(280,0,0),flat(281,10,2),flat(282,20,4),flat(290,50,6)],
  [buy(281,1000,10),sell(281,1100,10),buy(282,1000,10),sell(282,900,10),buy(290,1000,10),sell(290,1500,10)],{historyThrough:dayOf(280),reconstructedDecisions:[dayOf(281)]});
const x2=paper('x2',[flat(290,0,0),flat(291,-10,2)],[buy(291,1000,10),sell(291,1200,10)]);
const x3=paper('x3',[flat(292,0,0),day(dayOf(293),5,{shares:3,cash:7e6,count:1})],[buy(293,1000,3)]);

test('the paper line chains returns, money, counts and fills over every change of policy',()=>{
  const items=[x3,x1,x2], line=paperLine({policy:'x3',items});
  assert.deepEqual(line.policies,['x1','x2','x3']);
  assert.deepEqual(line.days.map(d=>[d.date,d.policy,d.count]),[[dayOf(280),'x1',0],[dayOf(281),'x1',2],[dayOf(282),'x1',4],
    [dayOf(290),'x2',4],[dayOf(291),'x2',6],[dayOf(292),'x3',6],[dayOf(293),'x3',7]]);
  [0,10,20,20,8,8,13.4].forEach((net,i)=>near(line.days[i].net,net));
  near(line.net,(1.2*.9*1.05-1)*100);
  for(const d of line.days) near(d.equity,1e7*(1+d.net/100));
  near(line.days.at(-1).cash,7e6*1.08);
  assert.equal(line.days.at(-1).shares,3);
  assert.deepEqual([line.start,line.date,line.stopped],[dayOf(280),dayOf(293),null]);
  // The fill of x1 after the change belongs to the comparison only.
  assert.deepEqual(line.fills.map(f=>f.policy+' '+f.side),['x1 buy','x1 sell','x1 buy','x1 sell','x2 buy','x2 sell','x3 buy']);
  const stats=tripStats(roundTrips(line.fills));
  assert.deepEqual([stats.count,stats.wins,stats.losses],[3,2,1]);
  assert.deepEqual(x1.book.days[1],flat(281,10,2));      // The books are not touched.
});

test('the paper line stops at a held position or unknown days and never fills an unknown value',()=>{
  const only=paperLine({policy:'x1',items:[x1,x2]});
  assert.deepEqual([only.policies,only.days,only.net,only.stopped],[['x1'],x1.book.days.map(d=>({...d,policy:'x1'})),50,null]);
  const with1=book=>paperLine({policy:'x3',items:[{...x1,book:{...x1.book,...book}},x2,x3]});
  const held=with1({days:[flat(280,0,0),day(dayOf(282),20,{shares:7})]});
  assert.deepEqual([held.policies,held.stopped],[['x2','x3'],{policy:'x1',date:dayOf(282),shares:7}]);
  near(held.net,(.9*1.05-1)*100);
  assert.deepEqual(with1({days:undefined}).stopped,{policy:'x1',date:null,shares:null});
  assert.deepEqual(with1({days:[{...flat(282,20,4),shares:null}]}).policies,['x2','x3']);
  const unknown=with1({days:[flat(280,0,0),{...flat(282,20,4),net:null,equity:null,count:null}]});
  assert.deepEqual(unknown.policies,['x1','x2','x3']);
  assert.ok(unknown.days.slice(1).every(d=>d.net===null && d.equity===null && d.count===null));
  assert.equal(unknown.net,null);
  assert.equal(paperLine({policy:'x9',items:[x1]}),null);
  assert.equal(paperLine(null),null);
});

test('paper opens with the joined record, names the change and still shows one policy alone',async t=>{
  const joined={...answer,paper:{policy:'x2',revision:1,items:[x2,x1]}}, p=await open(t,'paper',{'symbol-chart':joined});
  const picks=()=>p.find(e=>e.className==='sym-picker')[0].children.map(e=>[e.textContent.trim().replace(/ +/g,' '),e.attrs['aria-pressed']]);
  assert.deepEqual(picks(),[['이어서 X1 → X2','true'],['X2만 · 대표 -10.00%','false'],['X1만 +50.00%','false']]);
  assert.match(p.text(),/수익률 +\+8\.00%.*평가금 +10,800,000원/s);
  assert.match(p.text(),/승률 +66\.67%.*3건 중 2건/s);
  assert.match(p.text(),/바꿀 때 보유한 주식이 없어/);
  assert.match(p.text(),/까지는 지난 가격으로 재생한 기록이고.*앞으로의 수익을 뜻하지 않습니다/s);
  assert.match(p.text(),/X1: 나중에 재구성한 판단/);
  assert.deepEqual(p.find(e=>e.className==='sym-trade').map(e=>e.children[0].textContent.split(' · ')[1]),['X2','X1','X1']);
  // The change is marked on the price chart and on the return line.
  assert.equal(p.find(e=>e.attrs['data-split']===dayOf(290)).length,2);
  assert.equal(p.find(e=>e.attrs.class==='chart-note' && e.textContent==='X1 → X2').length,2);
  p.button('X1만 +50.00%').onclick();
  assert.match(p.text(),/수익률 +\+50\.00%/);
  assert.equal(p.find(e=>e.attrs['data-split']===dayOf(290)).length,0);
  p.button('이어서 X1 → X2 +8.00%').onclick();
  assert.match(p.text(),/수익률 +\+8\.00%/);
});

test('a policy change with shares in hand shows the new book only and says why',async t=>{
  const holding={...x1,book:{...x1.book,days:[flat(280,0,0),day(dayOf(282),20,{shares:7})]}};
  const p=await open(t,'paper',{'symbol-chart':{...answer,paper:{policy:'x2',revision:1,items:[x2,holding]}}});
  assert.match(p.text(),/X1 기록은 바꾸기 전 거래일\(\d\d\/\d\d\)에 7주를 들고 있어 잇지 않았습니다/);
  assert.match(p.text(),/수익률 +-10\.00%/);
  assert.doesNotMatch(p.text(),/이어서/);
});

const report=(date,share,diff)=>({date,state:'COMPLETE',books:{private:1},
  share:share && {orders:6,cancels:6,otherOrders:0,percent:100,hand:[],restarts:0,lateStarts:0,summary:'주문 6건을 모두 프로그램이 냈습니다',unseen:['프로그램 수정과 배포'],secret:'0000012345',...share},
  paperDiff:diff && {state:'DONE',attention:false,summary:'모의와 같습니다',opening:null,steps:[],...diff}});
const leg=over=>({planned:950,ordered:540,price:null,minute:null,share:null,partial:false,note:null,amount:77777,...over});
const missed={attention:true,summary:'모의는 1차 매수, 실제는 미체결(주문이 늦음)',steps:[
  {step:'1차 매수',weight:10,live:leg({ordered:575,note:'주문이 늦음'}),paper:leg({ordered:null,price:950,minute:571,share:9.9})},
  {step:'2차 매수',weight:12,gapPct:-0.11,gapMinutes:1,live:leg({planned:900,price:899,minute:601,share:7.1,partial:true}),paper:leg({planned:900,ordered:null,price:900,minute:600,share:11.9})}]};

test('the close reports leave the server without anything but shares, prices and minutes',async t=>{
  const root=await mkdtemp(join(tmpdir(),'live-days-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const write=async(day,value,mode=0o600)=>{
    await mkdir(join(root,day),{mode:0o700});
    if(value) await writeFile(join(root,day,'daily.json'),typeof value==='string'?value:JSON.stringify(value),{mode});
  };
  await write('2026-01-05',report('2026-01-05',{percent:'100',hand:[{time:'08:10',step:'상시 승인 입력'},{time:'09:00',step:'주문 0000012345'}]},{state:'PENDING'}));
  await write('2026-01-06',{date:'2026-01-06',state:'COMPLETE',late:true});
  // The comparison came later than the report and is kept next to the dated folders.
  await mkdir(join(root,'compare'),{mode:0o700});
  const {date,paperDiff}=report('2026-01-05',null,missed);
  await writeFile(join(root,'compare','2026-01-05.json'),JSON.stringify({date,paperDiff,private:1}),{mode:0o600});
  await writeFile(join(root,'compare','2026-01-06.json'),'{broken',{mode:0o600});
  await write('2026-01-07','{broken');
  await write('2026-01-08',report('2026-01-08',{},{}),0o644);
  await write('2026-01-09',null);
  await write('2026-01-12',report('2026-01-12',{},{}));
  const days=await liveDays(root,'2026-01-09');
  assert.deepEqual(days.map(d=>d.date),['2026-01-08','2026-01-07','2026-01-06','2026-01-05']);
  for(const day of days.slice(0,3)) assert.ok(!day.share && !day.diff,day.date);
  assert.deepEqual(days.map(d=>d.late),[undefined,undefined,true,undefined]);
  const [old]=days.slice(-1);
  assert.doesNotMatch(JSON.stringify(old),/12345|77777|private|secret|amount/);
  assert.equal(old.share.percent,null);                 // Not a number, so it is unknown and not 0 or 100.
  assert.deepEqual(old.share.hand,[{time:'08:10',step:'상시 승인 입력'},{time:'09:00',step:null}]);
  assert.deepEqual(old.diff.steps[1].live,{planned:900,ordered:540,price:899,minute:601,share:7.1,partial:true,note:null});
});

test('the live panel shows one close at a time: the share of the program and the difference to paper',async t=>{
  const share=date=>report(date,{percent:92,hand:[{time:'08:10',step:'상시 승인 입력'}],restarts:1});
  const days=[{date:dayOf(299),share:report(dayOf(299),{}).share,diff:report('',null,missed).paperDiff},
    {date:dayOf(298),late:true,share:share(dayOf(298)).share,diff:report('',null,{}).paperDiff},
    {date:dayOf(297),share:{...share(dayOf(297)).share,orders:0,cancels:0,percent:null,hand:[],summary:'주문 없음'},diff:report('',null,{summary:'아직 비교할 체결이 없습니다'}).paperDiff},
    {date:dayOf(296),share:{...share(dayOf(296)).share,otherOrders:null,percent:null},diff:null},{date:dayOf(295),share:null,diff:null}];
  const live={state:'ok',today:dayOf(299),date:dayOf(299),at:stamp(dayOf(299)),mode:'LIVE',policy:'r5',plan:null,position:{held:false},pnl:{},
    book:{from:dayOf(298),fills:[],orders:[],unread:[]}};
  const shown=async value=>open(t,'live',{'symbol-chart':{...answer,ticker:'010060',name:'OCI홀딩스',live:value}},'010060');
  const p=await shown({...live,days}), prev=p.find(e=>e.attrs['aria-label']==='이전 마감 기록')[0], go=()=>prev.onclick();
  assert.match(p.text(),/프로그램이 한 비율 +100% +12번 중 12번/);
  assert.doesNotMatch(p.text(),/다음 거래일에 만든/);
  assert.match(p.text(),/모의는 1차 매수, 실제는 미체결\(주문이 늦음\)\./);
  assert.match(p.text(),/1차 매수 +계획 950원 · 비중 10% +모의: 950원 09:31 체결, 계좌의 9\.9% +실제: 09:35 주문, 미체결 \(주문이 늦음\)/);
  assert.match(p.text(),/실제: 899원 10:01 체결, 계좌의 7\.1% \(일부만 체결\) +차이: 가격 -0\.11%, 실제가 1분 늦음/);
  assert.equal(p.find(e=>e.tag==='details' && /단계별 비교 2건/.test(e.textContent))[0].open,true);
  go();
  assert.match(p.text(),/다음 거래일에 만든 보고입니다\./);
  assert.match(p.text(),/92% +13번 중 12번.*사람이 한 일: 08:10 상시 승인 입력\..*실행기 재시작 1번\. 누가 했는지는 기록에 없어.*모의와 같습니다\./s);
  go();
  assert.match(p.text(),/프로그램이 한 비율 +주문 없음.*아직 비교할 체결이 없습니다\./s);
  go();
  assert.match(p.text(),/프로그램이 한 비율 +미확인.*다른 주문 +미확인.*이날의 비교는 미확인입니다\./s);
  go();
  assert.match(p.text(),/프로그램이 한 비율: 미확인/);
  assert.equal(prev.disabled,true);
  assert.match((await shown({...live,days:[]})).text(),/아직 마감 기록이 없습니다/);
  assert.match((await shown({...live,days:null})).text(),/마감 기록을 읽지 못했습니다/);
  assert.doesNotMatch((await shown({...live,days,restricted:true})).text(),/마감 기록|프로그램이 한 비율/);
});

test('a symbol without live trading says so and leads to paper',async t=>{
  const p=await open(t,'live',{'symbol-chart':answer});
  assert.match(p.text(),/실전 대상이 아닙니다/);
  p.button('모의투자 보기').onclick();
  assert.deepEqual(p.moves,[['005930','paper']]);
});

test('live draws average, stop and the six levels; a restricted reader sees no account',async t=>{
  const stages=[1,2,3,4,5,6].map(stage=>({stage,level:stage,weight:10,price:1300-stage*10,state:stage===1?'FILLED':stage===2?'OPEN':'WAIT'}));
  const live={state:'ok',today:dayOf(299),date:dayOf(299),at:stamp(dayOf(299)),mode:'LIVE',policy:'r5',
    plan:{date:dayOf(299),held:false,status:'READY',anchor:1300,stop:5,stopFrom:6,hold:10,targets:[],stages},
    position:{held:true,qty:3,avg:1290,stage:1,stopPrice:1225,day:1},pnl:{realized:0,unrealized:30,day:30,total:30},
    book:{from:dayOf(298),fills:[{...fill(dayOf(299),'buy',1290,3,1),stage:1}],orders:[],unread:[]}};
  const own={...answer,ticker:'010060',name:'OCI홀딩스',live};
  const p=await open(t,'live',{'symbol-chart':own},'010060');
  const drawn=p.find(e=>'data-level' in e.attrs).map(e=>e.attrs['data-level']);
  assert.deepEqual(drawn.sort(),['1차','2차','3차','4차','5차','6차','손절','평균가'].sort());
  assert.match(p.text(),/1차 1,290 체결/);
  assert.match(p.text(),/2차 +1,280원.*주문됨/s);
  assert.match(p.text(),/평균 1,290원/);
  const {position,pnl,book,...plan}=live;
  // The page keeps the last answer until the new one arrives.
  const q=await open(t,'live',{'symbol-chart':{...own,live:{...plan,restricted:true}}},'010060');
  assert.match(q.text(),/보유, 손익, 체결을 표시하지 않습니다/);
  assert.doesNotMatch(q.text(),/평균 1,290원|평가 손익/);
  // Before the executor starts, the approval may already name another policy.
  const early=async next=>(await open(t,'live',{'symbol-chart':{...own,live:{...live,date:dayOf(298),...next}}},'010060')).text();
  assert.match(await early({next:'r7'}),/R5 · 실전 .*오늘 기록은 없습니다\. 승인된 방식은 R7입니다\./);
  for(const same of [{},{next:'r5'}]) assert.doesNotMatch(await early(same),/승인된 방식은/);
});

test('a buying step that will not come today does not say that it waits',async t=>{
  const {root}=await setup(t), files=await mkdtemp(join(tmpdir(),'live-steps-')), day='2027-01-12', at=day+'T10:00:00+09:00';
  t.after(()=>rm(files,{recursive:true,force:true}));
  const env={PRISM_LIVE_OCI_ROOT:join(files,'live')}, put=async(name,value)=>{
    const file=join(env.PRISM_LIVE_OCI_ROOT,name);
    await mkdir(join(file,'..'),{recursive:true,mode:0o700});
    await writeFile(file,JSON.stringify(value)+'\n',{mode:0o600});
  };
  // Bought on 12/28. The executor of R7 stops buying from the eleventh trading day on and says so with HOLD_ONLY.
  const entry={book:'LIVE/r5',at:'2026-12-28T09:01:00+09:00'};
  await put('2026-12-28/events.jsonl',{...entry,type:'plan',anchor:100000,r5:{policy:'r7',levels:[2,3,4,5,6,7],weights:[14,3,3,3,3,1],
    targets:[],stop:6,stopFrom:6,hold:10,exitAt:'close'}});
  const ask=async (buyBlocks,change)=>{
    await put(day+'/status.json',{version:1,date:day,at,mode:'LIVE',armed:true,policy:'r7',ticker:'010060',buyBlocks,capitalCap:1000000,
      position:{qty:2,avg:97500,stage:2,stopPrice:93000,day:11},openOrders:[],pnl:{},limits:{},halt:null,lastReconcile:{at,ok:true},...change});
    return (await symbolChart(root,new URLSearchParams({ticker:'010060'}),{env,trusted:true,now:Date.parse(at)})).body.live;
  };
  const states=async (...given)=>(await ask(...given)).plan.stages.map(s=>s.state).join();
  assert.equal(await states(['HOLD_ONLY']),'FILLED,FILLED,DONE,DONE,DONE');
  assert.equal(await states([]),'FILLED,FILLED,WAIT,WAIT,WAIT');
  // Before the open and with a passing trouble the steps are still to come.
  assert.equal(await states(['HOURS','PREFLIGHT','SYSTEM']),'FILLED,FILLED,WAIT,WAIT,WAIT');
  for(const reason of ['DAY_LOSS','DATE','SELLING','REVIEWED','REBASED','DECISION']) assert.equal(await states([reason]),'FILLED,FILLED,DONE,DONE,DONE',reason);
  // An order that still stands is an order.
  assert.equal(await states(['HOLD_ONLY'],{openOrders:[{side:'buy',stage:3,limit:96000,qty:1,filled:0,state:'OPEN'}]}),'FILLED,FILLED,OPEN,DONE,DONE');
  const p=await open(t,'live',{'symbol-chart':{...answer,ticker:'010060',live:await ask(['HOLD_ONLY'])}},'010060');
  assert.match(p.text(),/3차 .*더 사지 않음/s);
  assert.doesNotMatch(p.text(),/대기/);
  // Shares of A1 have fixed places with their money instead of the plan of a morning, and no stop.
  const a1={p1:100000,gain:205,keeps:true,rebased:null,totalLoss:null,target:310000,places:[7,14,21,28,35,42].map((down,i)=>({stage:i+2,down,price:1000*(100-down),...(i && i<5?{money:150000}:{})}))};
  const fixed=await ask([],{policy:'a1',position:{qty:2,avg:97500,stage:2,stopPrice:null,day:11,a1}});
  assert.deepEqual(fixed.plan.stages.map(s=>[s.price,s.state]),[[100000,'FILLED'],[93000,'FILLED'],[86000,'WAIT'],[79000,'WAIT'],[72000,'WAIT'],[65000,'WAIT']]);
  const page8=await open(t,'live',{'symbol-chart':{...answer,ticker:'010060',live:fixed}},'010060');
  assert.match(page8.text(),/A1 · 실전.*손절하지 않는 방식.*15만원.*205% 오르면\(310,000원\) 모두 팝니다 · 손절과 보유 기한은 없습니다/s);
  assert.doesNotMatch(page8.text(),/undefined|NaN/);
  const ways=await ask([],{policy:'r10',position:{qty:2,avg:97500,stage:1,stopPrice:null,day:2,a1:{policy:'r10',p1:97500,gain:10,sales:[[10,3],[20,2],[30,1]],
    keeps:true,rebased:null,totalLoss:null,target:107600,places:[{stage:1,price:97500},{stage:2,price:90600,down:7.1,money:150000}]}}});
  assert.deepEqual(ways.plan.stages.map(s=>[s.price,s.state]),[[97500,'FILLED'],[90600,'WAIT']]);
  const page9=await open(t,'live',{'symbol-chart':{...answer,ticker:'010060',live:ways}},'010060');
  assert.match(page9.text(),/R10O1 · 실전.*손절하지 않는 방식.*마지막 매수 대비.*15만원.*다음에 팔 가격 107,600원/s);
  const before=await ask([],{policy:'r10',position:null});
  before.plan={...ways.plan,held:false,status:'ALLOW',anchor:null,stages:[],a1:{...ways.plan.a1,target:null}};
  const page10=await open(t,'live',{'symbol-chart':{...answer,ticker:'010060',live:before}},'010060');
  assert.match(page10.text(),/첫 가격은 08:51에 정해집니다/);
  assert.doesNotMatch(page9.text()+page10.text(),/undefined|NaN/);
  const card=entryView({daily:even,last:null,live:await ask(['HOLD_ONLY']),paper:null});
  assert.equal(card.head,'오늘은 더 사지 않음');
});

test('the real result counts finished trades of the policy only and is unknown when a day cannot be read',async t=>{
  const root=await mkdtemp(join(tmpdir(),'live-record-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const write=async(day,events,mode=0o600)=>{
    await mkdir(join(root,day),{mode:0o700,recursive:true});
    await writeFile(join(root,day,'events.jsonl'),events.map(e=>JSON.stringify(e)).join('\n')+'\n',{mode});
  };
  const trade=(day,policy,buy,sell)=>{
    const book='LIVE/'+policy, at=time=>day+'T'+time+':00+09:00';
    return [{book,type:'session',at:at('08:55'),fee:0,tax:0},
      {book,type:'intent',at:at('09:01'),id:policy+day,side:'buy',stage:1,limit:buy,qty:1},{book,type:'fill',at:at('09:02'),id:policy+day,filled:1,amount:buy},
      ...(sell?[{book,type:'intent',at:at('10:00'),id:'s'+policy+day,side:'sell',stage:1,limit:sell,qty:1},{book,type:'fill',at:at('10:01'),id:'s'+policy+day,filled:1,amount:sell}]:[])];
  };
  await write('2026-01-05',trade('2026-01-05','one-share-test',1000,900));
  const none=await liveRecord(root,'2026-01-09');
  assert.deepEqual([none.state,none.from,none.trial,none.count,none.winRate],['ok',null,true,0,null]);
  await write('2026-01-06',trade('2026-01-06','r5',1000,1100));
  await write('2026-01-07',trade('2026-01-07','r5',1000,950));
  const two=await liveRecord(root,'2026-01-09');
  assert.deepEqual([two.from,two.count,two.wins,two.losses,two.winRate],['2026-01-06',2,1,1,50]);
  assert.ok(Math.abs(two.avgWin-10)<1e-9 && Math.abs(two.avgLoss+5)<1e-9 && Math.abs(two.payoff-2)<1e-9);
  // Shares still held are not a finished trade. A changed file is read again.
  await write('2026-01-08',trade('2026-01-08','r5',1000));
  assert.equal((await liveRecord(root,'2026-01-09')).count,2);
  await write('2026-01-08',trade('2026-01-08','r5',1000,1200));
  assert.equal((await liveRecord(root,'2026-01-09')).count,3);
  assert.equal((await liveRecord(root,'2026-01-09')).manual,false);
  // R7 writes into the book of R5, so the session names it. A day with a session and no order counts, too.
  await write('2026-01-09',[{book:'LIVE/r5',type:'session',policy:'r7',at:'2026-01-09T08:55:00+09:00',fee:0,tax:0}]);
  assert.deepEqual([await ranPolicies(root,'2026-01-08'),await ranPolicies(root,'2026-01-09')],[['one-share-test','r5'],['one-share-test','r5','r7']]);
  // A sale by hand that the user confirmed closes the trade at its own price. One that does not add up leaves the result unknown.
  const bought=trade('2026-01-08','r5',1000), hand={book:'LIVE/r5',type:'manual',at:'2026-01-09T09:30:00+09:00',qty:0,
    fills:[{date:'2026-01-08',time:'101502',side:'sell',filled:1,amount:900}]};
  await write('2026-01-08',[...bought,hand]);
  const own=await liveRecord(root,'2026-01-09'), {fills}=await liveBook(root,'2026-01-09');
  assert.deepEqual([own.count,own.wins,own.losses,own.manual],[3,1,2,true]);
  assert.deepEqual(fills.at(-1),{date:'2026-01-08',time:'10:15',side:'sell',stage:null,price:900,qty:1,cost:0,policy:'r5',reason:'MANUAL'});
  for(const wrong of [{qty:1},{fills:[{...hand.fills[0],filled:2}]},{fills:[{...hand.fills[0],amount:null}]},{fills:[{...hand.fills[0],side:null}]},{fills:null}]) {
    await write('2026-01-08',[...bought,{...hand,...wrong}]);
    assert.deepEqual(await liveRecord(root,'2026-01-09'),{state:'unknown'});
  }
  await write('2026-01-09',[],0o600);
  await writeFile(join(root,'2026-01-09','events.jsonl'),'broken\n');
  assert.deepEqual(await liveRecord(root,'2026-01-09'),{state:'unknown'});
  assert.deepEqual(await liveRecord(undefined,'2026-01-09'),{state:'unknown'});
  assert.deepEqual([await ranPolicies(root,'2026-01-09'),await ranPolicies(undefined,'2026-01-09')],[null,null]);
});

// ---- how far the price is from the next buying step ----
// 200 even days: a close of 1,000 and a range of 2%.
const even=Array.from({length:200},(_,i)=>({date:dayOf(i),open:1000,high:1010,low:990,close:1000,volume:5}));
const six=over=>[1,2,3,4,5,6].map(stage=>({stage,level:stage,weight:10,price:1000-stage*10,...over?.(stage)}));
const liveOf=over=>({state:'ok',today:dayOf(200),date:dayOf(200),mode:'LIVE',policy:'r5',position:{held:false},
  plan:{date:dayOf(200),held:false,status:'ALLOW',stages:six()},...over});
const seen=v=>v.steps.map(s=>[s.name,Math.round(s.price*100)/100,Math.round(s.distance*1000)/1000]);

test('without a plan the card shows the five formula steps of the next trading day and says that they are expected',()=>{
  const v=entryView({daily:even,last:null,live:null,paper:null});
  assert.deepEqual(seen(v),[['1차',977.46,-2.254],['2차',971.9,-2.81],['3차',965.14,-3.486],['4차',956.4,-4.36],['5차',945.3,-5.47]]);
  assert.equal(v.head,'1차 -2.25%');
  assert.match(v.notes[0],/^공식 간격 기준 예상, 실제 값은 매일 아침 정해집니다\./);
  assert.match(v.when,/시간외 포함/);
  // The regular close is the base when it is known.
  const regular=entryView({daily:even,last:{regular:990},live:null,paper:null});
  assert.deepEqual([regular.price,Math.round(regular.steps[0].price*100)/100],[990,967.69]);
  assert.match(regular.when,/정규장 종가/);
  // Lines that are not there are named.
  assert.ok(v.none.some(n=>n.name==='상승 추세선' && n.why==='없음'));
  assert.ok(v.lines.every(l=>l.price>0 && l.price<v.price));
});

test('missing bars leave the steps unknown and never 0',()=>{
  assert.equal(entryView({daily:[],last:null,live:null,paper:null}),null);
  const v=entryView({daily:even.slice(0,10),last:null,live:null,paper:null});
  assert.deepEqual([v.steps,v.head],[[],'매수 단계 미확인']);
  assert.match(v.notes.join(' '),/일봉 14개가 없어 미확인/);
});

test('the plan of today comes before the formula and ends when the bar of that day is stored',()=>{
  const v=entryView({daily:even,last:null,live:liveOf(),paper:null});
  assert.equal(v.steps.length,6);
  assert.deepEqual(v.steps[0],{name:'1차',price:990,distance:100*(990/1000-1),chance:'미확인'});
  assert.doesNotMatch(v.notes.join(' '),/공식 간격|확인하지 못/);
  const later=entryView({daily:[...even,{...even[0],date:dayOf(200)}],last:null,live:liveOf(),paper:null});
  assert.equal(later.steps.length,5);
  assert.match(later.notes[0],/공식 간격/);
  const wait=entryView({daily:even,last:null,live:liveOf({plan:{...liveOf().plan,status:'WAIT'}}),paper:null});
  assert.equal(wait.head,'오늘은 새로 사지 않음');
  assert.match(entryView({daily:even,last:null,live:liveOf({plan:null}),paper:null}).notes.join(' '),/오늘은 계획이 없어 새로 사지 않습니다/);
  assert.equal(entryView({daily:even,last:null,live:liveOf({mode:'HALTED'}),paper:null}).head,'실전 정지 중');
  // Another reader does not learn whether shares are held, and the card says that it does not know.
  const {position,...other}=liveOf();
  assert.match(entryView({daily:even,last:null,live:{...other,restricted:true},paper:null}).notes.join(' '),/확인하지 못했습니다/);
});

test('an open position shows only the steps that are left',()=>{
  const plan={date:dayOf(150),held:true,status:null,stages:six()};
  const names=(position,over)=>{ const v=entryView({daily:even,last:null,live:liveOf({position,plan:{...plan,...over}}),paper:null}); return [v.steps.map(s=>s.name).join(),v.head]; };
  assert.deepEqual(names({held:true,stage:2}),['3차,4차,5차,6차','3차 -3.00%']);
  assert.deepEqual(names({held:true,stage:1},{stages:six(stage=>({state:stage<4?'FILLED':'WAIT'}))}),['4차,5차,6차','4차 -4.00%']);
  assert.deepEqual(names({held:true,stage:6}),['','남은 매수 단계 없음']);
  // Shares in hand without their plan: no guess from the formula.
  assert.deepEqual(names({held:true,stage:2},{held:false}),['','남은 단계 미확인']);
  const book={policy:'s1',items:[{policy:'s1',book:{shares:7,days:[]}}]};
  assert.match(entryView({daily:even,last:null,live:null,paper:book}).notes.join(' '),/모의투자\(S1\)는 매수 간격이 이와 다릅니다.*7주를 보유/);
});

test('a price already below a step says so, with the newer price of the paper book',()=>{
  const items=[{policy:'r5',book:{shares:0,days:[{date:dayOf(200),close:975,lastMinute:615}]}}];
  const v=entryView({daily:even,last:null,live:liveOf(),paper:{policy:'r5',items}});
  assert.deepEqual([v.price,v.head],[975,'2차 이미 닿음']);
  assert.match(v.when,/10:15$/);
  assert.deepEqual(v.steps.map(s=>s.distance>=0),[true,true,false,false,false,false]);
  // An older price or a morning without a price does not replace the stored close.
  for(const old of [{date:dayOf(199),close:975,lastMinute:919},{date:dayOf(200),close:null,lastMinute:null}])
    assert.equal(entryView({daily:even,last:null,live:null,paper:{policy:'r5',items:[{policy:'r5',book:{days:[old]}}]}}).price,1000);
});

test('the card stands folded above the trading days of the price page only, and stays as the reader left it',async t=>{
  const p=await open(t,'price',{'symbol-chart':answer});
  const card=()=>p.find(e=>e.tag==='details' && /^ ?진입까지/.test(e.textContent))[0];
  assert.equal(card().open,false);
  assert.match(card().textContent,/진입까지 얼마나 남았나 · 1차 -\d+\.\d\d%/);
  for(const said of [/마지막 가격 [\d,]+원/,/공식 간격 기준 예상, 실제 값은 매일 아침 정해집니다/,/100일 중 8~9일.*7~8거래일.*26거래일.*398종목/,/매수에는 쓰지 않습니다/,/(없음|위에 있음): [가-힣0-9]/])
    assert.match(card().textContent,said);
  assert.doesNotMatch(card().textContent,/NaN|undefined|null|(?<![\d,.])0원/);
  assert.ok(p.text().indexOf('진입까지')<p.text().indexOf('최근 거래일'));
  card().open=true; card().ontoggle();
  const again=await open(t,'price',{'symbol-chart':answer});
  assert.equal(again.find(e=>e.tag==='details' && /진입까지/.test(e.textContent))[0].open,true);
  assert.doesNotMatch((await open(t,'paper',{'symbol-chart':answer})).text(),/진입까지/);
});

// ---- R6 and R7 of the policy lab in the paper filter ----
const total=(net,over)=>({days:1,net,drawdown:0,count:0,wins:0,losses:0,winRate:null,avgWin:null,avgLoss:null,payoff:null,open:false,stopped:false,...over});
async function labStore(state,policies,days) {
  await mkdir(join(state,'prism-swing-policy'));
  const db=new DatabaseSync(join(state,'prism-swing-policy/policy.sqlite3'));
  db.exec(`CREATE TABLE policies(id,body);CREATE TABLE runs(id,at);
    CREATE TABLE lab(id,ticker,day,revision INTEGER,body);CREATE TABLE lab_runs(at,ticker,through,waiting,reason,added,revised)`);
  for(const [id,rules] of policies) db.prepare('INSERT INTO policies VALUES(?,?)').run(id,JSON.stringify({contract:'swing-policy-v3',id,tickers:['005930'],rules}));
  for(const [id,date,revision,phase,fills,net,over] of days) db.prepare('INSERT INTO lab VALUES(?,?,?,?,?)').run(id,'005930',date,revision,
    JSON.stringify({date,phase,plan:{reason:over?.reason??null},fills,shares:over?.shares??0,cash:5,mark:over?.mark??1000,total:total(net,over?.total)}));
  db.close();
}

test('R7 and R6 come from the lab store: both periods apart, the newest revision, no AI look back',async t=>{
  const {state,ask}=await setup(t), sold={minute:600,side:'sell',price:900,qty:2,cost:3,reason:'STOP'}, bought={minute:545,side:'buy',price:1000,qty:2,cost:1};
  assert.deepEqual((await ask({ticker:'005930'})).body.lab,[]);                       // no store yet
  await labStore(state,[['R5F',{distances:'range'}],['R6F',{distances:'range',ma200:true,weights:[10,10]}],['R7F',{distances:'range',weights:[14,3]}],['R7A',{distances:'ai',weights:[14,3]}]],[
    ['R7F',dayOf(1),1,'lookback',[bought],-9],['R7F',dayOf(2),1,'forward',[],7],['R7F',dayOf(2),2,'forward',[bought],1,{shares:2}],['R7F',dayOf(3),1,'forward',[sold],-2],
    ['R6F',dayOf(1),1,'lookback',[],-5,{reason:'NO_RANGE'}],['R7A',dayOf(1),1,'lookback',[],0,{reason:'NO_PLAN'}],['R5F',dayOf(1),1,'lookback',[],3]]);
  const {lab}=(await ask({ticker:'005930'})).body;
  assert.deepEqual(lab.map(r=>[r.id,r.distances,r.ma200,r.lookback?.total.net??null,r.forward?.total.net??null]),
    [['R7F','range',false,-9,-2],['R7A','ai',false,null,null],['R6F','range',true,-5,null]]);
  assert.deepEqual(lab[0].lookback.fills,[{date:dayOf(1),...bought}]);
  assert.deepEqual(lab[0].forward.days,[{date:dayOf(2),close:1000,net:1},{date:dayOf(3),close:1000,net:-2}]);
  assert.deepEqual(lab[0].forward.fills,[{date:dayOf(2),...bought},{date:dayOf(3),...sold}]);
  assert.equal(lab[2].lookback.idle,1);
  assert.deepEqual((await ask({ticker:'010060'})).body.lab,[]);
  await writeFile(join(state,'prism-swing-policy/policy.sqlite3'),'damaged');
  const broken=(await ask({ticker:'005930'})).body;
  assert.equal(broken.lab,null);
  assert.ok(broken.missing.some(m=>m.part==='lab' && m.reason==='UNREADABLE'));
});

const labItem=(id,distances,lookback,forward,over)=>({id,distances,weights:[14,3,3,3,3],ma200:false,lookback,forward,...over});
const labBook=(net,from=290)=>({shares:0,idle:0,total:total(net,{days:2,drawdown:3,count:1,losses:1,winRate:0,avgLoss:-10.5}),
  days:[{date:dayOf(from),close:1000,net:-1},{date:dayOf(from+1),close:900,net}],
  fills:[{date:dayOf(from),minute:600,side:'buy',price:1000,qty:10,cost:10},{date:dayOf(from+1),minute:601,side:'sell',price:900,qty:10,cost:10,reason:'STOP'}]});
test('paper offers the past trades of R7 and R6 and says that they are the past',async t=>{
  const lab=[labItem('R7F','range',labBook(-2)),labItem('R7A','ai',null),labItem('R6F','range',labBook(-4),null,{weights:null,ma200:true})];
  const p=await open(t,'paper',{'symbol-chart':{...answer,lab}});
  const picks=()=>p.find(e=>e.className==='sym-picker')[0].children.map(e=>[e.textContent.trim().replace(/ +/g,' '),e.attrs['aria-pressed']]);
  assert.deepEqual(picks(),[['S1 · 대표','true'],['R4 -3.00%','false'],['R7 · 계산식 간격 지난 기간 -2.00%','false'],['R7 · AI 간격 기록 대기','false'],['R6 · 계산식 간격 지난 기간 -4.00%','false']]);
  p.button('R7 · AI 간격 기록 대기').onclick();
  assert.match(p.text(),/아직 기록이 없습니다.*AI가 정한 값입니다/s);
  assert.doesNotMatch(p.text(),/수익률|0\.00%|거래 목록/);
  assert.equal(p.find(e=>'data-side' in e.attrs).length,0);
  p.button('R7 · 계산식 간격으로 지난 매매 보기').onclick();
  assert.match(p.text(),/R7 · 계산식 간격 \| 지난 기간 모의.*참고 값입니다.*수익률 +-2\.00%.*최대 낙폭 +3\.00%.*승률 +0\.00%.*1건 중 0건.*평균 이익 +없음.*평균 손실 +-10\.50%/s);
  assert.match(p.text(),/계좌의 14·3·3·3·3%.*장중에는 바뀌지 않습니다.*손절/s);
  assert.deepEqual(p.find(e=>'data-side' in e.attrs).map(e=>e.attrs['data-side']).sort(),['buy','sell']);
  assert.equal(p.button('이어 가는 모의'),undefined);
  p.button('R6 · 계산식 간격 지난 기간 -4.00%').onclick();
  assert.match(p.text(),/R6 · 계산식 간격 \| 지난 기간 모의.*200일 평균 아래면/s);
  p.button('S1 · 대표 +1.00%').onclick();
  assert.match(p.text(),/수익률 +\+1\.00%/);
  // A number that nobody knows is not a record that has yet to begin.
  const unknown=await open(t,'paper',{'symbol-chart':{...answer,lab:[labItem('R7F','range',null,labBook(null))]}});
  assert.ok(unknown.button('R7 · 계산식 간격 미확인'));
  const broken=await open(t,'paper',{'symbol-chart':{...answer,lab:null}});
  assert.match(broken.text(),/R6와 R7의 모의 기록을 읽지 못했습니다/);
});

test('the record after the registration comes first and the past trades stay one press away',async t=>{
  const p=await open(t,'paper',{'symbol-chart':{...answer,lab:[labItem('R7F','range',labBook(-2),labBook(1.5,295)),labItem('R7A','ai',null,labBook(.5,295))]}});
  const marks=()=>p.find(e=>e.attrs['data-split']).map(e=>e.attrs['data-split']);
  p.button('R7 · 계산식 간격 +1.50%').onclick();
  assert.match(p.text(),/이어 가는 모의.*마감 평가.*수익률 +\+1\.50%/s);
  assert.doesNotMatch(p.text(),/참고 값/);
  assert.deepEqual(marks(),[dayOf(295)]);
  p.button('지난 기간 모의').onclick();
  assert.match(p.text(),/참고 값입니다.*수익률 +-2\.00%/s);
  assert.deepEqual(marks(),[dayOf(290)]);
  assert.equal(p.button('지난 기간 모의').attrs['aria-pressed'],'true');
  p.button('이어 가는 모의').onclick();
  assert.match(p.text(),/수익률 +\+1\.50%/);
  p.button('R7 · AI 간격 +0.50%').onclick();
  assert.match(p.text(),/수익률 +\+0\.50%/);
  assert.equal(p.button('지난 기간 모의'),undefined);
});

test('R8 stands first in the paper filter and shows the trade it still holds',async t=>{
  const [rules,long]=await Promise.all(['R8F','R8F-3X'].map(async id=>JSON.parse(await readFile(new URL('../tools/swing_policy/candidates/'+id+'.json',import.meta.url),'utf8')).rules));
  const {state,ask}=await setup(t), buy=(minute,price,qty)=>({minute,side:'buy',price,qty,cost:price*qty*.003});
  await labStore(state,[['R7F',{distances:'range',weights:[14,3]}],['R8F-3X',long],['R8F',rules]],[
    ['R8F',dayOf(290),1,'lookback',[buy(600,1000,10)],-1,{shares:10,mark:900,total:{open:true}}],['R8F',dayOf(291),1,'lookback',[buy(601,930,10)],-3,{shares:20,mark:800,total:{open:true}}],
    ['R7F',dayOf(290),1,'lookback',[],0],['R8F-3X',dayOf(290),1,'lookback',[buy(600,1000,10)],-4,{shares:10,mark:900,total:{open:true}}]]);
  const {lab}=(await ask({ticker:'005930'})).body, [item]=lab, {held}=item.lookback;
  assert.deepEqual(lab.map(r=>r.id),['R8F','R8F-3X','R7F']);
  assert.deepEqual([item.hold,item.distances,'held' in lab[2].lookback],[rules,undefined,false]);
  assert.deepEqual({...held,net:null},{net:null,days:2,bought:2,places:6,weight:34});
  assert.ok(Math.abs(held.net-100*(20*800*.995/(19300*1.003)-1))<1e-9);
  const p=await open(t,'paper',{'symbol-chart':{...answer,lab}});
  p.button('R8 지난 기간 -3.00%').onclick();
  assert.match(p.text(),/R8 \| 지난 기간 모의.*참고 값입니다.*끝난 거래 없음.*들고 있는 거래 +-17\.\d\d% +평가 손익, 비용 반영.*2거래일째.*산 비율 +34% +6번 중 2번/s);
  assert.match(p.text(),/처음 산 가격에서 7·14·21·28·35% 내린 가격이며, 모두 팔 때까지 바꾸지 않습니다\. 6번까지 나누어 삽니다\(계좌의 17·17·17·17·16·16%\)\. 평균 단가보다 10·20·30% 오르면 나누어 팝니다\. 손절과 보유 기한이 없어/);
  assert.deepEqual(p.find(e=>'data-side' in e.attrs).map(e=>e.attrs['data-side']),['buy','buy']);
  p.button('R8 길게 지난 기간 -4.00%').onclick();
  assert.match(p.text(),/R8 길게 \| 지난 기간 모의.*끝난 거래 없음.*들고 있는 거래 +-10\.\d\d%.*산 비율 +50% +6번 중 1번.*205% 오르면 모두 팝니다/s);
  assert.doesNotMatch(p.text(),/승률[^-]{0,12} 0/);
  p.button('R8 지난 기간 -3.00%').onclick();
  // The choice stays while the page is open.
  const closed={...item,lookback:{...labBook(4),held:null}}, trail={...item,hold:{...rules,ladder:'days',sells:[],trail:{arm:50,drop:25}}};
  const q=await open(t,'paper',{'symbol-chart':{...answer,lab:[closed]}});
  assert.match(q.text(),/승률\(끝난 거래만\).*들고 있는 거래가 없습니다/s);
  const r=await open(t,'paper',{'symbol-chart':{...answer,lab:[trail]}});
  assert.match(r.text(),/7·14·21·28·35번째 거래일의 시가.*가장 높은 종가가 평균 단가보다 50% 넘게 오른 뒤 거기서 25% 넘게 내리면, 이익일 때만/s);
});

test('R10F and H1K20 stand before R8, and the kept part is in the chart but in no trade',async t=>{
  const [ten,h1]=await Promise.all(['R10F','H1K20'].map(async id=>JSON.parse(await readFile(new URL('../tools/swing_policy/candidates/'+id+'.json',import.meta.url),'utf8'))));
  const {state,ask}=await setup(t), buy=(minute,price,qty,more)=>({minute,side:'buy',price,qty,cost:price*qty*.003,...more}), kept=buy(540,1000,20,{reason:'KEEP'});
  const {rules:eight}=JSON.parse(await readFile(new URL('../tools/swing_policy/candidates/R8F.json',import.meta.url),'utf8'));
  await labStore(state,[['R8F',eight]],[['H1K20',dayOf(290),1,'lookback',[kept,buy(600,950,10)],-1,{shares:30,mark:900,total:{open:true}}],
    ['H1K20',dayOf(291),1,'forward',[kept],-2,{shares:20,mark:900,total:{open:false}}],['R10F',dayOf(290),1,'lookback',[],0]]);
  const db=new DatabaseSync(join(state,'prism-swing-policy/policy.sqlite3'));
  for(const policy of [ten,h1]) db.prepare('INSERT INTO policies VALUES(?,?)').run(policy.id,JSON.stringify({...policy,tickers:['005930'],rules:{...policy.rules,buys:{'005930':policy.rules.buys['005850']}}}));
  db.close();
  const {lab}=(await ask({ticker:'005930'})).body;
  assert.deepEqual(lab.map(r=>r.id),['R10F','H1K20','R8F']);
  assert.deepEqual([lab[1].hold.buys,lab[1].lookback.held.weight,lab[1].lookback.kept.price,lab[1].forward.held,'kept' in lab[0].lookback],[h1.rules.buys['005850'],10,1000,null,false]);
  const p=await open(t,'paper',{'symbol-chart':{...answer,lab}});
  p.button('H1 20% 늘 보유 -2.00%').onclick();
  assert.match(p.text(),/끝난 거래 없음.*나눠 사고파는 몫은 지금 들고 있지 않습니다\..*처음 돈의 20%는 늘 들고 있습니다 · 산 가격 1,000원 · 지금 손익 -10\.72% · 1거래일째.*나눠 사고판 거래는 아직 없습니다/s);
  p.button('지난 기간 모의').onclick();
  assert.match(p.text(),/처음 돈의 20%는 첫날 사서 늘 들고 있고, 나머지로 나눠 사고팝니다\..*나머지 돈의 10·11·12·14·16·18·19%\).*마감 직전\(보통 15:15부터\)/s);
  assert.match(p.text(),/산 비율\(늘 드는 몫 빼고\) +10% +7번 중 1번/);
  assert.match(p.text(),/거래 목록 · 1건/);
  const fresh=await open(t,'paper',{'symbol-chart':{...answer,lab}});
  fresh.button('R10형 지난 기간 0.00%').onclick();
  assert.match(fresh.text(),/들고 있는 거래가 없습니다.*계좌의 10·11·12·14·16·18·19%/s);
  assert.doesNotMatch(fresh.text(),/늘 들고/);
});

test('a stock without a paper book opens with its policy of the lab',async t=>{
  const {rules:hold}=JSON.parse(await readFile(new URL('../tools/swing_policy/candidates/R8F-LS.json',import.meta.url),'utf8'));
  const item=forward=>({id:'R8F-LS',hold,weights:null,ma200:false,lookback:null,forward}), none='날마다 이어 가는 모의투자가 없는 종목입니다';
  const show=async(lab,reason)=>(await open(t,'paper',{'symbol-chart':{...answer,paper:null,lab,missing:[{part:'paper',reason}]}})).text();
  const first=await show([item(null)],'NONE');
  assert.match(first,/R8.*아직 기록이 없습니다\. 등록한 뒤 첫 거래일의 저녁/s);
  assert.ok(!first.includes(none));
  const later=await show([item({...labBook(1.5,295),held:null})],'NONE');
  assert.match(later,/R8 \| 이어 가는 모의.*수익률 +\+1\.50%/s);
  assert.ok(!later.includes(none));
  // Without such a policy, and for a stock whose own book cannot be read, the page is as before.
  assert.ok((await show([],'NONE')).includes(none));
  assert.ok((await show([item(null)],'EMPTY')).includes(none));
});
