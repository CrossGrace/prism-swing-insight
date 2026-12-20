import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';

test('watch publication follows enrollment, isolates issuers, revisions and private inputs', async t=>{
  const root=mkdtempSync(join(tmpdir(),'watch-'));
  const previous=process.env.PRISM_WATCH_ROOT;
  process.env.PRISM_WATCH_ROOT=root;
  const server=createLocalDashboardServer();
  t.after(()=>{
    server.closeAllConnections();
    server.close();
    if(previous==null) delete process.env.PRISM_WATCH_ROOT;
    else process.env.PRISM_WATCH_ROOT=previous;
    rmSync(root,{recursive:true,force:true});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const get=(path,method='GET')=>fetch('http://127.0.0.1:'+server.address().port+'/api/gui/v1/'+path,{method});
  const save=(file,v)=>writeFileSync(join(root,file+'.json'),JSON.stringify(v));
  const ticker='123456', name='새 기업', base='snapshot?ticker='+ticker+'&view=';
  const summary=base+'live-status';
  save('symbols',{'010060':'OCI홀딩스'});
  assert.equal((await get(summary)).status,404);
  save('symbols',{'010060':'OCI홀딩스',[ticker]:name});
  assert.ok((await (await get('watchlist')).json()).items.some(e=>e.ticker===ticker && e.name===name));
  assert.equal((await get('watchlist','POST')).status,405);
  assert.equal((await get('watchlist?x=1')).status,400);
  assert.equal((await get(summary+'&ticker=010060')).status,400);
  assert.equal((await get(summary+'&run=x')).status,400);
  assert.equal((await get(summary,'POST')).status,405);
  assert.equal((await (await get(summary)).json()).watch.prices,null);
  mkdirSync(join(root,ticker));
  mkdirSync(join(root,'market'));
  const db=new DatabaseSync(join(root,'market/mi.sqlite3'));
  db.exec(`CREATE TABLE db1_config(calendar); CREATE TABLE db1_raw(id,seen);
    CREATE TABLE db1_bars(id,symbol,interval,origin,basis,start,end,available,written,confirmed,ohlcv);`);
  db.prepare('INSERT INTO db1_config VALUES (?)').run(JSON.stringify({watch_prices:1,symbols:[ticker]}));
  for(const [id,day,confirmed] of [[1,'01',1],[2,'01',0],[3,'02',1]]) {
    const stamp='2025-01-'+day+'T00:00:00.000000+00:00';
    db.prepare('INSERT INTO db1_raw VALUES (?,?)').run(id,stamp);
    db.prepare('INSERT INTO db1_bars VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id,ticker,'1d','receipt','unadjusted',
      stamp,stamp,stamp,stamp,confirmed,JSON.stringify({open:1,high:2,low:1,close:2,volume:100}));
  }
  db.close();
  const row={ticker,decisionEligible:false,as_of:'2025-01-03T00:00:00.000000+00:00',daily:{through:'2025-01-02'},minute:{},private:'SECRET'};
  save(ticker+'/prices',row);
  save(ticker+'/company',{...row,name,sections:[{id:'company',summary:'정보',sources:[{url:'https://example.com/?key=SECRET'}]}]});
  save(ticker+'/diagnostic',{...row,mode:'MINUTE_DIAGNOSTIC',status:'INSUFFICIENT'});
  save(ticker+'/simulation',{...row,version:1,mode:'PRICE_ONLY_RESEARCH',status:'COMPLETE',expected:1,completed:1,
    execution:'krx-equities-v1',retrospective:true,source:'SECRET'});
  save(ticker+'/audit',{ticker,source:'other',audit:{plans:{}}});
  for(const view of ['live-status','live-policy','agentic-decision','paper-policy','market-intelligence']) {
    const body=await (await get(base+view)).json();
    assert.equal(body.watch.ticker,ticker);
    assert.equal(body.watch.decisionEligible,false);
    assert.doesNotMatch(JSON.stringify(body),/SECRET|010060/);
    if(view==='live-status') assert.deepEqual(body.watch.charts['1d'].map(b=>b.day),['2025-01-02']);
    if(view==='market-intelligence') assert.equal(body.watch.company.sections[0].summary,'정보');
    if(view==='paper-policy') {
      assert.equal(body.watch.simulation,null);
      assert.equal(body.watch.diagnostic.status,'INSUFFICIENT');
    }
  }
  for(const changed of [{ticker:'010060'},{symbol:'010060'},{synthetic:true},{decisionEligible:true}]) {
    save(ticker+'/prices',{...row,...changed});
    assert.equal((await (await get(summary)).json()).watch.prices,null);
  }
  save('symbols',{'654321':'두번째'});
  symlinkSync(join(root,ticker),join(root,'654321'));
  assert.equal((await get(summary)).status,404);
  assert.equal((await (await get(summary.replace(ticker,'654321'))).json()).watch.prices,null);
  save('symbols',{'010120':'LS ELECTRIC'});
  assert.equal((await (await get(summary.replace(ticker,'010120'))).json()).watch.name,'LS ELECTRIC');
  save('symbols',{'../':'bad'});
  assert.equal((await get('watchlist')).status,503);
});
